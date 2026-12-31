/* Micrófono BT — karaoke con YouTube dentro de la app.
   Usa el reproductor oficial incrustado de YouTube. Nada de YouTube se carga
   hasta que se abre un video. */
(() => {
  'use strict';

  const form = document.getElementById('karaokeForm');
  if (!form) return; // HTML antiguo en caché
  const input = document.getElementById('karaokeInput');
  const button = document.getElementById('karaokeGo');
  const note = document.getElementById('karaokeNote');
  const stage = document.getElementById('karaokeStage');
  const closeBtn = document.getElementById('karaokeClose');
  const DEFAULT_NOTE = note.textContent;

  let player = null;
  let apiPromise = null;
  let request = 0;

  function startSeconds(value) {
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(value || '');
    return m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
  }

  // Acepta enlaces de YouTube, también dentro de un texto compartido.
  function parseVideo(text) {
    const match = /(?:^|[\s/(])((?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/\S+)/i.exec(text);
    if (!match) return null;
    let url;
    try { url = new URL(`https://${match[1]}`); } catch (_) { return null; }
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter(Boolean);
    let id = url.searchParams.get('v');
    if (/(^|\.)youtu\.be$/.test(host)) id = parts[0];
    else if (['shorts', 'live', 'embed'].includes(parts[0])) id = parts[1];
    if (!/^[\w-]{11}$/.test(id || '')) return null;
    return { id, start: startSeconds(url.searchParams.get('t') || url.searchParams.get('start')) };
  }

  function say(text, warn) {
    note.textContent = text;
    note.dataset.tone = warn ? 'warn' : '';
  }

  function loadApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (apiPromise) return apiPromise;
    apiPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const fail = () => { clearTimeout(timer); script.remove(); apiPromise = null; reject(new Error('sin conexión')); };
      const timer = setTimeout(fail, 12000);
      window.onYouTubeIframeAPIReady = () => { clearTimeout(timer); resolve(); };
      script.src = 'https://www.youtube.com/iframe_api';
      script.onerror = fail;
      document.head.appendChild(script);
    });
    return apiPromise;
  }

  function closeVideo() {
    request++;
    if (player) { try { player.destroy(); } catch (_) { /* nada */ } player = null; }
    stage.replaceChildren();
    stage.hidden = true;
    closeBtn.hidden = true;
    say(DEFAULT_NOTE);
  }

  async function openVideo(video) {
    closeVideo();
    const mine = request;
    say('Cargando el video…');
    try {
      await loadApi();
    } catch (_) {
      if (mine === request) say('No se pudo conectar con YouTube. Revisa tu internet e inténtalo otra vez.', true);
      return;
    }
    if (mine !== request) return;
    const holder = document.createElement('div');
    stage.appendChild(holder);
    stage.hidden = false;
    closeBtn.hidden = false;
    player = new window.YT.Player(holder, {
      width: '100%',
      height: '100%',
      host: 'https://www.youtube-nocookie.com',
      videoId: video.id,
      playerVars: { playsinline: 1, rel: 0, start: video.start, origin: window.location.origin },
      events: {
        onReady: () => {
          if (mine === request) say('Enciende el micrófono primero y después toca ▶ en el video.');
        },
        onError: (event) => {
          if (mine !== request) return;
          const blocked = event.data === 101 || event.data === 150;
          closeVideo();
          say(blocked
            ? 'Ese video no permite verse fuera de YouTube. Prueba otra versión del karaoke.'
            : 'YouTube no pudo abrir ese video. Prueba con otro enlace.', true);
        },
      },
    });
  }

  function refreshButton() {
    const text = input.value.trim();
    button.textContent = text && !parseVideo(text) ? 'Buscar' : 'Abrir';
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    input.blur();
    if (!text) { say('Escribe una canción o pega un enlace de YouTube.', true); return; }
    const video = parseVideo(text);
    if (video) { openVideo(video); return; }
    if (/^https?:\/\//i.test(text)) { say('Ese enlace no es de un video de YouTube.', true); return; }
    const query = /karaoke/i.test(text) ? text : `${text} karaoke`;
    window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, '_blank', 'noopener');
    input.value = '';
    refreshButton();
    say('En YouTube: abre el karaoke, toca Compartir → Copiar enlace, vuelve aquí y pégalo.');
  });
  input.addEventListener('input', refreshButton);
  input.addEventListener('paste', () => setTimeout(() => {
    refreshButton();
    const video = parseVideo(input.value);
    if (video) { input.blur(); openVideo(video); }
  }, 0));
  closeBtn.addEventListener('click', () => { closeVideo(); input.value = ''; refreshButton(); });
})();
