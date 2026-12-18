import { v1Call } from "./v1Client";

export type CommandRule = {
  prefix: string[];
  decision: "allow" | "ask" | "deny";
  note?: string;
};
export type HookRule = {
  event: string;
  matcher?: string;
  command: string;
  enabled: boolean;
  timeout_seconds: number;
};
export type Rule = CommandRule | HookRule;
export type RuleSettings = { rules: Rule[]; auto_allow_readonly?: boolean };
export type RulePage = "hooks" | "execpolicy";
export interface RuleRevision {
  revision: string;
  settings: RuleSettings;
}

export const hookEvents = ["PreToolUse", "PostToolUse", "Stop", "PreCompact", "PostCompact"];

export function describeRuleError(rule: Rule, zh: boolean) {
  const size = (text: string) => new TextEncoder().encode(text).length;
  if ("prefix" in rule) {
    if (!rule.prefix.length || rule.prefix.length > 8 || rule.prefix.some(token =>
      !token.trim() || size(token) > 128 || /[\x00-\x1f\x7f]/.test(token))) {
      return zh ? "请填写 1 至 8 个非空参数，每个最多 128 字节。" : "Use 1–8 nonempty parts, up to 128 bytes each.";
    }
    if (size(rule.note ?? "") > 240) return zh ? "备注最多 240 字节。" : "Notes are limited to 240 bytes.";
  } else {
    if (!rule.command.trim() || size(rule.command) > 4096) {
      return zh ? "请输入命令，最多 4096 字节。" : "Enter a command of up to 4,096 bytes.";
    }
    if (!Number.isInteger(rule.timeout_seconds) || rule.timeout_seconds < 1 || rule.timeout_seconds > 60) {
      return zh ? "超时时间应为 1 至 60 秒的整数。" : "Choose a whole number from 1 to 60 seconds.";
    }
  }
  return "";
}

export function ruleText(rule: Rule) {
  return "prefix" in rule ? rule.prefix.map(item => /\s/.test(item) ? JSON.stringify(item) : item).join(" ")
    : rule.event + (rule.matcher ? " · " + rule.matcher : "");
}

export function ruleMatches(rule: Rule, query: string) {
  const text = "prefix" in rule ? [ruleText(rule), rule.decision, rule.note] : [ruleText(rule), rule.command];
  return text.join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}

export async function fetchRules(page: RulePage, signal?: AbortSignal) {
  return v1Call<RuleRevision>("GET", "/" + page + "?with_revision=true", undefined, { signal });
}

export async function saveRules(page: RulePage, current: RuleRevision, settings: RuleSettings) {
  return v1Call<RuleRevision>("PUT", "/" + page + "?with_revision=true&expected_revision=" +
    encodeURIComponent(current.revision), settings);
}
