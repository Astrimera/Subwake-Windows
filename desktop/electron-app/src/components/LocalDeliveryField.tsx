import { useId } from "react";
import { useI18n } from "../i18n";
import type { LocalDelivery } from "../lib/responsibilities";
import { CustomSelect } from "./CustomSelect";

const zh = {
  label: "结果通知",
  off: "沿用原通知",
  changes: "本机跟进卡 · 有变化时",
  each: "本机跟进卡 · 每期",
  stopped: "已停止跟进",
  localHint: "结果仅保存在本机跟进区，不再发到总控对话或外部通知渠道。",
  offHint: "结果可按现有设置发到总控对话或外部通知渠道。",
  stoppedHint: "仍保留原任务的计划。切换通知方式可恢复交付，暂停任务请使用事项上的暂停按钮。",
};
const en: typeof zh = {
  label: "Result delivery",
  off: "Standard notifications",
  changes: "Local card · Changes only",
  each: "Local card · Every run",
  stopped: "Tracking stopped",
  localHint: "Results stay in local follow-ups. Nothing goes to the coordinator chat or external channels.",
  offHint: "Your notification settings may send results to the coordinator chat or external channels.",
  stoppedHint: "The schedule stays in place. Select a delivery option to resume updates or use Pause on the task to suspend it.",
};

export function LocalDeliveryBadge({ mode }: { mode: LocalDelivery }) {
  const { locale } = useI18n();
  const copy = locale === "zh-CN" ? zh : en;
  return (
    <span className={`cy-work-mini-badge cy-work-delivery-badge ${mode === "stopped" ? "is-warn" : "is-accent"}`}>
      {copy[mode]}
    </span>
  );
}

interface Props {
  current?: LocalDelivery;
  chosen?: LocalDelivery;
  disabled?: boolean;
  onChoose: (mode: LocalDelivery) => void;
}

export function LocalDeliveryField({ current = "off", chosen, disabled, onChoose }: Props) {
  const { locale } = useI18n();
  const copy = locale === "zh-CN" ? zh : en;
  const mode = chosen ?? current;
  const hint = useId();
  const options: LocalDelivery[] = ["off", "changes", "each"];
  if (current === "stopped") options.unshift("stopped");
  return (
    <div className="cy-work-field cy-work-delivery is-wide">
      <span>{copy.label}</span>
      <CustomSelect
        value={mode}
        disabled={disabled}
        ariaLabel={copy.label}
        ariaDescribedBy={hint}
        options={options.map(value => ({ value, label: copy[value] }))}
        onChange={value => onChoose(value as LocalDelivery)}
      />
      <small id={hint} className="cy-work-muted">
        {mode === "stopped" ? copy.stoppedHint : mode === "off" ? copy.offHint : copy.localHint}
      </small>
    </div>
  );
}
