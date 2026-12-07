/**
 * Unified 3D Spatial Camera Controller for WebGL2 3D Modeled UI + Synced CSS3D.
 *
 * Drives ONE exact camera state shared between Chromium's CSS `perspective: 1180px`
 * on `.cy-workspace-shell` AND our native WebGL2 3D beveled-solid mesh renderer
 * (`SpatialWebGLRenderer`) via `onPoseFrame`, ensuring 0.0px alignment between
 * every WebGL 3D solid body and its live interactive HTML front face!
 */

export type SpatialCameraPreset = "spatial" | "front" | "left" | "right" | "overview";

export interface SpatialLivePose {
  yawDeg: number;
  pitchDeg: number;
  camZ: number;
  panX: number;
  panY: number;
  depthScale: number;
  opacity: number;
}

interface CameraPose {
  yaw: number;   // deg (-42..+42)
  pitch: number; // deg (-24..+14)
  z: number;     // px (-420..-60)
}

export const SPATIAL_PERSPECTIVE_PX = 1180;

export const SPATIAL_CAMERA_PRESETS: Record<SpatialCameraPreset, CameraPose> = {
  spatial: { yaw: -14, pitch: -6.5, z: -165 },
  front: { yaw: 0, pitch: -1.5, z: -120 },
  left: { yaw: 28, pitch: -8, z: -225 },
  right: { yaw: -28, pitch: -8, z: -225 },
  overview: { yaw: -16, pitch: -17, z: -315 },
};

const CAMERA_EASE = 0.14;
const DEG_TO_RAD = Math.PI / 180;

export interface SpatialCameraController {
  setPreset: (preset: SpatialCameraPreset) => void;
  nudgeZoom: (deltaZ: number) => void;
  startLeave: (durationMs: number) => void;
  getCurrentPose: () => SpatialLivePose;
  subscribe: (fn: (pose: SpatialLivePose) => void) => () => void;
  reset: () => void;
  dispose: () => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function easeOutExpo(t: number): number {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clearCameraVars(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement.style;
  root.removeProperty("--cam-yaw");
  root.removeProperty("--cam-pitch");
  root.removeProperty("--cam-z");
  root.removeProperty("--cam-ox");
  root.removeProperty("--cam-oy");
  root.removeProperty("--cam-px");
  root.removeProperty("--cam-py");
  root.removeProperty("--cam-depth");
}

function isRoomOrbitTarget(target: EventTarget | null, altKey: boolean): boolean {
  if (altKey) return true;
  const el = target as HTMLElement | null;
  if (!el) return false;
  if (
    el.closest(
      ".cy-navrail, .cy-sidebar, .cy-thread-stage, .cy-page-stage, .cy-inspector, .cy-browser-dock, .cy-titlebar, .cy-spatial-hud, .cy-modal, .cy-tb-popover, .cy-resize-handle, button, input, textarea, select, a"
    )
  ) {
    return false;
  }
  return Boolean(el.closest(".cy-spatial-viewport, .cy-workspace-shell, .cy-webgl-stage"));
}

export function createSpatialCameraController(
  enabled: boolean,
  animateEnter: boolean,
  onPresetDetected?: (preset: SpatialCameraPreset | null) => void
): SpatialCameraController {
  const defaultPose: SpatialLivePose = {
    yawDeg: 0,
    pitchDeg: 0,
    camZ: 0,
    panX: 0,
    panY: 0,
    depthScale: 0,
    opacity: 0,
  };

  if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
    clearCameraVars();
    return {
      setPreset: () => {},
      nudgeZoom: () => {},
      startLeave: () => {},
      getCurrentPose: () => defaultPose,
      subscribe: () => () => {},
      reset: () => {},
      dispose: () => {},
    };
  }

  const reducedMotion = Boolean(
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
  const rootStyle = document.documentElement.style;
  const subscribers = new Set<(pose: SpatialLivePose) => void>();

  let baseYaw = SPATIAL_CAMERA_PRESETS.spatial.yaw;
  let basePitch = SPATIAL_CAMERA_PRESETS.spatial.pitch;
  let baseZ = SPATIAL_CAMERA_PRESETS.spatial.z;

  let curYaw = animateEnter && !reducedMotion ? 0 : baseYaw;
  let curPitch = animateEnter && !reducedMotion ? 0 : basePitch;
  let curZ = animateEnter && !reducedMotion ? 0 : baseZ;
  let curDepth = animateEnter && !reducedMotion ? 0.05 : 1;
  let curOpacity = animateEnter && !reducedMotion ? 0 : 1;

  let enterStartTs = animateEnter && !reducedMotion ? performance.now() : 0;
  const enterDurMs = 820;

  let leaveStartTs = 0;
  let leaveDurMs = 520;
  let leaveFrom: SpatialLivePose | null = null;

  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginYaw = 0;
  let dragOriginPitch = 0;

  let rafId = 0;
  let livePose: SpatialLivePose = {
    yawDeg: curYaw,
    pitchDeg: curPitch,
    camZ: curZ,
    panX: 0,
    panY: 0,
    depthScale: curDepth,
    opacity: curOpacity,
  };

  const applyPose = (pose: SpatialLivePose) => {
    livePose = pose;
    const ox = Math.sin(pose.yawDeg * DEG_TO_RAD);
    const oy = -Math.sin(pose.pitchDeg * DEG_TO_RAD);

    rootStyle.setProperty("--cam-yaw", `${pose.yawDeg.toFixed(2)}deg`);
    rootStyle.setProperty("--cam-pitch", `${pose.pitchDeg.toFixed(2)}deg`);
    rootStyle.setProperty("--cam-z", `${pose.camZ.toFixed(1)}px`);
    rootStyle.setProperty("--cam-ox", ox.toFixed(4));
    rootStyle.setProperty("--cam-oy", oy.toFixed(4));
    rootStyle.setProperty("--cam-px", `${pose.panX.toFixed(1)}px`);
    rootStyle.setProperty("--cam-py", `${pose.panY.toFixed(1)}px`);
    rootStyle.setProperty("--cam-depth", pose.depthScale.toFixed(3));

    subscribers.forEach((fn) => fn(pose));
  };

  const tick = (now: number) => {
    rafId = 0;

    // 1. Leaving transition (smoothly flies back to 0° flat 2D & collapses 3D meshes!)
    if (leaveStartTs > 0 && leaveFrom) {
      const t = clamp((now - leaveStartTs) / leaveDurMs, 0, 1);
      const e = easeInOutCubic(t);
      const pose: SpatialLivePose = {
        yawDeg: leaveFrom.yawDeg * (1 - e),
        pitchDeg: leaveFrom.pitchDeg * (1 - e),
        camZ: leaveFrom.camZ * (1 - e),
        panX: leaveFrom.panX * (1 - e),
        panY: leaveFrom.panY * (1 - e),
        depthScale: Math.max(0.05, leaveFrom.depthScale * (1 - e)),
        opacity: 1 - e,
      };
      applyPose(pose);
      if (t < 1) {
        rafId = window.requestAnimationFrame(tick);
      }
      return;
    }

    // 2. Entering transition (smoothly dollies back into 3D space & extrudes all 3D models!)
    if (enterStartTs > 0) {
      const t = clamp((now - enterStartTs) / enterDurMs, 0, 1);
      const e = easeOutExpo(t);
      curYaw = baseYaw * e;
      curPitch = basePitch * e;
      curZ = baseZ * e;
      curDepth = 0.05 + 0.95 * e;
      curOpacity = Math.min(1, t * 2.2);

      applyPose({
        yawDeg: curYaw,
        pitchDeg: curPitch,
        camZ: curZ,
        panX: 0,
        panY: 0,
        depthScale: curDepth,
        opacity: curOpacity,
      });

      if (t < 1) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      enterStartTs = 0;
    }

    // 3. Steady interactive orbit state (rock-steady on normal mouse move; rotates ONLY on drag or preset)
    const ease = dragging ? 0.36 : reducedMotion ? 1 : CAMERA_EASE;

    curYaw += (baseYaw - curYaw) * ease;
    curPitch += (basePitch - curPitch) * ease;
    curZ += (baseZ - curZ) * ease;
    curDepth = 1;
    curOpacity = 1;

    const settled =
      Math.abs(baseYaw - curYaw) < 0.03 &&
      Math.abs(basePitch - curPitch) < 0.03 &&
      Math.abs(baseZ - curZ) < 0.25;

    if (settled) {
      curYaw = baseYaw;
      curPitch = basePitch;
      curZ = baseZ;
    }

    applyPose({
      yawDeg: curYaw,
      pitchDeg: curPitch,
      camZ: curZ,
      panX: 0,
      panY: 0,
      depthScale: 1,
      opacity: 1,
    });

    if (!settled) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  const scheduleTick = () => {
    if (!rafId) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  applyPose(livePose);
  if (enterStartTs > 0) {
    scheduleTick();
  }

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    if (!isRoomOrbitTarget(e.target, e.altKey)) return;
    enterStartTs = 0;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOriginYaw = baseYaw;
    dragOriginPitch = basePitch;
    document.documentElement.setAttribute("data-ui-3d-orbiting", "1");
    e.preventDefault();
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!dragging || e.pointerType === "touch" || leaveStartTs > 0) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    baseYaw = clamp(dragOriginYaw + dx * 0.1, -42, 42);
    basePitch = clamp(dragOriginPitch - dy * 0.065, -24, 14);
    onPresetDetected?.(null);
    scheduleTick();
  };

  const stopDragging = () => {
    if (!dragging) return;
    dragging = false;
    document.documentElement.removeAttribute("data-ui-3d-orbiting");
    scheduleTick();
  };

  const onWheel = (e: WheelEvent) => {
    if (!isRoomOrbitTarget(e.target, e.altKey)) return;
    e.preventDefault();
    enterStartTs = 0;
    baseZ = clamp(baseZ - e.deltaY * 0.35, -420, -60);
    onPresetDetected?.(null);
    scheduleTick();
  };

  const onDoubleClick = (e: MouseEvent) => {
    if (!isRoomOrbitTarget(e.target, false)) return;
    enterStartTs = 0;
    const pose = SPATIAL_CAMERA_PRESETS.spatial;
    baseYaw = pose.yaw;
    basePitch = pose.pitch;
    baseZ = pose.z;
    onPresetDetected?.("spatial");
    scheduleTick();
  };

  const onPointerLeaveWindow = () => {
    stopDragging();
  };

  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerup", stopDragging);
  window.addEventListener("pointercancel", stopDragging);
  window.addEventListener("blur", onPointerLeaveWindow);
  document.addEventListener("pointerleave", onPointerLeaveWindow);
  document.addEventListener("wheel", onWheel, { passive: false });
  document.addEventListener("dblclick", onDoubleClick);

  return {
    setPreset(preset: SpatialCameraPreset) {
      enterStartTs = 0;
      const pose = SPATIAL_CAMERA_PRESETS[preset];
      baseYaw = pose.yaw;
      basePitch = pose.pitch;
      baseZ = pose.z;
      onPresetDetected?.(preset);
      scheduleTick();
    },
    nudgeZoom(deltaZ: number) {
      enterStartTs = 0;
      baseZ = clamp(baseZ + deltaZ, -420, -60);
      onPresetDetected?.(null);
      scheduleTick();
    },
    startLeave(durationMs: number) {
      enterStartTs = 0;
      stopDragging();
      leaveFrom = { ...livePose };
      leaveDurMs = Math.max(120, durationMs);
      leaveStartTs = performance.now();
      scheduleTick();
    },
    getCurrentPose() {
      return livePose;
    },
    subscribe(fn: (pose: SpatialLivePose) => void) {
      subscribers.add(fn);
      fn(livePose);
      return () => {
        subscribers.delete(fn);
      };
    },
    reset() {
      enterStartTs = 0;
      const pose = SPATIAL_CAMERA_PRESETS.spatial;
      baseYaw = pose.yaw;
      basePitch = pose.pitch;
      baseZ = pose.z;
      onPresetDetected?.("spatial");
      scheduleTick();
    },
    dispose() {
      stopDragging();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopDragging);
      window.removeEventListener("pointercancel", stopDragging);
      window.removeEventListener("blur", onPointerLeaveWindow);
      document.removeEventListener("pointerleave", onPointerLeaveWindow);
      document.removeEventListener("wheel", onWheel);
      document.removeEventListener("dblclick", onDoubleClick);
      if (rafId) window.cancelAnimationFrame(rafId);
      subscribers.clear();
      clearCameraVars();
    },
  };
}
