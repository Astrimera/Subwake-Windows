# Subwake 借鉴路线图（来自 `KKKKhazix/agent-autoloop`）

> 本文档记录对 [`KKKKhazix/agent-autoloop`](https://github.com/KKKKhazix/agent-autoloop) 分析后沉淀的 **8 项核心可借鉴设计**，按优先级（P0 / P1 / P2）映射到 Subwake 的 Rust 后端与 Electron 桌面端模块。全部 8 项已实现并通过自动化测试与确定性模拟验证。

---

## P0 — 近期高收益（把「后台托管 + 不打扰 + 关键时刻拍板」闭环做实）

### 1. 结构化决策卡片 + 远端 IM 拍板通道
- **已落地实现**：
  - 升级 `ask_user` 工具与 `approvals` 负载，支持 `mode`（`ask / notice / fyi`）、`title`、`text`、`options[]`、`recommend`、`about`、`dedupe_key`。
  - 新增 `agent_notices` 表（Schema v13）与 `/api/v1/notices`、`POST /api/v1/notices/{id}/ack`，支持 `dedupe_key` 原地更新而不刷屏。
  - 新增 `im_channels` 表与 `backend/src/im_channels.rs`（DPAPI 加密密钥 + 纯 Rust RFC 2104 HMAC-SHA256 + 禁止重定向 SSRF 防护），支持飞书、钉钉、企业微信、Slack、Discord、通用 Webhook 推送；同步增强 QQ 桥接支持结构化选项编号快捷回复（回复 `1`/`2` 直接拍板）与 `notice` 推送。
  - 升级桌面端 `ApprovalCard.tsx`（一键点击选项、推荐标签高亮、标题/关联上下文）并在 `WorkPanel.tsx` 内置通知卡片确认与 IM 渠道管理面板。
- **涉及模块**：
  - `backend/src/im_channels.rs`、`backend/src/tools/definitions.rs`、`backend/src/engine/turn.rs`、`backend/src/store/approvals.rs`、`backend/src/qq_bridge/runtime.rs`
  - `desktop/electron-app/src/components/ApprovalCard.tsx`、`desktop/electron-app/src/components/pages/WorkPanel.tsx`
- **进度**：[x] 已完成

### 2. 动态预约复查（`later`）+ 同事项事件合并（Lane Coalescing）+ 暂停/精准补跑
- **已落地实现**：
  - 新增 Agent 工具 `schedule_followup`（`later`）与 `responsibility_followups` 表，支持按 `delay_minutes` 或 `run_at_ms` 预约一次性复查并主动退出释放算力；SQL 层自动跳过暂停/限流事项防止队头饥饿。
  - 实现**同事项事件合并（Lane Coalescing）**：活跃运行期间新到的定时/Webhook/探针触发合入 `responsibilities.pending_events`，原回合结束后自动合并排空为单次唤醒。
  - 新增精准补跑路由 `POST /api/v1/responsibilities/{id}/runs/{seq}/replay` 与暂停/恢复控制。
  - 扩展 `WorkTrigger` 支持 `webhook`（独立 HMAC-SHA256 / Bearer 鉴权 + 密钥轮换路由）、`http_probe`（零 Token 指纹轮询 + 非 2xx 故障状态感知）与 `command_probe`（关联项目命令输出指纹探测）。
  - 全部定时项目直接路由至顶层主控（`chat_id = "top"`）且默认开启**静默免打扰模式**（回复 `[SILENT]` / `HEARTBEAT_OK` 时自动归档静默记录，不刷屏、不产生未读、不推送 QQ/桌面通知）。
- **涉及模块**：
  - `backend/src/store/responsibilities.rs`、`backend/src/engine/responsibilities.rs`、`backend/src/http/responsibilities.rs`、`backend/src/http/autoloop.rs`
  - `desktop/electron-app/src/components/pages/WorkPanel.tsx`、`desktop/electron-app/src/components/WorkProposalCard.tsx`
- **进度**：[x] 已完成

### 3. 跳数熔断（Hop TTL）+ 唤醒归因审计（`why` / `wakeups`）+ 限流自动挂起（`limitedUntil`）
- **已落地实现**：
  - **跳数熔断（Hop TTL）**：`MAX_WAKEUP_HOPS = 8`，在 `schedule_followup` 与 `delegate_task` 链路严格传递并校验 `runs.hop_count`，超限自动拒绝并写入 `agent_notices` 熔断告警。
  - **唤醒归因审计**：每次 Run 持久化结构化 `runs.wakeup_cause` 与 `runs.silent`，新增 `GET /api/v1/wakeups` 与 `MonitorPage.tsx` 的「唤醒审计」标签页（按 `trigger_rule × cause` 汇总唤醒数、静默数、失败数、最高跳数与总步数 + 因果时间线）。
  - **限流自动挂起与多账号切换**：上游 HTTP 429 解析 `Retry-After` / `resets_at`；ChatGPT 订阅模型优先自动切换备用账号（`try_failover_chatgpt_account`），无备用账号时自动挂起定时调度至 `responsibilities.limited_until`。
- **涉及模块**：
  - `backend/src/store/runs.rs`、`backend/src/store/tasks.rs`、`backend/src/store/responsibilities.rs`、`backend/src/provider/mod.rs`、`backend/src/provider/chatgpt.rs`
  - `desktop/electron-app/src/components/pages/MonitorPage.tsx`
- **进度**：[x] 已完成

---

## P1 — 中期增强（安全边界、易用性与编排可靠性）

### 4. 指令与数据硬分离（抗提示注入）
- **已落地实现**：
  - 新增 `backend/src/untrusted.rs`：将 GitHub、HTTP 探针、命令探针、Webhook 与合并事件载荷统一落盘为 `<data_dir>/untrusted/` 下只读文件，并包裹在 `<untrusted_external_data>` 安全围栏中；对载荷内大小写/空格变体闭合标签执行全面中和防逃逸。
  - 路由目标、关联项目路径、绑定凭据键名与权限天花板完全由本地 `responsibilities` / `projects` 锁定。
- **涉及模块**：
  - `backend/src/untrusted.rs`、`backend/src/store/responsibilities.rs`、`backend/src/engine/responsibilities.rs`
- **进度**：[x] 已完成

### 5. 开箱即用的场景模板（Recipes）与互动试跑
- **已落地实现**：
  - 在 `desktop/electron-app/src/lib/workRecipes.ts` 内置 6 套默认静默安全的高频场景配方（GitHub 主干回归巡检、HTTP 接口健康静默探针、工作日晨间简报、课程/平台公告截止提醒、本地项目命令探针、Webhook 告警研判）。
  - 新增 `POST /api/v1/responsibilities/{id}/trial`（`cause = "trial"`）与 `WorkPanel.tsx` 一键「试跑」入口。试跑使用实际模型，耗时取决于执行内容。
- **涉及模块**：
  - `desktop/electron-app/src/lib/workRecipes.ts`、`desktop/electron-app/src/components/pages/WorkPanel.tsx`、`backend/src/http/responsibilities.rs`
- **进度**：[x] 已完成

### 6. 外部 CLI / ACP Agent 作为可选 Worker + 无副作用回执修复
- **已落地实现**：
  - 新增 `backend/src/acp.rs`、`acp_workers` / `acp_sessions` 表与 `/api/v1/acp-workers` 接口：支持自动探测本机 `claude / codex / gemini / opencode` CLI，并通过标准 ACP JSON-RPC 2.0 stdio 协议执行任务，严格贯彻 `session/load` 优先续跑纪律与超时强制子进程回收。
  - 在 `backend/src/engine/turn.rs` 实现无工具（`tools: &[]`）纯文本回执重写修复 `repair_receipt_text_only`，避免因结构化格式瑕疵重跑副作用工具。
- **涉及模块**：
  - `backend/src/acp.rs`、`backend/src/http/autoloop.rs`、`backend/src/engine/turn.rs`
- **进度**：[x] 已完成

### 7. 可信审查账本（Finding Ledger）强化 2 轮 Review 门禁
- **已落地实现**：
  - 新增 `backend/src/store/findings.rs`、`review_findings` 表、`tasks.verified_commit` 与 `GET /api/v1/tasks/{id}/findings`。
  - 升级 `orchestration.rs` 审查契约与 `store/task_review.rs`：`code_review` 自动解析持久化 `[F-XX][blocking|major|minor]`；`review_task` 机械拦截未通过 `处理：F-XX ...` 核销的阻断项，并在 Git 仓库中校验存在新提交（禁止同 Commit 洗白）；`MonitorPage.tsx` 展示审查发现账本与 `HEAD` SHA。
- **涉及模块**：
  - `backend/src/store/findings.rs`、`backend/src/store/task_review.rs`、`backend/src/orchestration.rs`、`desktop/electron-app/src/components/pages/MonitorPage.tsx`
- **进度**：[x] 已完成

---

## P2 — 长期工程底座

### 8. 确定性模拟测试（Deterministic Simulation Testing）+ 状态机单一真相文档
- **已落地实现**：
  - 新增 `backend/src/store/simulation.rs`：内置无外部依赖的 SplitMix64 确定性随机数生成器与虚拟单调时钟，在 8 组固定种子下并发交错测试定时调度、事件合并、动态复查、Hop TTL 熔断、静默抑制、429 限流挂起、暂停/恢复与数据库崩溃重启，持续断言 SQLite 完整性与全部核心不变量。
  - 编写并维护单一真相文档 [`docs/state-machines.md`](./state-machines.md)，沉淀全部状态转移图、权威写入者与回归测试对照矩阵。
- **涉及模块**：
  - `backend/src/store/simulation.rs`、`backend/tests/autoloop_features.rs`、`docs/state-machines.md`
- **进度**：[x] 已完成
