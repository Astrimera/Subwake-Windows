import React from "react";
import type { SessionEvent, StatusTone } from "../types/protocol";
import { useI18n } from "../i18n";
import { formatTimeShort } from "../lib/format";
import { IconClock } from "./Icons";

export interface EventTimelineProps {
  events: SessionEvent[];
}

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

  return (
    <ol className="cy-timeline" role="list">
      {events.map((item, idx) => {
        const tone = eventTone(item);
        const isLast = idx === events.length - 1;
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
  );
}
