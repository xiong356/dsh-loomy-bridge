/**
 * dsh-loomy-model-bridge — DeepSeek Harness plugin entry (host side).
 *
 * Registers:
 *   1. an `loomy` provider route in the DSH model selector (LlmAdapter);
 *   2. seven loomy_* tools in the DSH tool registry;
 *   3. a token-protected local console (default 127.0.0.1:6800) for login,
 *      model list, quota and chat testing;
 *   4. a local OpenAI-compatible bridge (default 127.0.0.1:7705).
 *
 * Pure Node ESM, zero runtime dependencies, zero @deepseek-ai imports.
 */
import { LoomyBridge, getConfig, PROVIDER_ID, PLUGIN_VERSION } from './src/loomy.mjs'
import { createLoomyAdapter } from './src/adapter.mjs'
import { createLoomyTools } from './src/tools.mjs'
import { startBridgeServer, startConsoleServer } from './src/servers.mjs'
import { DailyCheckinScheduler } from './src/checkin.mjs'

export const name = 'loomy-bridge'
export const inject = ['llm', 'tools']

function warn(scope, error) {
  try {
    console.warn(`[loomy-dsh] ${scope}: ${error && error.message ? error.message : String(error)}`)
  } catch { /* ignore */ }
}

export function apply(ctx, config) {
  const runtimeConfig = getConfig(process.env)
  let bridge
  try {
    bridge = new LoomyBridge(runtimeConfig)
  } catch (error) {
    warn('初始化 Loomy 客户端失败', error)
    return
  }

  const disposers = []
  let adapterDispose
  let consoleServer
  let bridgeServer
  const checkin = new DailyCheckinScheduler({
    bridge,
    config: runtimeConfig,
    log: console,
  })
  const info = {
    pluginVersion: PLUGIN_VERSION,
    consoleUrl: '',
    bridgeUrl: '',
    consolePort: 0,
    bridgePort: 0,
    stateDir: runtimeConfig.stateDir,
  }

  const getInfo = () => ({
    pluginVersion: PLUGIN_VERSION,
    consoleUrl: info.consoleUrl || '(控制台尚未就绪)',
    bridgeUrl: info.bridgeUrl || 'http://127.0.0.1:7705/v1',
    consolePort: info.consolePort,
    bridgePort: info.bridgePort,
    modelCount: bridge.modelCache && Array.isArray(bridge.modelCache.models) ? bridge.textModels(bridge.modelCache.models).length : 0,
    stateDir: runtimeConfig.stateDir,
  })

  const notifyModels = () => {
    try {
      ctx.emit('llm/models-updated', PROVIDER_ID)
    } catch (error) {
      warn('通知模型目录更新失败', error)
    }
  }
  const onAuthChange = () => {
    try { bridge.clearCaches() } catch { /* ignore */ }
    notifyModels()
    void checkin.onAuthChange().catch(() => {})
  }
  const onAuthExpired = () => {
    try { bridge.clearCaches() } catch { /* ignore */ }
    notifyModels()
  }
  const onRequest = () => {
    void checkin.touch('request').catch(() => {})
  }

  // 1. LLM adapter
  try {
    const adapter = createLoomyAdapter(bridge, {
      onSuccess: () => { notifyModels(); onRequest() },
      onAuthExpired,
      onRequest,
    })
    const registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    if (typeof registration === 'function') {
      adapterDispose = () => registration()
    } else if (registration && typeof registration.dispose === 'function') {
      adapterDispose = () => registration.dispose()
    }
  } catch (error) {
    warn('注册 Loomy 模型提供商失败', error)
  }

  // 2. Tools
  try {
    const tools = createLoomyTools({ bridge, config: runtimeConfig, getInfo, checkin })
    for (const tool of tools) {
      try {
        const dispose = ctx.tools.register(tool)
        if (typeof dispose === 'function') disposers.push(dispose)
        else if (dispose && typeof dispose.dispose === 'function') disposers.push(() => dispose.dispose())
      } catch (error) {
        warn(`注册工具 ${tool.name} 失败`, error)
      }
    }
  } catch (error) {
    warn('创建 Loomy 工具失败', error)
  }

  // 3 + 4. Loopback servers (async, never throw into host startup)
  const boot = (async () => {
    const checkinBoot = checkin.start().catch(error => {
      warn('启动自动签到调度失败', error)
    })
    try {
      bridgeServer = await startBridgeServer({
        bridge,
        config: runtimeConfig,
        hooks: { onAuthExpired, onRequest },
      })
      info.bridgePort = bridgeServer.port
      info.bridgeUrl = bridgeServer.url
    } catch (error) {
      warn('启动本地 OpenAI 桥接服务失败', error)
    }
    try {
      consoleServer = await startConsoleServer({
        bridge,
        config: runtimeConfig,
        hooks: { onAuthChange, onRequest },
        checkin,
      })
      consoleServer.meta.bridgePort = info.bridgePort
      consoleServer.meta.consolePort = consoleServer.port
      consoleServer.meta.stateDir = runtimeConfig.stateDir
      consoleServer.meta.gatewayBase = runtimeConfig.modelBase
      info.consolePort = consoleServer.port
      info.consoleUrl = consoleServer.url
      console.log(`[loomy-dsh] Loomy 控制台: ${consoleServer.url}  (令牌已写入页面，仅本机可访问)`)
      if (info.bridgeUrl) console.log(`[loomy-dsh] OpenAI 兼容桥接: ${info.bridgeUrl}`)
    } catch (error) {
      warn('启动本地 Loomy 控制台失败', error)
    }
    void checkinBoot
  })()

  // Expose a tiny handle for diagnostics/tests through the plugin context.
  try {
    ctx.set?.('loomyBridgeInfo', { info, getConfig: () => runtimeConfig, boot, checkin })
  } catch { /* optional */ }

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch { /* ignore */ }
    }
    try { adapterDispose?.() } catch { /* ignore */ }
    try { consoleServer?.close() } catch { /* ignore */ }
    try { bridgeServer?.close() } catch { /* ignore */ }
    try { checkin.stop() } catch { /* ignore */ }
  }
  try {
    // Cordis disposes plugin-owned effects when the fiber is reloaded or stopped.
    // ctx.effect is the lifecycle hook the built-in DSH plugins use for this.
    if (typeof ctx.effect === 'function') ctx.effect(() => cleanup, 'loomy-bridge.cleanup()')
    else if (typeof ctx.on === 'function') ctx.on('dispose', cleanup)
  } catch (error) {
    warn('注册清理钩子失败', error)
  }
}

export default { name, inject, apply }
