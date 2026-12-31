# Micrófono BT

**Tu iPhone como micrófono inalámbrico para cualquier parlante Bluetooth.**

Es una web app (PWA) instalable: captura el micrófono del iPhone y reproduce tu voz, en tiempo real, por el parlante Bluetooth que tengas conectado. Sin cuentas, sin anuncios y sin enviar audio a ningún servidor.

## Ábrela en tu iPhone

1. En el iPhone, conecta primero el parlante por **Ajustes → Bluetooth**.
2. Abre la app en **Safari**: https://tot543.github.io/microfono-bluetooth/
3. Toca el botón grande, **permite el micrófono** y habla.
4. Opcional: **Compartir → Añadir a pantalla de inicio** para usarla como una app a pantalla completa.

> El micrófono solo funciona en contextos seguros (HTTPS o localhost). Por eso la app está publicada en GitHub Pages.

## Cómo funciona

```
Micrófono del iPhone
   → filtro de graves (90 Hz)
   → limitador / compresor
   → refuerzo de voz (+0 a +12 dB)
   → medidor de nivel
   → salida de audio (parlante Bluetooth emparejado)
```

- **Enrutado en iOS:** antes de pedir el micrófono se reinicia la sesión de audio (`navigator.audioSession.type = 'auto'`), y después de obtenerlo se pasa a `'play-and-record'`. Al detener se restaura con `'playback'` y `'auto'`. Es el truco conocido para que iOS saque el sonido por el dispositivo externo en lugar del auricular interno.
- **Cancelación de eco:** al activarla, iOS usa su ruta de voz (el sonido suele salir por el altavoz/Bluetooth) y reduce acoples; al desactivarla el audio es más natural, pero en iPhone puede salir por el auricular interno. Si tu voz no suena por el parlante, prueba a cambiar esta opción.
- **Anti-acople:** si el nivel de salida se mantiene casi al máximo durante ~1,5 s, la app avisa para que alejes el iPhone del parlante o bajes el refuerzo.
- **Pantalla encendida:** mientras el micrófono está activo se solicita un *Wake Lock* para que la pantalla no se apague (si el iPhone se bloquea o la app pasa a segundo plano, iOS suspende el audio).
- **Sin conexión:** un service worker guarda la app en caché; tras la primera visita funciona aunque no haya internet.

## Limitaciones importantes (léelas)

- **Retardo Bluetooth:** el audio inalámbrico añade unos **150–300 ms**. Sirve para hablar, anuncios, presentaciones o perifoneo; **no** para cantar o tocar música en vivo.
- **El retardo depende del parlante** y de la ruta que elija iOS (A2DP o HFP). Los parlantes con función de manos libres (HFP) suelen recibir la voz en modo "llamada" (calidad telefónica); es normal.
- **Alcance:** el del Bluetooth del iPhone, normalmente ~10 m sin obstáculos.
- **No es un micrófono Bluetooth real:** el iPhone no se anuncia como micrófono; la app hace de puente entre el micrófono del iPhone y el parlante emparejado.
- **Segundo plano:** el audio se corta si bloqueas la pantalla o sales de Safari. Mantén la app abierta.
- **iOS manda en el enrutado:** Safari no permite elegir el dispositivo de salida ni forzar el altavoz. Si con tu parlante el sonido sale por el auricular del iPhone, prueba la opción de cancelación de eco; si aun así no va, la alternativa fiable es una app nativa (requiere compilarla con Xcode en un Mac).

## Estructura

```
index.html              Interfaz (español)
css/styles.css          Estilos (móvil primero, modo oscuro)
js/app.js               Motor de audio, medidor, ajustes y primeros pasos
sw.js                   Service worker (caché sin conexión)
manifest.webmanifest    Manifiesto PWA
icons/                  Iconos 180, 192, 512 y maskable
tools/make-icons.ps1    Genera los iconos PNG con System.Drawing
tools/serve.mjs         Servidor local de pruebas (http://localhost:5173)
```

## Desarrollo

```bash
# Probarla en el ordenador (el micrófono funciona en localhost)
node tools/serve.mjs

# Regenerar iconos (Windows)
powershell -ExecutionPolicy Bypass -File tools/make-icons.ps1
```

Para publicar cambios: sube el commit a `main`; GitHub Pages se actualiza solo. Si cambias archivos cacheados, sube la versión de `CACHE` en `sw.js` (por ejemplo `microfono-bt-v2`) para que los iPhone descarguen la nueva.

## Privacidad

Todo ocurre en el dispositivo: no hay servidor propio, ni analítica, ni cuentas. El audio no se graba ni se envía a ninguna parte.
