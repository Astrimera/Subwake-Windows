import { translate as translateUi } from "../i18n";
import type { LightboxImage } from "../types/protocol";
import { copyChatText } from "../lib/copyChatText";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { cn, formatTimeDivider, formatTimeShort, messageDisplayText } from "../lib/format";
import type { CoordinatorMessage, MediaPreview, SvgDocumentRef } from "../types/protocol";
import { readPresentedChatFiles } from "../lib/chatFiles";
import {
  SubwakeMarkSmall,
  IconActivity,
  IconAlert,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconGitBranch,
  IconQuote,
  IconSparkles,
  IconTrash,
} from "./Icons";
import { MarkdownContent } from "./MarkdownContent";
import { MediaAttachments } from "./MediaAttachments";
import { AutoMentionedFilesStrip, ChatFileShowcase } from "./ChatFileShowcase";


export interface TimeDividerProps {
  timestamp: number;
}

export const TimeDivider = React.memo(function TimeDivider({ timestamp }: TimeDividerProps) {
  const { locale } = useI18n();
  const label = formatTimeDivider(timestamp, locale);
  if (!label) return null;
  return (
    <div className="cy-time-divider" role="separator" aria-label={label}>
      <span className="cy-time-divider-pill cy-tabular">{label}</span>
    </div>
  );
});

export interface MessageItemProps {
  message: CoordinatorMessage;
  sessionId: string;
  assistantName?: string | null;
  isStreaming?: boolean;
  enterAnimation?: "send" | "receive" | null;
  workspacePath?: string;
  onQuote?: (text: string) => void;
  onBranch?: (message: CoordinatorMessage) => void;
  onSelectRange?: (message: CoordinatorMessage) => void;
  searchHighlight?: boolean;
  searchActive?: boolean;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  excludeAutoPaths?: ReadonlySet<string>;
  onError?: (msg: string) => void;
}

function DeliveryStatus({ status }: { status: string }) {
  const { t } = useI18n();
  if (status === "queued" || status === "dispatching" || status === "uncertain") {
    return (
      <span className="cy-msg-delivery is-pending">
        <IconClock size={11} />
        <span>{t("chat.pendingStatus")}</span>
      </span>
    );
  }
  if (status === "failed" || status === "error") {
    return (
      <span className="cy-msg-delivery is-failed">
        <IconAlert size={11} />
        <span>{t("chat.failedStatus")}</span>
      </span>
    );
  }
  return null;
}

function MessageActionBar({
  text,
  onError,
  onQuote,
  branch,
  selectRange,
  className,
}: {
  text: string;
  onError?: (message: string) => void;
  onQuote?: (text: string) => void;
  branch?: () => void;
  selectRange?: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    void copyChatText(text).then((ok) => {
      if (!ok) {
        setCopied(false);
        onError?.(t("chat.attachmentCopyFailed"));
        return;
      }
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      setCopied(true);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    });
  }, [text, onError, t]);

  const copyTitle = copied ? t("app.copied") : t("chat.copyMessage");

  return (
    <div
      className={cn("cy-msg-actions", copied && "is-copied", className)}
      role="toolbar"
      aria-label={t("chat.messageActions")}
    >
      {text && (
        <>
          <button
            type="button"
            className={cn("cy-msg-action-btn", copied && "is-copied")}
            onClick={handleCopy}
            title={copyTitle}
            aria-label={copyTitle}
          >
            {copied ? <IconCheck size={12} className="cy-icon-pop" /> : <IconCopy size={12} />}
          </button>
          {onQuote ? (
            <button
              type="button"
              className="cy-msg-action-btn"
              onClick={() => onQuote(text)}
              title={t("chat.quoteMessage")}
              aria-label={t("chat.quoteMessage")}
            >
              <IconQuote size={12} />
            </button>
          ) : null}
        </>
      )}
      {branch && (
        <button type="button" className="cy-msg-action-btn cy-msg-branch" onClick={branch}
          title={t("chat.branchFromHere")} aria-label={t("chat.branchFromHere")}>
          <IconGitBranch size={13} />
        </button>
      )}
      {selectRange && (
        <button type="button" className="cy-msg-action-btn cy-msg-select-range" onClick={selectRange}
          title={t("historyRange.from")} aria-label={t("historyRange.from")}>
          <IconTrash size={12} />
        </button>
      )}
    </div>
  );
}

export const MessageItem = React.memo(function MessageItem({
  message,
  sessionId,
  assistantName = null,
  isStreaming = false,
  enterAnimation = null,
  workspacePath,
  onQuote,
  onBranch,
  onSelectRange,
  searchHighlight = false,
  searchActive = false,
  onOpenSvg,
  onOpenImageLightbox,
  onPreviewArtifact,
  excludeAutoPaths,
  onError,
}: MessageItemProps) {
  const { locale, t } = useI18n();
  const displayText = messageDisplayText(message.text || "");
  const injectedPrefix = message.injected_prefix?.trim() || "";
  const [prefixOpen, setPrefixOpen] = useState(false);
  const hasAttachments = Boolean(message.attachments && message.attachments.length > 0);
  const branch = onBranch && message.branchable && message.seq && !isStreaming
    ? () => onBranch(message) : undefined;
  const exactTime = formatTimeShort(message.created, locale);

  // One-shot entrance animation: remove the animation class (and its will-change layer)
  // as soon as the entrance completes so keep-alive tab switches or theme toggles never
  // replay fly-in animations on existing messages.
  const [activeEnterAnim, setActiveEnterAnim] = useState<"send" | "receive" | null>(
    enterAnimation
  );

  useEffect(() => {
    if (!enterAnimation) {
      setActiveEnterAnim(null);
      return;
    }
    setActiveEnterAnim(enterAnimation);
    const timer = window.setTimeout(() => {
      setActiveEnterAnim(null);
    }, 460);
    return () => window.clearTimeout(timer);
  }, [enterAnimation]);

  const handleEnterAnimEnd = useCallback((event: React.AnimationEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) {
      setActiveEnterAnim(null);
    }
  }, []);

  if (message.role === "user") {
    // The optimistic receipt already occupies the line below the user bubble.
    const showStatus = !message.input_state && (
      message.status === "queued" ||
      message.status === "dispatching" ||
      message.status === "uncertain" ||
      message.status === "failed" ||
      message.status === "error"
    );

    return (
      <article
        className={cn(
          "cy-msg-row cy-msg-user",
          activeEnterAnim === "send" && "cy-msg-enter-send",
          searchHighlight && "is-search-match",
          searchActive && "is-search-active"
        )}
        data-block-id={message.id}
        aria-label={t("chat.you")}
        onAnimationEnd={activeEnterAnim ? handleEnterAnimEnd : undefined}
      >
        <div className="cy-msg-user-col">
          {displayText || (hasAttachments && (branch || onSelectRange)) ? (
            <div className="cy-msg-user-actions-track">
              <MessageActionBar
                text={displayText}
                onError={onError}
                onQuote={onQuote}
                branch={branch}
                selectRange={onSelectRange && (message.seq || message.input_state === "closed") ? () => onSelectRange(message) : undefined}
                className="cy-msg-actions-user"
              />
            </div>
          ) : null}
          {displayText || hasAttachments ? (
            <div className="cy-msg-user-content" title={exactTime || undefined}>
              {hasAttachments ? (
                <div className="cy-msg-user-attachments">
                  <MediaAttachments
                    sessionId={sessionId}
                    messageId={message.id}
                    attachments={message.attachments!}
                    onPreviewArtifact={onPreviewArtifact}
                    workspacePath={workspacePath}
                    onOpenSvg={onOpenSvg}
                    onOpenImageLightbox={onOpenImageLightbox}
                    onError={onError}
                  />
                </div>
              ) : null}
              {injectedPrefix ? (
                <div className="cy-msg-prefix-wrap">
                  <button
                    type="button"
                    className={cn("cy-msg-prefix-chip", prefixOpen && "is-open")}
                    aria-expanded={prefixOpen}
                    onClick={() => setPrefixOpen((prev) => !prev)}
                  >
                    <IconSparkles size={11} />
                    <span>{t("promptInjection.messagePrefixBadge")}</span>
                    <IconChevronRight size={11} className="cy-msg-prefix-caret" />
                  </button>
                  {prefixOpen ? (
                    <pre className="cy-msg-prefix-body cy-mono">{injectedPrefix}</pre>
                  ) : null}
                </div>
              ) : null}
              {message.commitment_ref && (
                <span className="cy-reminder-reference">
                  <IconClock size={12} />{translateUi(locale, "ui.ReplyToFollowUp")}
                </span>
              )}
              {displayText ? <div className="cy-msg-user-bubble">{displayText}</div> : null}
            </div>
          ) : null}
          {showStatus ? (
            <div className="cy-msg-meta cy-msg-meta-user">
              <DeliveryStatus status={message.status} />
            </div>
          ) : null}
        </div>
      </article>
    );
  }

  const streamingActive = isStreaming || message.status === "streaming";
  const presentedFiles =
    message.tool_name === "present_files" ? readPresentedChatFiles(message.tool_output) : null;

  return (
    <article
      className={cn(
        "cy-msg-row cy-msg-assistant",
        activeEnterAnim === "receive" && "cy-msg-enter-receive",
        streamingActive && "is-streaming",
        searchHighlight && "is-search-match",
        searchActive && "is-search-active"
      )}
      data-block-id={message.id}
      aria-label={assistantName?.trim() || t("app.name")}
      title={exactTime || undefined}
      onAnimationEnd={activeEnterAnim ? handleEnterAnimEnd : undefined}
    >
      <div className={cn("cy-msg-avatar", streamingActive && "is-streaming")} aria-hidden="true">
        <SubwakeMarkSmall size={17} />
      </div>
      <div className="cy-msg-assistant-col">
        {presentedFiles ? (
          <div className="cy-msg-assistant-bubble">
            <ChatFileShowcase
              items={presentedFiles.items}
              sessionId={sessionId}
              title={presentedFiles.title}
              workspacePath={workspacePath}
              onOpenSvg={onOpenSvg}
              onOpenImageLightbox={onOpenImageLightbox}
              onPreviewArtifact={onPreviewArtifact}
              onError={onError}
            />
          </div>
        ) : displayText || hasAttachments || streamingActive ? (
          <div className={cn("cy-msg-assistant-bubble", streamingActive && "is-streaming")}>
            {displayText ? (
              <MarkdownContent
                content={displayText}
                className="cy-msg-markdown"
                workspacePath={workspacePath}
              />
            ) : null}
            {hasAttachments ? (
              <MediaAttachments
                sessionId={sessionId}
                messageId={message.id}
                attachments={message.attachments!}
                onPreviewArtifact={onPreviewArtifact}
                workspacePath={workspacePath}
                onOpenSvg={onOpenSvg}
                onOpenImageLightbox={onOpenImageLightbox}
                onError={onError}
              />
            ) : null}
            {(message.text || displayText) ? (
              <AutoMentionedFilesStrip
                markdownText={message.text || displayText}
                sessionId={sessionId}
                isStreaming={streamingActive}
                excludePaths={excludeAutoPaths}
                workspacePath={workspacePath}
                onOpenSvg={onOpenSvg}
                onOpenImageLightbox={onOpenImageLightbox}
                onPreviewArtifact={onPreviewArtifact}
                onError={onError}
              />
            ) : null}
            {streamingActive && displayText ? (
              <span className="cy-sr-only" role="status">{t("activity.streamingLabel")}</span>
            ) : streamingActive ? (
              <div className="cy-msg-streaming" role="status" aria-live="polite">
                <span className="cy-waiting-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>{t("activity.streamingLabel")}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {!presentedFiles && displayText && !streamingActive ? (
        <MessageActionBar
          text={displayText}
          onError={onError}
          onQuote={onQuote}
          branch={branch}
          selectRange={onSelectRange && message.seq ? () => onSelectRange(message) : undefined}
          className="cy-msg-actions-assistant"
        />
      ) : null}
    </article>
  );
});

export interface ProcessGroupItemProps {
  summary: string | null;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  messages: CoordinatorMessage[];
  sessionId: string;
  blockId?: string;
  isStreaming?: boolean;
  isNew?: boolean;
  workspacePath?: string;
  searchHighlight?: boolean;
  searchActive?: boolean;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onError?: (msg: string) => void;
}

export const ProcessGroupItem = React.memo(function ProcessGroupItem({
  summary,
  onPreviewArtifact,
  messages,
  sessionId,
  blockId,
  isStreaming = false,
  isNew = false,
  workspacePath,
  searchHighlight = false,
  searchActive = false,
  onOpenSvg,
  onOpenImageLightbox,
  onError,
}: ProcessGroupItemProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [entering, setEntering] = useState(isNew);

  useEffect(() => {
    if (!isNew) {
      setEntering(false);
      return;
    }
    setEntering(true);
    const timer = window.setTimeout(() => {
      setEntering(false);
    }, 380);
    return () => window.clearTimeout(timer);
  }, [isNew]);

  const handleEnterAnimEnd = useCallback((event: React.AnimationEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      setEntering(false);
    }
  }, []);

  const title =
    summary && summary.trim()
      ? summary.trim()
      : t("chat.processSummaryFallback", { count: messages.length });

  return (
    <div
      className={cn(
        "cy-process-group",
        isStreaming && "is-streaming",
        entering && "cy-process-enter",
        searchHighlight && "is-search-match",
        searchActive && "is-search-active"
      )}
      data-open={open ? "true" : "false"}
      data-block-id={blockId}
      onAnimationEnd={entering ? handleEnterAnimEnd : undefined}
    >
      <button
        type="button"
        className="cy-process-summary"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconChevronRight size={13} className="cy-process-chevron" />
        <IconActivity size={13} className="cy-process-icon" />
        <span className="cy-process-title" title={title}>
          {title}
        </span>
        {isStreaming ? (
          <span
            className="cy-waiting-dots"
            style={{ flexShrink: 0 }}
            title={t("activity.streamingLabel")}
            aria-label={t("activity.streamingLabel")}
          >
            <span />
            <span />
            <span />
          </span>
        ) : null}
        {messages.length > 1 ? (
          <span className="cy-process-count cy-tabular">{messages.length}</span>
        ) : null}
      </button>
      <div
        className="cy-accordion-body"
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
      >
        <div className="cy-accordion-inner">
          <div className="cy-process-body">
            {messages.map((item) => {
              const text = messageDisplayText(item.text || "");
              const hasAttachments = Boolean(item.attachments && item.attachments.length > 0);
              return (
                <div
                  key={item.id}
                  className={cn(
                    "cy-process-step",
                    item.role === "progress" ? "is-progress" : "is-commentary"
                  )}
                >
                  <span className="cy-process-step-dot" aria-hidden="true" />
                  <div className="cy-process-step-content">
                    {item.role === "progress" ? (
                      <div className="cy-process-step-line">
                        <span className="cy-process-step-text">{text || item.text}</span>
                      </div>
                    ) : (
                      <>
                        {text ? (
                          <MarkdownContent
                            content={text}
                            className="cy-md-compact"
                            workspacePath={workspacePath}
                          />
                        ) : null}
                        {hasAttachments ? (
                          <MediaAttachments
                            sessionId={sessionId}
                            messageId={item.id}
                            attachments={item.attachments!}
                            workspacePath={workspacePath}
                            onPreviewArtifact={onPreviewArtifact}
                            onOpenSvg={onOpenSvg}
                            onOpenImageLightbox={onOpenImageLightbox}
                            onError={onError}
                          />
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

export interface WaitingBubbleProps {
  label: string;
}

export function WaitingBubble({ label }: WaitingBubbleProps) {
  const [entering, setEntering] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setEntering(false);
    }, 280);
    return () => window.clearTimeout(timer);
  }, []);

  const handleAnimEnd = useCallback((event: React.AnimationEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      setEntering(false);
    }
  }, []);

  return (
    <div
      className={cn(
        "cy-msg-row cy-msg-assistant cy-waiting-bubble",
        entering && "is-entering"
      )}
      role="status"
      aria-live="polite"
      aria-label={label}
      onAnimationEnd={entering ? handleAnimEnd : undefined}
    >
      <div className="cy-msg-avatar is-streaming" aria-hidden="true">
        <SubwakeMarkSmall size={17} />
      </div>
      <div className="cy-msg-assistant-col">
        <div className="cy-waiting-pill">
          <span className="cy-waiting-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span className="cy-waiting-text cy-tabular">{label}</span>
        </div>
      </div>
    </div>
  );
}
