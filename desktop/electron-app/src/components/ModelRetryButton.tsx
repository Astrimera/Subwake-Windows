import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { v1Api } from "../lib/v1Client";
import { IconRefresh } from "./Icons";

interface Props {
  runId: string;
  onRetry: (failureSeq: number) => Promise<void>;
  onError: (message: string) => void;
}

/** Only the backend knows if the latest turn stopped between model calls. */
export function ModelRetryButton({ runId, onRetry, onError }: Props) {
  const { t } = useI18n();
  const [ticket, setTicket] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void v1Api.modelRetryTicket(runId, controller.signal).then(({ failure_seq }) => {
      if (!controller.signal.aborted) setTicket(failure_seq);
    }).catch(() => {
      // Keep the original error readable if the optional action is unavailable.
    });
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [runId]);

  if (ticket == null) return null;
  const retry = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      await onRetry(ticket);
      if (mounted.current) setTicket(null);
    } catch (error) {
      if (!mounted.current) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("model retry is no longer available")) {
        setTicket(null);
        onError(t("chat.retryModelExpired"));
      } else {
        onError(message);
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="cy-btn cy-btn-sm cy-retry-model"
      disabled={busy}
      onClick={() => void retry()}
      title={t("chat.retryModelHint")}
    >
      <IconRefresh size={13} className={busy ? "cy-spin" : undefined} />
      {t("chat.retryModel")}
    </button>
  );
}
