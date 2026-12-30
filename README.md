# dsh-loomy-bridge

把 Loomy 账号下的模型接入 **DeepSeek Harness（DSH）** 的非官方社区插件。安装后，Loomy 的文本模型会直接出现在 DSH 的模型选择器里，可以正常对话、流式思考、调用工具；同时附带一个本地登录控制台、一个 OpenAI 兼容桥接服务、每日积分自动签到调度，以及 7 个 `loomy_*` 助手工具。

> 本项目是社区作品，不是 Loomy 或 DeepSeek 官方产品。它复用了 Loomy 桌面客户端的公开接口与内置客户端凭据（AK/SK），仅建议使用**你自己的** Loomy 账号。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.4.0--rc.1%20%3C0.5.0-4D6BFE)
![Node](https://img.shields.io/badge/Node.js-%3E%3D20-339933)

## 这是什么

`dsh-loomy-bridge`（包名 `dsh-loomy-model-bridge`）是把 WorkBuddy 技能 `qiaoqiao-loomy-model-bridge` v1.1.1 的能力完整搬进 DSH 的插件，使用纯 Node ESM 重写，**零第三方运行时依赖**，无需 Python、无需构建：

- 在 DSH 内部直接注册 `loomy` 模型提供商，而不是只做一个外部代理；
- 控制台、OpenAI 桥接和助手工具都挂在同一个插件进程内，随 DSH 启停；
- 登录态只保存在本机 DSH 用户目录，不写进插件仓库。

## 功能特性

- **DSH 模型提供商 `loomy`**：从 Loomy 账号动态获取模型列表（自动过滤生图模型），支持流式输出、思考内容（`reasoning_content`）、工具调用（`tool_calls`）、自动标题生成与 `auto` 模型。思考模型可切换 `low / medium / high` 三档推理强度。
- **本地登录控制台**（默认 `http://127.0.0.1:6800/`）：短信验证码登录、粘贴 Session 导入、从本机 Loomy 客户端导入、查看模型、查询积分、查看今日签到状态并手动签到、在线对话测试。
- **OpenAI 兼容桥接**（默认 `http://127.0.0.1:7705/v1`）：提供 `/v1/models`、`/v1/chat/completions`（支持流式）和健康检查，供其他本地工具以 OpenAI 协议调用 Loomy。
- **7 个 `loomy_*` 工具**：`loomy_status`、`loomy_models`、`loomy_quota`、`loomy_chat`、`loomy_checkin`、`loomy_bridge_health`、`loomy_login_help`，让助手自己检查登录、查额度、查模型、测试对话和手动签到。
- **每日积分自动签到**：登录后插件会在启动时、每天北京时间 0 点后、或次日首次请求时自动检查并领取 Loomy 每日签到积分；服务端幂等，已签到不会重复领取，失败的临时错误会有限次退避重试。无需打开 Loomy 客户端或 WorkBuddy。
- **登录态持久化与过期检测**：会话默认按 14 天记录（实际以网关为准），过期后模型列表为空并提示重新登录。
- **上游限流友好**：对 Loomy 返回的 HTTP 429「模型服务当前繁忙」自动做较长退避重试，并给出明确提示。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| DeepSeek Harness | 桌面版 `>=0.4.0-rc.1` 且 `<0.5.0`（在 0.4.0-rc.1 上实测） |
| Node.js | `>=20`（DSH 自带的运行时即可，插件无需额外安装依赖） |
| Loomy 账号 | 你自己的可用账号；对话会消耗 Loomy 每日积分，具体规则由 Loomy 决定 |
| 操作系统 | 主要在 Windows 上验证；代码为纯 Node ESM，理论上支持 macOS / Linux，但这两端未实测 |

## 安装

插件不需要 `npm install` 或编译，克隆仓库后在 DSH 里安装即可。

```powershell
git clone https://github.com/xiong356/dsh-loomy-bridge.git
cd dsh-loomy-bridge
```

### 方式一：DSH 桌面版插件管理

1. 打开 DSH 的**插件管理**，选择「从本地目录/路径安装」；
2. 填写克隆下来的仓库目录的绝对路径（含 `package.json` 的那一层）；
3. 安装完成后**重启 DSH 桌面版**（host 侧插件需要重启才会加载）。

### 方式二：命令行安装

若 `dsh` 命令已在 `PATH` 中：

```powershell
dsh plugin --profile desktop add <克隆目录的绝对路径>
```

Windows 桌面版通常可以使用安装目录里的 CLI（把 `<DSH安装目录>` 换成你的实际路径）：

```powershell
& "<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "<克隆目录的绝对路径>"
```

安装后同样需要重启 DSH。

> 个人 profile 下的 `cordis.patch.yml` 和 `package.json` 由 DSH 安装器维护，请不要手动修改。若 DSH 因第三方插件无法启动，桌面端会弹出恢复对话框，选择「Disable third-party plugins...」即可回到安全状态。

## 快速开始

1. **重启 DSH**，确认插件已启用。模型选择器中应出现 **Loomy** 提供商（若尚未登录，模型列表为空是正常的）。
2. **打开登录控制台**：插件随 DSH 启动本地控制台，默认地址是 `http://127.0.0.1:6800/`。在运行 DSH 的这台电脑的浏览器里**直接打开这个根地址**即可（页面已内置本次启动的访问令牌，不用手工拼 `?token=`）。端口被占用时会自动顺延，实际地址以 `loomy_status`、`loomy_login_help` 返回的 `consoleUrl` 或 DSH 启动日志为准。注意控制台地址不是下面的 OpenAI 桥接地址。
3. **登录 Loomy**（三选一）：
   - **短信验证码登录**：在控制台输入 11 位手机号，获取验证码并提交；
   - **粘贴 Session 导入**：把 Loomy 客户端里的 session 粘贴到控制台；
   - **从本机 Loomy 客户端导入**：填写 Loomy 客户端数据目录（留空则扫描默认位置）后点击导入。
4. 登录成功后模型列表会自动刷新。
5. 在 DSH 的模型选择器中展开 **Loomy**，选择任意文本模型（或 `auto`）即可开始对话。

## 使用说明

### 1. 在 DSH 中使用 Loomy 模型

- 提供商 ID 为 `loomy`，模型 ID 形如 `loomy/<Loomy 模型 id>`；模型清单与上下文长度来自 Loomy 网关。
- `auto` 会自动选用账号下的第一个可用文本模型。
- 思考模型会暴露 `low / medium / high` 推理强度，可在模型设置里切换。
- 生图模型会被自动过滤，不会出现在 DSH 模型选择器里。
- 每次请求都会携带归因 User-Agent：`deepseek-harness/<版本> (+https://github.com/deepseek-ai/deepseek-harness)`，可用环境变量 `DSH_USER_AGENT_SUFFIX` 追加自定义产品令牌。

### 2. 本地登录控制台

- **地址**：默认 `http://127.0.0.1:6800/`，随 DSH 插件启动。端口被占用时会从 `LOOMY_GUI_PORT`（默认 6800）起自动顺延，实际端口以 `loomy_status` / `loomy_login_help` 返回的 `consoleUrl` 或 DSH 启动日志为准。
- **怎么打开**：在运行 DSH 的这台电脑的浏览器里直接打开 `http://127.0.0.1:6800/`（不要用 `127.0.0.1:7705/v1`，那是 OpenAI 兼容桥接地址）。控制台只绑定回环地址，仅本机可访问，DSH 停止后控制台也随插件关闭。页面由本机服务注入本次启动的随机令牌，无需手动在 URL 上加 token；页面里的所有 `/api/*` 请求都需要这个 Bearer 令牌并拒绝非同源 Origin，令牌每次插件重启都会变化（刷新页面即可拿到新令牌；脚本调用 API 时可用 `Authorization: Bearer <令牌>` 或 `?token=<令牌>`）。
- **能做什么**：查看登录状态与今日签到状态并点「立即签到」领取积分；短信登录 / 登出 / 导入 Session / 从本机 Loomy 客户端导入；模型列表与能力标记、积分查询、普通与流式对话测试。完整 API 列表见 [docs/DETAIL.md](docs/DETAIL.md)。

### 3. OpenAI 兼容桥接

默认地址 `http://127.0.0.1:7705/v1`（实际端口以 `loomy_status` 或 `loomy_bridge_health` 返回为准，端口被占用时会自动顺延）。不需要 API Key，其他工具把 Base URL 指过来即可：

```bash
curl http://127.0.0.1:7705/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}],"stream":false}'
```

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health`（也支持 `/healthz`、`/v1/health`） | 健康检查：运行状态、是否登录、账号掩码、桥接地址、PID |
| `GET /v1/models` | OpenAI `/models` 格式的可用文本模型列表 |
| `POST /v1/chat/completions` | OpenAI 协议的对话补全；`stream:true` 时转发上游 SSE；模型名支持 `auto`、Loomy id 或 `custom-local:` 前缀 |

### 4. 助手工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `loomy_status` | 无 | 登录状态、账号掩码、控制台/桥接地址、模型缓存、状态目录、今日签到状态 |
| `loomy_models` | `force?: boolean` | 列出可用文本模型（可强制刷新缓存） |
| `loomy_quota` | `force?: boolean` | 余额、每日额度、可用额度（可强制刷新缓存） |
| `loomy_chat` | `prompt`（必填）、`model?`、`system?`、`max_tokens?` | 非流式对话测试，返回内容、思考、用量与消耗积分 |
| `loomy_checkin` | `force?: boolean` | 检查并领取今日 Loomy 每日签到积分（幂等）。平时不用调用，插件会自动签到；`force: true` 忽略今日缓存重新向服务器查询 |
| `loomy_bridge_health` | 无 | 请求本地桥接的 `/health`，报告运行状态与登录态 |
| `loomy_login_help` | 无 | 返回带令牌的控制台链接与登录步骤 |

### 5. 每日积分自动签到

Loomy 的每日积分需要在每个北京时间自然日手动点一次签到（不是打开客户端就一定会到账）。本插件把这个动作自动化：

- **什么时候签到**：插件启动时（已登录）检查一次；每天北京时间 0 点后自动签到；若当时进程休眠或断网错过了定时器，则次日第一条 `loomy_*` 工具、控制台或模型请求到达时补检查一次。
- **怎么签**：先查询今日签到状态；只有状态为 `available` 时才调用领取接口 `POST /api/workspace/points/daily-check-in`，领取结果是服务端幂等的。`claimed` 会被识别为今日已签到，`inactive` 表示当前账号不参与活动，两者都不会反复请求。
- **失败重试**：网络错误、429、5xx 等临时失败按 `LOOMY_CHECKIN_RETRY_MS` 起步做指数退避（上限 30 分钟），默认最多重试 4 次；登录过期或服务端未确认领取成功不盲目重试。重试用尽后，可在控制台点「立即签到」或调用 `loomy_checkin`（`force: true`）手动重试。
- **记录与安全**：结果写入状态目录的 `checkin.json`（只含日期、状态、积分数额和登录会话的短哈希，**不保存 session 明文**）；登录会话仍只在 `auth.json`。
- **关闭**：设置环境变量 `LOOMY_AUTO_CHECKIN=off`（也接受 `0` / `false` / `no`）即可停用自动签到，手动签到工具和控制台按钮仍可使用。
- **说明**：签到接口来自 Loomy 网页/客户端工作台，属于非公开接口，可能随官方调整而变化；领取规则、奖励数额与活动资格以 Loomy 为准。

### 6. 环境变量（可选）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LOOMY_STATE_DIR` | `%DSH_HOME%\loomy-bridge`（即 `~/.dsh/loomy-bridge`） | 登录态、临时短信状态与签到状态目录 |
| `LOOMY_ACCOUNT_BASE` | `https://account.xfinfr.com` | Loomy 账号服务地址 |
| `LOOMY_MODEL_BASE` | `https://loomyad.xunfei.cn/api/v1` | Loomy 模型网关地址 |
| `LOOMY_WORKSPACE_BASE` | `https://loomy.xunfei.cn/api/workspace` | Loomy 工作台接口地址（签到用） |
| `LOOMY_POINTS_URL` | 网关积分接口 | 积分查询地址覆盖 |
| `LOOMY_GUI_PORT` | `6800` | 控制台起始端口，被占用时自动顺延（最多尝试 40 个） |
| `LOOMY_PROXY_PORT` | `7705` | 桥接服务起始端口，规则同上 |
| `LOOMY_MODEL_CACHE_TTL` | `300` | 模型列表缓存秒数 |
| `LOOMY_POINTS_CACHE_TTL` | `120` | 积分缓存秒数 |
| `LOOMY_TIMEOUT_MS` | `300000` | 聊天请求超时毫秒数 |
| `LOOMY_AUTO_CHECKIN` | 开启 | 设为 `off` / `0` / `false` / `no` 关闭自动签到 |
| `LOOMY_CHECKIN_RETRY_MS` | `60000` | 签到失败首次重试等待毫秒数（之后指数退避） |
| `LOOMY_CHECKIN_RETRY_MAX` | `4` | 签到失败最多自动重试次数 |
| `LOOMY_CHECKIN_MIDNIGHT_DELAY_MS` | `3000` | 北京时间 0 点后延迟多少毫秒再签到，避免抢在日切瞬间 |
| `LOOMY_AK_ID` / `LOOMY_AK_SECRET` | Loomy 桌面客户端公开的内置值 | 账号接口签名凭据，一般无需设置 |
| `DSH_USER_AGENT_SUFFIX` | 空 | 追加到归因 User-Agent 的产品令牌 |

### 7. 登录态与数据

- 登录态默认保存在 `%DSH_HOME%\loomy-bridge\auth.json`（`DSH_HOME` 未设置时是 `~/.dsh/loomy-bridge/auth.json`），内容为 `{session, userid, phone, loginid, source, obtained_at, expire_at}`。
- 短信登录过程中会暂存 `sms.json`，验证成功后删除。
- 签到状态保存在同一目录的 `checkin.json`，只含日期、状态、金额与会话短哈希，不含 session 明文。
- 文件以 0600 权限写入（Windows 上由 ACL 决定）；日志与工具输出只显示手机号和会话的掩码。
- 这些文件不在插件目录里，也不会进入 Git 仓库；`.gitignore` 已忽略 `auth.json`、`sms.json` 等本地状态文件。

## 注意事项

- **非官方、第三方服务风险**：本插件复用了 Loomy 桌面客户端公开的接口与内置 AK/SK，可能因 Loomy 服务更新、风控策略、验证码策略、模型清单或积分规则变化而失效。请只使用你自己的账号，遵守 Loomy 的服务条款，风险自担；不建议在重要或生产环境中依赖。
- **上游限流（HTTP 429）**：对话出现 `模型服务当前繁忙，请稍候` / `code: RATE_LIMIT` 时，通常插件和登录都正常，只是 Loomy 上游对对话接口限流，多见于连续多步工具调用、高 token 请求的密集突发。插件会自动退避重试 5 次（基础间隔 5 秒起步、封顶 20 秒，另加 ±20% 抖动，5 次合计约 75 秒）；若仍失败，请等待 1–2 分钟再发，期间不要连续手动重试或反复切换模型。此时 `loomy_status`、`loomy_models`、`loomy_quota` 仍可正常使用。
- **积分**：每次成功对话会消耗 Loomy 积分（每日额度由 Loomy 决定），失败请求通常不扣积分。用 `loomy_quota` 可查看余额、每日额度与可用额度。每日签到积分由自动签到调度领取，规则与奖励数额以 Loomy 官方为准；若上游签到接口变更，签到失败不会影响对话、模型列表等其他功能。
- **只监听本机**：控制台与桥接都只绑定 `127.0.0.1`。控制台 API 需要页面内注入的随机 Bearer 令牌；**桥接服务对非浏览器客户端不要求令牌**（与原技能一致），请勿把端口转发到局域网或公网，也不要在不可信的多用户机器上长期开启。
- **令牌会变**：控制台链接里的令牌每次插件重启都会变化，请向助手重新索取最新链接（`loomy_status` / `loomy_login_help`）。
- **宿主插件需重启**：安装、更新或重载后，host 侧代码需要重启 DSH 桌面版才会生效；刷新网页只能刷新界面。
- **兼容范围**：仅声明支持 DSH `>=0.4.0-rc.1 <0.5.0` 和 Node.js `>=20`；DSH 大版本升级后若接口变化可能需要适配。macOS / Linux 未实测。
- **只接入文本模型**：生图模型会被过滤；历史消息中的图片/文件块会以 `[图片]`、`[文件] 名称` 占位转发，本插件不处理多模态。工具调用依赖 Loomy 上游返回 `tool_calls`，不支持的模型仍可正常对话。
- **不收集额外信息**：插件不收集、不上传任何额外遥测数据；除登录、模型、积分与对话请求外，还会在工作台签到接口查询并领取每日积分（可用 `LOOMY_AUTO_CHECKIN=off` 关闭），以及读取本机客户端会话目录。所有 Loomy 请求都会附带上述 DSH 归因 User-Agent。

## 常见问题

| 现象 | 排查 |
| --- | --- |
| 模型选择器里没有 Loomy 或列表为空 | 确认插件已启用并重启过 DSH；调用 `loomy_status` 查看是否已登录、模型缓存数量；未登录时请打开控制台登录 |
| 对话提示「模型服务当前繁忙」/ 429 | 上游限流，见上方注意事项；等待 1–2 分钟后重试，插件已自动退避重试 |
| 今日签到显示失败或未自动领取 | 调用 `loomy_checkin`（传 `force: true`）或在控制台点「立即签到」重试；若返回「暂不可签到」，说明账号不在当日活动范围内；仍失败可查看 `/api/checkin` 返回的错误信息 |
| 控制台链接打不开或提示未授权 | 端口可能被占用而顺延，请以 `loomy_status` 返回的地址为准；令牌每次重启都会变化，重新调用 `loomy_login_help` |
| 登录后模型列表不刷新 | 在控制台点击刷新模型，或调用 `loomy_models` 并传 `force: true`；必要时重启 DSH |
| DSH 安装插件后无法启动 | 使用桌面端恢复对话框「Disable third-party plugins...」禁用第三方插件后再排查；不要手改 profile 的 patch 文件 |
| 想从本机 Loomy 客户端导入但找不到登录态 | 在控制台手动填写 Loomy 客户端的数据目录，或改用短信验证码登录 |

## 项目结构

```text
index.mjs              DSH host 插件入口：注册 Loomy 模型提供商、7 个工具、控制台、桥接服务与签到调度
cordis.patch.yml       DSH bundle patch，插入 loomy-bridge 插件项
src/loomy.mjs          Loomy 客户端：账号签名、短信/会话登录、模型/积分/对话、客户端登录态、工作台每日签到
src/adapter.mjs        DSH LlmAdapter 鸭子类型实现：消息转换、流式文本/思考/工具调用、用量归一化
src/servers.mjs        本地登录控制台 HTTP 服务 + OpenAI 兼容桥接服务
src/console.html       中文单页登录控制台
src/checkin.mjs        每日签到调度器：启动/零点/首次请求触发、幂等缓存、退避重试与状态持久化
src/tools.mjs          7 个 loomy_* 助手工具
locale/*.json          DSH 插件页中英文标题与描述
docs/DETAIL.md         设计细节、完整 API 与已知限制
tests/                 node --test 测试（全部使用本地 mock 网关，不访问真实服务）
```

更多实现细节和完整控制台 API 请见 [docs/DETAIL.md](docs/DETAIL.md)。

## 开发与测试

需要 Node.js 20 或更高版本：

```bash
node --test
```

测试共 35 项，覆盖 Loomy 客户端（签名、登录、模型、积分、每日签到、对话、导入）、签到调度器（启动、跨日补签、退避重试、鉴权失败不重试、关闭开关、控制台接口）、DSH 适配器转换与流式事件（含重试失败对象可无损 JSON 序列化、已解析重试策略可算出有限延迟的回归测试）、控制台与 OpenAI 桥接服务、工具定义、清单文件与入口导出；全部基于 `tests/mock-upstream.mjs` 的本地 mock 网关，不访问外网、不需要真实账号。

欢迎提交 Issue 或 Pull Request。提交前请先运行测试，并确保没有把 `auth.json`、`sms.json` 等个人登录态文件加入仓库。

## 致谢与声明

- 协议实现与功能设计对应 WorkBuddy 技能 `qiaoqiao-loomy-model-bridge` v1.1.1，本项目是其在 DeepSeek Harness 上的纯 Node.js 插件化移植。
- Loomy 及相关服务归其各自权利人所有；本项目与 Loomy、DeepSeek 均无关联，也未获其官方背书。

## License

[MIT](LICENSE)
