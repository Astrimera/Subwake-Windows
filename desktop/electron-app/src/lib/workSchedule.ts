import type { WorkPlan, WorkTrigger } from "./responsibilities";

type Calendar = Extract<WorkTrigger, { kind: "calendar" }>;
const minute = 60_000;
const day = 1440 * minute;
const two = (n: number) => String(n).padStart(2, "0");

export function zoneName(offset: number) {
  const size = Math.abs(offset);
  return "UTC" + (offset < 0 ? "-" : "+") + two(Math.trunc(size / 60)) + ":" + two(size % 60);
}

// Match WorkTrigger::next_after. Weekdays and wall time belong to the
// schedule's fixed UTC offset, not the current OS time zone.
export function nextWorkCalendar(trigger: Calendar, now: number): number | null {
  const { offset_minutes, days, hour, minute: min } = trigger;
  if (!days.length || days.length > 7 || days.some(d => !Number.isInteger(d) || d < 0 || d > 6) ||
      !Number.isInteger(offset_minutes) || Math.abs(offset_minutes) > 840 ||
      !Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(min) || min < 0 || min > 59) return null;
  const offset = offset_minutes * minute;
  const midnight = Math.floor((now + offset) / day) * day;
  for (let i = 0; i <= 7; i++) {
    const date = midnight + i * day;
    const at = date + (hour * 60 + min) * minute - offset;
    if (at > now && days.includes(new Date(date).getUTCDay())) return at;
  }
  return null;
}

export function workScheduleLabel(trigger: WorkTrigger, zh: boolean): string {
  const t = (cn: string, en: string) => zh ? cn : en;
  switch (trigger.kind) {
    case "manual": return t("手动运行", "Manual");
    case "webhook": return "Webhook";
    case "calendar": {
      const days = [...new Set(trigger.days)].sort();
      const names = zh ? ["周日","周一","周二","周三","周四","周五","周六"] : ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
      const label = days.length === 7 ? t("每天", "Daily")
        : days.join("") === "12345" ? t("周一至周五", "Mon–Fri")
        : days.join("") === "06" ? t("周末", "Weekends")
        : days.map(d => names[d]).join(zh ? "、" : ", ");
      return label + " " + two(trigger.hour) + ":" + two(trigger.minute) + " " + zoneName(trigger.offset_minutes);
    }
    default: {
      const every = trigger.minutes % 60 === 0
        ? t("每 " + trigger.minutes / 60 + " 小时", "Every " + trigger.minutes / 60 + " h")
        : t("每 " + trigger.minutes + " 分钟", "Every " + trigger.minutes + " min");
      if (trigger.kind === "interval") return every;
      const type = trigger.kind === "github" ? "GitHub" : trigger.kind === "http_probe" ? "HTTP" : t("命令检查", "Command probe");
      return type + " · " + every;
    }
  }
}

export function workPlanIssue(plan: WorkPlan, projectId: string, zh: boolean): string {
  const utf8 = new TextEncoder();
  const t = (cn: string, en: string) => zh ? cn : en;
  const check = (name: string, value: string, limit: number, optional = false) => {
    if (!optional && !value.trim()) return zh ? "请填写" + name + "。" : "Enter " + name + ".";
    const bytes = utf8.encode(value).byteLength;
    if (bytes > limit) return name + " · " + bytes + " / " + limit + t(" 字节，请缩短。", " bytes. Shorten this field.");
    return "";
  };
  const basics = check(t("计划名称", "a plan name"), plan.title, 180) ||
    check(t("任务目标", "an objective"), plan.objective, 6000) ||
    check(t("交付要求", "a deliverable"), plan.deliverable, 2500);
  if (basics) return basics;
  const trigger = plan.trigger;
  const frequency = (value: number, min = 1) =>
    Number.isInteger(value) && value >= min && value <= 1440 ? ""
      : t(`间隔须为 ${min} 到 1440 之间的整数分钟。`, `Enter a whole number of minutes from ${min} to 1440.`);
  const slug = (value: string) => /^[A-Za-z0-9._-]{1,100}$/.test(value) && value !== "." && value !== "..";
  switch (trigger.kind) {
    case "interval": return frequency(trigger.minutes);
    case "calendar":
      if (!trigger.days.length) return t("请至少选择一天。", "Choose at least one day.");
      return nextWorkCalendar(trigger, 0) === null ? t("请核对时间和时区。", "Check the time and UTC offset.") : "";
    case "command_probe":
      return projectId ? check(t("检查命令", "a command"), trigger.command, 2000) || frequency(trigger.minutes)
        : t("命令检查需要先选择项目。", "Select a project to run a command probe.");
    case "webhook":
      return check(t("Webhook 说明", "Webhook description"), trigger.description ?? "", 240, true);
    case "github": {
      if (!slug(trigger.owner) || !slug(trigger.repo)) {
        return t("请分别填写 GitHub 所有者和仓库名，每项最多 100 个英文字母、数字、点、下划线或连字符。",
          "Enter GitHub owner and repository separately. Use up to 100 letters, digits, dots, underscores or hyphens each.");
      }
      const branchError = check(t("分支名", "a branch name"), trigger.branch, 180);
      if (branchError) return branchError;
      if (/[\s\p{Cc}\\?#*]/u.test(trigger.branch) ||
          trigger.branch.split("/").some(part => !part || part === "." || part === "..")) {
        return t("请检查分支名，斜杠间不能留空或使用相对路径。", "Check the branch name. Use non-empty segments without relative paths.");
      }
      return frequency(trigger.minutes, 5);
    }
    case "http_probe": {
      let url: URL | undefined;
      try { url = new URL(trigger.url.trim()); } catch { /* Show the same hint for malformed URLs. */ }
      if (!url || (url.protocol !== "https:" &&
          !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
        return t("请输入有效的 HTTPS 地址，访问本机回环地址时也可使用 HTTP。",
          "Use a valid HTTPS URL. HTTP is allowed for localhost and loopback addresses.");
      }
      return frequency(trigger.minutes);
    }
    default: return "";
  }
}
