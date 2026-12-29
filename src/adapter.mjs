/**
 * DSH LlmAdapter for the Loomy gateway (OpenAI-compatible wire protocol).
 * Plain object, duck-typed against the dsh-llm LlmAdapter contract — no
 * runtime import of @deepseek-ai packages is required.
 */
import { LoomyError, PROVIDER_ID } from './loomy.mjs'

const PROVIDER_DISPLAY_NAME = 'Loomy'

/* ------------------------------------------------------------------ */
/* Message → wire serialization                                        */
/* ------------------------------------------------------------------ */

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
}

function reasoningOf(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'reasoning' && typeof b.text === 'string').map(b => b.text).join('')
}

function toolCallsOf(content) {
  if (!Array.isArray(content)) return []
  return content
    .filter(b => b && b.type === 'tool-call')
    .map((b, i) => ({
      id: String(b.id || `call_${i}`),
      type: 'function',
      function: { name: String(b.name || ''), arguments: String(b.arguments ?? '{}') },
    }))
}

export function buildWireMessages(options) {
  const wire = []
  if (typeof options.system === 'string' && options.system) {
    wire.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const role = message.role
    const content = message.content
    if (role === 'system') {
      const text = textOf(content)
      if (text) wire.push({ role: 'system', content: text })
      continue
    }
    if (role === 'developer') {
      // Tool-addition/tool-removal blocks are projected away: we always declare
      // the complete tool list, so only human-readable developer text remains.
      const text = textOf(content)
      if (text) wire.push({ role: 'system', content: text })
      continue
    }
    if (role === 'user') {
      const text = textOf(content)
      if (text) {
        wire.push({ role: 'user', content: text })
      } else {
        const placeholders = Array.isArray(content)
          ? content.map(b => b?.type === 'image' ? '[图片]' : b?.type === 'file' ? `[文件] ${b.attachment?.name ?? ''}` : '').filter(Boolean).join('\n')
          : ''
        wire.push({ role: 'user', content: placeholders || '' })
      }
      continue
    }
    if (role === 'assistant') {
      const calls = toolCallsOf(content)
      const text = textOf(content)
      const reasoning = reasoningOf(content)
      const entry = { role: 'assistant', content: text }
      if (reasoning) entry.reasoning_content = reasoning
      if (calls.length > 0) entry.tool_calls = calls
      // Skip a completely empty assistant echo.
      if (text || reasoning || calls.length > 0) wire.push(entry)
      continue
    }
    if (role === 'tool') {
      const callId = String(message.toolCallId ?? message.source?.callId ?? '')
      let text = textOf(content)
      if (!text && Array.isArray(content)) {
        text = content.map(b => b?.type === 'text' ? b.text : b?.type === 'image' ? '[图片]' : '').join('')
      }
      const entry = { role: 'tool', tool_call_id: callId, content: text }
      if (message.isError) entry.content = text || '工具执行失败'
      wire.push(entry)
      continue
    }
    // Unknown/forward-compatible role: forward as user text.
    const text = textOf(content)
    if (text) wire.push({ role: 'user', content: text })
  }
  return wire
}

export function buildWireTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools
    .filter(t => t && t.name)
    .map(t => ({
      type: 'function',
      function: {
        name: String(t.name),
        description: String(t.description ?? ''),
        parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
      },
    }))
}

/* ------------------------------------------------------------------ */
/* Usage / finish translation                                          */
/* ------------------------------------------------------------------ */

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function convertUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const prompt = num(raw.prompt_tokens) ?? num(raw.input_tokens)
  const completion = num(raw.completion_tokens) ?? num(raw.output_tokens)
  if (prompt === undefined && completion === undefined) return undefined
  const cached = num(raw.prompt_cache_hit_tokens)
    ?? num(raw.prompt_tokens_details?.cached_tokens)
    ?? num(raw.cache_read_input_tokens)
  const cacheWrite = num(raw.prompt_cache_write_tokens) ?? num(raw.prompt_tokens_details?.cache_write_tokens)
  const reasoning = num(raw.completion_tokens_details?.reasoning_tokens) ?? num(raw.reasoning_tokens) ?? num(raw.thinking_tokens)
  const totalPrompt = prompt ?? 0
  const cacheRead = Math.min(cached ?? 0, totalPrompt)
  const cacheWriteTokens = Math.min(cacheWrite ?? 0, Math.max(0, totalPrompt - cacheRead))
  const usage = {
    inputTokens: Math.max(0, totalPrompt - cacheRead - cacheWriteTokens),
    outputTokens: completion ?? 0,
  }
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead
  if (cacheWriteTokens > 0) usage.cacheWriteTokens = cacheWriteTokens
  if (reasoning !== undefined && reasoning > 0) usage.reasoningTokens = Math.min(reasoning, usage.outputTokens || reasoning)
  const rawTotal = num(raw.total_tokens)
  usage.totalTokens = rawTotal ?? (usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
  return usage
}

function mapFinishReason(reason, hasToolCalls) {
  switch (String(reason ?? '')) {
    case 'tool_calls':
    case 'function_call':
      return { kind: 'tool-calls' }
    case 'length':
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'content_filter':
      return { kind: 'error', failure: { message: 'Loomy 内容审核拦截了该回复', code: 'CONTENT_FILTER' } }
    case 'error':
      return { kind: 'error', failure: { message: 'Loomy 模型返回错误', code: 'SERVER' } }
    case 'stop':
    case 'end_turn':
    case 'eos':
    case '':
    case undefined:
    case null:
      return hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }
    default:
      return hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }
  }
}

/* ------------------------------------------------------------------ */
/* SSE decoding                                                        */
/* ------------------------------------------------------------------ */

/**
 * Parse a fetch Response body as Server-Sent Events and yield each JSON
 * `data:` payload. `[DONE]` terminates the stream.
 */
export async function* iterSseData(body, signal) {
  if (!body) return
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let dataLines = []
  let sawDone = false
  const flushEvent = function* () {
    if (dataLines.length === 0) return false
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (!payload) return false
    if (payload === '[DONE]') return 'done'
    try {
      yield JSON.parse(payload)
    } catch {
      // Non-JSON keepalive/comment payload: ignore.
    }
    return false
  }
  const iterator = body[Symbol.asyncIterator]()
  while (true) {
    if (signal?.aborted) {
      try { await iterator.return?.() } catch { /* ignore */ }
      throw new LoomyError('请求已取消', { code: 'ABORTED' })
    }
    const next = await iterator.next()
    if (next.done) break
    buffer += typeof next.value === 'string' ? next.value : decoder.decode(next.value, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const rawLine = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line === '') {
        const result = yield* flushEvent()
        if (result === 'done') { sawDone = true; break }
        continue
      }
      if (line.startsWith(':')) continue
      if (line.startsWith('data:')) {
        let value = line.slice(5)
        if (value.startsWith(' ')) value = value.slice(1)
        dataLines.push(value)
      }
      // event:/id:/retry: lines are not needed: every data payload is self-describing.
    }
    if (sawDone) break
  }
  buffer += decoder.decode()
  if (!sawDone) {
    if (buffer.trim()) {
      const line = buffer.replace(/\r$/, '')
      if (line.startsWith('data:')) {
        let value = line.slice(5)
        if (value.startsWith(' ')) value = value.slice(1)
        dataLines.push(value)
      }
    }
    const result = yield* flushEvent()
    if (result === 'done') sawDone = true
  }
  // Caller distinguishes a clean [DONE]/finish from truncation by the presence
  // of a finish reason; we just end the iteration here.
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

function abortFailure(signal) {
  return signal?.aborted
    ? { message: 'Loomy 请求已取消', code: 'ABORTED' }
    : { message: 'Loomy 请求已中断', code: 'TRANSPORT' }
}

async function* streamFromJson(data, hasToolsRef) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined
  const message = choice?.message ?? {}
  let index = 0
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : typeof message.reasoning === 'string' ? message.reasoning : ''
  if (reasoning) {
    const i = index++
    yield { type: 'block-start', index: i, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: i, text: reasoning }
    yield { type: 'block-end', index: i, block: { type: 'reasoning', text: reasoning } }
  }
  const text = typeof message.content === 'string' ? message.content : textOf(message.content)
  if (text) {
    const i = index++
    yield { type: 'block-start', index: i, blockType: 'text' }
    yield { type: 'text-delta', index: i, text }
    yield { type: 'block-end', index: i, block: { type: 'text', text } }
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const call of calls) {
    const id = String(call.id || `call_${index}`)
    const name = String(call.function?.name ?? call.name ?? '')
    const args = typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {})
    const i = index++
    hasToolsRef.value = true
    yield { type: 'block-start', index: i, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: i, id, name, argumentsDelta: args }
    yield { type: 'block-end', index: i, block: { type: 'tool-call', id, name, arguments: args } }
  }
  const usage = convertUsage(data?.usage)
  if (usage) yield { type: 'usage', usage }
  const reason = choice?.finish_reason ?? data?.finish_reason
  if (reason === undefined || reason === null || reason === '') {
    if (data?.error) {
      const failure = providerFailure(data.error)
      yield { type: 'finish', reason: { kind: 'error', failure } }
      return
    }
  }
  yield { type: 'finish', reason: mapFinishReason(reason, hasToolsRef.value) }
}

function providerFailure(error) {
  const message = typeof error === 'string' ? error : String(error?.message ?? error?.msg ?? 'Loomy 网关返回错误')
  const code = String(error?.code ?? error?.type ?? 'SERVER')
  const authExpired = ['401', '403', '020002', '100002', 'AUTH'].includes(code)
  if (authExpired) return { message, code: 'AUTH', status: 401 }
  const rateLimited = code === '429' || code === 'RATE_LIMIT' || String(error?.type ?? '') === 'rate_limit_error'
  if (rateLimited) return { message: `${message}（Loomy 上游限流）`, code: 'RATE_LIMIT', status: 429 }
  // DSH persists retry failures as lossless JSON session events: an explicit
  // `status: undefined` property makes `llm/retry` non-serializable. Omit it.
  return { message, code }
}

function toLoomyFailure(error, signal) {
  if (signal?.aborted || error?.code === 'ABORTED') return { message: 'Loomy 请求已取消', code: 'ABORTED' }
  if (error instanceof LoomyError) {
    const code = error.code || 'UNKNOWN'
    const failure = {
      message: code === 'RATE_LIMIT' ? `${error.message}（Loomy 上游限流，请稍候重试）` : error.message,
      code,
    }
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) failure.status = error.status
    return failure
  }
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code) ? error.code : undefined
  return { message: String(error?.message ?? error ?? 'Loomy 请求失败'), code: code || (signal?.aborted ? 'ABORTED' : 'TRANSPORT') }
}

export function createLoomyAdapter(bridge, hooks = {}) {
  async function resolveExact(provider, model) {
    const base = {
      provider,
      id: model,
      name: model,
      description: `Loomy · ${model}`,
      inputModalities: ['text'],
    }
    try {
      const all = await bridge.fetchModels()
      const found = all.find(m => m.id === model) ?? all.find(m => m.id.toLowerCase() === String(model).toLowerCase())
      if (!found) return base
      return {
        ...base,
        name: found.name || model,
        description: `Loomy · ${found.id}`,
        ...(found.context ? { context: { contextWindow: found.context } } : {}),
        ...(modelSupportsReasoning(found) ? { reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }] } } : {}),
      }
    } catch {
      return base
    }
  }

  async function makePayload(options, modelId, signal) {
    let resolved = typeof options.model === 'string' && options.model.startsWith('custom-local:')
      ? options.model.slice('custom-local:'.length)
      : options.model
    if (!resolved || resolved === 'auto') {
      resolved = await bridge.resolveModelId('auto', { force: false, signal })
    }
    const payload = {
      model: resolved,
      messages: buildWireMessages(options),
      stream: true,
    }
    if (Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0) payload.max_tokens = Math.floor(Number(options.maxTokens))
    if (Number.isFinite(Number(options.temperature))) payload.temperature = Number(options.temperature)
    if (Array.isArray(options.stop) && options.stop.length > 0) payload.stop = options.stop.filter(s => typeof s === 'string' && s.length > 0)
    const tools = buildWireTools(options.tools)
    if (tools && tools.length > 0) payload.tools = tools
    if (options.reasoningEffort) payload.reasoning_effort = String(options.reasoningEffort)
    if (options.purpose === 'session-title' || options.purpose === 'title') payload.max_tokens = payload.max_tokens ?? 64
    return payload
  }

  async function* generate(options) {
    try { hooks.onRequest?.() } catch { /* touch must never break a model call */ }
    const signal = options.signal
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const live = controller.signal
    try {
      if (live.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: abortFailure(signal) } }
        return
      }
      const payload = await makePayload(options, options.model, live)
      const response = await bridge.openChatStream(payload, { signal: live })
      const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
      if (contentType.includes('application/json')) {
        const text = await response.text()
        let data
        try { data = text ? JSON.parse(text) : {} } catch {
          throw new LoomyError('Loomy 返回了无法解析的 JSON 响应', { code: 'INVALID_RESPONSE' })
        }
        const dataObj = data && typeof data === 'object' && 'data' in data && data.data && typeof data.data === 'object' && !('choices' in data) ? data.data : data
        if (dataObj?.error) throw new LoomyError(String(dataObj.error?.message ?? dataObj.error), { code: 'SERVER' })
        const ref = { value: false }
        yield* streamFromJson(dataObj, ref)
        return
      }
      // Streaming (SSE) path. Loomy may also send plain NDJSON-ish chunks; data: framing is assumed.
      const blocks = new Map() // key -> block state
      let nextIndex = 0
      let usage
      let finishReason
      let sawDone = false
      let hasTool = false
      const openBlock = function (key, type) {
        if (blocks.has(key)) return blocks.get(key)
        const block = { index: nextIndex++, type, text: '', args: '', id: '', name: '', started: false, closed: false }
        blocks.set(key, block)
        return block
      }
      for await (const chunk of iterSseData(response.body, live)) {
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.error) {
          const failure = providerFailure(chunk.error)
          usage = usage ?? undefined
          yield { type: 'finish', reason: { kind: 'error', failure } }
          return
        }
        if (chunk.usage) usage = convertUsage(chunk.usage)
        if (Array.isArray(chunk.choices)) {
          const choice = chunk.choices[0]
          if (choice) {
            if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = choice.finish_reason
            const delta = choice.delta ?? choice.message ?? {}
            const reasoningPiece = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : ''
            if (reasoningPiece) {
              const block = openBlock('reasoning', 'reasoning')
              if (!block.started) {
                block.started = true
                yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
              }
              block.text += reasoningPiece
              yield { type: 'reasoning-delta', index: block.index, text: reasoningPiece }
            }
            const textPiece = typeof delta.content === 'string' ? delta.content : ''
            if (textPiece) {
              const block = openBlock('text', 'text')
              if (!block.started) {
                block.started = true
                yield { type: 'block-start', index: block.index, blockType: 'text' }
              }
              block.text += textPiece
              yield { type: 'text-delta', index: block.index, text: textPiece }
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const key = `tool:${tc.index ?? 0}`
                const block = openBlock(key, 'tool-call')
                hasTool = true
                if (!block.started) {
                  block.started = true
                  block.id = String(tc.id || `call_${block.index}`)
                  block.name = String(tc.function?.name ?? tc.name ?? '')
                  yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
                  yield { type: 'tool-call-delta', index: block.index, id: block.id, name: block.name, argumentsDelta: '' }
                } else {
                  if (tc.id && typeof tc.id === 'string' && tc.id !== block.id && !block.args) {
                    block.id = tc.id
                    yield { type: 'tool-call-delta', index: block.index, id: block.id, name: block.name, argumentsDelta: '' }
                  }
                  const namePiece = tc.function?.name ?? tc.name
                  if (typeof namePiece === 'string' && namePiece && !block.name) {
                    block.name = namePiece
                    yield { type: 'tool-call-delta', index: block.index, id: block.id, name: block.name, argumentsDelta: '' }
                  }
                }
                const argsPiece = typeof tc.function?.arguments === 'string' ? tc.function.arguments : ''
                if (argsPiece) {
                  block.args += argsPiece
                  yield { type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: argsPiece }
                }
              }
            }
          }
        }
      }
      if (live.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: abortFailure(signal) } }
        return
      }
      // Close all open blocks in index order.
      const ordered = [...blocks.values()].sort((a, b) => a.index - b.index)
      for (const block of ordered) {
        if (block.closed) continue
        block.closed = true
        if (block.type === 'text') yield { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
        else if (block.type === 'reasoning') yield { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
        else yield { type: 'block-end', index: block.index, block: { type: 'tool-call', id: block.id || `call_${block.index}`, name: block.name || '', arguments: block.args } }
      }
      if (usage) yield { type: 'usage', usage }
      const reason = mapFinishReason(finishReason, hasTool)
      if (reason.kind === 'error') {
        yield { type: 'finish', reason }
        return
      }
      // A stream that ended with neither finish_reason nor any content is treated as truncation.
      if ((finishReason === undefined || finishReason === null) && ordered.length === 0) {
        throw new LoomyError('Loomy 流在返回任何内容前结束', { code: 'STREAM_CLOSED' })
      }
      yield { type: 'finish', reason }
      hooks.onSuccess?.()
    } catch (error) {
      const failure = toLoomyFailure(error, signal)
      if (failure.code === 'AUTH') hooks.onAuthExpired?.()
      yield { type: 'finish', reason: { kind: failure.code === 'ABORTED' ? 'aborted' : 'error', failure } }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
      controller.abort()
    }
  }

  return {
    providerInfo(provider) {
      return { id: provider || PROVIDER_ID, name: PROVIDER_DISPLAY_NAME }
    },
    providerRetryPolicy() {
      // Loomy upstream answers 429 "模型服务当前繁忙" when its per-minute
      // rate window is full. DSH's default backoff (500ms..10s, 5 retries)
      // finishes inside ~17s and never outlasts that window, so retry more
      // patiently: roughly 5s, 10s, 20s, 20s, 20s (~75s total).
      // DSH consumes this return value as an ALREADY-RESOLVED policy (no
      // flattening of a nested `backoff` object): the backoff fields must be
      // top-level, otherwise the computed retry delay is NaN and logging the
      // `llm/retry` session event fails with a non-JSON-serializable error.
      return {
        mode: 'normal',
        maxRetries: 5,
        retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
        initialDelayMs: 5000,
        maxDelayMs: 20000,
        jitterRatio: 0.2,
      }
    },
    async listModels(provider) {
      try { hooks.onRequest?.() } catch { /* touch must never break model listing */ }
      try {
        const models = await bridge.fetchModels(false)
        return bridge.textModels(models).map(m => modelInfo(provider, m))
      } catch {
        return []
      }
    },
    async resolveModel(provider, model) {
      return resolveExact(provider, model)
    },
    async prepareCall(provider, model) {
      const info = await resolveExact(provider, model)
      return { model: info, stream: options => generate({ ...options, provider, model: options.model || model }) }
    },
    stream(options) {
      return generate(options)
    },
  }
}

function modelSupportsReasoning(model) {
  const raw = model?.raw && typeof model.raw === 'object' ? model.raw : {}
  const cap = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}
  return Boolean(cap.reasoning || cap.thinking || raw.supports_reasoning || raw.supportsReasoning)
}

export function modelInfo(provider, model) {
  return {
    provider,
    id: model.id,
    name: model.name || model.id,
    description: `Loomy · ${model.id}`,
    inputModalities: ['text'],
    ...(model.context ? { context: { contextWindow: model.context } } : {}),
    ...(modelSupportsReasoning(model) ? { reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }] } } : {}),
  }
}
