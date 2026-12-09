// VALORANT × Grabbitz — "Die For You" (Champions 2021 Anthem) Official Rhythm Chart & Synth Score
// Synced to Official Studio Track (95 BPM | E♭ Minor | 77 Bars | 308 Beats | 194.53 Seconds)
// 5-Act Narrative Arc:
//   Act I   (Beats 0–42):    霓虹裂谷 · Split Retake (Intro & Verse 1)
//   Act II  (Beats 42–130):  硝烟迷城 · Brimstone's Fog (Pre-Chorus 1 & Chorus Drop 1)
//   Act III (Beats 130–196): 烈焰迷宫 · Phoenix's Labyrinth (Driving Staccato Bridge)
//   Act IV  (Beats 196–235): 翡翠圣林 · Sage's Sanctuary (Emotional Breakdown & Snare Buildup)
//   Act V   (Beats 235–308): 冠军破晓 · Champions Fracture (Final Chorus Climax & Echoing Outro)

export const BPM = 95;
export const BEAT_SEC = 60 / BPM; // 0.6315789s per beat
export const TOTAL_BEATS = 308;
export const TOTAL_DURATION = TOTAL_BEATS * BEAT_SEC; // ~194.53s

const NOTE_MAP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export function midi(name) {
  if (typeof name === 'number') return name;
  const m = /^([A-G])(#|b)?(\d)$/.exec(name);
  if (!m) throw new Error(`Invalid note: ${name}`);
  let n = NOTE_MAP[m[1]] + (parseInt(m[3], 10) + 1) * 12;
  if (m[2] === '#') n += 1;
  if (m[2] === 'b') n -= 1;
  return n;
}

export function midiToFreq(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}

// Musical 95 BPM turn markers across 308 beats.
// Every jump pad, drop-down & checkpoint sits on >= 2.0-beat straight flat runways.
export const TURN_BEATS = [
  // ---- ACT I: 霓虹裂谷 · Split Retake (Beats 0–42) ----
  6, 8, 10, 12, 14, 16, 18,
  // Jump #1: 20 -> 21.5 (+3.0u)
  23, 25, 26.5, 28, 30, 31,
  // Drop #1: 33 (-2.0u)
  35, 36.5, 38,
  // Checkpoint #1: Beat 40

  // ---- ACT II: 硝烟迷城 · Brimstone's Fog (Beats 42–130) ----
  42, 44, 46, 48, 50, 52,
  // Jump #2: 54 -> 55.5 (+3.0u)
  57, 58.5, 60, 62, 64, 65.5, 67, 69, 71, 72.5,
  // Jump #3: 74.5 -> 76.0 (+3.5u)
  78, 79.5, 81, 83, 85, 87, 89, 90,
  // Drop #2: 92 (-3.0u)
  94, 96, 97.5, 99, 101, 103, 105, 107, 108,
  // Drop #3: 110 (-2.5u)
  112, 114, 115.5, 117, 119, 121, 123, 125,
  // Checkpoint #2: Beat 128

  // ---- ACT III: 烈焰迷宫 · Phoenix's Labyrinth (Beats 130–196) ----
  130, 132, 133.5, 135, 137, 139, 141, 142,
  // Drop #4: 144 (-3.5u -> Sunken Magma Island Y=-1.5)
  146, 148, 150, 152, 154, 156, 158,
  // Jump #4: 160 -> 161.75 (+4.5u -> Fire Wall Ascent)
  163.5, 165, 167, 169, 171, 173, 175, 176,
  // Jump #5: 178 -> 179.5 (+2.5u -> Magma Fissure Leap)
  181, 183, 185, 187, 189, 191,
  // Checkpoint #3: Beat 194

  // ---- ACT IV: 翡翠圣林 · Sage's Sanctuary (Beats 196–235) ----
  196, 198, 200, 202, 204, 206, 208,
  // Drop #5: 210 (-2.5u -> Lower Jade Valley)
  212, 214, 216, 218, 220, 222,
  // Jump #6: 224 -> 225.5 (+4.0u -> Jade Sanctuary Vault)
  227, 229, 231,
  // Checkpoint #4: Beat 233

  // ---- ACT V: 冠军破晓 · Champions Fracture (Beats 235–308) ----
  // Jump #7: 236 -> 237.75 (+4.0u -> Champions Sky Launch)
  239.5, 241, 243, 245, 247, 249, 251, 253, 255, 257, 258,
  // Drop #6: 260 (-2.5u)
  262, 264, 266, 268, 270, 272, 274, 276, 278, 280, 282,
  // Jump #8: 284 -> 285.75 (+5.0u -> Summit Trophy Ascent Y=+13.5!)
  287.5, 289.5, 291.5, 293.5, 296, 298, 300, 302,
  // Finish: Beat 304 (192.0s)
];

// Discrete vertical stepping ONLY via Jump Pads (+deltaY) & Cliff Drop-Downs (-deltaY):
// Elevation trace: 0 -> +3.0 -> +1.0 -> +4.0 -> +7.5 -> +4.5 -> +2.0 -> -1.5 -> +3.0 -> +5.5 -> +3.0 -> +7.0 -> +11.0 -> +8.5 -> +13.5
export const SPECIAL_EVENTS = [
  { type: 'jump', id: 1, startBeat: 20,    endBeat: 21.5,   deltaY: 3.0, label: 'Split Heaven Bounce' },
  { type: 'drop', id: 1, beat: 33,        deltaY: -2.0 },
  { type: 'checkpoint', id: 1, beat: 40,  title: '第二幕 · 硝烟迷城', subtitle: "Brimstone's Fog" },

  { type: 'jump', id: 2, startBeat: 54,    endBeat: 55.5,   deltaY: 3.0, label: 'Smoke Ridge Vault' },
  { type: 'jump', id: 3, startBeat: 74.5,  endBeat: 76.0,   deltaY: 3.5, label: 'Orbital Crater Leap' },
  { type: 'drop', id: 2, beat: 92,        deltaY: -3.0 },
  { type: 'drop', id: 3, beat: 110,       deltaY: -2.5 },
  { type: 'checkpoint', id: 2, beat: 128, title: '第三幕 · 烈焰迷宫', subtitle: "Phoenix's Labyrinth" },

  { type: 'drop', id: 4, beat: 144,       deltaY: -3.5 },
  { type: 'jump', id: 4, startBeat: 160,   endBeat: 161.75, deltaY: 4.5, label: 'Fire Wall Ascent' },
  { type: 'jump', id: 5, startBeat: 178,   endBeat: 179.5,  deltaY: 2.5, label: 'Magma Fissure Leap' },
  { type: 'checkpoint', id: 3, beat: 194, title: '第四幕 · 翡翠圣林', subtitle: "Sage's Sanctuary" },

  { type: 'drop', id: 5, beat: 210,       deltaY: -2.5 },
  { type: 'jump', id: 6, startBeat: 224,   endBeat: 225.5,  deltaY: 4.0, label: 'Jade Sanctuary Vault' },
  { type: 'checkpoint', id: 4, beat: 233, title: '第五幕 · 冠军破晓', subtitle: 'Champions Fracture' },

  { type: 'jump', id: 7, startBeat: 236,   endBeat: 237.75, deltaY: 4.0, label: 'Champions Sky Launch' },
  { type: 'drop', id: 6, beat: 260,       deltaY: -2.5 },
  { type: 'jump', id: 8, startBeat: 284,   endBeat: 285.75, deltaY: 5.0, label: 'Summit Trophy Ascent' },
  { type: 'finish', beat: 304 },
];

export const ACT_SECTIONS = [
  { id: 1, startBeat: 0,   endBeat: 42,  name: '第一幕 · 霓虹裂谷', en: 'Split Retake' },
  { id: 2, startBeat: 42,  endBeat: 130, name: '第二幕 · 硝烟迷城', en: "Brimstone's Fog" },
  { id: 3, startBeat: 130, endBeat: 196, name: '第三幕 · 烈焰迷宫', en: "Phoenix's Labyrinth" },
  { id: 4, startBeat: 196, endBeat: 235, name: '第四幕 · 翡翠圣林', en: "Sage's Sanctuary" },
  { id: 5, startBeat: 235, endBeat: 308, name: '第五幕 · 冠军破晓', en: 'Champions Fracture' },
];

export const BEAT_PULSES = [
  20, 33, 54, 60, 64, 68, 72, 74.5, 76, 84, 92, 100, 108, 110, 120,
  130, 134, 138, 144, 152, 160, 161.75, 168, 178, 179.5, 188,
  210, 224, 225.5, 236, 237.75, 244, 252, 260, 268, 276, 284, 285.75, 296, 304,
];

// Fallback offline PCM score covering all 308 beats (194.5s) at 95 BPM E♭ minor.
// Used cleanly when offline or if YouTube / local file is unavailable.
export function buildMusicScore() {
  const events = [];
  const add = (inst, beat, dur, note, vel = 0.7, pan = 0) => {
    events.push({
      inst,
      time: beat * BEAT_SEC,
      dur: dur * BEAT_SEC,
      midi: typeof note === 'string' ? midi(note) : note,
      vel,
      pan,
    });
  };
  const addChord = (inst, beat, dur, notes, vel = 0.55, strum = 0, pan = 0) => {
    notes.forEach((n, idx) => {
      add(inst, beat + idx * strum, dur, n, vel, pan + (idx - (notes.length - 1) / 2) * 0.14);
    });
  };

  const VERSE_CHORDS = [
    { bass: 'B1',  pwr: ['B2', 'F#3', 'B3'],  arp: ['B3', 'D#4', 'F#4', 'B4', 'F#4', 'D#4'], pad: ['B2', 'D#3', 'F#3', 'B3'] },
    { bass: 'G#1', pwr: ['G#2', 'D#3', 'G#3'], arp: ['G#3', 'B3', 'D#4', 'G#4', 'D#4', 'B3'], pad: ['G#2', 'B2', 'D#3', 'G#3'] },
    { bass: 'D#2', pwr: ['D#3', 'A#3', 'D#4'], arp: ['D#3', 'F#3', 'A#3', 'D#4', 'A#3', 'F#3'], pad: ['D#3', 'F#3', 'A#3', 'D#4'] },
    { bass: 'F#1', pwr: ['F#2', 'C#3', 'F#3'], arp: ['F#3', 'A#3', 'C#4', 'F#4', 'C#4', 'A#3'], pad: ['F#2', 'A#2', 'C#3', 'F#3'] },
  ];

  const CHORUS_CHORDS = [
    { bass: 'F#1', pwr: ['F#2', 'C#3', 'F#3'], pad: ['F#3', 'A#3', 'C#4', 'F#4'] },
    { bass: 'G#1', pwr: ['G#2', 'D#3', 'G#3'], pad: ['G#3', 'B3', 'D#4', 'G#4'] },
    { bass: 'A#1', pwr: ['A#2', 'F3', 'A#3'],  pad: ['A#3', 'D#4', 'F4', 'A#4'] },
    { bass: 'D#2', pwr: ['D#3', 'A#3', 'D#4'], pad: ['D#3', 'F#3', 'A#3', 'D#4'] },
  ];

  const BRIDGE_CHORDS = [
    { bass: 'D#2', pwr: ['D#3', 'A#3', 'D#4'], pad: ['D#3', 'F#3', 'A#3', 'C#4'] },
    { bass: 'B1',  pwr: ['B2', 'F#3', 'B3'],  pad: ['B2', 'E3', 'F#3', 'B3'] },
    { bass: 'G#1', pwr: ['G#2', 'D#3', 'G#3'], pad: ['G#2', 'C#3', 'D#3', 'G#3'] },
    { bass: 'A#1', pwr: ['A#2', 'F3', 'A#3'],  pad: ['A#2', 'D#3', 'F3', 'A#3'] },
  ];

  const emitVerseBar = (barBeat, ch, intensity = 1) => {
    const arpNotes = ch.arp || ch.pwr;
    for (let i = 0; i < 8; i++) {
      add('cleanGuitar', barBeat + i * 0.5, 1.3, arpNotes[i % arpNotes.length], 0.42 * intensity, (i % 2 ? 0.25 : -0.25));
    }
    addChord('strings', barBeat, 4.0, ch.pad, 0.34 * intensity, 0.02, 0);
    add('sub808', barBeat, 1.8, ch.bass, 0.62 * intensity, 0);
    add('sub808', barBeat + 2.0, 1.8, ch.bass, 0.54 * intensity, 0);
    if (intensity > 0.7) {
      add('kick', barBeat, 0.35, 46, 0.72 * intensity, 0);
      add('kick', barBeat + 2.5, 0.3, 46, 0.62 * intensity, 0);
      add('snare', barBeat + 1.0, 0.25, 62, 0.58 * intensity, 0.06);
      add('snare', barBeat + 3.0, 0.25, 62, 0.62 * intensity, -0.06);
      for (let h = 0; h < 4; h++) add('hihat', barBeat + h, 0.1, 82, 0.24, h % 2 ? 0.2 : -0.2);
    }
  };

  const emitChorusBar = (barBeat, ch, intensity = 1.0) => {
    addChord('supersaw', barBeat, 1.9, ch.pad, 0.54 * intensity, 0, 0);
    addChord('supersaw', barBeat + 2.0, 1.9, ch.pad, 0.52 * intensity, 0, 0);
    addChord('distGuitar', barBeat, 1.2, ch.pwr, 0.60 * intensity, 0.01, -0.32);
    addChord('distGuitar', barBeat + 2.0, 1.2, ch.pwr, 0.58 * intensity, 0.01,  0.32);
    add('sub808', barBeat, 1.85, ch.bass, 0.82 * intensity, 0);
    add('sub808', barBeat + 2.0, 1.85, ch.bass, 0.80 * intensity, 0);
    add('kick', barBeat, 0.4, 44, 0.88 * intensity, 0);
    add('kick', barBeat + 2.0, 0.4, 44, 0.82 * intensity, 0);
    add('snare', barBeat + 1.0, 0.28, 62, 0.80 * intensity, 0.08);
    add('snare', barBeat + 3.0, 0.28, 62, 0.84 * intensity, -0.08);
    for (let h = 0; h < 4; h++) add('hihat', barBeat + h, 0.12, 84, 0.28, h % 2 ? 0.22 : -0.22);
  };

  const emitChorusMelody = (startBeat, vel = 0.86) => {
    const mel = [
      [0.0, 0.5, 'D#5'], [0.5, 0.5, 'F#5'], [1.0, 0.5, 'F#5'], [1.5, 0.5, 'G#5'],
      [2.0, 0.5, 'F#5'], [2.5, 0.5, 'D#5'], [3.0, 1.0, 'C#5'],
      [4.0, 0.5, 'D#5'], [4.5, 0.5, 'F#5'], [5.0, 0.5, 'F#5'], [5.5, 0.5, 'F#5'],
      [6.0, 0.5, 'D#5'], [6.5, 0.5, 'C#5'], [7.0, 0.5, 'D#5'], [7.5, 0.5, 'B4'],
      [8.0, 1.5, 'A#4'], [9.5, 0.5, 'B4'], [10.0, 1.5, 'C#5'], [11.5, 0.5, 'D#5'],
      [12.0, 0.5, 'F#5'], [12.5, 0.5, 'G#5'], [13.0, 0.5, 'A#5'], [13.5, 0.5, 'G#5'],
      [14.0, 1.0, 'F#5'], [15.0, 1.0, 'D#5'],
    ];
    for (const [b, d, n] of mel) {
      add('vocalLead', startBeat + b, d + 0.1, n, vel, 0.05);
      add('piano', startBeat + b, d + 0.15, midi(n) - 12, vel * 0.5, -0.1);
    }
  };

  // Act I: Beats 0–42 (Intro + Verse 1)
  for (let b = 0; b < 4; b++) {
    const bb = b * 4;
    const ch = VERSE_CHORDS[b];
    for (let i = 0; i < 8; i++) add('cleanGuitar', bb + i * 0.5, 1.5, ch.arp[i % ch.arp.length], 0.42, (i % 2 ? 0.25 : -0.25));
    addChord('strings', bb, 4.0, ch.pad, 0.34, 0.02, 0);
  }
  for (let b = 16; b < 42; b += 4) {
    emitVerseBar(b, VERSE_CHORDS[Math.floor((b - 16) / 4) % 4], 0.85);
  }

  // Act II: Beats 42–130 (Pre-Chorus + Chorus Drop 1)
  for (let b = 42; b < 74; b += 4) emitVerseBar(b, CHORUS_CHORDS[Math.floor((b - 42) / 4) % 4], 0.95);
  add('riser', 70, 4.5, 62, 0.8, 0);
  for (let b = 74; b < 130; b += 4) emitChorusBar(b, CHORUS_CHORDS[Math.floor((b - 74) / 4) % 4], 0.95);
  emitChorusMelody(76, 0.88);
  emitChorusMelody(92, 0.88);
  emitChorusMelody(112, 0.88);

  // Act III: Beats 130–196 (Driving Staccato Bridge)
  for (let b = 130; b < 196; b += 4) {
    const ch = BRIDGE_CHORDS[Math.floor((b - 130) / 4) % 4];
    for (let k = 0; k < 8; k++) {
      addChord('distGuitar', b + k * 0.5, 0.26, ch.pwr, k % 3 === 0 ? 0.65 : 0.44, 0, k % 2 ? 0.2 : -0.2);
      add('sub808', b + k * 0.5, 0.28, ch.bass, 0.58, 0);
    }
    addChord('strings', b, 4.0, ch.pad, 0.46, 0.02, 0);
    add('kick', b, 0.35, 44, 0.80, 0);
    add('snare', b + 1.0, 0.25, 62, 0.72, 0);
    add('snare', b + 3.0, 0.25, 62, 0.76, 0);
  }

  // Act IV: Beats 196–235 (Emotional Breakdown & Buildup)
  for (let b = 196; b < 235; b += 4) {
    emitVerseBar(b, BRIDGE_CHORDS[Math.floor((b - 196) / 4) % 4], b > 220 ? 1.0 : 0.75);
  }
  add('riser', 231, 4.5, 62, 0.86, 0);
  add('cymbal', 235, 3.8, 60, 0.9, 0);

  // Act V: Beats 235–308 (Final Chorus Climax + Outro)
  for (let b = 235; b < 284; b += 4) {
    emitChorusBar(b, CHORUS_CHORDS[Math.floor((b - 235) / 4) % 4], 1.05);
  }
  emitChorusMelody(236, 0.94);
  emitChorusMelody(252, 0.94);
  emitChorusMelody(268, 0.94);
  for (let b = 284; b < 308; b += 4) {
    const fade = 1.0 - ((b - 284) / 24) * 0.45;
    emitVerseBar(b, VERSE_CHORDS[Math.floor((b - 284) / 4) % 4], 0.75 * fade);
  }
  add('bell', 304, 4.5, 'D#5', 0.65, 0);

  events.sort((a, b) => a.time - b.time);
  return events;
}
