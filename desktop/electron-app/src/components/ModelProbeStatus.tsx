import React from "react";
import { useI18n } from "../i18n";
import type { V1Model } from "../types/protocol";

export function ModelProbeStatus({ result }: { result: V1Model["last_probe"] }) {
  const { t, locale } = useI18n();
  if (!result) return <span className="cy-pill">{t("v1.probeNotTested")}</span>;
  const checked = new Date(result.checked_at);
  return (
    <span className="cy-pill" data-tone={result.ok ? "done" : "error"}>
      {t(result.ok ? "v1.probeLastPassed" : "v1.probeLastFailed")}
      <time dateTime={checked.toISOString()}>{checked.toLocaleString(locale)}</time>
    </span>
  );
}
