import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startMockLoomy } from './mock-upstream.mjs'
import { getConfig, LoomyBridge } from '../src/loomy.mjs'
import { createLoomyAdapter, buildWireMessages, buildWireTools, convertUsage, iterSseData, modelInfo } from '../src/adapter.mjs'

async function setup() {
  const mock = await startMockLoomy()
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loomy-adapter-'))
  const config = getConfig({
    LOOMY_STATE_DIR: stateDir,
    LOOMY_ACCOUNT_BASE: mock.url,
    LOOMY_MODEL_BASE: mock.url + '/api/v1',
    LOOMY_POINTS_URL: mock.url + '/points',
    LOOMY_WORKSPACE_BASE: mock.url + '/api/workspace',
    LOOMY_GUI_PORT: '0',
    LOOMY_PROXY_PORT: '0',
    LOOMY_MODEL_CACHE_TTL: '0',
  })
  const bridge = new LoomyBridge(config)
  const cleanup = async () => {
    await mock.close()
    await fs.rm(stateDir, { recursive: true, force: true })
  }
  return { mock, stateDir, config, bridge, cleanup }
}
async function login(bridge, mock) {
  await bridge.saveAuth({ session: mock.state.session, userid: 'u-1', phone: '13800138000', loginid: '13800138000', source: 'sms', obtained_at: Math.floor(Date.now() / 1000), expire_at: Math.floor(Date.now() / 1000) + 3600 })
}
async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('buildWireMessages maps DSH messages onto Loomy/OpenAI wire messages', () => {
  const wire = buildWireMessages({
    system: 'SYS',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'DEV' }, { type: 'tool-addition', tools: [] }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'user', content: [{ type: 'image', image: {} }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' }, { type: 'tool-call', id: 'c1', name: 'f', arguments: '{"x":1}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'res' }] },
      { role: 'tool', source: { callId: 'c2' }, isError: true, content: [] },
      { role: 'assistant', content: [] },
    ],
  })
  assert.deepEqual(wire, [
    { role: 'system', content: 'SYS' },
    { role: 'system', content: 'DEV' },
    { role: 'user', content: 'hi' },
    { role: 'user', content: '[图片]' },
    { role: 'assistant', content: 't', reasoning_content: 'r', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'res' },
    { role: 'tool', tool_call_id: 'c2', content: '工具执行失败' },
  ])
})

test('buildWireTools + convertUsage + modelInfo', () => {
  assert.equal(buildWireTools([]), undefined)
  assert.deepEqual(buildWireTools([{ name: 't', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } }]), [
    { type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } } },
  ])
  const usage = convertUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 30, total_tokens: 120, completion_tokens_details: { reasoning_tokens: 5 } })
  assert.equal(usage.inputTokens, 70)
  assert.equal(usage.outputTokens, 20)
  assert.equal(usage.cacheReadTokens, 30)
  assert.equal(usage.reasoningTokens, 5)
  assert.equal(usage.totalTokens, 120)
  assert.equal(convertUsage(undefined), undefined)
  const info = modelInfo('loomy', { id: 'deepseek-v3', name: 'DeepSeek V3', context: 65536, raw: { capabilities: { reasoning: true } } })
  assert.equal(info.provider, 'loomy')
  assert.equal(info.context.contextWindow, 65536)
  assert.deepEqual(info.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
})

test('iterSseData handles multi-line data, comments, CRLF and [DONE]', async () => {
  async function* source() {
    yield 'data: {"a":1}\r\n\r\n: keepalive\n\ndata: {"b":'
    yield '2}\n\ndata: not-json\n\ndata: [DONE]\n\ndata: {"after":true}\n\n'
  }
  const payloads = await collect(iterSseData(source()))
  assert.deepEqual(payloads, [{ a: 1 }, { b: 2 }])
})

test('adapter exposes provider info, model list, resolution and prepareCall', async () => {
  const { mock, bridge, cleanup } = await setup()
  try {
    const adapter = createLoomyAdapter(bridge)
    assert.deepEqual(adapter.providerInfo('loomy'), { id: 'loomy', name: 'Loomy' })
    const retry = adapter.providerRetryPolicy()
    assert.equal(retry.mode, 'normal')
    assert.equal(retry.maxRetries, 5)
    assert.ok(retry.retryableCodes.includes('RATE_LIMIT'))
    // DSH treats the return value as an already-resolved policy and reads the
    // backoff fields from the top level.
    assert.deepEqual(Object.keys(retry).sort(), ['initialDelayMs', 'jitterRatio', 'maxDelayMs', 'maxRetries', 'mode', 'retryableCodes'])
    assert.equal(retry.initialDelayMs, 5000)
    assert.equal(retry.maxDelayMs, 20000)
    assert.equal(retry.jitterRatio, 0.2)
    // Reproduce DSH's normal-mode delay computation with the policy consumed
    // as-is; the llm/retry event payload must stay finite and JSON-clean.
    for (let attempt = 1; attempt <= retry.maxRetries; attempt++) {
      const localDelay = Math.min(retry.initialDelayMs * 2 ** (attempt - 1), retry.maxDelayMs)
      const jitter = 1 - retry.jitterRatio + 2 * retry.jitterRatio * Math.random()
      const delayMs = Math.round(localDelay * jitter)
      assert.ok(Number.isSafeInteger(delayMs) && delayMs > 0)
      const eventData = { retryId: 'r', turn: 1, step: 1, provider: 'loomy', mode: 'normal', policyKey: 'k', retry: attempt, maxRetries: retry.maxRetries, delayMs, failure: { message: 'mock busy', code: 'RATE_LIMIT', status: 429 } }
      assert.deepEqual(JSON.parse(JSON.stringify(eventData)), eventData)
    }
    // logged out → empty catalog, no throw
    assert.deepEqual(await adapter.listModels('loomy'), [])
    await login(bridge, mock)
    const models = await adapter.listModels('loomy')
    assert.deepEqual(models.map(m => m.id), ['deepseek-v3', 'qwen4-plus'])
    assert.ok(models.every(m => m.provider === 'loomy'))
    assert.deepEqual(models[0].context, { contextWindow: 65536 })
    assert.deepEqual(models[0].reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
    assert.equal(models[1].reasoning, undefined)

    const resolved = await adapter.resolveModel('loomy', 'deepseek-v3')
    assert.equal(resolved.name, 'DeepSeek V3')
    assert.equal(resolved.description, 'Loomy · deepseek-v3')
    const unknown = await adapter.resolveModel('loomy', 'ghost')
    assert.equal(unknown.id, 'ghost')
    assert.equal(unknown.context, undefined)

    const handle = await adapter.prepareCall('loomy', 'deepseek-v3')
    assert.equal(handle.model.id, 'deepseek-v3')
    assert.equal(handle.model.context.contextWindow, 65536)
    assert.equal(typeof handle.stream, 'function')
    const chunks = await collect(handle.stream({ model: 'deepseek-v3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], system: 'S', maxTokens: 256, temperature: 0.2, tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }], reasoningEffort: 'high' }))
    const types = chunks.map(c => c.type)
    assert.equal(types[0], 'block-start')
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
    assert.equal(text, '你好，Loomy！')
    assert.equal(reasoning, '先想一下，再回答。')
    const ends = chunks.filter(c => c.type === 'block-end')
    assert.deepEqual(ends.map(c => c.block), [{ type: 'reasoning', text: '先想一下，再回答。' }, { type: 'text', text: '你好，Loomy！' }])
    const usage = chunks.find(c => c.type === 'usage')
    assert.deepEqual(usage.usage, { inputTokens: 8, outputTokens: 3, cacheReadTokens: 4, reasoningTokens: 2, totalTokens: 15 })
    const finish = chunks.at(-1)
    assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' } })

    // verify what was actually sent upstream
    const chatReq = mock.requests.filter(r => r.path === '/api/v1/chat/completions').at(-1)
    assert.equal(chatReq.headers['loomy-version'], '0.9.39')
    assert.equal(chatReq.body.model, 'deepseek-v3')
    assert.equal(chatReq.body.stream, true)
    assert.equal(chatReq.body.max_tokens, 256)
    assert.equal(chatReq.body.temperature, 0.2)
    assert.equal(chatReq.body.reasoning_effort, 'high')
    assert.equal(chatReq.body.messages[0].role, 'system')
    assert.equal(chatReq.body.messages[0].content, 'S')
    assert.equal(chatReq.body.messages[1].content, 'hello')
    assert.equal(chatReq.body.tools[0].function.name, 'get_weather')
  } finally {
    await cleanup()
  }
})

test('adapter streams tool calls and resolves model names from DSH ids', async () => {
  const { mock, bridge, cleanup } = await setup()
  try {
    await login(bridge, mock)
    const adapter = createLoomyAdapter(bridge)
    const handle = await adapter.prepareCall('loomy', 'custom-local:deepseek-v3')
    const chunks = await collect(handle.stream({
      model: 'custom-local:deepseek-v3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TOOLTEST' }] }],
      tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    }))
    const start = chunks.find(c => c.type === 'block-start' && c.blockType === 'tool-call')
    assert.ok(start)
    const deltas = chunks.filter(c => c.type === 'tool-call-delta')
    assert.equal(deltas[0].id, 'call_1')
    assert.equal(deltas[0].name, 'get_weather')
    assert.equal(deltas.map(d => d.argumentsDelta).join(''), '{"city":"北京"}')
    const end = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.deepEqual(end.block, { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
    const chatReq = mock.requests.filter(r => r.path === '/api/v1/chat/completions').at(-1)
    assert.equal(chatReq.body.model, 'deepseek-v3')
  } finally {
    await cleanup()
  }
})

test('adapter maps logged-out state to an AUTH finish and fires onAuthExpired', async () => {
  const { bridge, cleanup } = await setup()
  try {
    let expired = 0
    const adapter = createLoomyAdapter(bridge, { onAuthExpired: () => { expired += 1 } })
    const chunks = await collect(adapter.stream({ provider: 'loomy', model: 'deepseek-v3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].type, 'finish')
    assert.equal(chunks[0].reason.kind, 'error')
    assert.equal(chunks[0].reason.failure.code, 'AUTH')
    assert.equal(expired, 1)
  } finally {
    await cleanup()
  }
})

test('adapter stream error failures stay lossless JSON for DSH retry events', async () => {
  const { mock, bridge, cleanup } = await setup()
  try {
    await login(bridge, mock)
    const adapter = createLoomyAdapter(bridge)
    const chunks = await collect(adapter.stream({
      provider: 'loomy',
      model: 'deepseek-v3',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'STREAMERROR' }] }],
    }))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'error')
    assert.deepEqual(finish.reason.failure, { message: 'mock busy', code: 'SERVER' })
    assert.ok(!Object.hasOwn(finish.reason.failure, 'status'))
    // DSH's llm-retry event logger deep-compares after a strict JSON round-trip.
    assert.deepEqual(JSON.parse(JSON.stringify(chunks)), chunks)
  } finally {
    await cleanup()
  }
})
