# 快麦 Agent 连接器架构图

按连接器 `v0.13.0`（`bf0d006`）整理。分图沿着「绫通网页 → 本机连接器 → Agent 原生运行时」三条泳道，依次展示连接与绑定、发送、事件回流、审批或停止。图采用 Fireworks Tech Graph 的 Flat Icon 样式。灰色表示连接与授权，蓝色表示网页请求，绿色表示 Agent 事件，红色表示用户响应，紫色表示按需 HTTP。SVG 和 PNG 可直接预览，VectorCraft 文件保留可编辑文字和形状。

| 架构图 | PNG | SVG | VectorCraft |
| --- | --- | --- | --- |
| 五大 Agent 全景总览 | [PNG](00-overview.png) | [00-overview.svg](00-overview.svg) | [00-overview.vectorcraft](00-overview.vectorcraft) |
| 豆包工作 | [PNG](01-doubao.png) | [01-doubao.svg](01-doubao.svg) | [01-doubao.vectorcraft](01-doubao.vectorcraft) |
| WorkBuddy | [PNG](02-workbuddy.png) | [02-workbuddy.svg](02-workbuddy.svg) | [02-workbuddy.vectorcraft](02-workbuddy.vectorcraft) |
| 千问办公 | [PNG](03-qwenwork.png) | [03-qwenwork.svg](03-qwenwork.svg) | [03-qwenwork.vectorcraft](03-qwenwork.vectorcraft) |
| Codex | [PNG](04-codex.png) | [04-codex.svg](04-codex.svg) | [04-codex.vectorcraft](04-codex.vectorcraft) |
| OpenCode 2.x | [PNG](05-opencode.png) | [05-opencode.svg](05-opencode.svg) | [05-opencode.vectorcraft](05-opencode.vectorcraft) |

## 协议与能力对比

所有原生通道都支持双向对话、新建或绑定会话及停止执行。表中的「问答」指网页处理 Agent 发出的原生结构化问题，普通聊天属于双向对话。排队默认在网页侧进行，只有 Codex 和 OpenCode 2.x 提供运行中直接引导（Steer）。

| Agent | 连接器 ↔ 原生运行时 | 原生会话前缀 | 登录或准备 | 网页审批 | 原生问答 | 执行中发送 | 会话来源与同步范围 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 豆包工作 | CLI 子进程，ACP v1 JSON-RPC / stdio | `ses_db_` | `/v1/doubao/prepare` 提供豆包或飞书移动端扫码。登录代次变化后重建 ACP 并重新加载会话 | ACP 单次权限请求 | — | 网页排队 | 加载豆包 CLI 历史，订阅当前 ACP 会话 |
| WorkBuddy | 托管 CLI `--serve`，本机 HTTP + ACP SSE | `ses_wb_native_` | `/v1/session/new` 准备 CLI。按需打开官方登录页 | 支持规则内的工具审批，托管 Bash 默认逐次确认 | — | 网页排队 | 固定 CLI 工作目录中的会话和历史 |
| 千问办公 | 桌面控制接口 HTTP，事件按游标轮询 | `ses_qwen_` | `/v1/qwen/desktop/ensure` 检测本机接口，必要时重启桌面端 | 取决于 `single_action_response` 能力 | — | 网页排队，忙时提交收到 HTTP 409 | 绫通和千问桌面使用同一会话，连接器轮询同步 |
| Codex | App Server JSON-RPC。macOS 使用共享 Unix socket，Windows 使用原生 CLI stdio | `ses_codex_` | macOS 私有 stdio 可经 `/v1/codex/desktop/restart` 切换到共享 App Server | 命令、文件变更等原生审批 | 回答或拒绝 | 网页排队，可选 `turn/steer` | macOS 可复用共享 App Server 的线程。Windows 读取原生 CLI 线程 |
| OpenCode 2.x | 本机 service，HTTP API + 原生 SSE | `ses_oc_` | `/v1/opencode/prepare` 按需启动。从 `service.json` 读取地址，有密码时使用 Basic Auth | 会话内权限请求 | 表单提交或拒绝 | 网页排队，可选原生 `steer` | 与终端 TUI、OpenCode Web 共用 service 会话 |

## 公共层和关键差异

- **网页接入**。正式和灰度 HTTPS 页面直连本机服务，HTTP 开发页面由浏览器扩展通过 Native Messaging 转发。服务监听 `127.0.0.1` 的 `17653–17684` 端口，校验精确 Origin。网页使用 PKCE 一次性授权领取连接器内存中的 Bearer Token。 [回环监听](../../../src/runtime/service-instance.mjs#L76) · [PKCE 校验](../../../src/desktop/direct-grants.mjs#L41) · [网关鉴权](../../../src/http/server.mjs#L249)
- **请求和事件**。绑好会话后，网页调用 `POST /v1/run`。NativeRegistry 依据会话前缀选择原生适配器。SharedHub 订阅该会话，由 Projection 归并公开消息、工具和状态，脱敏后经 `GET /v1/events` 推送 SSE 快照。推理活动只投影状态，可识别密钥按展示规则脱敏。 [原生路由](../../../src/adapters/native-registry.mjs#L9) · [SharedHub](../../../src/session/shared-hub.mjs#L7) · [Projection](../../../src/session/shared-state.mjs)
- **按需读取和控制**。工具详情使用 `POST /v1/tool/detail`，图片使用 `POST /v1/media/image`。网关核验当前绑定、记录归属和适配器能力。原生问答通过 `/v1/question/reply` 或 `/v1/question/reject` 回传。 [问答处理](../../../src/http/server.mjs#L368) · [详情与媒体](../../../src/http/server.mjs#L457)
- **豆包工作**。所有上传附件落盘到私有 `doubao-uploads/` 目录。附件及工作区引用组成路径头，和原文、页面上下文一起封装为 `wireText`，作为 ACP 文本传入。展示回显和重载历史时剥离内部封装。 [附件与输入](../../../src/adapters/doubao/doubao.mjs#L785) · [回显处理](../../../src/adapters/doubao/doubao.mjs#L313)
- **WorkBuddy**。托管 CLI 提供原生双向会话。独立的 MCP 协作通道让网页以 `receiveOnly` 方式接收公开过程和成果预览。不符合工具和路径规则的原生权限请求会被取消或拒绝。若原生以取消结束当前轮次，网页显示执行中断。 [WorkBuddy 接入说明](../../WORKBUDDY.md) · [工具审批](../../../src/adapters/workbuddy/serve-acp.mjs#L650) · [仅上报能力](../../../src/adapters/workbuddy/workbuddy-store.mjs#L7)
- **OpenCode**。所有上传附件先落盘到私有 `opencode-uploads/` 目录并附路径头，图片等非 Office 附件同时随原生 `files` 提交。Office 文件由 Agent 根据路径读取。OpenCode 原生事件用 `/api/event`，浏览器订阅连接器的 `/v1/events`。 [附件与提交](../../../src/adapters/opencode/opencode.mjs#L693) · [OpenCode 原生接口](../../../src/adapters/opencode/opencode-client.mjs#L79)
