// Application Entrypoint & UI / Input Controller for 《暮光星汐 · Twilight Tide》

import { DancingLineGame, GameState } from './game/engine.js';

const $ = (id) => document.getElementById(id);

const canvas = $('game-canvas');
const hud = $('hud');
const hudPct = $('hud-pct');
const hudFill = $('hud-progress-fill');
const hudDia = $('hud-dia');
const hudCrn = $('hud-crn');
const eqBars = Array.from(document.querySelectorAll('#eq-bars span'));

const btnHudGuide = $('btn-hud-guide');
const btnHudAuto = $('btn-hud-auto');
const btnHudMute = $('btn-hud-mute');
const btnHudPause = $('btn-hud-pause');

const actBanner = $('act-banner');
const actBannerZh = $('act-banner-zh');
const actBannerEn = $('act-banner-en');
const playHint = $('play-hint');

const screenTitle = $('screen-title');
const screenLoading = $('screen-loading');
const loadingText = $('loading-text');
const screenPause = $('screen-pause');
const screenDead = $('screen-dead');
const screenVictory = $('screen-victory');

const chkGuide = $('chk-guide');
const chkAuto = $('chk-auto');

let bannerTimeout = 0;
function showBanner(zh, en) {
  actBannerZh.textContent = zh;
  actBannerEn.textContent = en;
  actBanner.classList.remove('hidden');
  // Restart CSS fade animation cleanly
  actBanner.style.animation = 'none';
  void actBanner.offsetWidth;
  actBanner.style.animation = '';
  clearTimeout(bannerTimeout);
  bannerTimeout = setTimeout(() => {
    actBanner.classList.add('hidden');
  }, 3450);
}

const game = new DancingLineGame(canvas, {
  onStatus(msg) {
    loadingText.textContent = msg;
  },
  onActBanner(zh, en) {
    showBanner(zh, en);
  },
  onCheckpoint(cp) {
    showBanner(`存档点已激活 · ${cp.title}`, `CHECKPOINT ${cp.id} REACHED`);
  },
  onTickHud(percent, songTime, energy) {
    hudPct.textContent = `${percent}%`;
    hudFill.style.width = `${percent}%`;
    // Show input hint only during intro straight runway (< 3.8s) when in manual mode
    const showHint = !game.autoPlay && songTime < 3.8;
    playHint.classList.toggle('hidden', !showHint);
    // Live audio-reactive mini equalizer
    for (let i = 0; i < eqBars.length; i++) {
      const wave = 0.55 + 0.45 * Math.sin(songTime * 11 + i * 1.4);
      const h = Math.round(4 + energy * 14 * wave);
      eqBars[i].style.height = `${h}px`;
    }
  },
  onStateChange(info) {
    // Toggle screen overlays cleanly
    screenTitle.classList.toggle('hidden', info.state !== GameState.TITLE);
    screenLoading.classList.toggle('hidden', info.state !== GameState.LOADING);
    screenPause.classList.toggle('hidden', info.state !== GameState.PAUSED);
    screenDead.classList.toggle('hidden', info.state !== GameState.DEAD);
    screenVictory.classList.toggle('hidden', info.state !== GameState.VICTORY);

    const showHud = info.state === GameState.PLAYING || info.state === GameState.PAUSED;
    hud.classList.toggle('hidden', !showHud);
    if (info.state !== GameState.PLAYING) {
      playHint.classList.add('hidden');
    }

    // Update counters & button active states
    hudDia.textContent = `${info.diamonds}/10`;
    hudCrn.textContent = `${info.crowns}/3`;
    btnHudGuide.classList.toggle('active', info.showGuide);
    btnHudAuto.classList.toggle('active', info.autoPlay);
    chkGuide.checked = info.showGuide;
    chkAuto.checked = info.autoPlay;

    // Title best stats
    $('title-best-pct').textContent = `${info.bestPercent}%`;
    $('title-best-dia').textContent = `${info.bestDiamonds} / 10`;
    $('title-best-crn').textContent = `${info.bestCrowns} / 3`;

    // Dead modal stats
    if (info.state === GameState.DEAD) {
      $('dead-pct').textContent = `${info.percent}%`;
      $('dead-dia').textContent = `${info.diamonds}/10`;
      $('dead-crn').textContent = `${info.crowns}/3`;
      $('dead-best').textContent = `${info.bestPercent}%`;
      const btnCp = $('btn-retry-cp');
      if (info.hasCheckpoint && info.checkpointAct) {
        btnCp.classList.remove('hidden');
        btnCp.textContent = `从存档点 ${info.checkpointAct.id} 继续`;
      } else {
        btnCp.classList.add('hidden');
      }
    }

    // Victory modal stats
    if (info.state === GameState.VICTORY) {
      $('vic-dia').textContent = `${info.diamonds}/10`;
      $('vic-crn').textContent = `${info.crowns}/3`;
      $('victory-heading').textContent = info.autoPlay
        ? '自动演示通关 · DIE FOR YOU'
        : info.usedCheckpoint
          ? '存档通关 · DIE FOR YOU'
          : '零失误完美通关 · DIE FOR YOU';
    }
  },
});

// Expose handle cleanly for inspection
window.__game = game;

// Initialize Title stats, load saved studio blueprint & launch render loop immediately!
game._emitState();
game.reloadCustomBlueprint();
game.startLoop();

// ==================== BUTTON WIRING ====================

chkGuide.addEventListener('change', () => {
  game.showGuide = chkGuide.checked;
  game._emitState();
});
chkAuto.addEventListener('change', () => {
  game.autoPlay = chkAuto.checked;
  game._emitState();
});

const inpCustomAudio = $('inp-custom-audio');
const customAudioName = $('custom-audio-name');
const offsetWrap = $('offset-wrap');
const rngAudioOffset = $('rng-audio-offset');
const lblAudioOffset = $('lbl-audio-offset');
const ytDock = $('yt-dock');
const ytStatus = $('yt-status');
const btnYtSource = $('btn-yt-source');
const btnYtToggle = $('btn-yt-toggle');

if (ytDock) {
  ytDock.addEventListener('pointerdown', (e) => e.stopPropagation());
}
if (btnYtToggle && ytDock) {
  btnYtToggle.addEventListener('click', () => {
    const collapsed = ytDock.classList.toggle('collapsed');
    btnYtToggle.textContent = collapsed ? '展开' : '收起';
  });
}
if (btnYtSource) {
  btnYtSource.addEventListener('click', () => {
    const next = game.audio.ytSourceKind === 'studio' ? 'mv' : 'studio';
    game.audio.switchYouTubeSource(next);
    btnYtSource.textContent = next === 'studio' ? '切MV' : '切纯享';
  });
}

game.audio.initOriginalAudio('yt-player-mount', (info) => {
  if (customAudioName) customAudioName.textContent = `当前：${info.label}`;
  if (ytStatus) ytStatus.textContent = `♪ ${info.label}`;
  if (ytDock) ytDock.classList.toggle('hidden', info.mode === 'local' || info.mode === 'synth');
  if (btnYtSource && info.source) {
    btnYtSource.textContent = info.source === 'mv' ? '切纯享' : '切MV';
  }
});

if (inpCustomAudio) {
  inpCustomAudio.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    customAudioName.textContent = `正在解码 ${file.name}…`;
    try {
      const res = await game.audio.loadCustomAudioFile(file);
      customAudioName.textContent = `已加载原曲：${res.name}`;
      offsetWrap.classList.remove('hidden');
    } catch (err) {
      customAudioName.textContent = '音频解码失败，保持当前音源';
    }
  });
}

if (rngAudioOffset) {
  rngAudioOffset.addEventListener('input', () => {
    const v = parseFloat(rngAudioOffset.value) || 0;
    game.audio.audioOffsetSec = v;
    lblAudioOffset.textContent = `${v >= 0 ? '+' : ''}${v.toFixed(2)}s`;
  });
}

$('btn-play').addEventListener('click', () => {
  game.startGame({ fromCheckpoint: false, autoPlay: chkAuto.checked });
});

$('btn-watch').addEventListener('click', () => {
  game.startGame({ fromCheckpoint: false, autoPlay: true });
});

// Act Quick-Jump chips (available on both Title & Pause screens!)
document.querySelectorAll('.act-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    const actNum = parseInt(btn.dataset.act, 10) || 1;
    game.jumpToAct(actNum);
  });
});

btnHudGuide.addEventListener('click', (e) => {
  e.stopPropagation();
  game.toggleGuide();
});

btnHudAuto.addEventListener('click', (e) => {
  e.stopPropagation();
  const on = game.toggleAutoPlay();
  showBanner(on ? '自动演示已开启' : '已切换为手动演奏', on ? 'AUTO-PLAY ON' : 'MANUAL PLAY');
});

btnHudMute.addEventListener('click', (e) => {
  e.stopPropagation();
  const nextMuted = !game.audio.muted;
  game.audio.setMuted(nextMuted);
  btnHudMute.classList.toggle('active', nextMuted);
  btnHudMute.textContent = nextMuted ? '✕' : '♪';
});

btnHudPause.addEventListener('click', (e) => {
  e.stopPropagation();
  game.togglePause();
});

$('btn-resume').addEventListener('click', () => game.togglePause());
$('btn-pause-restart').addEventListener('click', () => game.startGame({ fromCheckpoint: false }));
$('btn-pause-title').addEventListener('click', () => {
  game.audio.stop();
  game.state = GameState.TITLE;
  game._resetToStart(-1, false);
  game._emitState();
});

$('btn-retry-cp').addEventListener('click', () => game.startGame({ fromCheckpoint: true }));
$('btn-retry-full').addEventListener('click', () => game.startGame({ fromCheckpoint: false }));
$('btn-retry-auto').addEventListener('click', () => game.startGame({ fromCheckpoint: game.activeCheckpointIdx >= 0, autoPlay: true }));
$('btn-dead-title').addEventListener('click', () => {
  game.audio.stop();
  game.state = GameState.TITLE;
  game._resetToStart(-1, false);
  game._emitState();
});

$('btn-vic-replay').addEventListener('click', () => game.startGame({ fromCheckpoint: false, autoPlay: false }));
$('btn-vic-title').addEventListener('click', () => {
  game.audio.stop();
  game.state = GameState.TITLE;
  game._resetToStart(-1, false);
  game._emitState();
});

// ==================== LOW-LATENCY GAMEPLAY INPUT ====================

// Canvas pointerdown for instant zero-latency mouse & touch turning
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (game.state === GameState.PLAYING) {
    e.preventDefault();
    game.handleTurnInput();
  }
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const code = e.code;

  if (code === 'Space' || code === 'Enter' || code === 'ArrowUp' || code === 'KeyW' || code === 'KeyZ' || code === 'KeyX') {
    if (game.state === GameState.PLAYING) {
      e.preventDefault();
      game.handleTurnInput();
    } else if (game.state === GameState.DEAD && (code === 'Space' || code === 'Enter')) {
      e.preventDefault();
      game.startGame({ fromCheckpoint: game.activeCheckpointIdx >= 0 });
    } else if (game.state === GameState.TITLE && (code === 'Space' || code === 'Enter')) {
      e.preventDefault();
      game.startGame({ fromCheckpoint: false, autoPlay: chkAuto.checked });
    }
    return;
  }

  if (code === 'Escape' || code === 'KeyP') {
    if (game.state === GameState.PLAYING || game.state === GameState.PAUSED) {
      e.preventDefault();
      game.togglePause();
    }
    return;
  }

  if (code === 'KeyR') {
    if (game.state === GameState.PLAYING || game.state === GameState.DEAD || game.state === GameState.PAUSED) {
      e.preventDefault();
      game.startGame({ fromCheckpoint: false });
    }
    return;
  }

  if (code === 'KeyG') {
    game.toggleGuide();
    return;
  }

  if (code === 'KeyA') {
    const on = game.toggleAutoPlay();
    if (game.state === GameState.PLAYING) {
      showBanner(on ? '自动演示已开启' : '已切换为手动演奏', on ? 'AUTO-PLAY ON' : 'MANUAL PLAY');
    }
    return;
  }

  if (code === 'KeyM') {
    const nextMuted = !game.audio.muted;
    game.audio.setMuted(nextMuted);
    btnHudMute.classList.toggle('active', nextMuted);
    btnHudMute.textContent = nextMuted ? '✕' : '♪';
  }
});

window.addEventListener('resize', () => {
  game.renderer.resize();
});
