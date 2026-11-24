import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import type { PendingRequest, RequestQuestion } from "../types/protocol";
import { IconAlert, IconCheck, IconEye, IconEyeOff, IconShield, IconX } from "./Icons";

type RequestQuestionWithSecret = RequestQuestion & {
  isSecret?: boolean;
  is_secret?: boolean;
};

export interface ApprovalCardProps {
  request: PendingRequest;
  busy?: boolean;
  onReply: (body: Record<string, unknown>) => Promise<void>;
}

function buildApprovalDetail(params: PendingRequest["params"]): {
  reason: string;
  command: string;
} {
  const reason = typeof params.reason === "string" ? params.reason.trim() : "";
  const command = typeof params.command === "string" ? params.command.trim() : "";
  if (reason || command) {
    return { reason, command };
  }
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k !== "questions" && v !== undefined && v !== null) {
      rest[k] = v;
    }
  }
  const fallback = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : "";
  return { reason: "", command: fallback };
}

export function ApprovalCard({ request, busy = false, onReply }: ApprovalCardProps) {
  const { t } = useI18n();
  const questions: RequestQuestionWithSecret[] = useMemo(
    () =>
      Array.isArray(request.params?.questions)
        ? (request.params.questions as RequestQuestionWithSecret[])
        : [],
    [request.params?.questions]
  );
  const isQuestionMode = questions.length > 0;

  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setAnswers({});
    setRevealedSecrets({});
    setError("");
    setSubmitting(false);
  }, [request.id]);

  const isDisabled = busy || submitting;

  const allAnswered = useMemo(() => {
    if (!isQuestionMode) return false;
    return questions.every((q) => (answers[q.id] || "").trim().length > 0);
  }, [answers, isQuestionMode, questions]);

  const handleDecision = async (decision: "accept" | "decline") => {
    if (isDisabled) return;
    setSubmitting(true);
    setError("");
    try {
      await onReply({
        request_id: request.id,
        decision,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitAnswers = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (isDisabled || !allAnswered) return;
    setSubmitting(true);
    setError("");
    try {
      const cleaned: Record<string, string> = {};
      for (const q of questions) {
        cleaned[q.id] = (answers[q.id] || "").trim();
      }
      await onReply({
        request_id: request.id,
        answers: cleaned,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const detail = useMemo(
    () => (!isQuestionMode ? buildApprovalDetail(request.params || {}) : { reason: "", command: "" }),
    [isQuestionMode, request.params]
  );

  return (
    <section
      className={cn("cy-approval-card", isQuestionMode && "is-question")}
      aria-label={isQuestionMode ? t("approval.titleQuestion") : t("approval.titleConfirm")}
    >
      <div className="cy-approval-header">
        <span className="cy-approval-icon" aria-hidden="true">
          {isQuestionMode ? <IconAlert size={15} /> : <IconShield size={15} />}
        </span>
        <span className="cy-approval-title">
          {isQuestionMode ? t("approval.titleQuestion") : t("approval.titleConfirm")}
        </span>
        {request.method ? (
          <span className="cy-approval-method cy-mono">{request.method}</span>
        ) : null}
      </div>

      {!isQuestionMode ? (
        <div className="cy-approval-body">
          {detail.reason ? <p className="cy-approval-reason">{detail.reason}</p> : null}
          {detail.command ? (
            <pre className="cy-approval-code cy-mono">{detail.command}</pre>
          ) : null}
          {error ? (
            <div className="cy-alert" role="alert">
              <span>{error}</span>
            </div>
          ) : null}
          <div className="cy-approval-actions">
            <button
              type="button"
              className="cy-btn cy-btn-primary"
              disabled={isDisabled}
              onClick={() => void handleDecision("accept")}
            >
              <IconCheck size={14} />
              <span>{t("approval.accept")}</span>
            </button>
            <button
              type="button"
              className="cy-btn"
              disabled={isDisabled}
              onClick={() => void handleDecision("decline")}
            >
              <IconX size={14} />
              <span>{t("approval.decline")}</span>
            </button>
          </div>
        </div>
      ) : (
        <form
          className="cy-approval-body"
          onSubmit={(e) => {
            void handleSubmitAnswers(e);
          }}
        >
          <div className="cy-approval-questions">
            {questions.map((q) => {
              const currentValue = answers[q.id] ?? "";
              const isSecret = Boolean(q.isSecret || q.is_secret);
              const isRevealed = Boolean(revealedSecrets[q.id]);
              return (
                <div key={q.id} className="cy-approval-question">
                  {q.header ? (
                    <div className="cy-approval-q-header">{q.header}</div>
                  ) : null}
                  <label className="cy-approval-q-label" htmlFor={`cy-q-${request.id}-${q.id}`}>
                    {q.question}
                  </label>
                  {isSecret ? (
                    <div className="cy-input-secret-wrap">
                      <input
                        id={`cy-q-${request.id}-${q.id}`}
                        type={isRevealed ? "text" : "password"}
                        className="cy-input cy-mono cy-input-secret"
                        autoComplete="off"
                        spellCheck={false}
                        value={currentValue}
                        disabled={isDisabled}
                        placeholder={t("approval.answerPlaceholder")}
                        onChange={(e) =>
                          setAnswers((prev) => ({
                            ...prev,
                            [q.id]: e.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="cy-icon-btn cy-input-secret-toggle"
                        disabled={isDisabled}
                        aria-pressed={isRevealed}
                        aria-label={
                          isRevealed ? t("models.formHideKey") : t("models.formShowKey")
                        }
                        title={
                          isRevealed ? t("models.formHideKey") : t("models.formShowKey")
                        }
                        onClick={() =>
                          setRevealedSecrets((prev) => ({
                            ...prev,
                            [q.id]: !prev[q.id],
                          }))
                        }
                      >
                        {isRevealed ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                      </button>
                    </div>
                  ) : (
                    <input
                      id={`cy-q-${request.id}-${q.id}`}
                      type="text"
                      className="cy-input"
                      value={currentValue}
                      disabled={isDisabled}
                      placeholder={t("approval.answerPlaceholder")}
                      onChange={(e) =>
                        setAnswers((prev) => ({
                          ...prev,
                          [q.id]: e.target.value,
                        }))
                      }
                    />
                  )}
                  {q.options && q.options.length > 0 ? (
                    <div className="cy-approval-options" role="group" aria-label={q.question}>
                      {q.options.map((opt) => {
                        const selected = currentValue.trim() === opt.label.trim();
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            className={cn("cy-approval-chip", selected && "is-selected")}
                            disabled={isDisabled}
                            title={opt.description || opt.label}
                            onClick={() =>
                              setAnswers((prev) => ({
                                ...prev,
                                [q.id]: opt.label,
                              }))
                            }
                          >
                            <span className="cy-approval-chip-label">{opt.label}</span>
                            {opt.description ? (
                              <span className="cy-approval-chip-desc">{opt.description}</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {error ? (
            <div className="cy-alert" role="alert">
              <span>{error}</span>
            </div>
          ) : null}
          <div className="cy-approval-actions">
            <button
              type="submit"
              className="cy-btn cy-btn-primary"
              disabled={isDisabled || !allAnswered}
            >
              <IconCheck size={14} />
              <span>{t("approval.submitAnswers")}</span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
