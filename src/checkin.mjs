/**
 * Daily check-in scheduler.
 *
 * Runs once on startup, again after every Beijing midnight (with one light
 * first-request probe per day), and retries failed attempts with bounded
 * backoff. The only thing persisted is non-sensitive status metadata in
 * `checkin.json`; the session itself never leaves `auth.json`.
 */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { beijingDate, msUntilNextBeijingMidnight, writeJsonPrivate } from './loomy.mjs'

const FINAL_STATUSES = new Set(['claimed', 'already', 'inactive'])
const MAX_BACKOFF_MS = 30 * 60 * 1000

function sessionFingerprint(session) {
  return createHash('sha256').update(String(session ?? '')).digest('hex').slice(0, 16)
}

function publicResult(result, extra = {}) {
  return {
    ok: Boolean(result?.ok),
    status: String(result?.status ?? 'failed'),
    claimed: Boolean(result?.claimed),
    already: Boolean(result?.already),
    amount: result?.amount ?? null,
    businessDate: String(result?.businessDate ?? ''),
    resetsAt: String(result?.resetsAt ?? ''),
    daily: result?.daily ?? null,
    permanent: result?.permanent ?? null,
    checkedAt: result?.checkedAt ?? null,
    ...(result?.message ? { message: String(result.message) } : {}),
    ...(result?.error ? { error: String(result.error) } : {}),
    ...(result?.code ? { code: String(result.code) } : {}),
    ...(result?.authExpired ? { authExpired: true } : {}),
    ...extra,
  }
}

export class DailyCheckinScheduler {
  constructor({ bridge, config = bridge?.config, now = () => new Date(), log = console, hooks = {} } = {}) {
    this.bridge = bridge
    this.config = config
    this.now = now
    this.log = log
    this.hooks = hooks
    this.statePath = path.join(config.stateDir, 'checkin.json')
    this.state = null
    this.stateLoaded = false
    this.timer = null
    this.retryTimer = null
    this.retryAt = null
    this.running = null
    this.attempts = 0
    this.attemptDate = null
    this.started = false
    this.stopped = false
  }

  get enabled() {
    return this.config.autoCheckin !== false
  }

  computeMidnightDelay(at = this.now()) {
    const extra = Math.max(0, Number(this.config.checkinMidnightDelayMs) || 0)
    return msUntilNextBeijingMidnight(at) + extra
  }

  async loadState() {
    if (this.stateLoaded) return this.state
    this.stateLoaded = true
    try {
      const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8'))
      this.state = parsed && typeof parsed === 'object' ? parsed : null
    } catch {
      this.state = null
    }
    return this.state
  }

  currentSessionHash() {
    return sessionFingerprint(this.bridge?.auth?.session)
  }

  stateMatchesToday(at = this.now()) {
    const today = beijingDate(at)
    const sessionHash = this.currentSessionHash()
    return Boolean(this.state && this.state.date === today && this.state.sessionHash === sessionHash)
  }

  async start() {
    if (this.started) return
    this.started = true
    this.stopped = false
    await this.loadState()
    if (!this.enabled) return
    if (this.bridge.sessionUsable()) {
      await this.run({ force: false, source: 'startup' })
    }
  }

  stop() {
    this.stopped = true
    this.clearRetry()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.retryAt = null
  }

  armMidnight() {
    if (this.stopped || !this.enabled) return
    if (this.timer) clearTimeout(this.timer)
    const delay = this.computeMidnightDelay(this.now())
    this.timer = setTimeout(() => {
      this.timer = null
      this.run({ force: false, source: 'midnight' }).catch(() => {})
    }, delay)
    this.timer.unref?.()
  }

  /** Cheap hook for user activity: after midnight, the first request refreshes the check-in. */
  async touch(source = 'request') {
    if (this.stopped || !this.enabled) return undefined
    if (!this.bridge.sessionUsable()) return undefined
    if (this.running || this.retryTimer) return undefined
    if (!this.stateLoaded) await this.loadState()
    if (this.stateMatchesToday() && FINAL_STATUSES.has(this.state.status)) return undefined
    return this.run({ force: false, source }).catch(() => undefined)
  }

  /** Called by the host after login/logout. */
  async onAuthChange() {
    this.clearRetry()
    this.attempts = 0
    this.attemptDate = null
    if (this.stopped || !this.enabled) return undefined
    if (!this.bridge.sessionUsable()) return undefined
    return this.run({ force: false, source: 'login' }).catch(() => undefined)
  }

  async run({ force = false, source = 'timer', now = this.now() } = {}) {
    if (this.running) return this.running
    const task = (async () => {
      await this.loadState()
      return this._run({ force, source, now })
    })().catch(error => {
      return {
        ok: false,
        status: 'failed',
        claimed: false,
        already: false,
        amount: null,
        businessDate: beijingDate(now),
        resetsAt: '',
        checkedAt: new Date(now).toISOString(),
        code: error?.code || 'UNKNOWN',
        error: error?.message ?? String(error),
      }
    })
    this.running = task
    try {
      return await task
    } finally {
      if (this.running === task) this.running = null
    }
  }

  async _run({ force, source, now }) {
    const at = now instanceof Date ? now : new Date(now)
    const today = beijingDate(at)
    if (!this.bridge.sessionUsable()) {
      return this.bridge.ensureDailyCheckin({ force, now: at })
    }
    const sessionHash = this.currentSessionHash()
    if (this.attemptDate !== today) {
      this.attemptDate = today
      this.attempts = 0
    }
    try {
      if (!force && this.stateMatchesToday(at) && FINAL_STATUSES.has(this.state.status)) {
        return publicResult({
          ok: true,
          status: this.state.status,
          claimed: this.state.claimed,
          already: this.state.already,
          amount: this.state.amount,
          businessDate: this.state.businessDate,
          resetsAt: this.state.resetsAt,
          daily: this.state.daily,
          permanent: this.state.permanent,
          checkedAt: this.state.checkedAt,
          message: this.state.message,
        }, { cached: true })
      }
      const result = await this.bridge.ensureDailyCheckin({ force, now: at })
      if (result.status !== 'skipped') {
        const record = {
          version: 1,
          date: today,
          businessDate: result.businessDate || today,
          sessionHash,
          status: result.status,
          claimed: Boolean(result.claimed),
          already: Boolean(result.already),
          amount: result.amount ?? null,
          resetsAt: result.resetsAt || '',
          daily: result.daily ?? null,
          permanent: result.permanent ?? null,
          checkedAt: result.checkedAt || at.toISOString(),
          source,
          ...(result.message ? { message: result.message } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.code ? { code: result.code } : {}),
        }
        this.state = record
        try {
          await writeJsonPrivate(this.statePath, record)
        } catch (error) {
          this.log?.warn?.(`[loomy-dsh] 写入签到状态失败：${error?.message ?? error}`)
        }
      }
      if (result.ok && FINAL_STATUSES.has(result.status)) {
        this.attempts = 0
        this.clearRetry()
        if (result.status === 'claimed') {
          this.log?.info?.(`[loomy-dsh] 今日 Loomy 签到成功，获得 ${result.amount ?? 0} 积分（${result.businessDate || today}）`)
        } else if (result.status === 'already' && source === 'startup') {
          this.log?.info?.(`[loomy-dsh] 今日 Loomy 已签到（${result.businessDate || today}）`)
        }
        this.hooks?.onResult?.(publicResult(result, { source }))
        return publicResult(result, { source })
      }
      if (!result.ok) {
        this.attempts += 1
        const retryable = !result.authExpired && result.code !== 'AUTH' && result.code !== 'CHECKIN_NOT_CLAIMED'
        const maxRetries = Math.max(0, Number(this.config.checkinRetryMax) || 0)
        if (retryable && this.attempts <= maxRetries && !this.stopped) {
          const baseMs = Math.max(10, Number(this.config.checkinRetryMs) || 60000)
          const delay = Math.min(MAX_BACKOFF_MS, baseMs * 2 ** (this.attempts - 1))
          this.clearRetry()
          this.retryAt = new Date(at.getTime() + delay)
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null
            this.run({ force: false, source: 'retry' }).catch(() => {})
          }, delay)
          this.retryTimer.unref?.()
          this.log?.warn?.(`[loomy-dsh] Loomy 签到失败（${result.error || result.code || '未知错误'}），${Math.round(delay / 1000)} 秒后重试（${this.attempts}/${maxRetries}）`)
        } else if (retryable) {
          this.clearRetry()
          this.log?.warn?.(`[loomy-dsh] Loomy 签到失败（${result.error || result.code || '未知错误'}），今日不再自动重试`)
        } else {
          this.clearRetry()
          this.log?.warn?.(`[loomy-dsh] Loomy 签到失败：${result.error || result.code || '未知错误'}`)
        }
      }
      this.hooks?.onResult?.(publicResult(result, { source }))
      return publicResult(result, { source })
    } finally {
      if (!this.stopped && this.enabled && this.bridge.sessionUsable()) this.armMidnight()
    }
  }

  /** Snapshot for status tooling and the local console. */
  view() {
    const today = beijingDate(this.now())
    const loggedIn = Boolean(this.bridge?.sessionUsable?.())
    if (!loggedIn) {
      return {
        loggedIn: false,
        enabled: this.enabled,
        date: today,
        businessDate: today,
        status: 'idle',
        claimed: false,
        already: false,
        amount: null,
        resetsAt: '',
        checkedAt: null,
        source: '',
        running: Boolean(this.running),
        retrying: Boolean(this.retryTimer),
      }
    }
    const state = this.state && this.stateMatchesToday() ? this.state : null
    return {
      loggedIn: true,
      enabled: this.enabled,
      date: today,
      businessDate: state?.businessDate || today,
      status: String(state?.status || 'idle'),
      claimed: Boolean(state?.claimed),
      already: Boolean(state?.already),
      amount: state?.amount ?? null,
      resetsAt: String(state?.resetsAt || ''),
      daily: state?.daily ?? null,
      permanent: state?.permanent ?? null,
      checkedAt: state?.checkedAt || null,
      source: String(state?.source || ''),
      running: Boolean(this.running),
      retrying: Boolean(this.retryTimer),
      ...(this.retryAt ? { nextRetryAt: this.retryAt.toISOString() } : {}),
      ...(state?.message ? { message: String(state.message) } : {}),
      ...(state?.error ? { error: String(state.error) } : {}),
      ...(state?.code ? { code: String(state.code) } : {}),
    }
  }
}
