import { translate as translateUi } from "../i18n";
import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { guardHitRate } from "../lib/runUsage";
import { approvalShell } from "../lib/approvalReply";
import { ReviewReason } from "./CommandSupervision";
import type { PendingRequest, RequestQuestion, V1ApprovalDetail } from "../types/protocol";
import {
  IconAlert,
  IconCheck,
  IconEye,
  IconEyeOff,
  IconPlug,
  IconShield,
  IconX,
} from "./Icons";

type RequestQuestionWithSecret = RequestQuestion & {
  isSecret?: boolean;
  is_secret?: boolean;
};

export interface ApprovalCardProps {
  request: PendingRequest;
  busy?: boolean;
  onReply: (body: Record<string, unknown>) => Promise<void>;
}

function buildLegacyApprovalDetail(params: PendingRequest["params"]): {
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

function formatV1Arguments(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (!trimmed) return "";
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return trimmed;
    }
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function buildV1PermissionView(
  detail: V1ApprovalDetail,
  locale: string
): {
  tool: string;
  action: string;
  summary: string;
  command: string;
  path: string;
  argsText: string;
  mcpLabel: string | null;
} {
  const tool = typeof detail.tool === "string" ? detail.tool.trim() : "";
  const action = typeof detail.action === "string" ? detail.action.trim() : "";
  const summary = typeof detail.summary === "string" ? detail.summary.trim() : "";
  const command = typeof detail.command === "string" ? detail.command.trim() : "";
  const path = typeof detail.path === "string" ? detail.path.trim() : "";
  const argsText = formatV1Arguments(detail.arguments);
  let mcpLabel: string | null = null;
  if (detail.mcp) {
    const mcpExtra = detail.mcp as Record<string, unknown>;
    if (detail.mcp.server_id === "computer-use-ultra") {
      const zh = locale === "zh-CN";
      const sess =
        mcpExtra.session === "background"
          ? zh
            ? "后台零焦点"
            : "Zero-focus BG"
          : mcpExtra.session === "foreground"
            ? zh
              ? "前台辅助"
              : "Foreground"
            : "";
      const act = typeof mcpExtra.action === "string" ? mcpExtra.action : detail.mcp.tool_name;
      mcpLabel = [detail.mcp.server_name, sess, act].filter(Boolean).join(" · ");
    } else {
      const targets = Array.isArray(mcpExtra.bindings) ? mcpExtra.bindings.flatMap(binding =>
        binding && typeof binding.destination === "string" ? [binding.destination] : []) : [];
      mcpLabel = [detail.mcp.server_name, detail.mcp.tool_name, ...targets].filter(Boolean).join(" · ");
    }
  }
  return { tool, action, summary, command, path, argsText, mcpLabel };
}

export function ApprovalCard({ request, busy = false, onReply }: ApprovalCardProps) {
  const { t, locale } = useI18n();
  const v1Detail = request.detail;
  const isV1 = Boolean(v1Detail);
  const isV1Question = Boolean(v1Detail && v1Detail.kind === "question");

  const questions: RequestQuestionWithSecret[] = useMemo(() => {
    if (!isV1) return Array.isArray(request.params?.questions) ? request.params.questions : [];
    const ids = v1Detail?.codex_question_ids;
    if (!isV1Question || !Array.isArray(ids) || ids.length < 2) return [];
    // Old pending cards have just the combined prompt and ids. Do not mix their options.
    const prompts = v1Detail?.question?.split("\n") ?? [];
    return ids.map((id, i) => {
      const row = v1Detail?.codex_questions?.find((q) => q.id === id);
      return {
        id,
        header: typeof row?.header === "string" ? row.header : id,
        question: row?.question || prompts[i] || id,
        options: Array.isArray(row?.options) ? row.options.flatMap((opt) =>
          typeof opt?.label === "string" && opt.label.trim()
            ? [{ label: opt.label, description: typeof opt.description === "string" ? opt.description : "" }]
            : []) : [],
      };
    });
  }, [isV1, isV1Question, v1Detail, request.params?.questions]);
  const hasSeparateQuestions = questions.length > 0;
  const isQuestionMode = isV1Question || hasSeparateQuestions;

  const [v1Answer, setV1Answer] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setV1Answer("");
    setAnswers({});
    setRevealedSecrets({});
    setError("");
    setSubmitting(false);
  }, [request.id]);

  const isDisabled = busy || submitting;
  const approvalId = request.approval_id || request.id;
  const shell = isV1 && !isV1Question && v1Detail ? approvalShell(v1Detail) : null;
  const [rememberFor, setRememberFor] = useState("");
  const prefixKey = shell?.prefix ? JSON.stringify([approvalId, shell.prefix, shell.command]) : "";
  const remember = Boolean(prefixKey && rememberFor === prefixKey);

  const allAnswered = useMemo(() => {
    if (!hasSeparateQuestions) return false;
    return questions.every((q) => typeof answers[q.id] === "string" && answers[q.id].trim().length > 0);
  }, [answers, hasSeparateQuestions, questions]);

  const handleV1Decision = async (decision: "approve" | "deny") => {
    if (isDisabled) return;
    setSubmitting(true);
    setError("");
    try {
      await onReply({
        approval_id: approvalId,
        decision,
        ...(decision === "approve" && remember ? { remember_prefix: true } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleV1SubmitAnswer = async (event?: React.FormEvent, directAnswer?: string) => {
    event?.preventDefault();
    const trimmed = (directAnswer ?? v1Answer).trim();
    if (isDisabled || !trimmed) return;
    setSubmitting(true);
    setError("");
    try {
      await onReply({
        approval_id: approvalId,
        decision: "answer",
        answer: trimmed,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLegacyDecision = async (decision: "accept" | "decline") => {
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
      const cleaned: Record<string, string> = Object.create(null);
      for (const q of questions) {
        cleaned[q.id] = (answers[q.id] || "").trim();
      }
      await onReply(isV1Question
        ? { approval_id: approvalId, decision: "answer", answer: JSON.stringify(cleaned) }
        : { request_id: request.id, answers: cleaned });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const v1Perm = useMemo(
    () => (isV1 && !isV1Question && v1Detail ? buildV1PermissionView(v1Detail, locale) : null),
    [isV1, isV1Question, v1Detail, locale]
  );

  const legacyDetail = useMemo(
    () =>
      !isV1 && !hasSeparateQuestions
        ? buildLegacyApprovalDetail(request.params || {})
        : { reason: "", command: "" },
    [hasSeparateQuestions, isV1, request.params]
  );

  const v1QuestionTitle = useMemo(() => {
    if (hasSeparateQuestions || !isV1Question || !v1Detail) return "";
    return typeof v1Detail.title === "string" ? v1Detail.title.trim() : "";
  }, [hasSeparateQuestions, isV1Question, v1Detail]);

  const v1QuestionAbout = useMemo(() => {
    if (!isV1Question || !v1Detail) return "";
    return typeof v1Detail.about === "string" ? v1Detail.about.trim() : "";
  }, [isV1Question, v1Detail]);

  const v1QuestionRecommend = useMemo(() => {
    if (!isV1Question || !v1Detail) return "";
    return typeof v1Detail.recommend === "string" ? v1Detail.recommend.trim() : "";
  }, [isV1Question, v1Detail]);

  const v1QuestionPrompt = useMemo(() => {
    if (!isV1Question || !v1Detail) return "";
    if (typeof v1Detail.text === "string" && v1Detail.text.trim()) {
      return v1Detail.text.trim();
    }
    if (typeof v1Detail.question === "string" && v1Detail.question.trim()) {
      return v1Detail.question.trim();
    }
    if (typeof v1Detail.prompt === "string" && v1Detail.prompt.trim()) {
      return v1Detail.prompt.trim();
    }
    if (typeof v1Detail.summary === "string" && v1Detail.summary.trim()) {
      return v1Detail.summary.trim();
    }
    return "";
  }, [isV1Question, v1Detail]);

  const v1QuestionOptions = useMemo(() => {
    if (!isV1Question || !v1Detail || !Array.isArray(v1Detail.options)) return [];
    return v1Detail.options.map((opt) => String(opt)).filter((opt) => opt.trim().length > 0);
  }, [isV1Question, v1Detail]);

  const isUsagePause = v1Detail?.kind === "usage_pause";
  const usage = isUsagePause ? v1Detail.usage : undefined;
  const taskBudget = isUsagePause && v1Detail.task_budget ? v1Detail.budget : undefined;
  const guard = isUsagePause ? v1Detail.cache_guard : undefined;
  const title = guard && (v1Detail?.trigger === "cache_hit_rate" || v1Detail?.trigger === "plan_cache_miss") ? t("approval.cacheTitle")
    : isUsagePause ? t("approval.usageTitle")
    : v1QuestionTitle || (isQuestionMode ? t("approval.titleQuestion") : t("approval.titleConfirm"));
  const headerMethodBadge = isUsagePause ? "" : isV1
    ? v1QuestionAbout || v1Detail?.tool || v1Detail?.action || ""
    : request.method || "";

  return (
    <section
      className={cn("cy-approval-card", isQuestionMode && "is-question")}
      aria-label={title}
    >
      <div className="cy-approval-header">
        <span className="cy-approval-icon" aria-hidden="true">
          {isQuestionMode ? <IconAlert size={15} /> : <IconShield size={15} />}
        </span>
        <span className="cy-approval-title">
          {title}
        </span>
        {v1Perm?.mcpLabel ? (
          <span className="cy-approval-mcp-badge cy-mono" title={v1Perm.mcpLabel}>
            <IconPlug size={11} />
            <span>{v1Perm.mcpLabel}</span>
          </span>
        ) : headerMethodBadge ? (
          <span className="cy-approval-method cy-mono">{headerMethodBadge}</span>
        ) : null}
      </div>

      {isV1 && v1Perm ? (
        <div className="cy-approval-body">
          {v1Detail?.supervision && (
            <p className="cy-approval-reason">
              <strong>{t("v1.supervision")} · {v1Detail.supervision.model_name || t("v1.reviewerAsk")}</strong>{" "}
              <ReviewReason review={v1Detail.supervision} />
            </p>
          )}
          {v1Detail?.review_override && (
            <p className="cy-approval-reason">
              {t("approval.extraReview", { round: v1Detail.review_override.round })}
            </p>
          )}
          {guard ? (
            <>
              <p className="cy-approval-reason">
                {v1Detail?.trigger === "paused" ? t("approval.cacheWaiting")
                  : v1Detail?.trigger === "plan_cache_miss" ? t("approval.planCacheMiss", {
                    samples: guard.samples, length: guard.avg_input.toLocaleString(locale),
                  }) : t("approval.cacheReason", {
                  samples: guard.samples,
                  length: guard.avg_input.toLocaleString(locale),
                  rate: guardHitRate(guard, locale),
                  threshold: guard.min_hit_percent,
                })}
              </p>
              <p className="cy-approval-reason">{t("approval.cacheHint")}</p>
            </>
          ) : taskBudget && v1Detail ? (
            <>
              <p className="cy-approval-reason">{locale.startsWith("zh") ? v1Detail.summary :
                `Task usage paused across ${taskBudget.members} runs. ${taskBudget.fresh.toLocaleString(locale)} uncached input and output tokens including unknown cache usage. ${taskBudget.context_tokens.toLocaleString(locale)} tokens for context requests. Largest consumer #${v1Detail.top_run}. ${v1Detail.in_flight ?? 0} in flight.`}</p>
              <p className="cy-approval-reason">{locale.startsWith("zh")
                ? `在途预留 ${(v1Detail.reserved_fresh ?? 0).toLocaleString(locale)}，下次预计 ${(v1Detail.next_fresh ?? 0).toLocaleString(locale)} token。`
                : "Continue resets this segment for the task. Tool permissions remain separate. Stop ends only this run."}</p>
            </>
          ) : usage && v1Detail?.limit ? (
            <>
              <p className="cy-approval-reason">
                {t(v1Detail.trigger === "missing" ? "approval.usageMissing"
                  : v1Detail.trigger === "total" ? "approval.usageTotal" : "approval.usageFresh",
                  { limit: v1Detail.limit.toLocaleString(locale) })}
              </p>
              <p className="cy-approval-reason">
                {t("approval.usageStats", {
                  steps: usage.steps,
                  fresh: Math.max(0, usage.input - usage.cached - (usage.unknown_cache ?? 0)).toLocaleString(locale),
                  cached: usage.cached.toLocaleString(locale),
                  output: usage.output.toLocaleString(locale),
                })}
              </p>
              {!!usage.unknown_cache && (
                <p className="cy-approval-reason">{t("approval.usageUnknown", {
                  count: usage.unknown_cache.toLocaleString(locale),
                })}</p>
              )}
              <p className="cy-approval-reason">{t("approval.usageHint")}</p>
            </>
          ) : v1Perm.summary || v1Perm.action ? (
            <p className="cy-approval-reason">
              {v1Perm.summary || v1Perm.action}
            </p>
          ) : null}
          {v1Perm.path ? (
            <div className="cy-approval-path cy-mono" title={v1Perm.path}>
              {v1Perm.path}
            </div>
          ) : null}
          {shell ? (
            <div className="cy-approval-shell">
              {shell.escalated && <strong className="cy-approval-elevated">{t("approval.elevated")}</strong>}
              {shell.reason && <p className="cy-approval-reason">{shell.reason}</p>}
              {shell.directory && <span className="cy-approval-directory">{t("approval.inDirectory")} <bdi className="cy-mono">{shell.directory}</bdi></span>}
              <pre className="cy-approval-code cy-mono" dir="ltr">{shell.command}</pre>
              <details key={approvalId} open={shell.extra}>
                <summary>{t("approval.showArguments")}</summary>
                <pre className="cy-approval-code cy-mono">{v1Perm.argsText}</pre>
              </details>
              {shell.prefix && (
                <label className="cy-approval-remember">
                  <input type="checkbox" checked={remember} disabled={isDisabled}
                    onChange={event => setRememberFor(event.target.checked ? prefixKey : "")} />
                  <span>{t("approval.prefixGlobal")} <code className="cy-mono">{shell.prefix}</code>
                    <small>{t("approval.prefixScope")}</small>
                  </span>
                </label>
              )}
            </div>
          ) : v1Perm.command ? (
            <pre className="cy-approval-code cy-mono">{v1Perm.command}</pre>
          ) : v1Perm.argsText ? (
            <pre className="cy-approval-code cy-mono">{v1Perm.argsText}</pre>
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
              onClick={() => void handleV1Decision("approve")}
            >
              <IconCheck size={14} />
              <span>{t(isUsagePause ? "approval.resumeTask" : remember ? "approval.acceptRemember" : "approval.accept")}</span>
            </button>
            <button
              type="button"
              className="cy-btn"
              disabled={isDisabled}
              onClick={() => void handleV1Decision("deny")}
            >
              <IconX size={14} />
              <span>{t(isUsagePause ? "approval.stopTask" : "approval.decline")}</span>
            </button>
          </div>
        </div>
      ) : isV1Question && !hasSeparateQuestions ? (
        <form
          className="cy-approval-body"
          onSubmit={(e) => {
            void handleV1SubmitAnswer(e);
          }}
        >
          <div className="cy-approval-questions">
            <div className="cy-approval-question">
              {v1QuestionPrompt ? (
                <label
                  className="cy-approval-q-label"
                  htmlFor={`cy-v1-q-${approvalId}`}
                >
                  {v1QuestionPrompt}
                </label>
              ) : null}
              {v1QuestionOptions.length > 0 ? (
                <div
                  className="cy-approval-options"
                  role="group"
                  aria-label={v1QuestionPrompt || t("approval.titleQuestion")}
                >
                  {v1QuestionOptions.map((opt) => {
                    const selected = v1Answer.trim() === opt.trim();
                    const isRecommended =
                      Boolean(v1QuestionRecommend) &&
                      v1QuestionRecommend.toLowerCase() === opt.trim().toLowerCase();
                    return (
                      <button
                        key={opt}
                        type="button"
                        className={cn(
                          "cy-approval-chip",
                          selected && "is-selected",
                          isRecommended && "is-recommended"
                        )}
                        disabled={isDisabled}
                        title={opt}
                        onClick={() => void handleV1SubmitAnswer(undefined, opt)}
                      >
                        <span className="cy-approval-chip-label">{opt}</span>
                        {isRecommended ? (
                          <span className="cy-approval-chip-rec">
                            {translateUi(locale, "ui.Recommended")}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              <input
                id={`cy-v1-q-${approvalId}`}
                type="text"
                className="cy-input"
                value={v1Answer}
                disabled={isDisabled}
                placeholder={
                  v1QuestionOptions.length > 0
                    ? translateUi(locale, "ui.OrTypeACustomAnswer")
                    : t("approval.answerPlaceholder")
                }
                onChange={(e) => setV1Answer(e.target.value)}
              />
            </div>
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
              disabled={isDisabled || !v1Answer.trim()}
            >
              <IconCheck size={14} />
              <span>{t("approval.submitAnswers")}</span>
            </button>
          </div>
        </form>
      ) : !hasSeparateQuestions ? (
        <div className="cy-approval-body">
          {legacyDetail.reason ? (
            <p className="cy-approval-reason">{legacyDetail.reason}</p>
          ) : null}
          {legacyDetail.command ? (
            <pre className="cy-approval-code cy-mono">{legacyDetail.command}</pre>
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
              onClick={() => void handleLegacyDecision("accept")}
            >
              <IconCheck size={14} />
              <span>{t("approval.accept")}</span>
            </button>
            <button
              type="button"
              className="cy-btn"
              disabled={isDisabled}
              onClick={() => void handleLegacyDecision("decline")}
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
              const currentValue = typeof answers[q.id] === "string" ? answers[q.id] : "";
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
                            aria-pressed={selected}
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
