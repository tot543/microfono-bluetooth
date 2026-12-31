/* Micrófono BT — anti-eco del parlante.
   La app sabe exactamente qué envía al parlante. Con esa referencia aprende
   cómo vuelve ese sonido al micrófono (retardo Bluetooth incluido) y lo resta
   antes de reenviarlo, para que la voz no dé vueltas en bucle.

   1. Filtro adaptativo de Kalman por particiones en frecuencia (cubre ~0,5 s).
   2. Supresor: atenúa lo que quede cuando solo se oye el parlante.
   3. Desplazamiento de 5 Hz: separa voz y retorno, y dificulta el chillido.
   4. Guardia: si el nivel queda alto sin pausas (acople), baja la salida.
   No añade bloques de retardo: trabaja sobre los 128 fotogramas de cada ciclo. */

const B = 128;
const N = 256;
const TAIL_S = 0.5;
const TOP_HZ = 9000;
const SHIFT_HZ = 5;
const A2 = 0.99995;          // el eco cambia despacio (mover el iPhone, reloj del Bluetooth)
const CONSTRAIN_PER_BLOCK = 4;

const COS = new Float64Array(N / 2);
const SIN = new Float64Array(N / 2);
for (let i = 0; i < N / 2; i++) {
  COS[i] = Math.cos((2 * Math.PI * i) / N);
  SIN[i] = Math.sin((2 * Math.PI * i) / N);
}

function fft(re, im, inverse) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1;
    const step = N / len;
    for (let i = 0; i < N; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = inverse ? SIN[k * step] : -SIN[k * step];
        const a = i + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}

// Pasabajos Butterworth de 2.º orden.
class LowPass {
  constructor(freq, q) {
    const w = (2 * Math.PI * freq) / sampleRate;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = (1 - Math.cos(w)) / 2 / a0;
    this.a1 = (-2 * Math.cos(w)) / a0;
    this.a2 = (1 - alpha) / a0;
    this.z1 = 0; this.z2 = 0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = 2 * this.b0 * x - this.a1 * y + this.z2;
    this.z2 = this.b0 * x - this.a2 * y;
    return y;
  }
}

// Cadena de pasatodos: dos cadenas dan un par en cuadratura (Hilbert, sin bloque de retardo).
class AllPassChain {
  constructor(coefs) {
    this.c = coefs.map((v) => v * v);
    this.s = coefs.map(() => new Float64Array(4));
  }
  run(x) {
    for (let i = 0; i < this.c.length; i++) {
      const s = this.s[i];
      const y = this.c[i] * (x + s[3]) - s[1];
      s[1] = s[0]; s[0] = x; s[3] = s[2]; s[2] = y;
      x = y;
    }
    return x;
  }
}

class AntiFeedbackProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'gain', defaultValue: 1, minValue: 0, maxValue: 8, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    this.parts = Math.ceil((TAIL_S * sampleRate) / B);
    this.bins = Math.min(N / 2, Math.ceil((TOP_HZ * N) / sampleRate) + 1);
    const size = this.parts * this.bins;
    this.Xr = new Float32Array(size); this.Xi = new Float32Array(size);
    this.Wr = new Float32Array(size); this.Wi = new Float32Array(size);
    this.P = new Float32Array(size).fill(0.01);
    this.psd = new Float64Array(this.bins).fill(1e-4);
    this.head = 0;
    this.constrainAt = 0;
    this.ref = new Float64Array(N);
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.Er = new Float64Array(N); this.Ei = new Float64Array(N);
    this.x = new Float64Array(B); this.e = new Float64Array(B);
    this.lpIn = [new LowPass(7500, 0.541), new LowPass(7500, 1.307)];
    this.apI = new AllPassChain([0.6923878, 0.9360654322959, 0.9882295226860, 0.9987488452737]);
    this.apQ = new AllPassChain([0.4021921162426, 0.8561710882420, 0.9722909545651, 0.9952884791278]);
    this.delayed = 0;
    this.phase = 0;
    this.powE = 0; this.powY = 0;
    this.gate = 1;
    this.limit = 1;
    this.guard = 1;
    this.loudBlocks = 0;
    this.level = 0;
    this.frozen = false;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'freeze') this.frozen = msg.value === true;
    };
  }

  // Resta el eco estimado: x (micrófono) → e (voz limpia).
  cancel() {
    const { parts, bins, Xr, Xi, Wr, Wi, P, re, im, Er, Ei, x, e } = this;

    // Espectro de lo último enviado al parlante.
    re.set(this.ref); im.fill(0);
    fft(re, im, false);
    this.head = (this.head + parts - 1) % parts;
    const h = this.head * bins;
    for (let k = 0; k < bins; k++) { Xr[h + k] = re[k]; Xi[h + k] = im[k]; }

    re.fill(0); im.fill(0);
    for (let p = 0; p < parts; p++) {
      const a = ((this.head + p) % parts) * bins;
      const w = p * bins;
      for (let k = 0; k < bins; k++) {
        re[k] += Xr[a + k] * Wr[w + k] - Xi[a + k] * Wi[w + k];
        im[k] += Xr[a + k] * Wi[w + k] + Xi[a + k] * Wr[w + k];
      }
    }
    im[0] = 0;
    for (let k = 1; k < bins; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    fft(re, im, true);

    let sumX = 0; let sumE = 0; let sumY = 0;
    for (let i = 0; i < B; i++) {
      const y = re[B + i];
      e[i] = x[i] - y;
      sumX += x[i] * x[i]; sumE += e[i] * e[i]; sumY += y * y;
    }
    // Si la resta empeora claramente la señal, el modelo está mal: se olvida en parte.
    if (sumE > 4 * sumX + 1e-7) {
      for (let i = 0; i < Wr.length; i++) { Wr[i] *= 0.7; Wi[i] *= 0.7; }
      e.set(x);
      sumE = sumX;
    }
    this.powE += 0.12 * (sumE / B - this.powE);
    // El eco estimado sube al instante y cae en ~60 ms (reverberación de la sala).
    this.powY = Math.max(sumY / B, this.powY * 0.956);

    if (this.frozen || sumX < 1e-10) return;

    Er.fill(0); Ei.fill(0);
    for (let i = 0; i < B; i++) Er[B + i] = e[i];
    fft(Er, Ei, false);

    // Ganancia de Kalman: aprende rápido con eco solo y casi nada mientras hablas.
    for (let k = 0; k < bins; k++) {
      const pe = Er[k] * Er[k] + Ei[k] * Ei[k];
      this.psd[k] += (pe > this.psd[k] ? 0.3 : 0.06) * (pe - this.psd[k]);
      re[k] = 2 * this.psd[k] + 1e-7;
    }
    for (let p = 0; p < parts; p++) {
      const a = ((this.head + p) % parts) * bins;
      const w = p * bins;
      for (let k = 0; k < bins; k++) {
        re[k] += (Xr[a + k] * Xr[a + k] + Xi[a + k] * Xi[a + k]) * P[w + k];
      }
    }
    for (let p = 0; p < parts; p++) {
      const a = ((this.head + p) % parts) * bins;
      const w = p * bins;
      for (let k = 0; k < bins; k++) {
        const xr = Xr[a + k]; const xi = Xi[a + k];
        const mu = P[w + k] / re[k];
        Wr[w + k] += mu * (xr * Er[k] + xi * Ei[k]);
        Wi[w + k] += mu * (xr * Ei[k] - xi * Er[k]);
        const w2 = Wr[w + k] * Wr[w + k] + Wi[w + k] * Wi[w + k];
        P[w + k] = A2 * (1 - 0.5 * mu * (xr * xr + xi * xi)) * P[w + k] + (1 - A2) * w2 + 1e-9;
      }
    }

    // Mantiene cada partición como convolución lineal (por turnos, para repartir el coste).
    for (let n = 0; n < CONSTRAIN_PER_BLOCK; n++) {
      const w = this.constrainAt * bins;
      this.constrainAt = (this.constrainAt + 1) % parts;
      re.fill(0); im.fill(0);
      for (let k = 0; k < bins; k++) { re[k] = Wr[w + k]; im[k] = Wi[w + k]; }
      im[0] = 0;
      for (let k = 1; k < bins; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      fft(re, im, true);
      for (let i = B; i < N; i++) re[i] = 0;
      im.fill(0);
      fft(re, im, false);
      for (let k = 0; k < bins; k++) { Wr[w + k] = re[k]; Wi[w + k] = im[k]; }
    }
  }

  updateGuard(rms) {
    // El habla tiene pausas entre sílabas; un acople se mantiene alto sin bajar.
    this.level = rms > this.level ? rms : this.level * 0.97 + rms * 0.03;
    if (rms > 0.16 && rms > this.level * 0.6) this.loudBlocks++;
    else this.loudBlocks = Math.max(0, this.loudBlocks - 6);
    const blocksPerSecond = sampleRate / B;
    if (this.loudBlocks > 0.45 * blocksPerSecond) {
      this.guard = Math.max(0.1, this.guard * 0.6);
      this.loudBlocks = 0;
      this.port.postMessage({ type: 'howl' });
    } else {
      this.guard = Math.min(1, this.guard * (1 + 0.25 / blocksPerSecond));
    }
  }

  process(inputs, outputs, parameters) {
    const out = outputs[0][0];
    if (!out) return true;
    const input = inputs[0] && inputs[0][0];
    const gain = parameters.gain[0];

    for (let i = 0; i < B; i++) {
      const v = input ? input[i] : 0;
      this.x[i] = this.lpIn[1].run(this.lpIn[0].run(v));
    }
    this.cancel();

    // Cuando lo que queda es comparable al eco que esperábamos, es eco: se atenúa.
    const target = Math.min(1, Math.max(0.03, 1.25 - (0.5 * this.powY) / (this.powE + 1e-9)));
    const prevGate = this.gate;
    this.gate += (target > this.gate ? 0.35 : 0.12) * (target - this.gate);

    let sum = 0;
    const inc = (2 * Math.PI * SHIFT_HZ) / sampleRate;
    for (let i = 0; i < B; i++) {
      const g = prevGate + ((this.gate - prevGate) * (i + 1)) / B;
      const v = this.e[i];
      const a = this.delayed;
      this.delayed = this.apI.run(v);
      const b = this.apQ.run(v);
      this.phase += inc;
      if (this.phase > Math.PI) this.phase -= 2 * Math.PI;
      let y = (a * Math.cos(this.phase) + b * Math.sin(this.phase)) * g * gain * this.guard;
      // Limitador sin anticipación.
      const mag = Math.abs(y) * this.limit;
      if (mag > 0.7) this.limit *= 0.7 / mag;
      else this.limit += (1 - this.limit) * 0.0002;
      y *= this.limit;
      out[i] = y;
      sum += y * y;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);

    this.ref.copyWithin(0, B);
    for (let i = 0; i < B; i++) this.ref[B + i] = out[i];
    this.updateGuard(Math.sqrt(sum / B));
    return true;
  }
}

registerProcessor('anti-feedback', AntiFeedbackProcessor);
