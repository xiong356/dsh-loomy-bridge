/**
 * Two loopback HTTP servers owned by the DSH Loomy plugin:
 *   - console server (default 127.0.0.1:6800): token-protected Chinese control
 *     console for login, models, quota and chat testing.
 *   - OpenAI-compatible bridge (default 127.0.0.1:7705): /v1/models,
 *     /v1/chat/completions, /health.
 */
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { LoomyError, PLUGIN_VERSION, maskPhone, modelFlags, PROVIDER_ID } from './loomy.mjs'
import { convertUsage, iterSseData } from './adapter.mjs'

const MAX_BODY = 2 * 1024 * 1024

class HttpError extends Error {
  constructor(status, message, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendSseHeaders(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
}

function sseWrite(res, value) {
  if (res.writableEnded) return
  res.write(`data: ${JSON.stringify(value)}\n\n`)
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new HttpError(413, '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON 对象')
  }
}

function isLoopbackHostname(hostname) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

/** Browser-origin guard: allow same-machine pages only; non-browser clients send no Origin. */
function originAllowed(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const url = new URL(origin)
    return isLoopbackHostname(url.hostname)
  } catch {
    return false
  }
}

function errorStatus(error) {
  if (error instanceof HttpError) return error.status
  if (error instanceof LoomyError) {
    if (error.code === 'AUTH') return 401
    if (error.code === 'MODEL_NOT_FOUND') return 404
    if (error.code === 'NO_MODELS') return 400
    if (error.code === 'TIMEOUT') return 504
    if (error.status && error.status >= 400 && error.status < 600) return error.status
    return 400
  }
  return 500
}

function errorPayload(error) {
  const message = String(error?.message ?? error ?? '未知错误')
  const code = error?.code && typeof error.code === 'string' ? error.code : 'ERROR'
  const payload = { ok: false, error: message, code }
  if (error?.authExpired || code === 'AUTH') payload.authExpired = true
  return payload
}

/* ------------------------------------------------------------------ */
/* Console server                                                      */
/* ------------------------------------------------------------------ */

const consoleHtmlPath = fileURLToPath(new URL('./console.html', import.meta.url))

export async function loadConsoleHtml(token) {
  let html = await fs.readFile(consoleHtmlPath, 'utf8')
  html = html.replaceAll('__LOOMY_TOKEN__', token)
  html = html.replaceAll('__LOOMY_PLUGIN_VERSION__', PLUGIN_VERSION)
  html = html.replaceAll('__LOOMY_PROVIDER__', PROVIDER_ID)
  return html
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

/** Try the preferred port, then the next 40 ports, on 127.0.0.1. */
async function listenWithFallback(server, preferred) {
  let lastError
  const base = preferred > 0 ? preferred : 0
  for (let offset = 0; offset <= 40; offset++) {
    const port = base === 0 ? 0 : base + offset
    try {
      await listen(server, port)
      return server.address().port
    } catch (error) {
      lastError = error
      if (error?.code !== 'EADDRINUSE') throw error
    }
  }
  throw lastError ?? new Error('无法绑定端口')
}

/**
 * Console server. `hooks.onAuthChange(auth|null)` fires after every login,
 * import or logout so the plugin can notify DSH's model catalog.
 */
export async function startConsoleServer({ bridge, config, hooks = {}, checkin } = {}) {
  const token = randomBytes(24).toString('base64url')
  let port = 0
  const html = await loadConsoleHtml(token)
  const meta = {
    provider: PROVIDER_ID,
    pluginVersion: PLUGIN_VERSION,
    bridgePort: 0,
    consolePort: 0,
    stateDir: config.stateDir,
    gatewayBase: config.modelBase,
  }

  const status = () => {
    const view = bridge.authView()
    return { ...view, loggedIn: view.loggedIn && !view.expired, models: bridge.modelCache.models.length }
  }

  const handleApi = async (req, res, url) => {
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    try { hooks.onRequest?.() } catch { /* touch must never break an API call */ }

    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, { ok: true, ...status(), meta: { ...meta }, checkin: checkin?.view?.() ?? null })
    }

    if (method === 'GET' && pathname === '/api/checkin') {
      return sendJson(res, 200, { ok: true, checkin: checkin?.view?.() ?? null })
    }

    if (method === 'POST' && pathname === '/api/checkin') {
      const body = await readJson(req).catch(() => ({}))
      const force = body?.force === true
      let result
      if (checkin && typeof checkin.run === 'function') {
        result = await checkin.run({ force, source: 'console' })
      } else if (typeof bridge.ensureDailyCheckin === 'function') {
        result = await bridge.ensureDailyCheckin({ force })
      } else {
        result = { ok: false, status: 'failed', code: 'UNAVAILABLE', error: '签到调度不可用' }
      }
      return sendJson(res, 200, { ok: true, checkin: checkin?.view?.() ?? null, result })
    }

    if (method === 'GET' && pathname === '/api/models') {
      const force = url.searchParams.get('force') === '1'
      try {
        const all = await bridge.fetchModels(force)
        const models = all.map(m => ({
          id: m.id,
          name: m.name || m.id,
          context: m.context ?? null,
          flags: modelFlags(m),
          image: modelFlags(m).includes('生图'),
        }))
        return sendJson(res, 200, { ok: true, models, total: models.length })
      } catch (error) {
        if (!bridge.sessionUsable()) return sendJson(res, 200, { ok: true, models: [], total: 0, authExpired: true })
        throw error
      }
    }

    if (method === 'GET' && pathname === '/api/quota') {
      const force = url.searchParams.get('force') === '1'
      const data = await bridge.fetchPoints(force)
      const view = bridge.quotaView(data)
      return sendJson(res, 200, { ok: true, ...view, raw: data })
    }

    if (method === 'POST' && pathname === '/api/sms/send') {
      const body = await readJson(req)
      const sent = await bridge.sendSmsCode(body.phone)
      return sendJson(res, 200, { ok: true, mask: sent.mask, phone: sent.phone, msgid: sent.msgid })
    }

    if (method === 'POST' && pathname === '/api/sms/verify') {
      const body = await readJson(req)
      const auth = await bridge.verifySmsCode(body.phone, body.code)
      hooks.onAuthChange?.(auth)
      return sendJson(res, 200, { ok: true, account: maskPhone(auth.phone), loggedIn: true })
    }

    if (method === 'POST' && pathname === '/api/session/import') {
      const body = await readJson(req)
      const value = body.session ?? body.token ?? body.value
      const auth = await bridge.saveSession(value, 'manual')
      hooks.onAuthChange?.(auth)
      return sendJson(res, 200, { ok: true, account: auth.loginid || auth.phone || maskPhone(auth.session), loggedIn: true })
    }

    if (method === 'POST' && pathname === '/api/client/import') {
      const body = await readJson(req)
      const result = await bridge.importFromClient(typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined)
      hooks.onAuthChange?.(result.auth)
      return sendJson(res, 200, { ok: true, account: maskPhone(result.auth.phone || result.auth.session), loggedIn: true })
    }

    if (method === 'POST' && pathname === '/api/logout') {
      await bridge.clearAuth()
      hooks.onAuthChange?.(null)
      return sendJson(res, 200, { ok: true, loggedIn: false })
    }

    if (method === 'POST' && pathname === '/api/chat') {
      const body = await readJson(req)
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!message) throw new HttpError(400, '请输入要测试的消息内容')
      const model = await bridge.resolveModelId(body.model ?? 'auto', { includeImage: false })
      const messages = []
      if (typeof body.system === 'string' && body.system.trim()) messages.push({ role: 'system', content: body.system.trim() })
      messages.push({ role: 'user', content: message })
      const payload = { model, messages, stream: false }
      const maxTokens = Number(body.max_tokens)
      if (Number.isFinite(maxTokens) && maxTokens > 0) payload.max_tokens = Math.floor(maxTokens)
      const temperature = Number(body.temperature)
      if (Number.isFinite(temperature) && body.temperature !== '' && body.temperature !== null && body.temperature !== undefined) payload.temperature = temperature
      const data = await bridge.gatewayChat(payload)
      const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined
      const msg = choice?.message ?? {}
      return sendJson(res, 200, {
        ok: true,
        model,
        content: typeof msg.content === 'string' ? msg.content : '',
        reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : '',
        usage: convertUsage(data?.usage) ?? null,
        finish_reason: choice?.finish_reason ?? null,
        points_consumed: data?.points_consumed ?? data?.usage?.points_consumed ?? null,
      })
    }

    if (method === 'POST' && pathname === '/api/chat/stream') {
      const body = await readJson(req)
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!message) throw new HttpError(400, '请输入要测试的消息内容')
      const model = await bridge.resolveModelId(body.model ?? 'auto', { includeImage: false })
      const messages = []
      if (typeof body.system === 'string' && body.system.trim()) messages.push({ role: 'system', content: body.system.trim() })
      messages.push({ role: 'user', content: message })
      const payload = { model, messages, stream: true }
      const maxTokens = Number(body.max_tokens)
      if (Number.isFinite(maxTokens) && maxTokens > 0) payload.max_tokens = Math.floor(maxTokens)
      const temperature = Number(body.temperature)
      if (Number.isFinite(temperature) && body.temperature !== '' && body.temperature !== null && body.temperature !== undefined) payload.temperature = temperature
      const ac = new AbortController()
      res.on('close', () => { if (!res.writableEnded) ac.abort() })
      const response = await bridge.openChatStream(payload, { signal: ac.signal })
      sendSseHeaders(res)
      sseWrite(res, { model })
      try {
        const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
        let finishReason = null
        let usage = null
        if (contentType.includes('application/json')) {
          const data = await response.json()
          const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined
          const msg = choice?.message ?? {}
          if (msg.reasoning_content) sseWrite(res, { reasoning: msg.reasoning_content })
          if (msg.content) sseWrite(res, { content: msg.content })
          usage = convertUsage(data?.usage) ?? null
          finishReason = choice?.finish_reason ?? null
        } else {
          for await (const chunk of iterSseData(response.body, ac.signal)) {
            if (!chunk || typeof chunk !== 'object') continue
            if (chunk.error) throw new LoomyError(String(chunk.error?.message ?? chunk.error ?? 'Loomy 返回错误'), { code: 'SERVER' })
            if (chunk.usage) usage = convertUsage(chunk.usage) ?? usage
            const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
            if (!choice) continue
            if (choice.finish_reason) finishReason = choice.finish_reason
            const delta = choice.delta ?? {}
            if (delta.reasoning_content) sseWrite(res, { reasoning: delta.reasoning_content })
            if (delta.content) sseWrite(res, { content: delta.content })
          }
        }
        sseWrite(res, { done: true, model, usage, finish_reason: finishReason })
      } catch (error) {
        if (!ac.signal.aborted) {
          sseWrite(res, { error: String(error?.message ?? error), code: error?.code ?? 'ERROR', authExpired: Boolean(error?.authExpired) })
          if (error?.authExpired) hooks.onAuthChange?.(null)
        }
      } finally {
        if (!res.writableEnded) res.end()
      }
      return
    }

    throw new HttpError(404, `未知接口：${method} ${pathname}`)
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      if (!originAllowed(req)) {
        return sendJson(res, 403, { ok: false, error: '拒绝跨源请求（控制台只允许本机页面访问）' })
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/console')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
        })
        res.end(html)
        return
      }
      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }
      if (pathname.startsWith('/api/')) {
        const header = req.headers.authorization
        const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
        const supplied = bearer || url.searchParams.get('token') || ''
        if (supplied !== token) {
          return sendJson(res, 401, { ok: false, error: '未授权：请从 DSH 提供的控制台链接打开本页面' })
        }
        await handleApi(req, res, url)
        return
      }
      sendJson(res, 404, { ok: false, error: '未找到' })
    } catch (error) {
      if (res.headersSent) {
        try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
        return
      }
      sendJson(res, errorStatus(error), errorPayload(error))
    }
  })
  server.keepAliveTimeout = 5000
  port = await listenWithFallback(server, config.guiPort)
  meta.consolePort = port
  const url = `http://127.0.0.1:${port}/`
  return {
    server,
    port,
    url,
    token,
    meta,
    async close() {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

/* ------------------------------------------------------------------ */
/* OpenAI-compatible bridge                                            */
/* ------------------------------------------------------------------ */

async function bridgeModels(bridge) {
  const all = await bridge.fetchModels(false)
  const created = Math.floor(Date.now() / 1000)
  return bridge.textModels(all).map(m => {
    const flags = modelFlags(m)
    const entry = {
      id: m.id,
      object: 'model',
      created,
      owned_by: 'loomy',
      name: m.name || m.id,
      description: `Loomy · ${m.id}`,
      input_modalities: ['text'],
      output_modalities: ['text'],
      capabilities: { reasoning: flags.includes('思考'), thinking: flags.includes('思考'), vision: flags.includes('视觉'), function_calling: flags.includes('工具'), tool_call: flags.includes('工具'), streaming: true },
    }
    if (m.context) entry.context_length = m.context
    return entry
  })
}

function normalizeBridgePayload(body, model) {
  const payload = { ...body, model, stream: body.stream === true }
  delete payload.model_prefix
  return payload
}

export async function startBridgeServer({ bridge, config, hooks = {} }) {
  let port = 0

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const method = req.method ?? 'GET'
      if (!originAllowed(req)) {
        return sendJson(res, 403, { error: { message: '拒绝跨源请求（桥接服务只允许本机访问）', type: 'loomy_error', code: 'FORBIDDEN' } })
      }
      try { hooks.onRequest?.() } catch { /* touch must never break a bridge request */ }
      if (method === 'GET' && (pathname === '/health' || pathname === '/healthz' || pathname === '/v1/health')) {
        const view = bridge.authView()
        return sendJson(res, 200, {
          status: 'ok',
          bridge: 'loomy-dsh',
          provider: PROVIDER_ID,
          plugin_version: PLUGIN_VERSION,
          logged_in: Boolean(view.loggedIn && !view.expired),
          account: view.account,
          pid: process.pid,
          base_url: `http://127.0.0.1:${port}/v1`,
        })
      }
      if (method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
        let data = []
        try { data = await bridgeModels(bridge) } catch (error) {
          if (error?.authExpired) return sendJson(res, 401, { error: { message: error.message, type: 'loomy_error', code: 'AUTH' } })
          throw error
        }
        return sendJson(res, 200, { object: 'list', data })
      }
      if (method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
        const body = await readJson(req)
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return sendJson(res, 400, { error: { message: 'messages 必须是非空数组', type: 'invalid_request_error', code: 'BAD_REQUEST' } })
        }
        const includeImage = Array.isArray(body.messages) && body.messages.some(m => Array.isArray(m?.content) && m.content.some?.(p => p?.type === 'image_url'))
        let model
        try {
          model = await bridge.resolveModelId(body.model ?? 'auto', { includeImage: includeImage || undefined })
        } catch (error) {
          if (error?.authExpired || error?.code === 'AUTH') {
            return sendJson(res, 401, { error: { message: error.message, type: 'loomy_error', code: 'AUTH' } })
          }
          throw error
        }
        const payload = normalizeBridgePayload(body, model)
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableEnded) ac.abort() })
        if (body.stream === true) {
          let upstream
          try {
            upstream = await bridge.openChatStream(payload, { signal: ac.signal })
          } catch (error) {
            const status = error?.authExpired || error?.code === 'AUTH' ? 401 : error?.status && error.status >= 400 ? error.status : 502
            return sendJson(res, status, { error: { message: String(error?.message ?? error), type: 'loomy_error', code: error?.code ?? 'UPSTREAM_ERROR' } })
          }
          const contentType = upstream.headers.get('content-type') ?? 'text/event-stream'
          res.writeHead(200, {
            'content-type': contentType,
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          try {
            for await (const chunk of upstream.body) {
              if (ac.signal.aborted) break
              res.write(chunk)
            }
          } catch (error) {
            if (!ac.signal.aborted) {
              sseWrite(res, { error: { message: String(error?.message ?? error), type: 'loomy_error', code: error?.code ?? 'UPSTREAM_ERROR' } })
            }
          } finally {
            if (!res.writableEnded) res.end()
          }
          return
        }
        const data = await bridge.gatewayChat(payload, { signal: ac.signal })
        return sendJson(res, 200, data)
      }
      if (method === 'OPTIONS') {
        res.writeHead(204, { allow: 'GET, POST, OPTIONS' })
        res.end()
        return
      }
      sendJson(res, 404, { error: { message: `未知接口：${method} ${pathname}`, type: 'invalid_request_error', code: 'NOT_FOUND' } })
    } catch (error) {
      if (res.headersSent) {
        try { if (!res.writableEnded) res.end() } catch { /* ignore */ }
        return
      }
      if (error?.authExpired) hooks.onAuthExpired?.()
      const status = errorStatus(error) === 500 ? 500 : errorStatus(error)
      sendJson(res, status, { error: { message: String(error?.message ?? error), type: 'loomy_error', code: error?.code ?? 'ERROR' } })
    }
  })
  server.keepAliveTimeout = 5000
  port = await listenWithFallback(server, config.bridgePort)
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
