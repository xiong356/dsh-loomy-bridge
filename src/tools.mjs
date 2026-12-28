/**
 * Plain-duck-typed DSH tools for the Loomy bridge. Registered through
 * ctx.tools.register() from index.mjs; no @deepseek-ai imports are needed.
 */
import { LoomyError, PLUGIN_VERSION, isImageModel, maskPhone, modelFlags, PROVIDER_ID } from './loomy.mjs'
import { convertUsage } from './adapter.mjs'

const jsonText = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]

function emptyParams() {
  return { type: 'object', properties: {}, additionalProperties: false }
}

function formatStatus(info, view) {
  const lines = [
    `Loomy 模型桥 v${PLUGIN_VERSION}`,
    `登录状态：${view.loggedIn ? '已登录' : view.expired ? '会话已过期' : '未登录'}`,
    `账号：${view.account}`,
    `会话：${view.mask}`,
    `登录方式：${view.source || '-'}`,
    `会话过期：${view.expireAt ? new Date(view.expireAt * 1000).toLocaleString('zh-CN') : '-'}`,
    `模型缓存：${info.modelCount} 个文本模型`,
    `控制台：${info.consoleUrl}`,
    `桥接地址：${info.bridgeUrl}/v1`,
    `状态目录：${info.stateDir}`,
  ]
  return lines.join('\n')
}

function formatModels(models) {
  if (models.length === 0) return '没有可用的 Loomy 文本模型（未登录或账号下无可用模型）。'
  return models.map((m, i) => {
    const flags = m.flags?.length ? ` [${m.flags.join(' / ')}]` : ''
    const ctx = m.context ? ` 上下文 ${m.context}` : ''
    return `${i + 1}. ${m.name}（${m.id}）${ctx}${flags}`
  }).join('\n')
}

function formatLoginHelp(info, value) {
  return [
    'Loomy 尚未登录（或会话已过期）。请让用户在浏览器中打开下面的本地 Loomy 控制台链接完成登录：',
    '',
    `控制台地址：${info.consoleUrl}`,
    '',
    '步骤：',
    '1. 在控制台「短信登录」中输入 11 位手机号并获取验证码，填写验证码后登录；',
    '2. 或者把 Loomy 客户端的 session 粘贴到「导入 Session」；',
    '3. 也可以点击「从本机客户端导入」自动查找本机 Loomy 客户端的登录态；',
    '4. 登录成功后回到 DSH 的模型选择器，选择 Loomy 提供商下的模型即可使用。',
    '',
    '如果链接里的令牌失效（插件重启会生成新令牌），请向助手索取最新链接，不要手动执行 Python 脚本。',
    `状态文件目录：${info.stateDir}`,
  ].join('\n')
}

export function createLoomyTools({ bridge, config, getInfo }) {
  const info = () => getInfo()

  /** @type {any[]} */
  const tools = [
    {
      name: 'loomy_status',
      description: '查看 Loomy 模型桥的登录状态、账号、会话掩码、本地控制台地址、桥接地址和模型缓存情况。',
      parameters: emptyParams(),
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            pluginVersion: { type: 'string' },
            loggedIn: { type: 'boolean' },
            expired: { type: 'boolean' },
            account: { type: 'string' },
            sessionMask: { type: 'string' },
            source: { type: 'string' },
            expireAt: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            modelCount: { type: 'number' },
            consoleUrl: { type: 'string' },
            bridgeUrl: { type: 'string' },
            stateDir: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => jsonText(formatStatus(info(), {
          loggedIn: value.loggedIn, expired: value.expired, account: value.account, mask: value.sessionMask,
          source: value.source, expireAt: value.expireAt,
        })),
      },
      async execute() {
        const view = bridge.authView()
        const current = info()
        return {
          ok: true,
          pluginVersion: current.pluginVersion,
          loggedIn: Boolean(view.loggedIn && !view.expired),
          expired: Boolean(view.expired),
          account: String(view.account || '-'),
          sessionMask: String(view.mask || '-'),
          source: String(view.source || ''),
          expireAt: view.expireAt ?? null,
          modelCount: current.modelCount,
          consoleUrl: current.consoleUrl,
          bridgeUrl: current.bridgeUrl,
          stateDir: current.stateDir,
        }
      },
    },
    {
      name: 'loomy_models',
      description: '列出 Loomy 账号下可用的文本对话模型（自动过滤生图模型）。force=true 时绕过 5 分钟缓存强制刷新。',
      parameters: {
        type: 'object',
        properties: { force: { type: 'boolean', description: '为 true 时强制从 Loomy 网关刷新模型列表' } },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            loggedIn: { type: 'boolean' },
            total: { type: 'number' },
            models: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' }, name: { type: 'string' },
                  context: { oneOf: [{ type: 'number' }, { type: 'null' }] },
                  flags: { type: 'array', items: { type: 'string' } },
                  image: { type: 'boolean' },
                },
                additionalProperties: false,
              },
            },
            error: { type: 'string' },
            code: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => jsonText(value.ok ? formatModels(value.models) : `读取模型列表失败：${value.error}`),
      },
      async execute(args) {
        if (!bridge.sessionUsable()) {
          return { ok: false, loggedIn: false, total: 0, models: [], error: '尚未登录 Loomy，请使用 loomy_login_help 查看登录方式', code: 'AUTH' }
        }
        try {
          const all = await bridge.fetchModels(args?.force === true)
          const models = all.filter(m => !isImageModel(m)).map(m => ({
            id: m.id,
            name: m.name || m.id,
            context: m.context ?? null,
            flags: modelFlags(m),
            image: modelFlags(m).includes('生图'),
          }))
          return { ok: true, loggedIn: true, total: models.length, models }
        } catch (error) {
          return { ok: false, loggedIn: true, total: 0, models: [], error: String(error?.message ?? error), code: String(error?.code ?? 'ERROR') }
        }
      },
    },
    {
      name: 'loomy_quota',
      description: '查询 Loomy 账号当前的积分/额度信息（余额、每日额度、可用额度）。force=true 时绕过 2 分钟缓存强制刷新。',
      parameters: {
        type: 'object',
        properties: { force: { type: 'boolean', description: '为 true 时强制刷新积分信息' } },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            balance: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            daily: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            available: { oneOf: [{ type: 'string' }, { type: 'number' }] },
            raw: { type: 'object', additionalProperties: true },
            error: { type: 'string' },
            code: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => jsonText(value.ok
          ? `Loomy 积分\n余额：${value.balance}\n每日额度：${value.daily}\n可用：${value.available}`
          : `查询积分失败：${value.error}`),
      },
      async execute(args) {
        if (!bridge.sessionUsable()) return { ok: false, error: '尚未登录 Loomy，请使用 loomy_login_help 查看登录方式', code: 'AUTH' }
        try {
          const data = await bridge.fetchPoints(args?.force === true)
          const view = bridge.quotaView(data)
          return { ok: true, balance: view.balance, daily: view.daily, available: view.available, raw: data }
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error), code: String(error?.code ?? 'ERROR') }
        }
      },
    },
    {
      name: 'loomy_chat',
      description: '用 Loomy 账号下的模型做一次非流式对话（走与 DSH 模型选择器相同的 Loomy 网关）。model 可填 auto 或具体模型 ID，prompt 为要发送的消息。',
      parameters: {
        type: 'object',
        properties: {
          model: { type: 'string', description: 'Loomy 模型 ID，或 auto 使用第一个可用文本模型' },
          prompt: { type: 'string', description: '要发送给模型的消息内容' },
          system: { type: 'string', description: '可选的系统提示词' },
          max_tokens: { type: 'number', description: '可选的最大输出 token 数' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            model: { type: 'string' },
            content: { type: 'string' },
            reasoning: { type: 'string' },
            finishReason: { type: 'string' },
            usage: {
              type: 'object',
              properties: {
                inputTokens: { type: 'number' }, outputTokens: { type: 'number' }, totalTokens: { type: 'number' },
                cacheReadTokens: { type: 'number' }, cacheWriteTokens: { type: 'number' }, reasoningTokens: { type: 'number' },
              },
              additionalProperties: false,
            },
            pointsConsumed: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            error: { type: 'string' },
            code: { type: 'string' },
            authExpired: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => {
          if (!value.ok) return jsonText(`Loomy 对话失败：${value.error}`)
          const parts = []
          if (value.reasoning) parts.push(`【思考过程】\n${value.reasoning}`)
          parts.push(value.content || '（模型没有返回文本内容）')
          if (value.usage) parts.push(`【用量】输入 ${value.usage.inputTokens ?? 0} / 输出 ${value.usage.outputTokens ?? 0} tokens`)
          return jsonText(`模型：${value.model}\n\n${parts.join('\n\n')}`)
        },
      },
      async execute(args, exec) {
        const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
        if (!prompt) return { ok: false, error: 'prompt 不能为空', code: 'BAD_REQUEST' }
        try {
          const model = await bridge.resolveModelId(args?.model || 'auto', { includeImage: false, signal: exec?.signal })
          const messages = []
          if (typeof args?.system === 'string' && args.system.trim()) messages.push({ role: 'system', content: args.system.trim() })
          messages.push({ role: 'user', content: prompt })
          const payload = { model, messages, stream: false }
          if (Number.isFinite(Number(args?.max_tokens)) && Number(args.max_tokens) > 0) payload.max_tokens = Math.floor(Number(args.max_tokens))
          const data = await bridge.gatewayChat(payload, { signal: exec?.signal })
          const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined
          const msg = choice?.message ?? {}
          const usage = convertUsage(data?.usage)
          return {
            ok: true,
            model,
            content: typeof msg.content === 'string' ? msg.content : '',
            reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : typeof msg.reasoning === 'string' ? msg.reasoning : '',
            finishReason: String(choice?.finish_reason ?? ''),
            ...(usage ? { usage } : {}),
            pointsConsumed: data?.points_consumed ?? data?.usage?.points_consumed ?? null,
          }
        } catch (error) {
          return {
            ok: false,
            error: String(error?.message ?? error),
            code: String(error?.code ?? 'ERROR'),
            ...(error?.authExpired ? { authExpired: true } : {}),
          }
        }
      },
    },
    {
      name: 'loomy_bridge_health',
      description: '检查 Loomy 插件自带的本地 OpenAI 兼容桥接服务（/health）与本地控制台是否在运行、是否已登录。',
      parameters: emptyParams(),
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            bridgeUrl: { type: 'string' },
            consoleUrl: { type: 'string' },
            bridgeReachable: { type: 'boolean' },
            loggedIn: { type: 'boolean' },
            account: { type: 'string' },
            status: { type: 'string' },
            error: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => jsonText([
          'Loomy 本地桥接健康检查',
          `桥接地址：${value.bridgeUrl}`,
          `桥接服务：${value.bridgeReachable ? '运行中' : '不可达'}${value.status ? `（${value.status}）` : ''}`,
          `控制台：${value.consoleUrl}`,
          `登录状态：${value.loggedIn ? `已登录（${value.account}）` : '未登录'}`,
          ...(value.error ? [`错误：${value.error}`] : []),
        ].join('\n')),
      },
      async execute() {
        const current = info()
        const view = bridge.authView()
        let reachable = false
        let status = ''
        let error
        try {
          const res = await fetch(`${current.bridgeUrl}/health`, { signal: AbortSignal.timeout(3000) })
          const json = await res.json().catch(() => ({}))
          reachable = res.ok
          status = String(json.status ?? '')
        } catch (e) {
          error = String(e?.message ?? e)
        }
        return {
          ok: reachable,
          bridgeUrl: `${current.bridgeUrl}/v1`,
          consoleUrl: current.consoleUrl,
          bridgeReachable: reachable,
          loggedIn: Boolean(view.loggedIn && !view.expired),
          account: String(view.account || '-'),
          status,
          ...(error ? { error } : {}),
        }
      },
    },
    {
      name: 'loomy_login_help',
      description: '返回 Loomy 本地控制台的登录入口和步骤（短信登录、导入 Session、从本机 Loomy 客户端导入）。当 loomy_status 显示未登录或会话过期时使用。',
      parameters: emptyParams(),
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            consoleUrl: { type: 'string' },
            bridgeUrl: { type: 'string' },
            loggedIn: { type: 'boolean' },
            steps: { type: 'array', items: { type: 'string' } },
            message: { type: 'string' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => jsonText(formatLoginHelp(info(), value)),
      },
      async execute() {
        const current = info()
        const view = bridge.authView()
        return {
          ok: true,
          consoleUrl: current.consoleUrl,
          bridgeUrl: `${current.bridgeUrl}/v1`,
          loggedIn: Boolean(view.loggedIn && !view.expired),
          steps: [
            '在浏览器打开控制台链接',
            '短信登录：输入手机号获取验证码并登录',
            '或导入 Session：粘贴 Loomy 客户端的 session',
            '或从本机客户端导入：自动查找本机 Loomy 登录态',
            '登录后在 DSH 模型选择器中选择 Loomy 模型',
          ],
          message: view.loggedIn && !view.expired ? '当前已登录，可直接使用 Loomy 模型。' : '尚未登录或会话已过期。',
        }
      },
    },
  ]
  return tools
}
