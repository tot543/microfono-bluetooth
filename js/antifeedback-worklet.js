/* Micrófono BT — anti-eco del parlante.
   La app sabe exactamente qué envía al parlante. Con esa referencia aprende
   cómo vuelve ese sonido al micrófono (retardo Bluetooth incluido) y lo resta
   antes de reenviarlo, para que la voz no dé vueltas en bucle.

   1. Filtro adaptativo de Kalman por particiones en frecuencia (cubre ~0,5 s).
   2. Supresor: atenúa lo que quede cuando solo se oye el parlante.
   3. Desplazamiento de 5 Hz: separa voz y retorno, y dificulta el chillido.
   4. Guardia: si el nivel queda alto sin pausas (acople), baja la salida.
   Modo canto: sin desplazamiento de tono, con más agudos, ecualización de voz,
   compresión suave y silencio cuando nadie canta. No añade reverberación ni eco.
   Una nota larga se parece a su propio eco, así que aquí el parlante se aprende
   al encender con una señal conocida que se repite (~2 s, como un «shhh») y
   después solo se ajusta en las pausas.
   No añade bloques de retardo: trabaja sobre los 128 fotogramas de cada ciclo. */

const B = 128;
const N = 256;
const TAIL_S = 0.5;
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

// FFT de cualquier potencia de 2, solo para la calibración.
function bigFft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k);
      const wi = Math.sin(ang * k);
      for (let a = k; a < n; a += len) {
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const CAL = 32768;       // un periodo de la señal de calibración (~0,7 s)
const CAL_REPEATS = 3;   // el primero llena la sala; los otros dos se promedian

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

// Ecualizador paramétrico (campana) y realce de agudos (RBJ).
class Eq {
  constructor(type, freq, db, q) {
    const A = Math.pow(10, db / 40);
    const w = (2 * Math.PI * freq) / sampleRate;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    let b; let a;
    if (type === 'peak') {
      b = [1 + al * A, -2 * c, 1 - al * A];
      a = [1 + al / A, -2 * c, 1 - al / A];
    } else {
      const s = 2 * Math.sqrt(A) * al;
      b = [A * (A + 1 + (A - 1) * c + s), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - s)];
      a = [A + 1 - (A - 1) * c + s, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - s];
    }
    this.b0 = b[0] / a[0]; this.b1 = b[1] / a[0]; this.b2 = b[2] / a[0];
    this.a1 = a[1] / a[0]; this.a2 = a[2] / a[0];
    this.z1 = 0; this.z2 = 0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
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
    return [{ name: 'gain', defaultValue: 1, minValue: 0, maxValue: 16, automationRate: 'k-rate' }];
  }

  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.singing = opts.singing === true;
    const cut = this.singing ? 9500 : 7500;
    const TOP_HZ = this.singing ? 16000 : 9000;
    this.eq = this.singing
      ? [new Eq('peak', 280, -4, 0.9), new Eq('peak', 3200, 4, 0.8), new Eq('shelf', 7000, 3, 0.707)]
      : [];
    this.env = 0;      // nivel de la voz para compresión y silencio
    this.hold = 0;
    this.dyn = 1;
    this.voiceDb = -30;  // nivel habitual de quien canta (se aprende)
    this.boost = 1;      // refuerzo de la voz en dB; baja si hay acople
    this.calPos = -1;    // muestra de la calibración en curso (-1: sin calibrar)
    this.calEnd = CAL * CAL_REPEATS + Math.ceil((0.5 * sampleRate) / B) * B;
    if (this.singing) this.prepareCalibration(15000);
    this.peakX = 0;
    this.rescue = 0;     // bloques en los que vuelve a aprender sin esperar una pausa
    this.shortX = 0;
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
    this.lpIn = [new LowPass(cut, 0.541), new LowPass(cut, 1.307)];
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

  // Señal de espectro plano y fase aleatoria: al ser periódica, basta una división
  // de espectros para obtener la respuesta parlante → sala → micrófono.
  prepareCalibration(top) {
    const re = new Float64Array(CAL); const im = new Float64Array(CAL);
    const lo = Math.ceil((60 * CAL) / sampleRate);
    const hi = Math.floor((top * CAL) / sampleRate);
    for (let k = lo; k <= hi; k++) {
      const ph = 2 * Math.PI * Math.random();
      const mag = Math.min(1, Math.sqrt((1000 * CAL) / sampleRate / k) + 0.25);
      re[k] = mag * Math.cos(ph); im[k] = mag * Math.sin(ph);
      re[CAL - k] = re[k]; im[CAL - k] = -im[k];
    }
    bigFft(re, im, true);
    let e = 0;
    for (let i = 0; i < CAL; i++) e += re[i] * re[i];
    const scale = 0.09 / Math.sqrt(e / CAL);
    this.calOut = new Float32Array(CAL);
    for (let i = 0; i < CAL; i++) this.calOut[i] = Math.max(-0.45, Math.min(0.45, re[i] * scale));
    this.calRec = new Float64Array(CAL);
    this.calPos = 0;
  }

  finishCalibration() {
    const xr = Float64Array.from(this.calOut); const xi = new Float64Array(CAL);
    const yr = this.calRec; const yi = new Float64Array(CAL);
    for (let i = 0; i < CAL; i++) yr[i] /= CAL_REPEATS - 1;
    bigFft(xr, xi, false);
    bigFft(yr, yi, false);
    let mean = 0;
    for (let k = 0; k < CAL; k++) mean += xr[k] * xr[k] + xi[k] * xi[k];
    const reg = (1e-3 * mean) / CAL;
    for (let k = 0; k < CAL; k++) {
      const d = xr[k] * xr[k] + xi[k] * xi[k] + reg;
      const a = (yr[k] * xr[k] + yi[k] * xi[k]) / d;
      yi[k] = (yi[k] * xr[k] - yr[k] * xi[k]) / d;
      yr[k] = a;
    }
    bigFft(yr, yi, true);
    // La salida de un ciclo llega al cálculo en el siguiente: se descuenta ese ciclo.
    const { re, im, bins } = this;
    for (let p = 0; p < this.parts; p++) {
      re.fill(0); im.fill(0);
      for (let i = 0; i < B; i++) re[i] = yr[(p + 1) * B + i] || 0;
      fft(re, im, false);
      for (let k = 0; k < bins; k++) { this.Wr[p * bins + k] = re[k]; this.Wi[p * bins + k] = im[k]; }
    }
    this.P.fill(1e-4);
    this.calRec = null;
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
    if (this.singing) {
      if (this.calPos >= 0) return;
      // Solo aprende justo después de callar: entonces queda el eco y no la voz.
      this.shortX += 0.2 * (sumX - this.shortX);
      this.peakX = Math.max(this.shortX, this.peakX * 0.9975);
      if (this.rescue > 0) this.rescue--;
      else if (this.shortX > 0.05 * this.peakX) return;
    }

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

  // Modo canto: empareja el volumen y silencia el micrófono cuando nadie canta.
  dynamics() {
    let sum = 0;
    for (let i = 0; i < B; i++) sum += this.e[i] * this.e[i];
    const rms = Math.sqrt(sum / B);
    this.env += (rms > this.env ? 0.3 : 0.02) * (rms - this.env);
    const db = 20 * Math.log10(this.env + 1e-6);
    // El umbral sigue a la voz: hay micrófonos que la entregan muy baja.
    const floor = Math.max(-66, Math.min(-44, this.voiceDb - 26));
    this.hold = db > floor ? Math.round((0.35 * sampleRate) / B) : Math.max(0, this.hold - 1);
    if (db > floor) this.voiceDb += (db > this.voiceDb ? 0.02 : 0.0006) * (db - this.voiceDb);
    const level = db + this.boost;
    let target = level > -15 ? this.boost - (level + 15) * 0.6 : this.boost;
    if (this.hold === 0) target -= Math.min(24, (floor - db) * 2 + 6);
    const lin = Math.pow(10, target / 20);
    return this.dyn + (lin > this.dyn ? 0.25 : 0.06) * (lin - this.dyn);
  }

  updateGuard(rms) {
    // El habla tiene pausas entre sílabas; un acople se mantiene alto sin bajar.
    this.level = rms > this.level ? rms : this.level * 0.97 + rms * 0.03;
    // Al cantar hay notas largas y fuertes: se espera más antes de actuar.
    if (rms > (this.singing ? 0.2 : 0.16) && rms > this.level * 0.6) this.loudBlocks++;
    else this.loudBlocks = Math.max(0, this.loudBlocks - 6);
    const blocksPerSecond = sampleRate / B;
    if (this.loudBlocks > (this.singing ? 0.8 : 0.45) * blocksPerSecond) {
      this.guard = Math.max(0.1, this.guard * 0.6);
      this.loudBlocks = 0;
      if (this.singing) {
        // El iPhone o el parlante cambió de sitio: se reaprende durante 2 s.
        this.rescue = Math.round(2 * blocksPerSecond);
        this.boost = Math.max(-6, this.boost - 2);
        for (let i = 0; i < this.P.length; i++) this.P[i] = Math.max(this.P[i], 0.003);
      }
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

    const prevDyn = this.dyn;
    if (this.singing) this.dyn = this.dynamics();

    let sum = 0;
    const inc = (2 * Math.PI * SHIFT_HZ) / sampleRate;
    for (let i = 0; i < B; i++) {
      const g = prevGate + ((this.gate - prevGate) * (i + 1)) / B;
      let v = this.e[i];
      if (this.singing) {
        for (let q = 0; q < this.eq.length; q++) v = this.eq[q].run(v);
        v *= prevDyn + ((this.dyn - prevDyn) * (i + 1)) / B;
      } else {
        const a = this.delayed;
        this.delayed = this.apI.run(v);
        const b = this.apQ.run(v);
        this.phase += inc;
        if (this.phase > Math.PI) this.phase -= 2 * Math.PI;
        v = a * Math.cos(this.phase) + b * Math.sin(this.phase);
      }
      let y = v * g * gain * this.guard;
      if (this.calPos >= 0) {
        // Mientras calibra no suena la voz.
        const at = this.calPos + i;
        if (at >= CAL && at < CAL * CAL_REPEATS) this.calRec[at % CAL] += this.x[i];
        y = at < CAL * CAL_REPEATS ? this.calOut[at % CAL] : 0;
      }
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
    if (this.calPos >= 0) {
      this.calPos += B;
      if (this.calPos === CAL * CAL_REPEATS) this.finishCalibration();
      if (this.calPos >= this.calEnd) { this.calPos = -1; this.port.postMessage({ type: 'ready' }); }
    } else {
      this.updateGuard(Math.sqrt(sum / B));
    }
    return true;
  }
}

registerProcessor('anti-feedback', AntiFeedbackProcessor);
