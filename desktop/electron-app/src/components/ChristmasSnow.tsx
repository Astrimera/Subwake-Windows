import React, { useLayoutEffect, useRef } from "react";
import { SnowRenderer } from "../lib/snowRenderer";
import { createEffectClock, observeMotion, type MotionState } from "../lib/windowMotion";
import { foregroundControls, watchSnowSurfaces } from "../lib/snowSurfaces";
import "../styles/christmas.css";

interface SnowProps {
  interactive: boolean;
  density: number;
  clearCount: number;
  light: boolean;
  blocked: boolean;
}

// The canvas never participates in hit testing. Only a press that actually
// starts on snow in free space can capture a pointer for the length of a drag.
const protectedTarget = [
  foregroundControls,
  "a",
  "button",
  "input",
  "textarea",
  "label",
  "select",
  "summary",
  "[contenteditable=true]",
  "[role=button]",
  "[role=menu]",
  "[role=dialog]",
  "[role=separator]",
  "[role=slider]",
  "[role=tab]",
  ".cy-md",
  ".cy-titlebar",
  ".cy-resize-handle",
  ".cy-browser-dock-resizer",
].join(",");

export function ChristmasSnow(props: SnowProps) {
  const sky = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<SnowRenderer | null>(null);
  const options = useRef(props);

  useLayoutEffect(() => {
    const canvas = sky.current!;
    const scene = new SnowRenderer(canvas);
    const play = scene.play;
    sceneRef.current = scene;
    scene.density = options.current.density;
    scene.light = options.current.light;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let motion: MotionState = "background";
    let pointer: number | null = null;
    const setRate = createEffectClock((seconds) => {
      // Physics still uses fixed-size substeps, independent of paint frequency.
      scene.draw(seconds);
      updateRate();
    });
    function updateRate() {
      scene.reduced = reduced.matches;
      if (motion === "hidden") setRate(0);
      else if (play.drag || play.balls.length) setRate(60);
      else if (motion === "background") setRate(15);
      else if (scene.reduced) setRate(20);
      else setRate(motion === "interactive" ? 60 : 30);
    }
    function cancel() {
      play.cancel();
      if (pointer !== null && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer);
      pointer = null;
    }
    function canPlay() {
      return options.current.interactive && !options.current.blocked;
    }
    function down(e: PointerEvent) {
      if (
        !canPlay() ||
        !e.isPrimary ||
        e.button !== 0 ||
        pointer !== null ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        e.metaKey ||
        e.defaultPrevented
      )
        return;
      if (e.target instanceof Element && e.target.closest(protectedTarget)) return;
      if (!play.begin(e.clientX, e.clientY, e.timeStamp)) return;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        play.cancel();
        return;
      }
      pointer = e.pointerId;
      updateRate();
      e.preventDefault();
      e.stopPropagation();
    }
    function move(e: PointerEvent) {
      if (pointer === e.pointerId) {
        if (!canPlay() || !play.drag) {
          cancel();
          return;
        }
        play.move(e.clientX, e.clientY, e.timeStamp);
      } else if (e.buttons === 0 && e.pointerType === "mouse") scene.brush(e.clientX, e.clientY, canPlay());
    }
    function up(e: PointerEvent) {
      if (pointer !== e.pointerId) return;
      play.move(e.clientX, e.clientY, e.timeStamp);
      if (canPlay()) play.end(e.timeStamp);
      cancel();
    }
    function abort(e: PointerEvent) {
      if (pointer === e.pointerId) cancel();
    }
    const resize = () => {
      cancel();
      scene.resize();
    };
    scene.resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    const stopWatching = watchSnowSurfaces(
      (anchors, clearance) => play.place(anchors, clearance),
      (rects) => { scene.foreground = rects; },
    );
    const stopMotion = observeMotion((next) => {
      motion = next;
      if (motion === "hidden") cancel();
      updateRate();
    });
    reduced.addEventListener("change", updateRate);
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", move, { capture: true, passive: true });
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", abort, true);
    canvas.addEventListener("lostpointercapture", abort);
    return () => {
      cancel();
      stopWatching();
      observer.disconnect();
      stopMotion();
      setRate(0);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", abort, true);
      canvas.removeEventListener("lostpointercapture", abort);
      reduced.removeEventListener("change", updateRate);
      sceneRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const scene = sceneRef.current!;
    if (options.current.clearCount !== props.clearCount) scene.play.clear();
    if (!props.interactive || props.blocked) scene.play.cancel();
    options.current = props;
    scene.light = props.light;
    scene.density = props.density;
  }, [props.light, props.density, props.interactive, props.blocked, props.clearCount]);

  return <canvas className="cy-snow-sky" ref={sky} aria-hidden="true" />;
}
