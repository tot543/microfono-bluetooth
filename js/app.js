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
    toneBtn: $('#toneBtn'),
    toneLabel: $('#toneLabel'),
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

  const settings = { gainDb: 4, echoCancellation: true };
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
    gainNode: null,
    analyser: null,
    data: null,
    useFloat: true,
    raf: 0,
    segments: [],
    level: 0,
    hotFrames: 0,
    lastFeedbackAt: 0,
    wakeLock: null,
    alertTimer: 0,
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
        showAlert('Posible acople: aleja el iPhone del parlante o baja el refuerzo de voz.', 'warn', 4500);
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

    if (phase === 'active') {
      els.statusText.textContent = 'En vivo';
      els.heroTitle.textContent = 'Estás en vivo';
      els.heroSub.textContent = 'Habla con calma: tu voz sale por el parlante.';
    } else if (phase === 'starting') {
      els.statusText.textContent = 'Conectando…';
      els.heroTitle.textContent = 'Encendiendo…';
      els.heroSub.textContent = 'Si el iPhone lo pide, permite el acceso al micrófono.';
    } else {
      els.statusText.textContent = 'Listo';
      els.heroTitle.textContent = 'Toca para hablar';
      els.heroSub.textContent = 'Tu voz saldrá por el parlante Bluetooth conectado.';
    }
  }

  function updateGainUI() {
    const db = settings.gainDb;
    els.gain.value = String(db);
    els.gainVal.textContent = `${db > 0 ? '+' : ''}${db} dB`;
    const pct = (db / 12) * 100;
    els.gain.style.setProperty('--fill', `${pct}%`);
    if (state.gainNode && state.ctx) {
      try {
        state.gainNode.gain.setTargetAtTime(dbToLin(db), state.ctx.currentTime, 0.03);
      } catch (_) { /* contexto cerrado */ }
    }
  }

  function updateEchoUI() {
    els.echoToggle.setAttribute('aria-checked', String(settings.echoCancellation));
    els.echoSub.textContent = settings.echoCancellation
      ? 'Mantiene el sonido en el parlante y reduce acoples.'
      : 'Voz más natural, pero en iPhone puede salir por el auricular interno.';
  }

  /* ============================================================
     Audio: motores
     ============================================================ */
  function cleanupAudio() {
    state.token++;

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

    ['source', 'highpass', 'compressor', 'gainNode', 'analyser'].forEach((key) => {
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
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: wantsEcho,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: { ideal: 1 },
          },
          video: false,
        });
      } catch (err) {
        // Algunos dispositivos rechazan las restricciones «ideales»: reintento simple.
        if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: wantsEcho },
            video: false,
          });
        } else {
          throw err;
        }
      }

      if (token !== state.token) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      state.stream = stream;

      // 2) Y después la pasamos a «play-and-record» para que la salida use el dispositivo externo.
      if (session) { try { session.type = 'play-and-record'; } catch (_) { /* nada */ } }

      const ctx = new AC({ latencyHint: 'interactive' });
      state.ctx = ctx;
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch (_) { /* nada */ }
      }
      if (token !== state.token) {
        cleanupAudio();
        return;
      }

      // Cadena: micrófono → filtro de graves → limitador → refuerzo → medidor → salida
      const source = ctx.createMediaStreamSource(stream);

      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 90;
      highpass.Q.value = 0.707;

      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -10;
      compressor.knee.value = 8;
      compressor.ratio.value = 12;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.25;

      const gainNode = ctx.createGain();
      gainNode.gain.value = dbToLin(settings.gainDb);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.3;

      source.connect(highpass);
      highpass.connect(compressor);
      compressor.connect(gainNode);
      gainNode.connect(analyser);
      analyser.connect(ctx.destination);

      state.source = source;
      state.highpass = highpass;
      state.compressor = compressor;
      state.gainNode = gainNode;
      state.analyser = analyser;
      state.useFloat = typeof analyser.getFloatTimeDomainData === 'function';
      state.data = state.useFloat
        ? new Float32Array(analyser.fftSize)
        : new Uint8Array(analyser.fftSize);

      const track = stream.getAudioTracks()[0];
      if (track) {
        track.addEventListener('ended', () => {
          if (state.active) stop('El micrófono se desconectó.');
        });
      }

      state.active = true;
      state.starting = false;
      state.level = 0;
      state.hotFrames = 0;

      setPhase('active');
      requestWakeLock();
      markProgress('mic', true);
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
      master.connect(ctx.destination);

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
      if (state.active) {
        stop();
      } else {
        await start();
      }
    });

    els.gain.addEventListener('input', () => {
      const value = Number(els.gain.value);
      settings.gainDb = Number.isFinite(value) ? Math.min(12, Math.max(0, value)) : 4;
      updateGainUI();
      safeWrite(SETTINGS_KEY, settings);
    });

    els.echoToggle.addEventListener('click', async () => {
      settings.echoCancellation = !settings.echoCancellation;
      safeWrite(SETTINGS_KEY, settings);
      updateEchoUI();
      if (state.active || state.starting) {
        // El enrutado de iOS cambia con esta opción: reiniciamos la captura.
        await restart();
      }
    });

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
      if (document.visibilityState !== 'visible' || !state.active) return;
      if (!state.wakeLock) requestWakeLock();
      // Al volver de segundo plano iOS puede suspender el contexto: lo reanudamos.
      if (state.ctx && state.ctx.state === 'suspended') {
        state.ctx.resume().catch(() => {});
      }
    });

    window.addEventListener('pagehide', () => {
      if (state.active || state.starting) stop();
    });
  }

  /* ============================================================
     Arranque
     ============================================================ */
  function init() {
    buildMeter();

    const savedSettings = safeRead(SETTINGS_KEY, {});
    if (typeof savedSettings.gainDb === 'number' && Number.isFinite(savedSettings.gainDb)) {
      settings.gainDb = Math.min(12, Math.max(0, Math.round(savedSettings.gainDb)));
    }
    if (typeof savedSettings.echoCancellation === 'boolean') {
      settings.echoCancellation = savedSettings.echoCancellation;
    }

    loadProgress();
    updateGainUI();
    updateEchoUI();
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
