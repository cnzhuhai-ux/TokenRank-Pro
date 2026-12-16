# Token 群排名

一个微信小程序，看自己用 Claude Code、Codex、Cursor 这些 AI 编程工具烧了多少 token，也能在微信群里排个榜。一个微信群对应一张榜，不想上榜可以关掉排名，只自己看。

也支持**飞书**：自带机器人拉进飞书群，群里发「榜单」看排行、「加入」上榜，单聊发「绑定」接入电脑；一个飞书群同样对应一张榜，与微信版共用服务端。部署与用法见 [`docs/feishu.md`](docs/feishu.md)。

整个项目开源，包括电脑端同步器、服务端、飞书机器人与网页端、小程序：https://github.com/cnzhuhai-ux/TokenRank-Pro （基于上游 [xmasdong/tokenrank](https://github.com/xmasdong/tokenrank) 持续扩展维护）。

## 服务端两种部署形态

| 形态 | 入口 | 适用场景 |
|---|---|---|
| Cloudflare Worker + D1（原版） | `server/src/worker.js`（`wrangler deploy`） | 海外网络 / 已有可达的 Cloudflare 域名 |
| **Node 单进程**（本仓库新增） | `server/node-service.mjs` | 国内服务器或本机：无公网 IP 也可用——飞书事件走**长连接**（服务主动连出收事件，不需要回调地址），数据存本地 SQLite |

Node 单进程部署（约 5 分钟）：

```sh
cd server
npm install                                  # 含 @larksuiteoapi/node-sdk
node -e "…用 schema.sql 初始化 ~/.tokenrank-server/tokenrank.db…"
# 写 ~/.tokenrank-server/config.json（port / feishu_app_id / feishu_app_secret）
node node-service.mjs
```

飞书侧（开放平台）：创建企业自建应用 → 添加机器人能力 → 开通权限 `im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`im:chat:readonly`（**消息事件必须开细粒度权限，总括 `im:message` 不够，事件不会下发**）→ 事件与回调的订阅方式选「**使用长连接接收事件**」→ 订阅「接收消息 im.message.receive_v1」→ 创建版本发布。详见 [`docs/feishu.md`](docs/feishu.md)。

## 支持采集的终端

采集分两层：统计内核 [token-watcher](https://github.com/luwill/token-watcher)（1.8.3+，当前支持 1.10.x）+ 本仓库在同步器内的补充采集。补充采集包括 Oort 系（[`client/sync/oort.js`](client/sync/oort.js)，详见 [`docs/oort-collection.md`](docs/oort-collection.md)）、WorkBuddy 各版本、DevEco Code、Genspark Code、ToCodex、独立 Cline / Roo Code、JoyCode、QoderWork、Kiro（点数）、TeleAgent 与 CodeArts Agent（[`client/sync/extra.js`](client/sync/extra.js)）、CodeBuddy 扩展日志（[`client/sync/codebuddy.js`](client/sync/codebuddy.js)）、Devin（Devin Desktop 本地会话与 Devin CLI，[`client/sync/devin.js`](client/sync/devin.js)）、Freehand Local MCP（[`client/sync/freehand-mcp.js`](client/sync/freehand-mcp.js)），以及 Trae（[`client/sync/trae.js`](client/sync/trae.js)，详见 [`docs/trae-collection.md`](docs/trae-collection.md)）。0.2.21 起，WorkBuddy / DevEco Code / Genspark Code 的数据目录在**全部本地磁盘**上发现，不只看系统盘；只读取目录名和统计库，跳过系统与缓存目录，并排除 token-watcher 已覆盖的位置，避免重复计数。0.2.22 起支持 Trae：由 Trae 本机扩展查询官方用量接口写出按天快照，同步器只读快照，不解密 Trae 的会话库。0.2.23 起 OortCloud AI Studio 内置助手（`oortcodex.oortcodex`）写在 `tasks/*/ui_messages.json` 的逐请求用量也会并入统计。一台电脑可同时安装任意多个，用量按天汇总、按工具分别展示。

**token-watcher 官方支持**

| 终端 | 说明 |
|---|---|
| Claude Code | 含订阅与 API 用量 |
| Codex CLI | OpenAI Codex |
| Cursor | 本机统计库 |
| Gemini CLI | Google |
| Grok CLI | xAI |
| Kimi For Coding | 月之暗面 |
| Qoder Agent | 阿里 |
| opencode | 开源终端 Agent |
| Antigravity | Google |
| DSH（DeepSeek Harness） | 基础版（`~/.dsh`） |
| ZCode | `~/.zcode`，桌面/CLI 一体 |
| WorkBuddy | 官方覆盖 `~/.WorkBuddy/projects`；其他版本与安装位置由同步器补充采集 |
| Lines | |

**Oort 系补充采集（本仓库新增，只读各产品自己的本机状态目录）**

| 终端 | 数据源 | 状态 |
|---|---|---|
| OortCloud AI Studio | 内置助手 `oortcodex.oortcodex` 的任务请求记录（`tasks/*/ui_messages.json`）与 Claude agent 转录；装了 Cline/Roo 的安装也一并计入 | ✅ |
| DSH For OortCloud Work | 会话日志 `sessions/*/session.v*.jsonl.zst[d]` 的逐请求用量（精确到天、带模型）；日志不可读的会话退回 `session_projcache` 的会话累计值 | ✅ |
| OortCodex Desktop | `%USERPROFILE%\OortCodexWork\cli\db\db.sqlite` 的 `model_usage`（ZCode 内核同构，逐请求） | ✅ |
| OortOffice | 自带 ZCode 内核，用过后 `%LOCALAPPDATA%\OortOffice\zcode-home\.zcode\cli\db\db.sqlite` 的 `model_usage`；没打开过对话就没有这个库 | ✅ |
| Genspark Code（Super App 内的编码终端） | `~/.local/share/gencode/opencode.db`（OpenCode 同构，逐请求 tokens；Super App 壳与网页 agents 等其余空间用量仍在 genspark.ai 云端，见采集文档） | ✅ 0.2.27 起 |

**WorkBuddy、DevEco Code、ToCodex、CodeBuddy 及更多终端补充采集（本仓库新增；0.2.21 起全盘只读扫描）**

| 终端 | 数据源 | 状态 |
|---|---|---|
| WorkBuddy（国内版、国际版、便携安装） | 各产品目录下的 `projects/*.jsonl` 转录；只采集 token-watcher 未覆盖的目录，按消息 ID 去重 | ✅ |
| DevEco Code | OpenCode 同构的 `deveco.db`（`session` / `message.data.tokens`） | ✅ |
| ToCodex（桌面端与 CLI，0.2.28 起） | 自带扩展 `tocodex.tocodex` 的任务记录 `tasks/*/ui_messages.json`（逐请求 tokensIn/tokensOut/cacheReads/cacheWrites，失败与重试中的请求无 token 字段、不重复计）。桌面端覆盖 `%APPDATA%\ToCodex Desktop` 标准安装与 `<安装目录>\data\user-data` 便携安装（含自定义盘的 Program Files），CLI 读 `~/.vscode-mock/global-storage`；逐请求不落模型名，只记工具维度用量 | ✅ |
| CodeBuddy / CodeBuddy CN（0.2.29 起） | 扩展日志里的 `notifyStepEnd` 逐请求用量（输入 / 输出 / 缓存从输入中拆分），按北京时间分日，带工具、模型和工具—模型明细；模型取自同日志的初始化记录，缺失时标 `unknown`。只读日志，不上传对话内容；目前不含 CLI | ✅ |
| 独立 Cline / Roo Code（0.2.30 起） | VS Code 系变体（Code、Code - Insiders、Cursor、Windsurf、VSCodium）`globalStorage` 里 claude-dev / roo-cline 扩展的任务记录 `tasks/*/ui_messages.json`，口径与 ToCodex 相同；装在 OortCloud AI Studio 里的归 Oort 系采集，不重复计。Cline 桌面端 / CLI（独立安装，数据在 `~/.cline`）读 `data/sessions` 逐会话 `*.messages.json` 的 assistant 消息 `metrics` 四分量（inputTokens 不含缓存）与 `modelInfo.id` 模型名，同为展示名 Cline | ✅ |
| JoyCode（0.2.30 起） | `globalStorage/joycode.joycoder-editor/tasks` 的 Cline 系任务记录，逐请求不落模型名 | ✅ |
| QoderWork（0.2.30 起） | `~/.qoderwork/projects` 的 Claude Code 风格转录（`message.usage` 四分量，带模型名）。Qoder 网关不下发真实 token 时全为零值，自动不计；Qoder（非 Work）由上游覆盖 | ✅ |
| Kiro（0.2.30 起） | AWS Kiro 本地只有点数：`~/.kiro/sessions` 逐会话 `messages.jsonl` 的 `usage_summary`（credit 单位），并入日行 credits（{total, tools}），不占 token | ✅ |
| TeleAgent（0.2.30 起） | OpenCode 分支（super-agent-code），`~/.local/share/TeleAgent/teleagent.db` 同构解析（data 列 BLOB 兼容）；未使用过的安装表为空 | ✅ |
| CodeArts Agent（0.2.30 起） | 华为 OpenCode 分支，`~/.codeartsdoer` 各实例的 `opencode.db` 同构解析，带模型名；cost 恒为 0 仅入库 token | ✅ |
| Devin（0.2.33 起） | Devin Desktop（原 Windsurf 更名）本地会话与 Devin CLI 共用的会话存储（旧版 `sessions.db`，0.2.35 起同时支持新版 `sessions/<会话>/meta.json` + `log.jsonl`，新旧历史按请求去重）：Windows `%APPDATA%\Devin\cli`（CLI 在 Windows 下不看 `XDG_*`），macOS/Linux `~/.local/share/devin/cli`（遵循 `XDG_DATA_HOME`，macOS 另补查 Application Support），政府隔离版 `cli-federal` 同布局，另补查 `~/.config/devin` 旧布局。逐请求用量在 `message_nodes` 消息 JSON 的 `metadata.metrics`（input/output/cache_read/cache_creation 四分量，输入侧不含缓存）；日桶按 `metadata.created_at` 完成时间分北京时间日、缺失或异常退回节点时间（秒/毫秒）；模型取逐消息 `metadata.generation_model` → 会话模型 → `unknown`，不做名单过滤。去重优先 `metadata.request_id`（含无 `message_id` 的请求级行），缺失退回会话 + `message_id`。Desktop 云端会话按 ACU 在云端计费、本地转录无 token，`state.vscdb` 只有账号级配额缓存，均不采 | ✅ |
| Freehand Local MCP | 本机 MCP 代理数据目录（Windows `%LOCALAPPDATA%\FreeHand\data`、macOS/Linux `~/.freehand/data` 或 `MCP_DATA_DIR`）的 `calls.jsonl(.1)` 逐调用记录（按北京时间分日、按 id 去重，兼容旧版无 tokens 字段的即时估算并跳过 `public-check` 自检流量）及 `usage.json` 轮转历史兜底；优先提取显式模型字段、`freehand_run` 回报模型或具体客户端模型名，网页端 OAuth 未携带具体模型时默认记为 `gemini-web` | ✅ |

**本机排查后明确不采的终端**（用量不在本地或结构不符，详见 `docs/prompts/` 排查存档）：OpenCode 本体（上游已覆盖）、Zed（`threads.db` 的 token 字段实测为空，zed.dev 云端计费）、豆包 / 豆包工作（用量在云端，本地仅文件改动审计）、Kimi 桌面端（服务端计费；CLI 由上游覆盖）、OortCodex XP Edition（会话 JSON 无 token；主产品库已由 Oort 系采集）、CodeArts Space（内核同 OpenCode，本机会话目录已被清空，待重建后评估）、Comfy（本地扩散模型推理无 token，云端用量不落本地）。

扫描范围是 Windows 的全部盘符、macOS 的 `/Volumes/*`、Linux 的 `/` 与 `/mnt/*`、`/media/*`；逐盘有界遍历并跳过系统、缓存和依赖目录，再补充检查 `APPDATA`、`LOCALAPPDATA`、`XDG_*` 和用户主目录等已知位置。单文件或单个统计库损坏只跳过该项并在同步日志中告警，不中断同步。

**Trae 补充采集（本仓库新增，0.2.22）**

| 终端 | 数据源 | 状态 |
|---|---|---|
| Trae CN | Trae 本机无明文用量明细（会话库 SQLCipher 加密）。由本机扩展复用登录态查询 Trae 官方用量接口，写出按天快照 `~/.trae-cn/credits-usage.json`，同步器只读该快照——不解密会话库、不读令牌文件、不注入进程 | ✅ 需自行安装扩展；token 与 credits 均有，接口、口径与排障见 [`docs/trae-collection.md`](docs/trae-collection.md) |

同一个接入码可以同时接入多台电脑：客户端通过仅存本地的机器指纹（`machine_fingerprint`）自动避免跨机复制配置覆盖其他设备，服务端按 `(user_id, device_id)` 分别保存日桶与重建状态，同一天相加后进入榜单，单台设备重算或重新上报只替换它自己的数据，互不阻塞。

<p align="center">
  <img src="miniprogram/assets/mini-program-code.jpg" width="220" alt="Token 群排名小程序码">
  <br>
  <b>微信扫码，看看你一天用了多少 token</b>
</p>

## 小程序内可查看

- 自己的用量、工具／模型分析、用量日报、使用日历和个人周报；日历区分未同步与真实零用量。
- 群排名、同期 PK 和公开工具／模型趋势榜；趋势可按使用人数或 Token 排序。
- 用量、日报、周报、工具偏好等分享图，携带固定小程序码；个人卡片打开作者分享时的摘要。日报详情可直接转发所选日期或分享图片。

周报按北京时间周一至周日统计，默认上一个完整周。趋势比较截至昨日的相邻 7／30 天，并展示两期公开样本数；仅代表已上报数据。详见 [`miniprogram/README.md`](miniprogram/README.md)。

## 飞书网页端

飞书侧除了机器人，还自带网页端（`server/public/app/`，登录后使用，与小程序共用服务端和口径）。2026-11-18 起按以下信息架构组织：

- **底部导航四项**：群榜、广场、趋势、我的。趋势榜由原「订阅」槽位进入，默认近 7 天、按使用人数排序；旧链接 `#/subscriptions` 仍打开订阅账本（旧路径兼容，底部高亮「我的」）。
- **广场**：顶部为统计周期 Tab（今日｜近7天｜近30天｜上月）与总榜/工具/模型三层结构。总榜即全员排行；工具、模型进入对应维度分析。统计口径（Token/Credits、Token 用量/常用人数）等次要条件收在「筛选」面板，面板中不再出现与顶部 Tab 重复的统计周期组。
- **群榜详情**：统计周期 Tab 在顶部；群数据分析与「其他」菜单（修改群名、在群榜显示/隐藏我、退出群榜）并列为一排灰色按钮，不挤占榜单。
- **我的用量**：汇总/日历/日报/走势/分析主 Tab 与统计周期 Tab 依次排列；同步状态下方列出已接入设备（平台、状态、版本、最近联系时间）；日历格子直接显示当日 Token 数量，未同步留白、零用量标 0；「设置与接入」页内置接入电脑的安装命令、接入码与同步状态，不再跳转帮助页。
- **分析明细**：逐日占比与分项明细改为逐日列表——每天一行展示日期与当日总量，展开后按分项显示名称、迷你占比条与数量百分比；未同步日期明确标注。
- 工具行与模型行的「模型明细」「常用用户」入口为弱化图标，点击后在移动端底部面板 / 桌面右侧抽屉中打开详情，面板内保留维度、周期条件与分页；关闭后回到原位置。

数据接口与统计口径未变：趋势接口仅支持近 7 天／近 30 天／上月（无「今日」，趋势需要完整区间对比）；常用用户按真实同期用量推断；订阅账本仍为手工记录，不参与排名。飞书网页与小程序共用服务端，界面各自维护。部署见 [`docs/feishu.md`](docs/feishu.md)。

## 隐私

电脑端只读本机统计库，上传按天汇总的数字，并定期报告同步程序是否正常运行。

**会上传的**：每天的 token 数（总量、输入、输出、缓存读取、缓存写入）、调用次数、工具和模型名称、随机设备 ID，以及系统类型、程序版本、同步状态、检查时间、固定错误码和本机最新统计日期。心跳不上传原始错误信息或日志。

**可选邮箱**：在小程序「我的 → 消息提醒 → 完整邮箱日报」主动填写并同意后，登记邮箱及同意时间。邮箱不公开，可修改、撤销，注销账号时删除。目前只登记，不验证、不发信；开放后先验证邮箱，再主动开启接收。详见 [邮箱日报登记](docs/email-registration.md)。

**不会上传的**：代码、对话内容、提示词、项目名、仓库名、文件路径、电脑名、用户名。

接入后在电脑上运行下面这条命令，可以预览用量报文，不上传。心跳字段可在 [`client/sync/health.js`](client/sync/health.js) 核对：

```sh
tokenrank rank push --full --dry-run
```

同步器的全部代码在 [`client/sync`](client/sync)，没有第三方运行依赖，读取统计库时是只读模式。服务端存了什么可以看 [`server/schema.sql`](server/schema.sql)。

不想被排名，可以在小程序「我的」里关掉“参与排名”。关掉后自己的用量照常能看，广场和所有群榜都不显示你，随时可以再打开。只想在某个群里不显示，就在那个群的榜单页关掉“在本群显示我的排名”，其他群和广场不受影响。

彻底停止使用，可以进入「我的 → 注销账号」。确认后删除云端账号、头像昵称、所有日期和设备的用量、分享快照、同步及重建记录、群成员关系、消息提醒预约、登记邮箱及全部登录/接入凭证，并清空小程序本地缓存。多人群榜保留，发起权限转交给最早加入的其他成员（同一时间加入时按用户 ID 排序）；只有本人的群榜删除。旧电脑凭证无法继续回传。电脑原始日志和统计库不会被删除，已经保存或转发的图片无法撤回。

注销完成后不会自动登录；用户主动重新登录才可再次使用。网络中断导致结果不确定时，小程序会暂停自动登录并提供重试；必要时通过微信只查询现有账号确认结果，避免误创建新账号。

重新登录会创建空账号，需要重新填写头像昵称、加入群榜。重新接入原电脑后，会将电脑仍保留的全部历史用量上传到新账号；未重新接入前不会恢复任何用量，旧分享链接始终失效。

## 部署安全要求（本 fork 加固）

- **服务端域名**：`miniprogram/utils/env.js` 默认是 `https://tokenrank.example.com` 占位，未改会直接拒绝请求；部署前必须改成自己的 HTTPS 域名，并在微信后台配置 request / uploadFile 合法域名。
- **更新地址**：`update.sh` / `update.ps1` 不再写死域名，必须显式传入服务地址（`sh -s <服务器>` / PowerShell 参数），并从同一服务器下载安装包；安装包需通过 SHA-256 校验。
- **飞书 HTTP 回调**：必须配置 `FEISHU_VERIFICATION_TOKEN`，或启用加密并配置 `FEISHU_ENCRYPT_KEY`（校验 `X-Lark-Signature`）。两者都没有时事件一律拒绝。Node 长连接模式不经过 HTTP 回调，不受影响。
- **Node 单进程**：默认只监听 `127.0.0.1`，对外请用 nginx / caddy 终止 TLS；非回环明文监听会拒绝启动（确需时设 `TOKENRANK_ALLOW_INSECURE_HTTP=1`）。配置目录和数据库仅当前用户可读。
- **CORS**：默认不发送 `Access-Control-Allow-Origin`。需要浏览器直连时用 `CORS_ORIGIN` 显式列出允许的来源，不要使用 `*`。

## 怎么工作的

```
本机 AI 工具日志 → token-watcher（开源采集器，负责读日志）→ 本机统计库
                                                      ↓ 只读
                                        TokenRank 同步器（client/sync，每 5 分钟）
                                                      ↓ 每日汇总
                                        Cloudflare Worker + D1（server）
                                                      ↓
                                        微信小程序（miniprogram）
```

读日志、识别 13 种 AI 编程工具的工作由 [luwill/token-watcher](https://github.com/luwill/token-watcher)（MIT）完成，这个项目不改它的代码，也不写它的数据库。安装和更新脚本都会查询官方最新稳定版（最低 1.8.3，包含采集卡住后的自恢复）。本机缺失时安装，有新版本时升级并重新计算，不降级较新版本。低于 1.8.2 的版本会重复统计 Codex 和 DSH，升级前暂停上传；1.8.2 的统计数据仍可正常上报。

总用量用 token-watcher 的 `total_tokens`，含缓存，按北京时间自然日统计。这是各人电脑自报的数字，只能当交流参考，不等于厂商账单。

## 目录

| 目录 | 内容 |
|---|---|
| `client/sync` | 电脑端同步器（当前 0.2.37）：接入、多设备指纹隔离、只读同步、心跳、超时恢复、更新重算、备份清理；含 Oort 系工具补充采集（`client/sync/oort.js`，见 [`docs/oort-collection.md`](docs/oort-collection.md)）、WorkBuddy / DevEco Code / Genspark Code / ToCodex / 独立 Cline / JoyCode / QoderWork / Kiro / TeleAgent / CodeArts Agent 全盘补充采集（`client/sync/extra.js`）、CodeBuddy 扩展日志采集（`client/sync/codebuddy.js`）、Devin SQLite / JSONL 会话采集（`client/sync/devin.js`）、Freehand Local MCP 调用与模型用量采集（`client/sync/freehand-mcp.js`）与 Trae 快照采集（`client/sync/trae.js`，扩展源码在 `client/trae-extension`，见 [`docs/trae-collection.md`](docs/trae-collection.md)） |
| `deploy/k8s` | Node 单进程服务端的容器化构建（`Dockerfile`）与 Kubernetes 部署清单 |
| `client/bin/tokenrank.js` | 同步器命令行入口 |
| `server` | Cloudflare Worker、D1 表结构与迁移、安装和更新脚本；含飞书机器人（`server/src/feishu.js`）与 Node 单进程部署入口（`server/node-service.mjs` + `server/src/d1-node.mjs`） |
| `miniprogram` | 原生微信小程序 |
| `scripts` | 生成分享封面、用量卡预览等辅助脚本 |

## 本地开发

需要 Node.js 22.13+。

```sh
cd server
npm install
cp wrangler.toml.example wrangler.toml   # 填入自己的 D1 数据库和域名
npm run init-db:local
npm run dev
```

开发时可以设置 `ALLOW_DEV_LOGIN=1` 模拟微信登录；正式环境要去掉它，并用 `wrangler secret put` 配置 `WX_APPSECRET`，`WX_APPID` 写在 `wrangler.toml`。

用开发登录拿到的接入码连本地服务：

```sh
node client/bin/tokenrank.js connect http://127.0.0.1:8799 <接入码>
node client/bin/tokenrank.js rank push --full --dry-run
```

小程序用微信开发者工具导入 `miniprogram/`，本地联调时把 `utils/env.js` 里的 `BASE_URL` 改成本地地址。

## 测试与打包

```sh
(cd client && npm run pack:dist)   # 生成 server/public/dl 下的同步器安装包
node --test client/test-sync/*.test.mjs server/test/*.test.mjs miniprogram/test/*.test.cjs
```

安装脚本的测试会用到打包出来的安装包，所以先打包再跑测试。测试全部使用临时目录、合成数据和模拟的微信接口，不碰真实服务和线上数据。

## 部署

1. 新建数据库用 `server/schema.sql`；已有数据库只执行尚未执行过的迁移，当前最新 `0027_per_device_rebuild.sql`。`0009` 是注销并发保护，`0010` 新增心跳表，`0011` 为工具下的模型分布与金额估算增加可选 JSON 列，`0012` 增加提醒预约和首次接入询问状态，`0013` 将常规提醒调整为昨日用量日报（不改用量），`0014` 仅增加私有邮箱登记表（不启用发信），`0015` 增加私有订阅记录表，`0016` 重建该表以支持六种币种，`0017` 增加按量充值记录表和订阅的 API Key 标记，`0018` / `0019` 增加飞书接入与头像缓存，`0020` 增加积分记录，`0021` 让一个接入码按设备分别保存状态并在同一天相加，`0022` 支持模型维度积分分项，`0023` 放开全量模型与工具×模型明细视图，`0024` / `0025` 增加成就体系与两阶段展示租期，`0026` 增加飞书渠道隔离提醒与自定义资料标记，`0027` 将历史重建与版本护栏按 `(user_id, device_id)` 隔离。当前正式库此前通过 SQL 文件逐项迁移，不要依赖 Wrangler 的迁移追踪表重跑全部迁移。
2. `cd client && npm run pack:dist`，然后在 `server` 目录 `npx wrangler deploy`，安装包和脚本作为静态资源一起发布。
3. 在 `miniprogram/utils/env.js` 填服务端 HTTPS 域名；微信后台配置 request、uploadFile 合法域名（与之一致）；在「用户隐私保护指引」里声明“收集你的昵称、头像”和“选中的照片或视频信息”（头像选择的兜底）；启用邮箱登记时同时说明邮箱的收集用途、可选性与删除方式。
4. 上传小程序，真机验收后提交审核。

## 查看同步是否正常

同步器 0.2.10 起每 5 分钟发送独立心跳，启动和检查结束也报告状态。用量未变时仍有心跳，不再用最后上传时间推断程序是否运行。小程序接入页分别显示最近联系、最近检查、最近上传时间。

| 状态 | 依据 |
|---|---|
| 在线／无新增用量 | 已收到心跳，最近一次检查完成，无需再次上传相同用量 |
| 检查中 | 同步子进程正在读取或上传 |
| 检查失败 | 收到固定错误码，可区分读取失败、上传失败、版本过旧和超时 |
| 已主动关闭／服务已停止 | 电脑执行停用命令并成功通知服务器 |
| 暂时联系不到电脑 | 超过 15 分钟无心跳；不能进一步断定是关机、休眠、断网还是进程故障 |
| 旧版／状态未知 | 没有心跳记录；历史上传时间仍保留，不能据此判定用户关闭同步 |

在已配置 Wrangler 的项目目录查询正式环境：

```sh
node scripts/sync-status.mjs
node scripts/sync-status.mjs --json   # 含每台设备的版本、状态、检查时间与错误码
```

查询只读，使用操作者自己的 Cloudflare 权限，没有公开管理接口。列表包含曾完成同步或已有心跳的账号，版本和状态按最近联系的电脑展示，并列出参与榜单汇总的设备数；`--json` 可查看每台。账号注销时同时删除心跳记录；重置接入码时清理旧状态。

后台进程由系统托管，异常退出后重启。读取和上传在独立子进程中执行，单次超过 15 分钟终止并在后续周期重试，心跳继续运行。电脑休眠时不会被唤醒。此状态监测的是 TokenRank 同步程序，不保证原版采集器持续采集；没有新增日志与原版停止采集仍需结合电脑状态检查。

旧用户需升级一次电脑端同步器才能上报心跳；服务端升级无法让旧脚本自动具备该能力。可重新复制新版小程序里的接入命令，只升级同步器时不会强制重算已达修复版本的原版统计；已有通用更新命令也会升级同步器，但会同时执行备份重算流程。

已接入的用户升级同步器（下面是示例，请换成你自己的服务地址）（会备份后从本机日志重算，并整体替换本账号的云端数据）：

```sh
curl -fsSL https://<你的域名>/update.sh | sh -s https://<你的域名>
```

Windows PowerShell：

```powershell
& ([scriptblock]::Create((irm 'https://<你的域名>/update.ps1'))) 'https://<你的域名>'
```

## 后台管理

发现明显伪造的数据，可以在 D1 里停用账号。停用后不出现在任何榜单，上传会被拒绝，数据保留，可以恢复：

```sh
npx wrangler d1 execute <数据库名> --remote --command "UPDATE users SET disabled_at = CAST(strftime('%s','now') AS INTEGER)*1000, disabled_reason = '原因' WHERE id = <用户ID>"
```

## 开源工程、开源协议与开源地址

本仓库自身代码以 **[MIT License](LICENSE)** 开源发布（地址：<https://github.com/cnzhuhai-ux/TokenRank-Pro>）。项目在构建、运行、静态内置或生态对接中涉及的开源工程、许可证与上游地址汇总如下：

| 开源工程 | 版本 / 引入方式 | 在本项目中的用途 | 开源协议 | 开源地址 |
|---|---|---|---|---|
| **TokenRank** (`xmasdong/tokenrank`) | 上游基线仓库 | 微信小程序、Cloudflare Worker 服务端与只读同步器基础架构 | MIT | <https://github.com/xmasdong/tokenrank> |
| **token-watcher** (`luwill/token-watcher`) | `>= 1.8.3`（当前 `1.10.x`，独立安装于用户目录） | 本机 AI 编程工具日志采集内核、SQLite 统计库维护及 API 价格/汇率估算（`client/` 早期源自其 fork，保留 [`client/LICENSE`](client/LICENSE)） | MIT | <https://github.com/luwill/token-watcher> |
| **Node.js** (`nodejs/node`) | `>= 22.13`（容器镜像基于 `node:24.19-alpine`） | 客户端同步器（零第三方 npm 依赖）、Node 单进程服务端及内置 `node:sqlite` / `node:test` / `node:zlib` 运行时 | MIT | <https://github.com/nodejs/node> |
| **SQLite** | `3.x`（经 `node:sqlite` 与 Cloudflare D1 调用） | 本机统计库只读查询与服务端关系型数据存储 | Public Domain | <https://www.sqlite.org/> |
| **`@larksuiteoapi/node-sdk`** | `^1.76.0`（锁定 `1.76.0`，`server` 唯一生产依赖） | `server/node-service.mjs` 飞书机器人 WebSocket 长连接事件订阅与消息卡片推送 | MIT | <https://github.com/larksuite/node-sdk> |
| **`qrcode-generator`** | `1.4.4`（内置于 `server/public/app/vendor/`，附 [`LICENSE.txt`](server/public/app/vendor/qrcode-generator-LICENSE.txt)） | 飞书网页端离线生成公开分享海报的二维码矩阵 | MIT | <https://github.com/kazuhikoarase/qrcode-generator> |
| **Zstandard (`zstd`)** | `v1.5.7`（打包脚本校验 SHA-256 后由 `/dl/` 镜像，附 `zstd-LICENSE.txt`） | Windows 客户端解压 DSH 多帧 `.jsonl.zst` / `.jsonl.zstd` 会话日志 | BSD-3-Clause / GPL-2.0 双协议（按 BSD-3-Clause 分发） | <https://github.com/facebook/zstd> |
| **Cloudflare Wrangler** (`workers-sdk`) | `^4.0.0`（仅 `server` 的 `devDependencies`） | Cloudflare Worker + D1 形态的本地联调与无服务器部署（不进入生产容器镜像） | MIT OR Apache-2.0 | <https://github.com/cloudflare/workers-sdk> |
| **`@napi-rs/canvas`** | 外部可选（仅运行 `scripts/render-*.cjs` 时按需指定） | 命令行离线渲染分享封面、账单与成就海报预览图（不随仓库安装或分发） | MIT | <https://github.com/Brooooooklyn/canvas> |
| **FreeHand (`freehand-ai`) & MCP TypeScript SDK** | 外部对接数据源（只读日志，不打包其代码） | `client/sync/freehand-mcp.js` 只读采集本机 Freehand Local MCP 调用日志与子任务模型用量 | MIT | <https://pypi.org/project/freehand-ai/> · <https://github.com/modelcontextprotocol/typescript-sdk> |

**依赖许可证审计摘要**：
- **客户端与前端（`client/`、`client/trae-extension/`、`miniprogram/`）**：零第三方运行时 npm 依赖；飞书网页端仅内置单个 MIT 协议的 `qrcode-generator-1.4.4.js` 并完整保留版权声明。
- **服务端生产依赖（`server/`，`npm ci --omit=dev` 共 52 个包）**：含 `@larksuiteoapi/node-sdk` 及其传递依赖（`axios`、`ws`、`protobufjs`、`form-data`、`long` 等），许可证分布为 **40 MIT + 11 BSD-3-Clause + 1 Apache-2.0**，全部为宽松开源协议，无 GPL / AGPL 传染性运行时依赖。
- **服务端开发依赖（`devDependencies`）**：仅用于本地测试与 Cloudflare Worker 部署工具链，`deploy/k8s/Dockerfile` 构建生产镜像时通过 `--omit=dev` 排除，不随生产环境分发。

## 协议

[MIT](LICENSE)

## 金额账单分享

同步器 0.2.12 起复用本机 token-watcher 的 `aggregateCosts`、价格解析和汇率缓存，将每天、每个模型的 API 等值估算以 USD 微元整数上报。计算在离线隔离进程中进行，原版统计库只读，价格文件复制到临时目录后使用，不上传价格文件、汇率缓存、代码或原始会话。云端不能根据旧的截断模型 Token 摘要准确补算费用，老用户需要升级一次电脑同步器，历史金额随后自动回填。

“用量账单”海报显示前五个模型金额、其他模型合计、缓存用量、活跃天数及固定小程序码；转发小程序卡片打开同一份作者账单。金额是按本机当前价格与缓存汇率计算的 API 等值估算，非实际扣费。缺少价格或金额未同步会明确标注；原来的 Token 卡片及历史分享不追加公开金额。

生产升级需先执行 `server/migrations/0011_usage_costs.sql`，再部署 Worker 和 0.2.12 分发包，最后上传新版小程序。

### 小程序消息提醒

「我的 → 消息提醒」、日报、个人周报和电脑同步页提供入口。常规提醒是北京时间每天 09:00 的前一日用量日报：通知展示日期、含缓存 Token 总量与调用次数，点开查看当天工具／模型及缓存明细。首次收到电脑用量上报后可主动询问一次；用户进入设置页并点击按钮后，才调起微信原生订阅授权。每项预约只发送一次，不是永久订阅。

微信已有公共模板可通过 API 查询类目、关键词并选用，无需一律手动申请新模板。服务端需配置本小程序专属模板 ID 和真实关键词，再开启 `WX_REMINDERS_ENABLED=1`；未配置时显示“暂未开放”。按 [消息提醒配置与验收](docs/reminders.md) 完成配置和手机验证。已有用量与群榜数据不受影响，不需要更新电脑同步程序。

完整邮箱日报现阶段仅开放自愿登记，可在「消息提醒」或日报详情进入，不接入发信服务、不自动创建投递任务。邮箱验证和持续投递在后续版本接入；不会把未验证的登记直接转成推送。见 [邮箱日报登记](docs/email-registration.md)。
