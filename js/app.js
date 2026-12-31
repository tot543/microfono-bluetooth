/* Micrófono BT — lógica de la app */
(() => {
  'use strict';

  /* ============================================================
     Utilidades y elementos
     ============================================================ */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const els = {
    app: $('#app'),
    micBtn: $('#micBtn'),
    statusPill: $('#statusPill'),
    statusText: $('#statusText'),
    heroTitle: $('#heroTitle'),
    heroSub: $('#heroSub'),
    meter: $('#meter'),
    meterDb: $('#meterDb'),
    alert: $('#alert'),
    gain: $('#gain'),
    gainVal: $('#gainVal'),
    echoToggle: $('#echoToggle'),
    echoSub: $('#echoSub'),
    singingToggle: $('#singingToggle'),
    singingSub: $('#singingSub'),
    antiEchoToggle: $('#antiEchoToggle'),
    antiEchoSub: $('#antiEchoSub'),
    toneBtn: $('#toneBtn'),
    toneLabel: $('#toneLabel'),
    lowLatencyToggle: $('#lowLatencyToggle'),
    lowLatencySub: $('#lowLatencySub'),
    micSelect: $('#micSelect'),
    micSub: $('#micSub'),
    routeSelect: $('#routeSelect'),
    routeSub: $('#routeSub'),
    diag: $('#diag'),
    diagData: $('#diagData'),
    measureBtn: $('#measureBtn'),
    measureLabel: $('#measureLabel'),
    measureHelp: $('#measureHelp'),
    measureResult: $('#measureResult'),
    player: $('#player'),
    onboarding: $('#onboarding'),
    speakerDone: $('#speakerDone'),
    skipOnboarding: $('#skipOnboarding'),
    installHelpBtn: $('#installHelpBtn'),
    installHelp: $('#installHelp'),
    installDone: $('#installDone'),
    stepsProgress: $('.steps-progress'),
    steps: $$('.step'),
  };

  const SEGMENTS = 20;
  const SETTINGS_KEY = 'microfono-bt-settings-v1';
  const PROGRESS_KEY = 'microfono-bt-progress-v1';
  const GAIN_MIN = -12;
  const GAIN_MAX = 24;
  const MEASURE_RUNS = 5;
  const MEASURE_LEAD_S = 0.3;     // margen desde que se programa el barrido hasta que suena
  const MEASURE_WINDOW_S = 0.85;  // escucha tras el barrido: cubre retardo + cola
  const MEASURE_AIR_M = 0.3;      // distancia típica iPhone-parlante; se descuenta del total

  const settings = { gainDb: 4, echoCancellation: true, antiEcho: true, singing: false, lowLatency: false, outputRoute: 'direct', micSource: 'phone' };
  const progress = { speaker: false, mic: false, installed: false };
  let installHelpOpen = false;

  const state = {
    active: false,
    starting: false,
    toning: false,
    token: 0,
    stream: null,
    ctx: null,
    source: null,
    highpass: null,
    compressor: null,
    antiEcho: null,
    calibrating: false,
    gainNode: null,
    analyser: null,
    streamDest: null,
    silentGain: null,
    data: null,
    useFloat: true,
    raf: 0,
    segments: [],
    level: 0,
    hotFrames: 0,
    lastFeedbackAt: 0,
    wakeLock: null,
    alertTimer: 0,
    measuring: false,
    resumePending: false, // iOS cortó el micrófono: se recupera al volver
    recovering: false,
    lastRecoverAt: 0,
    measureRun: 0,
    measureTotal: 0,
    latencyResult: null,
    devices: null,
  };

  const dbToLin = (db) => Math.pow(10, db / 20);

  function safeRead(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function safeWrite(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) { /* modo privado */ }
  }

  function getSession() {
    try {
      return ('audioSession' in navigator) ? navigator.audioSession : null;
    } catch (_) {
      return null;
    }
  }

  /* ============================================================
     Avisos
     ============================================================ */
  function hideAlert() {
    if (state.alertTimer) { clearTimeout(state.alertTimer); state.alertTimer = 0; }
    els.alert.hidden = true;
  }

  function showAlert(message, type = 'warn', autoHideMs = 0) {
    if (state.alertTimer) { clearTimeout(state.alertTimer); state.alertTimer = 0; }
    els.alert.textContent = message;
    els.alert.dataset.type = type;
    els.alert.hidden = false;
    if (autoHideMs > 0) {
      state.alertTimer = setTimeout(() => {
        els.alert.hidden = true;
        state.alertTimer = 0;
      }, autoHideMs);
    }
  }

  /* ============================================================
     Medidor de nivel
     ============================================================ */
  function buildMeter() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < SEGMENTS; i++) {
      const seg = document.createElement('span');
      const t = i / (SEGMENTS - 1);
      const hue = Math.round(152 * (1 - t));
      seg.style.setProperty('--seg', `hsl(${hue} 88% 56%)`);
      frag.appendChild(seg);
      state.segments.push(seg);
    }
    els.meter.appendChild(frag);
  }

  function resetMeter() {
    state.segments.forEach((seg) => seg.classList.remove('on'));
    state.level = 0;
    els.meterDb.textContent = '—';
  }

  function tick() {
    if (!state.active || !state.analyser || !state.data) return;

    let rms = 0;
    if (state.useFloat) {
      state.analyser.getFloatTimeDomainData(state.data);
      let sum = 0;
      for (let i = 0; i < state.data.length; i++) {
        const v = state.data[i];
        sum += v * v;
      }
      rms = Math.sqrt(sum / state.data.length);
    } else {
      state.analyser.getByteTimeDomainData(state.data);
      let sum = 0;
      for (let i = 0; i < state.data.length; i++) {
        const v = (state.data[i] - 128) / 128;
        sum += v * v;
      }
      rms = Math.sqrt(sum / state.data.length);
    }

    const db = 20 * Math.log10(rms + 1e-9);
    const norm = Math.min(1, Math.max(0, (db + 60) / 60));
    const target = norm * SEGMENTS;

    // Sube rápido y baja suave, como un vúmetro de verdad.
    state.level += (target - state.level) * (target > state.level ? 0.55 : 0.14);
    if (state.level < 0.05) state.level = 0;

    const lit = Math.min(SEGMENTS, Math.max(0, Math.round(state.level - 0.2)));
    for (let i = 0; i < SEGMENTS; i++) {
      state.segments[i].classList.toggle('on', i < lit);
    }
    els.meterDb.textContent = rms < 0.0015 ? '—' : `${Math.round(db)} dB`;

    // Aviso de posible acople: nivel muy alto sostenido durante ~1,5 s.
    if (db > -4) {
      state.hotFrames++;
      const now = performance.now();
      if (state.hotFrames > 90 && now - state.lastFeedbackAt > 9000) {
        state.lastFeedbackAt = now;
        state.hotFrames = 0;
        showAlert('Posible acople: aleja el iPhone del parlante o baja el volumen del micrófono.', 'warn', 4500);
      }
    } else if (state.hotFrames > 0) {
      state.hotFrames = Math.max(0, state.hotFrames - 2);
    }

    state.raf = requestAnimationFrame(tick);
  }

  /* ============================================================
     Interfaz de estado
     ============================================================ */
  function setPhase(phase) {
    els.app.dataset.state = phase;
    els.statusPill.dataset.state = phase;
    els.micBtn.setAttribute('aria-pressed', phase === 'active' ? 'true' : 'false');
    els.micBtn.setAttribute('aria-label', phase === 'active' ? 'Apagar micrófono' : 'Encender micrófono');
    els.toneBtn.disabled = phase !== 'idle' || state.toning;
    updateMeasureUI();
    updateMicUI();

    if (phase === 'active') {
      els.statusText.textContent = 'En vivo';
      if (state.calibrating) {
        els.statusText.textContent = 'Calibrando';
        els.heroTitle.textContent = 'Calibrando… no hables';
        els.heroSub.textContent = 'Oirás un «shhh» de 2 segundos: la app aprende cómo suena tu parlante.';
      } else {
        els.heroTitle.textContent = 'Estás en vivo';
        els.heroSub.textContent = state.antiEcho && settings.singing
          ? '¡A cantar! Mantén el iPhone cerca de la boca.'
          : 'Habla con calma: tu voz sale por el parlante.';
      }
    } else if (phase === 'starting') {
      els.statusText.textContent = 'Conectando…';
      els.heroTitle.textContent = 'Encendiendo…';
      els.heroSub.textContent = 'Si el iPhone lo pide, permite el acceso al micrófono.';
    } else {
      els.statusText.textContent = 'Listo';
      els.heroTitle.textContent = 'Toca para hablar';
      els.heroSub.textContent = 'Tu voz saldrá por el parlante Bluetooth conectado.';
    }
    updateDiag();
  }

  function updateGainUI() {
    const db = settings.gainDb;
    els.gain.value = String(db);
    els.gainVal.textContent = `${db > 0 ? '+' : ''}${db} dB`;
    const pct = ((db - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * 100;
    els.gain.style.setProperty('--fill', `${Math.min(100, Math.max(0, pct))}%`);
    if (state.gainNode && state.ctx && !state.measuring) {
      try {
        // Con el anti-eco, el volumen se aplica dentro del módulo: así sabe lo que sale.
        const param = state.antiEcho ? state.antiEcho.parameters.get('gain') : state.gainNode.gain;
        param.setTargetAtTime(dbToLin(db), state.ctx.currentTime, 0.03);
      } catch (_) { /* contexto cerrado */ }
    }
  }

  function updateEchoUI() {
    els.echoToggle.setAttribute('aria-checked', String(settings.echoCancellation));
    els.echoSub.textContent = settings.echoCancellation
      ? 'Mantiene el sonido en el parlante y reduce acoples.'
      : 'Voz más natural, pero en iPhone puede salir por el auricular interno.';
  }

  function updateSingingUI() {
    if (!els.singingToggle || !els.singingSub) return;
    els.singingToggle.setAttribute('aria-checked', String(settings.singing));
    els.singingSub.textContent = settings.singing
      ? 'Voz clara y afinada, sin efectos. Pausa la música al encender el micrófono: calibra 2 s.'
      : 'Voz más clara para karaoke, sin reverberación ni eco.';
  }

  function updateAntiEchoUI() {
    if (!els.antiEchoToggle || !els.antiEchoSub) return;
    els.antiEchoToggle.setAttribute('aria-checked', String(settings.antiEcho));
    els.antiEchoSub.textContent = settings.antiEcho
      ? 'Reconoce lo que sale por el parlante y evita que vuelva a entrar.'
      : 'Desactivado: el sonido del parlante puede volver en bucle.';
  }

  function updateLowLatencyUI() {
    // Los elementos pueden faltar si el HTML antiguo viene de la caché del service worker.
    if (!els.lowLatencyToggle || !els.lowLatencySub) return;
    els.lowLatencyToggle.setAttribute('aria-checked', String(settings.lowLatency));
    els.lowLatencySub.textContent = settings.lowLatency
      ? 'Experimental: quita el limitador y pide el mínimo retardo posible.'
      : 'Normal: el limitador evita saturación (añade ~6 ms).';
  }

  function updateMicUI() {
    if (!els.micSelect || !els.micSub) return;
    els.micSelect.value = settings.micSource;
    const track = state.stream && state.stream.getAudioTracks()[0];
    els.micSub.textContent = track && track.label
      ? `En uso: ${track.label}`
      : 'Usa el del iPhone aunque el parlante tenga micrófono propio.';
  }

  function updateRouteUI() {
    if (!els.routeSelect || !els.routeSub) return;
    els.routeSelect.value = settings.outputRoute;
    els.routeSub.textContent = settings.outputRoute === 'media'
      ? 'Multimedia: envía el audio como reproducción; pruébala si la ruta directa no suena por el parlante (puede añadir retardo).'
      : 'Directa: Web Audio, la ruta más rápida.';
  }

  /* ============================================================
     Diagnóstico (datos del navegador, sin inventar cifras)
     ============================================================ */
  function supportsLatencyConstraint() {
    try {
      const md = navigator.mediaDevices;
      if (!md || typeof md.getSupportedConstraints !== 'function') return false;
      return md.getSupportedConstraints().latency === true;
    } catch (_) {
      return false;
    }
  }

  function formatMs(seconds) {
    return `${(seconds * 1000).toFixed(1)} ms`;
  }

  function describeBool(value) {
    if (value === true) return 'sí';
    if (value === false) return 'no';
    return 'no informado';
  }

  function updateDiag() {
    if (!els.diagData) return;
    const lines = [];
    const phase = state.active ? 'EN VIVO' : (state.starting ? 'iniciando…' : 'en espera');
    lines.push(`Estado: ${phase}`);
    const route = settings.outputRoute === 'media' ? 'Multimedia (<audio>)' : 'Directa (Web Audio)';
    lines.push(`Ruta: ${route} · Baja latencia: ${settings.lowLatency ? 'sí' : 'no'}`);

    if (state.active) {
      lines.push(`Anti-eco del parlante: ${state.antiEcho ? (settings.singing ? 'activo (modo canto)' : 'activo') : (settings.antiEcho ? 'no disponible en este navegador' : 'desactivado')}`);
    }

    const session = getSession();
    if (session) {
      let type = '—';
      try { type = session.type; } catch (_) { /* nada */ }
      lines.push(`Sesión de audio iOS: ${type}`);
    } else {
      lines.push('Sesión de audio iOS (navigator.audioSession): no disponible');
    }

    const track = state.stream ? state.stream.getAudioTracks()[0] : null;
    if (track) {
      let s = {};
      try { s = track.getSettings ? track.getSettings() : {}; } catch (_) { /* nada */ }
      const sr = s.sampleRate ? `${Math.round(s.sampleRate)} Hz` : 'frecuencia no informada';
      const ch = s.channelCount ? ` · ${s.channelCount} canal(es)` : '';
      const label = track.label ? ` · «${track.label}»` : '';
      lines.push('');
      lines.push(`Captura: ${sr}${ch}${label}`);
      lines.push(`  Cancelación de eco: ${describeBool(s.echoCancellation)}`);
      lines.push(`  Supresión de ruido: ${describeBool(s.noiseSuppression)}`);
      lines.push(`  Ganancia automática: ${describeBool(s.autoGainControl)}`);
      if (typeof s.latency === 'number') lines.push(`  Latencia de captura informada: ${formatMs(s.latency)}`);
    }

    if (state.ctx) {
      lines.push('');
      lines.push(`Contexto: ${state.ctx.state} · ${Math.round(state.ctx.sampleRate)} Hz`);
      if (typeof state.ctx.baseLatency === 'number') lines.push(`  baseLatency: ${formatMs(state.ctx.baseLatency)}`);
      if (typeof state.ctx.outputLatency === 'number') lines.push(`  outputLatency: ${formatMs(state.ctx.outputLatency)}`);
      else lines.push('  outputLatency: no informada por este navegador');
    } else {
      lines.push('');
      lines.push('Contexto de audio: sin iniciar. Enciende el micrófono para leer los ajustes reales.');
    }

    if (state.devices) {
      const inputs = state.devices.inputs || [];
      const outputs = state.devices.outputs || [];
      lines.push('');
      lines.push(`Entradas que ve el navegador: ${inputs.length ? inputs.join(', ') : 'sin etiqueta'}`);
      lines.push(`Salidas que ve el navegador: ${outputs.length ? outputs.join(', ') : 'sin etiqueta'}`);
    }

    if (state.measuring) {
      lines.push('');
      lines.push(`Midiendo retardo real… barrido ${state.measureRun}/${state.measureTotal}`);
    } else if (state.latencyResult) {
      const r = state.latencyResult;
      lines.push('');
      if (r.ok) {
        lines.push(`Retardo real medido (ida y vuelta): ${Math.round(r.ms)} ms`);
        lines.push(`  Mediana de ${r.accepted} de ${r.total} barridos · dispersión ±${Math.round(r.spread)} ms · aire descontado ~${(2.915 * MEASURE_AIR_M).toFixed(1)} ms (${Math.round(MEASURE_AIR_M * 100)} cm)`);
        lines.push(`  Valoración: ${r.title}. ${r.advice}`);
      } else {
        lines.push(`Retardo real medido: sin detección fiable (${r.accepted || 0} de ${r.total || MEASURE_RUNS} barridos válidos)`);
        if (r.advice) lines.push(`  ${r.advice}`);
      }
    }

    lines.push('');
    lines.push('Nota: el retardo del Bluetooth no lo informa el navegador; solo se conoce midiendo el eco con «Medir retardo real». Los datos de captura y contexto son los que declara el navegador.');
    els.diagData.textContent = lines.join('\n');
  }

  /* ============================================================
     Medición acústica del retardo real
     ============================================================ */
  async function refreshDevices() {
    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return;
      const list = await navigator.mediaDevices.enumerateDevices();
      if (!Array.isArray(list)) return;
      state.devices = {
        inputs: list.filter((d) => d.kind === 'audioinput' && d.label).map((d) => d.label),
        outputs: list.filter((d) => d.kind === 'audiooutput' && d.label).map((d) => d.label),
      };
      updateDiag();
    } catch (_) { /* el navegador no lo permite */ }
  }

  function renderMeasureResult() {
    if (!els.measureResult) return;
    const r = state.latencyResult;
    if (!r) {
      els.measureResult.hidden = true;
      els.measureResult.textContent = '';
      return;
    }
    els.measureResult.hidden = false;
    els.measureResult.dataset.tone = r.ok ? 'ok' : 'warn';
    els.measureResult.textContent = r.text || '';
  }

  function updateMeasureUI() {
    if (!els.measureBtn) return;
    const supported = typeof window.AudioWorkletNode === 'function';
    els.measureBtn.disabled = !state.active || state.measuring || state.calibrating || !supported;
    if (els.measureLabel) {
      els.measureLabel.textContent = state.measuring
        ? `Midiendo retardo… (${state.measureRun}/${state.measureTotal})`
        : 'Medir retardo real (eco)';
    }
    if (!els.measureHelp) return;
    if (!supported) {
      els.measureHelp.textContent = 'Este navegador no permite medir el retardo real (falta AudioWorklet).';
    } else if (state.measuring) {
      els.measureHelp.textContent = 'No cambies de ruta ni de ajustes mientras dura la prueba. Mantén el iPhone y el parlante donde los uses.';
    } else if (state.active) {
      els.measureHelp.textContent = 'Mantén el iPhone y el parlante en su sitio y pulsa: sonará un barrido corto 5 veces (~7 s) y la app medirá cuánto tarda en volver por el micrófono.';
    } else {
      els.measureHelp.textContent = 'Enciende el micrófono y vuelve a pulsar para medir el retardo real: la app hace sonar un barrido corto y mide cuánto tarda en volver por el micrófono.';
    }
  }

  function waitForContextTime(ctx, target, token) {
    return new Promise((resolve, reject) => {
      const wallStart = performance.now();
      const check = () => {
        if (token !== state.token || state.ctx !== ctx || ctx.state === 'closed') {
          reject(new Error('medición cancelada'));
          return;
        }
        if (ctx.currentTime >= target) { resolve(); return; }
        if (performance.now() - wallStart > 8000) {
          reject(new Error('el audio no avanzó'));
          return;
        }
        setTimeout(check, 25);
      };
      check();
    });
  }

  // Junta los bloques del grabador en una sola señal continua y anota el
  // fotograma del contexto en el que empieza.
  function assembleRecording(chunks) {
    const valid = (chunks || []).filter((c) => c && c.samples && c.length > 0 && Number.isFinite(c.frame));
    if (!valid.length) return null;
    valid.sort((a, b) => a.frame - b.frame);
    const firstFrame = valid[0].frame;
    const last = valid[valid.length - 1];
    const total = last.frame + last.length - firstFrame;
    if (total <= 0 || total > 48000 * 10) return null;
    const samples = new Float32Array(total);
    for (const c of valid) {
      const offset = c.frame - firstFrame;
      if (offset < 0 || offset + c.length > total) continue;
      samples.set(c.samples.subarray(0, c.length), offset);
    }
    return { samples, firstFrame };
  }

  function measureFailure(advice, accepted, total) {
    return {
      ok: false,
      accepted: accepted || 0,
      total: total || 0,
      advice,
      text: `No se detectó el eco del barrido (${accepted || 0} de ${total || MEASURE_RUNS} intentos). ${advice}`,
    };
  }

  async function measureLatency() {
    const Lat = window.MicBTLatency;
    if (state.measuring || !state.active || !state.ctx || !state.stream || !Lat) return;
    const ctx = state.ctx;
    if (typeof window.AudioWorkletNode !== 'function' || !ctx.audioWorklet) {
      showAlert('Este navegador no permite medir el retardo real (falta AudioWorklet).', 'warn', 4500);
      return;
    }
    const track = state.stream.getAudioTracks()[0];
    if (!track || track.readyState === 'ended') return;

    const token = state.token;
    const sr = ctx.sampleRate;
    const chirp = Lat.generateChirp(sr);
    const buffer = ctx.createBuffer(1, chirp.length, sr);
    buffer.getChannelData(0).set(chirp);

    hideAlert();
    state.measuring = true;
    state.measureRun = 0;
    state.measureTotal = MEASURE_RUNS;
    state.latencyResult = null;
    renderMeasureResult();
    updateMeasureUI();
    updateDiag();

    let node = null;
    let sink = null;
    let currentRun = null;
    const runs = [];

    try {
      if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) { /* nada */ } }
      await ctx.audioWorklet.addModule('./js/latency-worklet.js');
      if (token !== state.token || state.ctx !== ctx) throw new Error('medición cancelada');

      // Rama de escucha: la señal del micrófono entra en el grabador y este
      // desemboca en una ganancia a cero (silencio, sin realimentar).
      node = new AudioWorkletNode(ctx, 'latency-recorder', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      sink = ctx.createGain();
      sink.gain.value = 0;
      state.source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);

      node.port.onmessage = (event) => {
        const msg = event.data || {};
        if (!currentRun) return;
        if (msg.type === 'chunk') {
          currentRun.chunks.push(msg);
        } else if (msg.type === 'stopped') {
          const finished = currentRun;
          currentRun = null;
          if (finished.onStopped) finished.onStopped();
        }
      };

      // Silencia la voz en vivo durante la prueba: el barrido no debe
      // reenviarse al parlante ni mezclarse con el que vuelve.
      if (state.antiEcho) state.antiEcho.port.postMessage({ type: 'freeze', value: true });
      if (state.gainNode) {
        try {
          const now = ctx.currentTime;
          state.gainNode.gain.cancelScheduledValues(now);
          state.gainNode.gain.setTargetAtTime(0, now, 0.005);
        } catch (_) { /* nada */ }
      }

      const outDest = (settings.outputRoute === 'media' && state.streamDest)
        ? state.streamDest
        : ctx.destination;

      for (let i = 0; i < MEASURE_RUNS; i++) {
        if (token !== state.token || state.ctx !== ctx || ctx.state === 'closed') {
          throw new Error('medición cancelada');
        }
        state.measureRun = i + 1;
        updateMeasureUI();
        updateDiag();

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        const tone = ctx.createGain();
        tone.gain.value = 0.45;
        src.connect(tone);
        tone.connect(outDest);

        // Inicio alineado a un bloque de 128 muestras del contexto: así el
        // fotograma programado coincide exactamente con el que suena.
        const startTime = Math.ceil(((ctx.currentTime + MEASURE_LEAD_S) * sr) / 128) * 128 / sr;
        const startFrame = Math.round(startTime * sr);

        const run = { chunks: [], onStopped: null };
        const stopped = new Promise((resolve) => { run.onStopped = resolve; });
        currentRun = run;
        node.port.postMessage({ type: 'start' });
        src.start(startTime);

        try {
          await waitForContextTime(ctx, startTime + MEASURE_WINDOW_S, token);
        } finally {
          try { src.stop(); } catch (_) { /* ya terminó */ }
          try { src.disconnect(); } catch (_) { /* nada */ }
          try { tone.disconnect(); } catch (_) { /* nada */ }
        }

        node.port.postMessage({ type: 'stop' });
        let stopTimer = 0;
        await Promise.race([
          stopped,
          new Promise((_, reject) => { stopTimer = setTimeout(() => reject(new Error('sin respuesta del grabador')), 2500); }),
        ]);
        clearTimeout(stopTimer);

        const recording = assembleRecording(run.chunks);
        if (!recording) {
          runs.push({ lagMs: -1, confidence: 0, peakRatio: 0 });
        } else {
          const found = Lat.measureLag(recording.samples, chirp, sr);
          let lagMs = -1;
          if (found.lagSamples >= 0) {
            lagMs = Math.max(0, ((recording.firstFrame + found.lagSamples - startFrame) / sr) * 1000);
          }
          runs.push({ lagMs, confidence: found.confidence, peakRatio: found.peakRatio });
        }

        if (i < MEASURE_RUNS - 1) {
          await waitForContextTime(ctx, ctx.currentTime + 0.12, token);
        }
      }

      const summary = Lat.summariseRuns(runs, { minConfidence: 0.35, minPeakRatio: 1.3, minAccepted: 2 });
      if (summary.ok) {
        const airMs = Lat.airTimeMs(MEASURE_AIR_M);
        const ms = Math.max(0, summary.medianMs - airMs);
        const cls = Lat.classifyLatency(ms);
        const rounded = Math.round(ms);
        state.latencyResult = {
          ok: true,
          ms,
          accepted: summary.accepted,
          total: summary.total,
          spread: summary.spreadMs,
          title: cls.title,
          advice: cls.advice,
          text: `≈ ${rounded} ms de retardo real (mediana de ${summary.accepted} de ${summary.total} barridos, dispersión ±${Math.round(summary.spreadMs)} ms). ${cls.advice}`,
        };
      } else {
        state.latencyResult = measureFailure(
          'Acerca el iPhone al parlante, sube un poco el volumen del parlante o desactiva «Cancelación de eco» y vuelve a medir.',
          summary.accepted,
          summary.total
        );
      }
    } catch (err) {
      if (token === state.token && state.ctx === ctx) {
        const message = err && err.message ? err.message : 'error de audio';
        const cancelled = /cancelada/.test(message);
        const total = runs.length || MEASURE_RUNS;
        state.latencyResult = cancelled
          ? { ok: false, accepted: 0, total, advice: '', text: 'Medición cancelada.' }
          : measureFailure(`No se pudo completar la medición (${message}). Inténtalo otra vez.`, 0, total);
      }
    } finally {
      state.measuring = false;
      state.measureRun = 0;
      state.measureTotal = 0;
      if (node) {
        try { node.port.onmessage = null; } catch (_) { /* nada */ }
        try { if (state.source) state.source.disconnect(node); } catch (_) { /* nada */ }
        try { node.disconnect(); } catch (_) { /* nada */ }
      }
      if (sink) { try { sink.disconnect(); } catch (_) { /* nada */ } }
      if (token === state.token && state.ctx === ctx && state.gainNode) {
        // Devuelve la voz en vivo a su volumen actual.
        try {
          const now = ctx.currentTime;
          state.gainNode.gain.cancelScheduledValues(now);
          state.gainNode.gain.setTargetAtTime(state.antiEcho ? 1 : dbToLin(settings.gainDb), now, 0.02);
        } catch (_) { /* nada */ }
        if (state.antiEcho) {
          updateGainUI();
          state.antiEcho.port.postMessage({ type: 'freeze', value: false });
        }
      }
      renderMeasureResult();
      updateMeasureUI();
      updateDiag();
    }
  }

  /* ============================================================
     Audio: motores
     ============================================================ */
  function cleanupAudio() {
    state.token++;
    state.calibrating = false;

    if (state.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = 0;
    }

    if (state.stream) {
      state.stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (_) { /* nada */ }
      });
      state.stream = null;
    }

    if (els.player) {
      try { els.player.pause(); } catch (_) { /* nada */ }
      try { els.player.srcObject = null; } catch (_) { /* nada */ }
    }

    ['source', 'highpass', 'antiEcho', 'compressor', 'gainNode', 'analyser', 'streamDest', 'silentGain'].forEach((key) => {
      if (state[key]) {
        try { state[key].disconnect(); } catch (_) { /* nada */ }
        state[key] = null;
      }
    });

    if (state.ctx) {
      try { state.ctx.close(); } catch (_) { /* nada */ }
      state.ctx = null;
    }

    state.data = null;
    state.level = 0;
    state.hotFrames = 0;
  }

  function resetSession() {
    const session = getSession();
    if (!session) return;
    // Truco para iOS: 'playback' y luego 'auto' devuelve el enrutado normal y la calidad.
    try { session.type = 'playback'; } catch (_) { /* nada */ }
    try { session.type = 'auto'; } catch (_) { /* nada */ }
  }

  async function requestWakeLock() {
    try {
      if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      if (state.wakeLock) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    } catch (_) {
      state.wakeLock = null;
    }
  }

  function releaseWakeLock() {
    try { if (state.wakeLock) state.wakeLock.release(); } catch (_) { /* nada */ }
    state.wakeLock = null;
  }

  function handleStartError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      showAlert('Permiso de micrófono denegado. En iPhone: Ajustes → Safari → Micrófono (o toca «aA» en la barra de Safari → Ajustes del sitio web → Micrófono → Permitir) y vuelve a intentarlo.', 'error');
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      showAlert('No se encontró un micrófono en este dispositivo.', 'error');
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      showAlert('El micrófono está siendo usado por otra app. Ciérrala e inténtalo de nuevo.', 'error');
    } else {
      const detail = err && err.message ? ` (${err.message})` : '';
      showAlert(`No se pudo iniciar el micrófono${detail}. Recarga la página e inténtalo otra vez.`, 'error');
    }
  }

  // Muchos parlantes Bluetooth traen micrófono de manos libres e iOS lo prefiere:
  // la voz llegaría desde el parlante, lejos y muy baja. Se pide el del iPhone.
  const PHONE_MIC = /iphone|ipad|ipod/i;
  async function preferPhoneMic(stream, constraints) {
    const track = stream.getAudioTracks()[0];
    if (settings.micSource !== 'phone' || !track || PHONE_MIC.test(track.label)) return stream;
    let target = null;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      target = list.find((d) => d.kind === 'audioinput' && d.deviceId && PHONE_MIC.test(d.label));
    } catch (_) { /* nada */ }
    if (!target) return stream;
    stream.getTracks().forEach((t) => t.stop());
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...constraints, deviceId: { exact: target.deviceId } },
        video: false,
      });
    } catch (_) {
      return navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
    }
  }

  async function start() {
    if (state.active || state.starting) return;
    hideAlert();

    if (!window.isSecureContext) {
      showAlert('Esta app necesita abrirse con HTTPS para poder usar el micrófono.', 'error');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      showAlert('Este navegador no permite usar el micrófono. Ábrela en Safari (iOS 14.3 o superior).', 'error');
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      showAlert('Este navegador no soporta Web Audio.', 'error');
      return;
    }

    state.starting = true;
    state.token++;
    const token = state.token;
    setPhase('starting');
    const session = getSession();

    try {
      // 1) En iOS conviene reiniciar la sesión en «auto» antes de pedir el micrófono.
      if (session) { try { session.type = 'auto'; } catch (_) { /* nada */ } }

      const wantsEcho = settings.echoCancellation;
      const wantsLowLatency = settings.lowLatency;
      const askLatency = wantsLowLatency && supportsLatencyConstraint();
      const audioConstraints = {
        echoCancellation: wantsEcho,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 1 },
      };
      if (askLatency) audioConstraints.latency = { ideal: 0 };

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video: false,
        });
      } catch (err) {
        // Algunos dispositivos rechazan las restricciones «ideales»: reintento simple.
        if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
          const simple = { echoCancellation: wantsEcho };
          if (askLatency) simple.latency = { ideal: 0 };
          stream = await navigator.mediaDevices.getUserMedia({
            audio: simple,
            video: false,
          });
        } else {
          throw err;
        }
      }
      if (token === state.token) stream = await preferPhoneMic(stream, audioConstraints);

      if (token !== state.token) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      state.stream = stream;

      // 2) Y después la pasamos a «play-and-record» para que la salida use el dispositivo externo.
      if (session) { try { session.type = 'play-and-record'; } catch (_) { /* nada */ } }

      const ctx = new AC({ latencyHint: 'interactive' });
      state.ctx = ctx;
      ctx.addEventListener('statechange', () => {
        // iOS usa «interrupted» cuando otra app o una llamada toma el audio.
        if (state.ctx === ctx && state.active && ctx.state !== 'running' && ctx.state !== 'closed') {
          setTimeout(recover, 700);
        }
      });
      await resumeContext(ctx);
      if (token !== state.token) {
        cleanupAudio();
        return;
      }

      // El anti-eco necesita AudioWorklet; si falta o falla, se usa la cadena clásica.
      let antiEcho = null;
      if ((settings.antiEcho || settings.singing) && ctx.audioWorklet && typeof window.AudioWorkletNode === 'function') {
        try {
          await ctx.audioWorklet.addModule('./js/antifeedback-worklet.js');
          if (token !== state.token) return;
          antiEcho = new AudioWorkletNode(ctx, 'anti-feedback', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 1,
            channelCountMode: 'explicit',
            processorOptions: { singing: settings.singing },
          });
          antiEcho.parameters.get('gain').value = dbToLin(settings.gainDb);
          antiEcho.port.onmessage = (event) => {
            const msg = event.data || {};
            const now = performance.now();
            if (msg.type === 'ready' && token === state.token) {
              state.calibrating = false;
              if (state.active) setPhase('active');
            }
            if (msg.type === 'howl' && state.active && now - state.lastFeedbackAt > 9000) {
              state.lastFeedbackAt = now;
              showAlert('Acople detectado: bajé el volumen un momento. Aleja el iPhone del parlante o baja su volumen.', 'warn', 4500);
            }
          };
        } catch (_) {
          antiEcho = null;
        }
        if (token !== state.token) return;
        state.calibrating = !!antiEcho && settings.singing;
      }

      // Cadena: micrófono → filtro de graves → [anti-eco | limitador] → refuerzo → salida
      // El medidor va en una rama paralela para no formar parte de la ruta de audio.
      const source = ctx.createMediaStreamSource(stream);

      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 90;
      highpass.Q.value = 0.707;

      const gainNode = ctx.createGain();
      gainNode.gain.value = antiEcho ? 1 : dbToLin(settings.gainDb);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.3;

      source.connect(highpass);
      let tail = highpass;
      let compressor = null;

      if (antiEcho) {
        // Incluye volumen y limitador propios, sin retardo añadido.
        highpass.connect(antiEcho);
        tail = antiEcho;
      } else if (!wantsLowLatency) {
        // El compresor añade ~6 ms de look-ahead; en modo baja latencia se omite.
        compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -10;
        compressor.knee.value = 8;
        compressor.ratio.value = 12;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.25;
        highpass.connect(compressor);
        tail = compressor;
      }

      tail.connect(gainNode);
      gainNode.connect(analyser); // rama paralela: solo mide

      let streamDest = null;
      let silentGain = null;
      if (settings.outputRoute === 'media') {
        // Ruta multimedia: sale por un <audio> para quedarse en la ruta multimedia (A2DP) del parlante.
        streamDest = ctx.createMediaStreamDestination();
        gainNode.connect(streamDest);
        // Conexión silenciosa para que el grafo siga activo en todos los navegadores.
        silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        gainNode.connect(silentGain);
        silentGain.connect(ctx.destination);
      } else {
        gainNode.connect(ctx.destination);
      }

      state.source = source;
      state.highpass = highpass;
      state.antiEcho = antiEcho;
      state.compressor = compressor;
      state.gainNode = gainNode;
      state.analyser = analyser;
      state.streamDest = streamDest;
      state.silentGain = silentGain;
      state.useFloat = typeof analyser.getFloatTimeDomainData === 'function';
      state.data = state.useFloat
        ? new Float32Array(analyser.fftSize)
        : new Uint8Array(analyser.fftSize);

      if (streamDest) {
        if (!els.player) {
          throw new Error('este navegador no permite la ruta multimedia; cambia la ruta a «Directa» e inténtalo de nuevo');
        }
        els.player.srcObject = streamDest.stream;
        try {
          await els.player.play();
        } catch (_) {
          throw new Error('no se pudo activar la ruta multimedia de salida; cambia la ruta a «Directa» e inténtalo de nuevo');
        }
      }
      if (token !== state.token) {
        cleanupAudio();
        return;
      }

      const track = stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (!state.active || state.stream !== stream) return;
          if (document.visibilityState !== 'visible') {
            stop();
            state.resumePending = true;
          } else {
            stop('El micrófono se desconectó.');
          }
        });
      }

      state.active = true;
      state.starting = false;
      state.level = 0;
      state.hotFrames = 0;

      setPhase('active');
      requestWakeLock();
      markProgress('mic', true);
      refreshDevices();
      state.raf = requestAnimationFrame(tick);
    } catch (err) {
      if (token !== state.token) return;
      state.starting = false;
      cleanupAudio();
      resetSession();
      setPhase('idle');
      resetMeter();
      handleStartError(err);
    }
  }

  function stop(message) {
    const wasRunning = state.active || state.starting;
    cleanupAudio();
    resetSession();
    releaseWakeLock();
    state.active = false;
    state.starting = false;
    setPhase('idle');
    resetMeter();
    if (wasRunning && message) showAlert(message, 'info', 4000);
  }

  // resume() puede quedarse esperando en iOS: no se espera más de lo necesario.
  async function resumeContext(ctx) {
    if (ctx.state === 'running' || ctx.state === 'closed') return;
    await Promise.race([
      ctx.resume().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }

  // Recupera el micrófono cuando iOS lo cortó (otra app, llamada, segundo plano).
  async function recover() {
    if (document.visibilityState !== 'visible' || state.starting || state.recovering || state.measuring) return;
    if (!state.active && !state.resumePending) return;
    state.recovering = true;
    try {
      if (state.active && state.ctx) {
        const token = state.token;
        await resumeContext(state.ctx);
        if (token !== state.token) return;
        const track = state.stream && state.stream.getAudioTracks()[0];
        const healthy = state.ctx.state === 'running' && track && track.readyState === 'live' && !track.muted;
        if (healthy) return;
        if (performance.now() - state.lastRecoverAt > 5000) {
          state.lastRecoverAt = performance.now();
          await restart();
        }
      } else {
        state.resumePending = false;
        state.lastRecoverAt = performance.now();
        await start();
      }
      if (state.active && state.ctx && state.ctx.state !== 'running') {
        showAlert('El iPhone pausó el micrófono. Toca la pantalla para reactivarlo.', 'warn', 6000);
      }
    } finally {
      state.recovering = false;
    }
  }

  async function restart() {
    if (!state.active && !state.starting) return;
    stop();
    await start();
  }

  /* ============================================================
     Tono de prueba de salida
     ============================================================ */
  async function playTone() {
    if (state.active || state.starting || state.toning) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      showAlert('Este navegador no permite reproducir audio.', 'error', 3500);
      return;
    }
    hideAlert();
    state.toning = true;
    els.toneBtn.disabled = true;
    els.toneLabel.textContent = 'Reproduciendo tono…';
    const session = getSession();
    let ctx = null;
    let toneDest = null;

    try {
      if (session) { try { session.type = 'playback'; } catch (_) { /* nada */ } }
      ctx = new AC();
      await ctx.resume();

      const t0 = ctx.currentTime + 0.06;
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, t0);
      master.gain.exponentialRampToValueAtTime(0.3, t0 + 0.07);
      master.gain.setValueAtTime(0.3, t0 + 0.95);
      master.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.18);

      if (settings.outputRoute === 'media' && els.player) {
        // El tono de prueba sale por la misma ruta multimedia que usará el micrófono.
        toneDest = ctx.createMediaStreamDestination();
        master.connect(toneDest);
        els.player.srcObject = toneDest.stream;
        await els.player.play();
      } else {
        master.connect(ctx.destination);
      }

      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = freq;

        const g = ctx.createGain();
        const start = t0 + i * 0.22;
        g.gain.setValueAtTime(0.0001, start);
        g.gain.exponentialRampToValueAtTime(0.5, start + 0.03);
        g.gain.setValueAtTime(0.5, start + 0.15);
        g.gain.exponentialRampToValueAtTime(0.0001, start + 0.21);

        osc.connect(g);
        g.connect(master);
        osc.start(t0);
        osc.stop(t0 + 1.25);
      });

      await new Promise((resolve) => setTimeout(resolve, 1400));
    } catch (_) {
      showAlert('No se pudo reproducir el tono de prueba.', 'error', 3500);
    } finally {
      if (toneDest && els.player) {
        try { els.player.pause(); } catch (_) { /* nada */ }
        try { els.player.srcObject = null; } catch (_) { /* nada */ }
      }
      if (ctx) { try { await ctx.close(); } catch (_) { /* nada */ } }
      if (session) { try { session.type = 'auto'; } catch (_) { /* nada */ } }
      state.toning = false;
      els.toneLabel.textContent = 'Probar salida de audio';
      els.toneBtn.disabled = state.active || state.starting;
    }
  }

  /* ============================================================
     Primeros pasos (onboarding)
     ============================================================ */
  function isStandalone() {
    const iosStandalone = window.navigator.standalone === true;
    const displayStandalone = !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    return iosStandalone || displayStandalone;
  }

  function saveProgress() {
    safeWrite(PROGRESS_KEY, progress);
  }

  function renderOnboarding() {
    if (isStandalone()) progress.installed = true;

    if (progress.speaker && progress.mic && progress.installed) {
      els.onboarding.hidden = true;
      return;
    }
    els.onboarding.hidden = false;

    const order = ['speaker', 'mic', 'install'];
    const current = order.find((key) => !progress[key]);

    els.steps.forEach((step) => {
      const key = step.dataset.step;
      step.classList.toggle('done', progress[key] === true);
      step.classList.toggle('now', key === current);
    });

    if (els.stepsProgress) {
      $$('i', els.stepsProgress).forEach((dot, i) => {
        const key = order[i];
        dot.classList.toggle('done', progress[key] === true);
        dot.classList.toggle('now', key === current);
      });
    }

    if (progress.installed) {
      installHelpOpen = false;
      els.installHelp.hidden = true;
      els.installHelpBtn.disabled = true;
      els.installHelpBtn.textContent = 'Instalada';
    } else {
      els.installHelpBtn.disabled = false;
      els.installHelpBtn.textContent = installHelpOpen ? 'Ocultar pasos' : 'Cómo instalarla';
      els.installHelp.hidden = !installHelpOpen;
    }
  }

  function markProgress(key, value) {
    if (progress[key] === value) {
      renderOnboarding();
      return;
    }
    progress[key] = value;
    saveProgress();
    renderOnboarding();
  }

  function loadProgress() {
    const saved = safeRead(PROGRESS_KEY, {});
    progress.speaker = saved.speaker === true;
    progress.mic = saved.mic === true;
    progress.installed = saved.installed === true || isStandalone();
  }

  /* ============================================================
     Eventos
     ============================================================ */
  function bindEvents() {
    els.micBtn.addEventListener('click', async () => {
      if (state.starting) return;
      state.resumePending = false;
      if (state.active) {
        stop();
      } else {
        await start();
      }
    });

    els.gain.addEventListener('input', () => {
      const value = Number(els.gain.value);
      settings.gainDb = Number.isFinite(value) ? Math.min(GAIN_MAX, Math.max(GAIN_MIN, value)) : 4;
      updateGainUI();
      safeWrite(SETTINGS_KEY, settings);
    });

    els.echoToggle.addEventListener('click', async () => {
      settings.echoCancellation = !settings.echoCancellation;
      safeWrite(SETTINGS_KEY, settings);
      updateEchoUI();
      state.latencyResult = null;
      renderMeasureResult();
      if (state.active || state.starting) {
        // El enrutado de iOS cambia con esta opción: reiniciamos la captura.
        await restart();
      }
    });

    if (els.singingToggle) {
      els.singingToggle.addEventListener('click', async () => {
        settings.singing = !settings.singing;
        safeWrite(SETTINGS_KEY, settings);
        updateSingingUI();
        if (state.active || state.starting) {
          await restart();
        } else {
          updateDiag();
        }
      });
    }

    if (els.antiEchoToggle) {
      els.antiEchoToggle.addEventListener('click', async () => {
        settings.antiEcho = !settings.antiEcho;
        safeWrite(SETTINGS_KEY, settings);
        updateAntiEchoUI();
        if (state.active || state.starting) {
          await restart();
        } else {
          updateDiag();
        }
      });
    }

    if (els.lowLatencyToggle) {
      els.lowLatencyToggle.addEventListener('click', async () => {
        settings.lowLatency = !settings.lowLatency;
        safeWrite(SETTINGS_KEY, settings);
        updateLowLatencyUI();
        state.latencyResult = null;
        renderMeasureResult();
        if (state.active || state.starting) {
          // Cambia la cadena de audio (con o sin limitador): reiniciamos.
          await restart();
        } else {
          updateDiag();
        }
      });
    }

    if (els.micSelect) {
      els.micSelect.addEventListener('change', async () => {
        settings.micSource = els.micSelect.value === 'auto' ? 'auto' : 'phone';
        safeWrite(SETTINGS_KEY, settings);
        updateMicUI();
        if (state.active || state.starting) await restart();
      });
    }

    if (els.routeSelect) {
      els.routeSelect.addEventListener('change', async () => {
        settings.outputRoute = els.routeSelect.value === 'media' ? 'media' : 'direct';
        safeWrite(SETTINGS_KEY, settings);
        updateRouteUI();
        state.latencyResult = null;
        renderMeasureResult();
        if (state.active || state.starting) {
          // Cambia el destino de la salida: reiniciamos.
          await restart();
        } else {
          updateDiag();
        }
      });
    }

    if (els.diag) {
      els.diag.addEventListener('toggle', () => {
        if (els.diag.open) {
          updateDiag();
          refreshDevices();
        }
      });
    }

    if (els.measureBtn) {
      els.measureBtn.addEventListener('click', measureLatency);
    }

    els.toneBtn.addEventListener('click', playTone);

    els.speakerDone.addEventListener('click', () => markProgress('speaker', true));

    els.installHelpBtn.addEventListener('click', () => {
      installHelpOpen = !installHelpOpen;
      renderOnboarding();
    });

    els.installDone.addEventListener('click', () => {
      installHelpOpen = false;
      markProgress('installed', true);
    });

    els.skipOnboarding.addEventListener('click', () => {
      progress.speaker = true;
      progress.mic = true;
      progress.installed = true;
      installHelpOpen = false;
      saveProgress();
      renderOnboarding();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      // Al volver de otra app iOS puede haber cortado el audio: se le da un momento y se recupera.
      setTimeout(recover, 600);
      if (!state.active) return;
      if (!state.wakeLock) requestWakeLock();
      if (settings.outputRoute === 'media' && els.player && els.player.paused) {
        els.player.play().catch(() => {});
      }
    });

    window.addEventListener('pagehide', () => {
      if (state.active || state.starting) {
        stop();
        state.resumePending = true;
      }
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) setTimeout(recover, 600);
    });

    // Si iOS exige un toque para reanudar el audio, sirve cualquiera.
    document.addEventListener('pointerdown', (event) => {
      if (els.micBtn.contains(event.target)) return;
      if (state.active && state.ctx && state.ctx.state !== 'running' && state.ctx.state !== 'closed') {
        state.ctx.resume().catch(() => {});
      }
    });
  }

  /* ============================================================
     Arranque
     ============================================================ */
  function init() {
    buildMeter();

    const savedSettings = safeRead(SETTINGS_KEY, {});
    if (typeof savedSettings.gainDb === 'number' && Number.isFinite(savedSettings.gainDb)) {
      settings.gainDb = Math.min(GAIN_MAX, Math.max(GAIN_MIN, Math.round(savedSettings.gainDb)));
    }
    if (typeof savedSettings.echoCancellation === 'boolean') {
      settings.echoCancellation = savedSettings.echoCancellation;
    }
    if (typeof savedSettings.singing === 'boolean') {
      settings.singing = savedSettings.singing;
    }
    if (typeof savedSettings.antiEcho === 'boolean') {
      settings.antiEcho = savedSettings.antiEcho;
    }
    if (typeof savedSettings.lowLatency === 'boolean') {
      settings.lowLatency = savedSettings.lowLatency;
    }
    if (savedSettings.outputRoute === 'direct' || savedSettings.outputRoute === 'media') {
      settings.outputRoute = savedSettings.outputRoute;
    }

    if (savedSettings.micSource === 'auto') settings.micSource = 'auto';

    loadProgress();
    updateGainUI();
    updateEchoUI();
    updateSingingUI();
    updateAntiEchoUI();
    updateLowLatencyUI();
    updateRouteUI();
    setPhase('idle');
    renderOnboarding();
    bindEvents();

    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => { /* sin conexión o file:// */ });
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
