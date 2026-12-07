import React, { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import {
  SPATIAL_PERSPECTIVE_PX,
  type SpatialCameraController,
  type SpatialCameraPreset,
  type SpatialLivePose,
} from "../lib/ui3dTilt";
import { SpatialWebGLRenderer } from "../lib/spatialWebGL";
import {
  collectSpatialUiMeshes,
  readSpatialThemePalette,
} from "../lib/spatialMeshCollector";
import { IconBox3d, IconMinus, IconPlus } from "./Icons";

export interface SpatialRoomStageProps {
  phase: "idle" | "entering" | "leaving";
  cameraController: SpatialCameraController | null;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  activePreset: SpatialCameraPreset | null;
  onSelectPreset: (preset: SpatialCameraPreset) => void;
  onZoomDelta: (deltaZ: number) => void;
}

/**
 * Hosts the live WebGL2 3D Volumetric UI Mesh Canvas synchronized pixel-for-pixel
 * with `.cy-workspace-shell`, plus the sleek 2D bottom Spatial Camera HUD bar.
 */
export function SpatialRoomStage({
  phase,
  cameraController,
  viewportRef,
  activePreset,
  onSelectPreset,
  onZoomDelta,
}: SpatialRoomStageProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) return;

    const renderer = SpatialWebGLRenderer.create(canvas);
    if (!renderer) return;

    document.documentElement.setAttribute("data-ui-3d-webgl", "1");

    let rafId = 0;
    let disposed = false;
    let latestPose: SpatialLivePose = cameraController?.getCurrentPose() ?? {
      yawDeg: -14,
      pitchDeg: -6.5,
      camZ: -165,
      panX: 0,
      panY: 0,
      depthScale: 1,
      opacity: 1,
    };

    const renderNow = () => {
      rafId = 0;
      if (disposed) return;
      const shell = viewport.querySelector<HTMLElement>(".cy-workspace-shell");
      const cssW = viewport.clientWidth;
      const cssH = viewport.clientHeight;
      if (!shell || cssW < 20 || cssH < 20) return;

      const palette = readSpatialThemePalette();
      const meshes = collectSpatialUiMeshes(shell, palette, latestPose.depthScale);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      renderer.render(
        cssW,
        cssH,
        dpr,
        {
          perspective: SPATIAL_PERSPECTIVE_PX,
          yawDeg: latestPose.yawDeg,
          pitchDeg: latestPose.pitchDeg,
          camZ: latestPose.camZ,
          panX: latestPose.panX,
          panY: latestPose.panY,
          opacity: latestPose.opacity,
        },
        palette,
        meshes
      );
    };

    const scheduleRender = () => {
      if (!rafId && !disposed) {
        rafId = window.requestAnimationFrame(renderNow);
      }
    };

    // Subscribe to live 60fps camera & enter/leave animation frames
    const unsubCam = cameraController?.subscribe((pose) => {
      latestPose = pose;
      scheduleRender();
    });

    // Redraw whenever content scrolls, resizes, focuses, hovers, or switches theme/accent/page
    const onScrollOrUi = () => scheduleRender();
    viewport.addEventListener("scroll", onScrollOrUi, true);
    viewport.addEventListener("pointerover", onScrollOrUi, true);
    viewport.addEventListener("pointerout", onScrollOrUi, true);
    viewport.addEventListener("focusin", onScrollOrUi, true);
    viewport.addEventListener("focusout", onScrollOrUi, true);
    viewport.addEventListener("input", onScrollOrUi, true);
    viewport.addEventListener("click", onScrollOrUi, true);
    window.addEventListener("resize", onScrollOrUi);

    const ro = new ResizeObserver(() => scheduleRender());
    ro.observe(viewport);

    const mo = new MutationObserver(() => scheduleRender());
    mo.observe(viewport, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "open", "aria-checked"],
    });
    const rootMo = new MutationObserver(() => scheduleRender());
    rootMo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-accent-custom", "style"],
    });

    scheduleRender();

    return () => {
      disposed = true;
      unsubCam?.();
      viewport.removeEventListener("scroll", onScrollOrUi, true);
      viewport.removeEventListener("pointerover", onScrollOrUi, true);
      viewport.removeEventListener("pointerout", onScrollOrUi, true);
      viewport.removeEventListener("focusin", onScrollOrUi, true);
      viewport.removeEventListener("focusout", onScrollOrUi, true);
      viewport.removeEventListener("input", onScrollOrUi, true);
      viewport.removeEventListener("click", onScrollOrUi, true);
      window.removeEventListener("resize", onScrollOrUi);
      ro.disconnect();
      mo.disconnect();
      rootMo.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      renderer.dispose();
      document.documentElement.removeAttribute("data-ui-3d-webgl");
    };
  }, [cameraController, viewportRef]);

  const presets: { id: SpatialCameraPreset; label: string }[] = [
    { id: "spatial", label: t("settings.roomViewSpatial") },
    { id: "front", label: t("settings.roomViewFront") },
    { id: "left", label: t("settings.roomViewLeft") },
    { id: "right", label: t("settings.roomViewRight") },
    { id: "overview", label: t("settings.roomViewOverview") },
  ];

  return (
    <>
      <canvas
        ref={canvasRef}
        className="cy-webgl-stage"
        data-phase={phase}
        aria-hidden="true"
      />

      {phase !== "leaving" ? (
        <div
          className="cy-spatial-hud"
          role="toolbar"
          aria-label={t("settings.roomCameraBar")}
        >
          <span className="cy-spatial-hud-badge">
            <IconBox3d size={12} />
            <span>3D</span>
          </span>
          <div className="cy-spatial-hud-presets">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                className={cn(
                  "cy-spatial-hud-btn",
                  activePreset === p.id && "is-active"
                )}
                onClick={() => onSelectPreset(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
          <span className="cy-spatial-hud-sep" aria-hidden="true" />
          <div className="cy-spatial-hud-zoom">
            <button
              type="button"
              className="cy-spatial-hud-icon-btn"
              onClick={() => onZoomDelta(-55)}
              title={t("settings.roomZoomOut")}
              aria-label={t("settings.roomZoomOut")}
            >
              <IconMinus size={12} />
            </button>
            <button
              type="button"
              className="cy-spatial-hud-icon-btn"
              onClick={() => onZoomDelta(55)}
              title={t("settings.roomZoomIn")}
              aria-label={t("settings.roomZoomIn")}
            >
              <IconPlus size={12} />
            </button>
          </div>
          <span className="cy-spatial-hud-hint">{t("settings.roomDragHint")}</span>
        </div>
      ) : null}
    </>
  );
}
