// Parametric 95 BPM Flat-Terrace Elevation Engine (Stepping ONLY via Jump Pads & Cliff Drop-Downs),
// Solid 3D Obstacles, Folding Origami Bridges, 5-Act VALORANT "Die For You" Atmosphere & Dynamic Camera

import { BEAT_SEC, TOTAL_BEATS, TURN_BEATS, SPECIAL_EVENTS, ACT_SECTIONS } from './musicScore.js';
import { clamp, lerp, lerpColor, smoothstep, hexColor } from '../engine/math.js';
import { getRoadZoneAtBeat } from './mapBlueprint.js';

export const SPEED = 11.4;      // World units/sec (at 95 BPM: 1 beat = 0.6316s = 7.2 units)
export const LINE_SIZE = 0.92;
export const GRAVITY = 34.0;
export const DIRS = [
  [1, 0, 0],   // 0: +X (screen up-right)
  [0, 0, -1],  // 1: -Z (screen up-left)
];

export function getActForBeat(beat) {
  for (let i = 0; i < ACT_SECTIONS.length; i++) {
    if (beat < ACT_SECTIONS[i].endBeat) return ACT_SECTIONS[i];
  }
  return ACT_SECTIONS[ACT_SECTIONS.length - 1];
}

function getCorridorWidthForBeat(beat) {
  if (beat < 24) return 3.6;   // Act I Split courtyard
  if (beat < 42) return 3.4;   // Act I Split Heaven terrace
  if (beat < 96) return 3.25;  // Act II Brimstone ridge & Chorus Drop 1
  if (beat < 130) return 3.15; // Act II Monochrome terraces
  if (beat < 164) return 3.15; // Act III Phoenix basalt canyon & Sunken Island
  if (beat < 196) return 3.05; // Act III Fire Wall upper tier
  if (beat < 235) return 3.1;  // Act IV Sage Emerald Sanctuary
  if (beat < 292) return 3.15; // Act V Champions Sky-Bridges
  return 3.8;                  // Act V Champions Summit Dais
}

function getSegmentStyle(beat) {
  if (beat < 42) return 'split_neon';
  if (beat < 130) return 'brimstone_noir';
  if (beat < 196) return 'phoenix_lava';
  if (beat < 235) return 'sage_jade';
  if (beat < 285) return 'champions_sky';
  return 'champions_gold';
}

// Evaluates exact walkable surface height on ANY strictly flat horizontal platform
export function getPlatformSurfaceY(p, _x, _z) {
  return p.yStart + p.curYOffset;
}

export function buildLevelData() {
  const jumps = SPECIAL_EVENTS.filter((e) => e.type === 'jump');
  const drops = SPECIAL_EVENTS.filter((e) => e.type === 'drop');
  const checkpointDefs = SPECIAL_EVENTS.filter((e) => e.type === 'checkpoint');
  const finishDef = SPECIAL_EVENTS.find((e) => e.type === 'finish');

  const rawTurns = [0, ...TURN_BEATS, TOTAL_BEATS];
  const segments = [];
  const platforms = [];
  const obstacles = [];
  const jumpPads = [];
  const checkpoints = [];
  const gates = [];
  const collectibles = [];
  const pathSamples = [];

  let curX = 0, curY = 0, curZ = 0, curDir = 0, platId = 0;
  const advance = (x, z, dir, dist) => [x + DIRS[dir][0] * dist, z + DIRS[dir][2] * dist];

  const pushPlatform = ({
    x0, y, z0, x1, z1, dir, width, startBeat, endBeat, style, zoneMode = 'viaduct',
    padStart = true, padEnd = true,
    rising = false, folding = false, crumbling = false, starlit = false,
    thickness = 1.7,
  }) => {
    const hw = width * 0.5;
    const extStart = padStart ? hw : 0.22;
    const extEnd = padEnd ? hw : 0.22;
    let minX, maxX, minZ, maxZ;
    if (dir === 0) {
      minX = Math.min(x0, x1) - extStart;
      maxX = Math.max(x0, x1) + extEnd;
      minZ = z0 - hw;
      maxZ = z0 + hw;
    } else {
      minX = x0 - hw;
      maxX = x0 + hw;
      minZ = Math.min(z0, z1) - extEnd;
      maxZ = Math.max(z0, z1) + extStart;
    }
    const p = {
      id: platId++,
      minX, maxX, minZ, maxZ,
      x0, y0: y, z0, x1, y1: y, z1,
      cx: (minX + maxX) * 0.5,
      cy: y,
      cz: (minZ + maxZ) * 0.5,
      sx: maxX - minX,
      sz: maxZ - minZ,
      yStart: y,
      yEnd: y,
      topY: y,
      isSlope: false,
      padStart,
      padEnd,
      thickness,
      dir,
      width,
      startBeat,
      endBeat,
      startTime: startBeat * BEAT_SEC,
      endTime: endBeat * BEAT_SEC,
      style,
      zoneMode,
      rising,
      folding,
      crumbling,
      starlit,
      curYOffset: 0,
      foldAngle: 0,
      glow: 0,
    };
    platforms.push(p);
    return p;
  };

  for (let i = 0; i < rawTurns.length - 1; i++) {
    const bStart = rawTurns[i];
    const bEnd = rawTurns[i + 1];
    const dir = curDir;

    const innerEvents = [];
    for (const j of jumps) {
      if (j.startBeat >= bStart && j.endBeat <= bEnd) innerEvents.push({ kind: 'jump', beat: j.startBeat, endBeat: j.endBeat, data: j });
    }
    for (const d of drops) {
      if (d.beat > bStart && d.beat < bEnd) innerEvents.push({ kind: 'drop', beat: d.beat, data: d });
    }
    innerEvents.sort((a, b) => a.beat - b.beat);

    let subB = bStart;
    const emitWalkPiece = (sb, eb, padStart, padEnd) => {
      if (eb <= sb + 1e-5) return;
      const dist = (eb - sb) * BEAT_SEC * SPEED;
      const [nx, nz] = advance(curX, curZ, dir, dist);
      const width = getCorridorWidthForBeat(sb);
      const style = getSegmentStyle(sb);

      const zone = getRoadZoneAtBeat((sb + eb) * 0.5);
      const isStaticZone = zone.mode === 'open_plaza' || zone.mode === 'camouflaged';
      const isFolding = !isStaticZone && ((sb >= 76 && sb < 108) || (sb >= 164 && sb < 194));
      const isRising = !isStaticZone && ((sb >= 24 && sb < 31.5) || (sb >= 132 && sb < 142));
      const isCrumbling = sb >= 242 && sb < 260 && (eb - sb) <= 2.2;
      const isStarlit = !isStaticZone && sb >= 236;

      // Subdivide dynamic animated platforms cleanly into horizontal modular tiles
      const splits = [sb];
      if (isFolding || isRising || isCrumbling || isStarlit) {
        const step = isFolding ? 1.5 : 2.0;
        for (let b = sb + step; b < eb - 0.35; b += step) splits.push(b);
      }
      splits.push(eb);

      let tx = curX, tz = curZ;
      for (let k = 0; k < splits.length - 1; k++) {
        const kb0 = splits[k], kb1 = splits[k + 1];
        const [kx1, kz1] = advance(curX, curZ, dir, (kb1 - sb) * BEAT_SEC * SPEED);
        pushPlatform({
          x0: tx, y: curY, z0: tz,
          x1: kx1, z1: kz1,
          dir, width,
          startBeat: kb0, endBeat: kb1,
          style,
          zoneMode: getRoadZoneAtBeat((kb0 + kb1) * 0.5).mode,
          padStart: k === 0 ? padStart : false,
          padEnd: k === splits.length - 2 ? padEnd : false,
          rising: isRising,
          folding: isFolding,
          crumbling: isCrumbling,
          starlit: isStarlit,
          thickness: isStarlit ? 0.95 : 1.75,
        });
        tx = kx1; tz = kz1;
      }

      segments.push({
        kind: 'walk',
        startBeat: sb, endBeat: eb,
        startTime: sb * BEAT_SEC, endTime: eb * BEAT_SEC,
        x0: curX, y0: curY, z0: curZ,
        x1: nx, y1: curY, z1: nz,
        dir, width, style,
      });

      curX = nx; curZ = nz;
    };

    for (let eIdx = 0; eIdx < innerEvents.length; eIdx++) {
      const ev = innerEvents[eIdx];
      if (ev.kind === 'jump') {
        emitWalkPiece(subB, ev.beat, subB === bStart, false);
        const j = ev.data;
        const flightTime = (j.endBeat - j.startBeat) * BEAT_SEC;
        const jumpDist = flightTime * SPEED;
        const [landX, landZ] = advance(curX, curZ, dir, jumpDist);
        const startY = curY;
        const endY = curY + j.deltaY;
        const vy = (endY - startY + 0.5 * GRAVITY * flightTime * flightTime) / flightTime;

        const wLaunch = getCorridorWidthForBeat(j.startBeat);
        pushPlatform({
          x0: curX - DIRS[dir][0] * 1.4, y: startY, z0: curZ - DIRS[dir][2] * 1.4,
          x1: curX + DIRS[dir][0] * 1.1, z1: curZ + DIRS[dir][2] * 1.1,
          dir, width: wLaunch + 0.4,
          startBeat: j.startBeat - 0.25, endBeat: j.startBeat + 0.15,
          style: getSegmentStyle(j.startBeat),
          zoneMode: getRoadZoneAtBeat(j.startBeat).mode,
          padStart: false, padEnd: false, thickness: 1.7,
        });

        jumpPads.push({
          id: j.id, x: curX, y: startY, z: curZ, dir,
          width: wLaunch + 0.4, startBeat: j.startBeat, endBeat: j.endBeat,
          flightTime, vy, landX, landY: endY, landZ, label: j.label,
        });

        segments.push({
          kind: 'jump',
          startBeat: j.startBeat, endBeat: j.endBeat,
          startTime: j.startBeat * BEAT_SEC, endTime: j.endBeat * BEAT_SEC,
          x0: curX, y0: startY, z0: curZ, x1: landX, y1: endY, z1: landZ,
          vy, dir, width: wLaunch, style: getSegmentStyle(j.startBeat),
        });

        curX = landX; curZ = landZ; curY = endY;
        const wLand = getCorridorWidthForBeat(j.endBeat);
        pushPlatform({
          x0: curX - DIRS[dir][0] * 2.0, y: endY, z0: curZ - DIRS[dir][2] * 2.0,
          x1: curX + DIRS[dir][0] * 1.4, z1: curZ + DIRS[dir][2] * 1.4,
          dir, width: wLand + 0.55,
          startBeat: j.endBeat - 0.3, endBeat: j.endBeat + 0.2,
          style: getSegmentStyle(j.endBeat),
          zoneMode: getRoadZoneAtBeat(j.endBeat).mode,
          padStart: false, padEnd: false,
          starlit: j.endBeat >= 236,
          thickness: j.endBeat >= 236 ? 0.95 : 1.75,
        });
        subB = j.endBeat;
      } else if (ev.kind === 'drop') {
        emitWalkPiece(subB, ev.beat, subB === bStart, false);
        const drop = ev.data;
        const dropDur = Math.sqrt((2 * Math.abs(drop.deltaY)) / GRAVITY);
        const dropBeats = dropDur / BEAT_SEC;
        const dropDist = dropDur * SPEED;
        const ledgeX = curX, ledgeZ = curZ;
        const [landX, landZ] = advance(curX, curZ, dir, dropDist);
        const startY = curY;
        const newY = curY + drop.deltaY;

        segments.push({
          kind: 'drop',
          startBeat: drop.beat, endBeat: drop.beat + dropBeats,
          startTime: drop.beat * BEAT_SEC, endTime: (drop.beat + dropBeats) * BEAT_SEC,
          x0: ledgeX, y0: startY, z0: ledgeZ, x1: landX, y1: newY, z1: landZ,
          dir, width: getCorridorWidthForBeat(drop.beat), style: getSegmentStyle(drop.beat),
        });

        const wLower = getCorridorWidthForBeat(drop.beat + dropBeats);
        pushPlatform({
          x0: ledgeX + DIRS[dir][0] * 0.4, y: newY, z0: ledgeZ + DIRS[dir][2] * 0.4,
          x1: landX + DIRS[dir][0] * 1.6, z1: landZ + DIRS[dir][2] * 1.6,
          dir, width: wLower + 0.65,
          startBeat: drop.beat, endBeat: drop.beat + dropBeats + 0.25,
          style: getSegmentStyle(drop.beat + dropBeats),
          zoneMode: getRoadZoneAtBeat(drop.beat + dropBeats).mode,
          padStart: false, padEnd: false, thickness: 1.75,
        });
        curX = landX; curZ = landZ; curY = newY;
        subB = drop.beat + dropBeats;
      }
    }

    emitWalkPiece(subB, bEnd, subB === bStart, true);
    curDir = 1 - curDir;
  }

  function sampleAtBeat(beat) {
    const b = clamp(beat, 0, TOTAL_BEATS);
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (b >= s.startBeat && b <= s.endBeat + 1e-6) {
        const u = s.endBeat > s.startBeat ? clamp((b - s.startBeat) / (s.endBeat - s.startBeat), 0, 1) : 0;
        const x = lerp(s.x0, s.x1, u);
        const z = lerp(s.z0, s.z1, u);
        let y;
        if (s.kind === 'jump') {
          const dt = (b - s.startBeat) * BEAT_SEC;
          y = s.y0 + s.vy * dt - 0.5 * GRAVITY * dt * dt;
        } else if (s.kind === 'drop') {
          const dt = (b - s.startBeat) * BEAT_SEC;
          y = Math.max(s.y1, s.y0 - 0.5 * GRAVITY * dt * dt);
        } else {
          y = s.y0;
        }
        return { x, y, z, dir: s.dir, width: s.width, style: s.style, kind: s.kind, seg: s };
      }
    }
    const last = segments[segments.length - 1];
    return { x: last.x1, y: last.y1, z: last.z1, dir: last.dir, width: last.width, style: last.style, kind: 'walk', seg: last };
  }

  for (let b = 0; b <= TOTAL_BEATS; b += 0.25) {
    const s = sampleAtBeat(b);
    pathSamples.push({ beat: b, time: b * BEAT_SEC, ...s });
  }

  function isClearOfPath(x, z, margin = 2.2) {
    for (let i = 0; i < pathSamples.length; i += 2) {
      const p = pathSamples[i];
      const dx = x - p.x, dz = z - p.z;
      const r = p.width * 0.5 + margin;
      if (dx * dx + dz * dz < r * r) return false;
    }
    return true;
  }

  function isBoxClearOfPath(minX, maxX, minZ, maxZ, extraPad = 0.55) {
    for (let i = 0; i < pathSamples.length; i++) {
      const p = pathSamples[i];
      const hw = p.width * 0.5 + extraPad;
      if (p.x + hw > minX && p.x - hw < maxX && p.z + hw > minZ && p.z - hw < maxZ) return false;
    }
    return true;
  }

  function addSolidObstacle(cx, y, cz, sx, sy, sz, kind, actIdx, rotY = 0, scale = 1.0) {
    const rx = Math.abs(Math.cos(rotY)) * sx + Math.abs(Math.sin(rotY)) * sz;
    const rz = Math.abs(Math.sin(rotY)) * sx + Math.abs(Math.cos(rotY)) * sz;
    const minX = cx - rx * 0.5, maxX = cx + rx * 0.5;
    const minZ = cz - rz * 0.5, maxZ = cz + rz * 0.5;
    if (!isBoxClearOfPath(minX, maxX, minZ, maxZ, 0.55)) return false;
    obstacles.push({ cx, y, cz, sx, sy, sz, rotY, scale, kind, actIdx, minX, maxX, minZ, maxZ, minY: y, maxY: y + sy });
    return true;
  }

  const nearJumpOrDrop = (b) => {
    for (const j of jumps) {
      if (b >= j.startBeat - 1.5 && b <= j.endBeat + 1.5) return true;
    }
    for (const d of drops) {
      if (b >= d.beat - 1.5 && b <= d.beat + 2.2) return true;
    }
    return false;
  };

  // 4 Checkpoints
  for (const cp of checkpointDefs) {
    const s = sampleAtBeat(cp.beat);
    pushPlatform({
      x0: s.x - DIRS[s.dir][0] * 3.5, y: s.y, z0: s.z - DIRS[s.dir][2] * 3.5,
      x1: s.x + DIRS[s.dir][0] * 3.5, z1: s.z + DIRS[s.dir][2] * 3.5,
      dir: s.dir, width: 6.4,
      startBeat: cp.beat - 0.5, endBeat: cp.beat + 0.5,
      style: s.style, zoneMode: getRoadZoneAtBeat(cp.beat).mode, padStart: false, padEnd: false, thickness: 2.0,
    });
    checkpoints.push({
      id: cp.id, beat: cp.beat, time: cp.beat * BEAT_SEC,
      x: s.x, y: s.y, z: s.z, dir: s.dir,
      title: cp.title, subtitle: cp.subtitle, activated: false,
    });
  }

  // Finish Portal
  const finSample = sampleAtBeat(finishDef.beat);
  pushPlatform({
    x0: finSample.x - DIRS[finSample.dir][0] * 5.0, y: finSample.y, z0: finSample.z - DIRS[finSample.dir][2] * 5.0,
    x1: finSample.x + DIRS[finSample.dir][0] * 14.0, z1: finSample.z + DIRS[finSample.dir][2] * 14.0,
    dir: finSample.dir, width: 9.8,
    startBeat: finishDef.beat - 0.8, endBeat: TOTAL_BEATS,
    style: 'champions_gold', padStart: false, padEnd: false, starlit: true, thickness: 2.4,
  });
  const finish = { beat: finishDef.beat, time: finishDef.beat * BEAT_SEC, x: finSample.x, y: finSample.y, z: finSample.z, dir: finSample.dir };

  // Dynamic Opening Security / Fire / Sanctuary Gates (5 gates along flat straightaways)
  for (const [idx, gb] of [29.0, 86.0, 151.0, 215.0, 275.0].entries()) {
    const s = sampleAtBeat(gb);
    gates.push({
      id: idx, beat: gb,
      openStartTime: (gb - 2.3) * BEAT_SEC,
      openEndTime: (gb - 0.5) * BEAT_SEC,
      x: s.x, y: s.y, z: s.z, dir: s.dir, width: s.width, openAmount: 0,
    });
  }

  // 10 Prism Diamonds + 3 Golden Crowns across the full 5 Acts
  const diamondBeats = [11.0, 29.0, 51.0, 82.0, 118.0, 149.0, 184.0, 217.0, 248.0, 290.5];
  diamondBeats.forEach((db, idx) => {
    const s = sampleAtBeat(db);
    const lat = idx % 2 === 0 ? 0.5 : -0.5;
    collectibles.push({
      id: `d_${idx}`, kind: 'diamond', index: idx, beat: db,
      x: s.x + (s.dir === 1 ? lat : 0), y: s.y + 1.15, z: s.z + (s.dir === 0 ? lat : 0), collected: false,
    });
  });

  const crownBeats = [
    { beat: 27.25, lat: 0.85 },  // Act I B-Heaven terrace
    { beat: 168.0, lat: -0.85 }, // Act III Fire Wall upper bridge
    { beat: 271.0, lat: 0.85 },  // Act V Champions sky-bridge
  ];
  crownBeats.forEach((cb, idx) => {
    const s = sampleAtBeat(cb.beat);
    const lx = s.x + (s.dir === 1 ? cb.lat : 0);
    const lz = s.z + (s.dir === 0 ? cb.lat : 0);
    pushPlatform({
      x0: lx - 1.2, y: s.y, z0: lz - 1.2, x1: lx + 1.2, z1: lz + 1.2,
      dir: 0, width: 2.6, startBeat: cb.beat - 0.35, endBeat: cb.beat + 0.35,
      style: 'champions_gold', padStart: false, padEnd: false, thickness: 1.5,
    });
    collectibles.push({ id: `c_${idx}`, kind: 'crown', index: idx, beat: cb.beat, x: lx, y: s.y + 1.45, z: lz, collected: false });
  });

  // Solid 3D Multi-Part Obstacles tailored cleanly to each Road Topology!
  // Act I: Open Plaza street obstacles (APCs, Kiosks, Radianite Stacks, Bollards) + Overpass/Trench crates
  for (let b = 3.5; b <= 39.5; b += 1.6) {
    if (nearJumpOrDrop(b)) continue;
    const s = sampleAtBeat(b);
    const zone = getRoadZoneAtBeat(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    if (zone.mode === 'open_plaza') {
      for (const side of [-1, 1]) {
        const laneDist = 3.25 + ((Math.floor(b * 2) + (side > 0 ? 1 : 0)) % 3) * 1.4;
        const idx = Math.floor(b * 2) + (side > 0 ? 1 : 0);
        if (idx % 4 === 0) {
          addSolidObstacle(s.x + px * side * (laneDist + 0.6), s.y, s.z + pz * side * (laneDist + 0.6), 3.6, 1.9, 1.9, 'tactical_apc', 1, baseRot, 0.96);
        } else if (idx % 4 === 1) {
          addSolidObstacle(s.x + px * side * (laneDist + 0.2), s.y, s.z + pz * side * (laneDist + 0.2), 2.3, 2.6, 1.9, 'street_kiosk', 1, baseRot + (side > 0 ? Math.PI : 0), 0.96);
        } else if (idx % 4 === 2) {
          addSolidObstacle(s.x + px * side * laneDist, s.y, s.z + pz * side * laneDist, 2.6, 2.4, 1.8, 'radianite_stack', 1, baseRot, 0.92);
        } else {
          addSolidObstacle(s.x + px * side * laneDist, s.y, s.z + pz * side * laneDist, 1.9, 1.4, 1.4, 'cyber_bollard', 1, baseRot, 1.0);
        }
        // Second outer plaza layer so the flat 30u street feels alive & varied
        const outerD = 7.4 + (idx % 2) * 1.6;
        addSolidObstacle(s.x + px * side * outerD, s.y, s.z + pz * side * outerD, 2.3, 2.2, 1.9, idx % 2 === 0 ? 'radianite_stack' : 'street_kiosk', 1, baseRot, 0.92);
      }
    } else {
      for (const side of [-1, 1]) {
        const dist = 3.1 + ((Math.floor(b) + (side > 0 ? 1 : 0)) % 2) * 0.6;
        const kind = (Math.floor(b) + (side > 0 ? 1 : 0)) % 2 === 0 ? 'radianite_stack' : 'cyber_bollard';
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 1.9, 2.1, 1.7, kind, 1, baseRot, 0.85);
      }
    }
  }

  // Act II: Hidden Fog Ruins (diegetic Colonades, Broken Walls, Crater Debris, Strata Boulders)
  for (let b = 43; b <= 126; b += 2.0) {
    if (nearJumpOrDrop(b)) continue;
    const s = sampleAtBeat(b);
    const zone = getRoadZoneAtBeat(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    for (const side of [-1, 1]) {
      const dist = zone.mode === 'camouflaged'
        ? 3.15 + ((Math.floor(b * 3) + (side > 0 ? 2 : 0)) % 4) * 1.35
        : 3.15 + (Math.floor(b) % 2) * 0.7;
      const roll = (Math.floor(b * 2) + (side > 0 ? 1 : 0)) % 3;
      if (roll === 0) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 1.9, 3.8, 1.9, 'ruined_colonnade', 2, baseRot, 0.96);
      } else if (roll === 1) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.7, 2.8, 1.2, 'broken_fortress_wall', 2, baseRot, 0.95);
      } else {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.4, 1.1, 2.4, 'smoldering_crater_prop', 2, baseRot, 0.92);
      }
      if (zone.mode === 'camouflaged') {
        const outerD = 7.6 + (roll % 2) * 1.8;
        addSolidObstacle(s.x + px * side * outerD, s.y, s.z + pz * side * outerD, 2.4, 2.8, 1.8, roll === 0 ? 'broken_fortress_wall' : 'ruined_colonnade', 2, baseRot + 0.5, 0.92);
      }
    }
  }

  // Act III: Phoenix Basalt Canyon & Hidden Sunken Magma Shelf
  for (let b = 131; b <= 192; b += 2.0) {
    if (nearJumpOrDrop(b)) continue;
    const s = sampleAtBeat(b);
    const zone = getRoadZoneAtBeat(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    for (const side of [-1, 1]) {
      const dist = zone.mode === 'camouflaged'
        ? 3.0 + ((Math.floor(b * 2) + (side > 0 ? 1 : 0)) % 4) * 1.15
        : 3.05 + (Math.floor(b) % 2) * 0.65;
      const roll = (Math.floor(b) + (side > 0 ? 1 : 0)) % 2;
      if (roll === 0) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.0, 3.6, 2.0, 'basalt_columns', 3, baseRot, 0.96);
      } else {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 1.75, 4.2, 1.75, 'obsidian_obelisk', 3, baseRot, 0.95);
      }
      if (zone.mode === 'camouflaged') {
        const outerD = 7.2 + (roll % 2) * 1.6;
        addSolidObstacle(s.x + px * side * outerD, s.y, s.z + pz * side * outerD, 2.0, 3.6, 2.0, 'basalt_columns', 3, baseRot + 0.4, 0.95);
      }
    }
  }

  // Act IV: Sage Sanctuary Plaza & Hidden Emerald Meadow (keep tall trees/bamboo out of immediate camera foreground!)
  for (let b = 197; b <= 231; b += 1.6) {
    if (nearJumpOrDrop(b)) continue;
    const s = sampleAtBeat(b);
    const zone = getRoadZoneAtBeat(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    for (const side of [-1, 1]) {
      // Camera looks from (-X, +Z) toward (+X, -Z); side == (dir===0 ? 1 : -1) is camera-foreground side!
      const isCamFront = (s.dir === 0 && side === 1) || (s.dir === 1 && side === -1);
      const dist = 3.25 + ((Math.floor(b * 2) + (side > 0 ? 1 : 0)) % 4) * 1.4;
      const roll = (Math.floor(b * 2) + (side > 0 ? 1 : 0)) % 5;
      if (roll === 0) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 1.5, 2.7, 1.5, 'stone_lantern', 4, baseRot, 1.0);
      } else if (roll === 1) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.2, 2.0, 2.0, 'mossy_boulder_cluster', 4, baseRot, 1.05);
      } else if (roll === 2) {
        addSolidObstacle(s.x + px * side * (dist + 0.5), s.y, s.z + pz * side * (dist + 0.5), 2.5, 3.2, 1.2, 'sage_jade_barricade', 4, baseRot, 1.0);
      } else if (roll === 3 && zone.mode !== 'viaduct') {
        const treeD = isCamFront ? dist + 4.8 : dist + 1.4;
        addSolidObstacle(s.x + px * side * treeD, s.y, s.z + pz * side * treeD, 1.8, 5.0, 1.8, 'bamboo_grove', 4, baseRot, isCamFront ? 0.85 : 0.96);
      } else if (zone.mode !== 'viaduct') {
        const treeD = isCamFront ? dist + 5.2 : dist + 1.6;
        addSolidObstacle(s.x + px * side * treeD, s.y, s.z + pz * side * treeD, 2.4, 4.5, 2.4, 'weeping_blossom_tree', 4, baseRot, isCamFront ? 0.85 : 0.96);
      }
      if (zone.mode === 'open_plaza' || zone.mode === 'camouflaged') {
        const outerD = isCamFront ? 10.5 + (roll % 2) * 2.0 : 8.0 + (roll % 2) * 1.6;
        addSolidObstacle(s.x + px * side * outerD, s.y, s.z + pz * side * outerD, 2.2, 4.0, 2.2, roll % 2 === 0 ? 'weeping_blossom_tree' : 'bamboo_grove', 4, baseRot, 0.92);
      }
    }
  }

  // Act V: Champions V-Wings, Trophy Spires & Ceremony Pillars
  for (let b = 239; b <= 298; b += 2.2) {
    if (nearJumpOrDrop(b)) continue;
    const s = sampleAtBeat(b);
    const zone = getRoadZoneAtBeat(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    for (const side of [-1, 1]) {
      const dist = zone.mode === 'open_plaza'
        ? 3.2 + ((Math.floor(b) + (side > 0 ? 1 : 0)) % 3) * 1.55
        : 3.15;
      const roll = (Math.floor(b) + (side > 0 ? 1 : 0)) % 2;
      if (roll === 0) {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.2, 4.4, 1.6, 'champions_v_wing', 5, baseRot, 0.95);
      } else {
        addSolidObstacle(s.x + px * side * dist, s.y, s.z + pz * side * dist, 2.2, 6.2, 2.2, 'trophy_spire', 5, baseRot, 0.86);
      }
      if (zone.mode === 'open_plaza') {
        const outerD = 7.6 + (roll % 2) * 1.4;
        addSolidObstacle(s.x + px * side * outerD, s.y, s.z + pz * side * outerD, 2.2, 4.4, 1.8, roll === 0 ? 'trophy_spire' : 'champions_v_wing', 5, baseRot, 0.9);
      }
    }
  }

  return {
    segments,
    platforms,
    obstacles,
    jumpPads,
    checkpoints,
    gates,
    collectibles,
    finish,
    pathSamples,
    sampleAtBeat,
    isClearOfPath,
    isBoxClearOfPath,
    turnTimes: TURN_BEATS.map((b) => b * BEAT_SEC),
  };
}

// =========================================================================
// 5-ACT "DIE FOR YOU" HELD ATMOSPHERE KEYS (Matched to Studio Track Timing)
// =========================================================================

const ATMO_KEYS = [
  {
    // Act I: 0s – 24.0s — Golden Sunset Tokyo-Split Dusk (Warm Coral-Peach Sun vs Cool Indigo Shadows)
    t: 0,
    skyZenith: hexColor('#1d224a'),
    skyHorizon: hexColor('#e88264'),
    skyGround: hexColor('#24233b'),
    sunDir: [0.58, 0.44, 0.68],
    sunColor: hexColor('#ffd9a8'),
    skyAmbient: hexColor('#586aa8'),
    groundAmbient: hexColor('#2d2d45'),
    fogColor: hexColor('#5c4e6b'),
    fogDensity: 0.0040,
    heightFogY: -8.0,
    heightFogDensity: 0.045,
    starAlpha: 0.12,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.90,
    bloomStrength: 0.30,
    exposure: 1.06,
    lineColor: hexColor('#ff3654'),
  },
  {
    t: 24.0,
    skyZenith: hexColor('#1d224a'),
    skyHorizon: hexColor('#e88264'),
    skyGround: hexColor('#24233b'),
    sunDir: [0.58, 0.44, 0.68],
    sunColor: hexColor('#ffd9a8'),
    skyAmbient: hexColor('#586aa8'),
    groundAmbient: hexColor('#2d2d45'),
    fogColor: hexColor('#5c4e6b'),
    fogDensity: 0.0040,
    heightFogY: -8.0,
    heightFogDensity: 0.045,
    starAlpha: 0.12,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.90,
    bloomStrength: 0.30,
    exposure: 1.06,
    lineColor: hexColor('#ff3654'),
  },
  {
    // Act II: 26.8s – 79.5s — Warm Mediterranean Golden-Ochre Sandstone Ruins vs Cool Cobalt Twilight Shadows!
    t: 26.8,
    skyZenith: hexColor('#22375c'),
    skyHorizon: hexColor('#ebb07a'),
    skyGround: hexColor('#362c38'),
    sunDir: [0.58, 0.50, 0.64],
    sunColor: hexColor('#ffe3ab'),
    skyAmbient: hexColor('#49608c'),
    groundAmbient: hexColor('#473536'),
    fogColor: hexColor('#a38370'),
    fogDensity: 0.0038,
    heightFogY: -3.5,
    heightFogDensity: 0.038,
    starAlpha: 0.0,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.90,
    bloomStrength: 0.28,
    exposure: 1.06,
    lineColor: hexColor('#ff2b44'),
  },
  {
    t: 79.5,
    skyZenith: hexColor('#22375c'),
    skyHorizon: hexColor('#ebb07a'),
    skyGround: hexColor('#362c38'),
    sunDir: [0.58, 0.50, 0.64],
    sunColor: hexColor('#ffe3ab'),
    skyAmbient: hexColor('#49608c'),
    groundAmbient: hexColor('#473536'),
    fogColor: hexColor('#a38370'),
    fogDensity: 0.0038,
    heightFogY: -3.5,
    heightFogDensity: 0.038,
    starAlpha: 0.0,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.90,
    bloomStrength: 0.28,
    exposure: 1.06,
    lineColor: hexColor('#ff2b44'),
  },
  {
    // Act III: 82.4s – 121.0s — Phoenix Sunset Volcanic Sanctuary (Plum Sky & Molten Amber Glow)
    t: 82.4,
    skyZenith: hexColor('#1c123b'),
    skyHorizon: hexColor('#eb6331'),
    skyGround: hexColor('#2e121e'),
    sunDir: [0.68, 0.40, 0.60],
    sunColor: hexColor('#ffba5e'),
    skyAmbient: hexColor('#6b4787'),
    groundAmbient: hexColor('#472129'),
    fogColor: hexColor('#6b2c32'),
    fogDensity: 0.0044,
    heightFogY: -4.5,
    heightFogDensity: 0.042,
    starAlpha: 0.12,
    auroraAlpha: 0.0,
    lavaAlpha: 1.0,
    bloomThreshold: 0.84,
    bloomStrength: 0.38,
    exposure: 1.08,
    lineColor: hexColor('#ff9224'),
  },
  {
    t: 121.0,
    skyZenith: hexColor('#1c123b'),
    skyHorizon: hexColor('#eb6331'),
    skyGround: hexColor('#2e121e'),
    sunDir: [0.68, 0.40, 0.60],
    sunColor: hexColor('#ffba5e'),
    skyAmbient: hexColor('#6b4787'),
    groundAmbient: hexColor('#472129'),
    fogColor: hexColor('#6b2c32'),
    fogDensity: 0.0044,
    heightFogY: -4.5,
    heightFogDensity: 0.042,
    starAlpha: 0.12,
    auroraAlpha: 0.0,
    lavaAlpha: 1.0,
    bloomThreshold: 0.84,
    bloomStrength: 0.38,
    exposure: 1.08,
    lineColor: hexColor('#ff9224'),
  },
  {
    // Act IV: 124.0s – 146.0s — Golden-Hour Zen Sakura & Vermilion Sanctuary (Warm Apricot Sun vs Cerulean-Teal Shadows!)
    t: 124.0,
    skyZenith: hexColor('#1d6e96'),
    skyHorizon: hexColor('#fae0b4'),
    skyGround: hexColor('#28524d'),
    sunDir: [0.52, 0.54, 0.66],
    sunColor: hexColor('#ffebb3'),
    skyAmbient: hexColor('#366e85'),
    groundAmbient: hexColor('#234742'),
    fogColor: hexColor('#94c2b5'),
    fogDensity: 0.0032,
    heightFogY: -2.0,
    heightFogDensity: 0.032,
    starAlpha: 0.0,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.92,
    bloomStrength: 0.24,
    exposure: 1.06,
    lineColor: hexColor('#ff4f6d'),
  },
  {
    t: 146.0,
    skyZenith: hexColor('#1d6e96'),
    skyHorizon: hexColor('#fae0b4'),
    skyGround: hexColor('#28524d'),
    sunDir: [0.52, 0.54, 0.66],
    sunColor: hexColor('#ffebb3'),
    skyAmbient: hexColor('#366e85'),
    groundAmbient: hexColor('#234742'),
    fogColor: hexColor('#94c2b5'),
    fogDensity: 0.0032,
    heightFogY: -2.0,
    heightFogDensity: 0.032,
    starAlpha: 0.0,
    auroraAlpha: 0.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.92,
    bloomStrength: 0.24,
    exposure: 1.06,
    lineColor: hexColor('#ff4f6d'),
  },
  {
    // Act V: 148.6s – 195s — Champions Royal Ivory-Gold Celestial Citadel
    t: 148.6,
    skyZenith: hexColor('#0a0d26'),
    skyHorizon: hexColor('#8c2e5c'),
    skyGround: hexColor('#101333'),
    sunDir: [0.46, 0.56, -0.68],
    sunColor: hexColor('#ffe8a3'),
    skyAmbient: hexColor('#54438a'),
    groundAmbient: hexColor('#211940'),
    fogColor: hexColor('#361d4a'),
    fogDensity: 0.0034,
    heightFogY: 0.0,
    heightFogDensity: 0.030,
    starAlpha: 1.0,
    auroraAlpha: 1.0,
    lavaAlpha: 0.0,
    bloomThreshold: 0.86,
    bloomStrength: 0.36,
    exposure: 1.12,
    lineColor: hexColor('#ffd854'),
  },
];

export function sampleAtmosphere(t) {
  let i = 0;
  while (i < ATMO_KEYS.length - 2 && t >= ATMO_KEYS[i + 1].t) i++;
  const a = ATMO_KEYS[i];
  const b = ATMO_KEYS[Math.min(i + 1, ATMO_KEYS.length - 1)];
  const u = b.t > a.t ? smoothstep(a.t, b.t, t) : 0;
  return {
    skyZenith: lerpColor(a.skyZenith, b.skyZenith, u),
    skyHorizon: lerpColor(a.skyHorizon, b.skyHorizon, u),
    skyGround: lerpColor(a.skyGround, b.skyGround, u),
    sunDir: [lerp(a.sunDir[0], b.sunDir[0], u), lerp(a.sunDir[1], b.sunDir[1], u), lerp(a.sunDir[2], b.sunDir[2], u)],
    sunColor: lerpColor(a.sunColor, b.sunColor, u),
    skyAmbient: lerpColor(a.skyAmbient, b.skyAmbient, u),
    groundAmbient: lerpColor(a.groundAmbient, b.groundAmbient, u),
    fogColor: lerpColor(a.fogColor, b.fogColor, u),
    fogDensity: lerp(a.fogDensity, b.fogDensity, u),
    heightFogY: lerp(a.heightFogY, b.heightFogY, u),
    heightFogDensity: lerp(a.heightFogDensity, b.heightFogDensity, u),
    starAlpha: lerp(a.starAlpha, b.starAlpha, u),
    auroraAlpha: lerp(a.auroraAlpha, b.auroraAlpha, u),
    lavaAlpha: lerp(a.lavaAlpha, b.lavaAlpha, u),
    bloomThreshold: lerp(a.bloomThreshold, b.bloomThreshold, u),
    bloomStrength: lerp(a.bloomStrength, b.bloomStrength, u),
    exposure: lerp(a.exposure, b.exposure, u),
    lineColor: lerpColor(a.lineColor, b.lineColor, u),
  };
}

// =========================================================================
// DYNAMIC CAMERA CHOREOGRAPHY (3:12 Studio Track Arc)
// =========================================================================

const CAM_KEYS = [
  { t: 0,     dist: 23.0, height: 14.8, yawDeg: -45, lookAhead: 7.5, fov: 46 },
  { t: 13.0,  dist: 25.0, height: 15.2, yawDeg: -36, lookAhead: 8.2, fov: 48 },
  { t: 28.0,  dist: 27.0, height: 16.5, yawDeg: -52, lookAhead: 8.6, fov: 49 },
  { t: 47.0,  dist: 29.0, height: 16.2, yawDeg: -43, lookAhead: 9.2, fov: 51 },
  { t: 70.0,  dist: 26.0, height: 16.0, yawDeg: -38, lookAhead: 8.4, fov: 48 },
  { t: 86.0,  dist: 26.5, height: 17.8, yawDeg: -52, lookAhead: 8.6, fov: 49 },
  { t: 101.0, dist: 28.5, height: 15.8, yawDeg: -43, lookAhead: 9.2, fov: 51 },
  { t: 126.0, dist: 24.5, height: 15.5, yawDeg: -36, lookAhead: 8.5, fov: 48 },
  { t: 142.0, dist: 26.5, height: 16.5, yawDeg: -49, lookAhead: 8.8, fov: 49 },
  { t: 150.0, dist: 28.5, height: 16.2, yawDeg: -44, lookAhead: 9.5, fov: 52 },
  { t: 172.0, dist: 27.0, height: 15.2, yawDeg: -39, lookAhead: 9.2, fov: 51 },
  { t: 186.0, dist: 33.0, height: 18.5, yawDeg: -43, lookAhead: 10.4, fov: 53 },
];

export function sampleCameraChoreo(t) {
  let i = 0;
  while (i < CAM_KEYS.length - 2 && t >= CAM_KEYS[i + 1].t) i++;
  const a = CAM_KEYS[i];
  const b = CAM_KEYS[Math.min(i + 1, CAM_KEYS.length - 1)];
  const u = b.t > a.t ? smoothstep(a.t, b.t, t) : 0;
  return {
    dist: lerp(a.dist, b.dist, u),
    height: lerp(a.height, b.height, u),
    yawDeg: lerp(a.yawDeg, b.yawDeg, u),
    lookAhead: lerp(a.lookAhead, b.lookAhead, u),
    fov: lerp(a.fov, b.fov, u),
  };
}
