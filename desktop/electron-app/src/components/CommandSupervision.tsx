import React, { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import type { CommandReview, CommandReviewEvent } from "../types/protocol";
import { CustomSelect, type CustomSelectOption } from "./CustomSelect";

const explanations: Record<string, string> = {
  same_model: "v1.supervisorSame",
  unavailable: "v1.supervisorUnavailable",
  sensitive: "v1.supervisorSensitive",
  too_large: "v1.supervisorLarge",
  timeout: "v1.supervisorTimeout",
  changed: "v1.supervisorChanged",
  manual: "v1.supervisorManual",
};

export function ReviewReason({ review }: { review: CommandReview }) {
  const { t } = useI18n();
  const message = review.code && explanations[review.code];
  return <>{[message && t(message), review.reason].filter(Boolean).join(" ")}</>;
}

function ReviewHistory() {
  const { t, locale } = useI18n();
  const [reviews, setReviews] = useState<CommandReviewEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void v1Api.commandReviews().then(({ reviews }) => {
        if (active && request === revision) {
          setReviews(reviews);
          setFailed(false);
        }
      }).catch(() => { if (active && request === revision) setFailed(true); });
    };
    const unsubscribe = desktopBridge.onV1Event((event) => {
      if (event.kind === "command.reviewed") refresh();
    });
    refresh();
    return () => { active = false; unsubscribe(); };
  }, []);
  if (failed || !reviews?.length) {
    return <p>{t(failed ? "v1.reviewerLoadError" : reviews ? "v1.reviewerEmpty" : "common.loading")}</p>;
  }
  return (
    <ol className="cy-command-reviews">
      {reviews.map(({ data, seq, created_at }) => (
        <li key={seq}>
          <div className="cy-review-heading">
            <strong data-decision={data.decision}>
              {t(data.decision === "allow" ? "v1.reviewerAllow" : data.decision === "deny" ? "v1.reviewerDeny" : "v1.reviewerAsk")}
            </strong>
            <code>{data.tool}</code>
            <time title={new Date(created_at).toLocaleString(locale)}>
              {new Date(created_at).toLocaleTimeString(locale)}
            </time>
          </div>
          <div>{data.model_name || t("v1.supervision")} · <ReviewReason review={data} /></div>
        </li>
      ))}
    </ol>
  );
}

export function CommandSupervision({ modelId, options, onChange, disabled, blocked, inComposer }: {
  modelId: string | null;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  blocked: boolean;
  inComposer?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const selected = options.find((option) => option.value === modelId);
  const warning = blocked ? "v1.supervisionDenied" : !selected ? "v1.supervisorMissing"
    : selected.disabled ? "v1.supervisorSame" : null;
  return (
    <section className="cy-command-supervision" data-enabled={!!modelId}>
      <div className="cy-supervision-heading">{t("v1.supervision")}</div>
      <CustomSelect
        value={modelId || ""}
        menuClassName="cy-supervisor-menu"
        ariaLabel={t("v1.supervisorChoose")}
        placeholder={modelId ? t("v1.supervisorMissing") : t("v1.supervisorChoose")}
        disabled={disabled}
        popoverOwner={inComposer ? "permissions" : undefined}
        options={[
          { value: "", label: modelId ? t("v1.supervisorOff") : t("v1.supervisorChoose") },
          ...options.map((option) => option.disabled
            ? { ...option, description: t("v1.supervisorCurrent") } : option),
        ]}
        onChange={onChange}
      />
      {modelId && warning ? <p role="status">{t(warning)}</p> : null}
      {!modelId && !options.some((option) => !option.disabled) && (
        <p role="status">{t("v1.supervisorConfigure")}</p>
      )}
      <p>{t(modelId ? "v1.supervisionActive" : "v1.supervisionHint")}</p>
      {!modelId && <p>{t("v1.supervisionData")}</p>}
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>{t("v1.reviewerHistory")}</summary>
        {expanded && <ReviewHistory />}
      </details>
    </section>
  );
}
