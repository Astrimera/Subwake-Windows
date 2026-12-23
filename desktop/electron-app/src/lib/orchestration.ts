import type {
  V1Model,
  V1OrchestrationRole,
  V1OrchestrationSettings,
  V1ReviewGateConfig,
  V1RoleModelBindings,
  V1TaskKind,
} from "../types/protocol";

export interface OrchestrationRoleMeta {
  id: V1OrchestrationRole;
  labelKey: string;
  descKey: string;
  readOnlyDefault: boolean;
}

export const ORCHESTRATION_ROLES: readonly OrchestrationRoleMeta[] = [
  {
    id: "lead",
    labelKey: "orchestration.roles.lead.label",
    descKey: "orchestration.roles.lead.desc",
    readOnlyDefault: false,
  },
  {
    id: "advisor",
    labelKey: "orchestration.roles.advisor.label",
    descKey: "orchestration.roles.advisor.desc",
    readOnlyDefault: true,
  },
  {
    id: "worker",
    labelKey: "orchestration.roles.worker.label",
    descKey: "orchestration.roles.worker.desc",
    readOnlyDefault: false,
  },
  {
    id: "reviewer",
    labelKey: "orchestration.roles.reviewer.label",
    descKey: "orchestration.roles.reviewer.desc",
    readOnlyDefault: true,
  },
  {
    id: "browser_research",
    labelKey: "orchestration.roles.browser_research.label",
    descKey: "orchestration.roles.browser_research.desc",
    readOnlyDefault: false,
  },
] as const;

export const DEFAULT_HIGH_RISK_PATTERNS: readonly string[] = [
  "auth",
  "login",
  "permission",
  "rbac",
  "billing",
  "payment",
  "price",
  "money",
  "finance",
  "secret",
  "token",
  "webhook",
  "notify",
  "email",
  "migration",
  "schema",
];

export const DEFAULT_BLOCKING_CATEGORIES: readonly string[] = [
  "算错钱或核心计算逻辑错误",
  "丢数据或数据损坏",
  "越权、认证绕过或权限边界失效",
  "对外发错消息或误触发外部副作用",
  "导致发布事故或核心流程不可用",
];

export const DEFAULT_ASK_FIRST_CHECKLIST: readonly string[] = [
  "删除数据或不可逆清空状态",
  "停服或中断正在运行的服务",
  "花钱或产生额外固定费用",
  "对外发消息（公开评论、通知他人等）",
  "未经要求擅自改变产品方向或推翻现有视觉风格",
  "新建、轮换或吊销密钥凭据",
  "修改系统或协作权限",
];

export const DEFAULT_ROLE_BINDINGS: V1RoleModelBindings = {
  lead: {},
  advisor: {},
  worker: {},
  reviewer: {},
  browser_research: {},
};

export const DEFAULT_REVIEW_GATE: V1ReviewGateConfig = {
  enabled: true,
  max_rounds: 2,
  default_effort: "high",
  high_risk_effort: "xhigh",
  high_risk_patterns: [...DEFAULT_HIGH_RISK_PATTERNS],
  blocking_categories: [...DEFAULT_BLOCKING_CATEGORIES],
};

export const DEFAULT_ORCHESTRATION_SETTINGS: V1OrchestrationSettings = {
  enabled: true,
  progress_wakeups: "adaptive",
  roles: {
    lead: {},
    advisor: {},
    worker: {},
    reviewer: {},
    browser_research: {},
  },
  review_gate: {
    ...DEFAULT_REVIEW_GATE,
    high_risk_patterns: [...DEFAULT_HIGH_RISK_PATTERNS],
    blocking_categories: [...DEFAULT_BLOCKING_CATEGORIES],
  },
  ask_first_checklist: [...DEFAULT_ASK_FIRST_CHECKLIST],
  global_rules: undefined,
  role_rules: {},
  revision: 0,
};

export function normalizeOrchestrationSettings(
  raw?: Partial<V1OrchestrationSettings> | null
): V1OrchestrationSettings {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_ORCHESTRATION_SETTINGS,
      roles: {
        lead: {},
        advisor: {},
        worker: {},
        reviewer: {},
        browser_research: {},
      },
      review_gate: {
        ...DEFAULT_REVIEW_GATE,
        high_risk_patterns: [...DEFAULT_HIGH_RISK_PATTERNS],
        blocking_categories: [...DEFAULT_BLOCKING_CATEGORIES],
      },
      ask_first_checklist: [...DEFAULT_ASK_FIRST_CHECKLIST],
      role_rules: {},
    };
  }
  const roles = raw.roles || DEFAULT_ROLE_BINDINGS;
  const gate = raw.review_gate || DEFAULT_REVIEW_GATE;
  const maxRounds =
    typeof gate.max_rounds === "number" && Number.isFinite(gate.max_rounds)
      ? Math.max(1, Math.min(5, Math.round(gate.max_rounds)))
      : 2;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    progress_wakeups: raw.progress_wakeups === "all" || raw.progress_wakeups === "manual_only"
      ? raw.progress_wakeups
      : "adaptive",
    roles: {
      lead: { ...(roles.lead || {}) },
      advisor: { ...(roles.advisor || {}) },
      worker: { ...(roles.worker || {}) },
      reviewer: { ...(roles.reviewer || {}) },
      browser_research: { ...(roles.browser_research || {}) },
    },
    review_gate: {
      enabled: typeof gate.enabled === "boolean" ? gate.enabled : true,
      max_rounds: maxRounds,
      default_effort:
        typeof gate.default_effort === "string" && gate.default_effort.trim()
          ? gate.default_effort.trim()
          : "high",
      high_risk_effort:
        typeof gate.high_risk_effort === "string" && gate.high_risk_effort.trim()
          ? gate.high_risk_effort.trim()
          : "xhigh",
      high_risk_patterns: Array.isArray(gate.high_risk_patterns)
        ? gate.high_risk_patterns.filter((s): s is string => typeof s === "string")
        : [...DEFAULT_HIGH_RISK_PATTERNS],
      blocking_categories: Array.isArray(gate.blocking_categories)
        ? gate.blocking_categories.filter((s): s is string => typeof s === "string")
        : [...DEFAULT_BLOCKING_CATEGORIES],
    },
    ask_first_checklist: Array.isArray(raw.ask_first_checklist)
      ? raw.ask_first_checklist.filter((s): s is string => typeof s === "string")
      : [...DEFAULT_ASK_FIRST_CHECKLIST],
    global_rules:
      typeof raw.global_rules === "string" && raw.global_rules.trim()
        ? raw.global_rules.trim()
        : undefined,
    role_rules:
      raw.role_rules && typeof raw.role_rules === "object"
        ? { ...raw.role_rules }
        : {},
    revision: typeof raw.revision === "number" ? raw.revision : 0,
  };
}

export function taskKindI18nKey(kind?: V1TaskKind | string | null): string | null {
  switch (kind) {
    case "implementation":
      return "orchestration.taskKind.implementation";
    case "advisor_plan":
      return "orchestration.taskKind.advisor_plan";
    case "advisor_copy":
      return "orchestration.taskKind.advisor_copy";
    case "code_review":
      return "orchestration.taskKind.code_review";
    case "browser_research":
      return "orchestration.taskKind.browser_research";
    default:
      return null;
  }
}

export function parseMultilineList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseCommaOrLineList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[\r\n,，]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function buildOrchestrationPreview(
  settings: V1OrchestrationSettings,
  models: V1Model[]
): string {
  if (!settings.enabled) {
    return "<!-- multi-model orchestration disabled -->";
  }
  const byId = new Map(models.map((m) => [m.id, m]));
  const roster = ORCHESTRATION_ROLES.map((role) => {
    const binding = settings.roles[role.id];
    const model = binding?.model_id ? byId.get(binding.model_id) : undefined;
    const target = model
      ? `${model.spec.name} (${model.spec.model})${binding.effort ? ` effort=${binding.effort}` : ""}`
      : "auto";
    return `  - ${role.id}${role.readOnlyDefault ? " [read-only]" : ""}: ${target}`;
  }).join("\n");

  const reviewLine = settings.review_gate.enabled
    ? `  review_gate: enabled | max_rounds=${settings.review_gate.max_rounds} | effort=${settings.review_gate.default_effort} -> high_risk:${settings.review_gate.high_risk_effort}`
    : "  review_gate: disabled";

  const askFirst = settings.ask_first_checklist.join(" / ") || "(none)";
  const extraGlobal = settings.global_rules?.trim()
    ? `\n  global_rules: ${settings.global_rules.trim()}`
    : "";

  return `<harness_orchestration_policy>
${roster}
${reviewLine}
  ask_first: ${askFirst}${extraGlobal}
</harness_orchestration_policy>`;
}
