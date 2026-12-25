import { translate as translateUi } from "../i18n";
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { latestPreview, previewTimestamp } from "../lib/chatPreview";
import { v1Api } from "../lib/v1Client";
import { IconFolder, IconMonitor, IconTerminal } from "./Icons";

interface ChatDetails {
  title: string;
  updated: number;
  project?: string;
  source?: string;
  terminal?: boolean;
  status?: string;
  unread?: number;
  pinned?: boolean;
  // Only a local id can be read. Never start or import a connected chat on hover.
  chatId?: string;
}

type RowProps = React.HTMLAttributes<HTMLDivElement> & { preview: ChatDetails | null };

export function ChatPreviewRow({ preview, children, ...props }: RowProps) {
  const row = useRef<HTMLDivElement>(null);
  const pointerDown = useRef(false);
  const [intent, setIntent] = useState<"mouse" | "keyboard" | null>(null);
  const dismiss = useCallback(() => setIntent(null), []);
  return (
    <div {...props} ref={row}
      onPointerEnter={e => { if (preview && e.pointerType !== "touch" && !e.buttons) setIntent("mouse"); }}
      onPointerDownCapture={() => { pointerDown.current = true; dismiss(); }}
      onPointerUpCapture={() => { pointerDown.current = false; }}
      onPointerLeave={() => { pointerDown.current = false; dismiss(); }}
      onFocusCapture={e => {
        if (preview && !pointerDown.current && e.target.matches("button:first-child")) setIntent("keyboard");
      }}
      onKeyUp={e => {
        if (preview && ["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(e.key) &&
            e.target instanceof HTMLElement && e.target.matches("button:first-child")) setIntent("keyboard");
      }}
      onBlurCapture={dismiss}
    >
      {children}
      {intent && preview && row.current && (
        <PreviewIntent anchor={row.current} details={preview} keyboard={intent === "keyboard"} dismiss={dismiss} />
      )}
    </div>
  );
}

interface IntentProps {
  anchor: HTMLElement;
  details: ChatDetails;
  keyboard: boolean;
  dismiss: () => void;
}

// Only the pointed or focused row should have a timer or global listeners.
function PreviewIntent({ anchor, details, keyboard, dismiss }: IntentProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let shown = false;
    const timer = window.setTimeout(() => {
      if (!anchor.isConnected || !anchor.getClientRects().length || anchor.closest("[inert]") ||
          document.querySelector(".cy-chat-actions, dialog[open]")) return;
      shown = true;
      setReady(true);
    }, 320);
    const scroll = (event: Event) => {
      if ((!keyboard || shown) && event.target instanceof Node && event.target.contains(anchor)) dismiss();
    };
    const otherRow = (event: PointerEvent) => {
      if (event.target instanceof Element && !anchor.contains(event.target)) dismiss();
    };
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    if (keyboard) window.addEventListener("pointermove", otherRow);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("pointermove", otherRow);
    };
  }, [anchor, keyboard, dismiss]);
  return ready ? <ChatPreviewCard key={details.chatId} anchor={anchor} details={details} /> : null;
}

function ChatPreviewCard({ anchor, details }: Pick<IntentProps, "anchor" | "details">) {
  const { t, locale } = useI18n();
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  const { chatId, title, source, terminal, status, project, pinned, unread } = details;
  const [excerpt, setExcerpt] = useState("");
  useEffect(() => {
    if (!chatId) return;
    const request = new AbortController();
    void v1Api.getChatMessages(chatId, { limit: 12, include_detail: false }, request.signal)
      .then(({ messages }) => {
        if (!request.signal.aborted) setExcerpt(latestPreview(messages, chatId));
      })
      .catch(() => { /* Keep the title and metadata available offline. */ });
    return () => request.abort();
  }, [chatId]);

  useLayoutEffect(() => {
    const el = card.current!;
    const trigger = anchor.querySelector("button");
    const panel = anchor.closest(".cy-quick-sb,.cy-sidebar") || anchor;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const edge = panel.getBoundingClientRect().right;
      el.style.left = Math.max(8, Math.min(edge + 8, window.innerWidth - el.offsetWidth - 8)) + "px";
      el.style.top = Math.max(8, Math.min(rect.top - 7, window.innerHeight - el.offsetHeight - 8)) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(panel);
    trigger?.setAttribute("aria-describedby", id);
    return () => {
      observer.disconnect();
      trigger?.removeAttribute("aria-describedby");
    };
  }, [anchor, id]);

  const stamp = previewTimestamp(details.updated);
  const minutes = Math.max(0, Math.floor((Date.now() - stamp) / 60000));
  const age = minutes < 1 ? t("cli.now") : minutes < 60 ? t("cli.minutesAgo", { n: minutes })
    : minutes < 1440 ? t("cli.hoursAgo", { n: Math.floor(minutes / 60) })
    : minutes < 10080 ? t("cli.daysAgo", { n: Math.floor(minutes / 1440) })
    : new Date(stamp).toLocaleDateString(locale, { month: "short", day: "numeric" });
  const SourceIcon = terminal ? IconTerminal : IconMonitor;
  const state = [pinned && t("navHost.pinned"), !!unread && t("sidebar.unreadLabel", { count: unread }), status]
    .filter(Boolean).join(" · ");
  return createPortal(
    <div ref={card} className="cy-chat-preview" id={id} role="tooltip">
      <div className="cy-chat-preview-heading">
        <strong dir="auto">{title}</strong>
        {stamp > 0 && <time dateTime={new Date(stamp).toISOString()}>{age}</time>}
      </div>
      {excerpt && <p dir="auto">{excerpt}</p>}
      {state && <div className="cy-chat-preview-state">{state}</div>}
      <div className="cy-chat-preview-meta">
        <div><IconFolder size={15} /><span>{project || t("navHost.loose")}</span></div>
        <div><SourceIcon size={15} /><span>{source || (translateUi(locale, "ui.Local"))}</span></div>
      </div>
    </div>,
    document.body
  );
}
