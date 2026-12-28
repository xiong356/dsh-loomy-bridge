import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMockLoomy } from './mock-upstream.mjs'
import { beijingDate, getConfig, LoomyBridge, msUntilNextBeijingMidnight } from '../src/loomy.mjs'
import { DailyCheckinScheduler } from '../src/checkin.mjs'
import { startConsoleServer } from '../src/servers.mjs'

async function setup(env = {}) {
  const mock = await startMockLoomy()
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loomy-checkin-'))
  const config = getConfig({
    LOOMY_STATE_DIR: stateDir,
    LOOMY_ACCOUNT_BASE: mock.url,
    LOOMY_MODEL_BASE: mock.url + '/api/v1',
    LOOMY_POINTS_URL: mock.url + '/points',
    LOOMY_WORKSPACE_BASE: mock.url + '/api/workspace',
    LOOMY_GUI_PORT: '0',
    LOOMY_PROXY_PORT: '0',
    LOOMY_MODEL_CACHE_TTL: '0',
    LOOMY_POINTS_CACHE_TTL: '0',
    ...env,
  })
  const bridge = new LoomyBridge(config)
  const login = async () => {
    const now = Math.floor(Date.now() / 1000)
    await bridge.saveAuth({
      session: mock.state.session, userid: 'u-1', phone: '13800138000', loginid: '13800138000',
      source: 'sms', obtained_at: now, expire_at: now + 86400,
    })
  }
  const cleanup = async () => {
    await mock.close()
    await fs.rm(stateDir, { recursive: true, force: true })
  }
  return { mock, stateDir, config, bridge, login, cleanup }
}

const silentLog = { info() {}, warn() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('config exposes the workspace base and check-in knobs; Beijing date helpers are exact', () => {
  const defaults = getConfig({ LOOMY_STATE_DIR: 'x' })
  assert.equal(defaults.workspaceBase, 'https://loomy.xunfei.cn/api/workspace')
  assert.equal(defaults.autoCheckin, true)
  assert.equal(defaults.checkinRetryMs, 60000)
  assert.equal(defaults.checkinRetryMax, 4)
  assert.equal(defaults.checkinMidnightDelayMs, 3000)
  const custom = getConfig({
    LOOMY_STATE_DIR: 'x',
    LOOMY_WORKSPACE_BASE: 'http://127.0.0.1:1/api/workspace/',
    LOOMY_AUTO_CHECKIN: 'off',
    LOOMY_CHECKIN_RETRY_MS: '1234',
    LOOMY_CHECKIN_RETRY_MAX: '5',
    LOOMY_CHECKIN_MIDNIGHT_DELAY_MS: '9',
  })
  assert.equal(custom.workspaceBase, 'http://127.0.0.1:1/api/workspace')
  assert.equal(custom.autoCheckin, false)
  assert.equal(custom.checkinRetryMs, 1234)
  assert.equal(custom.checkinRetryMax, 5)
  assert.equal(custom.checkinMidnightDelayMs, 9)
  assert.equal(beijingDate(new Date('2026-12-28T15:59:59Z')), '2026-12-28')
  assert.equal(beijingDate(new Date('2026-12-28T16:00:00Z')), '2026-12-29')
  assert.equal(msUntilNextBeijingMidnight(new Date('2026-12-28T15:59:00Z')), 60000)
  assert.equal(msUntilNextBeijingMidnight(new Date('2026-12-28T16:00:00Z')), 86400000)
})

test('LoomyBridge claims, caches, and reports already-claimed/inactive/auth-failure results', async () => {
  const { mock, bridge, login, cleanup } = await setup()
  try {
    await login()
    const at = new Date('2026-12-28T15:30:00Z') // Beijing 23:30 on 2026-12-28
    mock.state.workspace.businessDate = '2026-12-28'
    mock.state.workspace.status = 'available'

    const first = await bridge.ensureDailyCheckin({ force: true, now: at })
    assert.equal(first.ok, true)
    assert.equal(first.status, 'claimed')
    assert.equal(first.claimed, true)
    assert.equal(first.already, false)
    assert.equal(first.amount, 2000)
    assert.equal(first.businessDate, '2026-12-28')
    assert.equal(typeof first.checkedAt, 'string')
    assert.equal(mock.state.workspace.checkinCalls, 1)
    assert.equal(mock.state.workspace.lastCheckinBody.businessDate, '2026-12-28')
    const checkinRequest = mock.requests.filter(r => r.path === '/api/workspace/points/daily-check-in').at(-1)
    assert.equal(checkinRequest.headers.token, mock.state.session)
    assert.equal(checkinRequest.method, 'POST')

    const cached = await bridge.ensureDailyCheckin({ now: at })
    assert.equal(cached.cached, true)
    assert.equal(cached.status, 'claimed')
    assert.equal(mock.state.workspace.checkinCalls, 1)

    mock.state.workspace.status = 'claimed'
    mock.state.workspace.businessDate = '2026-12-29'
    mock.state.workspace.checkinCalls = 0
    const already = await bridge.ensureDailyCheckin({ force: true, now: new Date('2026-12-29T01:00:00Z') })
    assert.equal(already.ok, true)
    assert.equal(already.status, 'already')
    assert.equal(already.already, true)
    assert.equal(already.claimed, false)
    assert.equal(already.businessDate, '2026-12-29')
    assert.equal(mock.state.workspace.checkinCalls, 0)

    mock.state.workspace.status = 'inactive'
    mock.state.workspace.businessDate = '2026-12-30'
    const inactive = await bridge.ensureDailyCheckin({ force: true, now: new Date('2026-12-30T01:00:00Z') })
    assert.equal(inactive.ok, true)
    assert.equal(inactive.status, 'inactive')
    assert.equal(inactive.claimed, false)

    await assert.rejects(() => bridge.claimDailyCheckin('28/12/2026'), (error) => error.code === 'INVALID_ARGUMENT')

    await bridge.saveAuth({
      session: 'bad-session', userid: 'u-1', phone: '13800138000', loginid: '13800138000',
      source: 'sms', obtained_at: Math.floor(Date.now() / 1000), expire_at: Math.floor(Date.now() / 1000) + 86400,
    })
    mock.state.workspace.status = 'available'
    const bad = await bridge.ensureDailyCheckin({ force: true, now: at })
    assert.equal(bad.ok, false)
    assert.equal(bad.status, 'failed')
    assert.equal(bad.code, 'AUTH')
    assert.equal(bad.authExpired, true)
  } finally {
    await cleanup()
  }
})

test('DailyCheckinScheduler checks once on startup, caches today, and re-checks after Beijing midnight', async () => {
  const { mock, stateDir, config, bridge, login, cleanup } = await setup()
  const clock = { at: new Date('2026-12-28T15:30:00Z') }
  const scheduler = new DailyCheckinScheduler({ bridge, config, now: () => clock.at, log: silentLog })
  try {
    mock.state.workspace.businessDate = '2026-12-28'
    mock.state.workspace.status = 'available'
    await login()
    await scheduler.start()
    assert.equal(mock.state.workspace.checkinCalls, 1)
    let view = scheduler.view()
    assert.equal(view.status, 'claimed')
    assert.equal(view.amount, 2000)
    assert.equal(view.claimed, true)
    assert.equal(view.date, '2026-12-28')
    assert.equal(view.source, 'startup')

    const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'checkin.json'), 'utf8'))
    assert.equal(persisted.date, '2026-12-28')
    assert.equal(persisted.status, 'claimed')
    assert.equal('session' in persisted, false)
    assert.equal(JSON.stringify(persisted).includes(mock.state.session), false)

    await scheduler.touch('request')
    assert.equal(mock.state.workspace.checkinCalls, 1)

    clock.at = new Date('2026-12-29T01:00:00Z')
    mock.state.workspace.status = 'available'
    mock.state.workspace.businessDate = '2026-12-29'
    const touched = await scheduler.touch('request')
    assert.equal(touched.ok, true)
    assert.equal(touched.status, 'claimed')
    assert.equal(mock.state.workspace.checkinCalls, 2)
    view = scheduler.view()
    assert.equal(view.date, '2026-12-29')
    assert.equal(view.status, 'claimed')
    assert.equal(view.source, 'request')
  } finally {
    scheduler.stop()
    await cleanup()
  }
})

test('DailyCheckinScheduler retries transient failures with backoff and stops retrying auth errors', async () => {
  const { mock, config, bridge, login, cleanup } = await setup({
    LOOMY_CHECKIN_RETRY_MS: '20',
    LOOMY_CHECKIN_RETRY_MAX: '2',
  })
  const clock = { at: new Date('2026-12-28T15:30:00Z') }
  const scheduler = new DailyCheckinScheduler({ bridge, config, now: () => clock.at, log: silentLog })
  try {
    mock.state.workspace.businessDate = '2026-12-28'
    mock.state.workspace.status = 'available'
    mock.state.workspace.claimFailures = 2
    await login()
    await scheduler.start()
    let view = scheduler.view()
    assert.equal(view.ok, undefined)
    assert.equal(view.status, 'failed')
    assert.equal(view.retrying, true)
    for (let i = 0; i < 100 && mock.state.workspace.checkinCalls < 3; i += 1) await sleep(20)
    assert.equal(mock.state.workspace.checkinCalls, 3)
    assert.equal(mock.state.workspace.claimFailures, 0)
    view = scheduler.view()
    assert.equal(view.status, 'claimed')
    assert.equal(view.retrying, false)
    assert.equal(view.attempts, undefined)
  } finally {
    scheduler.stop()
  }
  try {
    await bridge.saveAuth({
      session: 'bad-session', userid: 'u-1', phone: '13800138000', loginid: '13800138000',
      source: 'sms', obtained_at: Math.floor(Date.now() / 1000), expire_at: Math.floor(Date.now() / 1000) + 86400,
    })
    mock.state.workspace.status = 'available'
    mock.state.workspace.claimFailures = 0
    mock.state.workspace.checkinCalls = 0
    const fresh = new DailyCheckinScheduler({ bridge, config, now: () => clock.at, log: silentLog })
    try {
      await fresh.start()
      assert.equal(fresh.view().status, 'failed')
      assert.equal(fresh.view().code, 'AUTH')
      await sleep(80)
      assert.equal(mock.state.workspace.checkinCalls, 1)
      assert.equal(fresh.view().retrying, false)
    } finally {
      fresh.stop()
    }
  } finally {
    await cleanup()
  }
})

test('LOOMY_AUTO_CHECKIN=off disables the scheduler, and the console exposes manual check-in', async () => {
  const off = await setup({ LOOMY_AUTO_CHECKIN: 'off' })
  try {
    await off.login()
    const disabled = new DailyCheckinScheduler({ bridge: off.bridge, config: off.config, log: silentLog })
    await disabled.start()
    await disabled.touch('request')
    assert.equal(off.mock.state.workspace.checkinCalls, 0)
    assert.equal(disabled.view().enabled, false)
    disabled.stop()
  } finally {
    await off.cleanup()
  }

  const { mock, config, bridge, login, cleanup } = await setup()
  const clock = { at: new Date('2026-12-28T15:30:00Z') }
  mock.state.workspace.businessDate = '2026-12-28'
  mock.state.workspace.status = 'available'
  const scheduler = new DailyCheckinScheduler({ bridge, config, now: () => clock.at, log: silentLog })
  const srv = await startConsoleServer({ bridge, config, checkin: scheduler })
  try {
    await login()
    const base = `http://127.0.0.1:${srv.port}`
    const headers = { authorization: 'Bearer ' + srv.token, 'content-type': 'application/json' }
    let res = await fetch(base + '/api/checkin', { headers })
    assert.equal(res.status, 200)
    let body = await res.json()
    assert.equal(body.checkin.loggedIn, true)
    assert.equal(body.checkin.status, 'idle')

    res = await fetch(base + '/api/checkin', { method: 'POST', headers, body: JSON.stringify({ force: true }) })
    assert.equal(res.status, 200)
    body = await res.json()
    assert.equal(body.result.ok, true)
    assert.equal(body.result.status, 'claimed')
    assert.equal(body.result.amount, 2000)
    assert.equal(body.checkin.status, 'claimed')
    assert.equal(mock.state.workspace.checkinCalls, 1)

    res = await fetch(base + '/api/checkin', { method: 'POST', headers, body: JSON.stringify({ force: true }) })
    body = await res.json()
    assert.equal(body.result.ok, true)
    assert.equal(body.result.status, 'already')
    assert.equal(body.checkin.status, 'already')
    assert.equal(mock.state.workspace.checkinCalls, 1)
  } finally {
    await srv.close()
    scheduler.stop()
    await cleanup()
  }
})
