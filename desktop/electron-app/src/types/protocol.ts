/* Exact TypeScript contract matching codex-rs/subwake-runtime HTTP API & Electron IPC. */

export type LocalePreference = "system" | ResolvedLocale;
export type ResolvedLocale = "zh-CN" | "zh-TW" | "en-US" | "ja-JP" | "fr-FR" | "de-DE" | "es-ES";
export type ThemePreference = "system" | "dark" | "light" | "prism";
export type ResolvedTheme = "dark" | "light" | "prism" | "prism-light";

export type TaskIntensity =
  | "light"
  | "basic"
  | "standard"
  | "deep"
  | "very_high"
  | "extreme";

export type ModelIntensity =
  | "ultra_low"
  | "low"
  | "value"
  | "balanced"
  | "strong"
  | "flagship"
  | "max";

export type TaskPrecision =
  | "rapid"
  | "quick"
  | "standard"
  | "thorough"
  | "meticulous"
  | "proactive"
  | "obsessive";

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export type StatusTone = "active" | "done" | "warn" | "error" | "idle";

export interface PromptSummary {
  text: string | null;
  model: string | null;
  status: "pending" | "running" | "ready" | "error";
  error: string | null;
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  thread_id: string | null;
  model: string | null;
  effort: string | null;
  paused: number; // SQLite 0 | 1
  status: string;
  turn_id: string | null;
  error: string | null;
  created: number;
  options: string; // JSON-encoded string
  task_intensity: TaskIntensity;
  model_intensity?: ModelIntensity;
  task_precision?: TaskPrecision;
  pinned: number; // SQLite 0 | 1
  updated: number;
  scope: "project" | "global";
  message_sequence: number;
  last_read_sequence: number;
  pending_count: number;
  running: boolean;
  active_agent_count: number;
  unread_count: number;
  prompt_summary: PromptSummary | null;
  mode?: V1ChatMode;
  chat_kind?: V1ChatKind | string;
  is_responsibility?: boolean;
  project_id?: string | null;
  archived?: boolean;
  acp_worker_id?: string | null;
}

export interface SessionsResponse {
  revision: number;
  sessions: SessionSummary[];
}

export interface AttachmentMeta {
  index: number;
  name: string;
  kind: "svg" | "image" | "file";
  file_id?: string;
  pending_upload?: boolean;
  media_type?: string;
  bytes?: number;
  workspace_path?: string | null;
}

export interface CoordinatorMessage {
  id: string;
  session_id: string;
  thread_id: string | null;
  role: "user" | "assistant" | "worker" | "progress";
  text: string;
  status: string;
  created: number;
  phase: "commentary" | "final_answer" | null;
  updated_revision: number;
  notification_sequence: number;
  prompt_input?: number;
  attachments?: AttachmentMeta[];
  seq?: number;
  run_id?: string | null;
  request_id?: string | null;
  input_state?: "pending" | "applied" | "closed";
  input_seq?: number;
  accepted_after?: number;
  tool_name?: string;
  tool_call_id?: string;
  tool_output?: unknown;
  streaming?: boolean;
  /** Optional prompt prefix injected onto this user turn when sent to the model. */
  injected_prefix?: string | null;
  commitment_ref?: V1CommitmentRef | null;
  /** Stable visual React key across live streaming -> persisted message promotion. */
  stable_key?: string;
  /** A stored user message or assistant answer that does not start a tool exchange. */
  branchable?: boolean;
}

export interface TaskOutputArtifact {
  path: string;
  bytes: number;
  sha1: string;
  file_id?: string;
  sha256?: string;
}

export interface AgentTask {
  lightweight?: boolean;
  id: string;
  request_id: string;
  title: string;
  instructions: string;
  depends_on: string[];
  state: "pending" | "ready" | "running" | "completed" | "failed" | "cancelled" | "open" | "review";
  owner: string | null;
  lease: string | null;
  run_id: string | null;
  criteria?: string[];
  checks: string[];
  outputs: TaskOutputArtifact[];
  result: string | null;
  created_at: number;
  updated_at: number;
  cwd: string;
  root_thread_id?: string;
  source_chat_id?: string;
  target_chat_id?: string;
  target_kind?: V1ChatKind | string;
  parent_task_id?: string | null;
  supervisor_run_id?: string | null;
  active_run_id?: string | null;
  run_state?: V1RunState | null;
  run_model_id?: string | null;
  run_effort?: string | null;
  result_message_seq?: number | null;
  result_excerpt?: string | null;
  blocked_dependencies?: number;
  role_id?: string | null;
  model_intensity?: ModelIntensity | null;
  task_precision?: TaskPrecision | null;
  task_kind?: V1TaskKind | null;
  read_only?: boolean;
  review_round?: number | null;
  high_risk_paths?: string[];
  required_capabilities?: string[];
  expected_artifacts?: string[];
}

export interface CoordinatorAgent {
  thread_id: string;
  name?: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string | null;
  effort?: string | null;
  parentThreadId?: string;
  agentRole?: string;
  agentPath?: string;
  runtime_instance?: string;
  status?: string;
  turn_id?: string;
  activity?: string | null;
  retrying?: boolean;
  retries?: number;
  retry_max_attempts?: number;
  retry_wait_ms?: number;
  retry_error?: string;
  error?: string | null;
  started_at?: number;
  updated_at?: number;
  task_summary?: string;
  reasoning_summary?: string;
  latest_reply?: string;
  chat_id?: string;
  run_id?: string;
  task_id?: string | null;
  steps?: number;
  max_steps?: number;
}

export interface RequestQuestionOption {
  label: string;
  description?: string;
}

export interface RequestQuestion {
  id: string;
  header?: string;
  question: string;
  options?: RequestQuestionOption[];
}

export interface PendingRequest {
  id: string;
  thread_id?: string;
  method: string;
  params: {
    command?: string;
    reason?: string;
    questions?: RequestQuestion[];
    [key: string]: unknown;
  };
  /** Rust v1 fields */
  approval_id?: string;
  run_id?: string;
  call_id?: string;
  chat_id?: string;
  task_id?: string | null;
  detail?: V1ApprovalDetail;
  delegated_task_title?: string;
}

export interface PendingInboxItem {
  id: string;
  kind: "user" | "worker";
  status: "queued" | "uncertain" | "error";
  error: string | null;
}

export interface SessionEvent {
  seq: number;
  hidden_by_history?: boolean;
  session_id: string;
  kind: string;
  text: string;
  created: number;
}

export interface NativeModelEffort {
  reasoningEffort?: string;
  effort?: string;
  description?: string;
}

export interface NativeModel {
  providerName?: string;
  contextTokens?: number;
  imageInput?: boolean;
  audioInput?: boolean;
  videoInput?: boolean;
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  auth?: V1ModelAuth;
  serviceTiers?: V1ServiceTierOption[];
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: (NativeModelEffort | string)[];
  supported_reasoning_efforts?: (NativeModelEffort | string)[];
}

export interface LiveToolProgress {
  id: string;
  runId: string;
  name: string;
  phase: string;
  message: string;
  progress?: number;
  total?: number;
}

export interface LiveThreadActivity {
  tool_progress?: LiveToolProgress[];
  context_stage?: "restoring" | "compacting";
  id?: string;
  status?: string;
  tool?: string;
  activity?: string | null;
  retrying?: boolean;
  retries?: number;
  retry_max_attempts?: number;
  retry_wait_ms?: number;
  retry_error?: string;
  started_at?: number;
  updated_at?: number;
  last_progress_at?: number;
  silent_seconds?: number;
  stalled?: boolean;
}

export interface CoordinatorState {
  revision: number;
  full: boolean;
  stateToken: string;
  sessions: SessionSummary[];
  selected: string | null;
  tasks: AgentTask[];
  messages: CoordinatorMessage[];
  agents: CoordinatorAgent[];
  requests: PendingRequest[];
  inbox: PendingInboxItem[];
  events: SessionEvent[];
  runtime: "starting" | "running" | "recovering" | "recovery_failed" | string;
  activity: LiveThreadActivity;
  models: NativeModel[];
  awaitingReplySince: number | null;
}

export interface CustomModelPublic {
  id: string;
  model: string;
  name: string;
  url: string;
  protocol: V1Wire;
  context_window: number;
  efforts: string[];
  vision: boolean;
  input_price?: number | null;
  output_price?: number | null;
}

export interface CustomModelDetails extends CustomModelPublic {
  api_key: string;
}

export interface PreferenceModel {
  id: string;
  providerName?: string;
  name: string;
  model: string;
  source: "api" | "openai";
  auth?: V1ModelAuth;
  efforts?: string[];
  serviceTiers?: V1ServiceTierOption[];
  context_window?: number | null;
}

export interface ModelConnections {
  chatgpt: boolean;
  chatgptPlanLimited?: boolean;
  openai: boolean;
  ready?: boolean;
  probeCounts?: { configured: number; verified: number; failed: number; untested: number };
  loginPending?: boolean;
  models: CustomModelPublic[];
  preferenceModels: PreferenceModel[];
  modelPreferences: (string | null)[];
  promptSummaryModel: string | null;
  workspace: string;
  looseWorkspace: string;
}

export type SaveAttachmentResult = { path?: string; canceled?: boolean; error?: "exists" | "space" | "denied" };

export interface LightboxImage {
  src: string;
  name: string;
  path?: string;
  fileId?: string;
}

export interface MediaPreview {
  // Captured at preview time. A different chat can be active behind History.
  workspaceRoot?: string;
  name: string;
  file_id?: string;
  path?: string;
  mime?: string;
  size?: number;
  image_url?: string;
  text?: string;
  truncated?: boolean;
  ok?: boolean;
  opened?: boolean;
  revealed?: boolean;
}

export type SvgDocumentRef =
  | { session_id: string; message_id: string; index: number }
  | { session_id: string; path: string }
  | { file_id: string; session_id?: string; name?: string; workspace_path?: string | null };

export interface SvgDocumentData {
  path: string;
  name: string;
  revision: string;
  text: string;
}

export type SvgReadResponse =
  | { unchanged: true; read_only?: boolean }
  | (SvgDocumentData & { unchanged?: false; read_only?: boolean });

export type SvgSaveResponse =
  | (SvgDocumentData & { conflict?: false })
  | { conflict: true; document: SvgDocumentData };

export interface HistoryThread {
  id: string;
  name?: string;
  preview?: string;
  cwd?: string | null;
  updatedAt?: number;
  scope?: string;
  status?: string;
  running?: boolean;
  canAcceptDirectInput?: boolean;
}

export interface HistorySearchEntry {
  thread: HistoryThread;
  snippet: string;
}

export interface HistorySearchResponse {
  data: HistorySearchEntry[];
  nextCursor: string | null;
  pending?: boolean;
  retryAfterMs?: number;
}

export interface HistoryTurnItem {
  id?: string;
  type: string;
  text?: string;
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export interface HistoryTurn {
  id: string;
  status?: string;
  items?: HistoryTurnItem[];
}

export interface HistoryReadResponse {
  thread: HistoryThread;
  turns: HistoryTurn[];
  nextCursor: string | null;
  requests: PendingRequest[];
}

export interface DiskAgentSnapshot {
  thread_id: string;
  agent_path: string | null;
  turn_id?: string;
  model?: string;
  effort?: string | null;
  cwd?: string;
  status?: string;
  tool?: string;
  updated_at?: number;
  pid?: number;
  run_id?: string;
}

export interface SupervisorLiveThread {
  id: string;
  name?: string;
  cwd?: string;
  agentPath?: string;
  agentRole?: string;
  model?: string;
  effort?: string;
  reasoningEffort?: string;
  status?: string;
  tool?: string;
  error?: string | null;
  turn?: { id: string; status: string; error?: unknown };
  updated_at?: number;
  silent_seconds?: number;
  stalled?: boolean;
}

export interface SupervisorState {
  status: string;
  error: string | null;
  restarts: number;
  pid: number | null;
  run_id: string | null;
  threads: SupervisorLiveThread[];
  models: NativeModel[];
  tasks: AgentTask[];
  agents: DiskAgentSnapshot[];
}

export type WorkspaceAction = "explorer" | "terminal" | "vscode" | "copy";
export type OpenWorkspace = (cwd: string, action: WorkspaceAction) => void;
export type WorkspaceLaunchResult = {
  ok: boolean;
  error?: string;
  reason?: "missing" | "denied" | "not_installed";
};

export interface LocalProject {
  id: string;
  cwd: string;
  label: string;
  createdAt: number;
}

export type NewChatTarget =
  | { kind: "loose" }
  | { kind: "project"; projectId?: string; cwd: string; label: string };

export interface ComposerAttachment {
  id: string;
  path?: string;
  name: string;
  kind: "image" | "file";
  size?: number;
  dataUrl?: string; // for pasted images
}

export interface PermissionSelection {
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandboxMode: "readOnly" | "workspaceWrite" | "dangerFullAccess";
  approvalsReviewer?: "user" | "auto_review" | "guardian_subagent";
  serviceTier?: string | null;
  disabledPluginIds?: string[];
}

export interface WindowStateInfo {
  maximized: boolean;
  hidden?: boolean;
  platform: string;
}

export interface TrayStatusInfo {
  running?: number;
  unread?: number;
  approvals?: number;
  scheduled?: number;
  locale?: ResolvedLocale;
}

export interface BuiltinBrowserTabSummary {
  id: string;
  project_id?: string | null;
  selected_in_project?: boolean;
  title: string;
  url: string;
  favicon?: string;
  is_secure?: boolean;
  active: boolean;
  loading: boolean;
  navigation_id?: number;
  can_retry_stopped?: boolean;
  retry_host?: string | null;
  navigation_error?: "timeout" | "failed" | null;
  can_go_back: boolean;
  can_go_forward: boolean;
  zoom_factor?: number;
}

export interface BuiltinBrowserViewportInfo {
  width: number;
  height: number;
  display_width: number;
  display_height: number;
  scale: number;
}

export interface BuiltinBrowserStatus {
  ok: boolean;
  embedded?: boolean;
  window_open: boolean;
  window_visible: boolean;
  active_tab_id: string | null;
  tab_count: number;
  tabs: BuiltinBrowserTabSummary[];
  cursor: { x: number; y: number };
  viewport?: BuiltinBrowserViewportInfo;
  ai_busy: boolean;
  ai_action: string;
  rpc_port: number;
}

export interface BuiltinBrowserViewportRect {
  visible: boolean;
  owner?: "page" | "dock";
  project_id?: string | null;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface BuiltinBrowserRevealPayload {
  project_id?: string | null;
  focus?: boolean;
  hide?: boolean;
  mode?: "auto" | "page" | "user";
  reason?: string;
  provider?: string;
  tab_id?: string;
  url?: string;
}

/* -------------------------------------------------------------------------- */
/* Multi-Page Navigation & Native Codex JSON-RPC v2 Protocol Types            */
/* -------------------------------------------------------------------------- */

export type AppPageId =
  | "subwake"
  | "quick"
  | "skills"
  | "plugins"
  | "mcp"
  | "agents"
  | "automations"
  | "monitor"
  | "browser"
  | "settings";

export type UiScale = "compact" | "default" | "comfortable";
export type ChatDensity = "compact" | "default" | "relaxed";

export interface GitFileChange {
  path: string;
  originalPath?: string | null;
  status: string; // e.g. "M", "A", "D", "R", "??", "U"
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatusResponse {
  isRepo: boolean;
  cwd: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  untracked: GitFileChange[];
  totalCount: number;
  error?: string | null;
}

export interface GitDiffResponse {
  diff: string;
  truncated: boolean;
  isUntracked?: boolean;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  upstream?: string | null;
}

export interface GitActionResult {
  ok: boolean;
  stagedTree?: string;
  outside?: string[];
  output?: string;
  error?: string;
}

export interface NativeQueuedSubmission {
  id: string;
  input: Array<Record<string, unknown>>;
  clientUserMessageId: string;
  responsesapiClientMetadata?: Record<string, string> | null;
}

export interface NativeBackgroundTerminal {
  itemId: string;
  processId: string;
  command: string;
  cwd: string;
  osPid: number | null;
  cpuPercent: number | null;
  rssKb: number | null;
}

export interface NativePlanStep {
  step: string;
  status: "pending" | "inProgress" | "completed";
}

export interface NativePlanState {
  turnId: string;
  explanation: string | null;
  plan: NativePlanStep[];
}

export interface NativeGuardianReview {
  reviewId: string;
  turnId: string;
  targetItemId: string | null;
  startedAtMs: number;
  completedAtMs?: number | null;
  status: "inProgress" | "approved" | "denied" | "timedOut" | "aborted";
  riskLevel?: string | null;
  userAuthorization?: string | null;
  rationale?: string | null;
  decisionSource?: string | null;
  action?: Record<string, unknown> | null;
  overridden?: boolean;
}

export interface NativeConfigLayerInfo {
  name: { type: string; file?: string; dotCodexFolder?: string; domain?: string; key?: string; id?: string; name?: string; profile?: string | null };
  version: string;
  config: unknown;
  disabledReason?: string;
}

export interface CodexRawConfigFile {
  revision: string;
  path: string;
  exists: boolean;
  content: string;
}

export type AutomationSchedule =
  | { type: "interval"; minutes: number }
  | { type: "hourly"; intervalHours: number }
  | { type: "daily"; time: string } // "HH:MM"
  | { type: "weekdays"; time: string }
  | { type: "weekly"; days: Array<"MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU">; time: string };

export interface AutomationRunRecord {
  id: string;
  startedAt: number;
  finishedAt: number | null;
  status: "running" | "completed" | "failed";
  threadId: string | null;
  turnId: string | null;
  summary: string | null;
  error: string | null;
}

export interface AutomationItem {
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  enabled: boolean;
  schedule: AutomationSchedule;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
  model?: string | null;
  effort?: string | null;
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastStatus: "idle" | "running" | "completed" | "failed";
  lastError: string | null;
  runs: AutomationRunRecord[];
}

export interface DesktopPreferences {
  closeToTray: boolean;
  notificationsEnabled: boolean;
  notificationPreviews: boolean;
}

export interface DesktopUpdatePreferences {
  enabled: boolean;
  channel: "stable" | "beta";
}

export interface DesktopUpdateStatus extends DesktopUpdatePreferences {
  phase: "unavailable" | "off" | "idle" | "checking" | "downloading" | "ready" | "installing" | "error";
  unavailableReason?: "portable" | "feed" | "publisher" | null;
  checkedAt?: number | null;
  currentVersion: string | null;
  version: string | null;
  progress: number;
  problem: "busy" | "instance" | "check" | "download" | "install" | null;
}

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  terminalRunId?: string;
  deliverySeq?: number;
  tag?: string;
  sessionId?: string;
  threadId?: string;
  page?: AppPageId;
  urgent?: boolean;
}

export interface DesktopNotificationClickPayload {
  deliverySeq?: number;
  sessionId?: string;
  threadId?: string;
  page?: AppPageId;
}

export interface NativeBackendStatus {
  state: "stopped" | "starting" | "ready" | "error";
  pid: number | null;
  error: string | null;
  userAgent?: string | null;
}

export interface NativeEventPayload {
  kind: "notification" | "serverRequest" | "status";
  method?: string;
  requestId?: string | number;
  params?: Record<string, unknown>;
  status?: NativeBackendStatus;
  emittedAtMs?: number;
}

export interface NativeProjectRoot {
  path: string;
}

export interface NativeProject {
  id: string;
  name: string;
  roots: NativeProjectRoot[];
  metadata: Record<string, string>;
  position: number;
  createdAt: number;
  updatedAt: number;
  recencyAt: number | null;
}

export type NativeThreadStatus =
  | { type: "notLoaded" }
  | { type: "idle" }
  | { type: "systemError" }
  | { type: "active"; activeFlags: Array<"waitingOnApproval" | "waitingOnUserInput"> };

export interface NativeFileUpdateChange {
  path: string;
  kind:
    | { type: "add" }
    | { type: "delete" }
    | { type: "update"; move_path: string | null };
  diff: string;
}

export interface NativeThreadItem {
  id: string;
  type: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  // userMessage
  clientId?: string | null;
  content?: Array<Record<string, unknown>> | string[];
  // agentMessage / plan
  text?: string;
  phase?: "commentary" | "partial_answer" | "final_answer" | null;
  memoryCitation?: {
    entries: Array<{ path: string; lineStart: number; lineEnd: number; note: string }>;
    threadIds: string[];
  } | null;
  // reasoning
  summary?: string[];
  // commandExecution
  command?: string;
  cwd?: string;
  source?: string;
  processId?: string | null;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  // fileChange
  changes?: NativeFileUpdateChange[];
  // mcpToolCall
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: unknown[]; structuredContent?: unknown | null } | null;
  error?: { message?: string } | null;
  // webSearch
  query?: string;
  [key: string]: unknown;
}

export interface NativeTurnError {
  message: string;
  codexErrorInfo?: string | Record<string, unknown> | null;
  additionalDetails?: string | null;
}

export interface NativeTurn {
  id: string;
  rootTurnId?: string | null;
  items: NativeThreadItem[];
  itemsView?: "notLoaded" | "summary" | "full";
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error?: NativeTurnError | null;
  startedAt?: number | null;
  completedAt?: number | null;
  durationMs?: number | null;
}

export interface NativeThreadSection {
  id: string;
  name: string;
  appearance?: { icon: string | null; color: string | null } | null;
}

export interface CodexLegacySidebarState {
  pinnedThreadIds: string[];
  projectlessThreadIds: string[];
  projectlessOutputDirs: Record<string, string>;
  localProjects: Array<{
    id: string;
    name: string;
    rootPaths: string[];
    createdAt?: number;
  }>;
  projectOrder: string[];
  threadProjectAssignments: Record<string, { projectKind?: string; projectId?: string }>;
}

export interface NativeThread {
  id: string;
  sessionId?: string;
  forkedFromId?: string | null;
  parentThreadId?: string | null;
  preview: string;
  ephemeral?: boolean;
  section?: NativeThreadSection | null;
  sectionEnteredAt?: number | null;
  projectId?: string | null;
  historyMode?: "legacy" | "paginated";
  modelProvider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  createdAt: number;
  updatedAt: number;
  recencyAt?: number | null;
  status: NativeThreadStatus;
  path?: string | null;
  cwd: string;
  name?: string | null;
  gitInfo?: { sha: string | null; branch: string | null; originUrl: string | null } | null;
  turns?: NativeTurn[];
  canAcceptDirectInput?: boolean | null;
}

export interface NativePendingServerRequest {
  requestId: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface NativeSkillMetadata {
  name: string;
  description: string;
  shortDescription?: string;
  interface?: {
    displayName?: string;
    shortDescription?: string;
    iconSmall?: string;
    iconLarge?: string;
    iconSmallUrl?: string | null;
    iconLargeUrl?: string | null;
    brandColor?: string;
    defaultPrompt?: string;
  };
  dependencies?: {
    tools: Array<{
      type: string;
      value: string;
      description?: string;
      transport?: string;
      command?: string;
      url?: string;
    }>;
  };
  path: string;
  scope: "user" | "repo" | "system" | "admin";
  enabled: boolean;
  pluginId?: string | null;
}

export interface NativeSkillListEntry {
  cwd: string;
  skills: NativeSkillMetadata[];
  errors: Array<{ path: string; message: string }>;
}

export interface NativePluginSummary {
  id: string;
  remotePluginId?: string | null;
  version?: string | null;
  localVersion?: string | null;
  name: string;
  source?: Record<string, unknown>;
  installed: boolean;
  installedAt?: number | null;
  enabled: boolean;
  installPolicy?: "NOT_AVAILABLE" | "AVAILABLE" | "INSTALLED_BY_DEFAULT";
  authPolicy?: "ON_INSTALL" | "ON_USE";
  availability?: "AVAILABLE" | "DISABLED_BY_ADMIN";
  disabledReason?: string | null;
  interface?: {
    displayName?: string | null;
    shortDescription?: string | null;
    longDescription?: string | null;
    developerName?: string | null;
    category?: string | null;
    capabilities?: string[];
    websiteUrl?: string | null;
    defaultPrompt?: string[] | null;
    brandColor?: string | null;
    logoUrl?: string | null;
    logoUrlDark?: string | null;
  } | null;
  keywords?: string[];
}

export interface NativePluginMarketplaceEntry {
  name: string;
  path: string | null;
  interface?: { displayName?: string | null } | null;
  plugins: NativePluginSummary[];
}

export interface NativePluginDetail {
  marketplaceName: string;
  marketplacePath: string | null;
  summary: NativePluginSummary;
  shareUrl?: string | null;
  description?: string | null;
  skills?: Array<{
    name: string;
    description: string;
    shortDescription?: string | null;
    path?: string | null;
    enabled: boolean;
  }>;
  hooks?: Array<{ key: string; eventName: string }>;
  apps?: Array<{
    id: string;
    name: string;
    description?: string | null;
    installUrl?: string | null;
    category?: string | null;
  }>;
  mcpServers?: string[];
  scheduledTasks?: Array<{
    key: string;
    name: string;
    prompt: string;
    schedule: Record<string, unknown>;
  }> | null;
}

export interface NativeAppInfo {
  id: string;
  name: string;
  description?: string | null;
  logoUrl?: string | null;
  logoUrlDark?: string | null;
  branding?: {
    category?: string | null;
    developer?: string | null;
    website?: string | null;
  } | null;
  installUrl?: string | null;
  isAccessible: boolean;
  isEnabled: boolean;
  pluginDisplayNames?: string[];
}

export interface NativeMcpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

export interface NativeMcpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

export interface NativeMcpServerStatus {
  name: string;
  runtimeStatus:
    | "notStarted"
    | "starting"
    | "connected"
    | "authenticationRequired"
    | "failed"
    | "cancelled"
    | "disabled"
    | null;
  pluginId?: string | null;
  httpOrigin?: string | null;
  serverInfo?: {
    name: string;
    title?: string | null;
    version: string;
    description?: string | null;
    websiteUrl?: string | null;
  } | null;
  tools: Record<string, NativeMcpTool>;
  toolsError?: string | null;
  resources: NativeMcpResource[];
  resourceTemplates?: Array<{
    uriTemplate: string;
    name: string;
    description?: string;
    mimeType?: string;
  }>;
  authStatus: "unknown" | "unsupported" | "notLoggedIn" | "bearerToken" | "oAuth";
}

export interface NativeHookMetadata {
  key: string;
  eventName: string;
  matcher: string | null;
  timeoutSec: number;
  statusMessage?: string | null;
  sourcePath: string;
  source: string;
  pluginId?: string | null;
  enabled: boolean;
  isManaged: boolean;
  trustStatus: "managed" | "untrusted" | "trusted" | "modified";
  handlerType: "command" | "mcpTool" | "prompt" | "agent";
  command?: string;
  async?: boolean;
  server?: string;
  tool?: string;
}

export interface NativeExternalMigrationItem {
  itemType: string;
  description: string;
  cwd: string | null;
  details?: {
    plugins?: Array<{ marketplaceName: string; pluginNames: string[] }>;
    skills?: Array<{ name: string }>;
    sessions?: Array<{ path: string; cwd: string; title: string | null }>;
    mcpServers?: Array<{ name: string }>;
    hooks?: Array<{ name: string }>;
    subagents?: Array<{ name: string }>;
    commands?: Array<{ name: string }>;
    memory?: string[];
  } | null;
}

export interface NativeAccountInfo {
  account:
    | { type: "apiKey" }
    | {
        type: "chatgpt";
        email: string | null;
        planType: string;
        workspaceName: string | null;
      }
    | { type: "amazonBedrock"; usesCodexManagedCredentials: boolean }
    | { type: "gcp" }
    | null;
  userId: string | null;
  requiresOpenaiAuth: boolean;
}

export interface NativeRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface NativeRateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  normalModelSlug?: string | null;
  primary: NativeRateLimitWindow | null;
  secondary: NativeRateLimitWindow | null;
  credits?: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}

export interface NativeRateLimitsResponse {
  ordinaryUsageAllowed?: boolean | null;
  rateLimits: NativeRateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, NativeRateLimitSnapshot> | null;
  accountId?: string | null;
}

export interface NativeUsageResponse {
  summary: {
    lifetimeTokens: number | null;
    peakDailyTokens: number | null;
    longestRunningTurnSec: number | null;
    currentStreakDays: number | null;
    longestStreakDays: number | null;
  };
  dailyUsageBuckets: Array<{ startDate: string; tokens: number }> | null;
}

export interface NativeExperimentalFeature {
  name: string;
  stage: "beta" | "underDevelopment" | "stable" | "deprecated" | "removed";
  displayName: string | null;
  description: string | null;
  announcement: string | null;
  enabled: boolean;
  defaultEnabled: boolean;
}

export interface NativePermissionProfile {
  id: string;
  description: string | null;
  allowed: boolean;
}

export interface NativeMemoryStatus {
  v2ConsolidatedThreads: number;
  v2Ready: boolean;
}

export interface NativeWindowsSandboxReadiness {
  status: "ready" | "notConfigured" | "updateRequired";
}

export interface NativeServerDiagnostics {
  process: {
    id: number;
    residentMemoryBytes: number | null;
    physicalFootprintBytes: number | null;
  };
  gauges: Array<{ name: string; value: number }>;
}

export interface NativeFuzzyFileMatch {
  root: string;
  path: string;
  match_type: "file" | "directory";
  file_name: string;
  score: number;
  indices: number[] | null;
}

export interface SubwakeAgentRoleEntry {
  id: string;
  revision: string;
  name: string;
  description: string;
  scope: "builtin" | "user" | "project";
  path: string;
  readOnly: boolean;
  model?: string;
  effort?: string;
  context?: string;
  isolation?: string;
  memory?: string;
  tools?: string[];
  disallowedTools?: string[];
  skills?: string[];
  checks?: string[];
  content: string;
}

export type ManagedAccountProvider =
  | "chatgpt"
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "aws"
  | "xai"
  | "kimi"
  | "qwen"
  | "openrouter"
  | "ollama"
  | "custom";

export interface ManagedAccountQuota {
  primaryUsedPercent: number | null;
  primaryResetsAt: number | null;
  secondaryUsedPercent: number | null;
  secondaryResetsAt: number | null;
  rateLimitReachedType?: string | null;
  ordinaryUsageAllowed?: boolean | null;
  creditsBalance?: string | null;
  creditsUnlimited?: boolean;
  updatedAt: number;
}

export interface ManagedAccount {
  id: string;
  kind: "chatgpt" | "api";
  provider: ManagedAccountProvider;
  label: string;
  email?: string | null;
  planType?: string | null;
  accountId?: string | null;
  baseUrl?: string | null;
  modelIds: string[];
  enabled: boolean;
  status: "active" | "ready" | "limited" | "disabled" | "needs_auth";
  quota?: ManagedAccountQuota | null;
  lastUsedAt?: number | null;
  createdAt: number;
}

export interface ManagedAccountAutoSwitchEvent {
  fromAccountId: string;
  fromLabel: string;
  toAccountId: string;
  toLabel: string;
  reason: string;
  at: number;
}

export interface AccountsState {
  autoManage: boolean;
  failoverThresholdPct: number;
  activeChatgptAccountId: string | null;
  pendingChatgptAdd: boolean;
  lastAutoSwitch?: ManagedAccountAutoSwitchEvent | null;
  accounts: ManagedAccount[];
}

export interface AddApiAccountInput {
  provider: Exclude<ManagedAccountProvider, "chatgpt">;
  label?: string;
  url: string;
  api_key?: string;
  protocol?: "" | "responses" | "chat_completions";
  model?: string;
  name?: string;
  context_window?: number;
  input_price?: number | null;
  output_price?: number | null;
  efforts?: string[];
  vision?: boolean;
}

/* ============================================================================
 * Subwake Rust Backend v1 Protocol Types (HTTP v1, Schema v3, SSE)
 * ========================================================================== */

export type V1HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface V1Health {
  status: "ready" | string;
  backend: "subwake" | string;
  api_version: number;
  version: string;
}

export interface V1Capabilities {
  api_version: number;
  backend_version?: string;
  schema_version?: number;
  features: string[];
  mcp_versions: string[];
  import_formats?: {
    chats?: string[];
    mcp?: string[];
  };
}

export interface V1ErrorPayload {
  error: {
    code: string;
    message: string;
  };
}

export type V1Decision = "ask" | "allow" | "deny";

export interface V1Permissions {
  write: V1Decision;
  shell: V1Decision;
  mcp: V1Decision;
}

export interface V1GlobalPermissions {
  permissions: V1Permissions;
  full_access?: boolean;
  supervisor_model_id?: string | null;
  revision: number;
}

export type V1GlobalPermissionPatch = Partial<V1Permissions> & { full_access?: boolean; supervisor_model_id?: string };

export interface CommandReview {
  tool: string;
  call_id: string;
  model_id: string;
  model_name: string;
  decision: V1Decision;
  reason: string;
  code?: string | null;
}

export interface CommandReviewEvent {
  seq: number;
  data: CommandReview;
  created_at: number;
}

export interface V1GlobalIntensitySettings {
  default_model_intensity: ModelIntensity;
  default_task_precision: TaskPrecision;
  model_prompt_overrides?: Record<string, string>;
  precision_prompt_overrides?: Record<string, string>;
  revision: number;
}

export interface V1IntensitySettingsUpdate {
  expected_revision?: number;
  default_model_intensity?: ModelIntensity;
  default_task_precision?: TaskPrecision;
  model_prompt_overrides?: Record<string, string>;
  precision_prompt_overrides?: Record<string, string>;
}

export interface V1IntensityTierCatalogEntry {
  id: string;
  level: number;
  builtin_prompt: string;
}

export interface V1IntensityCatalog {
  model_intensities: V1IntensityTierCatalogEntry[];
  task_precisions: V1IntensityTierCatalogEntry[];
}

export interface V1IntensitySettingsResponse {
  settings: V1GlobalIntensitySettings;
  catalog: V1IntensityCatalog;
}

export type V1PromptInjectionLayer = "developer" | "agents_md" | "user_prefix";

export interface V1PromptInjectionPreset {
  id: string;
  name: string;
  description: string;
  layer: V1PromptInjectionLayer;
  content: string;
  enabled_globally: boolean;
  updated_at: number;
}

export interface V1PromptInjectionSettings {
  developer_mode: boolean;
  enabled: boolean;
  layer: V1PromptInjectionLayer;
  content: string;
  presets: V1PromptInjectionPreset[];
  revision: number;
}

export interface V1CodexAgentsMdStatus {
  available: boolean;
  path?: string;
  bytes: number;
}

export interface V1PromptInjectionView {
  settings: V1PromptInjectionSettings;
  codex_agents_md: V1CodexAgentsMdStatus;
}

export interface V1CodexAgentsMdImport {
  path: string;
  content: string;
  truncated: boolean;
}

export interface V1ChatPromptInjection {
  inherit_global: boolean;
  enabled: boolean;
  layer: V1PromptInjectionLayer;
  content: string;
  active_preset_ids: string[];
  disabled_global_preset_ids: string[];
}

export interface V1ChatSettings {
  role_id?: string | null;
  model_id: string | null;
  effort: string | null;
  service_tier?: string | null;
  task_intensity?: TaskIntensity | null;
  model_intensity?: ModelIntensity | null;
  task_precision?: TaskPrecision | null;
  agent_mode?: "default" | "subwake" | "codex" | null;
  acp_worker_id?: string | null;
  acp_model?: string | null;
  acp_effort?: string | null;
  sandbox_mode?: string | null;
  collaboration_mode?: "default" | "plan" | null;
  web_search_enabled?: boolean;
  prompt_injection?: V1ChatPromptInjection | null;
  permissions: V1Permissions;
  permission_ceiling?: V1Permissions;
  skills: string[];
  mcp_servers: string[];
  manual_skills?: boolean;
  manual_mcp_servers?: boolean;
  plugins: string[];
}

export interface V1ProjectHooks {
  revision: string;
  approved: boolean;
  has_grant: boolean;
  files: Record<string, string>;
  rules: { event: string; matcher?: string; command: string; enabled: boolean; timeout_seconds: number }[];
}

export interface V1Project {
  id: string;
  title: string;
  root: string;
  manager_chat_id?: string | null;
}

export type V1ChatKind = "top" | "project" | "standalone" | "agent";
export type V1ChatMode = "workspace" | "quick";

export interface V1Chat {
  id: string;
  kind: V1ChatKind | string;
  mode?: V1ChatMode | string;
  title: string;
  project_id: string | null;
  parent_id: string | null;
  depth: number;
  settings: V1ChatSettings;
  archived: boolean;
  pinned: boolean;
  is_responsibility?: boolean;
  history_revision?: number;
  read_seq: number;
  created_at: number;
  updated_at: number;
}

export interface V1ChatListRow extends V1Chat {
  unread: number;
  run_state: V1RunState | null;
  search_match?: { seq: number; before: string; matched: string; after: string };
}

export type HistoryPoint = { message: number } | { input: { seq: number; after: number } };
export type HistoryRange = "all" | { between: { start: HistoryPoint; end: HistoryPoint } };

export interface HistoryCounts {
  message_count: number;
  tool_count: number;
}

export interface HistoryPreview extends HistoryCounts {
  preview: true;
  chat_id: string;
  history_revision: number;
  confirmation: string;
  paired: number;
}

export interface HistoryStatus {
  chat_id: string;
  activity?: { hidden: boolean; seqs: number[] };
  history_revision: number;
  undo: (HistoryCounts & { id: number; created_at: number }) | null;
}

/** Identifies the version of a local reminder the user actually replied to. */
export interface V1CommitmentRef {
  cid: string;
  change_seq: number;
  bound_rev: number;
}

export interface V1Input {
  text: string;
  files: string[];
  injected_prefix?: string | null;
  commitment_ref?: V1CommitmentRef | null;
}

export interface V1Call {
  id: string;
  name: string;
  arguments: string;
}

export type V1MessageItem =
  | ({ type: "user" } & V1Input)
  | { type: "assistant"; text: string; calls: V1Call[]; provider_items?: unknown[] }
  | { type: "tool"; call_id: string; name: string; output: unknown }
  | { type: "notice"; text: string };

export interface V1Message {
  seq: number;
  chat_id: string;
  run_id: string | null;
  item: V1MessageItem;
  created_at: number;
}

export interface V1InputReceipt {
  seq: number;
  run_id: string;
  request_id: string;
  item: V1MessageItem;
  user_authored: boolean;
  state: "pending" | "applied" | "closed";
  message_seq: number | null;
  accepted_after?: number;
  created_at: number;
}

export type V1RunState =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_workers"
  | "needs_recovery"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface V1Run {
  seq: number;
  id: string;
  chat_id: string;
  task_id: string | null;
  state: V1RunState;
  awaiting_reports?: boolean;
  rest_until?: number | null;
  up_next?: string | null;
  result_ready?: boolean;
  model_id: string;
  effort: string | null;
  steps: number;
  max_steps: number;
  answer_ready: boolean;
  error: string | null;
  cancel_requested: boolean;
  hop_count?: number;
  wakeup_cause?: string | null;
  silent?: boolean;
  started_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface V1TaskCheck {
  id: string;
  label?: string | null;
  command: string;
}

export interface V1TaskCheckResult {
  id: string;
  label?: string | null;
  command: string;
  status: "passed" | "failed" | "missing";
  matched_by?: "check_id" | "command";
  matched_call_id?: string | null;
  executed_command?: string | null;
  exit_code?: number | null;
  error?: string | null;
}

export type V1TaskKind =
  | "implementation"
  | "advisor_plan"
  | "advisor_copy"
  | "code_review"
  | "browser_research";

export type V1OrchestrationRole =
  | "lead"
  | "advisor"
  | "worker"
  | "reviewer"
  | "browser_research";

export interface V1RoleModelBinding {
  model_id?: string | null;
  effort?: string | null;
}

export interface V1RoleModelBindings {
  lead: V1RoleModelBinding;
  advisor: V1RoleModelBinding;
  worker: V1RoleModelBinding;
  reviewer: V1RoleModelBinding;
  browser_research: V1RoleModelBinding;
}

export interface V1ReviewGateConfig {
  enabled: boolean;
  max_rounds: number;
  default_effort: string;
  high_risk_effort: string;
  high_risk_patterns: string[];
  blocking_categories: string[];
}

export interface V1OrchestrationSettings {
  enabled: boolean;
  progress_wakeups?: "adaptive" | "all" | "manual_only";
  roles: V1RoleModelBindings;
  review_gate: V1ReviewGateConfig;
  ask_first_checklist: string[];
  global_rules?: string | null;
  role_rules: Record<string, string>;
  revision: number;
}

export interface V1OrchestrationSettingsUpdate {
  expected_revision?: number;
  enabled?: boolean;
  progress_wakeups?: V1OrchestrationSettings["progress_wakeups"];
  roles?: V1RoleModelBindings;
  review_gate?: V1ReviewGateConfig;
  ask_first_checklist?: string[];
  global_rules?: string;
  role_rules?: Record<string, string>;
}

export interface V1TaskSpec {
  lightweight?: boolean;
  request_id: string;
  title: string;
  brief: string;
  target_chat_id?: string | null;
  target_tier?: "manager" | "worker" | null;
  project_id?: string | null;
  model_id?: string | null;
  effort?: string | null;
  role_id?: string | null;
  model_intensity?: ModelIntensity | null;
  task_precision?: TaskPrecision | null;
  task_kind?: V1TaskKind | null;
  read_only?: boolean;
  review_round?: number | null;
  high_risk_paths?: string[];
  allow_extra_review_round?: boolean;
  required_capabilities?: string[];
  criteria?: string[];
  checks: Array<string | V1TaskCheck>;
  artifacts: string[];
  depends_on: string[];
  isolation?: "shared" | "worktree" | null;
  cli?: string | null;
  acp_worker_id?: string | null;
}

export type V1TaskState = "open" | "review" | "completed" | "failed" | "cancelled";

export interface V1Task {
  id: string;
  source_chat_id: string;
  target_chat_id: string;
  parent_task_id: string | null;
  supervisor_run_id?: string | null;
  spec: V1TaskSpec;
  state: V1TaskState;
  active_run_id: string | null;
  run_state: V1RunState | null;
  run_model_id: string | null;
  run_effort: string | null;
  result_message_seq: number | null;
  result_excerpt: string | null;
  blocked_dependencies: number;
  created_at: number;
  updated_at: number;
}

export interface V1TaskCommandEvidence {
  call_id: string;
  provider_call_id?: string | null;
  check_id?: string | null;
  command: string;
  exit_code: number | null;
  error?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  outcome_unknown?: boolean | number | null;
}

export interface V1TaskPrerequisiteEvidence {
  id: string;
  title: string;
  state: string;
  run_state: V1RunState | null;
  active_run_id: string | null;
  blocked_dependencies: number;
}

export interface V1TaskArtifactEvidence {
  id: string;
  path: string;
  sha256: string;
}

export interface V1ReviewFinding {
  id: string;
  task_id: string;
  finding_code: string;
  severity: "blocking" | "major" | "minor" | string;
  location: string;
  summary: string;
  status: "open" | "resolved" | "deferred" | "false_positive" | string;
  resolution_note?: string | null;
  resolved_commit?: string | null;
  round: number;
  created_at: number;
  updated_at: number;
}

export interface V1TaskEvidence {
  run_id: string;
  criteria?: string[];
  check_results?: V1TaskCheckResult[];
  passed_commands: string[];
  command_results: V1TaskCommandEvidence[];
  prerequisites: V1TaskPrerequisiteEvidence[];
  artifacts: V1TaskArtifactEvidence[];
  accepted_worker_tasks?: string[];
  missing_checks: string[];
  missing_artifacts: string[];
  findings?: V1ReviewFinding[];
  verified_commit?: string | null;
}

export interface V1TaskReport {
  seq: number;
  detail: string;
  created_at: number;
  pending: boolean;
}

export interface V1TaskDetail {
  task: V1Task;
  runs: V1Run[];
  evidence: V1TaskEvidence;
}

export interface V1ApprovalDetail {
  task_budget?: boolean;
  cache_guard?: TaskCacheGuard;
  budget?: TaskBudgetSegment;
  in_flight?: number;
  next_fresh?: number;
  next_total?: number;
  reserved_fresh?: number;
  reserved_total?: number;
  top_run?: number;
  usage?: { steps: number; input: number; cached: number; unknown_cache?: number; output: number; missing: number };
  trigger?: "cache_hit_rate" | "plan_cache_miss" | "paused" | "missing" | "fresh" | "total";
  limit?: number;
  shell_argument?: "cmd" | "command";
  remember_prefix?: string[];
  supervision?: CommandReview;
  review_override?: { task_id?: string; round: number };
  codex_questions?: RequestQuestion[];
  codex_question_ids?: string[];
  kind: "permission" | "question" | string;
  mode?: "ask" | "notice" | "fyi" | string;
  title?: string;
  text?: string;
  tool?: string;
  action?: string;
  command?: string;
  path?: string;
  summary?: string;
  question?: string;
  prompt?: string;
  options?: string[];
  recommend?: string;
  about?: string;
  dedupe_key?: string;
  arguments?: unknown;
  mcp?: {
    server_id: string;
    server_name: string;
    tool_name: string;
  };
  [key: string]: unknown;
}

export interface V1AgentNotice {
  id: string;
  dedupe_key?: string | null;
  kind: "notice" | "fyi" | string;
  title: string;
  text: string;
  about?: string | null;
  chat_id?: string | null;
  run_id?: string | null;
  responsibility_id?: string | null;
  acknowledged: boolean;
  created_at: number;
  updated_at: number;
}

export interface V1ImChannelSummary {
  id: string;
  kind: "feishu" | "dingtalk" | "wecom" | "slack" | "discord" | "webhook" | string;
  name: string;
  enabled: boolean;
  endpoint_url: string;
  has_secret: boolean;
  notify_kinds: string[];
  updated_at: number;
}

export interface V1ImChannelUpsert {
  kind: string;
  name: string;
  enabled?: boolean;
  endpoint_url?: string;
  expected_updated_at?: number;
  secret?: string | null;
  clear_secret?: boolean;
  notify_kinds?: string[];
}

export interface V1WakeupRollup {
  trigger_rule: string;
  cause: string;
  runs: number;
  silent_runs: number;
  failed_runs: number;
  max_hop: number;
  total_steps: number;
}

export interface V1WakeupItem {
  seq: number;
  run_id: string;
  chat_id: string;
  task_id?: string | null;
  state: string;
  model_id: string;
  steps: number;
  hop_count: number;
  silent: boolean;
  trigger_rule: string;
  cause: string;
  detail: Record<string, unknown>;
  error?: string | null;
  created_at: number;
}

export interface V1WakeupAudit {
  max_hop_limit: number;
  rollup: V1WakeupRollup[];
  items: V1WakeupItem[];
}

export interface V1AcpWorker {
  id: string;
  name: string;
  kind: string;
  command: string;
  args_json: string;
  enabled: boolean;
  protocol: "auto" | "cli" | "acp" | "desktop" | string;
  model?: string | null;
  env_json?: string;
  read_only_supported?: boolean;
  updated_at: number;
}

/** A user-visible thread from a specific desktop engine. */
export interface DesktopHarnessProject {
  id: string;
  name?: string | null;
  roots: string[];
}

export interface DesktopHarnessSession {
  cwd?: string | null;
  project_id?: string | null;
  command: string;
  title: string;
  updated?: string | number | null;
  model?: string | null;
  busy?: boolean;
  missing_transcript?: boolean;
  ambiguous_transcript?: boolean;
}

export interface V1DetectedCliAgent {
  kind: string;
  name: string;
  vendor?: string;
  description?: string;
  command: string;
  available: boolean;
  default_protocol?: string;
  desktop_channels?: Array<{ command: string; title: string }>;
  desktop_config?: string;
  installed?: boolean;
  supports_acp?: boolean;
  supports_stream_json?: boolean;
  supports_resume?: boolean;
  supports_read_only?: boolean;
  supports_model?: boolean;
  install_hint?: string;
}

export interface V1CliProbeResult {
  ok: boolean;
  resolved_command: string | null;
  version: string | null;
  effective_protocol: string;
  error: string | null;
}

export interface V1CachedCliProbe extends V1CliProbeResult {
  probed_at: number;
  worker_updated_at?: number;
}

export interface V1CliActiveTurn {
  task_id: string;
  worker_id: string;
  worker_name: string;
  worker_kind: string;
  protocol: string;
  run_id: string | null;
  chat_id: string | null;
  project_id: string | null;
  external_session_id: string | null;
  started_at: number;
  last_activity_at: number;
  idle_timeout_secs: number;
  max_timeout_secs: number;
  activity: string;
  step_count: number;
  output_chars: number;
  recent_steps: string[];
}

export interface V1CliStatusSnapshot extends V1CliActiveTurn {
  state: "running" | "succeeded" | "failed" | "timed_out" | "cancelled" | string;
  elapsed_secs?: number;
  idle_secs?: number;
  error?: string | null;
}

export interface V1CliSessionOverview {
  task_id: string;
  worker_id: string;
  worker_name: string;
  worker_kind: string;
  external_session_id: string;
  session_verified: boolean;
  reconnect_pending?: boolean;
  chat_id: string | null;
  chat_title: string | null;
  project_id: string | null;
  project_title: string | null;
  run_id: string | null;
  run_state: string | null;
  run_error: string | null;
  interrupted: boolean;
  active: boolean;
  last_checkpoint: string | null;
  updated_at: number;
}

export interface V1CliProfile {
  service_id: string;
  service_name?: string;
  model: string;
  effort?: string | null;
  extras?: Record<string, string | number | boolean>;
}

export interface V1CliConfig {
  profiles: V1CliProfile[];
  active: V1CliProfile | null;
  updated_at: number;
  file_name: string;
  content: string;
  draft?: V1CliProfile;
  ok?: boolean;
  elapsed_ms?: number;
}

export interface V1AcpWorkersResponse {
  cli_profiles?: Record<string, V1CliProfile>;
  items: V1AcpWorker[];
  detected: V1DetectedCliAgent[];
  active_turns?: V1CliActiveTurn[];
  probes?: Record<string, V1CachedCliProbe>;
  recent_sessions?: V1CliSessionOverview[];
}

export interface V1Approval {
  id: string;
  run_id: string;
  call_id: string;
  chat_id: string;
  task_id: string | null;
  detail: V1ApprovalDetail;
  state: "pending" | "approved" | "denied" | string;
  created_at: number;
  resolved_at: number | null;
  answer: string | null;
}

export interface V1UncertainCall {
  id: string;
  call: V1Call;
}

export type V1Wire = "responses" | "chat_completions" | "anthropic" | "gemini";
export type V1ModelAuth = "api" | "chatgpt";

export interface V1ServiceTierOption {
  id: string;
  name: string;
  description?: string | null;
}

export type ContextSelection = { mode: "default" } | { mode: "maximum" } | { mode: "custom"; tokens: number };
export interface RunTokenCounts {
  transport?: { prefix: string; transport: string; bytes: number; retries: number; time: number };
  delta_requests?: number;
  reconnects?: number;
  requests: number;
  input: number;
  output: number;
  context_requests?: number;
  context_tokens?: number;
  measured_input: number;
  cached: number;
  missing_input: number;
  missing_output: number;
  partial: boolean;
}

export interface TaskCacheGuard {
  samples: number;
  window_size: number;
  measured_input: number;
  cached: number;
  avg_input: number;
  min_hit_percent: number;
  bands: [number, number][];
}

export interface TaskBudgetSegment {
  cache_guard?: TaskCacheGuard;
  members: number;
  fresh: number;
  total: number;
  missing: number;
  context_tokens: number;
  segment: number;
}

export interface RunUsage {
  task_budget?: TaskBudgetSegment | null;
  direct: RunTokenCounts;
  total: RunTokenCounts;
  workers: RunTokenCounts;
  last: RunTokenCounts;
  worker_runs: number;
  previous?: boolean;
  worker_details?: Array<{ seq: number; title: string | null; counts: RunTokenCounts }>;
  visual?: V1ApprovalDetail["usage"] | null;
}

export interface ContextUsage {
  history_only?: boolean;
  model_id: string;
  window_model_id?: string;
  trigger_ceiling?: number;
  /** Null if the latest provider response supplied no window token count. */
  used: number | null;
  estimated: boolean;
  trigger?: number;
  window?: number;
}

export interface V1ModelSpec {
  context_policy?: {
    default_tokens: number;
    max_tokens: number;
    effective_percent: number;
    selection: ContextSelection;
  };
  name: string;
  model: string;
  url: string;
  wire: V1Wire;
  auth?: V1ModelAuth;
  context_tokens: number;
  efforts: string[];
  service_tiers?: V1ServiceTierOption[];
  image_input: boolean;
  audio_input?: boolean;
  video_input?: boolean;
  persistent_mode?: "native" | "local" | "off";
  default_reasoning_level?: string | null;
  input_price?: number | null;
  output_price?: number | null;
  api_key_env?: string | null;
  stream: boolean;
  paused?: boolean;
}

export interface V1ChatgptAccount {
  id: string;
  email?: string | null;
  plan_type?: string | null;
  status: "legacy" | "pending" | "consent" | "connected" | "reauthorize" | "signed_out";
  expires_at: number | null;
  updated_at: number;
  is_active: boolean;
  limited: boolean;
}

export interface V1ChatgptAuthStatus {
  connected: boolean;
  status: V1ChatgptAccount["status"] | "disconnected";
  account: V1ChatgptAccount | null;
  active_account_id?: string | null;
  accounts?: V1ChatgptAccount[];
  pending_login?: { expires_at: number } | null;
  model_count: number;
}

export interface V1ChatgptSyncModelsResponse {
  models: V1Model[];
  model_count: number;
}

export interface V1Model {
  id: string;
  /** Resolved by the desktop UI, never written into the model configuration. */
  providerName?: string;
  spec: V1ModelSpec;
  encrypted_key: boolean;
  service_id?: string | null;
  last_probe?: { ok: boolean; checked_at: number } | null;
}

export interface V1ModelInput {
  context_selection?: ContextSelection;
  spec: V1ModelSpec;
  api_key?: string | null;
  clear_secret?: boolean;
  rebind_credential?: boolean;
  service_id?: string | null;
}

export interface V1ModelService {
  id: string;
  name: string;
  url: string;
  api_key_env: string | null;
  encrypted_key: boolean;
  created_at: number;
}

export interface V1ServiceInput {
  allow_insecure_http?: boolean;
  name: string;
  url: string;
  api_key_env?: string | null;
  api_key?: string | null;
  clear_secret?: boolean;
}

export interface V1DiscoveredModel {
  id: string;
  registered_model_ids: string[];
  efforts?: string[] | null;
}

export interface V1ServiceDiscoverResponse {
  service_id: string;
  models: V1DiscoveredModel[];
  truncated: boolean;
}

export interface V1CapabilityObservation {
  rejected?: boolean;
  fallback_to?: string | null;
  status: "verified" | "failed" | string;
  detail: string;
  checked_at: number;
}

export interface V1ModelCapabilities {
  checks: Record<string, V1CapabilityObservation>;
  overrides: Record<string, boolean>;
}

export interface V1AgentArchitectureSettings {
  architecture: "checkpoint" | "rolling_history" | "ledger" | "codex";
  compact_after_tokens: number;
  retain_recent_tokens: number;
}

export type V1CacheGuardMode = "interrupt" | "daily_report";

export interface V1CacheGuardSettings {
  mode: V1CacheGuardMode;
}

export interface V1SummarySettings {
  model_id: string | null;
  automatic: boolean;
}

export interface V1Summary {
  chat_id: string;
  kind: string;
  through_seq: number;
  through_offset: number;
  attempted_seq: number;
  text: string;
  model_id: string;
  error: string | null;
  updated_at: number;
}

export interface V1PromptSummaryView {
  summary: V1Summary | null;
  target_seq: number;
  total_prompts?: number;
  covered_prompts?: number;
  partial: boolean;
}

export interface V1Skill {
  root?: string;
  id: string;
  name: string;
  description: string;
  directory?: string;
  path?: string;
  body?: string;
  resources?: string[];
}

export type V1McpTransport =
  | {
      type: "stdio";
      command: string;
      args: string[];
      env?: Record<string, string>;
      cwd?: string | null;
    }
  | {
      type: "http";
      url: string;
      bearer_env?: string | null;
      headers_env?: Record<string, string>;
      oauth?: {
        client_id?: string | null;
        scopes?: string[];
      } | null;
    };

export interface V1McpEntry {
  id: string;
  spec: {
    name: string;
    transport: V1McpTransport;
  };
}

export interface V1McpProbeResult {
  id: string;
  connection: {
    version: string;
    dialect: "per_request" | "initialize" | string;
    capabilities?: Record<string, unknown>;
  };
  tools: Array<{
    name: string;
    description?: string | null;
    inputSchema?: unknown;
  }>;
}

export interface V1McpOAuthStatus {
  pending_until?: number | null;
  status: "disconnected" | "connected" | "expired" | "unavailable" | "not_applicable" | string;
  expires_at?: number | null;
  scope?: string | null;
}

export interface V1PluginReportEntry {
  kind: string;
  name: string;
  status:
    | "available"
    | "authorization_required"
    | "requires_configuration"
    | "requires_adapter"
    | string;
  detail: string;
}

export interface V1Plugin {
  id: string;
  name: string;
  description: string;
  skills: string[];
  mcp_servers: string[];
  snapshot?: string | null;
  format?: string | null;
  enabled_by_default?: "coordinator";
  report?: V1PluginReportEntry[] | Record<string, unknown> | null;
}

export interface V1PluginPreviewResponse {
  plugin: V1Plugin;
  preview: true;
  preview_digest: string;
  skills: V1Skill[];
  mcp_servers: V1McpEntry[];
}

export type V1ChatImportFormat =
  | "codex_jsonl"
  | "claude_jsonl"
  | "opencode_json"
  | "gemini_session"
  | "portable_json";

export type V1McpImportFormat =
  | "mcp_json"
  | "codex_toml"
  | "opencode_jsonc"
  | "gemini_settings";

export interface V1McpImportResponse {
  preview: boolean;
  preview_digest?: string;
  format?: V1McpImportFormat | string;
  mcp_servers: V1McpEntry[];
  report: Array<{ kind?: string; name?: string; status?: string; detail?: string } | string>;
}

export interface V1SkillImportEntry {
  name: string;
  id: string | null;
  status: "ready" | "imported" | "already_imported" | "requires_configuration" | string;
  files: number;
  bytes: number;
  detail: string | null;
}

export interface V1SkillImportResponse {
  preview: boolean;
  checks_ids?: boolean;
  entries: V1SkillImportEntry[];
}

export interface V1ChatImportEntry {
  file: string;
  source_digest?: string | null;
  title: string | null;
  format: V1ChatImportFormat | string | null;
  status: "ready" | "imported" | "already_imported" | "requires_configuration" | string;
  chat_id: string | null;
  message_count: number;
  skipped_records: number;
  detail: string | null;
}

export interface V1ChatImportResponse {
  preview: boolean;
  entries: V1ChatImportEntry[];
}

export interface V1ExtensionsCatalog {
  manual_selection?: boolean;
  skills: V1Skill[];
  mcp_servers: V1McpEntry[];
  plugins: V1Plugin[];
}

export interface V1ProjectContext {
  instructions: Array<{ path: string; text: string }>;
  skills: V1Skill[];
  skipped: Array<{ path?: string; reason?: string } | string>;
}

export interface V1Role {
  id: string;
  preview_digest?: string;
  replaces_existing?: boolean;
  name: string;
  description: string;
  instructions: string;
  model_hint: string | null;
  model_id: string | null;
  effort: string | null;
  tools: string[] | null;
  disallowed_tools: string[];
  permissions: V1Permissions;
  skills: string[];
  mcp_servers: string[] | null;
  completion_checks: string[];
  report: string[];
}

export interface V1LegacyImportEntry {
  name: string;
  status: string;
  id: string | null;
  detail: string;
}

export interface V1LegacyImportResponse {
  preview: boolean;
  preview_digest?: string;
  entries: V1LegacyImportEntry[];
}

/** Desktop component of an installed plugin (extensions.subwake.desktop). */
export interface DesktopPluginComponent {
  id: string;
  name: string;
  version: string | null;
  description: string;
  capabilities: string[];
  enabled: boolean;
  active: boolean;
  status: { text: string; tone: string } | null;
  actions: { id: string; title: string }[];
  error: string | null;
}

export interface V1File {
  id: string;
  chat_id: string;
  run_id: string | null;
  name: string;
  media_type: string;
  bytes: number;
  sha256: string;
  workspace_path: string | null;
  created_at: number;
}

export interface V1FileContentResult {
  file: V1File;
  base64?: string;
  dataUrl?: string;
  text?: string;
  truncated?: boolean;
}

export interface V1SvgDocument {
  path: string;
  name: string;
  revision: string;
  text: string;
}

export type V1SvgReadResponse =
  | ({ unchanged: true; read_only: boolean } & Partial<V1SvgDocument>)
  | ({ unchanged?: false; read_only: boolean } & V1SvgDocument);

export type V1SvgSaveResponse =
  | ({ conflict: true; document: V1SvgDocument })
  | ({ conflict?: false } & V1SvgDocument);

export interface V1Event {
  seq: number;
  kind: string;
  chat_id: string | null;
  run_id: string | null;
  task_id: string | null;
  data: Record<string, unknown>;
  created_at: number;
}

export interface ChatMessageJump {
  chatId: string;
  seq: number;
  nonce: number;
}

export interface V1StreamStatusPayload {
  state: "connected" | "reconnecting" | "disconnected" | "resync";
  cursor?: number;
  error?: string;
}

export interface V1CoordinatorProfile {
  name: string;
  configured_at: number;
  revision: number;
}

export interface V1Snapshot {
  cursor: number;
  top_chat_id: string;
  coordinator_name?: string | null;
  coordinator_profile?: V1CoordinatorProfile;
  projects: V1Project[];
  chats: V1ChatListRow[];
  chats_next_cursor: string | null;
  tasks: V1Task[];
  tasks_next_cursor: string | null;
  runs: V1Run[];
  approvals: V1Approval[];
  models: V1Model[];
  model_preferences?: (string | null)[];
  default_model_id?: string | null;
  global_permissions?: V1GlobalPermissions;
  intensity_settings?: V1GlobalIntensitySettings;
  orchestration_settings?: V1OrchestrationSettings;
  prompt_injection_settings?: V1PromptInjectionSettings;
  summary_settings: V1SummarySettings;
}

export type ChatFileCategory =
  | "folder"
  | "image"
  | "svg"
  | "pdf"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "archive"
  | "audio"
  | "video"
  | "code"
  | "file";

export interface LocalFileChildInfo {
  path: string;
  name: string;
  isDir: boolean;
  exists: boolean;
  bytes?: number | null;
  modifiedAt?: number | null;
  ext?: string;
  category?: ChatFileCategory;
  childCount?: number | null;
  thumbnailUrl?: string | null;
}

export interface LocalFileInspectResult {
  path: string;
  name?: string;
  isDir?: boolean;
  exists: boolean;
  bytes?: number | null;
  modifiedAt?: number | null;
  ext?: string;
  category?: ChatFileCategory;
  thumbnailUrl?: string | null;
  childCount?: number | null;
  dirCount?: number | null;
  fileCount?: number | null;
  children?: LocalFileChildInfo[] | null;
  childrenUnavailable?: boolean;
}

export interface LocalFilePreviewResult extends MediaPreview {
  previewable: boolean;
  truncated?: boolean;
}

export interface PresentedChatFileItem {
  path: string;
  name: string;
  label?: string | null;
  description?: string | null;
  is_dir: boolean;
  exists: boolean;
  bytes?: number | null;
  modified_at?: number | null;
  ext?: string;
  category?: ChatFileCategory;
  child_count?: number | null;
  dir_count?: number | null;
  file_count?: number | null;
  children?: Array<{
    path: string;
    name: string;
    is_dir: boolean;
    exists?: boolean;
    bytes?: number | null;
    ext?: string;
    category?: ChatFileCategory;
    child_count?: number | null;
  }> | null;
}

export interface PresentedChatFilesPayload {
  ok?: boolean;
  kind: "chat_files";
  title?: string | null;
  count?: number;
  items: PresentedChatFileItem[];
  missing?: string[];
}

export interface SubwakeDesktopBridge {
  readonly developmentBuild?: boolean;
  request<T = unknown>(
    path: string,
    body?: unknown,
    options?: { requestId?: string; timeout?: number; target?: "coordinator" | "runtime" }
  ): Promise<T>;
  abort(requestId: string): Promise<void>;
  pickFolder(): Promise<{ canceled: boolean; path?: string; label?: string }>;
  pickFiles(options?: {
    multiple?: boolean;
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }): Promise<{
    canceled: boolean;
    files: Array<{ path: string; name: string; size: number; isImage: boolean }>;
  }>;
  listProjects(): Promise<LocalProject[]>;
  saveProjects(projects: LocalProject[]): Promise<LocalProject[]>;
  openPathSafe(targetPath: string, revealOnly?: boolean): Promise<{ ok: boolean; revealed?: boolean; opened?: boolean }>;
  inspectLocalPaths?(
    paths: string[],
    options?: {
      includeThumbnails?: boolean;
      includeChildren?: boolean;
      maxChildren?: number;
    }
  ): Promise<LocalFileInspectResult[]>;
  previewLocalFile?(targetPath: string): Promise<LocalFilePreviewResult>;
  startFileDrag?(targetPath: string): void;
  getPathForFile?(file: File): string;
  openExternal(url: string): Promise<{ ok: boolean }>;
  windowAction(action: "minimize" | "maximize" | "close" | "getState"): Promise<WindowStateInfo>;
  onWindowState(listener: (state: WindowStateInfo) => void): () => void;
  onMenuCommand(listener: (command: string) => void): () => void;
  ensureBackend(): Promise<{ ok: boolean; status?: string; error?: string }>;
  // Subwake Agent Role TOML files (safely scoped to builtin/user/project agent dirs)
  listAgentRoles(projectCwd?: string | null): Promise<SubwakeAgentRoleEntry[]>;
  saveAgentRole(input: {
    scope: "user" | "project";
    fileName: string;
    content: string;
    expectedRevision?: string;
    projectCwd?: string | null;
  }): Promise<SubwakeAgentRoleEntry>;
  deleteAgentRole(targetPath: string, expectedRevision: string): Promise<{ ok: boolean }>;
  // Tray / desktop preferences
  setTraySettings?(opts: { closeToTray?: boolean }): Promise<{ ok: boolean; closeToTray: boolean }>;
  getTraySettings?(): Promise<{ closeToTray: boolean }>;
  getDesktopPreferences?(): Promise<DesktopPreferences>;
  setDesktopPreferences?(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences>;
  getUpdateStatus?(): Promise<DesktopUpdateStatus>;
  checkForUpdate?(): Promise<DesktopUpdateStatus>;
  setUpdatePreferences?(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdateStatus>;
  installUpdate?(): Promise<void>;
  onUpdateStatus?(listener: (status: DesktopUpdateStatus) => void): () => void;
  // Desktop notifications
  sendNotification?(payload: DesktopNotificationPayload): Promise<{ ok: boolean }>;
  onNotificationClick?(listener: (payload: DesktopNotificationClickPayload) => void): () => void;
  // Workspace Git inspection & interactive actions & external dev apps
  gitStatus?(cwd: string): Promise<GitStatusResponse>;
  gitDiff?(cwd: string, filePath?: string | null, staged?: boolean): Promise<GitDiffResponse>;
  gitStage?(cwd: string, paths?: string[], all?: boolean): Promise<GitActionResult>;
  gitUnstage?(cwd: string, paths?: string[], all?: boolean): Promise<GitActionResult>;
  gitDiscard?(cwd: string, filePath: string, untracked?: boolean): Promise<GitActionResult>;
  gitBranches?(cwd: string): Promise<{ branches: GitBranchInfo[] }>;
  gitSwitchBranch?(cwd: string, branch: string, create?: boolean): Promise<GitActionResult>;
  gitCommit?(cwd: string, message: string, expectedStaged: GitFileChange[], confirmedTree?: string): Promise<GitActionResult>;
  openInApp?(
    cwd: string,
    target: "terminal" | "vscode" | "cursor" | "explorer"
  ): Promise<WorkspaceLaunchResult>;
  saveMarkdownFile?(defaultName: string, content: string): Promise<{ canceled: boolean; path?: string }>;
  saveSvgCopy?(name: string, content: string): Promise<{ canceled?: boolean; path?: string; error?: "exists" | "extension" }>;
  saveFollowupsFile?(defaultName: string, content: string): Promise<{ canceled: boolean; path?: string }>;
  // Scoped $CODEX_HOME/config.toml read/write
  readCodexConfig?(): Promise<CodexRawConfigFile>;
  saveCodexConfig?(content: string, revision: string): Promise<{ ok: boolean; path: string; revision: string }>;
  // Dynamic tray status tooltip
  setTrayStatus?(info: TrayStatusInfo): Promise<{ ok: boolean }>;
  // Local scheduled automations
  listAutomations?(): Promise<AutomationItem[]>;
  saveAutomation?(item: Partial<AutomationItem> & { name: string; cwd: string; prompt: string; schedule: AutomationSchedule }): Promise<AutomationItem>;
  setAutomationEnabled?(id: string, enabled: boolean): Promise<AutomationItem>;
  deleteAutomation?(id: string): Promise<{ ok: boolean }>;
  runAutomationNow?(id: string): Promise<{ ok: boolean; run?: AutomationRunRecord; error?: string }>;
  onAutomationsUpdated?(listener: (items: AutomationItem[]) => void): () => void;
  // Multi-account & multi-provider priority pool
  listAccounts?(): Promise<AccountsState>;
  addApiAccount?(input: AddApiAccountInput): Promise<{ ok: boolean; account?: ManagedAccount; state: AccountsState }>;
  updateAccount?(id: string, patch: { label?: string; enabled?: boolean }): Promise<AccountsState>;
  removeAccount?(id: string, deleteModels?: boolean): Promise<AccountsState>;
  reorderAccounts?(orderedIds: string[]): Promise<AccountsState>;
  activateAccount?(id: string): Promise<AccountsState>;
  setAccountsAutoManage?(opts: { autoManage?: boolean; failoverThresholdPct?: number }): Promise<AccountsState>;
  syncAccounts?(opts?: { checkFailover?: boolean }): Promise<AccountsState>;
  onAccountsUpdated?(listener: (state: AccountsState) => void): () => void;
  // Subwake Rust Backend v1 IPC (Bearer token held exclusively in Electron main process)
  v1Request?<T = unknown>(
    method: V1HttpMethod,
    path: string,
    body?: unknown,
    options?: { requestId?: string; timeout?: number }
  ): Promise<T>;
  v1Capabilities?(): Promise<V1Capabilities>;
  v1FileContent?(fileId: string, previewOnly?: boolean): Promise<V1FileContentResult>;
  v1SaveFile?(fileId: string): Promise<SaveAttachmentResult>;
  v1OpenFile?(opts: { fileId: string; reveal?: boolean; workspaceRoot?: string | null }): Promise<{ ok: boolean; revealed?: boolean; opened?: boolean; path?: string }>;
  v1UploadLocalFile?(chatId: string, filePath: string): Promise<V1File>;
  listDesktopPlugins?(): Promise<DesktopPluginComponent[]>;
  setDesktopPluginEnabled?(id: string, enabled: boolean): Promise<DesktopPluginComponent>;
  runDesktopPluginAction?(id: string, action: string): Promise<DesktopPluginComponent>;
  onDesktopPluginsChanged?(listener: () => void): () => void;
  v1StreamStart?(afterSeq?: number): Promise<{ ok: boolean; cursor: number }>;
  v1StreamStop?(): Promise<{ ok: boolean }>;
  onV1Event?(listener: (event: V1Event) => void): () => void;
  onV1StreamStatus?(listener: (status: V1StreamStatusPayload) => void): () => void;
  v1StartMcpOAuth?(serverId: string): Promise<{ ok: boolean; expires_at?: number }>;
  v1StartChatgptLogin?(options?: { account_id?: string; consent?: boolean }): Promise<{ ok: boolean; expires_at?: number; callback_port?: number }>;
  pickSingleFile?(options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<{ canceled: boolean; path?: string; name?: string }>;
  // Subwake Built-in Chromium Browser (embedded WebContentsView)
  openBuiltinBrowser?(url?: string): Promise<BuiltinBrowserStatus>;
  getBuiltinBrowserStatus?(): Promise<BuiltinBrowserStatus>;
  previewBuiltinBrowserTab?(id: string, url: string): Promise<string | null>;
  runBuiltinBrowserAction?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  setBuiltinBrowserViewport?(rect: BuiltinBrowserViewportRect): Promise<BuiltinBrowserStatus>;
  onBuiltinBrowserStatus?(listener: (status: BuiltinBrowserStatus) => void): () => void;
  onBuiltinBrowserReveal?(listener: (req: BuiltinBrowserRevealPayload) => void): () => void;
}

declare global {
  interface Window {
    subwake?: SubwakeDesktopBridge;
  }
}
