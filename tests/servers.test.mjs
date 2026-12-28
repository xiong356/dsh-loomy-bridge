import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMockLoomy } from './mock-upstream.mjs'
import { getConfig, LoomyBridge, PLUGIN_VERSION } from '../src/loomy.mjs'
import { startConsoleServer, startBridgeServer, loadConsoleHtml } from '../src/servers.mjs'
import { createLoomyTools } from '../src/tools.mjs'

async function setup() {
  const mock = await startMockLoomy()
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loomy-servers-'))
  const config = getConfig({
    LOOMY_STATE_DIR: stateDir,
    LOOMY_ACCOUNT_BASE: mock.url,
    LOOMY_MODEL_BASE: mock.url + '/api/v1',
    LOOMY_POINTS_URL: mock.url + '/points',
    LOOMY_WORKSPACE_BASE: mock.url + '/api/workspace',
    LOOMY_GUI_PORT: '0',
    LOOMY_PROXY_PORT: '0',
    LOOMY_MODEL_CACHE_TTL: '300',
    LOOMY_POINTS_CACHE_TTL: '120',
  })
  const bridge = new LoomyBridge(config)
  const cleanup = async () => {
    await mock.close()
    await fs.rm(stateDir, { recursive: true, force: true })
  }
  return { mock, stateDir, config, bridge, cleanup }
}
async function login(bridge, mock) {
  const now = Math.floor(Date.now() / 1000)
  await bridge.saveAuth({ session: mock.state.session, userid: 'u-1', phone: '13800138000', loginid: '13800138000', source: 'sms', obtained_at: now, expire_at: now + 3600 })
}
const auth = (token) => ({ authorization: 'Bearer ' + token, 'content-type': 'application/json' })
function parseSse(text) {
  return text.split('\n\n').map(block => block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n')).filter(Boolean).map(s => JSON.parse(s))
}

test('console HTML injects token and guards APIs', async () => {
  const html = await loadConsoleHtml('tok-123')
  assert.ok(html.includes('tok-123'))
  assert.ok(!html.includes('__LOOMY_TOKEN__'))
  assert.ok(!html.includes('__LOOMY_PLUGIN_VERSION__'))
  assert.ok(html.includes(PLUGIN_VERSION))
  assert.ok(html.includes('Loomy'))
})

test('console server: status, sms login, models, quota, chat, stream, import, logout', async () => {
  const { mock, config, bridge, cleanup } = await setup()
  let authChanges = 0
  let lastAuth = 'unset'
  const consoleSrv = await startConsoleServer({
    bridge, config,
    hooks: { onAuthChange: (a) => { authChanges += 1; lastAuth = a } },
  })
  try {
    const base = `http://127.0.0.1:${consoleSrv.port}`
    assert.equal(consoleSrv.meta.consolePort, consoleSrv.port)

    const page = await fetch(base + '/')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /text\/html/)
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    const html = await page.text()
    assert.ok(html.includes(consoleSrv.token))
    assert.ok(!html.includes('__LOOMY_TOKEN__'))

    // API requires the injected bearer token (or ?token=)
    let res = await fetch(base + '/api/status')
    assert.equal(res.status, 401)
    res = await fetch(base + '/api/status', { headers: { authorization: 'Bearer wrong' } })
    assert.equal(res.status, 401)
    res = await fetch(base + '/api/status?token=' + consoleSrv.token)
    assert.equal(res.status, 200)
    let json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.loggedIn, false)
    assert.equal(json.meta.consolePort, consoleSrv.port)

    // cross-origin browser pages rejected even with token
    res = await fetch(base + '/api/status', { headers: { ...auth(consoleSrv.token), origin: 'http://evil.example' } })
    assert.equal(res.status, 403)
    res = await fetch(base + '/api/status', { headers: { ...auth(consoleSrv.token), origin: 'http://127.0.0.1:' + consoleSrv.port } })
    assert.equal(res.status, 200)

    // logged-out models → empty list, no error
    res = await fetch(base + '/api/models', { headers: auth(consoleSrv.token) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.deepEqual(json.models, [])

    // sms send + verify
    res = await fetch(base + '/api/sms/send', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ phone: '13800138000' }) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.mask, '138****8000')
    assert.equal(json.msgid, 'msgid-1')
    res = await fetch(base + '/api/sms/verify', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ phone: '13800138000', code: '000000' }) })
    assert.equal(res.status, 400)
    json = await res.json()
    assert.equal(json.ok, false)
    res = await fetch(base + '/api/sms/verify', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ phone: '13800138000', code: '123456' }) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.loggedIn, true)
    assert.equal(json.account, '138****8000')
    assert.equal(authChanges, 1)
    assert.equal(lastAuth.source, 'sms')

    // status now logged in
    res = await fetch(base + '/api/status', { headers: auth(consoleSrv.token) })
    json = await res.json()
    assert.equal(json.loggedIn, true)
    assert.equal(json.account, '13800138000')
    assert.equal(json.source, 'sms')
    assert.equal(json.expired, false)

    // models (all, annotated)
    res = await fetch(base + '/api/models', { headers: auth(consoleSrv.token) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.total, 3)
    const byId = Object.fromEntries(json.models.map(m => [m.id, m]))
    assert.deepEqual(byId['deepseek-v3'].flags, ['思考', '工具'])
    assert.equal(byId['deepseek-v3'].context, 65536)
    assert.equal(byId['deepseek-v3'].image, false)
    assert.equal(byId['seedream-2'].image, true)
    assert.deepEqual(byId['seedream-2'].flags, ['生图'])
    // cached fetch: the second call hits cache (gateway saw one /models)
    const modelHits = mock.requests.filter(r => r.path === '/api/v1/models').length
    await fetch(base + '/api/models?force=1', { headers: auth(consoleSrv.token) })
    assert.equal(mock.requests.filter(r => r.path === '/api/v1/models').length, modelHits + 1)

    // quota
    res = await fetch(base + '/api/quota', { headers: auth(consoleSrv.token) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.balance, 123.5)
    assert.equal(json.daily, 20)
    assert.equal(json.available, 100)
    assert.equal(json.raw.availableBalance, 100)

    // non-stream chat
    res = await fetch(base + '/api/chat', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ message: 'hi', model: 'auto' }) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.model, 'deepseek-v3')
    assert.equal(json.content, '你好，我是 Loomy 测试模型')
    assert.equal(json.reasoning, '这是测试思考')
    assert.equal(json.finish_reason, 'stop')
    assert.deepEqual(json.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    // empty message
    res = await fetch(base + '/api/chat', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ message: '  ' }) })
    assert.equal(res.status, 400)
    // invalid json
    res = await fetch(base + '/api/chat', { method: 'POST', headers: auth(consoleSrv.token), body: '{bad' })
    assert.equal(res.status, 400)

    // stream chat
    res = await fetch(base + '/api/chat/stream', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ message: 'hi', model: 'deepseek-v3' }) })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const events = parseSse(await res.text())
    assert.equal(events[0].model, 'deepseek-v3')
    assert.equal(events.filter(e => e.reasoning).map(e => e.reasoning).join(''), '先想一下，再回答。')
    assert.equal(events.filter(e => e.content).map(e => e.content).join(''), '你好，Loomy！')
    const done = events.at(-1)
    assert.equal(done.done, true)
    assert.equal(done.finish_reason, 'stop')
    assert.deepEqual(done.usage, { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4, reasoningTokens: 2, totalTokens: 15 })

    // manual session import
    await bridge.clearAuth()
    res = await fetch(base + '/api/session/import', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ session: 'sess_manual_' + 'b'.repeat(30) }) })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(bridge.auth.source, 'manual')

    // client directory import
    const clientDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loomy-client-'))
    try {
      await fs.mkdir(path.join(clientDir, 'UserData'), { recursive: true })
      await fs.writeFile(path.join(clientDir, 'UserData', 'auth-session.json'), JSON.stringify({ session: 'sess_client_' + 'c'.repeat(30) }))
      res = await fetch(base + '/api/client/import', { method: 'POST', headers: auth(consoleSrv.token), body: JSON.stringify({ path: clientDir }) })
      json = await res.json()
      assert.equal(json.ok, true)
      assert.equal(bridge.auth.source, 'client')
    } finally {
      await fs.rm(clientDir, { recursive: true, force: true })
    }

    // logout
    res = await fetch(base + '/api/logout', { method: 'POST', headers: auth(consoleSrv.token), body: '{}' })
    json = await res.json()
    assert.equal(json.ok, true)
    assert.equal(json.loggedIn, false)
    assert.equal(lastAuth, null)
    res = await fetch(base + '/api/status', { headers: auth(consoleSrv.token) })
    json = await res.json()
    assert.equal(json.loggedIn, false)

    // unknown API route
    res = await fetch(base + '/api/nope', { headers: auth(consoleSrv.token) })
    assert.equal(res.status, 404)
  } finally {
    await consoleSrv.close()
    await cleanup()
  }
})

test('bridge server: health, models, chat completions (stream/non-stream), errors', async () => {
  const { mock, config, bridge, cleanup } = await setup()
  const srv = await startBridgeServer({ bridge, config })
  try {
    await login(bridge, mock)
    const base = `http://127.0.0.1:${srv.port}`

    let res = await fetch(base + '/health')
    let json = await res.json()
    assert.equal(res.status, 200)
    assert.equal(json.status, 'ok')
    assert.equal(json.bridge, 'loomy-dsh')
    assert.equal(json.provider, 'loomy')
    assert.equal(json.logged_in, true)
    assert.equal(json.base_url, `http://127.0.0.1:${srv.port}/v1`)

    res = await fetch(base + '/v1/models')
    json = await res.json()
    assert.equal(json.object, 'list')
    assert.deepEqual(json.data.map(m => m.id), ['deepseek-v3', 'qwen4-plus'])
    const first = json.data[0]
    assert.equal(first.object, 'model')
    assert.equal(first.owned_by, 'loomy')
    assert.equal(first.context_length, 65536)
    assert.deepEqual(first.output_modalities, ['text'])
    assert.equal(first.capabilities.tool_call, true)
    assert.equal(first.capabilities.streaming, true)

    // non-stream
    res = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'custom-local:deepseek-v3', messages: [{ role: 'user', content: 'hi' }] }) })
    json = await res.json()
    assert.equal(res.status, 200)
    assert.equal(json.choices[0].message.content, '你好，我是 Loomy 测试模型')
    let chatReq = mock.requests.filter(r => r.path === '/api/v1/chat/completions').at(-1)
    assert.equal(chatReq.body.model, 'deepseek-v3')
    assert.equal(chatReq.body.stream, false)

    // streaming passthrough
    res = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v3', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const text = await res.text()
    assert.ok(text.includes('data: [DONE]'))
    assert.ok(text.includes('你好'))
    chatReq = mock.requests.filter(r => r.path === '/api/v1/chat/completions').at(-1)
    assert.equal(chatReq.body.stream, true)
    assert.equal(chatReq.body.model, 'deepseek-v3')

    // bad requests
    res = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'auto', messages: [] }) })
    assert.equal(res.status, 400)
    json = await res.json()
    assert.equal(json.error.code, 'BAD_REQUEST')
    res = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }) })
    assert.equal(res.status, 404)
    res = await fetch(base + '/nope')
    assert.equal(res.status, 404)
    json = await res.json()
    assert.equal(json.error.code, 'NOT_FOUND')

    // cross origin refused
    res = await fetch(base + '/health', { headers: { origin: 'http://evil.example' } })
    assert.equal(res.status, 403)

    // logged out
    await bridge.clearAuth()
    res = await fetch(base + '/v1/models')
    json = await res.json()
    assert.equal(res.status, 200)
    assert.deepEqual(json.data, [])
    res = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }) })
    assert.equal(res.status, 401)
    json = await res.json()
    assert.equal(json.error.code, 'AUTH')
  } finally {
    await srv.close()
    await cleanup()
  }
})

test('loomy_* tools: schemas, execute results and rendered text', async () => {
  const { mock, config, bridge, cleanup } = await setup()
  const srv = await startBridgeServer({ bridge, config })
  let modelCount = 0
  const tools = createLoomyTools({
    bridge, config,
    getInfo: () => ({
      pluginVersion: PLUGIN_VERSION,
      modelCount,
      consoleUrl: 'http://127.0.0.1:6800/',
      bridgeUrl: `http://127.0.0.1:${srv.port}`,
      stateDir: config.stateDir,
      get token() { return 'unused' },
    }),
  })
  try {
    assert.deepEqual(tools.map(t => t.name), ['loomy_status', 'loomy_models', 'loomy_quota', 'loomy_chat', 'loomy_checkin', 'loomy_bridge_health', 'loomy_login_help'])
    for (const t of tools) {
      assert.equal(typeof t.description, 'string')
      assert.equal(t.parameters.type, 'object')
      assert.equal(typeof t.execute, 'function')
      assert.equal(typeof t.output.render, 'function')
    }

    // logged-out behaviour
    let result = await tools[0].execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.loggedIn, false)
    assert.equal(result.account, '-')
    result = await tools.find(t => t.name === 'loomy_models').execute({}, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUTH')
    result = await tools.find(t => t.name === 'loomy_quota').execute({}, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'AUTH')
    result = await tools.find(t => t.name === 'loomy_chat').execute({ prompt: 'hi' }, {})
    assert.equal(result.ok, false)

    await login(bridge, mock)
    modelCount = 2

    const statusTool = tools.find(t => t.name === 'loomy_status')
    result = await statusTool.execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.loggedIn, true)
    assert.equal(result.account, '13800138000')
    assert.equal(result.modelCount, 2)
    assert.equal(result.consoleUrl, 'http://127.0.0.1:6800/')
    let rendered = statusTool.output.render({}, result)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, new RegExp('Loomy 模型桥 v' + PLUGIN_VERSION.replace(/\./g, '\\.')))
    assert.match(rendered[0].text, /登录状态：已登录/)
    assert.match(rendered[0].text, /13800138000/)

    const modelsTool = tools.find(t => t.name === 'loomy_models')
    result = await modelsTool.execute({ force: true }, {})
    assert.equal(result.ok, true)
    assert.equal(result.total, 2)
    assert.deepEqual(result.models.map(m => m.id), ['deepseek-v3', 'qwen4-plus'])
    assert.deepEqual(result.models[0].flags, ['思考', '工具'])
    rendered = modelsTool.output.render({}, result)
    assert.match(rendered[0].text, /DeepSeek V3（deepseek-v3） 上下文 65536 \[思考 \/ 工具\]/)
    assert.match(rendered[0].text, /Qwen4 Plus（qwen4-plus） 上下文 131072/)
    assert.equal(modelsTool.output.render({}, { ok: false, error: 'boom' })[0].text, '读取模型列表失败：boom')

    const quotaTool = tools.find(t => t.name === 'loomy_quota')
    result = await quotaTool.execute({ force: true }, {})
    assert.equal(result.ok, true)
    assert.equal(result.balance, 123.5)
    assert.equal(result.daily, 20)
    assert.equal(result.available, 100)
    rendered = quotaTool.output.render({}, result)
    assert.match(rendered[0].text, /余额：123\.5/)
    assert.match(rendered[0].text, /每日额度：20/)

    const checkinTool = tools.find(t => t.name === 'loomy_checkin')
    result = await checkinTool.execute({ force: true }, {})
    assert.equal(result.ok, true)
    assert.equal(result.status, 'claimed')
    assert.equal(result.amount, 2000)
    assert.equal(result.businessDate, mock.state.workspace.businessDate)
    assert.equal(mock.state.workspace.checkinCalls, 1)
    rendered = checkinTool.output.render({}, result)
    assert.match(rendered[0].text, /签到成功.*2000/)

    const chatTool = tools.find(t => t.name === 'loomy_chat')
    result = await chatTool.execute({ prompt: 'hi', system: 'SYS', max_tokens: 50 }, {})
    assert.equal(result.ok, true)
    assert.equal(result.model, 'deepseek-v3')
    assert.equal(result.content, '你好，我是 Loomy 测试模型')
    assert.equal(result.reasoning, '这是测试思考')
    assert.equal(result.finishReason, 'stop')
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    rendered = chatTool.output.render({}, result)
    assert.match(rendered[0].text, /【思考过程】/)
    assert.match(rendered[0].text, /你好，我是 Loomy 测试模型/)
    assert.match(rendered[0].text, /输入 10 \/ 输出 5 tokens/)
    const upstream = mock.requests.filter(r => r.path === '/api/v1/chat/completions').at(-1)
    assert.equal(upstream.body.messages[0].role, 'system')
    assert.equal(upstream.body.messages[0].content, 'SYS')
    assert.equal(upstream.body.max_tokens, 50)
    assert.equal(upstream.body.stream, false)
    result = await chatTool.execute({ prompt: '   ' }, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'BAD_REQUEST')
    result = await chatTool.execute({ prompt: 'hi', model: 'ghost' }, {})
    assert.equal(result.ok, false)
    assert.match(result.error, /未找到模型/)

    const healthTool = tools.find(t => t.name === 'loomy_bridge_health')
    result = await healthTool.execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.bridgeReachable, true)
    assert.equal(result.status, 'ok')
    assert.equal(result.loggedIn, true)
    rendered = healthTool.output.render({}, result)
    assert.match(rendered[0].text, /桥接服务：运行中（ok）/)

    const helpTool = tools.find(t => t.name === 'loomy_login_help')
    result = await helpTool.execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.consoleUrl, 'http://127.0.0.1:6800/')
    assert.equal(result.steps.length, 5)
    rendered = helpTool.output.render({}, result)
    assert.match(rendered[0].text, /控制台地址：http:\/\/127\.0\.0\.1:6800\//)
  } finally {
    await srv.close()
    await cleanup()
  }
})
