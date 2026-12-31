/* Micrófono BT — DSP del medidor acústico de retardo (sin dependencias) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MicBTLatency = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * Barrido (chirp) de 40 ms con ventana de Hann, de 800 Hz a 3800 Hz.
   * Se queda por debajo de 4 kHz para que sobreviva también al perfil de voz
   * estrecho (HFP), cuyo audio llega solo hasta ~4 kHz.
   */
  function generateChirp(sampleRate, options) {
    const opts = options || {};
    const duration = opts.duration || 0.04;
    const startHz = opts.startHz || 800;
    const endHz = opts.endHz || 3800;
    const n = Math.max(16, Math.round(duration * sampleRate));
    const out = new Float32Array(n);
    const T = (n - 1) / sampleRate;
    const sweep = (endHz - startHz) / (2 * T);
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const phase = 2 * Math.PI * (startHz * t + sweep * t * t);
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      out[i] = Math.sin(phase) * win;
    }
    return out;
  }

  function downsample(input, factor) {
    const n = Math.floor(input.length / factor);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const base = i * factor;
      for (let k = 0; k < factor; k++) sum += input[base + k];
      out[i] = sum / factor;
    }
    return out;
  }

  function prefixEnergy(samples) {
    const prefix = new Float64Array(samples.length + 1);
    for (let i = 0; i < samples.length; i++) {
      prefix[i + 1] = prefix[i] + samples[i] * samples[i];
    }
    return prefix;
  }

  function correlationAt(recording, prefix, chirp, chirpEnergy, lag) {
    let dot = 0;
    for (let i = 0; i < chirp.length; i++) dot += recording[lag + i] * chirp[i];
    const windowEnergy = prefix[lag + chirp.length] - prefix[lag];
    if (windowEnergy <= 1e-12 || chirpEnergy <= 1e-12) return 0;
    return dot / Math.sqrt(windowEnergy * chirpEnergy);
  }

  /**
   * Busca el chirp dentro de la grabación por correlación cruzada normalizada.
   * Devuelve:
   *   lagSamples: muestra (índice 0 de la grabación) donde empieza el chirp, o -1.
   *   lagMs: ese instante en milisegundos dentro de la grabación, o -1.
   *   confidence: 0..1, parecido del trozo encontrado con el chirp.
   *   peakRatio: energía del trozo encontrado respecto a la media de la
   *              grabación; un chirp real destaca sobre el silencio o el ruido.
   */
  function measureLag(recording, chirp, sampleRate) {
    const recLen = recording.length;
    const chirpLen = chirp.length;
    if (!recLen || !chirpLen || recLen < chirpLen + 8) {
      return { lagSamples: -1, lagMs: -1, confidence: 0, peakRatio: 0 };
    }

    // Búsqueda gruesa a media frecuencia para que sea rápida en el iPhone.
    const factor = sampleRate >= 32000 ? 2 : 1;
    const recCoarse = factor === 1 ? recording : downsample(recording, factor);
    const chirpCoarse = factor === 1 ? chirp : downsample(chirp, factor);
    if (recCoarse.length <= chirpCoarse.length) {
      return { lagSamples: -1, lagMs: -1, confidence: 0, peakRatio: 0 };
    }

    const prefixCoarse = prefixEnergy(recCoarse);
    let chirpEnergyCoarse = 0;
    for (let i = 0; i < chirpCoarse.length; i++) chirpEnergyCoarse += chirpCoarse[i] * chirpCoarse[i];

    let bestCoarseScore = -Infinity;
    let bestCoarseLag = -1;
    const maxCoarseLag = recCoarse.length - chirpCoarse.length;
    for (let lag = 0; lag <= maxCoarseLag; lag++) {
      const score = correlationAt(recCoarse, prefixCoarse, chirpCoarse, chirpEnergyCoarse, lag);
      if (score > bestCoarseScore) {
        bestCoarseScore = score;
        bestCoarseLag = lag;
      }
    }
    if (bestCoarseLag < 0) {
      return { lagSamples: -1, lagMs: -1, confidence: 0, peakRatio: 0 };
    }

    // Refinamiento a frecuencia completa alrededor del máximo.
    const prefixFull = prefixEnergy(recording);
    let chirpEnergyFull = 0;
    for (let i = 0; i < chirpLen; i++) chirpEnergyFull += chirp[i] * chirp[i];
    const center = bestCoarseLag * factor;
    const reach = factor + 2;
    const from = Math.max(0, center - reach);
    const to = Math.min(recLen - chirpLen, center + reach);
    let bestLag = center;
    let bestScore = -Infinity;
    for (let lag = from; lag <= to; lag++) {
      const score = correlationAt(recording, prefixFull, chirp, chirpEnergyFull, lag);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }

    const overallEnergy = prefixFull[recLen];
    const windowEnergy = prefixFull[bestLag + chirpLen] - prefixFull[bestLag];
    let peakRatio = 0;
    if (overallEnergy > 1e-12 && windowEnergy > 0) {
      const overallRms = Math.sqrt(overallEnergy / recLen);
      const windowRms = Math.sqrt(windowEnergy / chirpLen);
      peakRatio = windowRms / overallRms;
    }

    const confidence = Math.max(0, Math.min(1, bestScore));
    return {
      lagSamples: bestLag,
      lagMs: (bestLag / sampleRate) * 1000,
      confidence,
      peakRatio,
    };
  }

  /**
   * Combina varias tiradas: descarta las que no detectaron el chirp con
   * suficiente claridad y devuelve la mediana y la dispersión (mitad del
   * recorrido máximo-mínimo).
   *
   * Se exige confianza y un mínimo de energía relativa (peakRatio) para no
   * confundir un pico del ruido con el eco. Y al menos `minAccepted` tiradas
   * válidas para dar el resultado por bueno.
   */
  function summariseRuns(runs, options) {
    const opts = options || {};
    const minConfidence = typeof opts.minConfidence === 'number' ? opts.minConfidence : 0.35;
    const minPeakRatio = typeof opts.minPeakRatio === 'number' ? opts.minPeakRatio : 1.3;
    const minAccepted = typeof opts.minAccepted === 'number' ? opts.minAccepted : 2;
    const list = Array.isArray(runs) ? runs : [];
    const accepted = [];
    for (let i = 0; i < list.length; i++) {
      const run = list[i];
      if (!run) continue;
      if (!Number.isFinite(run.lagMs) || run.lagMs < 0) continue;
      if (run.confidence < minConfidence) continue;
      if (!(run.peakRatio >= minPeakRatio)) continue;
      accepted.push(run.lagMs);
    }
    const rejected = list.length - accepted.length;
    if (!accepted.length) {
      return {
        ok: false,
        accepted: 0,
        rejected,
        runs: [],
        medianMs: null,
        spreadMs: null,
        total: list.length,
      };
    }
    const sorted = accepted.slice().sort(function (a, b) { return a - b; });
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const spread = (sorted[sorted.length - 1] - sorted[0]) / 2;
    const ok = accepted.length >= Math.min(minAccepted, list.length);
    return {
      ok,
      accepted: accepted.length,
      rejected,
      runs: accepted,
      medianMs: median,
      spreadMs: spread,
      total: list.length,
    };
  }

  /** Tiempo que tarda el sonido en recorrer `metres` de aire (velocidad 343 m/s). */
  function airTimeMs(metres) {
    return (metres / 343) * 1000;
  }

  /**
   * Interpreta la cifra medida (recorrido completo de ida y vuelta: micrófono,
   * enlace Bluetooth, altavoz, aire y vuelta al micrófono). Los márgenes son
   * orientativos, no una promesa.
   */
  function classifyLatency(ms) {
    if (!Number.isFinite(ms)) return { id: 'unknown', title: 'Sin dato', advice: '' };
    if (ms < 40) {
      return {
        id: 'inmediato',
        title: 'Inmediato',
        advice: 'Suena como el altavoz del propio iPhone o un cable. Si esperabas el parlante Bluetooth, el sonido no está saliendo por él (puede estar saliendo por el altavoz o el auricular del iPhone).',
      };
    }
    if (ms < 120) {
      return {
        id: 'bajo',
        title: 'Bajo',
        advice: 'Es una cifra baja para Bluetooth: puede ser el modo voz (HFP) o un códec rápido. El eco debería notarse poco.',
      };
    }
    if (ms < 220) {
      return {
        id: 'tipico',
        title: 'Típico de Bluetooth',
        advice: 'Es el retardo normal del enlace (A2DP o modo voz) más el búfer del parlante; no es un fallo de la app. Para disimularlo, mantén el parlante lejos de ti y a volumen moderado.',
      };
    }
    if (ms < 400) {
      return {
        id: 'alto',
        title: 'Alto',
        advice: 'Prueba «Baja latencia» y la ruta «Directa», desactiva los efectos o modos envolventes del parlante y vuelve a medir. Si sigue igual, es el búfer del parlante o del enlace.',
      };
    }
    return {
      id: 'muy-alto',
      title: 'Muy alto',
      advice: 'Poco usable en directo. Descarta la ruta «Multimedia» y los modos de sonido envolvente o multicanal del parlante, y vuelve a medir.',
    };
  }

  return {
    generateChirp: generateChirp,
    measureLag: measureLag,
    summariseRuns: summariseRuns,
    classifyLatency: classifyLatency,
    airTimeMs: airTimeMs,
    downsample: downsample,
  };
});
