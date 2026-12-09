# CodeY 项目报告

报告日期为 2026 年 11 月 14 日。源码与运行状态核对时间为北京时间 14 时 46 分。项目目录为 `F:\codey`。

本报告面向项目所有者和后续维护者，依据当前工作区源码、构建产物、只读运行接口，以及本次会话内已经完成的开发和测试记录编写。文中的“已实现”表示存在对应实现，“已验证”会注明验证方法。后续维护建议单独列出验收目标。

## 1. 项目定位与当前阶段

CodeY 基于 Codex 开源核心进行扩展，通过复制桌面包接入自己的 CLI，并增加一个常驻协调代理。用户可以向协调代理持续发送目标、补充要求或查询进度，协调代理负责选择执行代理的模型和思考等级、安排任务、接收结果和组织验收。

目前的实现由三个部分组成。

| 部分 | 当前职责 | 维护方式 |
| --- | --- | --- |
| Codex 核心 fork | 原生会话、模型请求、工具执行、代理树、权限、任务与回执扩展 | 修改 Rust 源码并编译 |
| 桌面接入层 | 应用品牌、CLI 绑定、原生输入栏与消息列表复用、CodeY 独立侧栏 | C# 启动器、JavaScript 适配和 ASAR 重建 |
| 常驻协调服务 | 消息持久化、按会话投递、代理通知、历史对话路由、界面状态 | Python 服务与 SQLite |

当前可以定位为具有关键回归验证的本地开发版本。核心功能已经贯通，桌面适配仍依赖特定版本的私有组件，长期运行、完整交互验收和发布流程还需要继续工程化。

### 1.1 原始目标与对应实现

| 原始目标 | 当前对应实现 | 实际边界 |
| --- | --- | --- |
| 自行接管 Codex 核心 | 本地 `codey/main` 分支及 Rust 扩展 | 主要 CodeY 改动仍在工作区中 |
| 主代理选择执行模型与思考等级 | 派发参数、角色设置、运行中模型切换工具 | 可选值受提供方目录和模型能力约束 |
| 减少卡住后只能重启的情况 | 输入写入线程、心跳恢复、按会话投递、后台目录刷新、停滞提示 | 单个请求恢复继续使用原生重试机制 |
| 保留原生插件、技能和 MCP | 沿用原生加载、认证、配置与工具链 | 尚未建立覆盖所有插件版本的兼容矩阵 |
| 类似联系人聊天的协调体验 | Your Codey、常驻协调服务、执行代理及任务面板 | 协调代理的回复质量和时延仍受模型影响 |
| 搜索和续接任意历史对话 | 项目搜索、全文搜索、读取、普通用户输入投递、发送时指定模型 | 目标会话写入权和后端可达性会影响发送 |
| 独立管理 CodeY 会话 | 左侧彩色入口及 Pinned、Recent、Projects | 桌面逐项点击验收仍有未完成项 |

项目使用说明和角色示例见 [CODEY.md](F:/codey/CODEY.md)。该文件保留了部分早期界面说明，本报告补充当前独立侧栏和最近一轮稳定性改造。

## 2. 版本、源码和交付物

### 2.1 源码快照

| 项目 | 核对结果 |
| --- | --- |
| 当前分支 | `codey/main` |
| HEAD | `95dcd1e8378021080bf380e42587ef891f611897` |
| HEAD 提交说明 | `Fix Unicode caseless matching in thread search (#60759)` |
| 已登记远端 | `upstream`，指向 `https://github.com/openai/codex.git` |
| Rust workspace 版本 | `0.167.0-codey.1` |
| Rust workspace 成员 | 168 个 |
| 仓库指定 Rust 工具链 | `1.95.0` |
| 核对时已跟踪文件改动 | 59 个文件，新增 1,943 行、删除 410 行 |
| 核对时未跟踪条目 | 7 个顶层状态条目，包含 `desktop/` 和新增 Rust 文件 |

Git 的行数统计只覆盖已跟踪文件的工作区差异。新增的桌面源码和 Rust 文件需要另外计入评审范围。HEAD 本身不足以重现当前 CodeY，因为这些工作区改动尚未形成完整的 CodeY 提交序列。

本地核心仓库的 `LICENSE` 标识为 Apache License 2.0。本报告对开源核心和复制桌面包分别记录来源，桌面包的分发许可未在本次报告中完成审阅。[版本定义](F:/codey/codex-rs/Cargo.toml:174) · [工具链](F:/codey/codex-rs/rust-toolchain.toml) · [核心许可证](F:/codey/LICENSE)

### 2.2 当前主要产物

| 产物 | 大小 | 用途 |
| --- | --- | --- |
| `F:\codey\CodeY.exe` | 53,248 字节 | 用户启动入口 |
| `F:\codey\desktop\CodeYBackend.exe` | 52,736 字节 | 标准输入输出桥接及监督器入口 |
| `F:\codey\desktop\app\CodeY.exe` | 4,499,456 字节 | 品牌化桌面启动程序 |
| `F:\codey\desktop\app\resources\app.asar` | 766,839,749 字节 | 桌面 JavaScript、资源与集成补丁 |
| `F:\codey\codex-rs\target\debug\codex.exe` | 387,758,080 字节 | 当前原生 CLI 与 app-server |
| `codex-code-mode-host.exe` | 112,643,584 字节 | Code Mode 执行宿主 |
| `codex-command-runner.exe` | 25,500,160 字节 | Windows 命令执行辅助程序 |
| `codex-windows-sandbox-setup.exe` | 39,042,048 字节 | Windows 沙箱设置辅助程序 |

后三个辅助程序位于 `F:\codey\codex-rs\target\debug`。桌面包最近修改时间为 2026 年 11 月 14 日 13 时 05 分，CLI 最近构建时间为当天 12 时 23 分。当前启动链直接引用 `target\debug`，后续发布需要建立稳定的产物目录和版本清单。

## 3. 总体架构

```mermaid
flowchart TD
    U[用户] --> L[CodeY.exe 启动器]
    L --> D[复制并适配的桌面包]
    L --> CS[CoordinatorService.Ensure]
    D --> NC[原生 Codex 会话界面]
    NC --> B[CodeYBackend.exe]
    B --> S1[原生会话 Supervisor]
    S1 --> R1[Codex app-server]
    D --> CY[CodeY 侧栏和协调聊天]
    CY --> IPC[受限 Electron IPC]
    IPC --> C[常驻 Coordinator 服务]
    CS --> C
    C --> DB[(coordinator.sqlite3)]
    C --> S2[协调服务 Supervisor]
    S2 --> R2[Codex app-server]
    R2 --> A[原生执行代理]
    A --> T[任务表与执行回执]
    R1 --> P[模型提供方和原生工具链]
    R2 --> P
    C --> H[历史对话路由]
    H --> R1
    H --> R2
```

### 3.1 启动过程

根目录启动器先检查桌面程序、CLI、Code Mode 宿主和桥接程序，再确认常驻协调服务可用。随后启动桌面程序，指定独立的桌面 profile，并通过 `CODEX_CLI_PATH` 将原生桌面会话接到 `CodeYBackend.exe`。

桥接程序在收到 app-server 启动参数时运行 Python Supervisor，其他调用继续转发给原生 CLI。它还为 CodeY 后端启用 MultiAgentV2 和推理步骤之间的模型切换。

协调服务采用独立运行目录和进程，由本地健康接口与文件锁协助管理生命周期。桌面关闭后，常驻协调服务可以继续保留和处理工作。[启动器](F:/codey/desktop/Launcher.cs:9) · [桥接程序](F:/codey/desktop/Backend.cs:37) · [协调服务启动](F:/codey/desktop/CoordinatorService.cs:39)

### 3.2 核心、协调层和界面的分工

Rust 核心负责模型请求、原生会话语义、执行权限、工具与代理关系。Python 协调层负责持久消息投递、恢复调度和供界面消费的状态。桌面适配层将这些数据绑定到原生组件，并提供受限的本地操作入口。

这一分工让 CodeY 可以复用已有插件和执行能力，同时独立迭代协调体验。维护时需要同时检查三层之间的协议、状态和组件契约。

## 4. 源码结构与职责

| 路径 | 职责 |
| --- | --- |
| [codex-rs](F:/codey/codex-rs/Cargo.toml) | Rust workspace，包含继承的 Codex 核心及 CodeY 扩展 |
| [config/src/codey.rs](F:/codey/codex-rs/config/src/codey.rs) | CodeY 角色配置、工具约束、技能、MCP、记忆、隔离和模型别名 |
| [core/src/agent/codey.rs](F:/codey/codex-rs/core/src/agent/codey.rs) | 角色能力约束、角色记忆和运行时状态支持 |
| [core/src/agent/task_board.rs](F:/codey/codex-rs/core/src/agent/task_board.rs) | 任务依赖、领取、租约、验收、完成和恢复 |
| [multi_agents_v2/codey.rs](F:/codey/codex-rs/core/src/tools/handlers/multi_agents_v2/codey.rs) | CodeY 扩展工具实现 |
| [multi_agents_v2/history.rs](F:/codey/codex-rs/core/src/tools/handlers/multi_agents_v2/history.rs) | 模型调用历史搜索、读取和发送的本地桥接 |
| [session/turn.rs](F:/codey/codex-rs/core/src/session/turn.rs:3529) | 模型响应事件处理及后台模型目录更新 |
| [desktop/coordinator.py](F:/codey/desktop/coordinator.py) | 协调会话、消息收件箱、事件消费、投递和界面快照 |
| [desktop/runtime_supervisor.py](F:/codey/desktop/runtime_supervisor.py) | 子进程、协议、心跳、恢复、本地 HTTP 接口和状态采集 |
| [desktop/history.py](F:/codey/desktop/history.py) | 按项目及正文检索、后端归属发现和历史消息发送 |
| [desktop/native_input.py](F:/codey/desktop/native_input.py) | 原生输入上下文打包、结构化 RPC 错误和消息回执匹配 |
| [desktop/codey-dot.js](F:/codey/desktop/codey-dot.js) | 原生消息列表和输入栏绑定、独立侧栏、历史对话面板 |
| [desktop/coordinator-bridge.js](F:/codey/desktop/coordinator-bridge.js) | Electron 主进程 IPC 白名单与本地请求转发 |
| [desktop/apply-branding.py](F:/codey/desktop/apply-branding.py) | ASAR 重建、组件补丁、图标、托盘标识和包完整性元数据 |
| [desktop/agents](F:/codey/desktop/agents/codey_worker.toml) | 随项目提供的执行和审查角色 |

`codex-cli`、`sdk`、`docs` 等目录继续保留上游结构。当前主要定制集中在 Rust 的代理与执行链，以及新增的 `desktop` 目录。

## 5. 已实现的产品能力

### 5.1 常驻协调代理

用户通过 Your Codey 提交目标，协调代理可以调用原生代理工具准备任务、选择模型、派发执行、跟踪结果和验收产物。执行期间继续发送的用户消息会进入持久收件箱，并根据当前回合状态使用 `turn/start` 或 `turn/steer` 投递。

协调提示词要求模型在较长分析或工具工作前简短确认，并在派发后结束当前对话回合。界面还独立显示消息接收、等待时长、执行、等待代理和重试状态。模型是否按提示及时产生自然语言确认，仍受模型行为影响。[协调提示词](F:/codey/desktop/coordinator_prompt.md) · [投递实现](F:/codey/desktop/coordinator.py:606)

### 5.2 模型选择与运行中切换

派发代理时可以指定模型和思考等级，也可以使用角色默认设置。`set_agent_model` 支持调整代理树内代理的模型设置。桌面输入栏保留原生模型选择器，协调服务通过原生线程设置及当前回合设置入口应用变更。

运行中的切换作用于后续推理步骤。已经发出的推理请求继续使用该请求捕获的配置。模型目录来自当前提供方，界面模型清单、实际账户权限和服务端上下文能力需要分别核对。[工具处理](F:/codey/codex-rs/core/src/tools/handlers/multi_agents_v2/codey.rs) · [协调设置](F:/codey/desktop/coordinator.py:247)

### 5.3 执行代理、角色与上下文

支持完整上下文、新上下文和摘要上下文三种继承方式。摘要模式通过 `context_summary` 传递任务所需背景。角色文件可以定义工具白名单、禁用工具、预加载技能、继承的 MCP 服务器范围、角色记忆和 worktree 隔离。

随项目提供的 `codey_worker` 默认使用摘要上下文和独立 Git worktree。`codey_reviewer` 默认禁用 `apply_patch`、`spawn_agent` 和 `run_skill`。角色层的工具限制需要与原生权限配置结合使用，操作系统层面的文件访问约束由沙箱与权限 profile 执行。[角色配置](F:/codey/codex-rs/config/src/codey.rs) · [执行角色](F:/codey/desktop/agents/codey_worker.toml) · [审查角色](F:/codey/desktop/agents/codey_reviewer.toml)

### 5.4 共享任务与验收

任务表支持创建依赖、领取任务、领取下一个可执行任务、验证、完成、失败、释放、恢复和取消。领取后保存租约，后续操作需携带相应任务与租约信息。

验收会核对原生命令执行器产生的成功回执，并记录产物路径、大小和 SHA-1。产物预览会再次检查文件摘要，文件在验收后变化时要求重新验证。当前文本预览上限为 5 MiB。

这些机制提供可追踪的执行证据。业务正确性的覆盖程度仍取决于任务约束、检查命令、测试质量和人工审查。[任务表](F:/codey/codex-rs/core/src/agent/task_board.rs:148) · [产物预览](F:/codey/desktop/coordinator.py:407)

### 5.5 技能、插件、MCP 和角色导入

CodeY 沿用原生技能、插件、MCP、认证与配置加载链。`run_skill` 可以将已安装技能预加载到执行代理。子角色的工具权限受父角色范围约束，指定 MCP 服务器时使用父会话已经配置的服务器引用。

Claude 子代理导入可以转换角色描述、工具限制、技能、MCP 引用、记忆、worktree、思考等级和部分 hooks。Claude 模型名通过别名配置映射到当前提供方模型。导入器会记录未支持字段。

当前证据支持加载链与相关扩展功能已经接通。各插件的桌面依赖、版本、认证流程和交互行为仍需要独立验收。[角色能力实现](F:/codey/codex-rs/core/src/agent/codey.rs) · [迁移实现](F:/codey/codex-rs/external-agent-migration/src/subagents.rs)

### 5.6 历史对话搜索与发送

支持按项目名、项目目录、标题或消息正文查找历史对话，也支持归档筛选、翻页和读取更早回合。标题和目录匹配先返回，正文检索由后台任务补充。

发送使用目标对话的普通用户输入入口，保留输入文本和原生富输入，并允许指定模型、思考等级及部分原生发送选项。后端会发现实际持有会话的 CodeY 进程，并遵循原生单写者约束。

| 工具 | 作用 |
| --- | --- |
| `codey.search_threads` | 按项目、标题或正文检索 |
| `codey.read_thread` | 读取指定历史对话 |
| `codey.send_to_thread` | 向指定对话发送用户输入并获取回执 |

历史工具通过 `CODEY_HISTORY_CONNECTION_FILE` 连接本地服务，直接使用独立 CLI 时需要提供相应后端上下文。[历史服务](F:/codey/desktop/history.py) · [Rust 桥接](F:/codey/codex-rs/core/src/tools/handlers/multi_agents_v2/history.rs)

### 5.7 独立会话侧栏

左侧应用导航增加彩色 CodeY 入口，展开后提供三个分组。

| 分组 | 当前行为 |
| --- | --- |
| Pinned | 显示置顶的 CodeY 协调会话 |
| Recent | 按最近用户消息时间排列未置顶会话 |
| Projects | 按规范化项目目录组织会话 |

支持搜索标题和目录、创建新对话、选择已有会话、置顶、取消置顶及重命名。分组、导航行和菜单使用原生组件，折叠状态保存在桌面 profile 的本地存储中，置顶和名称保存在协调数据库中。

最近排序已补充旧数据迁移，已有会话依据历史用户消息补齐更新时间。会话切换会恢复保存的模型设置，并通过原生草稿设置接口初始化输入栏。[侧栏与分组](F:/codey/desktop/codey-dot.js:98) · [原生输入栏绑定](F:/codey/desktop/codey-dot.js:233)

## 6. 消息投递与状态一致性

### 6.1 协调聊天发送过程

1. 原生输入栏序列化文本、附件、上下文、模型和权限选择。
2. Electron IPC 校验来源和操作路径，再转发到本地协调服务。
3. 协调服务使用消息 UUID 写入 `inbox` 和用户消息记录。
4. 对应会话的投递任务读取当前原生线程状态。
5. 空闲线程使用 `turn/start`，执行中的线程使用 `turn/steer`。
6. 成功响应更新送达状态。原生流式事件持续更新消息和代理状态。
7. 前端通过会话版本和状态令牌取得增量，并合并到已有聊天数据。

同一会话的投递通过会话锁保持顺序。不同会话使用投递线程池，事件消费线程持续处理状态和文字更新。[消息入库](F:/codey/desktop/coordinator.py:196) · [会话投递调度](F:/codey/desktop/coordinator.py:578)

### 6.2 明确失败与待确认

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> dispatching
    dispatching --> delivered: 收到成功回执
    dispatching --> error: 收到明确拒绝
    dispatching --> uncertain: 超时或连接丢失
    error --> queued: 用户重试
    uncertain --> delivered: 找到原生消息回执
    uncertain --> uncertain: 当前证据仍不足
```

协调收件箱使用 `error` 表示明确失败，对应聊天消息显示为 `failed`。历史发送账本使用 `failed`。明确失败可以保留消息 ID 重试，`uncertain` 则先核对历史回执。

当前设计提供持久化、身份一致性检查和回执核对。在原生后端无法提供确定接收结果时，待确认状态可能持续存在。后续可以增加专门的消息回执查询接口，以减少整段历史核对成本。[输入与回执公共逻辑](F:/codey/desktop/native_input.py) · [历史发送账本](F:/codey/desktop/history.py:252)

## 7. 数据与状态存储

### 7.1 协调数据库

`F:\codey\desktop\coordinator-runtime\coordinator.sqlite3` 使用 SQLite WAL。

| 表 | 主要内容 |
| --- | --- |
| `sessions` | 会话名称、目录、原生线程、模型、思考等级、状态、置顶与更新时间 |
| `inbox` | 持久消息、投递状态、运行代次、错误及原生输入上下文 |
| `messages` | 用户、主代理和执行代理消息，包含流式状态及更新版本 |
| `agents` | 会话内原生代理关系和状态记录 |
| `requests` | 原生审批、补充问题及其解决状态 |
| `events` | 派发、完成、错误和其他执行记录 |

索引覆盖会话消息时间、消息更新版本、可见事件、投递状态和未解决请求。新版本将高频通用更新保留为内存版本变化，减少逐片段写入通用事件。

### 7.2 其他运行目录

| 路径 | 内容 |
| --- | --- |
| `F:\codey\desktop\profile` | 桌面窗口状态、草稿和其他 profile 数据 |
| `F:\codey\desktop\runtime` | 原生桌面后端运行数据 |
| `F:\codey\desktop\coordinator-runtime` | 常驻协调服务、数据库、连接信息与日志 |
| `F:\codey\desktop\runtime-connections` | 本机后端连接登记 |
| `F:\codey\desktop\branding-backup` | 原桌面包、品牌化备份和升级前数据库备份 |
| 原生 `CODEX_HOME` | 配置、认证、技能、插件及原生会话数据 |

启动器为桌面指定独立 profile。CLI 继续继承进程环境中的 `CODEX_HOME`，默认配置和原生会话目录因此可能与原 Codex 共用。这个共享关系支撑原生能力复用，也需要在备份和配置变更时明确记录。[启动环境](F:/codey/desktop/Launcher.cs:38)

### 7.3 核对时的运行快照

| 指标 | 2026 年 11 月 14 日 14 时 46 分的观察值 |
| --- | --- |
| 协调服务 | `running` |
| 当前服务进程内重启次数 | 0 |
| 当前服务错误字段 | 空 |
| 原生已加载线程 | 14 |
| 当前提供方模型目录条目 | 8 |
| 协调会话 | 4 |
| 持久消息记录 | 686 |
| 累计代理记录 | 41 |
| 执行事件记录 | 216,148 |
| 未解决审批或问题记录 | 0 |
| 用户消息投递记录 | 45 条已送达、1 条明确失败 |
| 执行代理通知 | 142 条已送达 |

这些数量是单次运行快照。累计记录、当前加载线程和实时执行并发分别由不同状态描述。服务进程内重启次数会随进程重建重新计数。

仍保留的历史失败消息可以通过重试入口处理。本次报告只读取这些记录。旧版累计的通用 `update` 事件仍保存在数据库中，后续需要设计保留与归档策略。

## 8. 最近一轮稳定性改造

| 问题 | 原因或复现条件 | 当前处理 |
| --- | --- | --- |
| 模型输出被目录请求拖住 | `ModelsEtag` 事件处理同步等待目录刷新 | 每个会话使用后台刷新任务，合并最新 etag，设置刷新期限及间隔 |
| 单个 RPC 拖住其他会话 | 投递与事件消费共用串行循环 | 按会话投递，使用 8 个投递工作线程，独立消费事件 |
| 执行代理完成后迟迟未反馈 | 主回合活动时跳过 worker 通知 | 活动回合允许通过原生 steering 接收完成通知 |
| 带附件消息被后端拒绝 | 额外上下文名称含大写字母和空格 | 公共打包逻辑生成符合原生协议的名称 |
| 明确拒绝长期显示待确认 | 传输失败和原生拒绝共用错误类型 | 引入 `RpcError`，保留原生错误码并区分失败状态 |
| 旧消息失败后仍显示排队 | 收件箱与聊天消息状态未同步 | 同步失败状态，并提供明确失败消息重试入口 |
| 提问取消后仍等待用户 | 缺少原生请求结束和回合终结清理 | 响应 `serverRequest/resolved`，回合结束清理请求 |
| 中断后回复仍显示流式进行 | 只更新会话终态，消息未收尾 | 同步结束相应流式消息 |
| 网络恢复后旧错误仍压住动画 | 轮询错误与操作错误共用状态 | 分开维护并在轮询成功后清除连接错误 |
| 不清楚模型在等待什么 | 通用阶段标签缺少时长和重试信息 | 显示等待时长、静默停滞及连接重试 |
| 查询让停滞检测失真 | 历史读取被计作模型进度 | 单独记录流式进度时间，过滤旧回合重试事件 |
| 频繁传输整段聊天和静态元数据 | 全量快照与高频通用事件 | 消息增量、元数据指纹、有限状态令牌缓存和批处理 |
| 切换会话可能覆盖模型 | 原生新对话设置自动回写 | 恢复保存的会话模型，并跳过初始化回写 |
| 新侧栏切入时渲染异常 | 打包函数内局部变量与模块 require 名称冲突 | 绑定正确模块入口，并增加局部错误边界 |

故障定位阶段曾记录到一条用户消息等待 9 分 4 秒才出现文字回复。对应时间线包含模型推理记录和 SSE 空闲超时重试。当前修复分别处理目录阻塞、调度阻塞和界面可观测性，尚未建立覆盖真实提供方的首字延迟统计。[后台目录刷新](F:/codey/codex-rs/core/src/session/turn.rs:3529) · [事件消费](F:/codey/desktop/coordinator.py:712) · [状态采集](F:/codey/desktop/runtime_supervisor.py:233)

## 9. 可靠性参数与性能结果

### 9.1 主要参数

| 参数 | 当前值 | 含义 |
| --- | --- | --- |
| 后端心跳间隔 | 15 秒 | 检查拥有的 app-server 是否响应 |
| 心跳响应期限 | 45 秒 | 协议无响应时进入进程恢复 |
| 普通内部 RPC 默认等待 | 30 秒 | 单次 RPC 等待期限 |
| 后端写入队列 | 64 条 | 将管道写入移到独立线程 |
| 会话投递线程池 | 8 个工作线程 | 并行处理不同会话的投递 |
| 事件批处理窗口 | 50 毫秒，单批最多 1,000 条 | 降低频繁事务和刷新负担 |
| 模型静默停滞提示 | 60 秒 | 当前模型阶段持续缺少进度时显示 |
| 原生流空闲默认期限 | 300 秒 | 提供方可覆盖，超时进入原生重试 |
| 模型目录后台刷新期限 | 30 秒 | 限制单次后台刷新等待 |
| 状态长轮询上限 | 15 秒 | 无新事件时减少重复请求 |
| 初始聊天窗口 | 最近 500 条消息 | 控制初次快照大小 |
| 可见执行记录 | 最近 40 条非空事件 | 控制状态面板数据量 |
| 元数据指纹缓存 | 最近 64 个状态令牌 | 支持客户端增量比较与失效回退 |
| 正文搜索工作线程 | 2 个 | 与即时标题检索配合 |

投递线程池大小和模型代理执行并发分别受不同层管理。停滞提示用于报告当前等待状态，后续恢复沿用原生请求重试和人工中断入口。[监督参数](F:/codey/desktop/runtime_supervisor.py:33) · [快照协议](F:/codey/desktop/coordinator.py:333)

### 9.2 当前接口抽样

在同一协调会话上读取一次完整状态，再携带其状态令牌请求增量，取得以下结果。

| 样本 | 字节数 |
| --- | --- |
| 完整状态 | 466,488 |
| 没有新增消息的增量 | 469 |

该空增量样本减少约 99.90% 的响应字节，未重复携带模型、任务、代理和事件元数据。文字、任务或元数据变化时，响应会包含相应变化内容。

这项测量描述本机接口响应体积。当前没有据此计算模型首字延迟、推理速度、桌面峰值内存或完整任务吞吐量。

## 10. 测试与验证证据

### 10.1 Python 测试

最近一轮完整开发验证运行了 61 项 Python 测试并通过。后续快照协议调整又完成了对应协调器回归验证。本轮编写报告时核对了当前测试定义和已部署接口，没有重新触发完整测试集。

| 测试文件 | 当前测试方法数 | 主要覆盖 |
| --- | --- | --- |
| `test_coordinator.py` | 21 | 持久投递、执行中纠正、通知、跨会话隔离、状态清理、增量、重试、侧栏和旧数据迁移 |
| `test_history.py` | 16 | 项目与正文检索、翻页、富输入、归属路由和送达核对 |
| `test_runtime_supervisor.py` | 17 | 协议转发、进程退出、心跳超时、满管道、恢复及真实进度时间 |
| `test_native_coordinator.py` | 2 | 原生并行代理、执行回执、附件协议、目录阻塞和 SSE 重试 |
| `test_native_history.py` | 1 | 原生跨后端历史搜索和带模型覆盖的发送 |
| `test_native_runtime.py` | 4 | CLI 命名空间、权限继承、桥接、小消息刷新、worktree 与运行中模型设置 |
| 合计 | 61 | 54 项基础测试和 7 项启用原生后端的集成测试 |

原生集成测试使用真实编译的 app-server 和本地脚本模型服务，可以验证协议与执行链。真实外部提供方的质量、限流和网络时延需要另外测量。[原生协调测试](F:/codey/desktop/test_native_coordinator.py) · [原生历史测试](F:/codey/desktop/test_native_history.py) · [原生运行时测试](F:/codey/desktop/test_native_runtime.py)

### 10.2 界面与构建

13 项 JavaScript 界面测试通过，覆盖导航分类、会话分组、原生组件复用、项目选择、模型恢复、增量合并、等待状态和 IPC 白名单。CLI 已成功构建，修改的 Rust 文件完成格式检查。整个 Rust workspace 的全量测试未在最近一轮全部运行。

桌面实际显示过彩色 CodeY 导航入口、三个会话分组、原生聊天内容和任务面板。逐项点击验收受到桌面控制工具连接与窗口定位故障影响，置顶、重命名和连续切换仍需要补充稳定的桌面端验收记录。语音入口已复用，录制与实时语音通话尚需单独验证。[界面测试](F:/codey/desktop/test_dot_integration.js)

## 11. 权限、数据与执行边界

本地控制服务监听回环地址，通过随机令牌鉴权。写操作检查 Origin，Electron IPC 检查主 frame 和 `app:` 来源，并限制可调用路径。历史后端路由绕过系统代理，连接信息保持在本机文件中。

连接文件中的鉴权数据应在报告、截图和外发日志中使用 `<TOKEN>` 等占位符。运行目录已由 `.gitignore` 排除，当前核对确认桌面包、profile、日志和协调数据库均命中忽略规则。[IPC 校验](F:/codey/desktop/coordinator-bridge.js:11) · [忽略规则](F:/codey/.gitignore:11)

子代理沿用原生权限和沙箱配置，嵌套 CLI 透传当前权限快照。角色工具过滤、MCP 范围和父角色约束共同限制可用能力。审查角色仍需配置合适的执行权限，因为仅禁用若干编辑工具无法覆盖所有文件写入途径。[权限快照透传](F:/codey/codex-rs/core/src/tools/runtimes/mod.rs:348) · [原生配置接入](F:/codey/codex-rs/app-server/src/request_processors/thread_processor.rs:333)

执行代理结果和历史文本按任务数据处理。自动恢复会要求先检查持久任务、原生历史和执行回执，再决定是否重试有副作用的操作。该恢复过程仍需要用重复消息、半完成工具和进程退出等场景持续验证。

## 12. 桌面打包与构建维护

### 12.1 当前桌面适配方式

适配脚本针对桌面版本 `26.1103.7773.0`。它从保存的原包重建 ASAR，检查关键补丁锚点，修改品牌和组件接入，重算受影响成员及 ASAR 头摘要，并更新启动程序中的对应完整性元数据。

桌面部分依赖原生模块 ID、分块结构和私有组件属性。升级桌面包时需要重新核对补丁锚点、模块绑定、输入栏序列化和侧栏行为。[打包实现](F:/codey/desktop/apply-branding.py:48)

### 12.2 已复核的包完整性差异

本轮对以下随包原生模块进行了只读摘要比较。

```text
node_modules/@worklouder/device-kit-oai/node_modules/@serialport/
bindings-cpp/build/Release/bindings.node
```

该成员位于 `app.asar.unpacked`。ASAR 元数据包含其 SHA-256 声明，当前实际文件摘要与声明不一致。差异来源尚未完成独立核验，需要结合原包、安装后处理和签名记录解释。当前应用运行情况和已完成回归测试不能替代这项包级核验。

### 12.3 构建命令

当前机器使用已有工具链包装脚本构建核心。

```powershell
Set-Location F:\codey\codex-rs
& F:\cytools\run-cargo.ps1 build --locked --package codex-cli --bin codex
```

需要匹配 Windows 辅助程序时使用对应包。

```powershell
& F:\cytools\run-cargo.ps1 build --locked --package codex-windows-sandbox `
  --bin codex-windows-sandbox-setup --bin codex-command-runner
```

启动器和桥接程序由 .NET Framework 编译器构建。桌面包重建前需要协调 CodeY 桌面进程的退出与任务恢复。

```powershell
Set-Location F:\codey\desktop
.\build-launcher.ps1
python .\apply-branding.py
```

开发验证命令如下。

```powershell
Set-Location F:\codey
$env:CODEY_NATIVE_TEST = '1'
python -m unittest discover -s desktop -p 'test_*.py'
node --test desktop/test_dot_integration.js
```

当前构建依赖本机 `F:\cytools`、MSVC、Windows SDK 和缓存布局，`D:\CodeYBuildCache\deps` 目录也实际存在。将项目移到其他机器时需要重新建立工具链和产物路径。

## 13. 维护风险与尚未完成的验证

| 项目 | 当前依据 | 后续验收目标 |
| --- | --- | --- |
| 源码可重现性 | 59 个已跟踪文件改动及新增源码仍处于工作区 | 建立 CodeY 提交、版本标签和对应产物清单 |
| 桌面版本耦合 | 使用私有模块 ID 和精确补丁锚点 | 每个支持版本都有打包及交互回归记录 |
| 随包原生模块完整性 | 一个 unpacked 模块的实际摘要与声明不一致 | 核对原包及后处理来源，形成可审计的解释或修复 |
| 完整桌面交互覆盖 | 侧栏已显示，部分逐项点击验收未完成 | 覆盖搜索、置顶、重命名、切换、新会话、项目与模型恢复 |
| 待确认投递 | 缺少确定回执时继续保留 `uncertain` | 增加可查询回执和恢复策略，测试重复提交与进程切换 |
| 长期数据库增长 | 旧版通用事件仍大量保留 | 制定保留期、归档与迁移回归方案 |
| 事件压力 | 入站事件使用内存队列，已有过滤与批处理 | 压测多会话、多代理、长输出和消费者变慢的情况 |
| 真实模型时延 | 当前只有故障时间线和本地协议测试 | 记录按模型、思考等级和请求阶段划分的时延指标 |
| 插件兼容 | 原生加载链保留，插件组合未逐项覆盖 | 建立技能、MCP、桌面组件与插件版本兼容矩阵 |
| 发布产物布局 | 启动链引用 debug 构建目录和机器相关路径 | 形成独立发布目录、匹配辅助程序和回滚流程 |
| 配置共享关系 | UI profile 独立，原生配置可共用 | 明确配置、认证、会话和插件的共享与备份规则 |

## 14. 后续维护路线与验收标准

### 第一阶段，固化可恢复的开发基线

提交现有 CodeY 核心和桌面适配源码，记录上游提交、桌面包版本、补丁版本、CLI 版本及辅助程序摘要。保留当前运行数据备份和可回退桌面包。

验收目标是在新 checkout 中按照明确命令构建出可启动版本，并能够定位每项改动和测试结果。桌面包完整性差异需要在形成发布基线前完成核验。

### 第二阶段，完成桌面交互与数据迁移验收

补齐 Pinned、Recent、Projects 的实际点击验收，覆盖会话切换后的模型和草稿恢复、附件发送、失败重试、审批取消、跨会话并行及重启恢复。对早期数据库保留迁移样本。

验收目标是每项交互都有稳定的复现步骤和结果记录，并在升级后保持会话、消息、置顶和项目关系一致。

### 第三阶段，建立运行质量指标

采集用户消息入库、原生接收、首段可见回复、工具开始、工具结束、代理完成和用户结果反馈等阶段时间。记录模型重试、目录刷新失败、投递待确认及事件队列压力。

验收目标是能够用数据判断延迟来自模型、网络、工具、投递、子代理等待还是界面刷新。模型和思考等级的自动选择策略可以据此增加时延预算与成本约束。

### 第四阶段，降低桌面私有实现耦合

将原生组件绑定集中为版本化适配层，保持协议转换、会话数据和产品行为可独立测试。每次桌面升级先进行锚点与组件契约检查，再进入交互回归。

验收目标是桌面版本变化能够明确暴露兼容差异，局部组件失效能够得到可读错误，并有可恢复的已知工作版本。

### 第五阶段，扩展可持续任务能力

在现有任务表、租约和回执基础上，逐步完善依赖工作流、取消传播、恢复决策和结果验收。继续完善模型路由、摘要上下文和角色复用，依据实际运行指标评估收益。

验收目标是中断和重启后，系统能解释哪些任务完成、哪些需要继续、哪些等待用户，以及哪些操作需要核对后才能重试。
