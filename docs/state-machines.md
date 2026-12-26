# Subwake 核心状态机单一真相文档（Single Source of Truth）

> 本文档定义 Subwake Rust 后端（Schema v13）所有核心状态字段的**权威写入者**、**合法状态转移**、**全局不变量**以及**回归测试覆盖矩阵**。任何修改状态转移的代码变更必须同步更新本文档与对应确定性模拟测试。

---

## 1. `runs.state`（执行回合状态机）

- **权威写入者**：`backend/src/store/runs.rs`、`store/approvals.rs`、`store/supervision.rs`、`store/recovery.rs`
- **排他约束**：SQLite 部分唯一索引 `runs_chat_owner` 保证每个 `chat_id` 最多只有一个处于活跃状态的 `run`（`started_at IS NOT NULL AND awaiting_reports = 0 AND state NOT IN ('succeeded','failed','cancelled')`）。

```mermaid
stateDiagram-v2
    [*] --> queued: submit / responsibility / followup / delegate
    queued --> running: Store::claim (lane slot free)
    queued --> cancelled: request_cancel
    running --> waiting_approval: ask_user(mode="ask") / tool Ask
    running --> waiting_workers: wait_for_task / awaiting_reports
    running --> needs_recovery: crash or uncertain tool
    running --> succeeded: finish_answer (calls empty)
    running --> failed: fail_run (non-uncertain error / 429)
    running --> cancelled: cancel_live
    waiting_approval --> queued: decide / answer
    waiting_approval --> cancelled: cancel_live
    waiting_workers --> queued: report delivered / steer
    needs_recovery --> queued: resolve_recovery (skip / retry)
    needs_recovery --> cancelled: cancel_live
```

### 静默免打扰不变量（`runs.silent`）
- 仅当 `calls.is_empty()`、且 `is_scheduled_wakeup_cause(run.wakeup_cause)` 为真、且回复命中 `[SILENT]` / `HEARTBEAT_OK` / `NO_UPDATE` 时，由 `Store::record_reply` 原子设置 `runs.silent = 1` 与 `responsibility_runs.silent = 1`。
- `Store::messages`、`Store::find_chats`（未读计数）、QQ 桥接 `collect_top_replies` 与桌面端系统通知**一律过滤 `silent = 1` 的回合**；同时 `responsibility_runs.payload_summary` 与 `GET /api/v1/wakeups` 保留可审计记录。

---

## 2. `tasks.state` 与可信审查账本（`review_findings` + `verified_commit`）

- **权威写入者**：`backend/src/store/tasks.rs`、`store/task_review.rs`、`store/findings.rs`

```mermaid
stateDiagram-v2
    [*] --> open: Store::delegate (hop_count + 1 <= 8)
    open --> review: settle_task("review") + parse [F-XX] findings
    open --> failed: settle_task("failed")
    open --> cancelled: cancel
    review --> open: follow_up_task (round <= max_rounds or allow_extra)
    review --> completed: review_task (0 open blocking + fresh Git HEAD + checks/artifacts ok)
```

### 审查门禁不变量
1. `task_kind == code_review` 的回复在 `settle_task("review")` 时自动解析 `- [F-XX][blocking|major|minor] path:line - summary` 并写入 `review_findings`。
2. 若在 Git 仓库中新增了 `blocking` 发现，立即锁定当前 `HEAD` 至 `tasks.verified_commit`。
3. `Store::review_task` 放行前必须同时满足：
   - 所有 `checks` 与 `artifacts` 证据齐备；
   - `open_blocking_findings == 0`（每条阻断项必须通过 `处理：F-XX <resolved|false_positive|deferred> <说明>` 核销）；
   - 若存在已标记 `resolved` 的 `blocking` 项且位于 Git 仓库内，当前 `HEAD` 必须**不同于**记录阻断时的 `verified_commit`（防止同提交洗白）。

---

## 3. `responsibilities` 调度、事件合并（Lane Coalescing）与 `responsibility_followups`

- **权威写入者**：`backend/src/store/responsibilities.rs`、`backend/src/engine/responsibilities.rs`
- **直达主控原则**：新建长期事项固定绑定 `chat_id = "top"`，不再派生独立事项对话；执行时通过 `Item::Notice`（`user_authored = 0`）唤醒顶层主控并携带 `[定时任务提醒]` 与 `[静默免打扰规则]`。

```mermaid
flowchart LR
    T["Trigger (interval / calendar / github / http_probe / command_probe / webhook)"] --> C{"paused or limited_until > now?"}
    C -- Yes --> Skip["跳过并保留冷却窗口"]
    C -- No --> P{"指纹变化 / 到点?"}
    P -- Unchanged --> Baseline["仅更新指纹与 next_at (零 Token)"]
    P -- Changed --> Busy{"该事项已有活跃 Run?"}
    Busy -- Yes --> Coal["写入 pending_events (Lane Coalescing)"]
    Busy -- No --> Stage["untrusted.rs 隔离只读文件 + 防逃逸围栏"]
    Stage --> Submit["submit_to_coordinator (top, hop_count)"]
    Coal --> Drain["活跃 Run 结束后由 drain_coalesced 合并单次唤醒"]
```

### 关键安全与稳定性不变量
1. **同事项互斥（Lane Exclusivity）**：任意时刻同一 `responsibility_id` 最多存在 1 个未结束的 `run`；运行期间新到的定时/Webhook/探针事件全部合入 `pending_events`（上限 32 条）等待合并排空。
2. **跳数熔断（Hop TTL）**：`MAX_WAKEUP_HOPS = 8`。`schedule_followup` 与 `delegate_task` 均严格传递 `hop_count + 1`；超过上限立即拒绝并写入去重 `agent_notices` 熔断告警，禁止自激循环。
3. **限流挂起（`limited_until`）**　普通限流依照服务端给出的重试时间挂起相关定时任务。ChatGPT 套餐达到用量上限时，当前账号还会暂停请求，直到用户主动恢复。Subwake 不会自动切换账号。
4. **防提示注入围栏（Untrusted Boundary）**：所有外部载荷由 `backend/src/untrusted.rs` 写入只读文件并大小写无关中和 `</untrusted_external_data` 闭合标签；本地项目路径、凭据键名与权限天花板永远锁定在本地表配置中。
5. **非阻塞队列防饥饿**：`due_followups` 与 `background_service_needed` 在 SQL 层跳过已暂停/限流事项关联的待触发复查，避免队头阻塞（HOL blocking）。

---

## 4. `approvals` 与 `agent_notices`（人机交互三态）

| 模式 (`ask_user.mode`) | 写入表 | 是否阻塞 Run | 去重机制 | 桌面端与远端 IM 行为 |
| --- | --- | --- | --- | --- |
| `ask`（默认） | `approvals` (`state='pending'`) | **是**（转 `waiting_approval`） | 每次调用独立审批 | 桌面端展示快捷选项与推荐标注；同步推送 QQ（支持回序号 `1`/`2`）与飞书/钉钉/企微/Slack/Discord/Webhook |
| `notice` | `agent_notices` (`kind='notice'`) | **否** | 可选 `dedupe_key` 原地更新 | 桌面端待关注区显示并可一键确认；推送 QQ 与已订阅外部 IM |
| `fyi` | `agent_notices` (`kind='fyi'`) | **否** | 按 `dedupe_key` 原地更新 | 仅首次创建时推送外部 IM，后续同 `dedupe_key` 更新静默刷新不刷屏 |

### ChatGPT 套餐的续接和用量保护

同一对话可以跨多次运行复用一条已认证的 WebSocket。只有账号授权、模型绑定、历史版本和上一轮完整前缀都匹配时，才用上一条回复的 ID 发送增量。退出、切换账号或改变代理时丢弃空闲连接。空闲期间只交换控制帧，最长保留 30 分钟。连接断开后从本地历史恢复，不把回复 ID 带到新连接或 HTTP 请求。

- 服务端在开始生成前明确拒绝旧引用时，客户端在同一连接补发一次完整历史。请求发出后丢失确认时，客户端不自动重发。套餐限额错误按账号暂停。
- 以响应中的 `input_tokens_details.cached_tokens` 统计读取命中。`ws_delta` 只表示发送了增量，`cache_write_tokens` 为零也可能命中。缺失字段按未知处理。
- 同一对话连续续接时，若每轮输入至少 8,192 token，连续 3 次明确回报缓存读写均为零，下一次请求前暂停。每轮达到 32,000 token 时缩短到 2 次。首次请求、变更历史或切换模型不累计，样本间隔超过 30 分钟则重新计数。选择继续会清除相应用量保护样本，工具仍需各自的权限。

---

## 5. 回归与确定性模拟测试对照表

| 风险类别 | 验证测试位置 | 断言不变量 |
| --- | --- | --- |
| 套餐连接复用与用量保护 | `backend/tests/chatgpt_auth.rs`、`backend/src/provider/responses_ws.rs`、`backend/src/store/usage_budget.rs` | 跨运行续接、引用失效仅补发一次、额度用尽不重试、空闲保活、低命中暂停后可继续 |
| 定时直达主控 + `[SILENT]` 零刷屏 | `backend/tests/responsibilities.rs::scheduled_responsibility_silent_reply_suppresses_chat_clutter_and_records_audit` | `top` 消息列表与未读数为 0，`responsibility_runs.silent == true`，`GET /wakeups` 准确统计 |
| 结构化 `ask/notice/fyi` + IM HMAC 签名 | `backend/tests/autoloop_features.rs::structured_ask_user_cards_notices_fyi_and_im_webhook_dispatch` | `dedupe_key` 原地覆盖、`options/recommend` 透传、Webhook `sha256=` 签名校验 |
| Webhook 合并 + 防注入围栏 + 试跑/补跑 + HTTP 503 探针 | `backend/tests/autoloop_features.rs::webhook_coalescing_untrusted_fence_trial_replay_and_http_probe_outage` | 403 鉴权拒绝、`coalesced` 合并排空、大小写闭合标签中和、200→503 唤醒、trial/replay |
| HTTP 429 自动挂起 + Finding Ledger + Git Commit 门禁 | `backend/tests/autoloop_features.rs::rate_limit_auto_suspend_and_review_finding_ledger_gate` | 429 写入 `limited_until`；未核销 `[F-01]` 或未产生新提交均返回 409 |
| 外部 ACP Worker `session/load` 续跑 | `backend/tests/autoloop_features.rs::acp_worker_session_new_and_session_load_resumption` | 首次 `session/new`，同任务二次执行复用 `session/load` |
| 8 组随机种子确定性模拟 + 崩溃重启 | `backend/src/store/simulation.rs::deterministic_simulation_preserves_invariants_across_seeds` | SQLite `integrity_check` & `foreign_key_check`、Hop ≤ 8、单事项无并发重入、静默消息零泄漏 |
| 旧库 Schema v2 / v9 无损迁移至 v13 | `backend/tests/compat_migration.rs` | 历史会话、审批、绑定事项与记忆全量保留 |
| 无限步数运行上下文预算回归 | `backend/tests/run_steps.rs` | 工具定义变更不破坏长会话步数与摘要行为 |
