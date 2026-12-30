import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLoomyTools } from '../src/tools.mjs'

const SUPPORTED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'title', 'default', 'minimum', 'maximum',
  'minLength', 'maxLength', 'pattern', 'examples', 'readOnly', 'writeOnly', 'deprecated',
])
const SUPPORTED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])
const FORBIDDEN_KEYWORDS = ['anyOf', 'allOf', 'not', 'nullable', '$ref', '$defs', 'definitions', 'patternProperties', 'propertyNames', 'if', 'then', 'else']

function walk(node, path, issues) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${path}[${i}]`, issues))
    return
  }
  if (!node || typeof node !== 'object') return
  for (const key of Object.keys(node)) {
    if (key === 'properties' && node.properties && typeof node.properties === 'object') {
      for (const [prop, sub] of Object.entries(node.properties)) walk(sub, `${path}.properties.${prop}`, issues)
      continue
    }
    if (FORBIDDEN_KEYWORDS.includes(key)) issues.push(`${path}.${key}: unsupported keyword`)
    else if (!SUPPORTED_KEYWORDS.has(key)) issues.push(`${path}.${key}: keyword outside the DSH tool schema subset`)
    const value = node[key]
    if (key === 'type') {
      if (Array.isArray(value)) issues.push(`${path}.type: type arrays are not supported by DSH`)
      else if (!SUPPORTED_TYPES.has(value)) issues.push(`${path}.type: unknown type ${String(value)}`)
    } else if (key === 'additionalProperties') {
      if (typeof value !== 'boolean') issues.push(`${path}.additionalProperties: must be a boolean`)
    } else if (key === 'oneOf') {
      if (!Array.isArray(value)) issues.push(`${path}.oneOf: must be an array`)
      else walk(value, `${path}.oneOf`, issues)
    } else if (key === 'items') {
      walk(value, `${path}.${key}`, issues)
    }
  }
}

function fakeBridge() {
  return {
    modelCache: { models: [], at: 0 },
    authView: () => ({ loggedIn: false }),
    getConfig: () => ({}),
  }
}

const tools = createLoomyTools({
  bridge: fakeBridge(),
  config: { stateDir: '/tmp/loomy-test', bridgePort: 7705, consolePort: 6800 },
  getInfo: () => ({
    pluginVersion: '1.2.1', consoleUrl: 'http://127.0.0.1:6800/', bridgeUrl: 'http://127.0.0.1:7705/v1',
    consolePort: 6800, bridgePort: 7705, modelCount: 0, stateDir: '/tmp/loomy-test',
  }),
})

test('all seven loomy_* tools are defined with unique names and factories', () => {
  const names = tools.map(t => t.name)
  assert.deepEqual(names, ['loomy_status', 'loomy_models', 'loomy_quota', 'loomy_chat', 'loomy_checkin', 'loomy_bridge_health', 'loomy_login_help'])
  assert.equal(new Set(names).size, names.length)
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
})

test('input and output schemas stay inside the JSON Schema subset DSH accepts', () => {
  for (const tool of tools) {
    const issues = []
    walk(tool.parameters, `${tool.name}.parameters`, issues)
    walk(tool.output.schema, `${tool.name}.output.schema`, issues)
    assert.deepEqual(issues, [], issues.join('\n'))
  }
})

test('models/quota/checkin tools accept a boolean force flag and nothing is required', () => {
  for (const name of ['loomy_models', 'loomy_quota', 'loomy_checkin']) {
    const tool = tools.find(t => t.name === name)
    assert.equal(tool.parameters.properties.force.type, 'boolean')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(tool.parameters.required, undefined)
  }
})

test('chat tool requires prompt and exposes the optional fields', () => {
  const chat = tools.find(t => t.name === 'loomy_chat')
  assert.deepEqual(chat.parameters.required, ['prompt'])
  assert.deepEqual(Object.keys(chat.parameters.properties).sort(), ['max_tokens', 'model', 'prompt', 'system'])
})

test('every tool renders a non-empty text block through its render(args, value)', () => {
  for (const tool of tools) {
    const blocks = tool.output.render({}, { loggedIn: false, expired: false, ok: false }, {})
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${tool.name} render must return blocks`)
    for (const b of blocks) {
      assert.equal(b.type, 'text')
      assert.equal(typeof b.text, 'string')
      assert.ok(b.text.length > 0)
    }
  }
})

test('loomy_checkin renders success, already-claimed and failure results', () => {
  const checkin = tools.find(t => t.name === 'loomy_checkin')
  const render = (value) => checkin.output.render({}, value, {}).map(b => b.text).join('\n')
  assert.match(render({ ok: true, status: 'claimed', amount: 2000, businessDate: '2026-12-28' }), /签到成功.*2000/)
  assert.match(render({ ok: true, status: 'already', amount: 2000, businessDate: '2026-12-28' }), /今日已签到/)
  assert.match(render({ ok: false, error: 'session expired', code: 'AUTH' }), /签到失败.*session expired/)
  assert.match(render({ ok: true, status: 'inactive', message: '不在活动范围' }), /暂不可签到/)
})

test('loomy_login_help renders the console root URL and reflects login state', () => {
  const help = tools.find(t => t.name === 'loomy_login_help')
  const render = (value) => help.output.render({}, value, {}).map(b => b.text).join('\n')
  const loggedOut = render({ ok: true, consoleUrl: 'http://127.0.0.1:6800/', loggedIn: false })
  assert.match(loggedOut, /尚未登录/)
  assert.match(loggedOut, /控制台地址：http:\/\/127\.0\.0\.1:6800\//)
  assert.doesNotMatch(loggedOut, /token=/)
  assert.match(loggedOut, /无需手动在 URL 里拼接 token/)
  assert.match(loggedOut, /短信登录/)
  const loggedIn = render({ ok: true, consoleUrl: 'http://127.0.0.1:6800/', loggedIn: true })
  assert.match(loggedIn, /当前已登录/)
  assert.doesNotMatch(loggedIn, /尚未登录/)
  assert.doesNotMatch(loggedIn, /步骤：/)
})
