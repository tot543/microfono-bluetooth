// Prueba del anti-eco sin micrófono: voz sintética + parlante simulado en bucle cerrado.
// Uso: node tools/test-antifeedback.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SR = 48000; const B = 128;
let Proc;
vm.runInNewContext(readFileSync(new URL('../js/antifeedback-worklet.js', import.meta.url), 'utf8'), {
  sampleRate: SR, Math, Float32Array, Float64Array,
  AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } },
  registerProcessor: (_, c) => { Proc = c; },
});

let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// Frases de 2,4 s con sílabas y formantes cambiantes, y 1,6 s de silencio.
function makeVoice(seconds) {
  const out = new Float64Array(seconds * SR);
  let ph = 0; let st = []; let f0 = 120; let sylEnd = 0; let voiced = true; let sylLen = 1; let peak = 0;
  for (let n = 0; n < out.length; n++) {
    if (n >= sylEnd) {
      sylLen = Math.floor((0.12 + 0.14 * rnd()) * SR); sylEnd = n + sylLen;
      f0 = 95 + 70 * rnd(); voiced = rnd() > 0.2;
      st = [300 + 500 * rnd(), 900 + 1300 * rnd(), 2400 + 700 * rnd()].map((f) => {
        const r = Math.exp((-Math.PI * 110) / SR);
        return { a1: 2 * r * Math.cos((2 * Math.PI * f) / SR), a2: -r * r, y1: 0, y2: 0 };
      });
    }
    ph += f0 / SR;
    let src = 0;
    if (ph >= 1) { ph -= 1; if (voiced) src = 1; }
    if (!voiced) src = (rnd() - 0.5) * 0.1;
    let v = 0;
    for (const s of st) { const y = src + s.a1 * s.y1 + s.a2 * s.y2; s.y2 = s.y1; s.y1 = y; v += y; }
    const env = Math.sin(Math.PI * (1 - (sylEnd - n) / sylLen));
    out[n] = (n / SR) % 4 < 2.4 ? v * env : 0;
    peak = Math.max(peak, Math.abs(out[n]));
  }
  for (let n = 0; n < out.length; n++) out[n] *= 0.35 / peak;
  return out;
}

function run({ enabled, loop, delayMs, moveAt, gain = 1, seconds = 40 }) {
  seed = 7;
  const voice = makeVoice(seconds);
  const room = (() => {
    const len = Math.floor(0.12 * SR); const h = [];
    let e = 0;
    for (let i = 0; i < len; i += 37) { const v = (i ? (rnd() - 0.5) * 0.5 : 1) * Math.exp(-i / (0.03 * SR)); h.push([i, v]); e += v * v; }
    return h.map(([i, v]) => [i, v / Math.sqrt(e)]);
  })();
  const p = new Proc();
  const spk = new Float64Array(voice.length + SR);
  const inp = new Float32Array(B); const out = new Float32Array(B);
  let t = 0; let worst = 0;
  for (let n = 0; n + B <= voice.length; n += B) {
    const d = Math.floor(((moveAt && n / SR > moveAt ? delayMs + 25 : delayMs) / 1000) * SR);
    for (let i = 0; i < B; i++) {
      let echo = 0;
      for (const [k, v] of room) { const j = n + i - d - k; if (j >= 0) echo += spk[j] * v; }
      inp[i] = voice[n + i] + loop * echo + (rnd() - 0.5) * 0.0006;
    }
    const t0 = performance.now();
    if (enabled) p.process([[inp]], [[out]], { gain: [gain] });
    else for (let i = 0; i < B; i++) out[i] = Math.max(-1, Math.min(1, inp[i] * gain));
    const dt = performance.now() - t0; t += dt; worst = Math.max(worst, dt);
    for (let i = 0; i < B; i++) spk[n + i] = out[i];
  }
  const rmsDb = (from, to, phaseA, phaseB, sig) => {
    let s = 0; let c = 0;
    for (let n = from * SR; n < to * SR; n++) { const q = (n / SR) % 4; if (q >= phaseA && q < phaseB) { s += sig[n] ** 2; c++; } }
    return 10 * Math.log10(s / c + 1e-12);
  };
  // Correlación de la envolvente (tramos de 20 ms) entre la voz original y la que sale.
  const envCorr = (from, to) => {
    const a = []; const b = [];
    for (let n = from * SR; n + 960 < to * SR; n += 960) {
      if ((n / SR) % 4 >= 2.4) continue;
      let u = 0; let v = 0;
      for (let i = 0; i < 960; i++) { u += voice[n + i] ** 2; v += spk[n + i] ** 2; }
      a.push(Math.sqrt(u)); b.push(Math.sqrt(v));
    }
    const m = (z) => z.reduce((x, y) => x + y, 0) / z.length;
    const ma = m(a); const mb = m(b); let ab = 0; let aa = 0; let bb = 0;
    a.forEach((x, i) => { ab += (x - ma) * (b[i] - mb); aa += (x - ma) ** 2; bb += (b[i] - mb) ** 2; });
    return ab / Math.sqrt(aa * bb);
  };
  const late = [Math.floor(seconds / 2), seconds];
  const speech = rmsDb(...late, 0.2, 2.4, spk) - rmsDb(...late, 0.2, 2.4, voice);
  return {
    'eco primeros 4 s (dB)': +(rmsDb(0, 4, 2.45, 3.6, spk) - rmsDb(0, 4, 0.2, 2.4, spk)).toFixed(1),
    'eco después (dB)': +(rmsDb(...late, 2.45, 3.6, spk) - rmsDb(...late, 0.2, 2.4, spk)).toFixed(1),
    'voz: cambio de nivel (dB)': +speech.toFixed(1),
    'fidelidad de la voz (0-1)': +envCorr(...late).toFixed(3),
    'CPU %': +((t / (seconds * 1000)) * 100).toFixed(1),
  };
}

const cases = [
  ['sin parlante cerca', { loop: 0, delayMs: 200 }],
  ['bucle -12 dB, 200 ms', { loop: 0.25, delayMs: 200 }],
  ['bucle -6 dB, 200 ms', { loop: 0.5, delayMs: 200 }],
  ['bucle -6 dB, 320 ms', { loop: 0.5, delayMs: 320 }],
  ['bucle -2 dB, 200 ms', { loop: 0.8, delayMs: 200 }],
  ['bucle +2 dB (chillaba)', { loop: 1.25, delayMs: 200 }],
  ['se mueve a los 20 s', { loop: 0.5, delayMs: 200, moveAt: 20 }],
];
const table = {};
for (const [name, o] of cases) {
  table[`${name} · ANTES`] = run({ ...o, enabled: false });
  table[`${name} · AHORA`] = run({ ...o, enabled: true });
}
console.table(table);
