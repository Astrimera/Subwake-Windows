import React, { createContext, useContext, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import type { AppPageId } from "../../types/protocol";
import { ROOM_RADIUS, SCREEN_DEPTH, STATIONS, stationMetrics, wallAngle, type RoomSize, type RoomWall } from "../../lib/roomGeometry";
import { IconMaximize } from "../Icons";

export interface StudioView {
  size: RoomSize;
  wall: RoomWall;
  page: AppPageId | null;
  settled: AppPageId | null;
  select: (page: AppPageId) => void;
}
export const StudioContext = createContext<StudioView | null>(null);

export function RoomStation({ page, selected, className = "", children, disabled = false }: {
  page: AppPageId; selected: boolean; className?: string; children: React.ReactNode; disabled?: boolean;
}) {
  const studio = useContext(StudioContext);
  const { t } = useI18n();
  const surface = useRef<HTMLDivElement>(null);
  const working = !!studio && studio.page === page && studio.settled === page;
  // During a crossfade the old pane remains painted briefly, never interactive.
  const locked = studio ? !working : !selected;
  useLayoutEffect(() => {
    if (surface.current) surface.current.inert = locked;
  }, [locked]);
  const station = STATIONS[page];
  const metrics = studio && stationMetrics(page, studio.size);
  const style = metrics ? {
    width: metrics.width, height: metrics.height,
    transform: "rotateY(" + wallAngle(station.wall) + "deg) translate3d(" + station.x + "px," +
      station.y + "px," + (-ROOM_RADIUS + SCREEN_DEPTH) + "px) scale3d(" +
      metrics.scale + "," + metrics.scale + "," + metrics.scale + ") translate(-50%,-50%)",
    "--mount-scale": 1 / metrics.scale,
  } as React.CSSProperties : undefined;
  const label = t("nav." + page);
  return (
    <div className="cy-room-station" data-station={page} data-room-wall={station.wall} data-working={working || undefined} style={style}>
      {studio && <>
        <div aria-hidden="true" className="cy-station-casing"><i /><i /><i /><i /></div>
        <div aria-hidden="true" className="cy-station-plate">{label}</div>
      </>}
      <div ref={surface} className={"cy-keepalive-pane " + className + (!studio && !selected ? " is-hidden" : "")}
        data-room-screen={page} tabIndex={studio ? -1 : undefined}>
        {children}
      </div>
      {studio && !working && <button type="button" className="cy-station-target" disabled={disabled}
        data-room-target={page} tabIndex={studio.wall === station.wall && !studio.page ? 0 : -1}
        aria-label={t("room.enterStation", { name: label })} onClick={() => studio.select(page)}>
        <span aria-hidden="true"><IconMaximize size={17} /></span>
      </button>}
    </div>
  );
}

