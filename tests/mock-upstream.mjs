/** Local mock Loomy account + gateway used by tests (no network). */
import http from 'node:http'
import { randomBytes } from 'node:crypto'

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

export async function startMockLoomy() {
  const requests = []
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const state = {
    session: 'sess_' + 'a'.repeat(40),
    pointsCalls: 0,
    workspace: {
      businessDate: today,
      status: 'available',
      amount: 2000,
      daily: 0,
      permanent: 0,
      summaryCalls: 0,
      checkinCalls: 0,
      claimFailures: 0,
    },
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const raw = await readBody(req)
    let body = {}
    try { body = raw ? JSON.parse(raw) : {} } catch { /* keep raw */ }
    requests.push({ method: req.method, path: url.pathname, headers: req.headers, body })
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const authorized = String(req.headers.authorization || '').startsWith('Bearer ') || req.headers.token
    if (url.pathname === '/login/phone/sendMsgCode') {
      return json(200, { code: '000000', data: { msgid: 'msgid-1' } })
    }
    if (url.pathname === '/login/phone/checkCode') {
      if (body?.param?.mcode !== '123456') return json(200, { code: '010001', msg: '验证码错误' })
      return json(200, { code: '000000', data: { session: state.session, userid: 'u-1', phone: body?.param?.phone } })
    }
    if (url.pathname === '/api/v1/models') {
      if (!authorized) return json(401, { error: { message: 'unauthorized' } })
      return json(200, { code: '000000', data: { models: [
        { id: 'deepseek-v3', name: 'DeepSeek V3', context_length: 65536, capabilities: { reasoning: true, function_calling: true } },
        { id: 'qwen4-plus', name: 'Qwen4 Plus', context_length: 131072, capabilities: { function_calling: true } },
        { id: 'seedream-2', name: 'Seedream 生图', type: 'image' },
      ] } })
    }
    if (url.pathname === '/points') {
      if (!authorized) return json(401, { error: { message: 'unauthorized' } })
      state.pointsCalls += 1
      return json(200, { code: '000000', data: { balance: 123.5, dailyBalance: 20, availableBalance: 100 } })
    }
    if (url.pathname === '/api/workspace/auth/points-summary') {
      if (!req.headers.token) return json(401, { success: false, code: 'UNAUTHORIZED', message: 'unauthorized' })
      state.workspace.summaryCalls += 1
      const ws = state.workspace
      return json(200, {
        success: true,
        data: {
          permanent: ws.permanent,
          daily: ws.daily,
          dailyCheckIn: { status: ws.status, amount: ws.amount, businessDate: ws.businessDate, resetsAt: ws.businessDate + 'T16:00:00.000Z' },
        },
      })
    }
    if (url.pathname === '/api/workspace/points/daily-check-in') {
      if (!req.headers.token) return json(401, { success: false, code: 'UNAUTHORIZED', message: 'unauthorized' })
      const ws = state.workspace
      ws.checkinCalls += 1
      if (ws.claimFailures > 0) {
        ws.claimFailures -= 1
        return json(500, { success: false, code: 'INTERNAL_ERROR', message: 'mock checkin failure' })
      }
      if (req.headers.token !== state.session) return json(401, { success: false, code: 'UNAUTHORIZED', message: 'bad token' })
      ws.status = 'claimed'
      if (body?.businessDate) ws.businessDate = body.businessDate
      ws.daily = (ws.daily || 0) + ws.amount
      ws.lastCheckinBody = body
      return json(200, {
        success: true,
        data: {
          dailyCheckIn: { status: ws.status, amount: ws.amount, businessDate: ws.businessDate, resetsAt: ws.businessDate + 'T16:00:00.000Z' },
        },
      })
    }
    if (url.pathname === '/api/v1/chat/completions') {
      if (!authorized) return json(401, { error: { message: 'unauthorized' } })
      if (!body.stream) {
        return json(200, {
          id: 'chatcmpl-test',
          choices: [{ index: 0, message: { role: 'assistant', content: '你好，我是 Loomy 测试模型', reasoning_content: '这是测试思考' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`)
      const lastUser = [...(body.messages || [])].reverse().find(m => m.role === 'user')
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : ''
      if (userText.includes('STREAMERROR')) {
        send({ error: { message: 'mock busy', code: 'SERVER' } })
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      if (userText.includes('TOOLTEST')) {
        send({ choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] })
        send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] })
        send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] } }] })
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      send({ choices: [{ delta: { role: 'assistant', reasoning_content: '先想一下，' } }] })
      send({ choices: [{ delta: { reasoning_content: '再回答。' } }] })
      send({ choices: [{ delta: { content: '你好' } }] })
      send({ choices: [{ delta: { content: '，Loomy！' }, finish_reason: 'stop' }] })
      send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_cache_hit_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } })
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    json(404, { error: { message: 'not found: ' + url.pathname } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`
  return {
    url,
    port,
    state,
    requests,
    async close() {
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() })
    },
  }
}

export function tmpState() {
  return 'tmp-loomy-test-' + randomBytes(4).toString('hex')
}
