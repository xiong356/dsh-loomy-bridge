import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { startMockLoomy } from './mock-upstream.mjs'
import {
  attributionHeaders, getConfig, signAccount, escapeRfc3986,
  normalizeModel, isImageModel, modelFlags, extractSessions, LoomyBridge, LoomyError,
} from '../src/loomy.mjs'

async function mkState() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'loomy-test-'))
}
function testConfig(mock, stateDir) {
  return getConfig({
    LOOMY_STATE_DIR: stateDir,
    LOOMY_ACCOUNT_BASE: mock.url,
    LOOMY_MODEL_BASE: mock.url + '/api/v1',
    LOOMY_POINTS_URL: mock.url + '/points',
    LOOMY_WORKSPACE_BASE: mock.url + '/api/workspace',
    LOOMY_GUI_PORT: '0',
    LOOMY_PROXY_PORT: '0',
    LOOMY_MODEL_CACHE_TTL: '0',
    LOOMY_POINTS_CACHE_TTL: '0',
  })
}

test('attribution headers carry the DSH user agent', () => {
  const h = attributionHeaders()
  assert.match(h['user-agent'], /^deepseek-harness\/\d+\.\d+\.\d+(?:-rc\.\d+)? \(\+https:\/\/github\.com\/deepseek-ai\/deepseek-harness\)/)
  assert.ok(!('authorization' in h))
})

test('account signing produces AK/SK + date headers deterministically', () => {
  const signed = signAccount({
    method: 'POST', path: '/login/phone/sendMsgCode', body: '{"a":1}',
    date: 'Mon, 01 Jan 2024 00:00:00 GMT', nonce: 'nonce-1', akId: 'ak', akSecret: 'sk',
  })
  assert.equal(signed.headers.date, 'Mon, 01 Jan 2024 00:00:00 GMT')
  assert.equal(signed.headers.nonce, 'nonce-1')
  assert.match(signed.headers.authorization, /^account ak:/)
  assert.equal(signed.headers.authorization, signed.authorization)
  assert.equal(signed.headers['content-type'], 'application/json')
  assert.equal(signed.headers['content-md5'], createHash('md5').update('{"a":1}').digest('base64'))
  // 9 line canonical string: method, escaped path, empty, md5, content-type, date, nonce, '', ''
  assert.equal(signed.stringToSign.split('\n').length, 9)
  assert.equal(signed.stringToSign.split('\n')[0], 'POST')
  assert.equal(signed.stringToSign.split('\n')[1], '/login/phone/sendMsgCode')
  // escaping rules
  assert.equal(escapeRfc3986("a b!*'()~"), 'a%20b%21%2A%27%28%29~')
})

test('model normalization, image detection and flags', () => {
  assert.deepEqual(normalizeModel('abc'), { id: 'abc', name: 'abc', raw: { id: 'abc' }, context: undefined })
  const m = normalizeModel({ id: 'deepseek-v3', name: 'DeepSeek V3', context_length: 65536, capabilities: { reasoning: true, vision: true, function_calling: true } })
  assert.equal(m.context, 65536)
  assert.deepEqual(modelFlags(m), ['思考', '视觉', '工具'])
  assert.equal(isImageModel({ id: 'seedream-2', raw: {} }), true)
  assert.equal(isImageModel({ id: 'x', raw: { output_modalities: ['image'] } }), true)
  assert.equal(isImageModel(m), false)
})

test('SMS login → models → quota → chat → logout (mock upstream)', async () => {
  const mock = await startMockLoomy()
  const stateDir = await mkState()
  const bridge = new LoomyBridge(testConfig(mock, stateDir))
  try {
    assert.equal(bridge.authView().loggedIn, false)
    assert.deepEqual(await bridge.fetchModels(), [])
    await assert.rejects(() => bridge.fetchPoints(), (e) => e instanceof LoomyError && e.code === 'AUTH')

    const sent = await bridge.sendSmsCode('13800138000')
    assert.equal(sent.mask, '138****8000')
    assert.equal(sent.msgid, 'msgid-1')

    await assert.rejects(() => bridge.verifySmsCode('13800138000', '000000'), (e) => e instanceof LoomyError)
    const auth = await bridge.verifySmsCode('13800138000', '123456')
    assert.equal(auth.source, 'sms')
    assert.equal(auth.userid, 'u-1')
    assert.equal(bridge.authView().loggedIn, true)
    const raw = JSON.parse(await fs.readFile(path.join(stateDir, 'auth.json'), 'utf8'))
    assert.equal(raw.session, mock.state.session)
    // send-msg request headers carried AK/signature and attribution UA
    const smsReq = mock.requests.find(r => r.path === '/login/phone/sendMsgCode')
    assert.ok(smsReq.headers.authorization)
    assert.match(smsReq.headers['user-agent'], /deepseek-harness\//)

    const models = await bridge.fetchModels()
    assert.equal(models.length, 3)
    assert.deepEqual(bridge.textModels(models).map(m => m.id), ['deepseek-v3', 'qwen4-plus'])
    assert.equal(await bridge.resolveModelId('auto'), 'deepseek-v3')
    assert.equal(await bridge.resolveModelId('custom-local:Qwen4 Plus'), 'qwen4-plus')
    assert.equal(await bridge.resolveModelId('deep'), 'deepseek-v3')
    await assert.rejects(() => bridge.resolveModelId('does-not-exist'), /未找到模型/)
    // gateway request headers
    const modelsReq = mock.requests.find(r => r.path === '/api/v1/models')
    assert.equal(modelsReq.headers['loomy-version'], '0.9.39')
    assert.equal(modelsReq.headers['x-loomy-request-purpose'], 'chat.message')
    assert.match(modelsReq.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)

    const points = await bridge.fetchPoints()
    assert.deepEqual(bridge.quotaView(points), { balance: 123.5, daily: 20, available: 100 })

    const payload = bridge.buildChatPayload({ model: 'deepseek-v3', messages: [{ role: 'user', content: 'hi' }], stream: false, maxTokens: 100, temperature: 0.5, thinking: true })
    assert.equal(payload.max_tokens, 100)
    assert.equal(payload.enable_thinking, true)
    const chat = await bridge.gatewayChat(payload)
    assert.equal(chat.choices[0].message.content, '你好，我是 Loomy 测试模型')
    assert.equal(chat.choices[0].message.reasoning_content, '这是测试思考')

    await bridge.clearAuth()
    assert.equal(bridge.authView().loggedIn, false)
    await assert.rejects(() => fs.access(path.join(stateDir, 'sms.json')))
  } finally {
    await mock.close()
    await fs.rm(stateDir, { recursive: true, force: true })
  }
})

test('manual session import and client-directory import', async () => {
  const mock = await startMockLoomy()
  const stateDir = await mkState()
  const clientDir = await mkState()
  const bridge = new LoomyBridge(testConfig(mock, stateDir))
  try {
    await assert.rejects(() => bridge.saveSession('short', 'manual'), /Session 太短/)
    const saved = await bridge.saveSession('sess_manual_' + 'b'.repeat(30), 'manual')
    assert.equal(saved.source, 'manual')
    assert.equal(bridge.authView().loggedIn, true)

    await bridge.clearAuth()
    await fs.mkdir(path.join(clientDir, 'UserData'), { recursive: true })
    await fs.writeFile(path.join(clientDir, 'UserData', 'auth-session.json'), JSON.stringify({ session: 'sess_client_' + 'c'.repeat(30), expired_at: 999 }))
    const imported = await bridge.importFromClient(clientDir)
    assert.equal(imported.auth.source, 'client')
    assert.equal(imported.auth.session, 'sess_client_' + 'c'.repeat(30))
    assert.equal(bridge.authView().loggedIn, true)
  } finally {
    await mock.close()
    await fs.rm(stateDir, { recursive: true, force: true })
    await fs.rm(clientDir, { recursive: true, force: true })
  }
})

test('extractSessions pulls session strings and ignores metadata keys', () => {
  const found = extractSessions({ a: 'x'.repeat(40), nested: { session: 'y'.repeat(40), sessionExpire: 12345, session_time: 'z'.repeat(40) }, list: ['w'.repeat(40)] })
  assert.deepEqual(found, ['y'.repeat(40), 'w'.repeat(40)])
  assert.deepEqual(extractSessions({ shorter: 'abc' }), [])
})

test('expired auth stops model fetches without network', async () => {
  const stateDir = await mkState()
  const bridge = new LoomyBridge(getConfig({ LOOMY_STATE_DIR: stateDir, LOOMY_MODEL_BASE: 'http://127.0.0.1:1/api/v1' }))
  try {
    await bridge.saveAuth({ session: 'sess_expired_' + 'd'.repeat(30), source: 'manual', obtained_at: 1, expire_at: 2 })
    assert.equal(bridge.sessionUsable(), false)
    assert.equal(bridge.authView().expired, true)
    assert.deepEqual(await bridge.fetchModels(), [])
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true })
  }
})
