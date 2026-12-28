/**
 * Loomy gateway client (pure Node, no third-party dependencies).
 * Ported from qiaoqiao-loomy-model-bridge v1.1.1 (scripts/loomy.py).
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_VERSION = '1.2.1'
export const PROVIDER_ID = 'loomy'

const DEFAULT_AK_ID = '2thryby66wxi53sk'
const DEFAULT_AK_SECRET = 'zsak6eadrbawz683wf5r3m2snrwj868r'
const APP_ID = 'GM3LOOMY'
const LOOMY_VERSION = '0.9.39'
const SESSION_EXPIRE = 14 * 24 * 3600
const CLIENT_UA = 'Loomy|Desktop|Electron|macOS'

/** Attribution identity required on every provider model request by DSH. */
const DSH_UA_BASE = `deepseek-harness/0.4.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness)`
const PRODUCT_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/

/** Headers every provider HTTP request carries (DSH attribution contract). */
export function attributionHeaders() {
  const suffix = process.env.DSH_USER_AGENT_SUFFIX
  const ua = suffix && PRODUCT_TOKEN.test(suffix) ? `${DSH_UA_BASE} ${suffix}` : DSH_UA_BASE
  return { 'user-agent': ua }
}

/** Typed error carrying whether the stored Loomy session is no longer usable. */
export class LoomyError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'LoomyError'
    this.code = options.code ?? 'UNKNOWN'
    this.authExpired = Boolean(options.authExpired)
    if (options.status !== undefined) this.status = options.status
  }
}

function stripSlash(value) {
  return String(value).replace(/\/+$/, '')
}

function intEnv(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function getConfig(env = process.env) {
  const accountBase = stripSlash(env.LOOMY_ACCOUNT_BASE || 'https://account.xfinfr.com')
  const modelBase = stripSlash(env.LOOMY_MODEL_BASE || 'https://loomyad.xunfei.cn/api/v1')
  const workspaceBase = stripSlash(env.LOOMY_WORKSPACE_BASE || 'https://loomy.xunfei.cn/api/workspace')
  const pointsUrls = []
  // The v1 endpoint carries both balance and availableBalance; v2 omits
  // availableBalance and is only kept as a fallback.
  for (const url of [env.LOOMY_POINTS_URL, `${modelBase}/points/records`, 'https://loomyad.xunfei.cn/api/v2/points/records']) {
    if (url && !pointsUrls.includes(url)) pointsUrls.push(url)
  }
  const stateDir = env.LOOMY_STATE_DIR || path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'loomy-bridge')
  const clientRoots = []
  const pushRoot = (root) => { if (root && !clientRoots.includes(root)) clientRoots.push(root) }
  if (env.LOCALAPPDATA) pushRoot(path.join(env.LOCALAPPDATA, 'Loomy'))
  if (env.APPDATA) pushRoot(path.join(env.APPDATA, 'Loomy'))
  pushRoot(path.join(os.homedir(), 'AppData', 'Local', 'Loomy'))
  pushRoot(path.join(os.homedir(), 'AppData', 'Roaming', 'Loomy'))
  if (process.platform === 'win32') pushRoot('C:\\Users\\Public\\Loomy')
  return {
    accountBase,
    modelBase,
    workspaceBase,
    pointsUrls,
    stateDir,
    clientRoots,
    akId: env.LOOMY_AK_ID || DEFAULT_AK_ID,
    akSecret: env.LOOMY_AK_SECRET || DEFAULT_AK_SECRET,
    appId: APP_ID,
    loomyVersion: LOOMY_VERSION,
    sessionExpire: SESSION_EXPIRE,
    clientUa: CLIENT_UA,
    modelTtlMs: intEnv(env.LOOMY_MODEL_CACHE_TTL, 300) * 1000,
    pointsTtlMs: intEnv(env.LOOMY_POINTS_CACHE_TTL, 120) * 1000,
    guiPort: intEnv(env.LOOMY_GUI_PORT, 6800),
    bridgePort: intEnv(env.LOOMY_PROXY_PORT, 7705),
    timeoutMs: intEnv(env.LOOMY_TIMEOUT_MS, 300000),
    accountTimeoutMs: 30000,
    autoCheckin: !/^(0|false|off|no)$/i.test(String(env.LOOMY_AUTO_CHECKIN ?? '').trim()),
    checkinRetryMs: intEnv(env.LOOMY_CHECKIN_RETRY_MS, 60000),
    checkinRetryMax: intEnv(env.LOOMY_CHECKIN_RETRY_MAX, 4),
    checkinMidnightDelayMs: intEnv(env.LOOMY_CHECKIN_MIDNIGHT_DELAY_MS, 3000),
  }
}

/** Beijing (UTC+8) calendar day as YYYY-MM-DD. */
export function beijingDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d)
  const pick = type => parts.find(p => p.type === type)?.value ?? ''
  return `${pick('year')}-${pick('month')}-${pick('day')}`
}

/** Milliseconds from `now` until the next Beijing midnight (never negative). */
export function msUntilNextBeijingMidnight(now = new Date()) {
  const current = now instanceof Date ? now : new Date(now)
  const shifted = new Date(current.getTime() + 8 * 3600 * 1000)
  const next = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1) - 8 * 3600 * 1000
  return Math.max(0, next - current.getTime())
}

/* ------------------------------------------------------------------ */
/* Account signing                                                     */
/* ------------------------------------------------------------------ */

/** RFC 3986 escaping, including !'()* which encodeURIComponent leaves alone. */
export function escapeRfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

export function escapedPath(pathname) {
  let p = String(pathname)
  if (!p.startsWith('/')) p = '/' + p
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p.split('/').map((segment, index) => (index === 0 ? '' : escapeRfc3986(segment))).join('/')
}

export function signAccount({ method, path: pathname, body = '', date, nonce, akId, akSecret }) {
  const contentMd5 = body ? createHash('md5').update(body, 'utf8').digest('base64') : ''
  const stringToSign = [
    String(method).toUpperCase(),
    escapedPath(pathname),
    '',
    contentMd5,
    'application/json',
    date,
    nonce,
    '',
    '',
  ].join('\n')
  const signature = createHmac('sha1', akSecret).update(stringToSign, 'utf8').digest('base64')
  return {
    authorization: `account ${akId}:${signature}`,
    contentMd5,
    stringToSign,
    headers: {
      authorization: `account ${akId}:${signature}`,
      date,
      nonce,
      'content-type': 'application/json',
      accept: 'application/json',
      ...(contentMd5 ? { 'content-md5': contentMd5 } : {}),
    },
  }
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const AUTH_EXPIRED_CODES = new Set(['020002', '100002', '401', '403'])

function isAuthExpiredCode(code) {
  return AUTH_EXPIRED_CODES.has(String(code ?? ''))
}

export function normalizePhone(raw) {
  let digits = String(raw ?? '').replace(/\D/g, '')
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2)
  if (!/^1\d{10}$/.test(digits)) {
    throw new LoomyError('手机号格式不正确，需要 11 位中国大陆手机号（也可以带 86 前缀）')
  }
  return digits
}

export function maskPhone(phone) {
  const p = String(phone ?? '')
  if (p.length < 7) return p ? '***' : '-'
  return `${p.slice(0, 3)}****${p.slice(-4)}`
}

export function maskedSession(session) {
  const s = String(session ?? '')
  if (!s) return '-'
  if (s.length <= 12) return `${s.slice(0, 4)}***`
  return `${s.slice(0, 8)}***${s.slice(-4)}`
}

function positiveInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

async function readJsonFile(file) {
  try {
    const text = await fs.readFile(file, 'utf8')
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function readJsonFileSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

export async function writeJsonPrivate(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await fs.rename(tmp, file)
  try { await fs.chmod(file, 0o600) } catch { /* Windows: mode is best effort */ }
}

/** AbortSignal combining the caller's signal with a timeout. */
function withTimeout(signal, timeoutMs) {
  const parts = []
  if (signal) parts.push(signal)
  if (timeoutMs > 0 && typeof AbortSignal.timeout === 'function') parts.push(AbortSignal.timeout(timeoutMs))
  if (parts.length === 0) return undefined
  if (parts.length === 1) return parts[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(parts)
  return signal
}

function transportError(error, externalSignal) {
  if (externalSignal?.aborted) return new LoomyError('请求已取消', { code: 'ABORTED' })
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new LoomyError('Loomy 请求超时', { code: 'TIMEOUT' })
  }
  return new LoomyError(`无法连接 Loomy 网关：${error?.message ?? error}`, { code: 'TRANSPORT' })
}

function errorMessageFromBody(body, fallback) {
  const b = asRecord(body)
  const nested = asRecord(b.error)
  const msg = nested.message ?? nested.msg ?? b.message ?? b.msg ?? b.desc ?? b.description ?? b.errorMsg ?? b.error_msg
  if (typeof msg === 'string' && msg.trim()) return msg.trim()
  if (typeof b.error === 'string' && b.error.trim()) return b.error.trim()
  return fallback
}

function gatewayErrorFromBody(status, body, rawText) {
  const b = asRecord(body)
  const code = String(b.code ?? b.errorCode ?? b.error_code ?? '')
  const message = errorMessageFromBody(body, rawText?.slice(0, 500) || `Loomy 网关返回 HTTP ${status}`)
  const authExpired = status === 401 || status === 403 || isAuthExpiredCode(code)
  let failureCode = 'HTTP_' + status
  if (authExpired) failureCode = 'AUTH'
  else if (status === 402) failureCode = 'QUOTA'
  else if (status === 429) failureCode = 'RATE_LIMIT'
  else if (status === 408 || status === 504) failureCode = 'TIMEOUT'
  else if (status >= 500) failureCode = 'SERVER'
  return new LoomyError(message, { code: failureCode, authExpired, status })
}

function metricOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

function workspaceErrorFromBody(status, body, rawText) {
  const b = asRecord(body)
  const nested = asRecord(b.data)
  const code = String(b.code ?? b.errorCode ?? b.error_code ?? nested.code ?? '')
  const upperCode = code.toUpperCase()
  const message = errorMessageFromBody(body, rawText?.slice(0, 500) || `Loomy 签到接口返回 HTTP ${status}`)
  const authExpired = status === 401 || status === 403 || isAuthExpiredCode(code)
    || ['UNAUTHENTICATED', 'UNAUTHORIZED', 'TOKEN_EXPIRED', 'SESSION_EXPIRED', 'INVALID_TOKEN', 'AUTH'].includes(upperCode)
  let failureCode = 'HTTP_' + status
  if (authExpired) failureCode = 'AUTH'
  else if (status === 429 || upperCode === 'RATE_LIMIT' || upperCode === 'TOO_MANY_REQUESTS') failureCode = 'RATE_LIMIT'
  else if (status === 408 || status === 504) failureCode = 'TIMEOUT'
  else if (status >= 500) failureCode = 'SERVER'
  return new LoomyError(message, { code: failureCode, authExpired, status })
}

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */

export function normalizeModel(raw) {
  if (typeof raw === 'string') return { id: raw, name: raw, raw: { id: raw }, context: undefined }
  const r = asRecord(raw)
  const id = String(r.id ?? r.model ?? r.model_id ?? r.modelId ?? r.name ?? '').trim()
  const name = String(r.name ?? r.display_name ?? r.displayName ?? r.model_name ?? id).trim() || id
  const context = positiveInt(r.context_length ?? r.context_window ?? r.contextWindow ?? r.max_context_length ?? r.maxContextLength ?? r.context)
  return { id, name, raw: r, context }
}

export function isImageModel(model) {
  const id = String(model?.id ?? '').toLowerCase()
  const name = String(model?.name ?? '').toLowerCase()
  const raw = asRecord(model?.raw)
  const type = String(raw.type ?? raw.model_type ?? raw.modelType ?? '').toLowerCase()
  if (type === 'image' || type.includes('image') || type === 'text-to-image' || type === 'image-generation') return true
  const outs = raw.output_modalities ?? raw.outputModalities
  if (Array.isArray(outs) && outs.some(v => String(v).toLowerCase() === 'image')) return true
  return /image|seedream|seedance|hy-image/.test(id) || /image|seedream|seedance|hy-image/.test(name)
}

export function modelFlags(model) {
  const raw = asRecord(model?.raw)
  const cap = asRecord(raw.capabilities)
  const flags = []
  if (cap.reasoning || cap.thinking || raw.supports_reasoning || raw.supportsReasoning) flags.push('思考')
  if (cap.vision || raw.supports_vision || raw.supportsVision) flags.push('视觉')
  if (cap.function_calling || cap.functionCalling || cap.tool_call || cap.toolCalling || cap.tools) flags.push('工具')
  if (cap.streaming || raw.supports_streaming || raw.supportsStreaming) flags.push('流式')
  if (isImageModel(model)) flags.push('生图')
  return flags
}

/* ------------------------------------------------------------------ */
/* Bridge client                                                       */
/* ------------------------------------------------------------------ */

export class LoomyBridge {
  constructor(config = getConfig()) {
    this.config = config
    this.authPath = path.join(config.stateDir, 'auth.json')
    this.smsPath = path.join(config.stateDir, 'sms.json')
    const loaded = readJsonFileSync(this.authPath)
    this.auth = loaded && typeof loaded.session === 'string' && loaded.session ? loaded : null
    this.modelCache = { at: 0, models: [] }
    this.modelInflight = null
    this.pointsCache = { at: 0, session: '', data: null }
    this.checkinInflight = null
    this.lastCheckin = null
  }

  /* ----- auth state ----- */

  sessionUsable() {
    if (!this.auth?.session) return false
    if (this.auth.expire_at && Number(this.auth.expire_at) * 1000 < Date.now()) return false
    return true
  }

  authView() {
    const a = this.auth
    return {
      loggedIn: Boolean(a?.session),
      mask: a?.session ? maskedSession(a.session) : '-',
      account: a?.phone || a?.loginid || a?.userid || '-',
      source: a?.source || '',
      obtainedAt: a?.obtained_at ?? null,
      expireAt: a?.expire_at ?? null,
      expired: Boolean(a?.session) && !this.sessionUsable(),
    }
  }

  async saveAuth(auth) {
    await writeJsonPrivate(this.authPath, auth)
    this.auth = auth
    this.lastCheckin = null
    this.clearCaches()
  }

  clearCaches() {
    this.modelCache = { at: 0, models: [] }
    this.pointsCache = { at: 0, session: '', data: null }
  }

  async clearAuth() {
    this.auth = null
    this.lastCheckin = null
    this.clearCaches()
    try { await fs.rm(this.authPath, { force: true }) } catch { /* ignore */ }
  }

  /* ----- account API ----- */

  async accountCall(pathname, param, { signal } = {}) {
    const body = JSON.stringify({
      base: {
        appid: this.config.appId,
        modelid: 'Web',
        version: '1.0.0',
        devid: 'web',
        ua: this.config.clientUa,
        traceid: randomBytes(8).toString('hex'),
      },
      param,
    })
    const date = new Date().toUTCString()
    const nonce = randomUUID()
    const signed = signAccount({
      method: 'POST', path: pathname, body, date, nonce, akId: this.config.akId, akSecret: this.config.akSecret,
    })
    const url = this.config.accountBase + (pathname.startsWith('/') ? pathname : '/' + pathname)
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { ...signed.headers, ...attributionHeaders() },
        body,
        signal: withTimeout(signal, this.config.accountTimeoutMs),
      })
    } catch (error) {
      throw transportError(error, signal)
    }
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch {
      throw new LoomyError(`Loomy 账号服务返回了无法解析的响应（HTTP ${res.status}）`, { code: res.ok ? 'INVALID_RESPONSE' : 'HTTP_' + res.status, status: res.status })
    }
    const code = String(json?.code ?? '')
    if (code && code !== '000000') {
      const message = errorMessageFromBody(json, `Loomy 账号服务错误：${code}`) || `Loomy 账号服务错误：${code}`
      throw new LoomyError(message, { code, authExpired: isAuthExpiredCode(code), status: res.status })
    }
    if (!res.ok) {
      throw new LoomyError(errorMessageFromBody(json, `Loomy 账号服务返回 HTTP ${res.status}`), { code: 'HTTP_' + res.status, authExpired: res.status === 401 || res.status === 403, status: res.status })
    }
    return json
  }

  /* ----- gateway ----- */

  gatewayHeaders(session, purpose = 'chat.message') {
    const traceId = randomBytes(16).toString('hex')
    const spanId = randomBytes(8).toString('hex')
    return {
      authorization: `Bearer ${session}`,
      token: session,
      traceparent: `00-${traceId}-${spanId}-01`,
      'loomy-version': this.config.loomyVersion,
      'x-loomy-request-purpose': purpose,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...attributionHeaders(),
    }
  }

  gatewayUrl(pathname) {
    if (/^https?:\/\//i.test(pathname)) return pathname
    return this.config.modelBase + (pathname.startsWith('/') ? pathname : '/' + pathname)
  }

  /** GET a gateway JSON endpoint. Returns the unwrapped `data` payload. */
  async gatewayGet(pathname, { session, purpose = 'chat.message', signal, timeoutMs = 60000 } = {}) {
    const token = session ?? this.auth?.session
    if (!token) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    let res
    try {
      res = await fetch(this.gatewayUrl(pathname), {
        method: 'GET',
        headers: this.gatewayHeaders(token, purpose),
        signal: withTimeout(signal, timeoutMs),
      })
    } catch (error) {
      throw transportError(error, signal)
    }
    const text = await res.text()
    let json
    try { json = text ? JSON.parse(text) : {} } catch {
      if (!res.ok) throw new LoomyError(`Loomy 网关返回 HTTP ${res.status}`, { code: res.status >= 500 ? 'SERVER' : 'HTTP_' + res.status, status: res.status, authExpired: res.status === 401 || res.status === 403 })
      throw new LoomyError('Loomy 网关返回了无法解析的响应', { code: 'INVALID_RESPONSE', status: res.status })
    }
    if (!res.ok) throw gatewayErrorFromBody(res.status, json, text)
    const code = String(json?.code ?? '')
    if (code && !['000000', '0', '200'].includes(code)) {
      const authExpired = isAuthExpiredCode(code) || res.status === 401 || res.status === 403
      const status = authExpired ? 401 : res.status
      throw new LoomyError(errorMessageFromBody(json, `Loomy 网关错误：${code}`), { code: authExpired ? 'AUTH' : code, authExpired, status })
    }
    return json && typeof json === 'object' && 'data' in json && !('choices' in json) ? json.data : json
  }

  async fetchModels(force = false, { signal } = {}) {
    if (!this.sessionUsable()) return []
    const now = Date.now()
    if (!force && this.modelCache.models.length > 0 && now - this.modelCache.at < this.config.modelTtlMs) return this.modelCache.models
    if (this.modelInflight) {
      try { await this.modelInflight } catch { /* refresh below when forced */ }
      if (!force) return this.modelCache.models
    }
    const session = this.auth.session
    const inflight = (async () => {
      const data = await this.gatewayGet('/models', { session, purpose: 'chat.message', signal })
      let list
      if (Array.isArray(data)) list = data
      else if (Array.isArray(data?.data)) list = data.data
      else if (Array.isArray(data?.models)) list = data.models
      else throw new LoomyError('Loomy /models 响应格式不符合预期', { code: 'INVALID_RESPONSE' })
      const models = list.map(normalizeModel).filter(m => m.id)
      this.modelCache = { at: Date.now(), models }
      return models
    })()
    this.modelInflight = inflight
    try {
      return await inflight
    } finally {
      if (this.modelInflight === inflight) this.modelInflight = null
    }
  }

  textModels(models) {
    return models.filter(m => !isImageModel(m))
  }

  async resolveModelId(requested, { includeImage = false, force = false, signal } = {}) {
    if (!this.sessionUsable()) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    let wanted = String(requested ?? 'auto').trim()
    if (wanted.startsWith('custom-local:')) wanted = wanted.slice('custom-local:'.length)
    const all = await this.fetchModels(force, { signal })
    const models = includeImage ? all : this.textModels(all)
    if (models.length === 0) throw new LoomyError('没有可用的 Loomy 文本模型。请确认已登录 Loomy，且账号下存在可用模型。', { code: 'NO_MODELS' })
    if (wanted === '' || wanted.toLowerCase() === 'auto') return models[0].id
    const lower = wanted.toLowerCase()
    let hit = models.find(m => m.id === wanted)
      || models.find(m => m.id.toLowerCase() === lower)
      || models.find(m => m.name === wanted)
      || models.find(m => m.name.toLowerCase() === lower)
    if (!hit) {
      const partial = models.filter(m => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower))
      if (partial.length === 1) hit = partial[0]
    }
    if (!hit) throw new LoomyError(`未找到模型：${wanted}。可用模型：${models.map(m => m.id).join(', ')}`, { code: 'MODEL_NOT_FOUND' })
    return hit.id
  }

  buildChatPayload({ model, messages, stream, maxTokens, temperature, thinking, reasoningEffort, extra = {} }) {
    const payload = { model, messages, stream: Boolean(stream) }
    if (maxTokens !== undefined && maxTokens !== null && Number.isFinite(Number(maxTokens))) payload.max_tokens = Math.floor(Number(maxTokens))
    if (temperature !== undefined && temperature !== null && Number.isFinite(Number(temperature))) payload.temperature = Number(temperature)
    if (thinking === true || thinking === 'on') payload.enable_thinking = true
    else if (thinking === false || thinking === 'off') payload.enable_thinking = false
    if (reasoningEffort) payload.reasoning_effort = String(reasoningEffort)
    return { ...payload, ...extra }
  }

  /** POST /chat/completions, non-streaming. Returns the parsed gateway JSON. */
  async gatewayChat(payload, { signal } = {}) {
    const token = this.auth?.session
    if (!this.sessionUsable()) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    let res
    try {
      res = await fetch(this.gatewayUrl('/chat/completions'), {
        method: 'POST',
        headers: this.gatewayHeaders(token, 'chat.message'),
        body: JSON.stringify(payload),
        signal: withTimeout(signal, this.config.timeoutMs),
      })
    } catch (error) {
      throw transportError(error, signal)
    }
    const text = await res.text()
    let json
    try { json = text ? JSON.parse(text) : {} } catch {
      if (!res.ok) throw gatewayErrorFromBody(res.status, {}, text)
      throw new LoomyError('Loomy 聊天接口返回了无法解析的响应', { code: 'INVALID_RESPONSE', status: res.status })
    }
    if (!res.ok) throw gatewayErrorFromBody(res.status, json, text)
    const code = String(json?.code ?? '')
    if (code && !['000000', '0', '200'].includes(code)) {
      const authExpired = isAuthExpiredCode(code) || res.status === 401 || res.status === 403
      throw new LoomyError(errorMessageFromBody(json, `Loomy 网关错误：${code}`), { code: authExpired ? 'AUTH' : code, authExpired, status: authExpired ? 401 : res.status })
    }
    const data = json && typeof json === 'object' && 'data' in json && json.data && typeof json.data === 'object' && !('choices' in json) ? json.data : json
    if (data?.error) throw gatewayErrorFromBody(400, data, text)
    return data
  }

  /** Open a streaming /chat/completions request. Caller must consume/close `res.body`. */
  async openChatStream(payload, { signal } = {}) {
    const token = this.auth?.session
    if (!this.sessionUsable()) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    let res
    try {
      res = await fetch(this.gatewayUrl('/chat/completions'), {
        method: 'POST',
        headers: this.gatewayHeaders(token, 'chat.message'),
        body: JSON.stringify({ ...payload, stream: true }),
        signal,
      })
    } catch (error) {
      throw transportError(error, signal)
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let json = {}
      try { json = text ? JSON.parse(text) : {} } catch { /* keep raw */ }
      throw gatewayErrorFromBody(res.status, json, text)
    }
    return res
  }

  /* ----- quota ----- */

  async fetchPoints(force = false) {
    if (!this.sessionUsable()) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    const session = this.auth.session
    if (!force && this.pointsCache.data && this.pointsCache.session === session && Date.now() - this.pointsCache.at < this.config.pointsTtlMs) {
      return this.pointsCache.data
    }
    let lastError
    for (const url of this.config.pointsUrls) {
      try {
        const data = await this.gatewayGet(url, { session, purpose: 'chat.message', timeoutMs: 30000 })
        if (data && typeof data === 'object') {
          this.pointsCache = { at: Date.now(), session, data }
          return data
        }
      } catch (error) {
        lastError = error
        if (error?.authExpired) break
      }
    }
    throw lastError ?? new LoomyError('无法获取 Loomy 积分信息', { code: 'UNKNOWN' })
  }

  quotaView(points) {
    return {
      balance: points?.balance ?? points?.availableBalance ?? points?.points ?? '-',
      daily: points?.dailyBalance ?? points?.daily ?? '-',
      available: points?.availableBalance ?? points?.balance ?? '-',
    }
  }

  /* ----- daily check-in (workspace API) ----- */

  workspaceUrl(pathname) {
    if (/^https?:\/\//i.test(pathname)) return pathname
    return this.config.workspaceBase + (pathname.startsWith('/') ? pathname : '/' + pathname)
  }

  workspaceHeaders(session) {
    return {
      token: session,
      accept: 'application/json',
      'content-type': 'application/json',
      ...attributionHeaders(),
    }
  }

  async workspaceRequest(method, pathname, { body, session, signal, timeoutMs = 30000 } = {}) {
    const token = session ?? this.auth?.session
    if (!token) throw new LoomyError('尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。', { code: 'AUTH', authExpired: true })
    let res
    try {
      res = await fetch(this.workspaceUrl(pathname), {
        method,
        headers: this.workspaceHeaders(token),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: withTimeout(signal, timeoutMs),
      })
    } catch (error) {
      throw transportError(error, signal)
    }
    const text = await res.text()
    let json
    try { json = text ? JSON.parse(text) : {} } catch {
      throw new LoomyError(`Loomy 签到接口返回了无法解析的响应（HTTP ${res.status}）`, {
        code: res.ok ? 'INVALID_RESPONSE' : 'HTTP_' + res.status, status: res.status,
      })
    }
    const b = asRecord(json)
    const code = String(b.code ?? '')
    const explicitFailure = b.success === false || (b.success !== true && code !== '' && !['0', '000000', '200'].includes(code))
    if (!res.ok || explicitFailure) throw workspaceErrorFromBody(res.status, json, text)
    return json && typeof json === 'object' && 'data' in json ? json.data : json
  }

  async fetchPointsSummary({ session, signal } = {}) {
    return this.workspaceRequest('GET', '/auth/points-summary', { session, signal })
  }

  async claimDailyCheckin(businessDate, { session, signal } = {}) {
    const date = String(businessDate ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LoomyError('签到日期格式不正确，需要 YYYY-MM-DD', { code: 'INVALID_ARGUMENT' })
    return this.workspaceRequest('POST', '/points/daily-check-in', { session, signal, body: { businessDate: date } })
  }

  async _ensureDailyCheckin({ session, sessionHash, businessDate, checkedAt, signal }) {
    let result
    try {
      const summary = asRecord(await this.fetchPointsSummary({ session, signal }))
      const checkIn = asRecord(summary.dailyCheckIn)
      const status = String(checkIn.status ?? '').toLowerCase()
      const base = {
        ok: true,
        status,
        claimed: false,
        already: false,
        amount: metricOrNull(checkIn.amount),
        businessDate: String(checkIn.businessDate ?? businessDate),
        resetsAt: String(checkIn.resetsAt ?? ''),
        daily: metricOrNull(summary.daily),
        permanent: metricOrNull(summary.permanent),
        checkedAt,
      }
      if (status === 'claimed') {
        result = { ...base, status: 'already', already: true }
      } else if (status === 'available') {
        const claimed = asRecord(await this.claimDailyCheckin(base.businessDate, { session, signal }))
        const claimedIn = asRecord(claimed.dailyCheckIn)
        const claimedStatus = String(claimedIn.status ?? '').toLowerCase()
        const claimedBase = {
          ...base,
          amount: metricOrNull(claimedIn.amount) ?? base.amount,
          businessDate: String(claimedIn.businessDate ?? base.businessDate),
          resetsAt: String(claimedIn.resetsAt ?? base.resetsAt),
        }
        if (claimedStatus === 'claimed') {
          result = { ...claimedBase, ok: true, status: 'claimed', claimed: true }
        } else {
          result = {
            ...claimedBase,
            ok: false,
            status: claimedStatus || 'failed',
            code: 'CHECKIN_NOT_CLAIMED',
            error: `Loomy 签到接口未确认领取成功（status=${claimedStatus || 'unknown'}）`,
          }
        }
      } else if (status === 'inactive') {
        result = { ...base, ok: true, status: 'inactive', message: '今日暂不可签到（账号不在活动范围内或活动未开放）。' }
      } else {
        result = {
          ...base,
          ok: false,
          status: status || 'failed',
          code: 'INVALID_RESPONSE',
          error: `Loomy 签到接口返回了未知状态：${status || '(empty)'}`,
        }
      }
    } catch (error) {
      result = {
        ok: false,
        status: 'failed',
        claimed: false,
        already: false,
        amount: null,
        businessDate,
        resetsAt: '',
        daily: null,
        permanent: null,
        checkedAt,
        code: error?.code || 'UNKNOWN',
        error: error?.message ?? String(error),
        ...(error?.authExpired ? { authExpired: true } : {}),
      }
    }
    if (this.auth?.session === session) this.lastCheckin = { date: businessDate, sessionHash, result }
    return result
  }

  async ensureDailyCheckin({ force = false, now = new Date(), signal } = {}) {
    const businessDate = beijingDate(now)
    const checkedAt = new Date(now).toISOString()
    if (!this.sessionUsable()) {
      return {
        ok: false,
        status: 'skipped',
        skipped: true,
        claimed: false,
        already: false,
        amount: null,
        businessDate,
        resetsAt: '',
        daily: null,
        permanent: null,
        checkedAt,
        code: 'AUTH',
        authExpired: true,
        error: '尚未登录 Loomy，请先打开本地 Loomy 控制台完成登录。',
      }
    }
    const session = this.auth.session
    const sessionHash = createHash('sha256').update(session).digest('hex').slice(0, 16)
    const prior = this.lastCheckin
    if (!force && prior && prior.date === businessDate && prior.sessionHash === sessionHash && ['claimed', 'already', 'inactive'].includes(prior.result?.status)) {
      return { ...prior.result, cached: true }
    }
    if (this.checkinInflight) return this.checkinInflight
    const task = this._ensureDailyCheckin({ session, sessionHash, businessDate, checkedAt, signal })
    this.checkinInflight = task
    try {
      return await task
    } finally {
      if (this.checkinInflight === task) this.checkinInflight = null
    }
  }

  /* ----- login ----- */

  async sendSmsCode(phone) {
    const p = normalizePhone(phone)
    const res = await this.accountCall('/login/phone/sendMsgCode', { ccode: '86', phone: p, expire: 300 })
    const data = asRecord(res?.data ?? res)
    const msgid = data.msgid ?? data.msgId ?? data.id
    if (!msgid) throw new LoomyError('Loomy 账号服务没有返回短信消息 ID', { code: 'INVALID_RESPONSE' })
    await writeJsonPrivate(this.smsPath, { phone: p, msgid: String(msgid), sent_at: Math.floor(Date.now() / 1000) })
    return { msgid: String(msgid), mask: maskPhone(p), phone: p }
  }

  async verifySmsCode(phone, code) {
    const sms = await readJsonFile(this.smsPath)
    if (!sms?.msgid) throw new LoomyError('请先发送短信验证码')
    const p = normalizePhone(phone || sms.phone)
    const mcode = String(code ?? '').trim()
    if (!/^\d{4,8}$/.test(mcode)) throw new LoomyError('请输入短信验证码')
    const res = await this.accountCall('/login/phone/checkCode', {
      ccode: '86', phone: p, mcode, msgid: String(sms.msgid), expire: this.config.sessionExpire,
    })
    const data = asRecord(res?.data ?? res)
    const session = data.session ?? data.token ?? asRecord(data.data).session
    if (!session) throw new LoomyError('Loomy 账号服务没有返回登录会话', { code: 'INVALID_RESPONSE' })
    const now = Math.floor(Date.now() / 1000)
    const auth = {
      session: String(session),
      userid: String(data.userid ?? data.userId ?? data.uid ?? ''),
      phone: String(data.phone ?? p),
      loginid: String(data.loginid ?? data.loginId ?? data.login ?? data.phone ?? p),
      source: 'sms',
      obtained_at: now,
      expire_at: now + this.config.sessionExpire,
    }
    await this.saveAuth(auth)
    try { await fs.rm(this.smsPath, { force: true }) } catch { /* ignore */ }
    return auth
  }

  /** Validate a session against /models with gateway headers, then persist it. */
  async saveSession(session, source, extra = {}) {
    const value = String(session ?? '').trim()
    if (value.length < 10) throw new LoomyError('Session 太短，无法作为 Loomy 登录会话使用')
    await this.gatewayGet('/models', { session: value, purpose: 'chat.message', timeoutMs: 30000 })
    const now = Math.floor(Date.now() / 1000)
    const auth = {
      session: value,
      userid: String(extra.userid ?? ''),
      phone: String(extra.phone ?? ''),
      loginid: String(extra.loginid ?? ''),
      source,
      obtained_at: now,
      expire_at: now + this.config.sessionExpire,
    }
    await this.saveAuth(auth)
    return auth
  }

  /** Scan a local Loomy client profile for an existing session. Only call on explicit user action. */
  async importFromClient(clientRoot) {
    const roots = clientRoot ? [path.resolve(String(clientRoot))] : this.config.clientRoots
    const files = []
    for (const root of roots) await this.findAuthFiles(root, files, 0)
    const seen = new Set()
    for (const file of files) {
      const parsed = await readJsonFile(file)
      if (parsed === undefined) continue
      for (const candidate of extractSessions(parsed)) {
        if (seen.has(candidate)) continue
        seen.add(candidate)
        try {
          const auth = await this.saveSession(candidate, 'client')
          return { auth, file }
        } catch { /* try next candidate */ }
      }
    }
    throw new LoomyError('没有在本机 Loomy 客户端中找到可用的登录会话。请改用短信验证码或手动导入 Session。', { code: 'NOT_FOUND' })
  }

  async findAuthFiles(dir, out, depth) {
    if (depth > 4 || out.length > 200) return
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await this.findAuthFiles(full, out, depth + 1)
      } else if (entry.isFile() && entry.name === 'auth-session.json') {
        const lower = full.replace(/\\/g, '/').toLowerCase()
        if (lower.includes('/userdata/auth-session.json') || depth <= 1) out.push(full)
      }
    }
  }
}

/** Pull session-like strings out of a parsed local client auth file, without logging them. */
export function extractSessions(value, depth = 0, out = []) {
  if (depth > 6 || out.length > 20) return out
  if (typeof value === 'string') {
    if (value.length > 30) out.push(value)
    return out
  }
  if (!value || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) extractSessions(item, depth + 1, out)
    return out
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      if (/session/i.test(key) && item.length > 30 && !/expire|time|date|url|path/i.test(key)) out.push(item)
    } else {
      extractSessions(item, depth + 1, out)
    }
  }
  return out
}

/** Default DSH plugin state directory (for docs / tests / diagnostics). */
export function defaultStateDir(env = process.env) {
  return path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'loomy-bridge')
}
