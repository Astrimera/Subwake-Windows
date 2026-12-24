# CodeY Rust 后端交接

版本 0.4.0，HTTP 协议版本 1，SQLite schema 版本 9。三层派工与桌面接入见“三层派工与自动唤醒”。长期记忆、应用操作和独立 Windows 桌面见下节。

## 长期记忆、应用操作与独立 Windows 桌面

- 总控和普通 CodeY 对话使用 `long_term_memory` 工具保存、搜索和删除长期记忆。总控可保存全局或项目数据。项目负责人默认保存到自己的项目，独立对话默认保存到当前对话。条目带有来源对话和运行 ID，以同一作用域及 `key` 更新。前端从 `GET /work-memories?chat_id={id}` 获取可见记忆，收到 `work.memory_changed` 时刷新。总控的面板可浏览所有条目。新增的 `scope_chat_id` 标记对话范围，`agent_key` 标记由代理维护的条目。
- 总控使用 `codey_app` 管理 CodeY。以 `action:"describe"` 查看操作分组，再按分组读取参数。工具复用 v1 的 Skill、插件、MCP、会话、事项、模型和文件路由。安装和设置沿用运行的全局权限及角色限制。修改全局权限及处理不确定的运行恢复需要用户确认。需要账号或 MCP OAuth 授权时继续使用系统登录页。
- Windows 扩展目录包含 ID 为 `computer-use-ultra` 的内置插件。总控可直接使用，其他会话通过 `settings.plugins` 启用。模型工具默认使用 `session:"background"` 直接在宿主机后台以零抢焦点方式操作已开应用（UIA / LegacyIAccessible 直调 + 子窗口后台消息投递 + WGC / `PrintWindow` 静默截窗，无需虚拟机或 Windows Sandbox），必要时可用 `session:"foreground"` 进行带焦点与光标自动还原的前台辅助操作。使用 `window_state` 或 `desktop_state` 获取截图和可访问性数据，坐标按返回截图图像像素自动换算，并支持 `observe_after` 动作后立即回传新截图。
- 「插件 → Computer Use Ultra」可管理宿主机后台引擎：通过 `GET /extensions/computer-use-ultra/session` 查询状态/策略/最近动作，`POST /extensions/computer-use-ultra/session` 提交 `start`、`stop`、`pause`、`resume` 或 `update_policy`（前台兜底开关与可控窗口白名单），`GET /extensions/computer-use-ultra/windows` 列出可控宿主机窗口，`POST /extensions/computer-use-ultra/preview` 零焦点截取窗口缩略预览。

后台控制进程运行在当前交互式桌面会话内，严格遵守暂停开关与窗口白名单范围，默认不移动物理鼠标也不切换用户前台焦点；受保护或锁定的桌面会返回操作错误。

## 构建与启动

使用 Rust 1.95 或更新版本。Windows 使用 MSVC Rust 工具链，在已加载 C++ Build Tools 的终端运行。
Windows 发布版使用静态 C 运行库，构建工具只用于编译。

```powershell
Set-Location F:\codey\backend
cargo build --release --locked
cargo test --locked
.\target\release\subwake-backend.exe
```

- 默认监听 `127.0.0.1:0`，由系统分配端口。`--bind` 只接受回环地址。`--workers` 控制执行代理与快速对话共用的并发额度，默认 6，范围 1–32。总控有独立的 1 个额度，负责人有独立的 `min(--workers, 4)` 个额度。
- 后端按 `--data-dir`、`SUBWAKE_DATA_DIR`、`CODEY_DATA_DIR` 的顺序选择显式配置。桌面安装配置也可指定数据目录。无显式配置时，在 Windows 的 `%LOCALAPPDATA%` 或 Unix 的 `$XDG_DATA_HOME`（默认 `~/.local/share`）下，依次检查 `Subwake/backend-v1` 和 `CodeY/backend-v1`。优先使用已有数据库的目录，全新安装使用前者。同一目录一次由一个后端进程持锁。
- 后端打开 SQLite、恢复中断状态后，在数据目录写出 `connection-v1.json`。主进程读出 `api_version`、`base_url`、`token` 和 `pid`，发出带凭据的 `GET /health`，收到 `status: "ready"` 即可加载。上次崩溃可能留下旧连接文件，应以本次进程和健康检查为准。
- `/api/v1` 下所有 API 请求使用 `Authorization: Bearer <token>`。由 Electron 主进程持有连接凭据，通过 preload 提供受限 IPC 并转发事件。后端拒绝带 `Origin` 的 API 请求，请从主进程发 HTTP 请求。对系统浏览器开放的回调为监听根地址上的 `GET /oauth/mcp/callback`，使用一次性 OAuth state 校验。连接文件随启动轮换，正常退出后移除。主进程应监控子进程退出，并使用带退避的重启。用户从系统托盘选择「退出」时发 `POST /admin/quit`，等待当前后端退出。其余桌面退出路径通过 `GET /responsibilities/keep-alive` 查询是否需要后台服务，返回 `needed:false` 时发 `POST /admin/shutdown`。
- 升级前，停服并备份完整数据目录，包括附件、扩展以及 SQLite 的 WAL 等伴随文件。已有 `codey.sqlite3` 继续按原名打开，由 SQLite 恢复 WAL 并在事务中升级 schema；全新数据库使用 `subwake.sqlite3`。同一目录同时出现两个数据库时，启动会暂停。核对备份后，在该目录创建 UTF-8 文件 `database-choice.txt`，单行写入要使用的文件名 `codey.sqlite3` 或 `subwake.sqlite3`，再启动。两个数据库和附件都保留。若不同目录各自含有数据库，可通过显式数据目录切换。
- 单用户桌面后端。内置文件工具以登记的项目目录为边界。文件和父路径以实际打开的句柄核验。获准的 shell、已启用的本机 MCP 程序以当前用户身份执行，具备该用户的操作系统权限。内置命令进程保留常用 PATH、Rust 和 MSVC 开发变量，并配置 Windows PowerShell 输出为 UTF-8。以审批卡明确展示实际操作。MCP 的连接和工具发现也会启动已启用的服务器，导入插件时请把服务器命令、参数和环境变量映射展示给用户。

## 目录与依赖方向

| 目录 | 职责 |
| --- | --- |
| `src/lib.rs`、`src/main.rs` | 进程入口、专用数据目录、监听、连接文件 |
| `src/http/` | 本地 v1 API、路由鉴权、SSE |
| `src/engine/` | 活跃运行调度、模型与工具循环、摘要、上下文 |
| `src/agents.rs` | 三层角色的身份、提示词和内置工具边界 |
| `src/store/` | SQLite schema、会话、输入回执、任务、审批、恢复、事件 |
| `src/store/supervision/` | 持久化子任务回报、给父运行投递输入、恢复或创建自动跟进轮次 |
| `src/provider/` | 模型目录、共享服务凭据、能力探测与选型、Responses 和 Chat Completions 适配 |
| `src/tools/`、`src/process.rs` | 工具定义、会话与任务工具、审批后的工作区操作、子进程生命周期 |
| `src/extensions/` | 项目规则、Skills、插件清单、角色导入、MCP 协商和 OAuth |
| `src/computer/` | Windows 交互式会话、UI Automation、窗口截图与输入 |
| `src/imports/chats/` | 外部会话格式识别、文本归一化、导入回执及去重 |
| `src/legacy/` | 用户显式选择的旧桌面项目和模型配置导入 |
| `src/files/` | 附件、不可变交付物、工作区路径、SVG 版本检查 |
| `tests/` | 独立进程和模拟服务端的端到端回归 |

运行时入口在 `backend/Cargo.toml`。其构建、会话和模型请求均由独立 Rust 进程完成。

## 旧版数据库升级

两条 Windows 发布线都曾使用 SQLite 版本 21。项目移除版用 `projects.removed` 保存移除状态，输入回退版包含 `inputs.rewound` 和 `unavailable_subscription_models`。启动时后端先检查实际结构，将移除状态迁移到 `project_removed:<id>`，并仅在缺少输入回退迁移时补齐。之后在同一事务内继续升级到版本 25。结构无法识别或后续步骤失败时保留原库。升级前请在后端关闭时备份数据目录，勿手动修改 `user_version`。

## v1 协议

下文路径相对于连接描述中的 `base_url`（例如 `http://127.0.0.1:47123/api/v1`）。JSON 请求用 `Content-Type: application/json`。对象 ID 是不透明字符串。时间字段使用 Unix 毫秒。业务错误结构为 `{"error":{"code":"conflict","message":"..."}}`，已知 HTTP 状态包括 400、401、404、409、502。文件响应返回内容字节，需要在主进程读取再交给渲染层。

### 启动、会话和模型运行

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /health` | `{status,backend,api_version,version}` |
| `GET /capabilities` | `{api_version,backend_version,schema_version,features,mcp_versions,import_formats}`。三层派工和后台唤醒由 `three_tier_delegation`、`delegation_wakeups` 标记。快速对话与导入由 `quick_chat`、`harness_chat_import`、`skill_package_import`、`mcp_config_import` 标记。订阅认证、服务档位、技能正文、长期事项和事项草案分别对应 `chatgpt_auth`、`chatgpt_service_tier`、`skill_document`、`responsibilities`、`responsibility_proposals`。`import_formats` 返回支持的 `chats`、`mcp` 格式，省略 `format` 时自动识别。`mcp_oauth` 仅在支持 DPAPI 的 Windows 构建出现 |
| `GET /state` | `{cursor,top_chat_id,projects,chats,chats_next_cursor,tasks,tasks_next_cursor,runs,approvals,models,global_permissions,summary_settings}`，用于启动视图 |
| `GET /events?after=seq` | SSE。支持 `Last-Event-ID` |
| `POST /admin/shutdown` | 返回 `{ok:true}` 后停止接单 |
| `POST /admin/quit` | 持久化用户的退出请求并返回 `{ok:true}`。进程退出时取消所有未结束轮次和待审批调用，将待回报写入历史。退出被打断时，下次启动先完成取消，再恢复调度 |
| `GET /projects` | `{projects}`，项目的 `manager_chat_id` 是固定负责人会话 ID，首次启动前为空 |
| `POST /projects` | `{title,root}`，根目录为已存在、绝对、可解析的项目目录。同一路径更新标题，重新添加已移除的目录会恢复原项目、负责人和历史对话 |
| `DELETE /projects/{id}` | 需要 `project_removal`。提交 `{previous_root}`，使用上次读取的原始路径。兼容旧客户端的空请求体，非空请求体必须提供路径。重复移除返回成功。保留文件和对话历史，撤销项目钩子与 MCP 授权。目录已不存在时仍可移除。所传路径已变、有活动任务或未暂停的项目长期事项时返回 409 |
| `GET /chats` | `{chats,next_cursor}`。可用 `mode=quick` 或 `mode=workspace` 筛选。查询 `project` 接受项目 ID、名称或登记路径，`search` 匹配标题和历史文本。`archived=true` 包含归档。续页使用同样的筛选条件和 `cursor` |
| `POST /chats` | `{title?,project_id?,settings?,mode?}`，返回 `Chat`。`mode` 接受 `quick` 或 `workspace`，默认 `workspace` |
| `GET /chats/{id}` | 单个 `Chat` |
| `PATCH /chats/{id}` | `{title?,pinned?,archived?,read_through?,settings?}`。settings 用完整对象替换，read_through 为已显示的最大消息 seq |
| `GET /chats/{id}/messages` | `{messages}`，按 seq 升序，支持 `before`（不含）及 `limit` 分页 |
| `POST /chats/{id}/messages/delete` | 预览或确认删除一个闭区间，包含区间内的消息、工具记录和相关活动 |
| `GET /chats/{id}/messages/undo` | 返回 `{chat_id,history_revision,undo}`。当前会话无可撤销记录时 `undo` 为 `null` |
| `POST /chats/{id}/messages/undo` | 用 `{history_revision,batch_id}` 撤销本会话最近一次删除 |
| `GET /chats/{id}/inputs` | `{inputs}`，接受输入回执，按输入 seq 升序，支持 `before`、`limit` |
| `GET /chats/{id}/runs` | `{runs}`，按新到旧，支持 `before` 及 `limit` |
| `POST /chats/{id}/runs` | 发送一条消息，返回 `Run` |
| `GET /runs/{id}` | 单个 `Run`，含状态、`awaiting_reports`、选择的模型和思考等级、步数、错误 |
| `POST /runs/{id}/steer` | `{request_id,input}`，将跟进加入当前 run，模型在下一步读取 |
| `PATCH /runs/{id}/model` | `{model_id,effort?}`，下一次模型请求使用新选项 |
| `POST /runs/{id}/cancel` | 请求取消，等待 `run.state` 进入终态 |
| `GET /runs/{id}/recovery` | `{calls:[{id,call}]}`，中断时结果待确认的工具调用 |
| `POST /runs/{id}/recovery` | `{call_id,action:"skip"\|"retry"}`，完成确认后继续同一 run |

发送的 JSON 如下。`request_id` 由桌面在用户提交时生成。因断网重试同一次提交时保持 ID 和请求体。用户新发一条时使用新 ID。模型 ID 用目录中返回的记录 ID，`effort` 取该记录的 `spec.efforts`。

```json
{
  "request_id": "<uuid>",
  "input": {"text": "按现有约定检查这个项目", "files": ["<file-id>"]},
  "model_id": "<model-entry-id>",
  "effort": "high"
}
```

- 会话 `kind` 取 `top`、`project`、`standalone`、`agent`。`mode` 选择快速对话或工作区视图，项目侧栏按 `project_id` 归组。列表额外有 `unread` 和 `run_state`。在 `/inputs` 读取已接受的输入，包括未送到模型就终止的输入。每条回执包含 `seq`、`run_id`、`request_id`、`item`、`user_authored`、`state`、`message_seq` 和 `created_at`。回执状态是 `pending`、`applied` 或 `closed`。用 `run_id` 与 `request_id` 合并本地回显，通过 `message_seq` 和已显示的会话消息去重。输入 seq 与消息 seq 各自独立。
- `Chat.settings` 形如 `{model_id,effort,role_id?,permission_ceiling?,skills:[],mcp_servers:[],plugins:[]}`。修改会话设置时传完整对象并保留现有的 `role_id` 与 `permission_ceiling`。旧版 `settings.permissions` 仍可读写以兼容旧会话数据，当前允许项由 `/permissions` 管理。
- `Run.state` 取 `queued`、`running`、`waiting_approval`、`waiting_workers`、`needs_recovery`、`succeeded`、`failed`、`cancelled`。同一会话同时只执行一个 run。`started_at` 表示首次领取执行时间。等待审批或恢复的 run 保有会话执行权。`awaiting_reports:true` 表示监督轮次已交还会话执行权，可以发送新消息。唤醒后会回到 `running` 并清除该标记，继续原监督轮次。代理可以通过 `set_model`、`list_models` 选择模型及思考等级。
- `unlimited_run_steps` 表示运行可以持续调用模型。`steps` 记录实际次数。旧客户端仍可传 `max_steps`，新创建的运行用 `max_steps:0` 表示无限步数。
- 重启会重新排队模型阶段和已完成工具后的阶段。派工、跟进、回报和验收可复用已提交的回执。已发出但结果不明的工作区工具进入 `needs_recovery`，用户核对实际副作用后选择 `skip` 或 `retry`。重试会重新检查权限并生成独立的新审批 ID。待审批和待子任务保留原关联。UI 以持久化运行状态为准。
- `Message` 形如 `{seq,chat_id,run_id,item,created_at}`。`item.type` 取 `user`、`assistant`、`tool`、`notice`。`user.files` 为附件 ID，`assistant` 含 `text` 及 `calls`，`tool` 含 `name`、`call_id` 与 `output`。

### 上下文和运行用量

- 在 `GET /chats/{id}` 按需传 `include_context=true` 查活动窗口，传 `include_usage=true` 查最近有可见模型回复的一轮。两项可同时请求。没有可用测量时 `context_usage.used` 可以为 `null`。删除或回退后应重新读取，不能把编辑前的用量当作当前上下文。
- `run_usage` 包含本轮直接请求 `direct`、递归派工合计 `workers`、二者合计 `total`、最近一次直接模型请求 `last`。按首次记账时的派工关系归属。每个下属运行在 `worker_details` 中只计自身，用 `seq` 区分同名任务。若下一轮的新用户输入已生效但还没有回复，`previous` 标记上轮数据。
- `context_requests` 和 `context_tokens` 是各项总数中用于上下文整理的部分。轮次内的回执修复也计入总数。独立的标题生成、长期记忆和群聊处理不并入当前轮次。仅用 `cached / measured_input` 计算缓存命中率。缺失回执、历史缺口和未知缓存比例必须明确显示。计数不能换算成订阅剩余额度。
- [用量表](src/store/run_usage.rs) 与主回复在同一事务提交。辅助请求用 `context.usage` 通知界面，迟到的结果归入原运行。表只保存计数、关联和游标。历史日志裁剪不会重置已入账用量。老库只能从仍存在的事件回填，无法恢复已裁剪的旧请求。
- [用量保护](src/store/usage_budget.rs) 按同一任务及其子代理最近 8 次有效模型请求的平均输入长度分档。平均输入不足 32,000 token 时不暂停。达到 32,000、64,000、128,000 时，缓存命中率低于对应的 50%、70%、80% 才暂停。命中率为缓存输入之和除以有效输入之和。每次运行的首轮、辅助请求及没有有效缓存统计的请求不参与采样。累计量仅作统计。继续会清空保护样本并恢复同一任务中因用量暂停的请求，工具权限仍单独检查。停止只结束当前运行。

### 删除和撤销聊天区间

后端能力标记为 `chat_message_deletion`。桌面端从「更多操作」进入「按区间删除记录」，或点击消息旁的删除按钮选定起点。再次点选确定另一端，可反向选择。单条记录可直接检查范围。后端按本会话的持久化顺序解析首尾及中间所有记录，包含折叠的工具和未加载的历史。

```json
{
  "history_revision": 0,
  "range": { "between": { "start": { "message": 12 }, "end": { "message": 67 } } }
}
```

1. 将 `Chat.history_revision` 和范围发给 `/messages/delete`。可用 `"range":"all"` 选择整个会话。已取消且未入消息表的 `closed` 回执使用 `{"input":{"seq":8,"after":12}}`，其中 `after` 取回执的 `accepted_after`，表示它排在哪条消息之后。
2. 首次只返回预览。核对 `message_count`、`tool_count` 和跨边界配对数 `paired`，用户确认后在原请求上增加响应中的 `confirmation`。调用和结果配对处理，保留区间外的独立正文和其他调用。正在运行、等待审批、待恢复或已归档的会话暂不接受操作。遇到版本冲突时刷新并重新选取。
3. 删除及撤销分别产生 `chat.messages_deleted` 和 `chat.messages_restored`。按 `history_revision` 去重，重新读取消息、输入和摘要，清空旧的分页、搜索和流式缓存。上下文用量的 `history_only` 表示聊天记录估算，后续请求会更新用量。
4. 用 `undo.id` 作为下一次撤销请求的 `batch_id`。本机数据库按会话保存撤销副本，重启后可逆序逐次恢复。恢复保留后续新消息，不重发输入、不重复执行工具，也不改变工作区文件。独立的会话回退会丢弃超出回退点的删除批次。

### 全局工具权限

`GET /permissions` 返回 `{permissions:{write,shell,mcp},full_access,supervisor_model_id,revision}`，同 `GET /state` 的 `global_permissions` 字段。`PATCH /permissions` 按字段合并，例如 `{"shell":"allow"}`。三个字段各取 `ask`、`allow` 或 `deny`。前端按 `revision` 接收 `permissions.changed` 事件。新库三项均为 `ask`，升级保留原有权限。完全访问和自动监督默认关闭。

支持 `command_supervision` 的后端接受 `{"supervisor_model_id":"<模型 ID>"}`，传空字符串关闭，关闭时读取值为 `null`。自动监督与完全访问互斥。启用后，原生和 Codex 模式会在执行每次终端调用前送审，包括已有终端的新输入。空轮询和中断不送审。禁止执行的命令直接拒绝，需要提权或明确要求人工审批的操作仍须本人确认。文件写入和 MCP 各自使用原权限。外部应用自行执行的命令不经过此入口。

监督请求包含本次调用参数、项目目录、当前用户任务或派工说明，可能产生模型调用费用。监督模型没有工具。与执行模型相同、检测到敏感信息或载荷过大时不送审，转人工。超时（30 秒）、请求失败或无效回复同样转人工。审批详情中的 `supervision` 说明原因。`GET /permissions/reviews` 返回 `{reviews:[...]}`，按时间倒序列出最近 20 条 `command.reviewed` 事件，包含工具名、模型、决定及理由，不另存命令参数。

在常规模式下，每次工具调用合并派工链、会话父链的角色限制和显式 `permission_ceiling`。定时任务通过 `permission_ceiling` 保留自己的运行上限。

支持 `global_full_access` 的后端接受 `{"full_access":true}`。总控、经理、执行代理和快速对话随即获得全部已启用工具的权限，包括原先按层级隐藏的工具。CodeY 自动放行工具审批，忽略角色与只读派工上限。未绑定项目的代理可为文件和命令工具指定绝对目录 `workdir`。凭据仍只交付给发起读取的模型步骤。ACP 的当前会话在外部代理提供一次性允许选项时自动选择该选项。关闭开关会恢复保存的细项和派工策略。用户问题、外部登录和已启动的操作各自维持原有生命周期。

修改某项权限会重新判断该类别的待审批调用。允许时原调用重新入队，执行前再次检查权限。禁止时该调用以权限拒绝结束，原轮次继续处理。事件 `approval.resolved` 的 `source` 为 `global_permissions`。已开始的工具和 `question` 类待答复保持原状态。

### 长期事项、调度与工作记忆

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /responsibilities` | `{items}`。每个事项含项目 ID（无项目时为 `null`）、专属会话 ID、计划、下次触发时间及最近五次运行。运行条目含状态、结果摘要和可用的外部来源 |
| `POST /responsibilities` | `{request_id,project_id?,plan}`。项目 ID 可省略或设为 `null`。以请求 ID 去重，创建时登记一个固定会话 |
| `PUT /responsibilities/{id}` | `{revision,plan?,paused?}`。编辑计划、暂停或恢复。并发编辑使用版本号校验 |
| `POST /responsibilities/{id}/runs` | `{request_id}`。立即运行一次。同一事项的自动或手动运行依次使用该事项会话 |
| `POST /responsibilities/{id}/notes` | `{request_id,text,expires_at?}`。确认并储存只对该事项生效的补充要求 |
| `POST /responsibilities/{id}/skill` | `{run_id,name,description,instructions}`。以这件事项的成功运行作为来源，在托管目录生成 `SKILL.md` 并登记到技能目录 |
| `GET /work-memories` | `{items}` |
| `POST /work-memories` | `{request_id,memory}`。记忆包含 `kind`、`text`、`source` 和可选的项目、事项、来源会话、来源运行及到期时间 |
| `PUT /work-memories/{id}`、`DELETE /work-memories/{id}` | 修改记忆传完整对象，删除返回 `{ok:true}` |
| `GET /responsibilities/keep-alive` | `{needed}`。覆盖长期事项、活跃的委派运行和待送达回报，供主进程决定退出桌面时是否保留后端 |

- 总控对话中的 `propose_responsibility` 工具生成草案，回执会保存到该对话的工具消息。桌面显示草案，并在用户确认后以回执中的 `request_id` 调用创建接口。已有事项会返回该请求 ID，客户端可据此恢复确认状态。日历草案未指定 UTC 偏移时，桌面在确认时使用本机偏移。
- `plan` 包含 `title`、`objective`、`deliverable`、`trigger`，模型 ID 和思考等级为可选。事项会话按负责人角色规划和派工，使用其权限和审批。触发回执和运行队列在同一 SQLite 事务中提交。若错过了多个调度时间，后端恢复时最多补触发一次，再从当前时间计算下次触发。
- `trigger.kind` 接受 `manual`、`interval`、`calendar` 和 `github`。`interval` 使用 `minutes`。`calendar` 使用 `days`（星期日为 0）、`hour`、`minute` 与固定 `offset_minutes`（相对 UTC 的分钟数）。固定偏移按保存的值执行。
- `github` 使用 `owner`、`repo`、`branch`、`minutes`，检查间隔至少 5 分钟。Rust 后端通过 GitHub API 读取分支头，首次成功检查建立基线，之后每个首次出现的新提交触发一次。私有仓库可以在启动后端的环境设置 `CODEY_GITHUB_TOKEN`，令牌需要对指定仓库的 Contents 具备读取权限。
- 后台调度需要电脑保持唤醒。退出桌面后，只要还有待执行的定时事项或未结束的事项运行，已有 Rust 进程会保留。下次打开桌面会重新连接该进程。
- 用户确认的工作记忆会按全局、项目或事项范围进入模型上下文。临时要求到期后自动停止注入。原会话摘要继续承担对话历史压缩。

### 三层派工与自动唤醒

| 角色 | API 标识 | 职责和派工入口 |
| --- | --- | --- |
| 全局总控 | `kind:"top"` | 跟踪事项和验收。用 `delegate_task` 加 `project_id` 给项目的固定负责人派工。无项目的工作支持用 `spawn_agent` 直接派执行代理 |
| CodeY 负责人 | `mode:"workspace"`，`kind:"project"` 或 `"standalone"` | 按项目或主题拆解任务，通过 `spawn_agent` 启动执行代理，通过 `delegate_task` 复用自己已有的执行代理。检查结果和证据，再向派工的总控回报。用户直接找负责人时，由负责人直接答复 |
| 执行代理 | `kind:"agent"` | 通过项目工具读写文件、运行命令、调试和验证，使用 `publish_artifact` 交付。最终结果交给当前任务的派工方。执行会话可以在新任务中重复使用 |
| 快速对话 | `mode:"quick"` | 直接处理用户发送的消息，使用现有快速对话入口 |

总控和负责人可以查看项目、任务与交付证据，内置工作区写文件、命令和发布工具由执行代理处理。两层监督会话默认用几句短话说明进展、结果或待决定事项。详细解释、日志或 diff 按用户要求展开。执行代理显式回报用 `report_to_parent({message,status?})`，`status` 取 `progress` 或 `blocked`，默认 `progress`。用户对工具的审批仍通过原审批接口处理。

已有的 `workspace` 会话升级后按负责人身份运行。升级前停在审批中的工具继续时会重新检查角色权限。原会话可派执行代理承接写文件和运行命令的步骤。

1. **派出任务。** 创建子任务会立即返回任务 ID，随后由后端调度。两层监督会话都可通过 `follow_up_task` 补充自己派出的任务，可选切换模型和思考等级。用 `task_status` 查询进展，旧 `wait_for_task` 也会立即返回当前状态。任务完成验收后，可以用同一个 `target_chat_id` 发一个新任务。
2. **交还执行权。** 监督代理发出简短答复后，如果自己派出的任务还在运行，原 run 进入 `waiting_workers` 并设置 `awaiting_reports:true`，让出并发额度和会话执行权。等待期间创建新对话轮次仍走 `POST /chats/{id}/runs`。若用户明确在补充该监督轮次，使用原 run 的 `/steer`。客户端用 `model.started`、`model.delta` 和终止事件控制回复动画。等待回报时保持输入框可用。
3. **回报和唤醒。** 执行代理的进展、待审批、待恢复、失败、取消和最终结果都会入库。负责人有下属任务在运行时，回复是给上级的进展回报。下属结束后，负责人可以核对证据、续派工作，或者完成这一轮并向总控回报。总控直接派执行代理时只经过一跳。运行时将回报作为 `item.type:"notice"`、`user_authored:false` 投递，恢复关联的监督 run。原 run 已结束或没有关联时，后端会给父会话排一个跟进轮次。桌面只消费状态和消息事件即可。
4. **恢复和取消。** 回报、运行状态和输入回执在 SQLite 中保存。重启后继续投递待处理回报。归档会话恢复后接收积存的回报。取消监督轮次后，下属的后续回报可在父会话历史查看。取消执行任务使用该执行 run 的取消接口。

用 `GET /orchestration-settings` 查看 `progress_wakeups`，用 `PUT /orchestration-settings` 修改。默认 `adaptive` 在滚动 15 分钟内给同一监督运行或同一子运行至多两次自动进度唤醒。后续自动进度仍显示在时间线。`all` 恢复全部唤醒，`manual_only` 只关闭自动进度唤醒。主动汇报、阻塞、审批、失败、取消和最终结果仍按原流程处理。已有预约的独立通知走各自的投递路径。

### 主动查询外部执行进度

总控调用 `cli_progress({})` 可以列出 Subwake 正在执行的 CLI、ACP 和桌面任务，项目负责人只能查看所管项目。传 `worker_id` 可以筛选执行器。列表最多返回最近活动的 16 项，`has_more` 表示还有其他任务。

按 `task_id` 或 `chat_id` 查询时，可以看到最近的步骤、公开回复片段、静默时长和剩余时限。查询不会发出新消息、重置计时或恢复旧会话。Antigravity 明确报告后台等待时，`waiting_background` 会带上等待数量，空闲计时暂停，总时限继续生效。本机索引中的子任务记录可能有延迟。`approaching_idle_timeout` 仅说明空闲时限剩余不超过四分之一。

执行结束后，按任务或对话查询会返回已保存的检查点和可关联的运行状态。检查点可能是前一轮的内容或截断的输出。验收时应核对任务证据、产物或对话原文。没有匹配的可见记录时返回空列表。

### 派工、证据和审批

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /tasks` | `{tasks,next_cursor}`，支持 `chat_id`、`state`（包括 `blocked`）和 `limit`。省略 chat_id 时返回全局任务 |
| `POST /chats/{id}/tasks` | 在该会话创建任务，返 `Task`。请求见下 |
| `GET /tasks/{id}` | `{task,runs,evidence}`，运行记录支持 `before` 与 `limit` |
| `POST /tasks/{id}/continue` | 使用与发消息相同的请求体，上一 run 结束后开启下一次执行，默认沿用上一 run 的模型和思考等级 |
| `POST /tasks/{id}/follow-up` | 用与发消息相同的请求体补充任务，返回 `Run`。自动向当前运行发送跟进，或在已返回的任务上开启下一次运行。可带 `model_id` 与 `effort`。相同 `request_id` 始终返回原接收运行 |
| `POST /tasks/{id}/review` | `{expected_run_id,note}`。核对执行 ID 和证据后完成 |
| `GET /approvals?pending_only=true` | `{approvals}`。`detail.kind` 可为 `permission` 或 `question`，MCP 许可包含 `detail.mcp.{server_id,server_name,tool_name}` |
| `POST /approvals/{id}/resolve` | `{"decision":"approve"}`、`{"decision":"deny"}` 或 `{"decision":"answer","answer":"..."}`，返回对应 run |

```json
{
  "request_id": "<uuid>",
  "title": "检查 Windows 打包",
  "brief": "在指定项目检查构建，汇报结果和改动",
  "target_chat_id": "<existing-codey-chat-id>",
  "model_id": "<model-entry-id>",
  "effort": "high",
  "checks": ["cargo test --locked"],
  "artifacts": ["reports/result.md"],
  "depends_on": []
}
```

总控的项目派工及跟进使用项目的固定负责人。首次派工创建 `manager_chat_id`，以后的派工和新建项目对话复用该会话。负责人用 `spawn_agent` 派并行执行代理，也可选择自己已有的执行代理。`project_manager_chat` 标记此协议能力。既有对话和运行记录保留，项目侧栏显示固定负责人，执行代理在负责人工作区显示。

总控用 `search_projects({query})` 查找已登记的项目，包括尚未创建对话的工作区。返回的项目 ID 可用于派给项目负责人。派工也接受唯一匹配的项目名、文件夹名或完整路径。存在同名项目时使用项目 ID 或完整路径。

总控通过 `find_project_folders({query?,within?})` 搜索文件夹。省略 `within` 时只搜索已授权项目内部。指定规范绝对父目录时，用户须批准这次目录搜索。返回 `folders`、`searched_roots` 和 `truncated`。总控调用 `create_project({root,title?})` 时，用户须单独确认授权项目代理访问该目录的文件。批准后使用返回的 `project.id` 派工。旧版由模型自行登记的项目保留原 ID 和历史，`workspace_trusted=false` 表示需要重新确认。用户也可以在桌面重新选择该文件夹授权。桌面通过 `project.saved` 事件刷新项目列表。

派工请求可带 `role_id` 和 `required_capabilities`，例如 `["tools","vision"]`。创建代理会话时会应用所选角色和默认模型，角色的验收命令并入 `checks`。派到已有会话时角色需与该会话相符。指定模型时要求其满足所有能力条件。由后端选型时优先考虑原会话或角色的默认模型，再查找其他符合条件的模型。能力条件在该任务续跑和运行中切模型时继续校验，无法满足时返回 409。实际思考等级由 `effort` 和相应默认值决定。

任务状态为 `open`、`review`、`completed`、`failed`、`cancelled`。展示 `active_run_id`、`run_model_id`、`run_effort`、`run_state` 和 `blocked_dependencies` 解释排队或阻塞。用 `parent_task_id` 组装任务树，用 `supervisor_run_id` 找到负责处理回报的运行。用 `target_chat_id` 和 `result_message_seq` 打开下属的完整消息。

同一项目内，由负责人在当前轮次验收完成的执行代理任务，可作为该负责人任务的交付证据。`evidence.accepted_worker_tasks` 返回这些执行任务 ID，`evidence.command_results` 提供退出码和有限的输出摘录，产物是 `publish_artifact` 保存的快照。查看产物详情时按文件 ID 加载，调用 `read_task_artifact` 时可用持有快照的任务 ID。验收命令按文本匹配，产物按项目相对路径匹配。检查和交付物可留空，由审查者核对结果后结单。用 `expected_run_id` 验收相应轮次。

### 模型、摘要与服务目录

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /models` | `{models:[{id,spec,encrypted_key,service_id?}]}` |
| `POST /models`、`PUT /models/{id}` | `{spec,api_key?,clear_secret?,rebind_credential?,service_id?}` |
| `DELETE /models/{id}` | 移除模型。活跃运行引用的模型会阻止删除 |
| `POST /models/{id}/probe` | 发送短模型试请求，返回 `{ok,model_id,usage}` |
| `GET /model-services` | `{services:[{id,name,url,api_key_env,encrypted_key,created_at}]}` |
| `POST /model-services`、`PUT /model-services/{id}` | `{name,url,api_key_env?,api_key?,clear_secret?}`，返回服务记录 |
| `DELETE /model-services/{id}` | 返回 `{ok:true}`。服务仍有关联模型时返回 409 |
| `GET /model-services/{id}/discover` | 请求上游 `/models`，返回 `{service_id,models:[{id,registered_model_ids}],truncated}` |
| `POST /model-services/{id}/models` | `{spec}`，为该服务添加一条模型。`spec.url` 由服务填写，省略 `spec.api_key_env` 和 `api_key` |
| `GET /models/{id}/capabilities` | `{checks,overrides}` |
| `POST /models/{id}/capabilities/probe` | `{checks?:string[]}`，返回更新的 `{checks,overrides}` |
| `PUT /models/{id}/capabilities` | `{overrides:{[feature]:boolean}}`，完整替换手动声明并返回 `{checks,overrides}` |
| `GET /model-preferences`、`PUT /model-preferences` | `{preferences:[id1,null,id3,null,null]}`，固定五个可留空的位置，使用已登记的模型记录 ID。能力标记为 `model_preferences`。`/state.model_preferences` 返回相同的数组，更新事件为 `model.preferences_changed`。自动派工按优先位和所需能力选模，显式指定的目标模型优先。 |
| `GET /summary-settings`、`PUT /summary-settings` | `{model_id:null\|string,automatic:boolean}` |
| `GET /chats/{id}/summary` | `{summary:null\|Summary,target_seq,partial}` |
| `POST /chats/{id}/summary` | 依据已接受的原始用户提示重建或续接摘要，返回 `{summary,target_seq,partial}` |

```json
{
  "spec": {
    "name": "本地模型",
    "model": "<provider-model-name>",
    "url": "http://127.0.0.1:8800/v1",
    "wire": "chat_completions",
    "efforts": ["low", "high"],
    "context_tokens": 64000,
    "image_input": false,
    "input_price": 0,
    "output_price": 0,
    "api_key_env": "<ENV_NAME>",
    "stream": true
  }
}
```

模型网址支持 API 基址或对应的完整端点，`wire` 可设 `responses` 或 `chat_completions`。无需密钥的服务可省略 `api_key_env`。Windows 可以传 `api_key` 由当前用户的 DPAPI 加密入库，同一服务源更新时可省略以保留已存值。改变服务源时需重新提供或清空已存密钥。若新服务源仍使用相同的环境变量，须显式设置 `rebind_credential:true`。其他平台通过启动环境提供密钥。模型和探测响应只带配置元数据。提供方私有推理项按服务端点、模型和密钥配置绑定。Responses 会在同一绑定下按上游顺序回放，切换连接时使用可移植的消息与工具记录。调用方应根据实际服务填可用的思考等级和视觉能力，模型接口地址与令牌在 CodeY 的“模型与连接”配置。

一个模型服务集中管理地址和一套凭据。发现列表的 `id` 是上游模型名称，添加后的模型记录 `id` 才是会话和派工使用的 CodeY ID。同一上游模型可以按不同 `wire` 或配置建立记录，重复添加完全相同的服务关联配置会返回已有 ID。更新服务凭据时保留模型 ID，改地址时登记另一个服务。上游缺少目录接口时仍可手动登记模型。`/models` 返回的 `service_id` 用于关联服务配置，不需要复制凭据。目录格式对应 OpenAI 兼容的 `GET /models`。 [OpenAI Models API](https://developers.openai.com/api/reference/python/resources/models/methods/list)

探测使用合成提示、图像和内置回显工具，可能产生 API 费用。每项 `checks[feature]` 返回 `{status,detail,checked_at}`，其中 `status` 为 `verified` 或 `failed`。空请求探测 `text`、`streaming`、`tools`、`vision` 和所有登记过的 `effort:<level>`。流式检查要求实际收到 SSE，工具检查要求完整的工具调用与回执往返，视觉检查要求识别合成图片，思考等级检查确认端点接受配置并能完成请求。手动声明优先于探测结果，移除键即可撤销。未验证且无手动声明的能力可用于普通对话的既有设置，自动派工按已确认的能力过滤。上游地址、模型配置或凭据绑定变化后，旧探测结果会失效。代理可用 `list_models` 的 `requires` 列出匹配项。

对话摘要默认自动处理已接受的用户原文，包括跟进。代理的派工内容与执行日志留在执行记录中。`model_id:null` 时优先选已填输入及输出单价且两者之和最低的模型，价格应使用同一计量单位。未填写两项价格的模型排在其后。UI 展示 `summary.text`、`through_seq`、`model_id` 和 `error`。以 `target_seq` 和 `partial` 显示刷新进度。手动刷新单次最多处理 24 批或约 30 秒，部分完成后可继续刷新。执行上下文采用当前 run 的模型压缩并保留近期完整工具调用。遗漏范围会附可检索的消息位置。窗口预算按字节估计，原历史保存在消息库。

Codex 模式按会话复用 `codex_window_v1:*` 检查点。恢复时优先选择有效消息边界上进度最靠后的记录，同一进度优先使用当前模型和账号的原始窗口。切换模型时重建可见用户文本和文字摘要，重新加载当前工作目录、权限、技能与工具。远程加密压缩项只在原绑定复用。新版远程检查点同时保存有限的可读进度，旧版从保留的可见对话提取进度并明确提示信息可能不全。检查点不可读时尝试前一个有效窗口。编辑或回退历史时沿用原有失效机制。

恢复时先同步到最新问题，保留本次运行和之前最近 48 条消息的常规回放策略。更早的大型工具输出提供首尾节选及消息编号。`read_history` 只能按 `message_seq` 分页读取本聊天可见且已脱敏的工具结果。过大的旧历史按完整工具批次在本地整理。摘要请求保留上次压缩标记，使用独立的 64,000 tokens 软预算和模型支持的低推理档。单次请求最多等待 75 秒，整轮压缩请求共用 150 秒期限。仅对允许缩小重试的本地摘要请求再试一次，不改变正常回答的重试次数。失败或取消时不保存失败的摘要。界面使用 `context.restoring`、`context.compacting` 展示临时状态，`context.compacted` 表示窗口已持久化。

### 插件、项目规则与角色

项目生命周期钩子单独授权。支持 `project_hook_permissions` 的后端会在桌面“设置 → 项目 → 项目钩子权限”启用核对入口。桌面通过 `GET /projects/{id}/hooks` 读取当前命令、脚本路径与 SHA-256、整体 `revision` 和 `approved`。用户核对后，以 `PUT /projects/{id}/hooks` 提交所见的 `revision`。版本已变时返回 409 并重新读取清单，`DELETE` 同一路径撤销授权。

项目钩子在只读沙盒内运行。工作目录包含 `.subwake/hooks/`、`.claude/hooks/` 下的常规文件，以及 `.subwake/hooks.json` 顶级 `files` 数组列出的项目相对路径。脚本可用相对路径或 `CLAUDE_PROJECT_DIR` 引用这些文件。规则或脚本变化后，需要重新核对或撤销旧授权，期间项目工具调用会提示阻塞原因。用户在全局 `/hooks` 中配置的命令仍按宿主权限运行。钩子接收经过脱敏的事件，审批恢复使用卡片对应的有效参数。

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /extensions` | `{skills,mcp_servers,plugins}` |
| `POST /extensions/skills` | `{directory:"<absolute-path>"}`，返回 Skill |
| `POST /extensions/skills/import` | `{path:"<absolute-path>",preview?}`，复制所选 Skill 包，返回 `{preview,entries}` |
| `POST /extensions/plugins` | 用 `{directory,preview:true}` 预览，返回 `{plugin,preview:true,skills,mcp_servers,preview_digest}`。确认时发送 `{directory,preview:false,expected_digest}`，其中 `expected_digest` 为刚审核的 `preview_digest`。内容变化后需重新预览并确认，安装成功返回 Plugin。目录使用绝对路径。 |
| `POST /extensions/mcp_servers` | `{name,transport}`，返回 `{id,spec}` |
| `POST /extensions/mcp_servers/import` | `{file:"<absolute-path>",format?,preview?}`，返回 `{preview,format,mcp_servers,report}` |
| `DELETE /extensions/{kind}/{id}` | kind 取 `skills`、`mcp_servers`、`plugins` |
| `GET /projects/{id}/context` | `{instructions:[{path,text}],skills,skipped}`。可用 `directory` 指定项目内相对目录 |
| `GET /roles` | `{roles}` |
| `POST /roles/import` | `{file,format?,model_aliases?,preview?}`，返回 Role |
| `DELETE /roles/{id}` | 返回 `{ok:true}`。有会话引用时返回 409 |
| `POST /imports/legacy` | `{file,kind:"projects"\|"models",preview?}`，返回 `{preview,entries:[{name,status,id,detail}]}` |
| `POST /imports/chats` | `{files:[absolutePath],format?,project_id?,preview?}`，返回 `{preview,entries}` |

插件目录接受 CodeY 的 `codey-plugin.json`、便携的 `plugin.json` 与 `skills/`、`mcp.json`，以及旧的 `.codex-plugin/plugin.json` 与其声明的 Skill/MCP 路径或 `.mcp.json`。CodeY 清单使用 `{manifest_version:1,name,description?,skills:["skills/my-skill"],mcp_servers:[{name,transport}]}`。预览用 `plugin.report` 展示每个组件的 `kind`、`name`、`status`、`detail`。状态包括 `available`、`authorization_required`、`requires_configuration`、`requires_adapter`。Codex 托管连接器、宿主 Hook 和引导工作流需要对应的 CodeY 接口。导入后由用户选择在 `settings.plugins` 中启用。Skill 目录以 `SKILL.md` 为入口，支持 YAML 的 `name`、`description` 及目录内的资源。 [OpenAI 插件目录结构](https://developers.openai.com/plugins/build/plugins#plugin-structure)

项目聊天自动加载根目录规则。同目录下 `AGENTS.override.md` 优先于 `AGENTS.md`。按子目录查询时从根到目标目录返回规则。代理通过 `read_project_instructions` 读取子目录规则，通过 `read_skill` 使用项目根 `.agents/skills` 或已启用插件中的 Skill。

角色支持旧 CodeY TOML 和 Claude Markdown，`format` 可指定 `codey_toml` 或 `claude`。`model_aliases` 用 `{"<原 model hint>":"<CodeY model entry id>"}` 绑定模型。预览展示解析得到的指令、模型、思考等级、工具名单、Skill、MCP 和验收命令。无法绑定的模型以及需要适配的角色字段列在 `report`。带参数条件的工具规则依赖适配器，导入时对相应权限保守处理。角色通过 `Chat.settings.role_id` 使用，派工沿用会话角色或为新代理指定角色。

迁移旧桌面配置时由用户选择现有 `projects.json`、`custom-models.json` 或独立角色文件。项目文件接受 `{cwd,label}` 记录，模型文件保留模型名、地址、协议、窗口、视觉、思考等级和已填价格。`preview:true` 只返回诊断和预期结果。提交重复条目会复用已有记录。带旧密钥的模型进入待配置状态。请先核对服务地址，再手动填写新的 API 密钥。兼容旧客户端传入的 `include_credentials` 字段，服务端会忽略它。本接口的输入为配置文件，会话和消息只来自独立的 CodeY SQLite。

### MCP 连接与授权

MCP 支持 `{type:"stdio",command,args:[],env:{VAR:"ENV_IN_BACKEND"},cwd?}` 及 `{type:"http",url,bearer_env?,headers_env?,oauth?:{client_id?,scopes?:[]}}`。`headers_env` 的值为后端环境变量名。导入的 HTTP Bearer 可引用 `Bearer ${TOKEN_ENV}`，本地命令也可使用 `${TOKEN_ENV}` 映射变量。导入预览会提示需要重绑的字面密钥。

连接优先尝试 `2026-07-28` 的 `server/discover` 和逐请求元数据，Streamable HTTP 工具调用支持服务方注解要求的镜像头。需要初始化的旧服务器使用 `2025-11-25`、`2025-06-18` 或 `2025-03-26` Streamable HTTP，stdio 还可协商 `2024-11-05`。老版独立 GET `/sse` 端点需要适配为 Streamable HTTP。工具通过常规权限执行，`mcp_data` 支持 prompts/resources，图像和受支持的二进制结果可成为附件。等待审批时保留 MCP 会话，缓存最多 16 个 run。已送达后断连或超时的写操作进入待确认恢复。 [逐请求协议版本](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [旧版生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)

| 方法与路径 | 请求及响应 |
| --- | --- |
| `POST /extensions/mcp_servers/{id}/probe` | 返回 `{id,connection:{version,dialect,capabilities},tools}`。`dialect` 取 `per_request` 或 `initialize` |
| `POST /extensions/mcp_servers/{id}/oauth/start` | 返回 `{authorization_url,expires_at}`，浏览器回调流程见下 |
| `GET /extensions/mcp_servers/{id}/oauth` | `{status,expires_at?,scope?}`。状态可为 `disconnected`、`connected`、`expired`、`unavailable` 或 `not_applicable` |
| `DELETE /extensions/mcp_servers/{id}/oauth` | 清除本机授权，返回 `{status:"disconnected"}` |

有服务器端授权需求时，主进程收到 `authorization_url` 后在系统浏览器打开。回调落到本次进程的回环端口，授权请求十分钟后过期。成功后通过 `extensions.authenticated` 或重新查询 OAuth 状态更新设置页，再调用 `probe` 显示协商结果。预注册公共客户端使用 `oauth.client_id`，服务端的回调设置须接受本机回环 URI。提供公共客户端动态注册的服务可以省略 `client_id`，服务配置需要固定回调端口时用 `--bind`。后端采用 PKCE S256，校验一次性 state 和资源绑定，令牌由 Windows DPAPI 存储。具备 refresh token 时会续期。授权服务明确拒绝原授权时，后端清除该授权并发送 `extensions.disconnected`。固定 Bearer 的服务器使用配置的环境变量。 [MCP Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

### 文件与 SVG

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /chats/{id}/files` | `{files,next_cursor}`，支持 `cursor` 和 `limit` |
| `POST /chats/{id}/files` | `{name,data_base64}`，返回 `File`，单文件 16 MiB |
| `POST /chats/{id}/workspace-file` | `{path}` 为项目相对路径，返回可预览的文件记录 |
| `GET /files/{id}` | `{id,chat_id,run_id,name,media_type,bytes,sha256,workspace_path,created_at}` |
| `GET /files/{id}/content` | 不可变文件快照的字节 |
| `GET /files/{id}/svg?revision=<last>` | `{path,name,revision,text}` 或 `{unchanged:true}`，已登记的工作区 SVG 读取当前版本，已发布产物读取并校验快照 |
| `PUT /files/{id}/svg` | `{revision,text}`，成功返回文档。并发修改时返回 `{conflict:true,document}` |

发消息前先上传附件，再在 `input.files` 传同一会话的附件 ID，消息列表用 ID 加载元数据和字节。图片发送给模型由 `image_input`、支持的格式和总图像字节预算共同约束。被截去的用户图片会在模型文本中附说明。文字附件可用 `read_attachment` 按字节偏移分页。已发布文件的记录可归集到对应 run。需要编辑时先通过 workspace-file 登记工作区文件。已发布工件和上传文件的预览使用各自的快照。写 SVG 最大 6 MiB，保留 UTF-8/BOM 或 UTF-16/BOM。SVG 编辑器可以带最后的 revision 轮询，收到变化时更新画布，编辑冲突时展示磁盘版本供用户处理。注释使用现有输入区发送，把相对路径、版本、区域坐标或元素选择器及用户文字放进消息。预览使用受限 SVG 渲染上下文，避免在有桌面 IPC 权限的页面直接执行文件中的标记。

### SSE 的应用方式

```text
id: 123
event: codey
data: {"seq":123,"kind":"message.appended","chat_id":"top","run_id":"<run-id>","task_id":null,"data":{"message_seq":45},"created_at":1730000000000}
```

1. 先用 `GET /state` 装载关键视图，再从 `cursor` 开始读事件。快照读取期间到达的更新可以同时出现在快照和事件中，按 `seq` 去重，按对象 ID 合并。
2. 按 `run_id` 和 `data.step` 收集 `model.delta`。一次模型步骤重新开始时清空旧的临时文本，收到 `message.appended` 后按消息序号补拉持久化消息。未接到流式片段时照常显示最终消息。
3. 处理 `input.accepted`、`input.applied`、`run.queued`、`run.state`、`run.model_selected`、`run.recovered`、`run.recovery_resolved`、`model.started`、`model.completed`、`tool.started`、`tool.completed`、`approval.requested`、`approval.resolved`。开始和完成事件带模型实际使用的记录 ID、step 等信息，工具事件带内部 `call_id` 和 `provider_call_id`，工具输出从消息或任务证据读取。
4. 处理 `project.saved`、`chat.created`、`chat.updated`、`task.dispatched`、`task.state`、`task.continued`、`task.completed`、`file.available`、`summary.updated`、`summary.settings`、`model.saved`、`model.removed`、`extensions.changed`。全局事件的目标 ID 可在 `data` 内，允许未知 kind 并继续消费。
5. 断线后根据已处理的最后一个 `seq` 重连。后端进程更新时重读连接描述并重新拉取快照。心跳是 SSE 注释，`codey_error` 表示流异常，可重连。清空本地渲染缓存后从当前快照恢复。

| 兼容功能事件 | 客户端刷新 |
| --- | --- |
| `model.service_changed` | 服务目录和受影响模型的能力状态 |
| `model.capabilities_changed` | `data.id` 对应模型的探测与手动声明 |
| `chat.imported` | 按 `chat_id` 刷新快速对话及其消息，`data` 包含 `format` 和 `message_count` |
| `extensions.changed` | Skill、MCP 和插件目录 |
| `extensions.authenticated`、`extensions.disconnected` | `data.id` 对应 MCP 服务器的 OAuth 状态 |
| `roles.changed` | 角色列表和引用此角色的会话设置视图 |
| `legacy.imported` | 按 `data.kind` 刷新项目或模型目录 |
| `delegation.reported` | 外层 `chat_id` 是父会话，`run_id` 和 `task_id` 是回报来源的下属运行和任务。`data` 含 `report_seq`、`kind`、`child_chat_id`、可空的 `child_message_seq` 和 `approval_id`。`kind` 取 `progress`、`result`、`blocked`、`failed` 或 `cancelled` |
| `delegation.delivered` | 同一 `data.report_seq` 对应的回报输入已入队。用 `wake_run_id`、`request_id` 对照 `input.applied` 或 `/inputs`，再按 `message_seq` 去重。仅展示于历史的回报中两个字段均可为空 |

## 前端接入清单

1. **安装包和启动。** 在 `desktop/Launcher.cs` 及 `desktop/CoordinatorService.cs` 的启动路径接入 `codey-backend.exe`，携带独立数据目录。启动器和 Electron 主进程统一管理一个进程，等待 v1 健康检查。旧安装的配置留在旧数据目录。
2. **传输适配。** 在 `desktop/electron-app/electron/coordinatorClient.cjs` 实现连接文件发现、Bearer 请求、SSE 断线恢复。在 `main.cjs`、`preload.cjs` 暴露会话、任务、审批、模型、文件 IPC。CodeY 这些操作走 Rust v1 路由，停止为它们创建 `nativeAppServerClient.cjs` 的 app-server 会话。浏览器和编辑器仍可使用桌面自身提供的窗口和渲染服务。
3. **协议类型与缓存。** 在 `desktop/electron-app/src/types/protocol.ts` 增加 `Chat`、`Run`、`Task`、`Event`、`File` 和带错误码的响应类型。在 `App.tsx` 按新会话 ID、消息 seq 和 run ID 建缓存，展示 `top`，按 `project_id`、`pinned` 和 `updated_at` 生成 Projects、Pinned、Recent。接收 `unread/read_seq`，阅读完成后回写 read_through。
4. **发送、进度与验收。** 在 `protocol.ts` 和 `v1Adapters.ts` 接收 `awaiting_reports`、`supervisor_run_id`、`accepted_worker_tasks` 和新 SSE 事件。等回报的轮次显示“等待下属回报”，`Composer.tsx` 可继续发送独立消息。父会话主区显示正常的助理答复，回报摘录、日志和原消息链接放进可展开的任务详情。任务卡用 `parent_task_id` 画层级，跟进接 `follow-up`，模型切换接 `model`，用 `target_chat_id` 打开下属会话。进行中的代理默认只显示名称，已结束组默认折叠。审批卡通过工作代理的审批 ID 提交决定，恢复卡沿用原动作。
5. **设置、摘要和文件。** 在 `ModelsModal.tsx` 与 `components/pages/SettingsPage.tsx` 接模型、摘要模型和扩展目录。在 `SummaryModal.tsx` 用 `summary.updated` 触发拉取。在 `MediaAttachments.tsx`、`ArtifactPreviewModal.tsx` 和 `components/svg/SvgEditorModal.tsx` 消费 Rust 的文件记录，预览需通过主进程读取，SVG 保存加版本参数。
6. **联调验收。** 用独立数据目录登记可用模型与项目。让总控分别走“总控 → 负责人 → 执行代理”和“总控 → 执行代理”。执行代理占满额度时给总控发一条新消息。触发一次待审批并重启后端，批准后等结果自动逐级回传。检查跟进、模型切换、证据和 SSE 断线续读。端到端回归使用本地模拟模型。真实模型与桌面效果在接入后联调。

## 兼容功能接入

1. **探测后端。** 主进程在 `/health` 就绪后读取 `/capabilities`，将 `features` 与 `mcp_versions` 转给设置页。对早期 v1 后端可以把此路由的 404 当作无扩展能力。IPC DTO 增加可选 `service_id`、`role_id`、`required_capabilities`，同时保留原字段。
2. **模型与连接。** 先保存服务，再发现和添加模型，把服务地址与密钥放在服务层。接入逐项测试及手动声明按钮，分开展示用户声明、已验证、探测失败、待验证。选模下拉使用 CodeY 模型记录 ID，过滤手动停用的思考等级。继续支持独立地址的模型和原摘要设置。
3. **插件与角色。** 设置页用本机选择器提供目录或文件绝对路径，先预览，再提交用户确认的条目。用组件报告展示需要凭据或宿主适配的部分。为会话和任务增加角色选择、模型别名映射及任务能力条件，按项目展示规则与 Skill 预览。
4. **MCP 授权。** 按 `mcp_oauth` 能力显示连接按钮。主进程请求授权地址并打开系统浏览器，收到通知后读取状态。授权地址和回调中的参数保持在主进程与浏览器，渲染层只显示连接结果。允许重试探测、重新授权和清除本机授权。
5. **旧 CodeY 设置。** 提供显式导入入口，项目与模型分别预览。累计导入结果按 `entries[].status`、`detail` 显示。导入范围仅限模型配置，密钥需要用户重新配置。升级已有 Rust 数据目录与旧桌面配置导入是两个独立操作。

## 快速对话与跨 Harness 导入

### 替换旧的 Codex 对话入口

1. 在 `desktop/electron-app/src/App.tsx` 把侧栏“Codex 对话”和 `activePage === "codex"` 的页面分支替换为“快速对话”。复用 CodeY 的会话列表、`ChatWorkspace` 和 `Composer`。从这一入口移除 `CodexWorkspace`、`nativeAutoStartedRef` 及进入页面时的 `restartNative` 调用。
2. 快速对话列表请求 `GET /chats?mode=quick`，新建调用 `POST /chats` 并传 `{"mode":"quick"}`。默认 `kind:"standalone"`，可显式传现有 CodeY 的 `project_id`。Your CodeY 工作区列表使用 `mode=workspace`。`GET /state` 是全局快照，渲染层按 `chat.mode` 归组。通过全局搜索或任务链接打开对话时按目标会话的 `mode` 选择页面。兼容 0.2.x 时缺少 `mode` 的记录按 `workspace` 处理。
3. 消息、附件、模型选择、思考等级、增量回复、取消、跟进、归档和置顶继续走现有 v1 API。快速对话直接回复用户，按会话设置使用项目、角色、Skill 与 MCP。发送使用 `POST /chats/{id}/runs` 和原输入回执。按原规则处理 SSE 与已读。
4. 将默认启动链路收敛到 `codey-backend.exe` 与原有 CodeY 数据目录。清理桌面启动和页面打开时的 Codex `app-server` 拉起、`thread/list`、原生账户对话连接状态和历史合并。`nativeAppServerClient.cjs` 的 IPC 调用与事件订阅应随旧入口移除。`Launcher.cs` 的常规 Electron 路径可去掉为旧 Codex CLI 附加的 PATH 和旧桌面回退，安装包以 CodeY 前端产物及独立后端为启动条件。

### 对话导入

在快速对话列表增加“导入对话”，也可从统一的“从其他 Harness 导入”入口打开。由 Electron 本机文件选择器提供具体文件，编码使用 UTF-8，可带 BOM。先传 `preview:true`，确认所选文件后提交 `preview:false`。每次可选 1–16 个文件，每个文件对应一条对话。混合来源省略 `format`，选择 `project_id` 只影响新会话所属的已有 CodeY 项目。

`entries` 内逐项返回 `{file,title,format,status,chat_id,message_count,skipped_records,detail}`。状态为 `ready`、`imported`、`already_imported` 或 `requires_configuration`。导入可在同批其他文件无效时继续处理有效文件。重复导入同一会话内容和目标项目会返回已建的 CodeY ID。变更过的外部对话可作为另一份快照导入。导入完成后切到快速对话并请求 `GET /chats/{id}/messages`。历史 `run_id` 为空，已读游标覆盖这批历史。后续发送会使用导入文本作为上下文。

| 格式 | 用户应选文件 |
| --- | --- |
| `codex_jsonl` | 单个 Codex rollout JSONL，手动选择时可导入 |
| `claude_jsonl` | 单个 Claude Code 主会话 transcript JSONL |
| `opencode_json` | `opencode session export` 生成的会话 JSON，兼容当前 `type/text/content` 和旧版 `info/parts` 消息 |
| `gemini_session` | Gemini CLI 单个会话 JSON 或带记录修订的 JSONL |
| `portable_json` | 其他 Harness 转成下面的一会话一文件 JSON |

```json
{
  "id": "optional-source-session-id",
  "title": "迁移来的对话",
  "messages": [
    {"role":"user","text":"请比较这两个版本","timestamp":"2026-09-10T01:02:03Z"},
    {"role":"assistant","text":"主要差异在请求层。"}
  ]
}
```

导入范围为可见用户与助手文本及可解析的时间。旧附件、工具调用和结果、审批、私有推理与系统提示不进入新对话。每个文件上限 64 MiB，单会话最多 10,000 条可见记录、16 MiB 文本，单条文本最多 512 KiB。CodeY 摘要使用导入后提交的用户输入。解析参考 [Claude Code 会话记录](https://code.claude.com/docs/en/hooks)、[OpenCode 会话导出](https://opencode.ai/docs/cli/commands/#session) 和 [Gemini CLI 会话记录结构](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts)。

### Skill 与 MCP 导入

技能目录中的 `root` 表示已登记的目录。`GET /extensions/skills/{id}/document` 返回 `{body}`，项目技能再传所属项目的 `project` 查询参数。打开详情时只读取所选技能的 `SKILL.md`。独立技能需在会话 `settings.skills` 中启用，项目技能则使用所属项目的会话上下文。

| 入口 | 接入方式 |
| --- | --- |
| 导入 Skills | 调用 `POST /extensions/skills/import`。`path` 可为 `SKILL.md`、单个 Skill 目录或包含若干 Skill 的目录。预览回执为 `{name,id,status,files,bytes,detail}`。提交后把清单和资源复制到 CodeY 的 `skills/`，在会话中按返回 ID 启用。每份包最多 256 个文件和子目录、16 MiB。 |
| 导入 MCP 工具 | 调用 `POST /extensions/mcp_servers/import`，预览 `report` 和可注册服务器。支持通用 `.mcp.json` 的 `mcpServers`、Codex `config.toml` 的 `[mcp_servers]`、OpenCode `opencode.json(c)` 的 `mcp` 或 `mcp.servers`，以及 Gemini CLI `settings.json` 的 `mcpServers`。 |

MCP 文件导入仅登记连接定义。可用组件提交后仍由用户按会话启用。需要授权的服务器复用已有 OAuth 界面。字面凭据、旧式 SSE 地址或不兼容的定义会提供 `requires_configuration` 诊断，可用现有 MCP 表单补齐。配置中的环境引用绑定到 CodeY 启动环境，外部 OAuth 登录状态需要在 CodeY 重新连接。 [Agent Skills 目录规范](https://agentskills.io/specification) · [OpenCode MCP 配置](https://opencode.ai/docs/mcp-servers) · [Gemini CLI MCP 配置](https://geminicli.com/docs/tools/mcp-server/)

在 `electron/coordinatorClient.cjs` 的 v1 白名单中加入 `POST /imports/chats` 与 `POST /extensions/skills/import`，复用已有的 MCP 导入路径、文件选择 IPC 和会话事件桥。导入表单把状态与错误按单项展示。前端验收用有旧 Codex 历史的环境和单独的 CodeY 数据目录，检查首次打开仅有 CodeY 自有会话。再执行快速发送、导入预览与提交、续聊、重启后的搜索、Skill 资源读取和 MCP 探测。

## 交付范围

Rust 回归覆盖三层派工、直接派执行代理、进展和阻塞自动唤醒、执行满载时回复用户、重启后恢复审批与交付，以及回报去重。Electron 已接入三层任务树、等待回报时独立发送、下属审批、回报历史和原回复定位。桌面联调使用独立数据目录及本地模拟模型。
