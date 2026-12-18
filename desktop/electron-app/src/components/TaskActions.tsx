import { useRef, useState } from "react";
import { useI18n } from "../i18n";
import { makeRequestId } from "../lib/ipc";
import { dispositionLine, setDisposition, taskActionOptions, taskInputLimit } from "../lib/taskActions";
import type { V1ReviewFinding } from "../types/protocol";
import { v1Api } from "../lib/v1Client";
import { IconCheck, IconRefresh, IconSend } from "./Icons";

interface Handlers {
  onFollowUpTask?: (id: string, text: string, requestId: string) => Promise<void>;
  onReviewTask?: (id: string, runId: string, note: string) => Promise<void>;
  onSaved: (id: string, review: boolean) => void;
}

interface Task {
  id: string;
  state: string;
  runId: string | null;
  lightweight?: boolean;
  compact?: boolean;
  findings?: V1ReviewFinding[];
  open?: boolean;
}

interface Draft {
  text: string;
  requestId?: string;
  error?: string;
}

/** Keep drafts across accordion toggles. A review is for one specific result,
 * while a follow-up is a message to the whole task. */
export function useTaskActions({ onFollowUpTask, onReviewTask, onSaved }: Handlers) {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const inflight = useRef(new Set<string>());
  const [busy, setBusy] = useState<Record<string, string>>({});

  function field(task: Task, review: boolean, resume: boolean) {
    const { id, runId, compact, open } = task;
    const key = review ? `review:${id}:${runId}` : `message:${id}`;
    const draft = drafts[key] || { text: "" };
    const locked = Boolean(busy[id]);
    const text = draft.text.trim();
    const tooLong = taskInputLimit(text, review);
    const blocking = review ? (task.findings ?? []).filter(finding =>
      finding.severity === "blocking" && finding.status === "open"
    ).map(finding => ({ finding, line: dispositionLine(draft.text, finding.finding_code) })) : [];
    const enabled = !locked && text !== "" && !tooLong && blocking.every(({ line }) => line?.ready && !line.tooLong);
    const label = t(review ? "v1.taskReviewTitle" : resume ? "v1.taskResume" : "v1.taskFollowUp");
    const submit = async () => {
      if (!enabled || !runId || inflight.current.has(id)) return;
      inflight.current.add(id);
      setBusy(prev => ({ ...prev, [id]: key }));
      // Reusing the request ID across an uncertain delivery prevents a second
      // run if the first response was lost after the backend committed it.
      const requestId = draft.requestId ?? makeRequestId();
      try {
        if (review) {
          if (onReviewTask) await onReviewTask(id, runId, text);
          else await v1Api.reviewTask(id, runId, text);
        } else if (onFollowUpTask) {
          await onFollowUpTask(id, text, requestId);
        } else {
          await v1Api.followUpTask(id, { request_id: requestId, input: { text, files: [] } });
        }
        setDrafts(prev => ({ ...prev, [key]: { text: "" } }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setDrafts(prev => ({ ...prev, [key]: { text: draft.text, requestId, error: message } }));
        return;
      } finally {
        inflight.current.delete(id);
        setBusy(prev => ({ ...prev, [id]: "" }));
      }
      onSaved(id, review);
    };
    const hint = t(review ? "v1.taskReviewHint" : "v1.taskMessageHint");
    let error = tooLong ? t(review ? "v1.taskNoteLong" : "chat.inputTooLong") : draft.error;
    if (error?.includes("without a new Git commit")) {
      error = zh ? "标为已修复的阻塞项需要新的 Git 提交，请在任务所在的分支提交修改后再验收。"
        : "Commit the fix on the task branch before accepting a resolved blocker.";
    } else if (error?.includes("cannot verify the Git commit")) {
      error = zh ? "无法核对任务分支的提交，请检查工作区和分支。" : "Check the task workspace and branch. The commit could not be verified.";
    }
    return (
      <div className={`cy-v1-task-action-box${review ? " is-review" : ""}${compact ? " is-compact" : ""}`}>
        <div className="cy-field-label">{label}</div>
        {blocking.length > 0 && <div className="cy-review-blockers">
          <span>{zh ? "逐项选择处理结果，并在验收说明中补上依据。" : "Choose a disposition for each blocker and add evidence in the note."}</span>
          {blocking.map(({ finding, line }) => (
            <div className="cy-review-blocker" key={finding.id}>
              <span><strong>{finding.finding_code}</strong> · {finding.summary}</span>
              <div className="cy-work-actions">
                {([
                  ["resolved", zh ? "已修复" : "Resolved"],
                  ["false_positive", zh ? "误报" : "False positive"],
                  ["deferred", zh ? "延期" : "Deferred"],
                ] as const).map(([action, title]) =>
                  <button type="button" className="cy-btn cy-btn-sm" key={action} tabIndex={open === false ? -1 : 0}
                    disabled={locked} aria-label={finding.finding_code + " " + title} onClick={(event) => {
                      const input = event.currentTarget.closest(".cy-v1-task-action-box")?.querySelector("textarea");
                      const next = setDisposition(draft.text, finding.finding_code, action, zh);
                      setDrafts(prev => ({ ...prev, [key]: { text: next.text } }));
                      requestAnimationFrame(() => {
                        if (!input?.isConnected || input.value !== next.text) return;
                        input.focus();
                        input.setSelectionRange(next.caret, next.caret);
                      });
                    }}>{title}</button>
                )}
                <span role="status">{line?.tooLong ? (zh ? "单项说明限 2000 字节" : "2,000 byte limit")
                  : line?.ready ? (zh ? "已填依据" : "Evidence added") : (zh ? "待补依据" : "Needs evidence")}</span>
              </div>
            </div>
          ))}
        </div>}
        <div className="cy-v1-task-action-row">
          <textarea
            rows={1}
            className="cy-input cy-task-message"
            tabIndex={open === false ? -1 : 0}
            value={draft.text}
            disabled={locked}
            required
            placeholder={t(review ? "v1.taskReviewNotePlaceholder" : "v1.taskFollowUpPlaceholder")}
            aria-label={label}
            aria-invalid={tooLong}
            title={hint}
            onChange={(event) => {
              const next = event.target.value;
              setDrafts(prev => ({ ...prev, [key]: { text: next } }));
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key !== "Enter" || event.shiftKey || (review && !event.ctrlKey && !event.metaKey)) return;
              event.preventDefault();
              if (!event.repeat) void submit();
            }}
          />
          <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" title={hint}
            tabIndex={open === false ? -1 : 0} disabled={!enabled} onClick={() => void submit()}>
            {busy[id] === key ? <IconRefresh size={12} className="cy-spin" />
              : review ? <IconCheck size={12} /> : <IconSend size={12} />}
            {t(review ? "v1.taskReviewComplete" : "v1.taskFollowUpSend")}
          </button>
        </div>
        {error && <span className="cy-task-input-error" role="alert">{error}</span>}
      </div>
    );
  }

  return (task: Task) => {
    const options = taskActionOptions(task.state, task.runId, task.lightweight);
    return (
      <>
        {options.followUp && field(task, false, options.resume)}
        {options.review && field(task, true, false)}
      </>
    );
  };
}
