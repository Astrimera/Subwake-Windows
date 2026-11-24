import type {
  AgentTask,
  AttachmentMeta,
  CoordinatorAgent,
  CoordinatorMessage,
  CustomModelPublic,
  LocalProject,
  ModelConnections,
  NativeModel,
  PendingRequest,
  PermissionSelection,
  SessionSummary,
  V1Approval,
  V1ChatListRow,
  V1ChatSettings,
  V1Decision,
  V1File,
  V1InputReceipt,
  V1Message,
  V1Model,
  V1ModelCapabilities,
  V1Permissions,
  V1Project,
  V1Run,
  V1RunState,
  V1SummarySettings,
  V1Task,
} from "../types/protocol";

export const V1_ACTIVE_RUN_STATES = new Set<V1RunState>([
  "queued",
  "running",
  "waiting_approval",
  "waiting_workers",
  "needs_recovery",
]);

export const V1_TERMINAL_RUN_STATES = new Set<V1RunState>([
  "succeeded",
  "failed",
  "cancelled",
]);

export function isV1RunActive(state: string | null | undefined): boolean {
  return Boolean(state && V1_ACTIVE_RUN_STATES.has(state as V1RunState));
}

export function defaultV1ChatSettings(): V1ChatSettings {
  return {
    role_id: null,
    model_id: null,
    effort: null,
    permissions: {
      write: "ask",
      shell: "ask",
      mcp: "ask",
    },
    skills: [],
    mcp_servers: [],
    plugins: [],
  };
}

export function v1PermissionsToLegacy(perms?: V1Permissions | null): PermissionSelection {
  const p = perms || { write: "ask", shell: "ask", mcp: "ask" };
  let sandboxMode: PermissionSelection["sandboxMode"] = "workspaceWrite";
  if (p.write === "deny" && p.shell === "deny") {
    sandboxMode = "readOnly";
  } else if (p.write === "allow" && p.shell === "allow" && p.mcp === "allow") {
    sandboxMode = "dangerFullAccess";
  }
  let approvalPolicy: PermissionSelection["approvalPolicy"] = "on-request";
  if (p.write === "allow" && p.shell === "allow") {
    approvalPolicy = "never";
  } else if (p.write === "deny" || p.shell === "deny") {
    approvalPolicy = "untrusted";
  }
  return {
    sandboxMode,
    approvalPolicy,
    serviceTier: null,
  };
}

export function legacyPermissionsToV1(perm: PermissionSelection): V1Permissions {
  if (perm.sandboxMode === "readOnly") {
    return { write: "deny", shell: "deny", mcp: "ask" };
  }
  if (perm.sandboxMode === "dangerFullAccess" || perm.approvalPolicy === "never") {
    return { write: "allow", shell: "allow", mcp: "allow" };
  }
  const decision: V1Decision = perm.approvalPolicy === "untrusted" ? "ask" : "ask";
  return { write: decision, shell: decision, mcp: decision };
}

export function classifyFileKind(file?: Partial<V1File> | null): "svg" | "image" | "file" {
  const name = (file?.name || "").toLowerCase();
  const mime = (file?.media_type || "").toLowerCase();
  if (name.endsWith(".svg") || mime.includes("svg")) return "svg";
  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name)
  ) {
    return "image";
  }
  return "file";
}

export function mapV1ProjectToLocal(project: V1Project): LocalProject {
  return {
    id: project.id,
    cwd: project.root,
    label: project.title,
    createdAt: 0,
  };
}

export function mapV1RunStateToSessionStatus(state: V1RunState | null | undefined): string {
  switch (state) {
    case "queued":
      return "queued";
    case "running":
      return "model";
    case "waiting_approval":
      return "waiting_user";
    case "waiting_workers":
      return "waiting_agents";
    case "needs_recovery":
      return "recovering";
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "interrupted";
    default:
      return "idle";
  }
}

export function mapV1ChatToSessionSummary(
  chat: V1ChatListRow,
  projectsById: Map<string, V1Project>,
  runsByChatId?: Map<string, V1Run[]>,
  tasks?: V1Task[]
): SessionSummary {
  const project = chat.project_id ? projectsById.get(chat.project_id) : undefined;
  const chatRuns = runsByChatId?.get(chat.id) || [];
  const latestRun = chatRuns[0] || null;
  const effectiveRunState = latestRun?.state || chat.run_state || null;
  const running = isV1RunActive(effectiveRunState);

  const activeChildTasks = tasks
    ? tasks.filter(
        (t) =>
          t.source_chat_id === chat.id &&
          (t.state === "open" || isV1RunActive(t.run_state))
      ).length
    : 0;

  return {
    id: chat.id,
    title: chat.title,
    cwd: project?.root || "",
    model: latestRun?.model_id || chat.settings?.model_id || null,
    effort: latestRun?.effort ?? chat.settings?.effort ?? null,
    scope: chat.kind === "top" ? "global" : "project",
    task_intensity: "standard",
    thread_id: chat.id,
    turn_id: latestRun?.id ?? null,
    status: mapV1RunStateToSessionStatus(effectiveRunState),
    error: latestRun?.error || null,
    pinned: chat.pinned ? 1 : 0,
    paused: 0,
    running,
    pending_count: effectiveRunState === "queued" ? 1 : 0,
    active_agent_count: (running ? 1 : 0) + activeChildTasks,
    options: JSON.stringify({
      v1Settings: chat.settings,
      ...v1PermissionsToLegacy(chat.settings?.permissions),
    }),
    created: chat.created_at,
    updated: chat.updated_at,
    message_sequence: chat.read_seq + (chat.unread || 0),
    last_read_sequence: chat.read_seq,
    unread_count: chat.unread || 0,
    prompt_summary: null,
  };
}

export function filterModelEffortsByCapabilities(
  model: V1Model,
  caps?: V1ModelCapabilities | null
): string[] {
  const base = Array.isArray(model.spec.efforts) ? model.spec.efforts : [];
  if (!caps?.overrides) return base;
  return base.filter((level) => caps.overrides[`effort:${level}`] !== false);
}

export function mapV1ModelsToConnections(
  models: V1Model[],
  summarySettings: V1SummarySettings | null,
  capabilitiesByModel?: Record<string, V1ModelCapabilities>
): ModelConnections {
  const publicModels: CustomModelPublic[] = models.map((m) => ({
    id: m.id,
    name: m.spec.name,
    model: m.spec.model,
    url: m.spec.url,
    protocol: m.spec.wire,
    context_window: m.spec.context_tokens,
    input_price: m.spec.input_price ?? null,
    output_price: m.spec.output_price ?? null,
    efforts: filterModelEffortsByCapabilities(m, capabilitiesByModel?.[m.id]),
    vision: Boolean(m.spec.image_input),
  }));

  return {
    chatgpt: false,
    openai: false,
    ready: models.length > 0,
    loginPending: false,
    models: publicModels,
    preferenceModels: publicModels.map((m) => ({
      id: m.id,
      name: m.name,
      model: m.model,
      source: "api" as const,
    })),
    modelPreferences: [
      models[0]?.id ?? null,
      models[1]?.id ?? null,
      models[2]?.id ?? null,
      models[3]?.id ?? null,
      models[4]?.id ?? null,
    ],
    promptSummaryModel: summarySettings?.model_id ?? null,
    workspace: "",
    looseWorkspace: "",
  };
}

export function mapV1ModelsToNativeList(
  models: V1Model[],
  capabilitiesByModel?: Record<string, V1ModelCapabilities>
): NativeModel[] {
  return models.map((m) => {
    const efforts = filterModelEffortsByCapabilities(m, capabilitiesByModel?.[m.id]);
    return {
      id: m.id,
      model: m.spec.model,
      displayName: m.spec.name,
      supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e })),
      defaultReasoningEffort: efforts[0] ?? null,
    };
  });
}

function buildAttachmentsFromFileIds(
  fileIds: string[],
  filesById: Map<string, V1File>
): AttachmentMeta[] {
  return fileIds.map((fid, idx) => {
    const meta = filesById.get(fid);
    return {
      index: idx,
      name: meta?.name || fid,
      kind: classifyFileKind(meta),
      file_id: fid,
      media_type: meta?.media_type,
      bytes: meta?.bytes,
      workspace_path: meta?.workspace_path ?? null,
    };
  });
}

function formatToolOutputBrief(name: string, output: unknown): string {
  if (typeof output === "string") return `${name}: ${output.slice(0, 260)}`;
  if (output && typeof output === "object") {
    const rec = output as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error) {
      return `${name} · ${rec.error.slice(0, 220)}`;
    }
    if (typeof rec.exit_code === "number") {
      return `${name} (exit ${rec.exit_code})`;
    }
    if (typeof rec.summary === "string") {
      return `${name}: ${rec.summary.slice(0, 220)}`;
    }
    if (rec.ok === true) {
      return `${name} · ok`;
    }
  }
  return name;
}

export interface StreamingDeltaState {
  runId: string;
  chatId: string;
  step: number;
  text: string;
  updatedAt: number;
}

/**
 * Merges persisted v1 messages, accepted input receipts (deduplicating via message_seq),
 * and live model.delta streaming output into an ordered timeline of CoordinatorMessages.
 */
export function buildV1ConversationMessages(params: {
  chatId: string;
  messages: V1Message[];
  inputs: V1InputReceipt[];
  filesById: Map<string, V1File>;
  streamingDelta?: StreamingDeltaState | null;
  activeRun?: V1Run | null;
}): CoordinatorMessage[] {
  const { chatId, messages, inputs, filesById, streamingDelta, activeRun } = params;
  const out: CoordinatorMessage[] = [];
  const appliedMessageSeqs = new Set<number>();

  // Map message_seq -> receipt so applied user messages show their delivery status cleanly
  const receiptByMsgSeq = new Map<number, V1InputReceipt>();
  for (const inp of inputs) {
    if (typeof inp.message_seq === "number") {
      receiptByMsgSeq.set(inp.message_seq, inp);
      appliedMessageSeqs.add(inp.message_seq);
    }
  }

  for (const msg of messages) {
    const item = msg.item;
    if (item.type === "user") {
      const receipt = receiptByMsgSeq.get(msg.seq);
      const attachments =
        Array.isArray(item.files) && item.files.length > 0
          ? buildAttachmentsFromFileIds(item.files, filesById)
          : undefined;
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "user",
        text: item.text || "",
        status: "delivered",
        created: msg.created_at,
        phase: null,
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
        request_id: receipt?.request_id ?? null,
        input_state: "applied",
        attachments,
      });
    } else if (item.type === "assistant") {
      const hasCalls = Array.isArray(item.calls) && item.calls.length > 0;
      const callSummary = hasCalls
        ? item.calls.map((c) => `${c.name}()`).join(" · ")
        : "";
      const text = item.text || (hasCalls ? callSummary : "");
      if (!text.trim() && !hasCalls) continue;
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "assistant",
        text,
        status: "delivered",
        created: msg.created_at,
        phase: hasCalls ? "commentary" : "final_answer",
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
      });
    } else if (item.type === "tool") {
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "progress",
        text: formatToolOutputBrief(item.name, item.output),
        status: "delivered",
        created: msg.created_at,
        phase: "commentary",
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
        tool_name: item.name,
        tool_call_id: item.call_id,
        tool_output: item.output,
      });
    } else if (item.type === "notice") {
      out.push({
        id: `msg:${msg.seq}`,
        session_id: chatId,
        thread_id: chatId,
        role: "progress",
        text: item.text || "",
        status: "delivered",
        created: msg.created_at,
        phase: "commentary",
        updated_revision: msg.seq,
        notification_sequence: msg.seq,
        seq: msg.seq,
        run_id: msg.run_id,
      });
    }
  }

  // Append any accepted input receipts not yet materialized in persisted messages
  const seenReceiptKeys = new Set<string>();
  for (const inp of inputs) {
    if (typeof inp.message_seq === "number" && appliedMessageSeqs.has(inp.message_seq)) {
      continue;
    }
    const dedupKey = `${inp.run_id}:${inp.request_id}`;
    if (seenReceiptKeys.has(dedupKey)) continue;
    seenReceiptKeys.add(dedupKey);
    if (inp.item.type !== "user") continue;
    const attachments =
      Array.isArray(inp.item.files) && inp.item.files.length > 0
        ? buildAttachmentsFromFileIds(inp.item.files, filesById)
        : undefined;
    out.push({
      id: `input:${inp.seq}`,
      session_id: chatId,
      thread_id: chatId,
      role: "user",
      text: inp.item.text || "",
      status: inp.state === "applied" ? "delivered" : inp.state === "closed" ? "failed" : "pending",
      created: inp.created_at,
      phase: null,
      updated_revision: inp.seq,
      notification_sequence: inp.seq,
      run_id: inp.run_id,
      request_id: inp.request_id,
      input_state: inp.state,
      attachments,
    });
  }

  // Sort persisted messages + pending inputs by created_at (keeping seq order on ties)
  out.sort((a, b) => {
    if (a.created !== b.created) return a.created - b.created;
    return (a.seq ?? a.updated_revision) - (b.seq ?? b.updated_revision);
  });

  // Append active streaming delta buffer if run is still active and has live text
  if (
    streamingDelta &&
    streamingDelta.chatId === chatId &&
    streamingDelta.text.trim().length > 0 &&
    (!activeRun || isV1RunActive(activeRun.state))
  ) {
    out.push({
      id: `stream:${streamingDelta.runId}:${streamingDelta.step}`,
      session_id: chatId,
      thread_id: chatId,
      role: "assistant",
      text: streamingDelta.text,
      status: "streaming",
      created: streamingDelta.updatedAt,
      phase: "final_answer",
      updated_revision: Number.MAX_SAFE_INTEGER,
      notification_sequence: 0,
      run_id: streamingDelta.runId,
      streaming: true,
    });
  }

  return out;
}

export function mapV1TaskToAgentTask(
  task: V1Task,
  projectsById: Map<string, V1Project>,
  chatsById: Map<string, V1ChatListRow>
): AgentTask {
  const targetChat = chatsById.get(task.target_chat_id);
  const project = task.spec.project_id
    ? projectsById.get(task.spec.project_id)
    : targetChat?.project_id
      ? projectsById.get(targetChat.project_id)
      : undefined;

  let uiState: AgentTask["state"] = task.state;
  if (task.state === "open") {
    if (task.blocked_dependencies > 0) {
      uiState = "pending";
    } else if (isV1RunActive(task.run_state)) {
      uiState = "running";
    } else {
      uiState = "ready";
    }
  }

  return {
    id: task.id,
    request_id: task.spec.request_id,
    title: task.spec.title,
    instructions: task.spec.brief,
    depends_on: task.spec.depends_on || [],
    state: uiState,
    owner: task.target_chat_id,
    lease: null,
    run_id: task.active_run_id,
    checks: task.spec.checks || [],
    outputs: [],
    result: task.result_excerpt || null,
    created_at: task.created_at,
    updated_at: task.updated_at,
    cwd: project?.root || "",
    root_thread_id: task.source_chat_id,
    source_chat_id: task.source_chat_id,
    target_chat_id: task.target_chat_id,
    parent_task_id: task.parent_task_id,
    active_run_id: task.active_run_id,
    run_state: task.run_state,
    run_model_id: task.run_model_id,
    run_effort: task.run_effort,
    result_message_seq: task.result_message_seq,
    result_excerpt: task.result_excerpt,
    blocked_dependencies: task.blocked_dependencies,
    role_id: task.spec.role_id ?? null,
    required_capabilities: task.spec.required_capabilities || [],
    expected_artifacts: task.spec.artifacts || [],
  };
}

export function mapV1RunsToAgents(
  runs: V1Run[],
  chatsById: Map<string, V1ChatListRow>,
  projectsById: Map<string, V1Project>,
  tasksById: Map<string, V1Task>
): CoordinatorAgent[] {
  // Keep latest run per chat_id so each chat/worker appears cleanly once
  const latestByChat = new Map<string, V1Run>();
  for (const r of runs) {
    const existing = latestByChat.get(r.chat_id);
    if (!existing || r.seq > existing.seq) {
      latestByChat.set(r.chat_id, r);
    }
  }

  const out: CoordinatorAgent[] = [];
  for (const run of latestByChat.values()) {
    const chat = chatsById.get(run.chat_id);
    const project = chat?.project_id ? projectsById.get(chat.project_id) : undefined;
    const task = run.task_id ? tasksById.get(run.task_id) : undefined;
    out.push({
      thread_id: run.chat_id,
      chat_id: run.chat_id,
      run_id: run.id,
      task_id: run.task_id,
      name: task?.spec.title || chat?.title || run.chat_id,
      cwd: project?.root || "",
      model: run.model_id,
      effort: run.effort,
      reasoningEffort: run.effort,
      parentThreadId: chat?.parent_id ?? undefined,
      agentRole: chat?.settings?.role_id ?? task?.spec.role_id ?? undefined,
      status: run.state,
      turn_id: run.id,
      activity: isV1RunActive(run.state) ? run.state : null,
      error: run.error,
      started_at: run.started_at ?? run.created_at,
      updated_at: run.updated_at,
      task_summary: task?.spec.brief || undefined,
      latest_reply: task?.result_excerpt || undefined,
      steps: run.steps,
      max_steps: run.max_steps,
    });
  }

  out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  return out;
}

export function mapV1ApprovalToPendingRequest(approval: V1Approval): PendingRequest {
  const detail = approval.detail || { kind: "permission" };
  const isQuestion = detail.kind === "question";
  const mcp = detail.mcp;
  const reasonParts: string[] = [];
  if (mcp) {
    reasonParts.push(`MCP · ${mcp.server_name} → ${mcp.tool_name}`);
  }
  if (typeof detail.summary === "string" && detail.summary) {
    reasonParts.push(detail.summary);
  } else if (typeof detail.action === "string" && detail.action) {
    reasonParts.push(detail.action);
  }
  if (typeof detail.path === "string" && detail.path) {
    reasonParts.push(detail.path);
  }

  return {
    id: approval.id,
    approval_id: approval.id,
    run_id: approval.run_id,
    call_id: approval.call_id,
    chat_id: approval.chat_id,
    task_id: approval.task_id,
    thread_id: approval.chat_id,
    method: isQuestion ? "item/tool/requestUserInput" : "item/commandExecution/requestApproval",
    detail,
    params: {
      command:
        typeof detail.command === "string"
          ? detail.command
          : typeof detail.tool === "string"
            ? detail.tool
            : mcp
              ? `${mcp.server_name}/${mcp.tool_name}`
              : undefined,
      reason: reasonParts.join(" · ") || undefined,
      questions: isQuestion
        ? [
            {
              id: approval.id,
              header: typeof detail.tool === "string" ? detail.tool : undefined,
              question:
                typeof detail.question === "string"
                  ? detail.question
                  : typeof detail.prompt === "string"
                    ? detail.prompt
                    : typeof detail.summary === "string"
                      ? detail.summary
                      : "",
              options: Array.isArray(detail.options)
                ? detail.options.map((opt) => ({ label: String(opt) }))
                : undefined,
            },
          ]
        : undefined,
    },
  };
}
