// Official "Die For You" Original Audio Controller (YouTube IFrame API Studio Audio + MV Fallback
// + Local MP3/WAV Auto-Detect & Upload) + Pure-JS DSP Synthesizer Fallback & Interactive SFX Engine

import { buildMusicScore, midiToFreq, TOTAL_DURATION, BEAT_SEC } from '../level/musicScore.js';
import { clamp, createRng, TAU } from './math.js';

export const YT_STUDIO_ID = 'pd1pJqAWTHI'; // VALORANT - Topic ("Die For You" Studio Audio)
export const YT_MV_ID = 'h7MYJghRWt0';     // VALORANT Official Music Video (music starts ~23.8s)

const TABLE_SIZE = 4096;
const TABLE_MASK = TABLE_SIZE - 1;

function makeWaveTable(harmonics) {
  const tbl = new Float32Array(TABLE_SIZE);
  let maxV = 0;
  for (let i = 0; i < TABLE_SIZE; i++) {
    const ph = (i / TABLE_SIZE) * TAU;
    let s = 0;
    for (let h = 0; h < harmonics.length; h++) {
      if (harmonics[h] !== 0) s += harmonics[h] * Math.sin(ph * (h + 1));
    }
    tbl[i] = s;
    const a = Math.abs(s);
    if (a > maxV) maxV = a;
  }
  const inv = maxV > 1e-6 ? 1 / maxV : 1;
  for (let i = 0; i < TABLE_SIZE; i++) tbl[i] *= inv;
  return tbl;
}

const TBL_SINE         = makeWaveTable([1.0]);
const TBL_PIANO_BRIGHT = makeWaveTable([1.0, 0.56, 0.38, 0.25, 0.16, 0.10, 0.06, 0.035, 0.02, 0.01]);
const TBL_PIANO_WARM   = makeWaveTable([1.0, 0.32, 0.12, 0.045, 0.015]);
const TBL_STRINGS      = makeWaveTable([1.0, 0.60, 0.38, 0.25, 0.16, 0.10, 0.06, 0.035, 0.018]);
const TBL_HARP         = makeWaveTable([1.0, 0.42, 0.24, 0.12, 0.05, 0.02]);
const TBL_BASS         = makeWaveTable([1.0, 0.52, 0.22, 0.08, 0.025]);
// Gothic Cathedral Multi-Rank Pipe Organ (16' + 8' + 4' + 2-2/3' + 2' Principal & Mixture!)
const TBL_ORGAN        = makeWaveTable([1.0, 0.72, 0.36, 0.55, 0.18, 0.34, 0.08, 0.28, 0.06, 0.12, 0.04, 0.14]);
// Warm breathy Dizi / Xiao Bamboo Flute (strong fundamental + gentle odd harmonics)
const TBL_FLUTE        = makeWaveTable([1.0, 0.18, 0.24, 0.06, 0.08, 0.02]);
// Saw-rich excitation for Formant Cathedral Choir
const TBL_CHOIR_RAW    = makeWaveTable([1.0, 0.85, 0.70, 0.58, 0.48, 0.38, 0.30, 0.24, 0.18, 0.14, 0.10, 0.08, 0.06, 0.04]);

// Schroeder / Freeverb Stereo Concert-Hall Reverb (4 damped comb filters + 2 all-pass per channel)
function applyStereoHallReverb(wetL, wetR, outL, outR, sr, wetGain = 0.34) {
  const n = wetL.length;
  const combBase = [1116, 1188, 1277, 1356]; // Classic Freeverb primes scaled to sr
  const apBase = [225, 556];
  const scale = sr / 44100;

  const processChannel = (input, target, stereoOffset) => {
    const acc = new Float32Array(n);
    const fb = 0.815;
    const damp1 = 0.32;
    const damp2 = 1.0 - damp1;

    // 4 Parallel Lowpass-Damped Comb Filters
    for (let c = 0; c < combBase.length; c++) {
      const len = Math.max(32, Math.round((combBase[c] + stereoOffset) * scale));
      const buf = new Float32Array(len);
      let idx = 0;
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const y = buf[idx];
        lp = y * damp2 + lp * damp1;
        buf[idx] = input[i] + lp * fb;
        acc[i] += y;
        if (++idx === len) idx = 0;
      }
    }

    // 2 Series All-Pass Diffusers
    for (let a = 0; a < apBase.length; a++) {
      const len = Math.max(16, Math.round((apBase[a] + stereoOffset) * scale));
      const buf = new Float32Array(len);
      let idx = 0;
      const g = 0.5;
      for (let i = 0; i < n; i++) {
        const x = acc[i];
        const b = buf[idx];
        const y = -x + b;
        buf[idx] = x + b * g;
        acc[i] = y;
        if (++idx === len) idx = 0;
      }
    }

    const mix = wetGain * 0.26;
    for (let i = 0; i < n; i++) {
      target[i] += acc[i] * mix;
    }
  };

  processChannel(wetL, outL, 0);
  processChannel(wetR, outR, 23); // Classic 23-sample stereo spread!
}

// Pure-JS Sample-Accurate Synthesizer (runs in ~0.25s in both Browser & Node!)
export function synthesizeScoreToStereoPCM(sampleRate = 28000) {
  const totalSec = TOTAL_DURATION + 3.6;
  const totalSamples = Math.ceil(totalSec * sampleRate);
  const dryL = new Float32Array(totalSamples);
  const dryR = new Float32Array(totalSamples);
  const revL = new Float32Array(totalSamples);
  const revR = new Float32Array(totalSamples);

  const score = buildMusicScore();
  const rng = createRng(20261205);
  const invSr = 1 / sampleRate;
  const tblScale = TABLE_SIZE * invSr;

  // Reusable white-noise lookup table for ultra-fast percussion & hammer transients
  const noiseLen = 16384;
  const noiseMask = noiseLen - 1;
  const noise = new Float32Array(noiseLen);
  for (let i = 0; i < noiseLen; i++) noise[i] = rng() * 2 - 1;

  for (let eIdx = 0; eIdx < score.length; eIdx++) {
    const ev = score[eIdx];
    const startSample = Math.max(0, Math.floor((ev.time + 0.015) * sampleRate));
    if (startSample >= totalSamples) continue;

    const vel = clamp(ev.vel, 0.02, 1.0);
    const pan = clamp(ev.pan || 0, -0.85, 0.85);
    const panAngle = (pan + 1) * 0.25 * Math.PI;
    const gL = Math.cos(panAngle);
    const gR = Math.sin(panAngle);
    const freq = midiToFreq(ev.midi || 60);

    switch (ev.inst) {
      case 'guzheng':
      case 'guitar': {
        // Karplus-Strong Physical Plucked String Synthesis (authentic Guzheng & Acoustic Guitar!)
        const isGuzheng = ev.inst === 'guzheng';
        const period = Math.max(8, Math.round(sampleRate / freq));
        const tailSec = isGuzheng ? Math.min(ev.dur + 1.1, 2.5) : Math.min(ev.dur + 0.85, 2.0);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const ring = new Float32Array(period);
        const nOff = (eIdx * 131) & noiseMask;
        // Initialize vibrating string with plucked bright noise + fundamental warmth
        let lpInit = 0;
        for (let k = 0; k < period; k++) {
          const w = noise[(nOff + k) & noiseMask];
          lpInit += (isGuzheng ? 0.58 : 0.42) * (w - lpInit);
          ring[k] = lpInit * 0.78 + Math.sin((k / period) * TAU) * 0.38;
        }
        const damp = isGuzheng ? 0.9968 : 0.9954;
        const blend = isGuzheng ? 0.48 : 0.50;
        const amp = vel * (isGuzheng ? 0.23 : 0.18);
        const revAmt = isGuzheng ? 0.72 : 0.52;
        let idxR = 0;
        for (let i = 0; i < len; i++) {
          const cur = ring[idxR];
          const next = ring[(idxR + 1) % period];
          ring[idxR] = (cur * blend + next * (1 - blend)) * damp;
          if (++idxR === period) idxR = 0;
          const fadeOut = i > len - 600 ? (len - i) / 600 : 1.0;
          const s = cur * amp * fadeOut;
          const outIdx = startSample + i;
          dryL[outIdx] += s * gL;
          dryR[outIdx] += s * gR;
          revL[outIdx] += s * gL * revAmt;
          revR[outIdx] += s * gR * revAmt;
        }
        break;
      }

      case 'flute': {
        // Expressive Dizi / Xiao Bamboo Flute (gentle pitch slide-in + breathy air transient + vibrato)
        const durSec = Math.max(0.25, ev.dur);
        const relSec = 0.25;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.085 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const vibInc = (5.4 * TAU) * invSr;
        const amp = vel * 0.145;
        const nOff = (eIdx * 199) & noiseMask;
        let ph = 0, vibPh = 0, bLp = 0, bPrev = 0;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          const t = i * invSr;
          // Subtle graceful upward pitch scoop at note start + delayed expressive vibrato!
          const scoop = 1.0 - 0.016 * Math.exp(-t * 28);
          const vibDepth = clamp((t - 0.12) * 3.0, 0, 1) * 0.0085;
          const f = freq * scoop * (1 + Math.sin(vibPh) * vibDepth);
          const tone = TBL_FLUTE[ph & TABLE_MASK];

          // Breathy bamboo chiff noise
          const rawN = noise[(nOff + i) & noiseMask];
          const hp = rawN - bPrev * 0.65;
          bPrev = rawN;
          bLp += 0.24 * (hp - bLp);
          const breath = bLp * (0.09 + 0.14 * Math.exp(-t * 14));

          const s = (tone + breath) * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.82;
          revR[idx] += s * gR * 0.82;
          ph += f * tblScale;
          vibPh += vibInc;
        }
        break;
      }

      case 'organ': {
        // Towering Multi-Rank Gothic Cathedral Pipe Organ (16' + 8' + 4' + Mixture!)
        const durSec = Math.max(0.25, ev.dur);
        const relSec = 0.42;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.032 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const inc1 = freq * tblScale;
        const incSub = freq * 0.5 * tblScale; // 16' sub-octave pedal rank!
        const incDet = freq * 1.0018 * tblScale;
        const amp = vel * 0.095;
        let p1 = 0, pSub = 0, pDet = 0, lp = 0;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          const raw = TBL_ORGAN[p1 & TABLE_MASK] * 0.65 + TBL_ORGAN[pDet & TABLE_MASK] * 0.35 + TBL_BASS[pSub & TABLE_MASK] * 0.42;
          lp += 0.34 * (raw - lp);
          const s = lp * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL * 0.85;
          dryR[idx] += s * gR * 0.85;
          revL[idx] += s * gL * 0.96;
          revR[idx] += s * gR * 0.96;
          p1 += inc1; pSub += incSub; pDet += incDet;
        }
        break;
      }

      case 'choir': {
        // Ethereal Formant-Filtered Cathedral Choir ("Aah / Ooh" twin resonant vocal formants!)
        const durSec = Math.max(0.3, ev.dur);
        const relSec = 0.65;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(Math.min(0.42, durSec * 0.35) * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const inc1 = freq * 0.995 * tblScale;
        const inc2 = freq * 1.005 * tblScale;
        const vibInc = (5.0 * TAU) * invSr;
        const amp = vel * 0.105;

        // 2-pole resonant bandpass filters tuned to lush Cathedral "Ah-Oo" vowel formants (540 Hz & 1080 Hz)
        const f1 = 2 * Math.sin((Math.PI * 540) / sampleRate);
        const f2 = 2 * Math.sin((Math.PI * 1080) / sampleRate);
        const q = 0.24;
        let bp1 = 0, lp1 = 0, bp2 = 0, lp2 = 0;
        let ph1 = (eIdx * 157) & TABLE_MASK, ph2 = (eIdx * 419) & TABLE_MASK, vibPh = eIdx * 0.7;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          const vib = Math.sin(vibPh) * 0.003;
          const x = (TBL_CHOIR_RAW[ph1 & TABLE_MASK] + TBL_CHOIR_RAW[ph2 & TABLE_MASK]) * 0.5;
          // State-variable bandpass formant #1
          lp1 += f1 * bp1;
          const hp1 = x - lp1 - q * bp1;
          bp1 += f1 * hp1;
          // State-variable bandpass formant #2
          lp2 += f2 * bp2;
          const hp2 = x - lp2 - q * bp2;
          bp2 += f2 * hp2;

          const s = (bp1 * 0.72 + bp2 * 0.42) * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL * 0.72;
          dryR[idx] += s * gR * 0.72;
          revL[idx] += s * gL * 0.98;
          revR[idx] += s * gR * 0.98;
          ph1 += inc1 * (1 + vib);
          ph2 += inc2 * (1 - vib);
          vibPh += vibInc;
        }
        break;
      }

      case 'cleanGuitar': {
        // Atmospheric clean electric guitar pluck for Die For You Intro / Outro
        const period = Math.max(8, Math.round(sampleRate / freq));
        const tailSec = Math.min(ev.dur + 1.0, 2.2);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const ring = new Float32Array(period);
        const nOff = (eIdx * 107) & noiseMask;
        let lpInit = 0;
        for (let k = 0; k < period; k++) {
          const w = noise[(nOff + k) & noiseMask];
          lpInit += 0.44 * (w - lpInit);
          ring[k] = lpInit * 0.72 + Math.sin((k / period) * TAU) * 0.42;
        }
        const amp = vel * 0.18;
        let idxR = 0;
        for (let i = 0; i < len; i++) {
          const cur = ring[idxR];
          const next = ring[(idxR + 1) % period];
          ring[idxR] = (cur * 0.50 + next * 0.50) * 0.9962;
          if (++idxR === period) idxR = 0;
          const fadeOut = i > len - 500 ? (len - i) / 500 : 1.0;
          const s = cur * amp * fadeOut;
          const outIdx = startSample + i;
          dryL[outIdx] += s * gL;
          dryR[outIdx] += s * gR;
          revL[outIdx] += s * gL * 0.72;
          revR[outIdx] += s * gR * 0.72;
        }
        break;
      }

      case 'distGuitar': {
        // Heavy Drop-C# Tube-Overdriven Electric Rhythm Guitar (Karplus-Strong -> Tanh Drive -> Cab LP!)
        const period = Math.max(8, Math.round(sampleRate / freq));
        const tailSec = Math.min(ev.dur + 0.35, 1.45);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const ring = new Float32Array(period);
        const nOff = (eIdx * 149) & noiseMask;
        let lpInit = 0;
        for (let k = 0; k < period; k++) {
          const w = noise[(nOff + k) & noiseMask];
          lpInit += 0.62 * (w - lpInit);
          ring[k] = lpInit * 0.85 + Math.sin((k / period) * TAU) * 0.32;
        }
        const amp = vel * 0.145;
        let idxR = 0, cabLp = 0;
        for (let i = 0; i < len; i++) {
          const cur = ring[idxR];
          const next = ring[(idxR + 1) % period];
          ring[idxR] = (cur * 0.55 + next * 0.45) * 0.9965;
          if (++idxR === period) idxR = 0;
          const fadeOut = i > len - 450 ? (len - i) / 450 : 1.0;
          const driven = Math.tanh(cur * 5.2);
          cabLp += 0.38 * (driven - cabLp); // warm 4x12 guitar cabinet rolloff
          const s = cabLp * amp * fadeOut;
          const outIdx = startSample + i;
          dryL[outIdx] += s * gL;
          dryR[outIdx] += s * gR;
          revL[outIdx] += s * gL * 0.36;
          revR[outIdx] += s * gR * 0.36;
        }
        break;
      }

      case 'supersaw': {
        // 5-Voice Detuned Future-Bass Supersaw with 95 BPM Sidechain Ducking!
        const durSec = Math.max(0.25, ev.dur);
        const relSec = 0.25;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.025 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const detunes = [0.988, 0.995, 1.0, 1.005, 1.012];
        const inc = detunes.map((d) => freq * d * tblScale);
        const ph = detunes.map((_, idx) => ((eIdx * 179 + idx * 733) & TABLE_MASK));
        const amp = vel * 0.088;
        let lp = 0;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          // Automatic 95 BPM kick-synced sidechain pumping!
          const beatPhase = (((ev.time + i * invSr) / BEAT_SEC) % 1.0 + 1.0) % 1.0;
          const sidechain = 0.28 + 0.72 * Math.min(1.0, beatPhase * 2.8);

          let sum = 0;
          for (let v = 0; v < 5; v++) {
            sum += TBL_CHOIR_RAW[ph[v] & TABLE_MASK];
            ph[v] += inc[v];
          }
          lp += 0.48 * (sum * 0.2 - lp);
          const s = lp * env * sidechain * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL * 0.85;
          dryR[idx] += s * gR * 0.85;
          revL[idx] += s * gL * 0.76;
          revR[idx] += s * gR * 0.76;
        }
        break;
      }

      case 'sub808': {
        // Punchy Future-Bass / Rock 808 Sub-Bass with transient pitch-drop & warm saturation
        const durSec = Math.max(0.18, ev.dur);
        const relSec = 0.14;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.012 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const amp = vel * 0.32;
        let ph = 0;
        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0 - 0.12 * (i / relStart);
          else env = 0.88 * (1.0 - (i - relStart) / relN);
          const t = i * invSr;
          const f = freq * (1.0 + 0.65 * Math.exp(-t * 36));
          const s = Math.tanh(TBL_BASS[ph & TABLE_MASK] * 1.65) * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          ph += f * tblScale;
        }
        break;
      }

      case 'vocalLead': {
        // Gritty Tenor Synth-Vocal Lead ("Die For You" Hook!) with resonant vocal formants + vibrato
        const durSec = Math.max(0.18, ev.dur);
        const relSec = 0.24;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.022 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const vibInc = (5.6 * TAU) * invSr;
        const f1 = 2 * Math.sin((Math.PI * 680) / sampleRate);
        const f2 = 2 * Math.sin((Math.PI * 1450) / sampleRate);
        const q = 0.28;
        let bp1 = 0, lp1 = 0, bp2 = 0, lp2 = 0;
        let ph1 = 0, ph2 = 512, vibPh = 0;
        const amp = vel * 0.175;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          const t = i * invSr;
          const scoop = 1.0 - 0.022 * Math.exp(-t * 30);
          const vib = Math.sin(vibPh) * clamp((t - 0.10) * 3.5, 0, 1) * 0.009;
          const f = freq * scoop * (1 + vib);

          const raw = Math.tanh((TBL_CHOIR_RAW[ph1 & TABLE_MASK] * 0.65 + TBL_CHOIR_RAW[ph2 & TABLE_MASK] * 0.35) * 1.45);
          lp1 += f1 * bp1; const hp1 = raw - lp1 - q * bp1; bp1 += f1 * hp1;
          lp2 += f2 * bp2; const hp2 = raw - lp2 - q * bp2; bp2 += f2 * hp2;

          const s = (bp1 * 0.58 + bp2 * 0.42 + raw * 0.24) * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.72;
          revR[idx] += s * gR * 0.72;
          ph1 += f * tblScale;
          ph2 += f * 1.003 * tblScale;
          vibPh += vibInc;
        }
        break;
      }

      case 'piano': {
        const regDecay = clamp(2.2 - (ev.midi - 48) * 0.03, 0.65, 2.5);
        const tailSec = Math.min(ev.dur + 0.75, regDecay + 0.35);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.006 * sampleRate));
        const inc1 = freq * tblScale;
        const inc2 = freq * 1.0013 * tblScale;
        const decMain = Math.exp(-3.4 / Math.max(len, 1));
        const decBright = Math.exp(-9.2 / Math.max(len, 1));
        const amp = vel * 0.22;
        const revAmt = 0.58;
        let ph1 = 0, ph2 = 0;
        let envMain = 1.0;
        let envBright = 1.0;
        let hammerLp = 0;
        const nOff = (eIdx * 97) & noiseMask;

        for (let i = 0; i < len; i++) {
          const atk = i < atkN ? i / atkN : 1.0;
          const b = TBL_PIANO_BRIGHT[ph1 & TABLE_MASK] * 0.62 + TBL_PIANO_BRIGHT[ph2 & TABLE_MASK] * 0.38;
          const w = TBL_PIANO_WARM[ph1 & TABLE_MASK] * 0.62 + TBL_PIANO_WARM[ph2 & TABLE_MASK] * 0.38;
          let sample = (w * (1 - envBright) + b * envBright) * envMain * atk * amp;

          // Subtle felt hammer transient during first 15ms
          if (i < 420 && vel > 0.45) {
            hammerLp += 0.35 * (noise[(nOff + i) & noiseMask] - hammerLp);
            sample += hammerLp * (1 - i / 420) * vel * 0.025;
          }

          const idx = startSample + i;
          const sL = sample * gL;
          const sR = sample * gR;
          dryL[idx] += sL;
          dryR[idx] += sR;
          revL[idx] += sL * revAmt;
          revR[idx] += sR * revAmt;

          ph1 += inc1;
          ph2 += inc2;
          envMain *= decMain;
          envBright *= decBright;
        }
        break;
      }

      case 'strings': {
        const relSec = 0.55;
        const durSec = Math.max(0.25, ev.dur);
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(Math.min(0.32, durSec * 0.32) * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const inc1 = freq * 0.9962 * tblScale;
        const inc2 = freq * 1.0038 * tblScale;
        const vibInc = (4.8 * TAU) * invSr;
        const amp = vel * 0.072;
        const revAmt = 0.88;
        let ph1 = (eIdx * 313) & TABLE_MASK;
        let ph2 = (eIdx * 709) & TABLE_MASK;
        let vibPh = eIdx * 0.9;
        let lp = 0;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0;
          else env = 1.0 - (i - relStart) / relN;

          const vib = Math.sin(vibPh) * 0.0022;
          const raw = (TBL_STRINGS[ph1 & TABLE_MASK] + TBL_STRINGS[ph2 & TABLE_MASK]) * 0.5;
          lp += 0.22 * (raw - lp); // silky warm orchestral LP smoothing
          const sample = lp * env * amp;

          const idx = startSample + i;
          const sL = sample * gL;
          const sR = sample * gR;
          dryL[idx] += sL * 0.82;
          dryR[idx] += sR * 0.82;
          revL[idx] += sL * revAmt;
          revR[idx] += sR * revAmt;

          ph1 += inc1 * (1 + vib);
          ph2 += inc2 * (1 - vib);
          vibPh += vibInc;
        }
        break;
      }

      case 'harp': {
        const tailSec = Math.min(ev.dur + 0.65, 1.85);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.004 * sampleRate));
        const inc = freq * tblScale;
        const dec = Math.exp(-4.6 / Math.max(len, 1));
        const decB = Math.exp(-11.0 / Math.max(len, 1));
        const amp = vel * 0.165;
        let ph = 0, env = 1.0, envB = 1.0;

        for (let i = 0; i < len; i++) {
          const atk = i < atkN ? i / atkN : 1.0;
          const s = (TBL_SINE[ph & TABLE_MASK] * (1 - envB) + TBL_HARP[ph & TABLE_MASK] * envB) * env * atk * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.78;
          revR[idx] += s * gR * 0.78;
          ph += inc;
          env *= dec;
          envB *= decB;
        }
        break;
      }

      case 'celesta': {
        const tailSec = Math.min(ev.dur + 0.7, 1.75);
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.003 * sampleRate));
        const inc1 = freq * tblScale;
        const inc2 = freq * 3.003 * tblScale;
        const dec1 = Math.exp(-4.5 / Math.max(len, 1));
        const dec2 = Math.exp(-11.5 / Math.max(len, 1));
        const amp = vel * 0.115;
        let ph1 = 0, ph2 = 0, e1 = 1.0, e2 = 1.0;

        for (let i = 0; i < len; i++) {
          const atk = i < atkN ? i / atkN : 1.0;
          const s = (TBL_SINE[ph1 & TABLE_MASK] * e1 + TBL_SINE[ph2 & TABLE_MASK] * e2 * 0.34) * atk * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.88;
          revR[idx] += s * gR * 0.88;
          ph1 += inc1;
          ph2 += inc2;
          e1 *= dec1;
          e2 *= dec2;
        }
        break;
      }

      case 'bell': {
        // Solemn bronze clocktower tubular bell with authentic metallic partials
        const tailSec = 3.1;
        const len = Math.min(Math.floor(tailSec * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.005 * sampleRate));
        const i1 = freq * tblScale;
        const i2 = freq * 2.0 * tblScale;
        const i3 = freq * 2.756 * tblScale;
        const i4 = freq * 4.07 * tblScale;
        const d1 = Math.exp(-4.0 / len), d2 = Math.exp(-6.2 / len), d3 = Math.exp(-8.5 / len), d4 = Math.exp(-12.0 / len);
        const amp = vel * 0.15;
        let p1 = 0, p2 = 0, p3 = 0, p4 = 0;
        let e1 = 1, e2 = 0.48, e3 = 0.28, e4 = 0.16;

        for (let i = 0; i < len; i++) {
          const atk = i < atkN ? i / atkN : 1.0;
          const s = (
            TBL_SINE[p1 & TABLE_MASK] * e1 +
            TBL_SINE[p2 & TABLE_MASK] * e2 +
            TBL_SINE[p3 & TABLE_MASK] * e3 +
            TBL_SINE[p4 & TABLE_MASK] * e4
          ) * atk * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.95;
          revR[idx] += s * gR * 0.95;
          p1 += i1; p2 += i2; p3 += i3; p4 += i4;
          e1 *= d1; e2 *= d2; e3 *= d3; e4 *= d4;
        }
        break;
      }

      case 'bass': {
        const durSec = Math.max(0.25, ev.dur);
        const relSec = 0.18;
        const len = Math.min(Math.floor((durSec + relSec) * sampleRate), totalSamples - startSample);
        const atkN = Math.max(1, Math.floor(0.024 * sampleRate));
        const relStart = Math.floor(durSec * sampleRate);
        const relN = Math.max(1, len - relStart);
        const inc = freq * tblScale;
        const amp = vel * 0.24;
        let ph = 0, lp = 0;

        for (let i = 0; i < len; i++) {
          let env;
          if (i < atkN) env = i / atkN;
          else if (i < relStart) env = 1.0 - 0.18 * (i / relStart);
          else env = 0.82 * (1.0 - (i - relStart) / relN);

          const raw = TBL_BASS[ph & TABLE_MASK];
          lp += 0.16 * (raw - lp);
          const s = lp * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.16;
          revR[idx] += s * gR * 0.16;
          ph += inc;
        }
        break;
      }

      case 'kick': {
        const len = Math.min(Math.floor(0.28 * sampleRate), totalSamples - startSample);
        const amp = vel * 0.34;
        let ph = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const f = 44 + 88 * Math.exp(-t * 32);
          const env = Math.exp(-t * 14.5) * (i < 80 ? i / 80 : 1);
          const s = TBL_SINE[ph & TABLE_MASK] * env * amp;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          ph += f * tblScale;
        }
        break;
      }

      case 'taiko': {
        const len = Math.min(Math.floor(0.62 * sampleRate), totalSamples - startSample);
        const amp = vel * 0.38;
        const nOff = (eIdx * 173) & noiseMask;
        let ph = 0, lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const f = freq * (0.72 + 0.78 * Math.exp(-t * 22));
          const env = Math.exp(-t * 6.5) * (i < 140 ? i / 140 : 1);
          const body = TBL_BASS[ph & TABLE_MASK] * env * amp;
          let slap = 0;
          if (i < 2100) {
            lp += 0.14 * (noise[(nOff + i) & noiseMask] - lp);
            slap = lp * Math.exp(-t * 36) * vel * 0.24;
          }
          const s = body + slap;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.60;
          revR[idx] += s * gR * 0.60;
          ph += f * tblScale;
        }
        break;
      }

      case 'snare': {
        const len = Math.min(Math.floor(0.19 * sampleRate), totalSamples - startSample);
        const nOff = (eIdx * 233) & noiseMask;
        let ph = 0, prevN = 0, lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const f = 130 + 90 * Math.exp(-t * 45);
          const body = TBL_SINE[ph & TABLE_MASK] * Math.exp(-t * 26) * vel * 0.15;
          const rawN = noise[(nOff + i) & noiseMask];
          // Crisp bandpass-like snare sizzle
          const hp = rawN - prevN * 0.72;
          prevN = rawN;
          lp += 0.42 * (hp - lp);
          const snap = lp * Math.exp(-t * 18) * vel * 0.22;
          const s = body + snap;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.48;
          revR[idx] += s * gR * 0.48;
          ph += f * tblScale;
        }
        break;
      }

      case 'hihat': {
        const len = Math.min(Math.floor(0.065 * sampleRate), totalSamples - startSample);
        const nOff = (eIdx * 401) & noiseMask;
        let prev = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const raw = noise[(nOff + i) & noiseMask];
          const hp = raw - prev * 0.92;
          prev = raw;
          const s = hp * Math.exp(-t * 62) * vel * 0.085;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.18;
          revR[idx] += s * gR * 0.18;
        }
        break;
      }

      case 'woodblock': {
        const len = Math.min(Math.floor(0.075 * sampleRate), totalSamples - startSample);
        let ph = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const f = freq * (1.0 + 0.18 * Math.exp(-t * 120));
          const s = TBL_SINE[ph & TABLE_MASK] * Math.exp(-t * 48) * vel * 0.15;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.36;
          revR[idx] += s * gR * 0.36;
          ph += f * tblScale;
        }
        break;
      }

      case 'cymbal': {
        const len = Math.min(Math.floor(Math.min(ev.dur, 3.6) * sampleRate), totalSamples - startSample);
        const nOff = (eIdx * 521) & noiseMask;
        let prev = 0, lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i * invSr;
          const raw = noise[(nOff + i) & noiseMask];
          const hp = raw - prev * 0.85;
          prev = raw;
          lp += 0.52 * (hp - lp);
          const atk = i < 400 ? i / 400 : 1;
          const s = lp * Math.exp(-t * 1.9) * atk * vel * 0.15;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.85;
          revR[idx] += s * gR * 0.85;
        }
        break;
      }

      case 'riser': {
        const len = Math.min(Math.floor(ev.dur * sampleRate), totalSamples - startSample);
        const nOff = (eIdx * 613) & noiseMask;
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const u = i / Math.max(len, 1);
          const alpha = 0.03 + 0.62 * u * u;
          lp += alpha * (noise[(nOff + i) & noiseMask] - lp);
          const env = Math.pow(u, 2.2) * (u > 0.98 ? (1 - u) / 0.02 : 1);
          const s = lp * env * vel * 0.22;
          const idx = startSample + i;
          dryL[idx] += s * gL;
          dryR[idx] += s * gR;
          revL[idx] += s * gL * 0.72;
          revR[idx] += s * gR * 0.72;
        }
        break;
      }
    }
  }

  // Apply lush Schroeder Stereo Concert-Hall Reverb
  applyStereoHallReverb(revL, revR, dryL, dryR, sampleRate, 0.36);

  // Warm soft-knee mastering limiter (tanh) + normalization for rich studio punch!
  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const aL = Math.abs(dryL[i]);
    const aR = Math.abs(dryR[i]);
    if (aL > peak) peak = aL;
    if (aR > peak) peak = aR;
  }
  const drive = peak > 0.01 ? clamp(1.18 / peak, 0.65, 1.85) : 1.0;
  for (let i = 0; i < totalSamples; i++) {
    dryL[i] = Math.tanh(dryL[i] * drive) * 0.92;
    dryR[i] = Math.tanh(dryR[i] * drive) * 0.92;
  }

  return { left: dryL, right: dryR, sampleRate, duration: totalSamples / sampleRate };
}

// =========================================================================
// REAL-TIME PLAYBACK, CLOCK & LOW-LATENCY SFX ENGINE
// =========================================================================

export class MusicAudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.analyser = null;
    this.freqData = null;

    // Multi-source music backend: 'youtube' (official original track default) | 'local' | 'synth'
    this.audioMode = 'youtube';
    this.ytPlayer = null;
    this.ytReady = false;
    this.ytSourceKind = 'studio';
    this.ytBaseOffsetSec = 0;
    this._ytState = -1;
    this._ytSmoothTime = 0;
    this._ytLastPerfMs = 0;
    this._ytLastRawTime = -1;
    this._ytTriedFallback = false;
    this._onAudioStateChange = null;

    this.songBuffer = null;
    this.customAudioName = null;
    this.audioOffsetSec = 0;
    this.isRendering = false;
    this.renderPromise = null;

    this.source = null;
    this.isPlaying = false;
    this.isPaused = false;
    this.startCtxTime = 0;
    this.startOffset = 0;
    this.pausedAt = 0;
    this.volume = 0.85;
    this.muted = false;

    this._noiseBuffer = null;
  }

  _notifyAudioState(info) {
    if (this._onAudioStateChange) this._onAudioStateChange(info);
  }

  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.volume;

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = 0.92;

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = 0.72;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

      this.musicGain.connect(this.analyser);
      this.analyser.connect(this.masterGain);
      this.sfxGain.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);

      this._noiseBuffer = this._createNoiseBuffer(this.ctx, 1.0);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  async initOriginalAudio(containerId, onAudioStateChange = null) {
    this._onAudioStateChange = onAudioStateChange;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    this._notifyAudioState({ mode: 'loading', label: '正在连接原版音频《Die For You》…', source: 'youtube' });

    // 1. Auto-detect optional local original audio drop-in (./assets/die-for-you.mp3/wav/m4a)
    for (const candidate of ['./assets/die-for-you.mp3', './assets/die-for-you.wav', './assets/die-for-you.m4a']) {
      try {
        const res = await fetch(candidate, { method: 'HEAD' });
        if (res.ok) {
          const full = await fetch(candidate);
          const arr = await full.arrayBuffer();
          const ctx = this.ensureContext();
          this.songBuffer = await ctx.decodeAudioData(arr);
          this.audioMode = 'local';
          this.customAudioName = candidate.split('/').pop();
          this.renderPromise = Promise.resolve(this.songBuffer);
          this._notifyAudioState({ mode: 'local', label: `原版音频：${this.customAudioName}`, source: 'local' });
          return;
        }
      } catch (_) {}
    }

    // 2. Load official YouTube IFrame Player API for Grabbitz × VALORANT "Die For You"
    try {
      await new Promise((resolve, reject) => {
        if (window.YT && window.YT.Player) { resolve(); return; }
        const timeout = setTimeout(() => reject(new Error('YT IFrame API load timeout')), 5500);
        const prevReady = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
          clearTimeout(timeout);
          if (prevReady) prevReady();
          resolve();
        };
        if (!document.querySelector('script[data-yt-api]')) {
          const tag = document.createElement('script');
          tag.src = 'https://www.youtube.com/iframe_api';
          tag.async = true;
          tag.dataset.ytApi = '1';
          tag.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('YT script failed to load'));
          };
          document.head.appendChild(tag);
        }
      });

      const el = document.getElementById(containerId);
      if (!el) throw new Error('Missing YT container');

      this.ytPlayer = new window.YT.Player(containerId, {
        videoId: YT_STUDIO_ID,
        width: '224',
        height: '126',
        playerVars: {
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          controls: 1,
          origin: window.location.origin,
        },
        events: {
          onReady: () => {
            this.ytReady = true;
            if (this.audioMode === 'youtube') {
              try {
                this.ytPlayer.setVolume(Math.round(this.volume * 100));
                if (this.muted) this.ytPlayer.mute(); else this.ytPlayer.unMute();
              } catch (_) {}
              const srcName = this.ytSourceKind === 'studio' ? '官方原声版' : '官方 MV 原声';
              this._notifyAudioState({ mode: 'youtube', ready: true, label: `原版音频就绪 · ${srcName}`, source: this.ytSourceKind });
            }
          },
          onStateChange: (ev) => {
            this._ytState = ev.data;
            if (ev.data === 1 && this.audioMode === 'youtube') {
              this._ytLastPerfMs = performance.now();
            }
          },
          onError: () => {
            if (!this._ytTriedFallback && this.ytPlayer && this.audioMode === 'youtube') {
              this._ytTriedFallback = true;
              this.ytSourceKind = 'mv';
              this.ytBaseOffsetSec = 23.8;
              try {
                this.ytPlayer.cueVideoById({ videoId: YT_MV_ID, startSeconds: 23.8 });
                this._notifyAudioState({ mode: 'youtube', ready: true, label: '已切换至官方 MV 原版音频', source: 'mv' });
                return;
              } catch (_) {}
            }
            // Fallback cleanly to offline synth if YouTube embed blocked
            this.audioMode = 'synth';
            this.ytReady = false;
            this._notifyAudioState({ mode: 'synth', label: 'YouTube 不可达，已切换内置 95 BPM 伴奏（可导入本地 MP3）', source: 'synth' });
          },
        },
      });
    } catch (_) {
      this.audioMode = 'synth';
      this.ytReady = false;
      this._notifyAudioState({ mode: 'synth', label: '离线模式：内置 95 BPM 伴奏（支持导入原曲 MP3/WAV）', source: 'synth' });
    }
  }

  switchYouTubeSource(kind) {
    if (!this.ytPlayer || !this.ytReady) return;
    this.ytSourceKind = kind === 'mv' ? 'mv' : 'studio';
    this.ytBaseOffsetSec = this.ytSourceKind === 'mv' ? 23.8 : 0.0;
    const vid = this.ytSourceKind === 'mv' ? YT_MV_ID : YT_STUDIO_ID;
    const targetSec = Math.max(0, this.getSongTime() + this.ytBaseOffsetSec + this.audioOffsetSec);
    if (this.isPlaying && this.audioMode === 'youtube') {
      this.ytPlayer.loadVideoById({ videoId: vid, startSeconds: targetSec });
    } else {
      this.ytPlayer.cueVideoById({ videoId: vid, startSeconds: targetSec });
    }
    this._notifyAudioState({
      mode: 'youtube',
      ready: true,
      label: this.ytSourceKind === 'studio' ? '原版音频 · 官方纯享版 (Studio)' : '原版音频 · 官方 MV 版',
      source: this.ytSourceKind,
    });
  }

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
    if (this.ytPlayer && this.ytReady) {
      try { this.ytPlayer.setVolume(Math.round(this.volume * 100)); } catch (_) {}
    }
  }

  setMuted(m) {
    this.muted = !!m;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
    if (this.ytPlayer && this.ytReady) {
      try {
        if (this.muted) this.ytPlayer.mute();
        else this.ytPlayer.unMute();
      } catch (_) {}
    }
  }

  _createNoiseBuffer(ctx, durationSec) {
    const sampleRate = ctx.sampleRate;
    const len = Math.floor(sampleRate * durationSec);
    const buf = ctx.createBuffer(2, len, sampleRate);
    const rng = createRng(90210);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) data[i] = rng() * 2 - 1;
    }
    return buf;
  }

  // Synthesize full "Die For You" stereo soundtrack via Pure-JS DSP Synthesizer (offline fallback)
  async renderSoundtrack(onStatus = null) {
    if (this.songBuffer) return this.songBuffer;
    if (this.renderPromise) return this.renderPromise;

    this.isRendering = true;
    this.renderPromise = (async () => {
      const ctx = this.ensureContext();
      if (onStatus) onStatus('正在准备《Die For You》伴奏音轨…');
      await new Promise((r) => setTimeout(r, 16));

      const pcm = synthesizeScoreToStereoPCM(28000);
      const buf = ctx.createBuffer(2, pcm.left.length, pcm.sampleRate);
      buf.copyToChannel(pcm.left, 0);
      buf.copyToChannel(pcm.right, 1);

      this.songBuffer = buf;
      this.isRendering = false;
      if (onStatus) onStatus('音轨准备就绪');
      return buf;
    })();

    return this.renderPromise;
  }

  // Allow player to load their own local "Die For You" MP3/WAV/OGG directly!
  async loadCustomAudioFile(file) {
    const ctx = this.ensureContext();
    const arrayBuf = await file.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf);
    if (this.ytPlayer && this.ytReady) {
      try { this.ytPlayer.pauseVideo(); } catch (_) {}
    }
    this.audioMode = 'local';
    this.songBuffer = decoded;
    this.customAudioName = file.name;
    this.renderPromise = Promise.resolve(decoded);
    this._notifyAudioState({ mode: 'local', label: `本地原曲：${file.name}`, source: 'local' });
    return { name: file.name, duration: decoded.duration };
  }

  clearCustomAudio() {
    this.songBuffer = null;
    this.customAudioName = null;
    this.renderPromise = null;
    if (this.ytPlayer && this.ytReady) {
      this.audioMode = 'youtube';
      this._notifyAudioState({ mode: 'youtube', ready: true, label: '已切回官方原版音频', source: this.ytSourceKind });
    } else {
      this.audioMode = 'synth';
    }
  }

  isBuffering() {
    return this.audioMode === 'youtube' && this.isPlaying && this._ytState === 3;
  }

  playFrom(offsetSeconds = 0) {
    const ctx = this.ensureContext();
    this.stop();

    const songOffset = Math.max(0, offsetSeconds);

    if (this.audioMode === 'youtube' && this.ytPlayer && this.ytReady) {
      const ytTarget = Math.max(0, songOffset + this.ytBaseOffsetSec + this.audioOffsetSec);
      this._ytSmoothTime = songOffset;
      this._ytLastPerfMs = performance.now();
      this._ytLastRawTime = -1;
      this.pausedAt = songOffset;
      this.isPlaying = true;
      this.isPaused = false;
      try {
        this.ytPlayer.setVolume(Math.round(this.volume * 100));
        if (this.muted) this.ytPlayer.mute(); else this.ytPlayer.unMute();
        this.ytPlayer.seekTo(ytTarget, true);
        this.ytPlayer.playVideo();
        this._ytState = this.ytPlayer.getPlayerState ? this.ytPlayer.getPlayerState() : 3;
      } catch (_) {}
      return;
    }

    if (!this.songBuffer) return;
    const applyOffset = this.audioMode === 'local';
    const bufOffset = clamp(songOffset + (applyOffset ? this.audioOffsetSec : 0), 0, Math.max(0, this.songBuffer.duration - 0.1));
    const src = ctx.createBufferSource();
    src.buffer = this.songBuffer;
    src.connect(this.musicGain);

    const now = ctx.currentTime;
    this.musicGain.gain.cancelScheduledValues(now);
    this.musicGain.gain.setValueAtTime(0.001, now);
    this.musicGain.gain.linearRampToValueAtTime(0.92, now + 0.025);

    src.start(now, bufOffset);
    this.source = src;
    this.startCtxTime = now;
    this.startOffset = songOffset;
    this.pausedAt = songOffset;
    this.isPlaying = true;
    this.isPaused = false;
  }

  pause() {
    if (!this.isPlaying || this.isPaused) return;
    this.pausedAt = this.getSongTime();
    if (this.audioMode === 'youtube' && this.ytPlayer && this.ytReady) {
      try { this.ytPlayer.pauseVideo(); } catch (_) {}
    } else if (this.source) {
      try { this.source.stop(); } catch (_) {}
      this.source.disconnect();
      this.source = null;
    }
    this.isPlaying = false;
    this.isPaused = true;
  }

  resume() {
    if (!this.isPaused) return;
    this.playFrom(this.pausedAt);
  }

  stop(fadeOutSec = 0) {
    if (this.audioMode === 'youtube' && this.ytPlayer && this.ytReady) {
      try { this.ytPlayer.pauseVideo(); } catch (_) {}
    }
    if (this.source) {
      const src = this.source;
      this.source = null;
      if (fadeOutSec > 0 && this.ctx) {
        const now = this.ctx.currentTime;
        this.musicGain.gain.cancelScheduledValues(now);
        this.musicGain.gain.setValueAtTime(this.musicGain.gain.value, now);
        this.musicGain.gain.linearRampToValueAtTime(0.001, now + fadeOutSec);
        try { src.stop(now + fadeOutSec + 0.02); } catch (_) {}
      } else {
        try { src.stop(); } catch (_) {}
        try { src.disconnect(); } catch (_) {}
      }
    }
    this.isPlaying = false;
    this.isPaused = false;
  }

  getSongTime() {
    if (this.audioMode === 'youtube' && this.ytPlayer && this.ytReady) {
      if (!this.isPlaying || this.isPaused) return this.pausedAt;
      const now = performance.now();
      let ytState = this._ytState;
      let rawYt = this._ytLastRawTime;
      try {
        if (this.ytPlayer.getPlayerState) ytState = this.ytPlayer.getPlayerState();
        if (this.ytPlayer.getCurrentTime) rawYt = this.ytPlayer.getCurrentTime();
      } catch (_) {}
      this._ytState = ytState;

      if (ytState !== 1) {
        this._ytLastPerfMs = now;
        return this._ytSmoothTime;
      }

      const dtPerf = clamp((now - this._ytLastPerfMs) * 0.001, 0, 0.06);
      this._ytLastPerfMs = now;
      this._ytSmoothTime += dtPerf;

      if (rawYt !== this._ytLastRawTime && Number.isFinite(rawYt)) {
        this._ytLastRawTime = rawYt;
        const ytSongT = Math.max(0, rawYt - this.ytBaseOffsetSec - this.audioOffsetSec);
        const err = ytSongT - this._ytSmoothTime;
        if (Math.abs(err) > 0.55) {
          this._ytSmoothTime = ytSongT;
        } else {
          this._ytSmoothTime = Math.max(this._ytSmoothTime, this._ytSmoothTime + err * 0.22);
        }
      }
      return this._ytSmoothTime;
    }

    if (!this.isPlaying || !this.ctx) return this.pausedAt;
    return this.startOffset + (this.ctx.currentTime - this.startCtxTime);
  }

  getAudioEnergy() {
    if (this.audioMode === 'youtube') {
      if (!this.isPlaying || this.isPaused) return 0;
      const beat = this.getSongTime() / BEAT_SEC;
      const frac = beat - Math.floor(beat);
      const beatEnv = Math.exp(-frac * 3.8);
      const chorusBoost = (beat >= 74 && beat < 130) || beat >= 235 ? 0.88 : 0.56;
      return clamp(0.18 + beatEnv * chorusBoost * 0.72, 0, 1);
    }
    if (!this.analyser || !this.isPlaying || !this.freqData) return 0;
    this.analyser.getByteFrequencyData(this.freqData);
    let bass = 0;
    for (let i = 1; i < 12; i++) bass += this.freqData[i];
    return clamp(bass / (11 * 210), 0, 1);
  }

  // ==================== LOW-LATENCY INTERACTIVE SFX ====================

  playTurnSfx(actId = 1) {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    const baseFreq = actId === 4 ? 880 : actId === 3 ? 420 : 580;
    o.type = actId === 4 ? 'sine' : 'triangle';
    o.frequency.setValueAtTime(baseFreq, now);
    o.frequency.exponentialRampToValueAtTime(baseFreq * 0.55, now + 0.038);
    g.gain.setValueAtTime(0.075, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
    o.connect(g);
    g.connect(this.sfxGain);
    o.start(now);
    o.stop(now + 0.05);
  }

  playJumpSfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(340, now);
    o.frequency.exponentialRampToValueAtTime(920, now + 0.24);
    g.gain.setValueAtTime(0.14, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    o.connect(g);
    g.connect(this.sfxGain);
    o.start(now);
    o.stop(now + 0.30);
  }

  playLandSfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(160, now);
    o.frequency.exponentialRampToValueAtTime(52, now + 0.11);
    g.gain.setValueAtTime(0.18, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
    o.connect(g);
    g.connect(this.sfxGain);
    o.start(now);
    o.stop(now + 0.14);
  }

  playDiamondSfx(index = 0) {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const notes = [74, 76, 78, 81, 83, 86, 88, 90, 93, 98];
    const m = notes[index % notes.length];
    [m, m + 12].forEach((n, idx) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(midiToFreq(n), now + idx * 0.035);
      g.gain.setValueAtTime(0.0001, now + idx * 0.035);
      g.gain.linearRampToValueAtTime(idx === 0 ? 0.16 : 0.10, now + idx * 0.035 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.035 + 0.45);
      o.connect(g);
      g.connect(this.sfxGain);
      o.start(now + idx * 0.035);
      o.stop(now + idx * 0.035 + 0.48);
    });
  }

  playCrownSfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const chord = [74, 78, 81, 86];
    chord.forEach((n, idx) => {
      const t0 = now + idx * 0.055;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(midiToFreq(n), t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.16, t0 + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.8);
      o.connect(g);
      g.connect(this.sfxGain);
      o.start(t0);
      o.stop(t0 + 0.85);
    });
  }

  playCheckpointSfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    [62, 69, 74, 78].forEach((n, idx) => {
      const t0 = now + idx * 0.04;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(midiToFreq(n), t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.13, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.9);
      o.connect(g);
      g.connect(this.sfxGain);
      o.start(t0);
      o.stop(t0 + 0.95);
    });
  }

  playCrashSfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    if (this._noiseBuffer) {
      const ns = ctx.createBufferSource();
      ns.buffer = this._noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1600, now);
      bp.frequency.exponentialRampToValueAtTime(320, now + 0.35);
      bp.Q.value = 0.7;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.32, now);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.42);
      ns.connect(bp); bp.connect(g); g.connect(this.sfxGain);
      ns.start(now, 0, 0.45);
    }
    const o = ctx.createOscillator();
    const og = ctx.createGain();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(140, now);
    o.frequency.exponentialRampToValueAtTime(36, now + 0.28);
    og.gain.setValueAtTime(0.24, now);
    og.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
    o.connect(og); og.connect(this.sfxGain);
    o.start(now); o.stop(now + 0.34);
  }

  playVictorySfx() {
    if (this.muted || !this.ctx) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const chord = [62, 66, 69, 74, 78, 81, 86];
    chord.forEach((n, i) => {
      const t0 = now + i * 0.065;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(midiToFreq(n), t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.14, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.8);
      o.connect(g);
      g.connect(this.sfxGain);
      o.start(t0);
      o.stop(t0 + 1.85);
    });
  }
}
