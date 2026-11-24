/* Exact TypeScript contract matching codex-rs/codey-runtime HTTP API & Electron IPC. */

export type LocalePreference = "system" | "zh-CN" | "en-US";
export type ResolvedLocale = "zh-CN" | "en-US";
export type ThemePreference = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";

export type TaskIntensity =
  | "light"
  | "basic"
  | "standard"
  | "deep"
  | "very_high"
  | "extreme";

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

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
}

export interface SessionsResponse {
  revision: number;
  sessions: SessionSummary[];
}

export interface AttachmentMeta {
  index: number;
  name: string;
  kind: "svg" | "image" | "file";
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
}

export interface TaskOutputArtifact {
  path: string;
  bytes: number;
  sha1: string;
}

export interface AgentTask {
  id: string;
  request_id: string;
  title: string;
  instructions: string;
  depends_on: string[];
  state: "pending" | "ready" | "running" | "completed" | "failed" | "cancelled";
  owner: string | null;
  lease: string | null;
  run_id: string | null;
  checks: string[];
  outputs: TaskOutputArtifact[];
  result: string | null;
  created_at: number;
  updated_at: number;
  cwd: string;
  root_thread_id?: string;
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
  retry_error?: string;
  error?: string | null;
  started_at?: number;
  updated_at?: number;
  task_summary?: string;
  reasoning_summary?: string;
  latest_reply?: string;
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
}

export interface PendingInboxItem {
  id: string;
  kind: "user" | "worker";
  status: "queued" | "uncertain" | "error";
  error: string | null;
}

export interface SessionEvent {
  seq: number;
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
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: (NativeModelEffort | string)[];
  supported_reasoning_efforts?: (NativeModelEffort | string)[];
}

export interface LiveThreadActivity {
  id?: string;
  status?: string;
  tool?: string;
  activity?: string | null;
  retrying?: boolean;
  retries?: number;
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
  protocol: "responses" | "chat_completions";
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
  name: string;
  model: string;
  source: "api" | "openai";
  efforts?: string[];
  context_window?: number | null;
}

export interface ModelConnections {
  chatgpt: boolean;
  openai: boolean;
  ready?: boolean;
  loginPending?: boolean;
  models: CustomModelPublic[];
  preferenceModels: PreferenceModel[];
  modelPreferences: (string | null)[];
  promptSummaryModel: string | null;
  workspace: string;
  looseWorkspace: string;
}

export interface MediaPreview {
  name: string;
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
  | { session_id: string; path: string };

export interface SvgDocumentData {
  path: string;
  name: string;
  revision: string;
  text: string;
}

export type SvgReadResponse =
  | { unchanged: true }
  | (SvgDocumentData & { unchanged?: false });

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
  platform: string;
}

/* -------------------------------------------------------------------------- */
/* Multi-Page Navigation & Native Codex JSON-RPC v2 Protocol Types            */
/* -------------------------------------------------------------------------- */

export type AppPageId =
  | "codey"
  | "codex"
  | "skills"
  | "plugins"
  | "mcp"
  | "agents"
  | "automations"
  | "monitor"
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
}

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  sessionId?: string;
  threadId?: string;
  page?: AppPageId;
  urgent?: boolean;
}

export interface DesktopNotificationClickPayload {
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

export interface CodeyAgentRoleEntry {
  id: string;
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

export interface CodeyDesktopBridge {
  request<T = unknown>(
    path: string,
    body?: unknown,
    options?: { requestId?: string; timeout?: number; target?: "coordinator" | "runtime" }
  ): Promise<T>;
  abort(requestId: string): Promise<void>;
  pickFolder(): Promise<{ canceled: boolean; path?: string; label?: string }>;
  pickFiles(): Promise<{ canceled: boolean; files: Array<{ path: string; name: string; size: number; isImage: boolean }> }>;
  listProjects(): Promise<LocalProject[]>;
  saveProjects(projects: LocalProject[]): Promise<LocalProject[]>;
  openPathSafe(targetPath: string, revealOnly?: boolean): Promise<{ ok: boolean; revealed?: boolean; opened?: boolean }>;
  openExternal(url: string): Promise<{ ok: boolean }>;
  windowAction(action: "minimize" | "maximize" | "close" | "getState"): Promise<WindowStateInfo>;
  onWindowState(listener: (state: WindowStateInfo) => void): () => void;
  onMenuCommand(listener: (command: string) => void): () => void;
  ensureBackend(): Promise<{ ok: boolean; status?: string; error?: string }>;
  // Native Codex app-server JSON-RPC 2.0 channel
  nativeRpc<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeout?: number }
  ): Promise<T>;
  nativeRespond(
    requestId: string | number,
    result: unknown,
    error?: { code: number; message: string }
  ): Promise<{ ok: boolean }>;
  getNativeStatus(): Promise<NativeBackendStatus>;
  restartNative(): Promise<NativeBackendStatus>;
  onNativeEvent(listener: (event: NativeEventPayload) => void): () => void;
  // CodeY Agent Role TOML files (safely scoped to builtin/user/project agent dirs)
  listAgentRoles(projectCwd?: string | null): Promise<CodeyAgentRoleEntry[]>;
  saveAgentRole(input: {
    scope: "user" | "project";
    fileName: string;
    content: string;
    projectCwd?: string | null;
  }): Promise<CodeyAgentRoleEntry>;
  deleteAgentRole(targetPath: string): Promise<{ ok: boolean }>;
  // Tray / desktop preferences
  setTraySettings?(opts: { closeToTray?: boolean }): Promise<{ ok: boolean; closeToTray: boolean }>;
  getTraySettings?(): Promise<{ closeToTray: boolean }>;
  getDesktopPreferences?(): Promise<DesktopPreferences>;
  setDesktopPreferences?(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences>;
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
  gitCommit?(cwd: string, message: string): Promise<GitActionResult>;
  openInApp?(
    cwd: string,
    target: "terminal" | "vscode" | "cursor" | "explorer"
  ): Promise<{ ok: boolean; error?: string }>;
  saveMarkdownFile?(defaultName: string, content: string): Promise<{ canceled: boolean; path?: string }>;
  // Scoped $CODEX_HOME/config.toml & .codex-global-state.json sidebar read
  readCodexConfig?(): Promise<CodexRawConfigFile>;
  saveCodexConfig?(content: string): Promise<{ ok: boolean; path: string }>;
  readCodexSidebarState?(): Promise<CodexLegacySidebarState>;
  // Dynamic tray status tooltip
  setTrayStatus?(info: { running?: number; unread?: number; approvals?: number }): Promise<{ ok: boolean }>;
  // Local scheduled automations
  listAutomations?(): Promise<AutomationItem[]>;
  saveAutomation?(item: Partial<AutomationItem> & { name: string; cwd: string; prompt: string; schedule: AutomationSchedule }): Promise<AutomationItem>;
  deleteAutomation?(id: string): Promise<{ ok: boolean }>;
  runAutomationNow?(id: string): Promise<{ ok: boolean; run?: AutomationRunRecord; error?: string }>;
  onAutomationsUpdated?(listener: (items: AutomationItem[]) => void): () => void;
  // Multi-account & multi-provider priority pool
  listAccounts?(): Promise<AccountsState>;
  addChatgptAccount?(label?: string): Promise<{ ok: boolean; state?: AccountsState }>;
  cancelChatgptAccountAdd?(): Promise<{ ok: boolean; state?: AccountsState }>;
  addApiAccount?(input: AddApiAccountInput): Promise<{ ok: boolean; account?: ManagedAccount; state: AccountsState }>;
  updateAccount?(id: string, patch: { label?: string; enabled?: boolean }): Promise<AccountsState>;
  removeAccount?(id: string, deleteModels?: boolean): Promise<AccountsState>;
  reorderAccounts?(orderedIds: string[]): Promise<AccountsState>;
  activateAccount?(id: string): Promise<AccountsState>;
  setAccountsAutoManage?(opts: { autoManage?: boolean; failoverThresholdPct?: number }): Promise<AccountsState>;
  syncAccounts?(opts?: { checkFailover?: boolean }): Promise<AccountsState>;
  onAccountsUpdated?(listener: (state: AccountsState) => void): () => void;
}

declare global {
  interface Window {
    codey?: CodeyDesktopBridge;
  }
}
