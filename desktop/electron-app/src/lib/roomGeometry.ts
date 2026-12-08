import type { AppPageId } from "../types/protocol";

// CSS world coordinates: the origin is at eye level, +Y points down and north is -Z.
export const ROOM_RADIUS = 1200;
export const ROOM_CEILING = -650;
export const ROOM_FLOOR = 570;
export const SCREEN_DEPTH = 30;
export const WALLS = ["conversation", "operations", "library", "desk"] as const;
export type RoomWall = typeof WALLS[number];

interface Station {
  wall: RoomWall;
  x: number;
  y: number;
  width: number;
  height: number;
}

export const STATIONS: Record<AppPageId, Station> = {
  subwake: { wall: "conversation", x: -350, y: -7, width: 1480, height: 846 },
  agents: { wall: "operations", x: -570, y: 0, width: 1060, height: 810 },
  monitor: { wall: "conversation", x: 785, y: 233, width: 638, height: 393 },
  automations: { wall: "operations", x: 570, y: 0, width: 1060, height: 810 },
  skills: { wall: "library", x: -570, y: -220, width: 1020, height: 432 },
  plugins: { wall: "library", x: 570, y: -220, width: 1020, height: 432 },
  mcp: { wall: "library", x: -570, y: 249, width: 1020, height: 412 },
  settings: { wall: "library", x: 570, y: 249, width: 1020, height: 412 },
  quick: { wall: "conversation", x: 785, y: -227, width: 638, height: 393 },
  browser: { wall: "desk", x: 0, y: -7, width: 2100, height: 850 },
};

export interface RoomSize { width: number; height: number }
export interface CameraPose { x: number; y: number; z: number; yaw: number; pitch: number }

export function wallAngle(wall: RoomWall): number {
  return -90 * WALLS.indexOf(wall);
}

export function visibleWall(yaw: number): RoomWall {
  return WALLS[((Math.round(-yaw / 90) % 4) + 4) % 4];
}

export function shortestTurn(from: number, to: number): number {
  return ((to - from + 180) % 360 + 360) % 360 - 180;
}

export function focalLength(size: RoomSize): number {
  return Math.max(100, Math.min(size.height * 0.94, size.width * 0.86));
}

export function stationMetrics(page: AppPageId, size: RoomSize) {
  const s = STATIONS[page];
  const edge = size.width < 850 ? 10 : 24;
  const top = size.height < 500 ? 9 : 22;
  const bottom = size.height < 500 ? 45 : 64;
  const width = Math.max(1, size.width - 2 * edge);
  const height = Math.max(1, size.height - top - bottom);
  const scale = Math.min(s.width / width, s.height / height);
  return { width, height, scale, centerOffset: (top - bottom) / 2 };
}

export function overviewPose(yaw: number, pitch = -1): CameraPose {
  const angle = yaw * Math.PI / 180;
  return { x: 555 * Math.sin(angle), y: 12, z: 555 * Math.cos(angle), yaw, pitch };
}

export function deskPose(page: AppPageId, size: RoomSize): CameraPose {
  const s = STATIONS[page];
  const { scale, centerOffset } = stationMetrics(page, size);
  const yaw = wallAngle(s.wall);
  const a = yaw * Math.PI / 180;
  // At this distance one CSS pixel on the screen projects to one viewport pixel.
  const localZ = -ROOM_RADIUS + SCREEN_DEPTH + focalLength(size) * scale;
  return {
    x: Math.cos(a) * s.x + Math.sin(a) * localZ,
    y: s.y - centerOffset * scale,
    z: -Math.sin(a) * s.x + Math.cos(a) * localZ,
    yaw, pitch: 0,
  };
}

