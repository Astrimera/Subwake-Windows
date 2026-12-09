# CodeY 代理运行时

运行安装目录下的 `CodeY.exe` 启动桌面，在左侧 `Your dot` 下方点击 `Your Codey`，进入协调会话。

## 模型连接

打开 CodeY 后直接进入桌面。在「Your Codey → 配置模型」或「设置 → Configuration」连接 ChatGPT 订阅，或测试并保存 API Key。支持订阅专用 Key 的 API 也可按其套餐地址配置。其他厂商的账号订阅接入（包括 CLI、SDK 和 ACP）保留到后续版本。

协调会话可在输入栏选择已连接的模型。协调器可以用现有代理工具派发其他模型，并可在原生深度限制内委派下一层协调。

## 自定义模型

在 `设置 → Configuration → 自定义模型` 添加或删除模型。选择 Responses 或 Chat Completions，填写服务方的 API 模型 ID、Base URL（如 `http://localhost:8790/v1`）或相应的完整端点，以及所需的 API Key。可以指定显示名称、上下文长度、支持的思考等级和图片输入能力。

保存后，桌面的模型列表可直接选择该模型。CodeY 可通过 `list_models` 查询模型 ID 和思考等级，再通过 `spawn_agent` 派发。API Key 由 Windows DPAPI 加密存放在本机。

## Your Codey

侧栏顶部的“顶层 CodeY”是持久的跨项目会话，独立于 Pinned、Recent 和 Projects。它使用专用内部工作目录保存会话文件。通过 `search_threads({codey:true})` 查找项目 CodeY，返回的 `codey:` 会话 ID 可用于 `read_thread` 和 `send_to_thread`。顶层会话派发后，项目协调代理的后续回复通过持久收件箱回传，重启后保留关联。

聊天中的输入附件显示文件卡片和图片预览。回复中的绝对路径 Markdown 文件链接和图片语法也会生成相应卡片，图片可点击放大。媒体接口按会话、消息和附件索引读取，历史消息中仍存在的附件也可显示。图片内嵌预览上限为 15 MiB，更大的图片可打开原文件。

点击聊天附件或任务产物中的本地 SVG 会打开编辑画布。可拖动和缩放对象、编辑属性、添加基本形状，或框选区域添加标注。标注发送到当前会话时附带原文件路径、SVG 坐标和 viewBox。画布会跟随磁盘文件更新，检测到外部修改与未保存的编辑冲突时会保留草稿并提示载入磁盘版本。内置编辑上限为 6 MiB。

协调会话使用现有桌面窗口、原生 Dot 消息列表和完整 Codex 输入栏。模型列表、思考等级、权限菜单、附件、听写、语音入口和发送按钮来自当前桌面包。模型及权限选择通过原生序列化逻辑传到 CodeY 后端。新对话的工作目录由侧栏入口决定，输入栏不再提供项目选择器。侧栏的“新对话”开始不属于任何项目的对话，工作目录为 `desktop\coordinator-runtime\loose-workspace`，这类对话列在“对话”分组。“新建项目”打开本机文件夹选择，选定后登记为桌面项目，并直接在该项目中开始新对话。项目行右侧的“+”在该项目中新建对话。输入栏上方显示新对话所属的项目。首次发送创建协调会话，并保存实际的工作目录。当前协调服务支持本机项目。

你可以直接给协调代理发目标，执行中继续补充要求。协调代理使用原生工具创建任务、选择模型与思考等级、派发执行代理。右侧显示任务、代理活动和执行记录，子代理完成事件会唤醒协调代理验收。确认请求及补充问题显示在会话中，已验证的任务产物可在右侧打开。

等待回复时，原生消息气泡显示三点动画与当前阶段。流式回复在正文末尾显示动画，完成、失败、中断、暂停或等待用户输入后结束。减少动态效果模式使用更轻缓的透明度变化。

协调服务随启动器启动，后台持续运行，原生桌面关闭后仍可处理任务。会话、持久收件箱、模型与权限设置保存在 `desktop\coordinator-runtime\coordinator.sqlite3`，原生对话继续使用 rollout 存储。通过会话右上方“暂停协调”中断当前协调轮次并暂停派发，已运行的子代理可在各自卡片中中断。

Rust `codey-runtime` 管理协调服务和原生 app-server。会话、历史投递、自定义模型、附件预览和本机账号沿用已有存储。本机接口通过鉴权和桌面私有 IPC 连接，服务连接凭据由主进程读取。使用 `CodeY.exe --local-account` 可打开已有本机账号的独立工作区。

任务结构中的卡片可展开任务说明、验收和结果。每条 CodeY 对话的菜单提供「对话摘要」。提交提示词后，后台用前一版摘要和新提交的提示词更新内容。历史会话第一次打开摘要时生成。可在「模型与连接」选择摘要模型。自动选模按可用订阅额度和已知 API 单价估算费用，单价可在自定义模型的高级设置填写。

桌面接入脚本是 `desktop\apply-branding.py`，从 `desktop\branding-backup\app.asar` 重建桌面包。当前补丁适配桌面版本 `26.1103.7773.0` 的原生模块，升级桌面包后需重新核对补丁锚点。部署时退出 CodeY 桌面，再运行脚本和启动器。

协调与原生后端的回归用例在 `codex-rs\codey-runtime` 和 `desktop\test_native_*.py`。原生集成用例使用本地模拟模型端点，覆盖派发、执行中纠正、完成唤醒、产物验证、摘要和恢复。桌面回归使用 `desktop\test_dot_integration.js`。

## 运行状态面板

桌面菜单的 `Help → CodeY Agents & Tasks` 打开本机状态面板，也可以运行 `F:\codey\CodeY.exe --agents`。

面板显示模型响应、工具执行、等待输入、等待子代理及完成状态，可以切换模型和思考等级、中断轮次或重建后端。模型列表由当前原生 app-server 返回。运行中切换作用于后续推理步骤，已经发出的请求使用该请求捕获的设置。

## 主代理工具

启用原生 MultiAgentV2 后，代理工具统一注册在 `codey` 命名空间。Code Mode 使用 `tools.codey__spawn_agent` 等名称。旧版 `collaboration` 调用保留内部路由，发送请求时会过滤旧历史中的代理工具声明。角色工具权限兼容两个名称。

桌面桥接程序会为 CodeY 后端启用 MultiAgentV2、Code Mode 派发和推理步骤间的模型切换。直接启动 CLI 时，可传入 `-c 'features.multi_agent_v2={enabled=true,non_code_mode_only=false}' -c features.step_model_switching=true`。

| 工具 | 用途 |
| --- | --- |
| `spawn_agent` | 指定任务、角色、模型、思考等级、上下文和隔离方式 |
| `run_skill` | 将已安装技能完整预加载到新的原生子代理 |
| `agent_tasks` | 创建依赖任务、领取、验证、完成、失败、释放、恢复及取消 |
| `set_agent_model` | 修改自己或同一代理树内代理的模型和思考等级 |
| `agent_memory` | 读取或追加角色配置允许的记忆 |

摘要继承使用以下参数。

```json
{
  "task_name": "worker",
  "message": "实现指定功能并验证",
  "fork_turns": "summary",
  "context_summary": "目标、约束、相关文件和已有结论",
  "agent_type": "codey_worker",
  "model": "从当前模型目录选择",
  "reasoning_effort": "high",
  "isolation": "worktree"
}
```

`fork_turns="all"` 继承完整对话，`none` 创建新上下文。显式模型和思考等级参数优先于角色默认设置。

`run_skill` 接受 `skill`、`message`、`task_name`，以及可选的 `agent_type`、`model`、`reasoning_effort`。技能声明中的 `agent` 可提供角色默认值，`Explore` 映射为原生 `explorer`。

## 角色文件

扩展角色支持以下位置，较高配置层覆盖较低层的同名角色。

- `CODEX_HOME\codey-agents\*.toml`
- `CODEY_AGENT_DIR\*.toml`
- 原生配置层目录下的 `codey-agents\*.toml`，包括项目 `.codex\codey-agents`

桌面启动器将 `CODEY_AGENT_DIR` 指向 `F:\codey\desktop\agents`，其中包含 `codey_worker` 和 `codey_reviewer`。直接运行 CLI 时可以自行设置此环境变量。

```toml
name = "project_worker"
description = "完成项目实现并运行验证"
developer_instructions = "检查任务约束，实施修改，并提交实际验证结果。"
model_reasoning_effort = "high"

[codey]
context = "summary"
isolation = "worktree"
skills = ["已安装的技能名"]
mcp_servers = ["父会话已配置的服务器名"]
disallowed_tools = ["web_search"]
memory = "local"
completion_checks = ["cargo test"]
```

`tools` 可限制工具名或 `*` 通配模式。子角色与父角色的工具限制取交集，MCP 列表也受父角色限制。省略列表会继承现有能力。插件、技能、MCP 和认证继续通过原生加载链使用。

`memory` 支持 `user`、`project`、`local`。每个角色独立存储，项目身份在关联 worktree 之间保持一致。`agent_memory` 的 `append` 会原子追加并去重，记忆写入应由用户任务明确要求。

原生 `[hooks]` 可以放入角色文件，执行遵循原生 hooks 配置及信任机制。`completion_checks` 会在停止时核对当前轮次原生命令执行器产生的成功回执，要求代理实际执行对应的完整命令。

## 历史对话

Your Codey 顶部的“历史对话”可直接按项目名或项目目录查找对话，也可搜索标题与消息正文、查看原对话，并通过原生输入框向选中的历史对话发送消息。正文检索在后台补充结果，标题匹配先返回。支持归档筛选、搜索翻页和更早消息。原生模型与思考等级选择器决定本次发送的配置。

主代理可使用 `codey.search_threads`、`codey.read_thread` 和 `codey.send_to_thread`。发送接受 `thread_id`、`text` 以及可选的 `model`、`effort`、`id`，经原生 `turn/start` 作为普通用户输入提交，保留原文和对话历史。模型设置采用原生行为，适用于本次及后续轮次。发送回执中的 `id` 用于重复请求去重，`uncertain` 状态应使用相同 ID 核对送达结果。

`search_threads({project:"F:\\codey"})` 直接列出该目录的对话，`project` 也接受项目名。项目名会匹配原生项目注册表及历史工作目录。需要在项目中搜索正文时，再附加 `query`。

桌面后端通过本机连接登记路由到实际持有会话的 CodeY 进程，空闲历史会话通过原生恢复入口加载，归档对话在续接时恢复。其他程序持有写入权时，原生占用错误会返回给调用者。

## 共享任务

`agent_tasks` 的 `create` 接受 `title`、`instructions`、`depends_on` 和 `checks`。依赖必须是已经创建的任务 ID。`claim` 指定 `task_id`，`claim_next` 领取一个就绪任务。

领取成功后保存返回的 `lease`。后续 `verify`、`complete`、`fail` 和 `release` 同时提交 `task_id` 和 `lease`。`complete` 可以附上 `result` 与 `outputs` 文件路径。验证会检查实际命令回执，并读取产物的大小和 SHA-1。缺失产物、失败检查或旧租约会使提交失败。

主代理可使用 `recover` 重排中断任务。`cancel` 会取消依赖该任务的后续任务，并向已领取任务的其他代理请求原生中断。返回的 `interrupt_errors` 提供需要继续处理的中断错误。

## 隔离与恢复

worktree 在本机 Git 仓库中使用原生管理器创建，在成功取得并发名额后快照源 checkout 的已跟踪修改和未跟踪文件，并绑定子代理线程。子代理在该 checkout 中执行，冷恢复保留原工作目录。合并修改由主代理根据任务结果进行。未跟踪的符号链接会返回明确错误。

桌面通过 `CodeYBackend.exe` 连接原生 CLI，Python 监控进程独立执行心跳检查。后端退出或在心跳期限内无响应时，监控会重启其拥有的后端进程树，重新初始化原生协议，并从持久化会话恢复活动主任务。子代理通过原生代理关系恢复。恢复消息要求先核对历史、任务表和工具回执，再重试有副作用的操作。

默认心跳间隔 15 秒，响应期限 45 秒。任务表、执行回执和运行状态位于 `desktop\runtime`，CLI 独立使用时默认位于 `CODEX_HOME\codey-runtime`。原生 rollout 负责保存对话。

监控将后端输入交给独立写入线程，并以有界队列维持消息顺序。后端停止读取时，管道阻塞会由心跳超时触发恢复，状态面板继续响应。队列满时请求返回明确错误。

HTTP/WS 模型请求使用 60 秒首响应截止和 180 秒语义进展空闲截止；非空文本、reasoning 和工具参数进展会刷新空闲计时，纯心跳不会。断流按固定上限重试，若供应商不支持中途 resume，则只会隔离并安全重发未完成请求，不拼接不一致 partial 输出。

监控覆盖后端进程退出和协议无响应。能够继续响应心跳的单个工具或模型等待会显示在面板中，可使用中断入口处理。桌面关闭后可从已有会话继续任务。

会话使用原生单写者锁。由另一进程写入的会话会返回占用信息，恢复列表记录本进程成功接管的会话。

## Claude 子代理导入

原生迁移入口现在将角色写入 CodeY 专用 `codey-agents` 目录，并转换工具、预加载技能、已有 MCP 服务器引用、记忆、worktree、思考等级和兼容的 hooks。导入文件顶部会列出未支持字段。

Claude 模型名保存在 `codey.model_hint`。可在 CodeY 配置的 `[codey.model_aliases]` 中映射到当前服务提供的真实模型，也可以在派发时显式选择模型。内联 MCP 配置需要先加入父会话。

## 构建与测试

在 `F:\codey\codex-rs` 使用已有 Rust 工具链构建。

```powershell
& F:\cytools\run-cargo.ps1 -CargoArguments @('build', '--locked', '--offline', '--package', 'codex-cli', '--package', 'codey-runtime')
& F:\cytools\run-cargo.ps1 -CargoArguments @('test', '--locked', '--offline', '--package', 'codey-runtime')
```

在 `F:\codey\desktop` 运行 `build-launcher.ps1` 构建启动器和桥接程序。`apply-branding.py` 用于已复制桌面的品牌与菜单补丁，运行前关闭该副本。设置 `CODEY_NATIVE_TEST=1` 后运行 `python -m unittest discover -s . -p "test_native_*.py"` 测试已构建的 Rust 后端和桥接程序。

Rust 依赖缓存已转存到 `D:\CodeYBuildCache\deps`，原构建目录保留文件链接。发布的可执行程序使用静态链接的代码。
