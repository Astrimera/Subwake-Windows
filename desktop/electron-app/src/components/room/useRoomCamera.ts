import { useCallback, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { AppPageId } from "../../types/protocol";
import {
  deskPose, focalLength, overviewPose, shortestTurn, visibleWall, wallAngle,
  type CameraPose, type RoomSize, type RoomWall,
} from "../../lib/roomGeometry";

export function useRoomCamera(
  world: RefObject<HTMLDivElement>,
  size: RoomSize,
  enabled: boolean,
  page: AppPageId | null,
  onSettled: (page: AppPageId | null) => void,
  onWall: (wall: RoomWall) => void,
) {
  const overview = useRef({ yaw: -7, pitch: -1 });
  const pose = useRef<CameraPose>(overviewPose(-7));
  const frame = useRef(0);
  const started = useRef(false);
  const previous = useRef<{ page: AppPageId | null; size: RoomSize } | null>(null);
  const wall = useRef<RoomWall>("conversation");
  const stop = useCallback(() => {
    cancelAnimationFrame(frame.current);
    if (world.current) delete world.current.dataset.travelling;
  }, [world]);

  const draw = useCallback((p: CameraPose) => {
    pose.current = p;
    if (world.current) {
      world.current.style.transform =
        "translateZ(" + focalLength(size) + "px) rotateX(" + -p.pitch +
        "deg) rotateY(" + -p.yaw + "deg) translate3d(" +
        -p.x + "px," + -p.y + "px," + -p.z + "px)";
    }
    const nextWall = visibleWall(p.yaw);
    if (wall.current !== nextWall) {
      wall.current = nextWall;
      onWall(nextWall);
    }
  }, [world, size, onWall]);

  const travel = useCallback((target: CameraPose, destination: AppPageId | null, instant = false) => {
    stop();
    onSettled(null);
    const start = pose.current;
    const turn = shortestTurn(start.yaw, target.yaw);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (instant || reduced) {
      draw(target);
      onSettled(destination);
      return;
    }
    if (world.current) world.current.dataset.travelling = "true";
    const began = performance.now();
    const duration = 410 + Math.min(290, Math.abs(turn) * 1.65);
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / duration);
      const k = t * t * (3 - 2 * t);
      draw({
        x: start.x + (target.x - start.x) * k,
        y: start.y + (target.y - start.y) * k,
        z: start.z + (target.z - start.z) * k,
        yaw: start.yaw + turn * k, pitch: start.pitch + (target.pitch - start.pitch) * k,
      });
      if (t < 1) frame.current = requestAnimationFrame(tick);
      else {
        if (world.current) delete world.current.dataset.travelling;
        onSettled(destination);
      }
    };
    frame.current = requestAnimationFrame(tick);
  }, [draw, onSettled, stop, world]);

  useLayoutEffect(() => {
    if (!enabled || !size.width || !size.height) {
      started.current = false;
      previous.current = null;
      overview.current = { yaw: -7, pitch: -1 };
      onSettled(null);
      return stop;
    }
    const resizing = previous.current?.page === page && previous.current.size !== size;
    const target = page ? deskPose(page, size) : overviewPose(overview.current.yaw, overview.current.pitch);
    travel(target, page, !started.current || resizing);
    started.current = true;
    previous.current = { page, size };
    return stop;
  }, [enabled, size, page, travel, stop, onSettled]);

  const turnToWall = (next: RoomWall) => {
    overview.current = { yaw: wallAngle(next), pitch: -1 };
    if (!page) travel(overviewPose(overview.current.yaw), null);
  };
  const drag = (dx: number, dy: number) => {
    if (page) return;
    stop();
    const yaw = pose.current.yaw + dx * 0.18;
    const pitch = Math.max(-28, Math.min(28, pose.current.pitch - dy * 0.13));
    overview.current = { yaw, pitch };
    draw(overviewPose(yaw, pitch));
  };
  return { turnToWall, drag };
}

