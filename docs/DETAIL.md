# dsh-loomy-model-bridge 插件详情

## 这是什么

`qiaoqiao-loomy-model-bridge` 是一个 WorkBuddy 技能：它带一个 Python 实现的 Loomy 模型桥（账号登录 + 模型网关客户端）、一个本地控制台网页、一个 OpenAI 兼容 HTTP 桥和一组 MCP 工具。本插件把同样的能力搬进 DeepSeek Harness（DSH）：

- 不再需要技能里预置的 Python 脚本和第三方环境，全部是纯 Node ESM（零第三方依赖，仅用 `node:` 内置模块）；
- 模型不再只通过 OpenAI 桥给外部工具用，而是直接注册成 DSH 的 `loomy` 提供商，出现在模型选择器里；
- 控制台、工具、桥接三个入口都挂在同一个 DSH 插件进程内，随 DSH 启停。

协议常量与原始技能 `scripts/loomy.py` 保持一致：账号服务 `https://account.xfinfr.com`、模型网关 `https://loomyad.xunfei.cn/api/v1`、`appid=GM3LOOMY`、`loomy-version=0.9.39`、`AkId`/`AkSecret` 为 Loomy 桌面客户端公开的内置值、会话有效期 14 天、模型缓存 300 秒、积分缓存 120 秒。

## 目录结构

| 文件 | 职责 |
| --- | --- |
| `index.mjs` | DSH host 插件入口：导出 `name`、`inject: ['llm','tools']`、`apply(ctx, config)`；注册适配器、7 个工具、启动两个本地服务与签到调度器、注册 dispose 清理 |
| `cordis.patch.yml` | bundle patch：`insert` 一条 id 为 `loomy-bridge` 的插件项，name 指向 npm 包名 |
| `src/loomy.mjs` | Loomy 客户端：账号签名、短信/会话登录、会话文件持久化、模型列表缓存、模型解析、网关请求头、聊天（流式/非流式）、积分、工作台每日签到、本机客户端会话导入 |
| `src/adapter.mjs` | DSH `LlmAdapter` 鸭子类型实现：DSH 消息 → OpenAI 线格式、工具定义转换、用量归一化、SSE 解析、文本/思考/工具调用块事件流 |
| `src/servers.mjs` | 控制台 HTTP 服务（静态页 + JSON API + SSE）和 OpenAI 兼容桥接服务 |
| `src/console.html` | 中文单页控制台；服务端注入令牌、版本、提供商 ID |
| `src/checkin.mjs` | `DailyCheckinScheduler`：启动 / 每天北京时间 0 点 / 次日首次请求触发签到，今日缓存、有限次指数退避重试、状态快照与 `checkin.json` 持久化 |
| `src/tools.mjs` | 7 个 `loomy_*` 工具定义（纯 JSON Schema 参数 + `execute` + `output.render`） |
| `locale/zh.json`、`locale/en.json` | DSH 插件页标题、描述、详情入口 |
| `tests/` | `node --test` 测试：客户端、适配器、两个服务与工具、清单文件；全部基于本地 mock 网关 |

## 与 DSH 的集成方式

插件不导入 `@deepseek-ai/*` 运行时包，而是使用宿主提供的服务对象，避免与 DSH 版本绑定：

1. **模型提供商**：调用 `ctx.llm.registerAdapter(['loomy'], adapter)`。`adapter` 提供 `providerInfo`、`providerRetryPolicy`、`listModels`、`resolveModel`、`prepareCall`、`stream`。
   - 模型 ID 形如 `loomy/<Loomy 模型 id>`；适配器解析/透传 `custom-local:` 前缀，`auto` 取第一个文本模型。
   - 思考模型（`capabilities.reasoning`）向上暴露 `low/medium/high` 三档推理强度。
   - 用量转换遵守 DSH 约定：`inputTokens` 只统计未命中缓存的输入，`cacheReadTokens`、`reasoningTokens` 单列。
   - 登录/登出/成功调用后通过 `ctx.emit('llm/models-updated', 'loomy')` 通知模型目录刷新。
   - 每个 Loomy 请求都带 `User-Agent: deepseek-harness/<版本> (+https://github.com/deepseek-ai/deepseek-harness)` 归因头。
2. **工具**：`ctx.tools.register(tool)` 注册 7 个工具，工具返回结构化对象，`output.render` 渲染为中文文本。`ctx.tools.register` 的返回值（函数或带 `dispose()` 的对象）在插件 dispose 时调用。`loomy_status` / `loomy_models` / `loomy_quota` / `loomy_chat` / `loomy_bridge_health` 每次执行会顺带触发一次签到调度的「次日首次请求」检查；`loomy_checkin` 直接调用调度器。
3. **签到触发**：`DailyCheckinScheduler` 在插件 `boot()` 中随启动检查一次；登录/导入成功后经 `hooks.onAuthChange` 立即检查；适配器 `listModels`/`generate` 与本地服务的每次请求经 `hooks.onRequest` 调用轻量 `touch()`，只有跨过北京时间自然日且今日未完成时才发请求；成功或失败后定时器排到下一个北京时间 0 点 + `LOOMY_CHECKIN_MIDNIGHT_DELAY_MS`。
4. **状态与清理**：`apply` 内所有注册动作都包在 try/catch 中，失败只记日志，不影响 DSH host 启动；`ctx.on('dispose', cleanup)` 停止签到定时器、关闭两个 HTTP 服务并释放注册。

## 控制台 API（默认 6800）

控制台随插件进程启动，默认监听 `127.0.0.1:6800`（`LOOMY_GUI_PORT` 可改起始端口，被占用时自动顺延最多 40 个端口），只允许本机访问；实际地址见 `loomy_status` / `loomy_login_help` 返回的 `consoleUrl`。在运行 DSH 的这台电脑的浏览器里直接打开 `http://127.0.0.1:<端口>/` 即可，服务端会把当次启动的随机令牌注入页面（`__LOOMY_TOKEN__` 占位符替换），不需要手动在 URL 上加 token。控制台地址与 OpenAI 兼容桥接地址（默认 7705）是两个不同服务，不要混淆。

除静态页 `GET /` 外，所有 `/api/*` 都需要 `Authorization: Bearer <页面令牌>` 或 `?token=<令牌>`；浏览器请求若带 `Origin` 头，仅允许 `127.0.0.1` / `localhost` / `::1`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/status` | 登录态、账号、掩码、来源、过期时间、模型缓存数、端口与状态目录 |
| `GET /api/checkin` | 今日签到状态快照（`loggedIn, enabled, date, businessDate, status, claimed, already, amount, resetsAt, checkedAt, source, running, retrying, ...`） |
| `POST /api/checkin` `{force?: boolean}` | 通过调度器检查/领取今日签到；`force: true` 忽略本地今日缓存重新查询服务器（控制台按钮总是传 `true`）；返回 `{ok, checkin, result}` |
| `GET /api/models[?force=1]` | 全部模型（含生图标注、能力 flags、上下文长度） |
| `GET /api/quota[?force=1]` | 余额、每日额度、可用额度与原始数据 |
| `POST /api/sms/send` `{phone}` | 发送短信验证码 |
| `POST /api/sms/verify` `{phone, code}` | 校验验证码并保存会话 |
| `POST /api/session/import` `{session}` | 校验并保存手动粘贴的 session |
| `POST /api/client/import` `{path?}` | 校验并导入本机 Loomy 客户端登录态 |
| `POST /api/logout` | 清除本地登录态 |
| `POST /api/chat` `{message, model?, system?, max_tokens?, temperature?}` | 非流式对话测试 |
| `POST /api/chat/stream` 同上 | 流式对话测试，SSE 事件：`{model}`、`{reasoning}`、`{content}`、`{done, model, usage, finish_reason}`、`{error, code}` |

## OpenAI 兼容桥接（默认 7705）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health`（或 `/healthz`、`/v1/health`） | `{status:'ok', bridge:'loomy-dsh', provider:'loomy', logged_in, account, pid, base_url}` |
| `GET /v1/models` | OpenAI `/models` 格式；只含文本模型，附 `context_length`、`capabilities`、`output_modalities` |
| `POST /v1/chat/completions` | 透传 OpenAI 请求；`stream:true` 时把上游 SSE 原样转发；模型名支持 `auto`、Loomy id 或 `custom-local:` 前缀 |

与原技能一致，桥接服务不校验 API Key（仅限制浏览器同源），因为它只绑定 `127.0.0.1`、面向本机工具。不要把端口暴露到局域网或公网。

## 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `loomy_status` | 无 | 登录态、账号、掩码、控制台/桥接地址、模型缓存、状态目录 |
| `loomy_models` | `force?: boolean` | 列出可用文本模型（过滤生图模型），带上下文与能力 flags |
| `loomy_quota` | `force?: boolean` | 余额、每日额度、可用额度 |
| `loomy_chat` | `prompt`（必填）、`model?`、`system?`、`max_tokens?` | 非流式对话，返回内容、思考、用量、消耗积分 |
| `loomy_checkin` | `force?: boolean` | 检查并领取今日 Loomy 每日签到积分（幂等）；`force: true` 忽略今日缓存重新向服务器查询。正常无需调用，调度器会自动完成 |
| `loomy_bridge_health` | 无 | 请求本地桥接 `/health`，报告运行状态与登录态 |
| `loomy_login_help` | 无 | 返回本地控制台地址（根地址，不含 token）与登录步骤；已登录时说明可直接使用 |

### 每日签到协议与状态机

- 工作台基址默认 `https://loomy.xunfei.cn/api/workspace`，可被 `LOOMY_WORKSPACE_BASE` 覆盖。
- 查询：`GET /auth/points-summary`，请求头 `token: <session>`、`accept: application/json`、`content-type: application/json` 及 DSH 归因 UA。返回 `data.{permanent, daily, dailyCheckIn:{status, amount, businessDate, resetsAt}}`。
- 领取：`POST /points/daily-check-in`，请求体 `{businessDate: 'YYYY-MM-DD'}`（按北京时间 `Asia/Shanghai` 计算），同样的 `token` 头。返回 `data.dailyCheckIn.status`；服务端幂等，重复调用保持 `claimed`。
- 状态：`available` → 调领取接口；领取后确认 `claimed` 才算 `claimed`（`claimed: true`）；`claimed` → `already`（`already: true`，不再 POST）；`inactive` → 今日不可签到；未知状态或领取后未确认 → 失败但不自动重试（`CHECKIN_NOT_CLAIMED` / `INVALID_RESPONSE`）。
- 鉴权失败（401/403 或业务码 `020002/100002`）标记 `authExpired`，不自动重试；网络错误、429、5xx 等按 `LOOMY_CHECKIN_RETRY_MS`（默认 60000 ms）起步做指数退避，单次上限 30 分钟，最多 `LOOMY_CHECKIN_RETRY_MAX`（默认 4）次。
- `LOOMY_AUTO_CHECKIN=off`（或 `0/false/no`）只关闭自动调度与自动签到，`loomy_checkin` 工具与控制台「立即签到」仍可手动调用。
- 结果写入 `checkin.json`：`{version:1, date, businessDate, sessionHash, status, claimed, already, amount, resetsAt, daily, permanent, checkedAt, source, ...}`；`sessionHash` 为 session 的 SHA-256 前 16 位，不落盘明文。

## 登录态与凭据

- 默认状态目录 `%DSH_HOME%\loomy-bridge`（`DSH_HOME` 未设置时是 `~/.dsh`）。
- `auth.json`：`{session, userid, phone, loginid, source, obtained_at, expire_at}`；`source` 为 `sms` / `manual` / `client`。文件以 0600 权限写入（Windows 上由 ACL 决定），日志与工具输出只展示掩码。
- `sms.json`：发送验证码后的 `{phone, msgid, sent_at}`，验证成功即删除。
- `checkin.json`：签到状态与结果元数据（见上），不含 session 明文；切换账号时 `sessionHash` 不匹配会重新签到。
- 过期判断使用 `expire_at`（默认 14 天）与网关 `020002/100002/401/403` 错误码；网关返回鉴权失败时模型列表变为空并触发模型目录刷新，控制台提示重新登录。
- Loomy 的 AkId/AkSecret 是桌面客户端公开内置值，可被环境变量覆盖；本插件不收集、不上传任何额外信息。

## 测试与验证

`tests/mock-upstream.mjs` 启动本地 HTTP mock，模拟账号服务（发短信/校验）、`/api/v1/models`、`/api/v1/chat/completions`（流式含思考与工具调用、非流式）、积分接口、工作台签到接口（`/api/workspace/auth/points-summary`、`/api/workspace/points/daily-check-in`），并记录收到的请求头与请求体。测试覆盖：

- 账号签名头与 9 行待签名串、归因 UA；
- 短信登录 → 模型/过滤/解析 → 积分 → 对话 → 登出；手动与客户端目录导入；过期会话不发请求；
- 适配器消息/工具/用量映射、SSE 解析、模型目录与 `prepareCall`、流式思考/文本/工具调用块、未登录 AUTH 失败、已解析形态的 `providerRetryPolicy()`（顶层退避字段，DSH 直接消费时 `delayMs` 为有限数且 `llm/retry` 事件可无损 JSON 序列化）；
- 控制台鉴权、跨源拒绝、全部 API、SSE 流、导入与登出；
- 桥接健康检查、模型列表、非流式与流式转发、错误码、登出后的 401；
- 工具参数、执行结果与渲染文本；
- 每日签到：配置项与北京时间日期/午夜计算、签到/缓存/已签到/不活跃/鉴权失败结果、调度器启动签到、跨日首次请求补签、失败退避重试、鉴权失败不重试、`LOOMY_AUTO_CHECKIN=off` 开关、`checkin.json` 不泄漏 session、控制台 `/api/checkin` 接口。
- 清单字段、locale JSON、icon SVG、入口导出与“不导入宿主内部模块”。

真实 Loomy 网关的登录与对话属于联网冒烟测试，需要在 DSH 中安装并重启后由用户用本人账号在控制台完成，测试套件不访问外网。

## 已知限制

- Loomy 上游是第三方非公开接口，字段或地址可能变化；账号风控、验证码策略、模型清单与积分规则由 Loomy 决定。
- 当前只接入纯文本对话模型；生图模型在列表中标注但不会出现在 DSH 模型选择器与 OpenAI 桥接中。
- 历史消息中的图片/文件块以 `[图片]`、`[文件] 名称` 占位转发，原技能同样不处理多模态。
- 工具调用依赖 Loomy 上游是否返回 `tool_calls` 以及模型是否支持；不支持工具调用的模型仍可正常对话。
- 本插件不是 Loomy 官方产品；若 Loomy 服务变更导致登录失败，需要更新协议实现。
