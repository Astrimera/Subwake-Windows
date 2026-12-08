// From-scratch Live WebGL2 3D Map & Scene Modeling Studio
// Renders the full multi-topology world alongside live 3D guideline ribbons, safety corridors,
// parametric 24-prefab placement along beats, free orbit / chase / top-down cameras & blueprint persistence.

import { WebGL2Renderer } from '../engine/renderer.js';
import { DEG2RAD, clamp, Vec3 } from '../engine/math.js';
import { PREFAB_CATALOG } from '../engine/prefabs.js';
import { BEAT_SEC } from '../level/musicScore.js';
import { buildLevelData, sampleAtmosphere, sampleCameraChoreo } from '../level/levelData.js';
import { ROAD_ZONES, STUDIO_PRESETS, getRoadZoneAtBeat } from '../level/mapBlueprint.js';
import { buildWorldScene, buildGuidelineOverlayMesh } from '../level/sceneBuilder.js';

const $ = (id) => document.getElementById(id);

const canvas = $('studio-canvas');
const renderer = new WebGL2Renderer(canvas);
const level = buildLevelData();
const guideMesh = buildGuidelineOverlayMesh(renderer, level);

const state = {
  beat: 10,
  camMode: 'game', // 'game' | 'orbit' | 'top'
  showGuide: true,
  galleryMode: false,
  customProps: [],
  orbitYaw: -45,
  orbitPitch: 28,
  orbitDist: 28,
  lat: -5.5,
  dy: 0,
  rotDeg: 0,
  scale: 1.0,
  selectedPrefab: PREFAB_CATALOG[0].kind,
  world: null,
  time: 0,
};

function destroyWorld(w) {
  if (!w) return;
  for (let a = 1; a <= 5; a++) {
    if (w.staticActMeshes[a]) w.staticActMeshes[a].destroy();
    if (w.waterActMeshes[a]) w.waterActMeshes[a].destroy();
    if (w.beamActMeshes[a]) w.beamActMeshes[a].destroy();
  }
  for (const dp of w.dynamicPlatforms) dp.mesh.destroy();
  for (const jp of w.jumpPadMeshes) jp.mesh.destroy();
  for (const k of Object.keys(w.sharedMeshes)) w.sharedMeshes[k].destroy();
  for (const ar of w.astrolabeRings) ar.mesh.destroy();
}

function rebuildWorld() {
  const prev = state.world;
  state.world = buildWorldScene(renderer, level, { props: state.customProps, zoneOverrides: [] });
  if (prev) destroyWorld(prev);
  updateTelemetry();
}

function populateUI() {
  const selPreset = $('sel-preset');
  STUDIO_PRESETS.forEach((p, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = p.label;
    selPreset.appendChild(opt);
  });

  const selPrefab = $('sel-prefab');
  PREFAB_CATALOG.forEach((pf) => {
    const opt = document.createElement('option');
    opt.value = pf.kind;
    opt.textContent = `[Act ${pf.act} · ${pf.cat}] ${pf.name}`;
    selPrefab.appendChild(opt);
  });

  const strip = $('zone-strip');
  const zoneColors = {
    open_plaza: '#38bdf8',
    camouflaged: '#f59e0b',
    sunken_trench: '#a855f7',
    viaduct: '#64748b',
    sky_bridge: '#facc15',
  };
  for (const z of ROAD_ZONES) {
    const seg = document.createElement('div');
    seg.className = 'zone-seg';
    seg.style.width = `${((z.endBeat - z.startBeat) / 308) * 100}%`;
    seg.style.background = zoneColors[z.mode] || '#94a3b8';
    seg.title = `${z.name} (${z.startBeat}–${z.endBeat})`;
    strip.appendChild(seg);
  }
}

function updateTelemetry() {
  const s = level.sampleAtBeat(state.beat);
  const zone = getRoadZoneAtBeat(state.beat);
  const actIdx = zone.act;
  const sm = state.world && state.world.staticActMeshes[actIdx];
  const tris = sm ? Math.round(sm.indexCount / 3) : 0;

  $('stat-beat').textContent = `Beat ${state.beat.toFixed(2)}`;
  $('stat-elev').textContent = `Y ${s.y.toFixed(1)}`;
  $('stat-zone').textContent = zone.mode;
  $('stat-tris').textContent = `Act${actIdx}: ${tris} tris`;
  $('zone-desc').textContent = zone.name;
  $('custom-count').textContent = String(state.customProps.length);

  // Check placement clearance at current beat + lat
  const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
  const wx = s.x + px * state.lat, wz = s.z + pz * state.lat;
  const clear = level.isClearOfPath(wx, wz, 1.8);
  const ci = $('clear-indicator');
  ci.className = `clear-status ${clear ? 'clear-ok' : 'clear-warn'}`;
  ci.textContent = clear ? '✓ 安全位置（路径外侧，可安全通行）' : '⚠ 位于主线走廊内（可能阻挡线体！）';

  const list = $('custom-list');
  list.innerHTML = '';
  state.customProps.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'custom-item';
    row.innerHTML = `<span>#${idx + 1} ${p.kind} @B${p.beat} (L:${p.lat})</span>`;
    list.appendChild(row);
  });
}

function setBeat(b) {
  state.beat = clamp(Number(b) || 0, 0, 306);
  $('rng-beat').value = String(state.beat);
  updateTelemetry();
}

function setCamMode(mode) {
  state.camMode = mode;
  $('btn-cam-game').classList.toggle('active', mode === 'game');
  $('btn-cam-orbit').classList.toggle('active', mode === 'orbit');
  $('btn-cam-top').classList.toggle('active', mode === 'top');
}

function applyUrlParams() {
  const qs = new URLSearchParams(window.location.search);
  if (qs.has('beat')) setBeat(parseFloat(qs.get('beat')));
  if (qs.has('cam')) setCamMode(qs.get('cam'));
  if (qs.has('guide')) {
    state.showGuide = qs.get('guide') !== '0';
    $('btn-toggle-guide').classList.toggle('active', state.showGuide);
  }
  if (qs.get('ui') === '0') {
    document.body.classList.add('ui-hidden');
  }
  if (qs.get('gallery') === '1') {
    state.galleryMode = true;
    document.body.classList.add('gallery-mode');
    $('btn-gallery').classList.add('active');
  }
}

async function loadExistingBlueprint() {
  try {
    const res = await fetch('./api/blueprint');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.props)) state.customProps = data.props;
    }
  } catch (_) {}
  rebuildWorld();
}

function wireEvents() {
  document.querySelectorAll('.act-btn').forEach((btn) => {
    btn.addEventListener('click', () => setBeat(parseFloat(btn.dataset.beat)));
  });
  $('sel-preset').addEventListener('change', (e) => {
    const p = STUDIO_PRESETS[parseInt(e.target.value, 10)];
    if (p) { setBeat(p.beat); setCamMode(p.cam); }
  });
  $('btn-cam-game').addEventListener('click', () => setCamMode('game'));
  $('btn-cam-orbit').addEventListener('click', () => setCamMode('orbit'));
  $('btn-cam-top').addEventListener('click', () => setCamMode('top'));
  $('btn-toggle-guide').addEventListener('click', () => {
    state.showGuide = !state.showGuide;
    $('btn-toggle-guide').classList.toggle('active', state.showGuide);
    if (state.galleryMode) renderGallerySheet();
  });
  $('btn-gallery').addEventListener('click', () => {
    state.galleryMode = !state.galleryMode;
    document.body.classList.toggle('gallery-mode', state.galleryMode);
    $('btn-gallery').classList.toggle('active', state.galleryMode);
    if (state.galleryMode) renderGallerySheet();
  });
  $('btn-hide-ui').addEventListener('click', () => document.body.classList.add('ui-hidden'));
  $('btn-restore-ui').addEventListener('click', () => document.body.classList.remove('ui-hidden'));

  $('rng-beat').addEventListener('input', (e) => setBeat(e.target.value));
  $('sel-prefab').addEventListener('change', (e) => { state.selectedPrefab = e.target.value; });
  $('rng-lat').addEventListener('input', (e) => {
    state.lat = parseFloat(e.target.value);
    $('val-lat').textContent = `${state.lat.toFixed(1)}u`;
    updateTelemetry();
  });
  $('rng-dy').addEventListener('input', (e) => {
    state.dy = parseFloat(e.target.value);
    $('val-dy').textContent = `${state.dy.toFixed(1)}u`;
  });
  $('rng-rot').addEventListener('input', (e) => {
    state.rotDeg = parseFloat(e.target.value);
    $('val-rot').textContent = `${state.rotDeg}°`;
  });
  $('rng-scale').addEventListener('input', (e) => {
    state.scale = parseFloat(e.target.value);
    $('val-scale').textContent = `${state.scale.toFixed(2)}x`;
  });

  $('btn-place-prop').addEventListener('click', () => {
    state.customProps.push({
      kind: state.selectedPrefab,
      beat: Number(state.beat.toFixed(2)),
      lat: state.lat,
      dy: state.dy,
      rotRel: state.rotDeg * DEG2RAD,
      scale: state.scale,
    });
    rebuildWorld();
  });

  $('btn-undo-prop').addEventListener('click', () => {
    if (state.customProps.length > 0) {
      state.customProps.pop();
      rebuildWorld();
    }
  });

  $('btn-clear-props').addEventListener('click', () => {
    state.customProps = [];
    rebuildWorld();
  });

  $('btn-save-bp').addEventListener('click', async () => {
    const msg = $('save-msg');
    msg.textContent = '正在写入 blueprint…';
    try {
      const res = await fetch('./api/blueprint', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ props: state.customProps, zoneOverrides: [] }),
      });
      if (res.ok) {
        msg.textContent = `✓ 已保存 ${state.customProps.length} 个模型，游戏已实时同步！`;
      } else {
        msg.textContent = '✗ 保存失败';
      }
    } catch (_) {
      msg.textContent = '✗ 无法连接后台保存接口';
    }
  });

  $('btn-export-bp').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ props: state.customProps, zoneOverrides: [] }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'die-for-you-blueprint.json';
    a.click();
  });

  // Mouse drag & wheel orbit control on canvas
  let dragging = false, lastX = 0, lastY = 0;
  canvas.addEventListener('pointerdown', (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY; });
  window.addEventListener('pointerup', () => { dragging = false; });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (state.camMode === 'game') setCamMode('orbit');
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    state.orbitYaw -= dx * 0.35;
    state.orbitPitch = clamp(state.orbitPitch + dy * 0.28, 6, 82);
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (state.camMode === 'game') setCamMode('orbit');
    state.orbitDist = clamp(state.orbitDist + e.deltaY * 0.03, 10, 95);
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyH') document.body.classList.toggle('ui-hidden');
    else if (e.code === 'ArrowRight') setBeat(state.beat + 1.0);
    else if (e.code === 'ArrowLeft') setBeat(state.beat - 1.0);
  });
  window.addEventListener('resize', () => renderer.resize());
}

function renderShotAtBeat(beat, showGuideOverlay) {
  const songT = beat * BEAT_SEC;
  const s = level.sampleAtBeat(beat);
  const zone = getRoadZoneAtBeat(beat);
  const curAct = zone.act;
  const atmo = sampleAtmosphere(songT);

  let camPos, camTarget, fovDeg;
  if (state.camMode === 'game' || state.galleryMode) {
    const ch = sampleCameraChoreo(songT);
    const yawRad = ch.yawDeg * DEG2RAD;
    const fwdX = Math.cos(-yawRad);
    const fwdZ = -Math.sin(-yawRad);
    camTarget = [s.x + fwdX * ch.lookAhead, s.y + 1.0, s.z + fwdZ * ch.lookAhead];
    camPos = [s.x - fwdX * ch.dist, s.y + ch.height, s.z - fwdZ * ch.dist];
    fovDeg = ch.fov;
  } else if (state.camMode === 'top') {
    camTarget = [s.x, s.y, s.z];
    camPos = [s.x - 14, s.y + 62, s.z + 14];
    fovDeg = 50;
  } else {
    const yRad = -state.orbitYaw * DEG2RAD, pRad = state.orbitPitch * DEG2RAD;
    const hd = Math.cos(pRad) * state.orbitDist, vd = Math.sin(pRad) * state.orbitDist;
    camTarget = [s.x, s.y + 1.2, s.z];
    camPos = [s.x - Math.cos(yRad) * hd, s.y + vd, s.z + Math.sin(yRad) * hd];
    fovDeg = 48;
  }

  const opaqueDraws = [];
  const waterDraws = [];
  const beamDraws = [];
  const isActVisible = (a) => Math.abs(a - curAct) <= 1;

  for (let a = 1; a <= 5; a++) {
    if (!isActVisible(a)) continue;
    if (state.world.staticActMeshes[a]) opaqueDraws.push({ mesh: state.world.staticActMeshes[a] });
    if (state.world.waterActMeshes[a]) waterDraws.push({ mesh: state.world.waterActMeshes[a] });
    if (state.world.beamActMeshes[a]) beamDraws.push({ mesh: state.world.beamActMeshes[a] });
  }
  for (const dp of state.world.dynamicPlatforms) {
    if (isActVisible(dp.actIdx)) {
      const p = dp.platform;
      const m = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, p.cx, p.cy, p.cz, 1]);
      opaqueDraws.push({ mesh: dp.mesh, model: m });
    }
  }
  for (const jp of state.world.jumpPadMeshes) {
    if (isActVisible(jp.actIdx)) {
      const m = new Float32Array([
        Math.cos(jp.rotY), 0, -Math.sin(jp.rotY), 0,
        0, 1, 0, 0,
        Math.sin(jp.rotY), 0, Math.cos(jp.rotY), 0,
        jp.jp.x, jp.jp.y, jp.jp.z, 1,
      ]);
      opaqueDraws.push({ mesh: jp.mesh, model: m, castShadow: false });
    }
  }
  if (showGuideOverlay) {
    opaqueDraws.push({ mesh: guideMesh, castShadow: false });
  }

  const headM = new Float32Array([0.92,0,0,0, 0,0.92,0,0, 0,0,0.92,0, s.x, s.y + 0.46, s.z, 1]);
  opaqueDraws.push({ mesh: state.world.sharedMeshes.lineBox, model: headM, tint: [atmo.lineColor[0], atmo.lineColor[1], atmo.lineColor[2], 0.5] });

  renderer.renderFrame({
    cameraPos: Vec3.copy(Vec3.create(), camPos),
    cameraTarget: Vec3.copy(Vec3.create(), camTarget),
    fovDeg,
    atmosphere: atmo,
    time: state.time,
    audioEnergy: 0.35,
    beatPulse: 0,
    shadowFocusPos: [s.x + 4, s.y, s.z - 4],
    opaqueDraws,
    waterDraws,
    beamDraws,
    pointLights: [{ pos: [s.x, s.y + 2.5, s.z], radius: 18, color: atmo.lineColor, intensity: 1.2 }],
    ripples: [],
    opaqueParticles: [],
    additiveParticles: [],
  });
}

function renderGallerySheet() {
  if (!state.world) return;
  const gCanvas = $('gallery-canvas');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = Math.floor(window.innerWidth * dpr);
  const H = Math.floor(window.innerHeight * dpr);
  if (gCanvas.width !== W || gCanvas.height !== H) {
    gCanvas.width = W;
    gCanvas.height = H;
  }
  const ctx = gCanvas.getContext('2d');
  ctx.fillStyle = '#090c14';
  ctx.fillRect(0, 0, W, H);

  const shots = [
    { beat: 10,  label: 'I · Split 暮色街区 (平地障碍 open_plaza)', guide: false },
    { beat: 56,  label: 'II · 暖砂陶瓦废墟 (隐匿石径 camouflaged)', guide: false },
    { beat: 150, label: 'III · 熔岩黑曜台地 (隐匿暗道 camouflaged)', guide: false },
    { beat: 202, label: 'IV · 樱花朱漆鸟居庭院 (平地障碍 open_plaza)', guide: false },
    { beat: 216, label: 'IV · 翡翠日光谷底 (隐匿草径 camouflaged)', guide: false },
    { beat: 272, label: 'V · 冠军象牙鎏金圣殿 (星镜广场 open_plaza)', guide: false },
  ];

  const cols = 3, rows = 2;
  const topPad = document.body.classList.contains('ui-hidden') ? 8 * dpr : 64 * dpr;
  const gap = 8 * dpr;
  const cellW = Math.floor((W - gap * (cols + 1)) / cols);
  const cellH = Math.floor((H - topPad - gap * (rows + 1)) / rows);

  // Temporarily match WebGL2 canvas size to cell aspect ratio so panels have zero stretching
  canvas.style.width = `${Math.round(cellW / dpr)}px`;
  canvas.style.height = `${Math.round(cellH / dpr)}px`;
  renderer.resize();

  for (let i = 0; i < shots.length; i++) {
    const sh = shots[i];
    renderShotAtBeat(sh.beat, sh.guide);
    renderer.gl.finish();
    const col = i % cols, row = Math.floor(i / cols);
    const dx = gap + col * (cellW + gap);
    const dy = topPad + gap + row * (cellH + gap);
    ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, dx, dy, cellW, cellH);

    // Crisp bottom label bar on each panel
    ctx.fillStyle = 'rgba(10, 14, 24, 0.78)';
    ctx.fillRect(dx, dy + cellH - 28 * dpr, cellW, 28 * dpr);
    ctx.fillStyle = '#ffe285';
    ctx.font = `700 ${Math.round(12 * dpr)}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.fillText(sh.label, dx + 10 * dpr, dy + cellH - 10 * dpr);
  }

  canvas.style.width = '';
  canvas.style.height = '';
  renderer.resize();
}

function renderFrame() {
  requestAnimationFrame(renderFrame);
  state.time += 0.016;
  if (!state.world) return;
  if (state.galleryMode) return;
  renderShotAtBeat(state.beat, state.showGuide);
}

populateUI();
applyUrlParams();
wireEvents();
loadExistingBlueprint().then(() => {
  if (state.galleryMode) renderGallerySheet();
  renderFrame();
});
