import { useState } from "react";
import { useI18n } from "../i18n";
import { ALL_DAYS, WORK_DAYS, planWithLocalTime, workApi, type Responsibility, type WorkProposal, type WorkTrigger } from "../lib/responsibilities";
import type { V1Project } from "../types/protocol";
import { IconCalendar, IconCheck, IconKey } from "./Icons";

function scheduleLabel(trigger: WorkTrigger, locale: string) {
  const chinese = locale === "zh-CN";
  switch (trigger.kind) {
    case "manual":
      return chinese ? "手动触发" : "Manually";
    case "interval":
      return chinese ? `每隔 ${trigger.minutes} 分钟` : `Every ${trigger.minutes} min`;
    case "github":
      return `GitHub · ${trigger.owner}/${trigger.repo} · ${trigger.branch}`;
    case "webhook":
      return trigger.description
        ? `Webhook · ${trigger.description}`
        : chinese
          ? "Webhook 回调触发"
          : "Inbound Webhook";
    case "http_probe":
      return chinese
        ? `HTTP 探针 · 每 ${trigger.minutes} 分钟 · ${trigger.url}`
        : `HTTP Probe · every ${trigger.minutes}m · ${trigger.url}`;
    case "command_probe":
      return chinese
        ? `命令探针 · 每 ${trigger.minutes} 分钟 · ${trigger.command}`
        : `Command Probe · every ${trigger.minutes}m · ${trigger.command}`;
    case "calendar": {
      const days = new Set(trigger.days);
      const labels = chinese
        ? ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const selected = days.size === ALL_DAYS.length ? (chinese ? "每天" : "Daily")
        : days.size === WORK_DAYS.length && WORK_DAYS.every((day) => days.has(day))
          ? (chinese ? "每个工作日" : "Weekdays")
          : labels.filter((_, index) => days.has(index)).join(chinese ? "、" : ", ");
      const pad = (n: number) => String(n).padStart(2, "0");
      const offset = Math.abs(trigger.offset_minutes);
      const zone = `UTC${trigger.offset_minutes < 0 ? "-" : "+"}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
      return `${selected} ${pad(trigger.hour)}:${pad(trigger.minute)} (${zone})`;
    }
  }
}

interface Props {
  proposal: WorkProposal;
  project?: V1Project;
  created?: Responsibility;
  onReview: (proposal: WorkProposal) => void;
  onCreated: (item: Responsibility) => void;
  onOpenChat: (id: string) => void;
}

export function WorkProposalCard({ proposal, project, created, onReview, onCreated, onOpenChat }: Props) {
  const { locale, t } = useI18n();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const plan = created?.plan ?? planWithLocalTime(proposal);
  const needsProjectReview = !project && Boolean(proposal.project_id || proposal.project_hint);
  const requestedCredentials = Boolean(plan.credential_ids?.length || plan.credential_keys?.length);
  const canConfirm = !needsProjectReview && !requestedCredentials;
  const projectName = project?.title || (!created ? proposal.project_hint : null);

  async function confirm() {
    if (!canConfirm || created || pending) return;
    setError("");
    setPending(true);
    try {
      onCreated(await workApi.create(proposal.request_id, project?.id ?? null, plan));
    } catch (failure) {
      setError((failure instanceof Error ? failure.message : String(failure))
        .replace(/^Error invoking remote method '[^']+': Error: /, ""));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="cy-chat-work-proposal" aria-label={t(created ? "workChat.created" : "workChat.draft")}>
      <div className="cy-chat-work-proposal-label">
        {created ? <IconCheck size={14} /> : <IconCalendar size={14} />}
        {t(created ? "workChat.created" : "workChat.draft")}
      </div>
      <h3>{plan.title}</h3>
      <p>{plan.objective}</p>
      <dl>
        <div><dt>{t("workChat.project")}</dt><dd>{projectName || t(!created && needsProjectReview ? "workChat.pickProject" : "workChat.noProject")}</dd></div>
        <div><dt>{t("workChat.trigger")}</dt><dd>{scheduleLabel(plan.trigger, locale)}</dd></div>
        <div><dt>{t("workChat.deliverable")}</dt><dd>{plan.deliverable}</dd></div>
        {requestedCredentials && (
          <div>
            <dt>{t("workChat.boundCredentials")}</dt>
            <dd className="cy-work-cred-chips">
              {created && plan.credential_ids?.length ? (
                <span className="cy-work-cred-chip"><IconKey size={11} />
                  {locale === "zh-CN" ? `已选择 ${plan.credential_ids.length} 条凭据` : `Selected credentials: ${plan.credential_ids.length}`}
                </span>
              ) : (plan.credential_keys?.length ? plan.credential_keys : plan.credential_ids ?? []).map((key) => (
                <span key={key} className="cy-work-cred-chip cy-mono">
                  <IconKey size={11} />
                  <span>{key}</span>
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>
      <div className="cy-work-actions">
        {created ? (
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(created.chat_id)}>
            {t("workChat.openWorkChat")}
          </button>
        ) : (
          <>
            {canConfirm && <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" disabled={pending}
              onClick={() => void confirm()}>{t(pending ? "workChat.creating" : "workChat.confirm")}</button>}
            <button type="button" className={canConfirm ? "cy-btn cy-btn-ghost cy-btn-sm" : "cy-btn cy-btn-primary cy-btn-sm"}
              disabled={pending} onClick={() => onReview(proposal)}>
              {t("workChat.editDraft")}
            </button>
          </>
        )}
      </div>
      {error && <p className="cy-work-error" role="alert">{error}</p>}
    </section>
  );
}
