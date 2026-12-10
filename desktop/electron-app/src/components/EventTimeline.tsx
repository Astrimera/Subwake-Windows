import React, { useMemo, useState } from "react";
import type { SessionEvent, StatusTone } from "../types/protocol";
import { useI18n } from "../i18n";
import { formatTimeShort } from "../lib/format";
import { IconClock } from "./Icons";

export interface EventTimelineProps {
  events: SessionEvent[];
}

const INITIAL_VISIBLE_EVENTS = 80;
const SHOW_MORE_EVENTS_STEP = 100;

function eventTone(event: SessionEvent): StatusTone {
  const kind = (event.kind || "").toLowerCase();
  const text = (event.text || "").toLowerCase();

  if (kind === "error" || kind.includes("fail")) {
    return "error";
  }
  if (kind === "turn_completed") {
    if (text.includes("failed") || text.includes("error")) return "error";
    if (text.includes("interrupted") || text.includes("cancelled")) return "warn";
    return "done";
  }
  if (kind === "tool_completed") {
    return "done";
  }
  if (
    kind === "agent_dispatched" ||
    kind === "assignment" ||
    kind.includes("dispatch") ||
    kind.includes("start")
  ) {
    return "active";
  }
  if (
    kind.includes("warn") ||
    kind.includes("retry") ||
    kind.includes("pause") ||
    kind.includes("interrupt")
  ) {
    return "warn";
  }
  return "idle";
}

export function EventTimeline({ events }: EventTimelineProps) {
  const { t, locale } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_EVENTS);

  const isDescending = useMemo(() => {
    if (!events || events.length < 2) return false;
    return (events[0].seq ?? 0) > (events[events.length - 1].seq ?? 0);
  }, [events]);

  const visibleEvents = useMemo(() => {
    if (!events || events.length <= visibleLimit) return events ?? [];
    return isDescending
      ? events.slice(0, visibleLimit)
      : events.slice(events.length - visibleLimit);
  }, [events, visibleLimit, isDescending]);

  if (!events || events.length === 0) {
    return (
      <div className="cy-inspector-empty">
        <div className="cy-inspector-empty-icon">
          <IconClock size={20} />
        </div>
        <p className="cy-inspector-empty-text">{t("inspector.emptyEvents")}</p>
      </div>
    );
  }

  const hiddenCount = Math.max(0, events.length - visibleEvents.length);
  const showMoreBtn =
    hiddenCount > 0 ? (
      <button
        type="button"
        className="cy-events-more-btn"
        onClick={() => setVisibleLimit((prev) => prev + SHOW_MORE_EVENTS_STEP)}
      >
        {t("inspector.eventsShowEarlier", { count: hiddenCount })}
      </button>
    ) : null;

  return (
    <div className="cy-timeline-wrap">
      {!isDescending && showMoreBtn}
      <ol className="cy-timeline" role="list">
        {visibleEvents.map((item, idx) => {
          const tone = eventTone(item);
          const isLast = idx === visibleEvents.length - 1;
          const timeStr = formatTimeShort(item.created, locale);
          const isoTime =
            item.created && Number.isFinite(item.created)
              ? new Date(item.created * 1000).toISOString()
              : undefined;

          return (
            <li
              key={item.seq}
              className="cy-timeline-item"
              data-tone={tone}
              data-kind={item.kind}
              data-last={isLast ? "true" : "false"}
            >
              <div className="cy-timeline-rail" aria-hidden="true">
                <span className="cy-timeline-dot" data-tone={tone} />
                {!isLast && <span className="cy-timeline-spine" />}
              </div>

              <div className="cy-timeline-content">
                <div className="cy-timeline-meta">
                  {timeStr && (
                    <time
                      className="cy-timeline-time cy-mono cy-tabular"
                      dateTime={isoTime}
                    >
                      {timeStr}
                    </time>
                  )}
                </div>
                <p className="cy-timeline-text">{item.text}</p>
              </div>
            </li>
          );
        })}
      </ol>
      {isDescending && showMoreBtn}
    </div>
  );
}
