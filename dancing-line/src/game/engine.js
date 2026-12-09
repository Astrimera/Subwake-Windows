// Core Dancing Line Simulation Engine:
// Audio-locked clock, seamless mitered tail extrusion, parabolic jump pads,
// drop-downs, dynamic rising/crumbling platforms, animated gates/gears/astrolabes,
// biome particles, water ripples, shatter physics, auto-play, and camera choreography.

import { WebGL2Renderer } from '../engine/renderer.js';
import { MusicAudioEngine } from '../engine/audio.js';
import { Mat4, Vec3, clamp, lerp, smoothstep, Ease, DEG2RAD, hexColor, TAU } from '../engine/math.js';
import { BEAT_SEC, TOTAL_DURATION, ACT_SECTIONS, BEAT_PULSES } from '../level/musicScore.js';
import {
  buildLevelData, sampleAtmosphere, sampleCameraChoreo, getPlatformSurfaceY,
  SPEED, LINE_SIZE, GRAVITY, DIRS, getActForBeat,
} from '../level/levelData.js';
import { buildWorldScene } from '../level/sceneBuilder.js';

export const GameState = {
  TITLE: 'TITLE',
  LOADING: 'LOADING',
  PLAYING: 'PLAYING',
  PAUSED: 'PAUSED',
  DEAD: 'DEAD',
  VICTORY: 'VICTORY',
};

export class DancingLineGame {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.cb = callbacks;

    this.renderer = new WebGL2Renderer(canvas);
    this.audio = new MusicAudioEngine();
    this.level = buildLevelData();
    this.world = buildWorldScene(this.renderer, this.level);
    this._customBlueprint = null;

    this.state = GameState.TITLE;
    this.autoPlay = false;
    this.showGuide = true;

    // Player simulation state
    this.songTime = 0;
    this.visualTime = 0;
    this.headX = 0;
    this.headBottomY = 0;
    this.headZ = 0;
    this.vy = 0;
    this.dir = 0;
    this.grounded = true;
    this.currentSlope = 0;
    this.beatPulse = 0;
    this._lastPulseIdx = -1;
    this.tailSegments = [];
    this.activeTailSeg = null;
    this.firedJumpPads = new Set();
    this.inputBufferTimer = 0;
    this.nextAutoTurnIdx = 0;
    this.currentActId = 1;
    this.activeCheckpointIdx = -1; // -1 = start from 0%
    this.usedCheckpoint = false;

    // Run stats & best record
    this.diamondsCollected = 0;
    this.crownsCollected = 0;
    this.attempts = 0;
    this.bestPercent = this._loadNumber('dl_best_pct', 0);
    this.bestDiamonds = this._loadNumber('dl_best_dia', 0);
    this.bestCrowns = this._loadNumber('dl_best_crn', 0);

    // Camera state
    this.camPos = Vec3.create(-17, 19.5, 17);
    this.camTarget = Vec3.create(4, 0, -4);
    this.camShake = 0;
    this.camFov = 44;

    // Particles & ripples
    this.opaqueParticles = [];
    this.additiveParticles = [];
    this.ripples = [];
    this._ambientSpawnAcc = 0;
    this._fireworkAcc = 0;

    // Reusable matrix pool for draw submissions
    this._matPool = [];
    this._matPoolIdx = 0;

    this._lastFrameMs = performance.now();
    this._rafId = 0;

    this._resetToStart(-1, false);
  }

  _loadNumber(key, fallback) {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) ? v : fallback;
    } catch (_) {
      return fallback;
    }
  }

  _saveBest() {
    const pct = this.getProgressPercent();
    if (pct > this.bestPercent) this.bestPercent = pct;
    if (this.diamondsCollected > this.bestDiamonds) this.bestDiamonds = this.diamondsCollected;
    if (this.crownsCollected > this.bestCrowns) this.bestCrowns = this.crownsCollected;
    try {
      localStorage.setItem('dl_best_pct', String(this.bestPercent));
      localStorage.setItem('dl_best_dia', String(this.bestDiamonds));
      localStorage.setItem('dl_best_crn', String(this.bestCrowns));
    } catch (_) {}
  }

  _allocMat() {
    if (this._matPoolIdx >= this._matPool.length) {
      this._matPool.push(Mat4.create());
    }
    return this._matPool[this._matPoolIdx++];
  }

  startLoop() {
    this._lastFrameMs = performance.now();
    const tick = (nowMs) => {
      const rawDt = (nowMs - this._lastFrameMs) / 1000;
      this._lastFrameMs = nowMs;
      const dt = clamp(rawDt, 0.001, 0.05);
      this._update(dt);
      this._render();
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  async reloadCustomBlueprint() {
    try {
      const res = await fetch('./api/blueprint');
      if (!res.ok) return;
      const data = await res.json();
      if (data && Array.isArray(data.props) && data.props.length > 0) {
        this._customBlueprint = data;
        this.world = buildWorldScene(this.renderer, this.level, data);
      }
    } catch (_) {}
  }

  destroy() {
    cancelAnimationFrame(this._rafId);
    this.audio.stop();
  }

  async ensureAudioReady() {
    this.audio.ensureContext();
    if (this.audio.audioMode === 'youtube' && this.audio.ytReady) return;
    if (this.audio.audioMode === 'local' && this.audio.songBuffer) return;
    if (this.audio.audioMode === 'youtube' && !this.audio.ytReady) {
      // Wait briefly if YouTube is finishing handshake, else fall back cleanly to built-in synth
      for (let i = 0; i < 15 && !this.audio.ytReady && this.audio.audioMode === 'youtube'; i++) {
        await new Promise((r) => setTimeout(r, 120));
      }
      if (this.audio.audioMode === 'youtube' && this.audio.ytReady) return;
      this.audio.audioMode = 'synth';
    }
    if (!this.audio.songBuffer) {
      this.state = GameState.LOADING;
      this._emitState();
      await this.audio.renderSoundtrack((msg) => {
        if (this.cb.onStatus) this.cb.onStatus(msg);
      });
    }
  }

  async startGame({ fromCheckpoint = false, autoPlay = null } = {}) {
    if (autoPlay !== null) this.autoPlay = autoPlay;
    await this.ensureAudioReady();

    const cpIdx = fromCheckpoint ? this.activeCheckpointIdx : -1;
    this.usedCheckpoint = cpIdx >= 0;
    this.attempts += 1;
    this._resetToStart(cpIdx, true);

    this.state = GameState.PLAYING;
    this.audio.playFrom(this.songTime);
    this._emitState();
    this._announceAct(getActForBeat(this.songTime / BEAT_SEC));
  }

  // Jump directly to any of the 5 Acts (1..5)
  async jumpToAct(actIndex) {
    await this.ensureAudioReady();
    const act = ACT_SECTIONS[clamp(actIndex - 1, 0, ACT_SECTIONS.length - 1)];
    const actStartBeats = [0, 40, 128, 194, 233];
    const startBeat = actStartBeats[act.id - 1] ?? 0;
    const s = this.level.sampleAtBeat(startBeat);

    this.songTime = startBeat * BEAT_SEC;
    this.headX = s.x;
    this.headBottomY = s.y;
    this.headZ = s.z;
    this.dir = s.dir;
    this.vy = 0;
    this.grounded = true;
    this.currentSlope = 0;
    this.beatPulse = 0;
    this._lastPulseIdx = -1;
    this.firedJumpPads.clear();
    this.inputBufferTimer = 0;
    this.opaqueParticles.length = 0;
    this.additiveParticles.length = 0;
    this.ripples.length = 0;

    for (const c of this.level.collectibles) c.collected = c.beat < startBeat;
    this._recountCollectibles();
    for (const cp of this.level.checkpoints) cp.activated = cp.beat <= startBeat;
    this.activeCheckpointIdx = act.id - 2;
    this.usedCheckpoint = act.id > 1;

    this.nextAutoTurnIdx = 0;
    while (this.nextAutoTurnIdx < this.level.turnTimes.length && this.level.turnTimes[this.nextAutoTurnIdx] <= this.songTime + 0.01) {
      this.nextAutoTurnIdx++;
    }

    this.tailSegments = [];
    this.activeTailSeg = this._createTailSegment(this.headX, this.headBottomY, this.headZ, this.dir, 0);
    this._snapCameraImmediate();

    this.state = GameState.PLAYING;
    this.audio.playFrom(this.songTime);
    this.currentActId = act.id;
    this._emitState();
    this._announceAct(act);
  }

  _resetToStart(cpIdx, isPlaying) {
    let startBeat = 0;
    if (cpIdx >= 0 && cpIdx < this.level.checkpoints.length) {
      startBeat = this.level.checkpoints[cpIdx].beat;
    } else {
      this.activeCheckpointIdx = -1;
      for (const cp of this.level.checkpoints) cp.activated = false;
    }

    const s = this.level.sampleAtBeat(startBeat);
    this.songTime = startBeat * BEAT_SEC;
    this.headX = s.x;
    this.headBottomY = s.y;
    this.headZ = s.z;
    this.dir = s.dir;
    this.vy = 0;
    this.grounded = true;
    this.currentSlope = 0;
    this.beatPulse = 0;
    this._lastPulseIdx = -1;
    this.firedJumpPads.clear();
    this.inputBufferTimer = 0;
    this.camShake = 0;
    this.opaqueParticles.length = 0;
    this.additiveParticles.length = 0;
    this.ripples.length = 0;

    // Reset collectibles at or ahead of startBeat
    for (const c of this.level.collectibles) {
      if (cpIdx < 0 || c.beat >= startBeat) c.collected = false;
    }
    this._recountCollectibles();

    this.nextAutoTurnIdx = 0;
    while (
      this.nextAutoTurnIdx < this.level.turnTimes.length &&
      this.level.turnTimes[this.nextAutoTurnIdx] <= this.songTime + 0.01
    ) {
      this.nextAutoTurnIdx++;
    }

    this.tailSegments = [];
    this.activeTailSeg = this._createTailSegment(this.headX, this.headBottomY, this.headZ, this.dir, 0);
    this.currentActId = getActForBeat(startBeat).id;

    for (const p of this.level.platforms) {
      p.curYOffset = 0;
      p.foldAngle = 0;
      p.glow = 0;
    }

    if (isPlaying) {
      this._snapCameraImmediate();
    }
  }

  _createTailSegment(x, bottomY, z, dir, slope = 0) {
    const atmo = sampleAtmosphere(this.songTime);
    const cy = bottomY + LINE_SIZE * 0.5;
    const seg = {
      x0: x, y0: cy, z0: z,
      x1: x, y1: cy, z1: z,
      dir,
      slope,
      color: [...atmo.lineColor],
    };
    this.tailSegments.push(seg);
    if (this.tailSegments.length > 110) {
      this.tailSegments.shift();
    }
    return seg;
  }

  _recountCollectibles() {
    let d = 0, c = 0;
    for (const col of this.level.collectibles) {
      if (col.collected) {
        if (col.kind === 'diamond') d++;
        else c++;
      }
    }
    this.diamondsCollected = d;
    this.crownsCollected = c;
  }

  togglePause() {
    if (this.state === GameState.PLAYING) {
      this.state = GameState.PAUSED;
      this.audio.pause();
      this._emitState();
    } else if (this.state === GameState.PAUSED) {
      this.state = GameState.PLAYING;
      this.audio.resume();
      this._emitState();
    }
  }

  toggleGuide() {
    this.showGuide = !this.showGuide;
    this._emitState();
    return this.showGuide;
  }

  toggleAutoPlay() {
    this.autoPlay = !this.autoPlay;
    // Re-sync auto turn pointer to current songTime
    this.nextAutoTurnIdx = 0;
    while (
      this.nextAutoTurnIdx < this.level.turnTimes.length &&
      this.level.turnTimes[this.nextAutoTurnIdx] <= this.songTime + 0.015
    ) {
      this.nextAutoTurnIdx++;
    }
    this._emitState();
    return this.autoPlay;
  }

  handleTurnInput() {
    if (this.state !== GameState.PLAYING) return;
    if (this.autoPlay) return;
    if (this.grounded) {
      this._executeTurn();
    } else {
      // Generous 95ms pre-landing turn buffer for crisp jump/drop landings
      this.inputBufferTimer = 0.095;
    }
  }

  _executeTurn() {
    if (this.activeTailSeg) {
      this.activeTailSeg.x1 = this.headX;
      this.activeTailSeg.y1 = this.headBottomY + LINE_SIZE * 0.5;
      this.activeTailSeg.z1 = this.headZ;
    }
    this.dir = 1 - this.dir;
    this.activeTailSeg = this._createTailSegment(this.headX, this.headBottomY, this.headZ, this.dir, 0);
    this.inputBufferTimer = 0;

    this.audio.playTurnSfx(this.currentActId);
    const atmo = sampleAtmosphere(this.songTime);
    this._spawnBurst(this.headX, this.headBottomY + 0.45, this.headZ, atmo.lineColor, 10, 4.5, true);

    if (this.currentActId === 3 || this.currentActId === 4 || this.currentActId === 5) {
      this._spawnRipple(this.headX, this.headZ, this.currentActId === 5 ? 1.35 : 0.9);
    }
  }

  getProgressPercent() {
    return clamp(Math.floor((this.songTime / this.level.finish.time) * 100), 0, 100);
  }

  _emitState() {
    if (this.cb.onStateChange) {
      this.cb.onStateChange({
        state: this.state,
        percent: this.getProgressPercent(),
        bestPercent: this.bestPercent,
        diamonds: this.diamondsCollected,
        crowns: this.crownsCollected,
        bestDiamonds: this.bestDiamonds,
        bestCrowns: this.bestCrowns,
        autoPlay: this.autoPlay,
        showGuide: this.showGuide,
        hasCheckpoint: this.activeCheckpointIdx >= 0,
        checkpointAct: this.activeCheckpointIdx >= 0 ? this.level.checkpoints[this.activeCheckpointIdx] : null,
        usedCheckpoint: this.usedCheckpoint,
        actId: this.currentActId,
        attempts: this.attempts,
      });
    }
  }

  _announceAct(act) {
    if (this.cb.onActBanner && act) {
      this.cb.onActBanner(act.name, act.en);
    }
  }

  // =========================================================================
  // SIMULATION UPDATE LOOP
  // =========================================================================

  _update(dt) {
    this.visualTime += dt;

    if (this.state === GameState.TITLE || this.state === GameState.LOADING) {
      // Live scenic Dawn Courtyard flyover behind the title screen!
      const orbitA = this.visualTime * 0.14;
      const focusX = 18 + Math.sin(orbitA) * 6;
      const focusZ = -14 + Math.cos(orbitA * 0.7) * 6;
      Vec3.set(this.camTarget, focusX, 1.0, focusZ);
      Vec3.set(this.camPos, focusX - 24 + Math.sin(orbitA) * 5, 17.5 + Math.sin(orbitA * 1.3) * 1.5, focusZ + 24 + Math.cos(orbitA) * 4);
      this.camFov = 44;
      this._updateAmbientParticles(dt, 1, focusX, 0, focusZ);
      this._stepParticles(dt);
      return;
    }

    if (this.state === GameState.PAUSED) {
      return;
    }

    if (this.state === GameState.PLAYING) {
      // Hold simulation if streaming YouTube track is actively buffering so rhythm stays locked
      if (this.audio.isBuffering()) {
        this._updateAmbientParticles(dt, this.currentActId, this.headX, this.headBottomY, this.headZ);
        this._updateCamera(dt);
        this._stepParticles(dt);
        this._updateRipples(dt);
        return;
      }
      // Master audio clock synchronization (prevents any rhythm drift!)
      let targetTime;
      if (this.audio.isPlaying) {
        targetTime = this.audio.getSongTime();
      } else {
        targetTime = this.songTime + dt;
      }
      const simDt = clamp(targetTime - this.songTime, 0, 0.055);
      const steps = Math.max(1, Math.ceil(simDt / 0.008));
      const subDt = simDt / steps;

      for (let s = 0; s < steps; s++) {
        if (this.state !== GameState.PLAYING) break;
        this._physicsStep(subDt);
      }

      // Check Act transitions for banner announcement
      const curBeat = this.songTime / BEAT_SEC;
      const act = getActForBeat(curBeat);
      if (act.id !== this.currentActId) {
        this.currentActId = act.id;
        this._announceAct(act);
        this._emitState();
      }

      this._updateAmbientParticles(dt, this.currentActId, this.headX, this.headBottomY, this.headZ);
      this._updateCamera(dt);
    } else if (this.state === GameState.DEAD) {
      // Keep shatter debris tumbling & settling realistically!
      this.camShake = Math.max(0, this.camShake - dt * 2.6);
      this._stepParticles(dt);
      this._updateRipples(dt);
      return;
    } else if (this.state === GameState.VICTORY) {
      // Grand victory celebration: orbit astrolabe & launch fireworks!
      this.songTime = Math.min(TOTAL_DURATION, this.songTime + dt);
      const fin = this.level.finish;
      const a = (this.visualTime * 0.25);
      Vec3.set(this.camTarget, fin.x, fin.y + 3.2, fin.z);
      Vec3.lerp(this.camPos, this.camPos, [fin.x - Math.cos(a) * 32, fin.y + 19, fin.z + Math.sin(a) * 32], clamp(dt * 1.8, 0, 1));
      this._fireworkAcc += dt;
      if (this._fireworkAcc > 0.45) {
        this._fireworkAcc = 0;
        const fx = fin.x + (Math.random() - 0.5) * 18;
        const fy = fin.y + 6 + Math.random() * 9;
        const fz = fin.z + (Math.random() - 0.5) * 18;
        const cols = [hexColor('#ffe066'), hexColor('#52f2ff'), hexColor('#ff85a1'), hexColor('#9c7aff')];
        this._spawnBurst(fx, fy, fz, cols[Math.floor(Math.random() * cols.length)], 26, 9.5, true);
      }
      this._updateAmbientParticles(dt, 5, fin.x, fin.y, fin.z);
      this._stepParticles(dt);
      this._updateRipples(dt);
      return;
    }

    this._stepParticles(dt);
    this._updateRipples(dt);
  }

  _physicsStep(dt) {
    this.songTime += dt;
    this.beatPulse = Math.max(0, this.beatPulse - dt * 3.2);
    const curBeat = this.songTime / BEAT_SEC;
    if (this._lastPulseIdx + 1 < BEAT_PULSES.length && curBeat >= BEAT_PULSES[this._lastPulseIdx + 1]) {
      this._lastPulseIdx++;
      this.beatPulse = 1.0;
    }

    // 1. Update dynamic platforms (rising, origami folding, crumbling, glowing)
    for (let i = 0; i < this.level.platforms.length; i++) {
      const p = this.level.platforms[i];
      if (p.rising) {
        const u = clamp((this.songTime - (p.startTime - 1.55)) / 1.15, 0, 1);
        p.curYOffset = (1 - Ease.outBack(u)) * -4.8;
        if (u >= 1) p.curYOffset = 0;
      } else if (p.folding) {
        // Origami unfold finishes 0.35s before the line reaches the tile!
        const u = clamp((this.songTime - (p.startTime - 1.45)) / 1.1, 0, 1);
        p.foldAngle = u < 1 ? (1 - Ease.outBack(u)) * 1.45 : 0;
        p.curYOffset = u < 1 ? (1 - Ease.outCubic(u)) * -1.8 : 0;
      } else if (p.crumbling) {
        const after = this.songTime - (p.endTime + 0.65);
        p.curYOffset = after > 0 ? -0.5 * 24.0 * after * after : 0;
      }
      if (p.glow > 0) p.glow = Math.max(0, p.glow - dt * 0.72);
    }

    // 2. Update dynamic Act III bronze gates
    for (let i = 0; i < this.level.gates.length; i++) {
      const g = this.level.gates[i];
      g.openAmount = smoothstep(g.openStartTime, g.openEndTime, this.songTime);
    }

    // 3. Auto-Play Beat Pilot (exact beat-locked turns!)
    if (this.autoPlay && this.grounded && this.nextAutoTurnIdx < this.level.turnTimes.length) {
      const targetT = this.level.turnTimes[this.nextAutoTurnIdx];
      if (this.songTime >= targetT) {
        // Nudge cleanly to exact ideal corner so auto-play stays razor-locked for full 112s
        const s = this.level.sampleAtBeat(targetT / BEAT_SEC);
        const distErr = Math.hypot(this.headX - s.x, this.headZ - s.z);
        if (distErr < 0.85) {
          this.headX = s.x;
          this.headZ = s.z;
        }
        this._executeTurn();
        this.nextAutoTurnIdx++;
      }
    }

    // Input buffer decay
    if (this.inputBufferTimer > 0) {
      this.inputBufferTimer = Math.max(0, this.inputBufferTimer - dt);
    }

    // 4. Check Jump Pad triggers while grounded
    if (this.grounded) {
      for (let i = 0; i < this.level.jumpPads.length; i++) {
        const jp = this.level.jumpPads[i];
        if (this.firedJumpPads.has(jp.id)) continue;
        const along = (this.headX - jp.x) * DIRS[jp.dir][0] + (this.headZ - jp.z) * DIRS[jp.dir][2];
        const lat = Math.abs((this.headX - jp.x) * DIRS[1 - jp.dir][0] + (this.headZ - jp.z) * DIRS[1 - jp.dir][2]);
        if (along >= -0.35 && along <= 1.25 && lat <= jp.width * 0.55 && Math.abs(this.headBottomY - jp.y) < 0.8) {
          // Launch cleanly from exact pad forward plane so jump always clears chasm!
          this.firedJumpPads.add(jp.id);
          if (this.activeTailSeg) {
            this.activeTailSeg.x1 = this.headX;
            this.activeTailSeg.y1 = this.headBottomY + LINE_SIZE * 0.5;
            this.activeTailSeg.z1 = this.headZ;
            this.activeTailSeg = null;
          }
          this.grounded = false;
          this.vy = jp.vy;
          this.camShake = 0.16;
          this.audio.playJumpSfx();
          this._spawnBurst(this.headX, this.headBottomY + 0.3, this.headZ, jp.id >= 3 ? hexColor('#5cf2ff') : hexColor('#ffd866'), 22, 7.2, true);
          break;
        }
      }
    }

    // 5. Advance line head horizontally
    this.headX += DIRS[this.dir][0] * SPEED * dt;
    this.headZ += DIRS[this.dir][2] * SPEED * dt;

    // 6. Query supporting flat or sloped walkable surface beneath head
    const footPad = LINE_SIZE * 0.36;
    let bestPlat = null;
    let bestY = -1e9;

    for (let i = 0; i < this.level.platforms.length; i++) {
      const p = this.level.platforms[i];
      if (p.curYOffset < -1.2) continue;
      if (
        this.headX + footPad >= p.minX &&
        this.headX - footPad <= p.maxX &&
        this.headZ + footPad >= p.minZ &&
        this.headZ - footPad <= p.maxZ
      ) {
        const sy = getPlatformSurfaceY(p, this.headX, this.headZ);
        if (sy <= this.headBottomY + 0.72 && sy > bestY) {
          bestY = sy;
          bestPlat = p;
        }
      }
    }

    if (this.grounded) {
      if (bestPlat && Math.abs(bestY - this.headBottomY) <= 0.72) {
        this.headBottomY = bestY;
        this.vy = 0;
        this.currentSlope = 0;
        if (this.activeTailSeg) {
          this.activeTailSeg.x1 = this.headX;
          this.activeTailSeg.y1 = this.headBottomY + LINE_SIZE * 0.5;
          this.activeTailSeg.z1 = this.headZ;
        }
        if (bestPlat.starlit) {
          bestPlat.glow = 1.0;
        }
      } else {
        this.grounded = false;
        this.currentSlope = 0;
        this.activeTailSeg = null;
        this.vy = 0;
      }
    } else {
      const prevY = this.headBottomY;
      this.vy -= GRAVITY * dt;
      this.headBottomY += this.vy * dt;

      if (Math.random() < 0.55) {
        const atmo = sampleAtmosphere(this.songTime);
        this.additiveParticles.push({
          x: this.headX + (Math.random() - 0.5) * 0.35,
          y: this.headBottomY + 0.4,
          z: this.headZ + (Math.random() - 0.5) * 0.35,
          vx: (Math.random() - 0.5) * 1.2,
          vy: -0.4 + Math.random() * 0.8,
          vz: (Math.random() - 0.5) * 1.2,
          scale: 0.22, stretchY: 1.0, rx: 0, ry: 0, rz: 0, vr: 3,
          r: atmo.lineColor[0], g: atmo.lineColor[1], b: atmo.lineColor[2],
          alpha: 0.9, life: 0.38, maxLife: 0.38, gravity: 0,
        });
      }

      if (this.vy <= 0 && bestPlat && prevY >= bestY - 0.55 && this.headBottomY <= bestY + 0.16) {
        this.headBottomY = bestY;
        this.vy = 0;
        this.grounded = true;
        this.currentSlope = 0;
        this.activeTailSeg = this._createTailSegment(this.headX, this.headBottomY, this.headZ, this.dir, 0);
        if (bestPlat.starlit) bestPlat.glow = 1.0;

        this.camShake = 0.22;
        this.audio.playLandSfx();
        const atmo = sampleAtmosphere(this.songTime);
        this._spawnBurst(this.headX, this.headBottomY + 0.2, this.headZ, atmo.lineColor, 16, 5.5, true);
        if (this.currentActId >= 3) {
          this._spawnRipple(this.headX, this.headZ, 1.45);
        }

        if (this.inputBufferTimer > 0 && !this.autoPlay) {
          this._executeTurn();
        }
      } else {
        const ideal = this.level.sampleAtBeat(this.songTime / BEAT_SEC);
        if (this.headBottomY < ideal.y - 8.5) {
          this._triggerDeath('fell');
          return;
        }
      }
    }

    // 7. Closed Mechanical Gate collision check (Act III)
    for (let i = 0; i < this.level.gates.length; i++) {
      const g = this.level.gates[i];
      if (g.openAmount >= 0.72) continue;
      const dx = Math.abs(this.headX - g.x);
      const dz = Math.abs(this.headZ - g.z);
      const dy = Math.abs(this.headBottomY - g.y);
      if (dx < 0.75 && dz < 0.75 && dy < 2.0) {
        this._triggerDeath('gate');
        return;
      }
    }

    // 7b. REAL SOLID 3D OBSTACLE COLLISION (Taihu rockeries, fences, logs, cathedral pews, candelabras!)
    const hitHalf = LINE_SIZE * 0.42;
    for (let i = 0; i < this.level.obstacles.length; i++) {
      const o = this.level.obstacles[i];
      if (
        this.headX + hitHalf > o.minX &&
        this.headX - hitHalf < o.maxX &&
        this.headZ + hitHalf > o.minZ &&
        this.headZ - hitHalf < o.maxZ &&
        this.headBottomY < o.maxY - 0.15 &&
        this.headBottomY + LINE_SIZE > o.minY + 0.1
      ) {
        this._triggerDeath('obstacle');
        return;
      }
    }

    // 8. Check Collectibles (10 Diamonds + 3 Crowns)
    for (let i = 0; i < this.level.collectibles.length; i++) {
      const col = this.level.collectibles[i];
      if (col.collected) continue;
      const dist = Math.hypot(this.headX - col.x, (this.headBottomY + 0.5) - col.y, this.headZ - col.z);
      if (dist < (col.kind === 'crown' ? 1.85 : 1.7)) {
        col.collected = true;
        this._recountCollectibles();
        if (col.kind === 'diamond') {
          this.audio.playDiamondSfx(col.index);
          this._spawnBurst(col.x, col.y, col.z, hexColor('#52f2ff'), 18, 6.5, true);
        } else {
          this.audio.playCrownSfx();
          this._spawnBurst(col.x, col.y, col.z, hexColor('#ffe05c'), 28, 8.2, true);
          this.camShake = 0.14;
        }
        this._emitState();
      }
    }

    // 9. Check Checkpoints (3 Crystals)
    for (let i = 0; i < this.level.checkpoints.length; i++) {
      const cp = this.level.checkpoints[i];
      if (cp.activated) continue;
      const dist = Math.hypot(this.headX - cp.x, this.headZ - cp.z);
      if (dist < 2.8) {
        cp.activated = true;
        this.activeCheckpointIdx = i;
        this.audio.playCheckpointSfx();
        this._spawnBurst(cp.x, cp.y + 1.5, cp.z, hexColor('#5cf2ff'), 32, 8.8, true);
        this._spawnBurst(cp.x, cp.y + 1.5, cp.z, hexColor('#ffe278'), 16, 6.2, true);
        if (this.cb.onCheckpoint) this.cb.onCheckpoint(cp);
        this._emitState();
      }
    }

    // 10. Check Finish Portal Victory!
    const fin = this.level.finish;
    if (this.songTime >= fin.time - 0.15 && Math.hypot(this.headX - fin.x, this.headZ - fin.z) < 4.5) {
      this._triggerVictory();
    } else if (this.songTime >= TOTAL_DURATION - 0.05) {
      this._triggerVictory();
    }
  }

  _triggerDeath(reason) {
    if (this.state !== GameState.PLAYING) return;
    this.state = GameState.DEAD;
    this.audio.stop(0.35);
    this.audio.playCrashSfx();
    this.camShake = 0.65;
    this._saveBest();

    // Iconic Dancing Line Shatter Burst: 28 tumbling 3D cubes with gravity & floor bounce!
    const atmo = sampleAtmosphere(this.songTime);
    for (let i = 0; i < 28; i++) {
      const a = Math.random() * TAU;
      const spd = 2.8 + Math.random() * 8.2;
      this.opaqueParticles.push({
        x: this.headX + (Math.random() - 0.5) * 0.7,
        y: this.headBottomY + 0.45 + (Math.random() - 0.5) * 0.5,
        z: this.headZ + (Math.random() - 0.5) * 0.7,
        vx: Math.cos(a) * spd + DIRS[this.dir][0] * 3.5,
        vy: 3.5 + Math.random() * 8.5,
        vz: Math.sin(a) * spd + DIRS[this.dir][2] * 3.5,
        scale: 0.24 + Math.random() * 0.28,
        stretchY: 1.0,
        rx: Math.random() * 6, ry: Math.random() * 6, rz: Math.random() * 6,
        vr: 6 + Math.random() * 8,
        r: atmo.lineColor[0] * (0.85 + Math.random() * 0.25),
        g: atmo.lineColor[1] * (0.85 + Math.random() * 0.25),
        b: atmo.lineColor[2] * (0.85 + Math.random() * 0.25),
        alpha: 1.0, life: 2.2, maxLife: 2.2,
        gravity: 26.0,
        floorY: reason === 'fell' ? this.headBottomY - 20 : this.headBottomY + 0.14,
      });
    }
    this._spawnBurst(this.headX, this.headBottomY + 0.5, this.headZ, [1, 0.92, 0.75], 18, 7.0, true);
    this._emitState();
  }

  _triggerVictory() {
    if (this.state !== GameState.PLAYING) return;
    this.state = GameState.VICTORY;
    this.songTime = this.level.finish.time;
    this._saveBest();
    this.audio.playVictorySfx();
    const fin = this.level.finish;
    this._spawnBurst(fin.x, fin.y + 2.5, fin.z, hexColor('#ffe066'), 40, 11.0, true);
    this._spawnBurst(fin.x, fin.y + 3.5, fin.z, hexColor('#52f2ff'), 35, 9.5, true);
    this._emitState();
  }

  // =========================================================================
  // CAMERA CHOREOGRAPHY
  // =========================================================================

  _computeDesiredCamera() {
    const ch = sampleCameraChoreo(this.songTime);
    const yawRad = ch.yawDeg * DEG2RAD;
    // Forward diagonal: (+cos(45), 0, -sin(45)) rotated gently by yawDeg around -45°
    const fwdX = Math.cos(-yawRad);
    const fwdZ = -Math.sin(-yawRad);

    const ideal = this.level.sampleAtBeat(this.songTime / BEAT_SEC);
    const focusY = lerp(ideal.y, this.headBottomY, 0.58);

    const tx = this.headX + fwdX * ch.lookAhead;
    const ty = focusY + 1.0;
    const tz = this.headZ + fwdZ * ch.lookAhead;

    const ex = this.headX - fwdX * ch.dist;
    const ey = focusY + ch.height;
    const ez = this.headZ - fwdZ * ch.dist;
    return { ex, ey, ez, tx, ty, tz, fov: ch.fov + this.beatPulse * 1.6 };
  }

  _snapCameraImmediate() {
    const c = this._computeDesiredCamera();
    Vec3.set(this.camPos, c.ex, c.ey, c.ez);
    Vec3.set(this.camTarget, c.tx, c.ty, c.tz);
    this.camFov = c.fov;
  }

  _updateCamera(dt) {
    const c = this._computeDesiredCamera();
    const smoothPos = 1 - Math.exp(-5.4 * dt);
    const smoothTgt = 1 - Math.exp(-7.2 * dt);

    this.camPos[0] = lerp(this.camPos[0], c.ex, smoothPos);
    this.camPos[1] = lerp(this.camPos[1], c.ey, smoothPos * 0.72);
    this.camPos[2] = lerp(this.camPos[2], c.ez, smoothPos);

    this.camTarget[0] = lerp(this.camTarget[0], c.tx, smoothTgt);
    this.camTarget[1] = lerp(this.camTarget[1], c.ty, smoothTgt * 0.75);
    this.camTarget[2] = lerp(this.camTarget[2], c.tz, smoothTgt);
    this.camFov = lerp(this.camFov, c.fov, clamp(dt * 3.0, 0, 1));

    if (this.camShake > 0) {
      this.camShake = Math.max(0, this.camShake - dt * 2.4);
    }
  }

  // =========================================================================
  // BIOME PARTICLES & INTERACTIVE WATER RIPPLES
  // =========================================================================

  _spawnBurst(x, y, z, color, count, speed, additive) {
    const arr = additive ? this.additiveParticles : this.opaqueParticles;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * TAU;
      const el = (Math.random() - 0.15) * Math.PI * 0.65;
      const spd = speed * (0.35 + Math.random() * 0.75);
      arr.push({
        x, y, z,
        vx: Math.cos(a) * Math.cos(el) * spd,
        vy: Math.sin(el) * spd + speed * 0.25,
        vz: Math.sin(a) * Math.cos(el) * spd,
        scale: additive ? 0.18 + Math.random() * 0.18 : 0.22,
        stretchY: 1.0,
        rx: Math.random() * 6, ry: Math.random() * 6, rz: Math.random() * 6,
        vr: 4 + Math.random() * 6,
        r: color[0], g: color[1], b: color[2],
        alpha: 1.0,
        life: 0.45 + Math.random() * 0.45,
        maxLife: 0.9,
        gravity: additive ? 7.5 : 18.0,
      });
    }
  }

  _spawnRipple(x, z, strength = 1.0) {
    this.ripples.push({ x, z, age: 0, strength });
    if (this.ripples.length > 12) this.ripples.shift();
  }

  _updateRipples(dt) {
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      this.ripples[i].age += dt;
      if (this.ripples[i].age > 2.8) this.ripples.splice(i, 1);
    }
  }

  _updateAmbientParticles(dt, actId, cx, cy, cz) {
    this._ambientSpawnAcc += dt;
    const interval = actId === 4 ? 0.045 : 0.055;
    while (this._ambientSpawnAcc >= interval) {
      this._ambientSpawnAcc -= interval;
      const rx = cx + (Math.random() - 0.3) * 34;
      const rz = cz - (Math.random() - 0.3) * 34;

      if (actId === 1) {
        // Split tactical cyber sparks & neon dust
        this.additiveParticles.push({
          x: rx, y: cy + 0.5 + Math.random() * 9, z: rz,
          vx: (Math.random() - 0.5) * 1.4,
          vy: 0.7 + Math.random() * 0.9,
          vz: (Math.random() - 0.5) * 1.4,
          scale: 0.14 + Math.random() * 0.08, stretchY: 1.4, rx: 0, ry: 0, rz: 0, vr: 2.0,
          r: Math.random() < 0.5 ? 0.25 : 1.0,
          g: Math.random() < 0.5 ? 0.92 : 0.25,
          b: Math.random() < 0.5 ? 1.0 : 0.42,
          alpha: 0.85, life: 2.4, maxLife: 2.4, gravity: 0,
        });
      } else if (actId === 2) {
        // Brimstone monochrome swirling ash & driving tactical rain streaks
        const isRain = Math.random() < 0.55;
        this.opaqueParticles.push({
          x: rx, y: cy + 12 + Math.random() * 6, z: rz,
          vx: isRain ? 1.2 : (Math.random() - 0.5) * 1.6,
          vy: isRain ? -18.0 : -1.2 - Math.random() * 1.0,
          vz: isRain ? -0.8 : (Math.random() - 0.5) * 1.6,
          scale: isRain ? 0.06 : 0.16,
          stretchY: isRain ? 11.0 : 0.5,
          rx: 0, ry: 0, rz: 0, vr: isRain ? 0 : 2.8,
          r: 0.78, g: 0.80, b: 0.85,
          alpha: isRain ? 0.42 : 0.65, life: isRain ? 1.1 : 3.4, maxLife: isRain ? 1.1 : 3.4, gravity: 0,
        });
      } else if (actId === 3) {
        // Phoenix blazing fiery embers rising from the magma canyon!
        this.additiveParticles.push({
          x: rx, y: cy - 2.0 + Math.random() * 6, z: rz,
          vx: 1.0 + Math.random() * 1.8,
          vy: 2.2 + Math.random() * 2.4,
          vz: (Math.random() - 0.5) * 1.8,
          scale: 0.16 + Math.random() * 0.12, stretchY: 1.3, rx: 0, ry: 0, rz: 0, vr: 3.0,
          r: 1.0, g: 0.35 + Math.random() * 0.45, b: 0.08,
          alpha: 0.95, life: 2.4, maxLife: 2.4, gravity: 0,
        });
      } else if (actId === 4) {
        // Sage luminous white blossoms & floating emerald healing motes!
        if (Math.random() < 0.55) {
          this.opaqueParticles.push({
            x: rx, y: cy + 9 + Math.random() * 6, z: rz,
            vx: 1.1 + Math.random() * 1.0, vy: -1.1 - Math.random() * 0.7, vz: -0.8 + Math.random() * 1.2,
            scale: 0.18 + Math.random() * 0.1, stretchY: 0.3,
            rx: Math.random() * 6, ry: Math.random() * 6, rz: Math.random() * 6, vr: 2.8,
            r: 0.94, g: 1.0, b: 0.96, alpha: 0.92, life: 4.2, maxLife: 4.2, gravity: 0,
          });
        } else {
          this.additiveParticles.push({
            x: rx, y: cy + Math.random() * 7, z: rz,
            vx: (Math.random() - 0.5) * 1.0, vy: 0.85 + Math.random() * 1.0, vz: (Math.random() - 0.5) * 1.0,
            scale: 0.15, stretchY: 1.2, rx: 0, ry: 0, rz: 0, vr: 2.0,
            r: 0.25, g: 1.0, b: 0.72, alpha: 0.92, life: 3.0, maxLife: 3.0, gravity: 0,
          });
        }
      } else {
        // Champions crimson-gold cosmic stardust!
        const gold = Math.random() < 0.62;
        this.additiveParticles.push({
          x: rx, y: cy - 1.0 + Math.random() * 8, z: rz,
          vx: (Math.random() - 0.5) * 1.4, vy: 1.2 + Math.random() * 1.5, vz: (Math.random() - 0.5) * 1.4,
          scale: 0.15 + Math.random() * 0.12, stretchY: 1.25, rx: 0, ry: 0, rz: 0, vr: 2.2,
          r: 1.0, g: gold ? 0.84 : 0.24, b: gold ? 0.32 : 0.42,
          alpha: 0.95, life: 3.0, maxLife: 3.0, gravity: 0,
        });
      }
    }

    // Cap particle arrays smoothly
    if (this.opaqueParticles.length > 520) this.opaqueParticles.splice(0, this.opaqueParticles.length - 520);
    if (this.additiveParticles.length > 680) this.additiveParticles.splice(0, this.additiveParticles.length - 680);
  }

  _stepParticles(dt) {
    const stepList = (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const p = list[i];
        p.life -= dt;
        if (p.life <= 0) {
          list.splice(i, 1);
          continue;
        }
        p.vy -= (p.gravity || 0) * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        if (p.floorY !== undefined && p.y < p.floorY) {
          p.y = p.floorY;
          p.vy = Math.abs(p.vy) * 0.38;
          p.vx *= 0.72;
          p.vz *= 0.72;
          p.vr *= 0.65;
        }
        p.rx += p.vr * dt;
        p.ry += p.vr * 0.7 * dt;
        p.alpha = clamp((p.life / p.maxLife) * 1.35, 0, 1);
      }
    };
    stepList(this.opaqueParticles);
    stepList(this.additiveParticles);
  }

  // =========================================================================
  // SCENE SUBMISSION & WEBGL2 RENDER
  // =========================================================================

  _render() {
    this._matPoolIdx = 0;

    const t = this.songTime;
    const vt = this.visualTime;
    const atmo = sampleAtmosphere(t);
    const audioEnergy = this.audio.getAudioEnergy();
    const curAct = this.state === GameState.TITLE ? 1 : this.currentActId;

    // Apply micro camera shake cleanly
    const renderCamPos = Vec3.copy(Vec3.create(), this.camPos);
    const renderCamTgt = Vec3.copy(Vec3.create(), this.camTarget);
    if (this.camShake > 0.005) {
      const s = this.camShake * 0.55;
      renderCamPos[0] += (Math.random() - 0.5) * s;
      renderCamPos[1] += (Math.random() - 0.5) * s;
      renderCamTgt[0] += (Math.random() - 0.5) * s * 0.5;
      renderCamTgt[1] += (Math.random() - 0.5) * s * 0.5;
    }

    const opaqueDraws = [];
    const waterDraws = [];
    const beamDraws = [];
    const pointLights = [];

    // Helper: only draw active Act & immediate neighbors for blazing FPS!
    const isActVisible = (actIdx) => Math.abs(actIdx - curAct) <= 1;

    // 1. Static Act Chunks, Water & Volumetric God Rays across all 5 Acts
    for (let a = 1; a <= 5; a++) {
      if (!isActVisible(a)) continue;
      if (this.world.staticActMeshes[a]) opaqueDraws.push({ mesh: this.world.staticActMeshes[a] });
      if (this.world.waterActMeshes[a]) waterDraws.push({ mesh: this.world.waterActMeshes[a] });
      if (this.world.beamActMeshes && this.world.beamActMeshes[a]) beamDraws.push({ mesh: this.world.beamActMeshes[a] });
    }

    // 2. Dynamic Platforms (Rising, Origami Folding, Crumbling, Starlit Glow)
    for (let i = 0; i < this.world.dynamicPlatforms.length; i++) {
      const dp = this.world.dynamicPlatforms[i];
      if (!isActVisible(dp.actIdx)) continue;
      const p = dp.platform;
      if (p.curYOffset < -28) continue;
      const m = this._allocMat();
      if (p.folding && Math.abs(p.foldAngle) > 0.002) {
        Mat4.fromTRS(m, p.cx, p.cy + p.curYOffset, p.cz, p.dir === 0 ? p.foldAngle : 0, 0, p.dir === 1 ? p.foldAngle : 0, 1, 1, 1);
      } else {
        Mat4.fromTranslationScale(m, p.cx, p.cy + p.curYOffset, p.cz, 1, 1, 1);
      }
      let emTint = null;
      if (p.starlit && p.glow > 0.02) {
        emTint = [0.35 * p.glow, 0.72 * p.glow, 0.95 * p.glow];
      }
      opaqueDraws.push({ mesh: dp.mesh, model: m, emissiveTint: emTint });
    }

    // 3. Glowing Jump Pads
    for (let i = 0; i < this.world.jumpPadMeshes.length; i++) {
      const item = this.world.jumpPadMeshes[i];
      if (!isActVisible(item.actIdx)) continue;
      const jp = item.jp;
      const pulse = 1.0 + 0.06 * Math.sin(vt * 6.0);
      const m = this._allocMat();
      Mat4.fromTRS(m, jp.x, jp.y, jp.z, 0, item.rotY, 0, pulse, 1, pulse);
      opaqueDraws.push({ mesh: item.mesh, model: m, castShadow: false });
    }

    // 4. Spinning Act II Waterwheels, Rotating Hilltop Windmills, Act I Swimming Koi & Act III Swaying Chandeliers!
    for (let i = 0; i < this.world.animatedWheels.length; i++) {
      const w = this.world.animatedWheels[i];
      if (!isActVisible(w.actIdx)) continue;
      const m = this._allocMat();
      Mat4.fromTRS(m, w.x, w.y, w.z, 0, w.rotY, vt * w.speed, 1, 1, 1);
      opaqueDraws.push({ mesh: this.world.sharedMeshes.waterwheel, model: m });
    }
    if (this.world.spinningWindmills) {
      for (let i = 0; i < this.world.spinningWindmills.length; i++) {
        const wm = this.world.spinningWindmills[i];
        if (!isActVisible(wm.actIdx)) continue;
        const m = this._allocMat();
        Mat4.fromTRS(m, wm.x, wm.y, wm.z, 0, wm.rotY, vt * wm.speed, 1, 1, 1);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.windmillBlades, model: m });
      }
    }
    if (this.world.swimmingKoi) {
      for (let i = 0; i < this.world.swimmingKoi.length; i++) {
        const k = this.world.swimmingKoi[i];
        if (!isActVisible(k.actIdx)) continue;
        const a = vt * k.speed + k.phase;
        const kx = k.cx + Math.cos(a) * k.radius;
        const kz = k.cz + Math.sin(a) * k.radius;
        const heading = -a + (k.speed >= 0 ? -Math.PI * 0.5 : Math.PI * 0.5) + Math.sin(vt * 7 + k.phase) * 0.14;
        const m = this._allocMat();
        Mat4.fromTRS(m, kx, k.y, kz, 0, heading, 0, k.scale, k.scale, k.scale);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.koiFish, model: m, castShadow: false });
      }
    }
    if (this.world.swayingChandeliers) {
      for (let i = 0; i < this.world.swayingChandeliers.length; i++) {
        const ch = this.world.swayingChandeliers[i];
        if (!isActVisible(ch.actIdx)) continue;
        const sway = Math.sin(vt * 1.15 + ch.phase) * 0.065;
        const m = this._allocMat();
        Mat4.fromTRS(m, ch.x, ch.y, ch.z, sway, 0, sway * 0.7, 1, 1, 1);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.chandelier, model: m, castShadow: false });
      }
    }

    // 5. Spinning Act III Brass Clockwork Gears
    for (let i = 0; i < this.world.animatedGears.length; i++) {
      const g = this.world.animatedGears[i];
      if (!isActVisible(g.actIdx)) continue;
      const m = this._allocMat();
      Mat4.fromTRS(m, g.x, g.y, g.z, 0, g.rotY, vt * g.speed, 1, 1, 1);
      opaqueDraws.push({ mesh: g.large ? this.world.sharedMeshes.gearLarge : this.world.sharedMeshes.gearMed, model: m });
    }

    // 6. Dynamic Sliding Bronze Gates (Act III)
    for (let i = 0; i < this.world.gateMeshes.length; i++) {
      const gm = this.world.gateMeshes[i];
      if (!isActVisible(gm.actIdx)) continue;
      const g = gm.gate;
      const slide = 0.92 + g.openAmount * 2.35;
      const perpX = g.dir === 0 ? 0 : 1;
      const perpZ = g.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const m = this._allocMat();
        Mat4.fromTRS(m, g.x + perpX * side * slide, g.y, g.z + perpZ * side * slide, 0, gm.rotY, 0, 1, 1, 1);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.gateLeaf, model: m });
      }
    }

    if (this.world.orbitalSpheres) {
      for (let i = 0; i < this.world.orbitalSpheres.length; i++) {
        const os = this.world.orbitalSpheres[i];
        if (!isActVisible(os.actIdx)) continue;
        const m = this._allocMat();
        Mat4.fromTRS(m, os.x, os.y + Math.sin(vt * 1.4) * 0.65, os.z, 0, vt * 0.45, 0, 1, 1, 1);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.orbitalSphere, model: m, castShadow: false });
      }
    }

    // 7. Sequential Igniting Sunset Street Lanterns (optional) + Dynamic Point Lights!
    const nearLights = [];
    if (this.world.ignitingLanterns) {
      for (let i = 0; i < this.world.ignitingLanterns.length; i++) {
        const l = this.world.ignitingLanterns[i];
        if (!isActVisible(l.actIdx)) continue;
        const dist = Math.hypot(this.headX - l.x, this.headZ - l.z);
        const targetInt = dist < 24 ? 1.85 : 0.25;
        l.intensity = lerp(l.intensity, targetInt, 0.12);
        const m = this._allocMat();
        Mat4.fromTranslationScale(m, l.x, l.y, l.z, 1, 1, 1);
        opaqueDraws.push({ mesh: this.world.sharedMeshes.lanternCore, model: m, tint: [1, 1, 1, l.intensity], castShadow: false });
        if (dist < 28 && l.intensity > 0.6) nearLights.push({ dist, pos: [l.x, l.y, l.z], radius: 13.5, color: [1.0, 0.72, 0.34], intensity: 1.55 });
      }
    }

    // 8. Hovering Audio-Reactive Act IV Quartz Crystal Monoliths!
    for (let i = 0; i < this.world.floatingCrystals.length; i++) {
      const fc = this.world.floatingCrystals[i];
      if (!isActVisible(fc.actIdx)) continue;
      const bobY = fc.baseY + Math.sin(vt * 1.45 + fc.phase) * fc.bobAmp;
      const pulse = 1.0 + audioEnergy * 0.12;
      const m = this._allocMat();
      Mat4.fromTRS(m, fc.x, bobY, fc.z, 0, vt * fc.rotSpeed + fc.phase, 0, fc.scale * pulse, fc.scale * pulse, fc.scale * pulse);
      opaqueDraws.push({
        mesh: this.world.sharedMeshes.crystalSpire,
        model: m,
        tint: [1, 1, 1, audioEnergy * 0.75],
      });
    }

    // 9. Colossal Nested Rotating Golden Celestial Astrolabe Rings (Act IV Finale!)
    for (let i = 0; i < this.world.astrolabeRings.length; i++) {
      const r = this.world.astrolabeRings[i];
      if (!isActVisible(r.actIdx)) continue;
      const m = this._allocMat();
      Mat4.fromTRS(m, r.x, r.y, r.z, vt * r.speedX, vt * r.speedY, vt * r.speedZ, 1, 1, 1);
      opaqueDraws.push({ mesh: r.mesh, model: m, castShadow: false });
    }

    // 10. Checkpoints (Floating Rotating Crystal Obelisks)
    for (let i = 0; i < this.level.checkpoints.length; i++) {
      const cp = this.level.checkpoints[i];
      const bob = Math.sin(vt * 2.8 + i) * 0.32;
      const m = this._allocMat();
      Mat4.fromTRS(m, cp.x, cp.y + bob, cp.z, 0, vt * 1.5, 0, cp.activated ? 1.18 : 1.0, cp.activated ? 1.18 : 1.0, cp.activated ? 1.18 : 1.0);
      opaqueDraws.push({
        mesh: this.world.sharedMeshes.checkpointCrystal,
        model: m,
        tint: cp.activated ? [1.0, 0.94, 0.65, 0.75] : [1, 1, 1, 0.25],
        castShadow: false,
      });
      const d = Math.hypot(this.headX - cp.x, this.headZ - cp.z);
      if (d < 26) {
        nearLights.push({
          dist: d,
          pos: [cp.x, cp.y + 2.4, cp.z],
          radius: 15,
          color: cp.activated ? [1.0, 0.85, 0.38] : [0.4, 0.94, 1.0],
          intensity: 1.75,
        });
      }
    }

    // 11. Collectibles (10 Prism Diamonds + 3 Golden Crowns)
    for (let i = 0; i < this.level.collectibles.length; i++) {
      const col = this.level.collectibles[i];
      if (col.collected) continue;
      const d = Math.hypot(this.headX - col.x, this.headZ - col.z);
      if (d > 85) continue;
      const bob = Math.sin(vt * 3.4 + i * 1.1) * 0.24;
      const m = this._allocMat();
      Mat4.fromTRS(m, col.x, col.y + bob, col.z, 0, vt * (col.kind === 'crown' ? 1.8 : 2.5), 0, 1, 1, 1);
      opaqueDraws.push({
        mesh: col.kind === 'crown' ? this.world.sharedMeshes.crown : this.world.sharedMeshes.diamond,
        model: m,
        castShadow: false,
      });
    }

    // 12. Visual Rhythm Guideline Markers (when Guide Toggle is ON!)
    if (this.showGuide && this.state !== GameState.TITLE) {
      for (let i = 0; i < this.world.guideMarkers.length; i++) {
        const gm = this.world.guideMarkers[i];
        const dtAhead = gm.time - this.songTime;
        if (dtAhead < -0.2 || dtAhead > 4.2) continue;
        const m = this._allocMat();
        if (gm.kind === 'corner') {
          // Pulses bigger right as the turn approaches!
          const pulse = 1.0 + 0.32 * Math.exp(-Math.pow(dtAhead * 2.2, 2));
          Mat4.fromTRS(m, gm.x, gm.y + Math.sin(vt * 5 + i) * 0.14, gm.z, 0, vt * 2.6, 0, pulse, pulse, pulse);
          opaqueDraws.push({ mesh: this.world.sharedMeshes.guideCorner, model: m, castShadow: false });
        } else {
          Mat4.fromTRS(m, gm.x, gm.y, gm.z, 0, vt * 1.5, 0, 1, 1, 1);
          opaqueDraws.push({ mesh: this.world.sharedMeshes.guideDot, model: m, castShadow: false });
        }
      }
    }

    // 13. THE DANCING LINE! (Strictly Flat Orthogonal Mitered Tail Segments + Upright Radiant Head Cube)
    for (let i = 0; i < this.tailSegments.length; i++) {
      const seg = this.tailSegments[i];
      const dx = Math.abs(seg.x1 - seg.x0);
      const dz = Math.abs(seg.z1 - seg.z0);
      const cx = (seg.x0 + seg.x1) * 0.5;
      const cy = (seg.y0 + seg.y1) * 0.5;
      const cz = (seg.z0 + seg.z1) * 0.5;
      const sx = seg.dir === 0 ? dx + LINE_SIZE : LINE_SIZE;
      const sz = seg.dir === 1 ? dz + LINE_SIZE : LINE_SIZE;
      const m = this._allocMat();
      Mat4.fromTranslationScale(m, cx, cy, cz, sx, LINE_SIZE, sz);
      const emBoost = curAct === 5 ? 0.45 : curAct === 3 ? 0.28 : 0.12;
      opaqueDraws.push({
        mesh: this.world.sharedMeshes.lineBox,
        model: m,
        tint: [seg.color[0], seg.color[1], seg.color[2], emBoost],
      });
    }

    if (this.state !== GameState.DEAD) {
      const headM = this._allocMat();
      const headScale = this.grounded ? 1.02 : 1.08;
      Mat4.fromTranslationScale(
        headM,
        this.headX, this.headBottomY + LINE_SIZE * 0.5, this.headZ,
        LINE_SIZE * headScale, LINE_SIZE * headScale, LINE_SIZE * headScale
      );
      const lc = atmo.lineColor;
      opaqueDraws.push({
        mesh: this.world.sharedMeshes.lineBox,
        model: headM,
        tint: [lc[0] * 1.12, lc[1] * 1.12, lc[2] * 1.12, curAct >= 3 ? 0.65 : 0.32],
      });
    }

    // 14. Dynamic Point Lights (Line Head Glow + closest Checkpoints / Finish Portal)
    pointLights.push({
      pos: [this.headX, this.headBottomY + 1.4, this.headZ],
      radius: curAct === 5 ? 18.0 : curAct === 3 ? 14.0 : 10.0,
      color: atmo.lineColor,
      intensity: curAct === 5 ? 1.85 : curAct === 3 ? 1.35 : 0.72,
    });
    const fin = this.level.finish;
    const finDist = Math.hypot(this.headX - fin.x, this.headZ - fin.z);
    if (finDist < 42) {
      nearLights.push({ dist: finDist, pos: [fin.x, fin.y + 5.5, fin.z], radius: 28, color: [1.0, 0.88, 0.48], intensity: 2.2 });
    }
    nearLights.sort((a, b) => a.dist - b.dist);
    for (let i = 0; i < Math.min(nearLights.length, 7); i++) {
      pointLights.push(nearLights[i]);
    }

    // Submit entire frame to our custom WebGL2 Renderer!
    this.renderer.renderFrame({
      cameraPos: renderCamPos,
      cameraTarget: renderCamTgt,
      fovDeg: this.camFov,
      atmosphere: atmo,
      time: vt,
      audioEnergy,
      beatPulse: this.beatPulse,
      shadowFocusPos: [this.headX + 5, this.headBottomY, this.headZ - 5],
      opaqueDraws,
      waterDraws,
      beamDraws,
      pointLights,
      ripples: this.ripples,
      opaqueParticles: this.opaqueParticles,
      additiveParticles: this.additiveParticles,
    });

    // Periodic lightweight HUD progress update while playing
    if (this.state === GameState.PLAYING && this.cb.onTickHud) {
      this.cb.onTickHud(this.getProgressPercent(), this.songTime, audioEnergy);
    }
  }
}
