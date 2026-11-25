# CodeY Rust 后端交接

版本 0.3.0，HTTP 协议版本 1，SQLite schema 版本 5。快速对话、旧入口替换和显式导入的桌面接入见“快速对话与跨 Harness 导入”。

## 构建与启动

使用 Rust 1.95 或更新版本。Windows 使用 MSVC Rust 工具链，在已加载 C++ Build Tools 的终端运行。
Windows 发布版使用静态 C 运行库，构建工具只用于编译。

```powershell
Set-Location F:\codey\backend
cargo build --release --locked
cargo test --locked
.\target\release\codey-backend.exe --data-dir "$env:LOCALAPPDATA\CodeY\backend-v1"
```

- 默认监听 `127.0.0.1:0`，由系统分配端口。`--bind` 只接受回环地址，`--workers` 控制同时活跃的执行数，默认 6，范围 1–32。
- 启动器必须选一个 CodeY 专用的用户目录。`--data-dir` 优先于 `CODEY_DATA_DIR`，Windows 默认 `%LOCALAPPDATA%\CodeY\backend-v1`，Unix 默认 `$XDG_DATA_HOME/CodeY/backend-v1` 或 `~/.local/share/CodeY/backend-v1`。同一目录一次由一个后端进程持锁。
- 后端打开 SQLite、恢复中断状态后，在数据目录写出 `connection-v1.json`。主进程读出 `api_version`、`base_url`、`token` 和 `pid`，发出带凭据的 `GET /health`，收到 `status: "ready"` 即可加载。上次崩溃可能留下旧连接文件，应以本次进程和健康检查为准。
- `/api/v1` 下所有 API 请求使用 `Authorization: Bearer <token>`。由 Electron 主进程持有连接凭据，通过 preload 提供受限 IPC 并转发事件。后端拒绝带 `Origin` 的 API 请求，请从主进程发 HTTP 请求。对系统浏览器开放的回调为监听根地址上的 `GET /oauth/mcp/callback`，使用一次性 OAuth state 校验。连接文件随启动轮换，正常退出后移除。主进程应监控子进程退出，并使用带退避的重启。正常退出时先发 `POST /admin/shutdown`，再等待进程退出。
- 数据目录包含 `codey.sqlite3`（含运行时 WAL）、`files/` 和显式导入的 `skills/`。启动前备份上一版 CodeY 专用数据目录。新进程将已交付的 schema 2、3 或 4 通过事务升级至 5，保留会话 ID、历史、任务、审批、事件游标和文件引用。已有会话默认归入 `workspace`。schema 5 新增订阅账号存储。回滚旧程序时需停服并恢复升级前对应版本的备份。全新目录只有新建的顶层会话。CodeY 会话和扩展使用自己的存储，历史导入从用户选定的文件开始。
- 单用户桌面后端。内置文件工具以登记的项目目录为边界。文件和父路径以实际打开的句柄核验。获准的 shell、已启用的本机 MCP 程序以当前用户身份执行，具备该用户的操作系统权限。内置命令进程保留常用 PATH、Rust 和 MSVC 开发变量，并配置 Windows PowerShell 输出为 UTF-8。以审批卡明确展示实际操作。MCP 的连接和工具发现也会启动已启用的服务器，导入插件时请把服务器命令、参数和环境变量映射展示给用户。

## 目录与依赖方向

| 目录 | 职责 |
| --- | --- |
| `src/lib.rs`、`src/main.rs` | 进程入口、专用数据目录、监听、连接文件 |
| `src/http/` | 本地 v1 API、路由鉴权、SSE |
| `src/engine/` | 活跃运行调度、模型与工具循环、摘要、上下文 |
| `src/store/` | SQLite schema、会话、输入回执、任务、审批、恢复、事件 |
| `src/provider/` | 模型目录、共享服务凭据、能力探测与选型、Responses 和 Chat Completions 适配 |
| `src/tools/`、`src/process.rs` | 工具定义、会话与任务工具、审批后的工作区操作、子进程生命周期 |
| `src/extensions/` | 项目规则、Skills、插件清单、角色导入、MCP 协商和 OAuth |
| `src/imports/chats/` | 外部会话格式识别、文本归一化、导入回执及去重 |
| `src/legacy/` | 用户显式选择的旧桌面项目和模型配置导入 |
| `src/files/` | 附件、不可变交付物、工作区路径、SVG 版本检查 |
| `tests/` | 独立进程和模拟服务端的端到端回归 |

运行时入口在 `backend/Cargo.toml`。其构建、会话和模型请求均由独立 Rust 进程完成。

## v1 协议

下文路径相对于连接描述中的 `base_url`（例如 `http://127.0.0.1:47123/api/v1`）。JSON 请求用 `Content-Type: application/json`。对象 ID 是不透明字符串。时间字段使用 Unix 毫秒。业务错误结构为 `{"error":{"code":"conflict","message":"..."}}`，已知 HTTP 状态包括 400、401、404、409、502。文件响应返回内容字节，需要在主进程读取再交给渲染层。

### 启动、会话和模型运行

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /health` | `{status,backend,api_version,version}` |
| `GET /capabilities` | `{api_version,backend_version,schema_version,features,mcp_versions,import_formats}`。快速对话与导入用 `quick_chat`、`harness_chat_import`、`skill_package_import` 和 `mcp_config_import` 判断。订阅认证和服务档位分别由 `chatgpt_auth`、`chatgpt_service_tier` 标记，技能正文读取由 `skill_document` 标记。`import_formats` 返回支持的 `chats`、`mcp` 格式，省略 `format` 时自动识别。`mcp_oauth` 仅在支持 DPAPI 的 Windows 构建出现 |
| `GET /state` | `{cursor,top_chat_id,projects,chats,chats_next_cursor,tasks,tasks_next_cursor,runs,approvals,models,summary_settings}`，用于启动视图 |
| `GET /events?after=seq` | SSE。支持 `Last-Event-ID` |
| `POST /admin/shutdown` | 返回 `{ok:true}` 后停止接单 |
| `GET /projects` | `{projects}` |
| `POST /projects` | `{title,root}`，根目录为已存在、绝对、可解析的项目目录。同一路径更新标题 |
| `GET /chats` | `{chats,next_cursor}`。可用 `mode=quick` 或 `mode=workspace` 筛选。查询 `project` 接受项目 ID、名称或登记路径，`search` 匹配标题和历史文本。`archived=true` 包含归档。续页使用同样的筛选条件和 `cursor` |
| `POST /chats` | `{title?,project_id?,settings?,mode?}`，返回 `Chat`。`mode` 接受 `quick` 或 `workspace`，默认 `workspace` |
| `GET /chats/{id}` | 单个 `Chat` |
| `PATCH /chats/{id}` | `{title?,pinned?,archived?,read_through?,settings?}`。settings 用完整对象替换，read_through 为已显示的最大消息 seq |
| `GET /chats/{id}/messages` | `{messages}`，按 seq 升序，支持 `before`（不含）及 `limit` 分页 |
| `GET /chats/{id}/inputs` | `{inputs}`，接受输入回执，按输入 seq 升序，支持 `before`、`limit` |
| `GET /chats/{id}/runs` | `{runs}`，按新到旧，支持 `before` 及 `limit` |
| `POST /chats/{id}/runs` | 发送一条消息，返回 `Run` |
| `GET /runs/{id}` | 单个 `Run`，含状态、选择的模型和思考等级、步数、错误 |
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
  "effort": "high",
  "max_steps": 32
}
```

- 会话 `kind` 取 `top`、`project`、`standalone`、`agent`。`mode` 选择快速对话或工作区视图，项目侧栏按 `project_id` 归组。列表额外有 `unread` 和 `run_state`。在 `/inputs` 读取已接受的输入，包括未送到模型就终止的输入。每条回执包含 `seq`、`run_id`、`request_id`、`item`、`user_authored`、`state`、`message_seq` 和 `created_at`。回执状态是 `pending`、`applied` 或 `closed`。用 `run_id` 与 `request_id` 合并本地回显，通过 `message_seq` 和已显示的会话消息去重。输入 seq 与消息 seq 各自独立。
- `Chat.settings` 形如 `{model_id,effort,role_id?,permissions:{write,shell,mcp},skills:[],mcp_servers:[],plugins:[]}`。`permissions` 取 `ask`、`allow` 或 `deny`，默认为 `ask`。受派运行同时遵守派工链和会话父链的更严格权限及工具限制。修改会话设置时传完整对象并保留现有的 `role_id`。
- `Run.state` 取 `queued`、`running`、`waiting_approval`、`waiting_workers`、`needs_recovery`、`succeeded`、`failed`、`cancelled`。同一个会话同时只运行一条请求，其他会话可以并行。`started_at` 表示首次领取执行时间。等待审批、子任务和恢复的 run 持续占用其会话的执行权。执行请求的模型和思考等级也可由代理通过 `set_model`、`list_models` 选择。
- 重启会重新排队模型阶段和已完成工具后的阶段。已经发出、尚无结果的工具进入 `needs_recovery`。用户核对实际副作用后选择 `skip` 或 `retry`，重试会重新检查权限并生成独立的新审批 ID。待审批和待子任务保留原关联。取消或跟进可能与上一个模型回包并发，UI 以持久化运行状态为准。
- `Message` 形如 `{seq,chat_id,run_id,item,created_at}`。`item.type` 取 `user`、`assistant`、`tool`、`notice`。`user.files` 为附件 ID，`assistant` 含 `text` 及 `calls`，`tool` 含 `name`、`call_id` 与 `output`。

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

省略 `target_chat_id` 会创建独立的 agent 会话，可选 `project_id`。已有目标 ID 会使用同一个会话、历史和正常发消息链路来接收任务，模型和思考等级写入该任务的执行记录。顶层可在 CodeY 范围按项目搜索、读取和选择目标。普通会话的模型只可委派给其子会话。后端在目标执行完成后产生任务状态事件，把执行回复的摘录发回来源会话，并保存 `result_message_seq` 供客户端打开执行者的完整消息。顶层可以用 `list_tasks` 查找任务、用 `wait_for_task` 等待回传、用 `read_task_artifact` 核读实际产物。遇到仍受依赖阻塞的任务时，等待工具会先返回前置任务状态，调度者可以处理需要验收的条件。

派工请求可带 `role_id` 和 `required_capabilities`，例如 `["tools","vision"]`。创建代理会话时会应用所选角色和默认模型，角色的验收命令并入 `checks`。派到已有会话时角色需与该会话相符。指定模型时要求其满足所有能力条件。由后端选型时优先考虑原会话或角色的默认模型，再查找其他符合条件的模型。能力条件在该任务续跑和运行中切模型时继续校验，无法满足时返回 409。实际思考等级由 `effort` 和相应默认值决定。

任务状态为 `open`、`review`、`completed`、`failed`、`cancelled`。展示 `active_run_id`、`run_model_id`、`run_effort`、`run_state` 和 `blocked_dependencies` 解释排队或阻塞。验收数据以当前 run 下 `run_command` 的零退出码和 `publish_artifact` 的文件快照为证。验收命令要求文本匹配，产物按项目相对路径匹配。`evidence.command_results` 提供近期命令的退出码和 stdout/stderr 摘录，完整输出见执行会话的工具消息。`evidence.prerequisites` 提供前置任务的状态。检查和交付物可留空，由审查者核对对话结果后结单。任务后续行为有独立的 run，用实际 `expected_run_id` 防止误验收旧轮次。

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

### 插件、项目规则与角色

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /extensions` | `{skills,mcp_servers,plugins}` |
| `POST /extensions/skills` | `{directory:"<absolute-path>"}`，返回 Skill |
| `POST /extensions/skills/import` | `{path:"<absolute-path>",preview?}`，复制所选 Skill 包，返回 `{preview,entries}` |
| `POST /extensions/plugins` | `{directory:"<absolute-path>",preview?:boolean}`。预览返回 `{plugin,preview:true,skills,mcp_servers}`，提交返回 Plugin |
| `POST /extensions/mcp_servers` | `{name,transport}`，返回 `{id,spec}` |
| `POST /extensions/mcp_servers/import` | `{file:"<absolute-path>",format?,preview?}`，返回 `{preview,format,mcp_servers,report}` |
| `DELETE /extensions/{kind}/{id}` | kind 取 `skills`、`mcp_servers`、`plugins` |
| `GET /projects/{id}/context` | `{instructions:[{path,text}],skills,skipped}`。可用 `directory` 指定项目内相对目录 |
| `GET /roles` | `{roles}` |
| `POST /roles/import` | `{file,format?,model_aliases?,preview?}`，返回 Role |
| `DELETE /roles/{id}` | 返回 `{ok:true}`。有会话引用时返回 409 |
| `POST /imports/legacy` | `{file,kind:"projects"\|"models",preview?,include_credentials?}`，返回 `{preview,entries:[{name,status,id,detail}]}` |
| `POST /imports/chats` | `{files:[absolutePath],format?,project_id?,preview?}`，返回 `{preview,entries}` |

插件目录接受 CodeY 的 `codey-plugin.json`、便携的 `plugin.json` 与 `skills/`、`mcp.json`，以及旧的 `.codex-plugin/plugin.json` 与其声明的 Skill/MCP 路径或 `.mcp.json`。CodeY 清单使用 `{manifest_version:1,name,description?,skills:["skills/my-skill"],mcp_servers:[{name,transport}]}`。预览用 `plugin.report` 展示每个组件的 `kind`、`name`、`status`、`detail`。状态包括 `available`、`authorization_required`、`requires_configuration`、`requires_adapter`。Codex 托管连接器、宿主 Hook 和引导工作流需要对应的 CodeY 接口。导入后由用户选择在 `settings.plugins` 中启用。Skill 目录以 `SKILL.md` 为入口，支持 YAML 的 `name`、`description` 及目录内的资源。 [OpenAI 插件目录结构](https://developers.openai.com/plugins/build/plugins#plugin-structure)

项目聊天自动加载根目录规则。同目录下 `AGENTS.override.md` 优先于 `AGENTS.md`。按子目录查询时从根到目标目录返回规则。代理通过 `read_project_instructions` 读取子目录规则，通过 `read_skill` 使用项目根 `.agents/skills` 或已启用插件中的 Skill。

角色支持旧 CodeY TOML 和 Claude Markdown，`format` 可指定 `codey_toml` 或 `claude`。`model_aliases` 用 `{"<原 model hint>":"<CodeY model entry id>"}` 绑定模型。预览展示解析得到的指令、模型、思考等级、工具名单、Skill、MCP 和验收命令。无法绑定的模型以及需要适配的角色字段列在 `report`。带参数条件的工具规则依赖适配器，导入时对相应权限保守处理。角色通过 `Chat.settings.role_id` 使用，派工沿用会话角色或为新代理指定角色。

迁移旧桌面配置时由用户选择现有 `projects.json`、`custom-models.json` 或独立角色文件。项目文件接受 `{cwd,label}` 记录，模型文件保留模型名、地址、协议、窗口、视觉、思考等级和已填价格。`preview:true` 只返回诊断和预期结果。提交重复条目会复用已有记录。带旧密钥的模型默认进入待配置状态，可在新目录填写密钥。若用户明确选择 `include_credentials:true`，在相同 Windows 用户下校验并重新加密旧 DPAPI 密钥。本接口的输入为配置文件，会话和消息只来自独立的 CodeY SQLite。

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

## 前端接入清单

1. **安装包和启动。** 在 `desktop/Launcher.cs` 及 `desktop/CoordinatorService.cs` 的启动路径接入 `codey-backend.exe`，携带独立数据目录。启动器和 Electron 主进程统一管理一个进程，等待 v1 健康检查。旧安装的配置留在旧数据目录。
2. **传输适配。** 在 `desktop/electron-app/electron/coordinatorClient.cjs` 实现连接文件发现、Bearer 请求、SSE 断线恢复。在 `main.cjs`、`preload.cjs` 暴露会话、任务、审批、模型、文件 IPC。CodeY 这些操作走 Rust v1 路由，停止为它们创建 `nativeAppServerClient.cjs` 的 app-server 会话。浏览器和编辑器仍可使用桌面自身提供的窗口和渲染服务。
3. **协议类型与缓存。** 在 `desktop/electron-app/src/types/protocol.ts` 增加 `Chat`、`Run`、`Task`、`Event`、`File` 和带错误码的响应类型。在 `App.tsx` 按新会话 ID、消息 seq 和 run ID 建缓存，展示 `top`，按 `project_id`、`pinned` 和 `updated_at` 生成 Projects、Pinned、Recent。接收 `unread/read_seq`，阅读完成后回写 read_through。
4. **发送、进度与验收。** 给 `Composer.tsx` 的附件回显和发送接 `files` 与 `runs`，当前会话跟进接 `steer`，任务卡跟进接 `follow-up`，模型切换接 `model`。`TaskArchitecture.tsx`、`RightInspector.tsx`、`AgentsMonitorModal.tsx` 从 task/run 读取状态和证据，用 `target_chat_id` 打开原对话，以 `input.accepted` 标记接收，以 `input.applied` 显示送达执行记录。`AgentGroups.tsx` 按活跃与终态分组，进行中的代理默认只显示名称，已结束组默认折叠。`ApprovalCard.tsx` 展示批准、拒绝和回答。恢复卡显示待确认的工具和两种动作。运行中的回复以状态加增量文本更新，终态关掉等待动画。
5. **设置、摘要和文件。** 在 `ModelsModal.tsx` 与 `components/pages/SettingsPage.tsx` 接模型、摘要模型和扩展目录。在 `SummaryModal.tsx` 用 `summary.updated` 触发拉取。在 `MediaAttachments.tsx`、`ArtifactPreviewModal.tsx` 和 `components/svg/SvgEditorModal.tsx` 消费 Rust 的文件记录，预览需通过主进程读取，SVG 保存加版本参数。
6. **联调验收。** 用新数据目录启动。登记实际可用的模型和项目，验证初始只有顶层会话、向原 CodeY 项目会话派工并切换模型、跟进与消息计数、审批、文件/图片、独立扩展、断线续读、重启恢复和任务验收。端到端回归使用独立运行目录、隔离环境和本地模拟模型/MCP。真实模型与桌面验收在接入后执行。获准的模型 endpoint 和 MCP 服务器可在集成环境单独运行探测。

## 兼容功能接入

1. **探测后端。** 主进程在 `/health` 就绪后读取 `/capabilities`，将 `features` 与 `mcp_versions` 转给设置页。对早期 v1 后端可以把此路由的 404 当作无扩展能力。IPC DTO 增加可选 `service_id`、`role_id`、`required_capabilities`，同时保留原字段。
2. **模型与连接。** 先保存服务，再发现和添加模型，把服务地址与密钥放在服务层。接入逐项测试及手动声明按钮，分开展示用户声明、已验证、探测失败、待验证。选模下拉使用 CodeY 模型记录 ID，过滤手动停用的思考等级。继续支持独立地址的模型和原摘要设置。
3. **插件与角色。** 设置页用本机选择器提供目录或文件绝对路径，先预览，再提交用户确认的条目。用组件报告展示需要凭据或宿主适配的部分。为会话和任务增加角色选择、模型别名映射及任务能力条件，按项目展示规则与 Skill 预览。
4. **MCP 授权。** 按 `mcp_oauth` 能力显示连接按钮。主进程请求授权地址并打开系统浏览器，收到通知后读取状态。授权地址和回调中的参数保持在主进程与浏览器，渲染层只显示连接结果。允许重试探测、重新授权和清除本机授权。
5. **旧 CodeY 设置。** 提供显式导入入口，项目与模型分别预览。累计导入结果按 `entries[].status`、`detail` 显示。复制旧加密密钥由用户单独勾选，默认仅导入模型配置。升级已有 Rust 数据目录与旧桌面配置导入是两个独立操作。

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

本次交付独立 Rust 后端、回归测试和本文。隔离测试覆盖旧数据升级、启动时的会话隔离、快速对话与导入后续聊、重复导入、Skill 资源复制，以及跨 Harness MCP 配置的预览、登记和主动探测。桌面入口按本文接入后进行实际 UI 联调。
