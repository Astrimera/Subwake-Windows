// Automated Physics, Music Score, DSP Synth & Scene Mesh Verification Suite
import { buildMusicScore, BEAT_SEC, TOTAL_DURATION } from '../src/level/musicScore.js';
import { buildLevelData, getPlatformSurfaceY, SPEED, LINE_SIZE, GRAVITY, DIRS } from '../src/level/levelData.js';
import { buildWorldScene } from '../src/level/sceneBuilder.js';
import { synthesizeScoreToStereoPCM } from '../src/engine/audio.js';
import { clamp, smoothstep, Ease, createRng } from '../src/engine/math.js';

const score = buildMusicScore();
console.log(`[Score] Total note/percussion events: ${score.length}`);
const badNotes = score.filter((e) => !Number.isFinite(e.time) || !Number.isFinite(e.dur) || !Number.isFinite(e.midi));
if (badNotes.length > 0) {
  throw new Error(`Found ${badNotes.length} invalid score events!`);
}

// Benchmark & verify Pure-JS Concert-Hall DSP Synthesizer
const t0 = performance.now();
const pcm = synthesizeScoreToStereoPCM(28000);
const synthMs = performance.now() - t0;
let peak = 0, sumSq = 0;
for (let i = 0; i < pcm.left.length; i++) {
  const s = (pcm.left[i] + pcm.right[i]) * 0.5;
  if (!Number.isFinite(s)) throw new Error('NaN/Inf detected in synthesized PCM!');
  const a = Math.abs(s);
  if (a > peak) peak = a;
  sumSq += s * s;
}
const rms = Math.sqrt(sumSq / pcm.left.length);
console.log(`[DSP Synth] Rendered ${pcm.duration.toFixed(1)}s stereo @ ${pcm.sampleRate}Hz in ${synthMs.toFixed(0)}ms | peak=${peak.toFixed(3)} | rms=${rms.toFixed(3)}`);
if (rms < 0.03 || peak > 1.0) throw new Error(`Abnormal audio loudness: rms=${rms}, peak=${peak}`);

const level = buildLevelData();
const slopedCount = level.platforms.filter((p) => p.isSlope).length;
const dropCount = level.segments.filter((s) => s.kind === 'drop').length;
let minY = 1e9, maxY = -1e9;
for (const s of level.pathSamples) {
  if (s.y < minY) minY = s.y;
  if (s.y > maxY) maxY = s.y;
}
console.log(`[Level] Segments: ${level.segments.length}, Platforms: ${level.platforms.length} (Sloped: ${slopedCount}), Jumps: ${level.jumpPads.length}, Drops: ${dropCount}, Elevation: [${minY.toFixed(1)}, ${maxY.toFixed(1)}] (Relief=${(maxY - minY).toFixed(1)}u), SolidObstacles: ${level.obstacles.length}, Gates: ${level.gates.length}, Collectibles: ${level.collectibles.length}, Checkpoints: ${level.checkpoints.length}`);
if (slopedCount !== 0) {
  throw new Error(`Expected 0 sloped walkable platforms, found ${slopedCount}!`);
}
if (maxY - minY < 12 || maxY - minY > 22 || level.jumpPads.length !== 8 || dropCount !== 6) {
  throw new Error(`Unexpected stepped elevation parameters: relief=${(maxY - minY).toFixed(1)}, jumps=${level.jumpPads.length}, drops=${dropCount}`);
}

// Verify ALL 5 Acts' static, water & volumetric beam meshes + all 5 Road Topologies!
const topologies = new Set(level.platforms.map((p) => p.zoneMode));
console.log(`[Topologies] Active zone modes (${topologies.size}): ${Array.from(topologies).join(', ')}`);
for (const req of ['open_plaza', 'camouflaged', 'sunken_trench', 'viaduct', 'sky_bridge']) {
  if (!topologies.has(req)) throw new Error(`Missing required road topology: ${req}`);
}
if (level.obstacles.length < 140) {
  throw new Error(`Expected >= 140 grounded 3D obstacles across zones, got ${level.obstacles.length}`);
}

const mockRenderer = {
  uploadMesh(data) {
    return { vertexCount: data.vertexCount, indexCount: data.indexCount, tris: data.indexCount / 3 };
  },
};
const world = buildWorldScene(mockRenderer, level);
for (let a = 1; a <= 5; a++) {
  const sm = world.staticActMeshes[a];
  const wm = world.waterActMeshes[a];
  const bm = world.beamActMeshes[a];
  console.log(`[World Act ${a}] Static tris=${sm ? sm.tris : 0} | Water tris=${wm ? wm.tris : 0} | GodRay tris=${bm ? bm.tris : 0}`);
  if (!sm || sm.tris < 10000 || sm.tris > 55000) throw new Error(`Act ${a} static mesh out of range (${sm ? sm.tris : 0} tris)!`);
}
console.log(`[Living Props] Gears=${world.animatedGears.length} | Wheels=${world.animatedWheels.length} | Crystals=${world.floatingCrystals.length} | Orbital=${world.orbitalSpheres.length} | DynamicPlatforms=${world.dynamicPlatforms.length}`);

// Check lateral drift balance
let minLat = 1e9, maxLat = -1e9;
for (const s of level.pathSamples) {
  const lat = (s.x + s.z) * 0.7071;
  if (lat < minLat) minLat = lat;
  if (lat > maxLat) maxLat = lat;
}
console.log(`[Path] Finish at (${level.finish.x.toFixed(1)}, ${level.finish.y.toFixed(1)}, ${level.finish.z.toFixed(1)}), Lateral drift range: [${minLat.toFixed(1)}, ${maxLat.toFixed(1)}]`);

function simulateRun(name, timingOffsetFn, visualClosedLoop = false) {
  const lvl = buildLevelData();
  let t = 0;
  let headX = 0, headBottomY = 0, headZ = 0, vy = 0, dir = 0, grounded = true;
  const firedPads = new Set();
  const dt = 0.004;
  let turnIdx = 0;
  const turnCorners = lvl.turnTimes.map((tt, idx) => {
    const s = lvl.sampleAtBeat(tt / BEAT_SEC);
    return { t: tt, x: s.x, z: s.z, dir: s.dir, offsetSec: timingOffsetFn(idx) };
  });
  let jumpCount = 0, landCount = 0, cpCount = 0, diaCount = 0, crnCount = 0;
  let inputBuf = 0;

  while (t < lvl.finish.time + 0.3) {
    t += dt;
    for (const p of lvl.platforms) {
      if (p.rising) {
        const u = clamp((t - (p.startTime - 1.55)) / 1.15, 0, 1);
        p.curYOffset = (1 - Ease.outBack(u)) * -4.8;
        if (u >= 1) p.curYOffset = 0;
      } else if (p.folding) {
        const u = clamp((t - (p.startTime - 1.45)) / 1.1, 0, 1);
        p.foldAngle = u < 1 ? (1 - Ease.outBack(u)) * 1.45 : 0;
        p.curYOffset = u < 1 ? (1 - Ease.outCubic(u)) * -1.8 : 0;
      } else if (p.crumbling) {
        const after = t - (p.endTime + 0.65);
        p.curYOffset = after > 0 ? -0.5 * 24.0 * after * after : 0;
      }
    }
    for (const g of lvl.gates) {
      g.openAmount = smoothstep(g.openStartTime, g.openEndTime, t);
    }

    if (turnIdx < turnCorners.length) {
      const tc = turnCorners[turnIdx];
      let shouldTurn = false;
      if (visualClosedLoop) {
        // Real human watching the corner: taps when line reaches corner along current axis + random error!
        const along = dir === 0 ? (headX - tc.x) : (tc.z - headZ);
        shouldTurn = along >= tc.offsetSec * SPEED;
      } else {
        shouldTurn = t >= tc.t + tc.offsetSec;
      }
      if (shouldTurn) {
        if (grounded) {
          dir = 1 - dir;
          turnIdx++;
        } else {
          inputBuf = 0.095;
          turnIdx++;
        }
      }
    }
    if (inputBuf > 0) inputBuf = Math.max(0, inputBuf - dt);

    if (grounded) {
      for (const jp of lvl.jumpPads) {
        if (firedPads.has(jp.id)) continue;
        const along = (headX - jp.x) * DIRS[jp.dir][0] + (headZ - jp.z) * DIRS[jp.dir][2];
        const lat = Math.abs((headX - jp.x) * DIRS[1 - jp.dir][0] + (headZ - jp.z) * DIRS[1 - jp.dir][2]);
        if (along >= -0.35 && along <= 1.25 && lat <= jp.width * 0.55 && Math.abs(headBottomY - jp.y) < 0.8) {
          firedPads.add(jp.id);
          grounded = false;
          vy = jp.vy;
          jumpCount++;
          break;
        }
      }
    }

    headX += DIRS[dir][0] * SPEED * dt;
    headZ += DIRS[dir][2] * SPEED * dt;

    const footPad = LINE_SIZE * 0.36;
    let bestPlat = null, bestY = -1e9;
    for (const p of lvl.platforms) {
      if (p.curYOffset < -1.2) continue;
      if (headX + footPad >= p.minX && headX - footPad <= p.maxX && headZ + footPad >= p.minZ && headZ - footPad <= p.maxZ) {
        const sy = getPlatformSurfaceY(p, headX, headZ);
        if (sy <= headBottomY + 0.72 && sy > bestY) {
          bestY = sy;
          bestPlat = p;
        }
      }
    }

    const wasGrounded = grounded;
    const prevGroundedY = headBottomY;

    if (grounded) {
      if (bestPlat && Math.abs(bestY - headBottomY) <= 0.72) {
        if (wasGrounded && Math.abs(bestY - prevGroundedY) > 0.001) {
          console.error(`FAIL [${name}] Walked on non-flat surface at t=${t.toFixed(2)}s (deltaY=${(bestY - prevGroundedY).toFixed(4)})`);
          return false;
        }
        headBottomY = bestY;
        vy = 0;
      } else {
        grounded = false;
        vy = 0;
      }
    } else {
      const prevY = headBottomY;
      vy -= GRAVITY * dt;
      headBottomY += vy * dt;
      if (vy <= 0 && bestPlat && prevY >= bestY - 0.55 && headBottomY <= bestY + 0.16) {
        headBottomY = bestY;
        vy = 0;
        grounded = true;
        landCount++;
        if (inputBuf > 0) {
          dir = 1 - dir;
          inputBuf = 0;
        }
      } else {
        const ideal = lvl.sampleAtBeat(t / BEAT_SEC);
        if (headBottomY < ideal.y - 8.5) {
          console.error(`FAIL [${name}] Fell into abyss at t=${t.toFixed(2)}s (beat ${(t / BEAT_SEC).toFixed(2)}), head=(${headX.toFixed(2)}, ${headBottomY.toFixed(2)}, ${headZ.toFixed(2)}), ideal=(${ideal.x.toFixed(2)}, ${ideal.y.toFixed(2)}, ${ideal.z.toFixed(2)})`);
          return false;
        }
      }
    }

    for (const g of lvl.gates) {
      if (g.openAmount >= 0.72) continue;
      if (Math.abs(headX - g.x) < 0.75 && Math.abs(headZ - g.z) < 0.75 && Math.abs(headBottomY - g.y) < 2.0) {
        console.error(`FAIL [${name}] Hit closed gate ${g.id} at t=${t.toFixed(2)}s (openAmount=${g.openAmount.toFixed(2)})`);
        return false;
      }
    }

    const hitHalf = LINE_SIZE * 0.42;
    for (const o of lvl.obstacles) {
      if (headX + hitHalf > o.minX && headX - hitHalf < o.maxX && headZ + hitHalf > o.minZ && headZ - hitHalf < o.maxZ && headBottomY < o.maxY - 0.15 && headBottomY + LINE_SIZE > o.minY + 0.1) {
        console.error(`FAIL [${name}] Crashed into solid obstacle '${o.kind}' at t=${t.toFixed(2)}s (beat ${(t / BEAT_SEC).toFixed(2)}), head=(${headX.toFixed(2)}, ${headZ.toFixed(2)}), obs=(${o.cx.toFixed(2)}, ${o.cz.toFixed(2)})`);
        return false;
      }
    }

    for (const col of lvl.collectibles) {
      if (col.collected) continue;
      if (Math.hypot(headX - col.x, headBottomY + 0.5 - col.y, headZ - col.z) < (col.kind === 'crown' ? 1.85 : 1.7)) {
        col.collected = true;
        if (col.kind === 'diamond') diaCount++;
        else crnCount++;
      }
    }
    for (const cp of lvl.checkpoints) {
      if (!cp.activated && Math.hypot(headX - cp.x, headZ - cp.z) < 2.8) {
        cp.activated = true;
        cpCount++;
      }
    }

    if (t >= lvl.finish.time - 0.15 && Math.hypot(headX - lvl.finish.x, headZ - lvl.finish.z) < 4.5) {
      const ok = jumpCount === 8 && cpCount === 4 && diaCount === 10 && crnCount === 3;
      if (!ok) {
        console.error(`FAIL [${name}] Incomplete clear: Jumps=${jumpCount}/8, CP=${cpCount}/4, Diamonds=${diaCount}/10, Crowns=${crnCount}/3`);
        return false;
      }
      console.log(`PASS [${name}] 100% CLEAR at t=${t.toFixed(2)}s | Jumps=${jumpCount}/8 | Landings=${landCount} | CP=${cpCount}/4 | Diamonds=${diaCount}/10 | Crowns=${crnCount}/3`);
      return true;
    }
  }
  console.error(`FAIL [${name}] Did not reach finish portal! Final pos=(${headX.toFixed(2)}, ${headBottomY.toFixed(2)}, ${headZ.toFixed(2)}), finish=(${lvl.finish.x.toFixed(2)}, ${lvl.finish.y.toFixed(2)}, ${lvl.finish.z.toFixed(2)})`);
  return false;
}

const rng = createRng(42);
const results = [
  simulateRun('Exact 0ms Beat-Locked', () => 0, false),
  simulateRun('Systematic Early -55ms', () => -0.055, false),
  simulateRun('Systematic Late +55ms', () => +0.055, false),
  simulateRun('Realistic Human Visual Jitter +-60ms', () => (rng() - 0.5) * 0.12, true),
];

if (!results.every(Boolean)) {
  process.exit(1);
}
console.log('ALL PHYSICS & TIMING VERIFICATIONS PASSED!');
