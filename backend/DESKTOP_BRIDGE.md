# Subwake 桌面应用接入

## 直连后端（Windows）

首页发现应用后可直接连接，也可在「设置 → CLI 与桌面」点「接入应用」。每个应用只接入一次。像使用 CLI 一样，在模型菜单选择应用，或给总控、负责人指定相应桌面代理。每条新对话或任务在首次发送时才创建独立的原生会话。后续轮次按各自的会话编号继续。不同会话可以并发，同一会话一次只能发送一条消息。

「项目与对话」会读取该应用的本机项目和会话目录。选择项目后可用对应的工作目录新建对话。选择已有会话可预览文字、翻阅旧消息。点击「继续对话」会复用关联的 Subwake 聊天，首次打开只保存最近一页可见文字。预览可刷新查看桌面端的最新内容。原生后端保有完整上下文。旧版的单会话代理和手动开启的 MCP 卡片仍可使用。

| 目标应用 | 使用的本机接口 | 范围与前置条件 |
| --- | --- | --- |
| ChatGPT Desktop | 安装包附带的 [Codex App Server](https://learn.chatgpt.com/docs/app-server) | 使用当前登录账号本地索引中的 Codex 工作会话。浏览时不恢复会话。发送时才恢复对应线程并启动一轮，结束后释放连接。归档、临时、子代理及普通云端聊天不在列表内。 |
| Claude Desktop | Code 会话索引、本地记录及随桌面版附带的 [Claude Code 引擎](https://code.claude.com/docs/en/agent-sdk/sessions) | 项目按工作目录分组。可续聊 Code 标签页里的会话，也可用桌面附带引擎新建。新会话在 Claude 配置目录的 `subwake-desktop-sessions` 下独立索引，不写入原应用的账户列表。续聊需要 Code 登录或已配置的 [Messages 网关](https://code.claude.com/docs/en/llm-gateway)。不接管 Chat 和 Cowork。仅在 Subwake 保存一个 Responses 模型不会更改 Claude 的网关。 |
| Antigravity App | 运行中的桌面应用注册的本机 Hub | 需要保持应用运行。新对话使用后端默认模型，续聊沿用原会话最近使用的模型，并核对请求和执行编号。该本地接口可能随版本变化。 |

直连不需要安装下方的连接包。ChatGPT 和 Claude 启动桌面版自带的后端子进程，通过标准输入输出交换结构化消息。Antigravity 直接访问本机正在运行的服务。三者均不模拟键盘、切换窗口或读取输入框里的未发送草稿。历史预览只显示可见的用户及助手文字，不导出工具记录、内部推理或鉴权信息。翻页按原始步骤或消息计数，工具较多的页面可能只显示少量文字。

**排查方法**

- 搜不到时检查应用版本、所用账号、工作会话类型和归档状态。首页的「已安装」或「已打开」不能证明某条会话可用。Claude 有索引但缺历史时请先在 Code 标签页恢复。恢复后若关联的会话编号变更，需重新选择。
- 同一条会话请等待上一轮结束，尤其是原应用正在执行命令或请求批准时。Subwake 不自动批准后端的交互式请求。请回到原应用处理。桌面应用仍可拒绝被占用的会话。
- 发送限纯文本，最多 16 KiB。目标应用的模型、工作目录、权限和计费规则继续生效。超时或断线后应核对原会话，停止等待无法撤回已投递内容。投递结果不明时 Subwake 不自动重发。
- 直连失败时不会改用卡片、另一个模型或另一条会话。需要用卡片时请手动选择「MCP 卡片」。

## 可选接入方式 · MCP 卡片

卡片使用 [MCP Apps 的 `ui/message`](https://developers.openai.com/plugins/build/chatgpt-ui) 将文字发送到**当前卡片所属的会话**，由目标助手调用 `subwake_reply` 返回最终答复。Subwake 自带的 stdio 进程在该模式下提供本地 MCP 服务。

1. 安装并运行本版 Subwake。首页「发现桌面应用」区分已安装、已打开、会话在线，也可从「设置 → CLI 与桌面」进入。已安装或有进程运行时只能说明可以尝试配置。
2. 选择下表的一种接入方式。随包文件按本机的 Subwake 数据目录生成。改过目录、移动接入文件或换机器后，请用运行中的 Subwake 提供的「复制接入配置」重新配置。保留宿主中原有的其他服务，避免重复注册。
3. 在要连接的对话中启用该工具并请助手「调用 subwake_connect，title 填项目甲。收到带请求编号的 Subwake 消息后，调用 subwake_reply 回传原编号和最终答复。」
4. 在对话里的卡片中点「开启」。想逐条检查发送内容时，先勾选「逐条确认」。回到 Subwake，选择上线的会话并绑定。可以先用「只回复 123」验证一次收发。
5. 再连接同一应用的其他对话时，分别执行第 3、4 步，填入易区分的名称。名称只用于显示，路由使用独立的通道和请求编号。

点「暂停」会停止接收新请求，并取消卡片里还在等你确认的消息。再次开启后可以直接接收下一条。若你已经点击发送，宿主仍可能完成本次请求，暂停不会撤回已提交的内容。

如果宿主使用单独导入的连接包，更新 Subwake 主程序后也要更新连接包。重启宿主的 MCP 服务，再在目标会话打开新卡片并重新绑定。已经打开的旧卡片不会自动换成新版本。

| 桌面应用 | 随包文件与配置 |
| --- | --- |
| ChatGPT Desktop | 在支持[本地插件市场](https://developers.openai.com/codex/plugins/build)的环境中使用 `bridges/ChatGPT` 作为市场根目录，安装 `subwake-desktop`。也可在 Codex 本地模式合并 Subwake 提供的 TOML 配置。[桌面专用插件](https://developers.openai.com/plugins/deploy/desktop-only)仅适用于本地执行的线程，不能据此访问全部 ChatGPT 对话。 |
| Claude Desktop | 在[本地扩展设置](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)中安装 `bridges/Subwake-Claude.mcpb`，或合并 Subwake 提供的 JSON。 |
| Antigravity Desktop | 将 `bridges/Antigravity/mcp_config.json` 下的 `mcpServers.subwake_desktop` 合入现有配置。文件引用同目录程序的绝对路径。使用支持 [MCP Apps 的 Antigravity App](https://antigravity.google/docs/mcp-apps/)。 |

仅列出 MCP 工具还不足以收发。宿主须支持 [MCP Apps 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)、渲染工具卡片、传递结果元数据，并声明 `serverTools` 和 `message.text`。如果只看到文字、无法开启或没有通道上线，请检查当前宿主版本、会话模式及工具权限。

## 从程序直接调用

Electron 渲染进程通过 `src/lib/responsibilities.ts` 中的 `workApi` 访问应用。下面的例子使用已接入的应用 ID 和从目录中选出的会话标识。只有用户明确打开某条会话后才读取其文字。

```ts
const page = await workApi.desktopSessions(kind, "", cursor)
const preview = await workApi.desktopHistory(workerId, selected.command)
const chat = await workApi.openDesktopChat(workerId, selected.command, selected.title)
```

### 本地 HTTP 接口

复用已授权的 Subwake 本地客户端。下表路径相对于本机后端地址，均含 `/api/v1` 前缀。如果客户端的 base_url 已含该前缀，不要再拼一次。请求使用现有本地鉴权，正文为 JSON。不要把本机鉴权信息填进宿主配置或对话。

| 操作 | 方法与路径 | 输入或返回值 |
| --- | --- | --- |
| 查找应用及已有连接 | `GET /api/v1/acp-workers/desktop-status` | `detected` 列出应用，`items` 包含已有的桌面连接。仅在使用卡片时从 `detected[].desktop_channels[]` 读取在线通道。 |
| 接入应用 | `POST /api/v1/acp-workers` | `{"kind":"claude-desktop","protocol":"desktop","name":"Claude Desktop","command":"harness:claude-desktop:app"}`。保存返回的 `id`。其他应用将两处 `claude-desktop` 换成对应类型。 |
| 浏览项目和对话 | `GET /api/v1/acp-workers/desktop-sessions/{kind}?search=...&cursor=...` | 首页包含可用的 `projects`，Claude 项目由工作目录归组。按 `next_cursor` 继续读取 `items`，保留各条会话的 `command`。 |
| 预览 | `POST /api/v1/acp-workers/{id}/desktop-history` | `{"command":"<选定会话的 command>"}`。返回 `messages`、`busy` 和 `next_cursor`。向前翻页时传入 `cursor`。 |
| 继续对话 | `POST /api/v1/acp-workers/{id}/desktop-chat` | `{"command":"<选定会话的 command>","title":"<标题>"}`。返回关联的 Subwake 聊天。此操作不发送消息。 |
| 检查连接 | `POST /api/v1/acp-workers/{id}/probe` | 发送 `{}`，检查 `probe.ok`。 |
| 直接发送并等待答复 | `POST /api/v1/acp-workers/{id}/run` | `{"prompt":"只回复 123","timeout_seconds":120}`。返回文本在 `outcome.output_text`，可传入已登记的项目编号 `project_id`。应用连接默认新建会话，续聊时复用响应中的 `task_id` 和原项目。 |
| 旧版单会话代理读取最近收发 | `GET /api/v1/acp-workers/{id}/desktop-messages?cursor=...` | 首次省略游标。返回 `online`、`busy` 和 `messages`，每条包括 `role`、`text`。直连时可用 `next_cursor` 继续向前翻页，旧页应插到列表开头。 |

`kind` 可以是 `chatgpt-desktop`、`claude-desktop` 或 `antigravity-desktop`。已有 Subwake 对话时，通过 `POST /api/v1/chats/{chat_id}/runs` 发送 `{"request_id":"<新的唯一编号>","input":{"text":"只回复 123","files":[]}}`，用 `GET /api/v1/runs/{run_id}` 查询执行进度。相同请求重试请保留原 request_id。

## MCP 卡片的多会话与限制

- 在线卡片每两秒查询自己的待收消息。多张卡片可并行处理，单通道只允许一个待回复请求。后台可用性取决于宿主是否保留卡片。超过 15 秒没有心跳时不再向该通道提交新消息。宿主已确认接收的请求仍可在超时前回传。
- 预览只保存经该通道确认收发的最近 12 条消息，存在后端内存里。Subwake 本身的对话记录仍按原有规则保存。无法读取原应用输入框里的草稿、未接入的历史消息，或自动镜像用户直接在原应用里输入的其他消息。
- 当前支持纯文本，输入最多 16 KiB。目标应用决定模型和工具权限。无法强制只读，也不支持附件。宿主可能要求逐条批准。若目标助手未调用回传工具，即使它已在原应用显示答案，Subwake 仍会超时。
- 投递结果不明时不会自动重发。停止等待也不能保证目标助手终止执行。请先核对原对话。重启后端或 MCP 服务后需要在目标会话重新开启卡片、重新绑定。
- 若切换窗口或离开对话后卡片离线，请检查宿主是否保留后台卡片。以上心跳和内存记录限制仅适用于卡片。
