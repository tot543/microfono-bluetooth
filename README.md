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
   → anti-eco del parlante   (con volumen y limitador propios; si se desactiva: compresor, salvo en «Baja latencia»)
   → volumen del micrófono (−12 a +24 dB)
   → salida: Web Audio directo  o  <audio> (ruta multimedia)
```

El medidor de nivel va en una rama paralela: no forma parte de la ruta de audio.

- **Enrutado en iOS:** antes de pedir el micrófono se reinicia la sesión de audio (`navigator.audioSession.type = 'auto'`), y después de obtenerlo se pasa a `'play-and-record'`. Al detener se restaura con `'playback'` y `'auto'`. Es el truco conocido para que iOS saque el sonido por el dispositivo externo en lugar del auricular interno.
- **Anti-eco del parlante:** un `AudioWorklet` toma como referencia lo que la app envía al parlante, aprende cómo vuelve al micrófono (hasta ~0,5 s de retardo) y lo resta antes de reenviarlo. Suma un supresor, un desplazamiento de 5 Hz y una guardia que baja el volumen si detecta acople. Corta las repeticiones en bucle; no elimina el retardo con el que el parlante emite tu voz una vez. Probado solo en simulación (`node tools/test-antifeedback.mjs`), no en un iPhone físico.
- **Modo canto:** al encender emite un «shhh» de 2 s para medir la respuesta parlante → sala → micrófono y poder restarla sin alterar la afinación. Después aclara la voz (menos caja, más presencia y agudos), empareja el volumen y silencia el micrófono en las pausas. No añade reverberación. Conviene calibrar con la música en pausa y repetirlo (apagar y encender) si el parlante cambia de sitio. Probado en simulación, no en un iPhone físico.
- **Karaoke con YouTube:** pega el enlace de un video y se ve dentro de la app con el reproductor oficial, para no salir (al abrir otra app, iOS corta el micrófono). Si escribes una canción, abre la búsqueda en YouTube para copiar el enlace. Algunos videos no permiten verse fuera de YouTube. La app no puede leer el audio de YouTube, así que el anti-eco no lo usa como referencia.
- **Reconexión:** al volver de otra app o tras una llamada, intenta recuperar el micrófono; si iOS exige un toque, lo avisa.
- **Cancelación de eco:** al activarla, iOS usa su ruta de voz (el sonido suele salir por el altavoz/Bluetooth) y reduce acoples; al desactivarla el audio es más natural, pero en iPhone puede salir por el auricular interno. Si tu voz no suena por el parlante, prueba a cambiar esta opción.
- **Baja latencia (experimental):** quita el `DynamicsCompressorNode` de la ruta (el compresor añade ~6 ms de look-ahead), pide `latency: { ideal: 0 }` a la captura si el navegador lo admite y deja el analizador en paralelo. Es lo único que la app puede recortar de verdad; el retardo del Bluetooth no cambia.
- **Volumen del micrófono (−12 a +24 dB):** es un control digital de la app; iOS no da a las webs un volumen de entrada del micrófono (el modo «Aislamiento de voz» es solo para llamadas y FaceTime). Atenuar reduce lo que sale por el parlante —y con ello la copia retardada y el riesgo de acople—, pero no cambia el retardo; si después subes el volumen del parlante para compensar, el eco vuelve a oírse igual.
- **Ruta de salida:** «Directa» usa `AudioContext.destination` (la más rápida). «Multimedia» pasa el audio por un `<audio>` con `MediaStream` (truco probado en Android para que el sonido se quede en la ruta A2DP del parlante). Puede añadir retardo; pruébala solo si la directa no suena por el parlante.
- **Diagnóstico y latencia:** muestra lo que el navegador informa de verdad (etiqueta y ajustes reales de la pista, dispositivos de audio que ve, `baseLatency`, `outputLatency`, sesión de audio iOS). No suma cifras ni inventa el retardo total.
- **Medir retardo real (eco):** con el micrófono encendido, la app silencia la voz unos segundos y reproduce 5 barridos cortos (40 ms, 800–3800 Hz). Un `AudioWorklet` graba lo que vuelve por el micrófono con su número de fotograma del contexto de audio, y la app busca el eco por correlación cruzada. Descuenta el tiempo de vuelo del aire (30 cm ≈ 0,9 ms) y muestra la mediana y la dispersión. Ese valor sí incluye el tramo Bluetooth (y, en la ruta Multimedia, el búfer del `<audio>`), así que sirve para comparar ajustes. Si la cancelación de eco de iOS suprime el barrido, la app lo indica y sugiere desactivarla para medir.
- **Anti-acople:** si el nivel de salida se mantiene casi al máximo durante ~1,5 s, la app avisa para que alejes el iPhone del parlante o bajes el refuerzo.
- **Pantalla encendida:** mientras el micrófono está activo se solicita un *Wake Lock* para que la pantalla no se apague (si el iPhone se bloquea o la app pasa a segundo plano, iOS suspende el audio).
- **Sin conexión:** un service worker guarda la app en caché; tras la primera visita funciona aunque no haya internet.

## Limitaciones importantes (léelas)

- **Retardo Bluetooth:** el audio inalámbrico añade unos **100–300 ms** y depende del perfil (A2DP o HFP), del códec (AAC/SBC), del búfer y del DSP del parlante. En iPhone, WebKit configura la sesión `play-and-record` con `AllowBluetooth` (HFP) y `AllowBluetoothA2DP` a la vez, e iOS da prioridad a HFP si el parlante lo admite; una página web no puede elegir perfil, códec ni dispositivo de salida. La cancelación de eco del navegador limpia la señal que capta el micrófono, pero no puede borrar la copia retardada que el parlante ya emite hacia tus oídos: no hay procesado en la web que quite el eco que oyes. La app solo controla su parte (unos pocos ms; el compresor se omite en «Baja latencia») y sirve para hablar, anuncios, presentaciones o perifoneo; **no** para cantar o tocar música en vivo. Si el parlante tiene entrada AUX/USB, un cable elimina el retardo.
- **El modo voz (HFP) tampoco es instantáneo:** en una prueba de 2026 el recorrido completo por HFP rondaba los 168 ms de mediana. Aun así, la medición integrada permite comprobar si tu combinación de parlante y ajustes (cancelación de eco, ruta, baja latencia) da un valor menor que otro.
- **Crujidos en iOS 26.x:** WebKit registró un fallo (bug 326286) por el que la reproducción crujía mientras había captura con cancelación de eco activa en iOS 26.2–27.0; se corrigió en 27.2. Si notas crujidos, prueba «Cancelación de eco» desactivada o actualiza iOS.
- **Modo baja latencia:** al quitar el limitador, sube el volumen del micrófono poco a poco y mantén el volumen del parlante bajo hasta comprobar que no satura.
- **El retardo depende del parlante** y de la ruta que elija iOS (A2DP o HFP). Los parlantes con función de manos libres (HFP) suelen recibir la voz en modo "llamada" (calidad telefónica); es normal.
- **Alcance:** el del Bluetooth del iPhone, normalmente ~10 m sin obstáculos.
- **No es un micrófono Bluetooth real:** el iPhone no se anuncia como micrófono; la app hace de puente entre el micrófono del iPhone y el parlante emparejado.
- **Segundo plano:** el audio se corta si bloqueas la pantalla o sales de Safari. Mantén la app abierta.
- **iOS manda en el enrutado:** Safari no permite elegir el dispositivo de salida ni forzar el altavoz. Si con tu parlante el sonido sale por el auricular del iPhone, prueba a cambiar la cancelación de eco y la ruta de salida; si aun así no va, la alternativa fiable es una app nativa (requiere compilarla con Xcode en un Mac).
- **No probado aún en iPhone físico:** el flujo completo y el medidor de retardo se probaron en Chromium con un bucle simulado de retardo conocido (la medición coincide con el retardo programado ±1 ms). En el iPhone conviene encender el micrófono, abrir «Diagnóstico» y ejecutar «Medir retardo real» para confirmar el valor y si el eco del barrido se detecta con la cancelación de eco activada.

## Referencias que inspiraron las mejoras

- [seanspeers/VoiceAmp](https://github.com/seanspeers/VoiceAmp) y su `LATENCY_AUDIT.md`: efecto del compresor (~6 ms), grafo mínimo, medidores en paralelo y diagnóstico sin cifras inventadas.
- [sanzay83/mic-to-bluetooth-speaker](https://github.com/sanzay83/mic-to-bluetooth-speaker): salida por `MediaStreamAudioDestinationNode` → `<audio>` para conservar la ruta multimedia en Android.
- [ProtonMail/WebClients – `iosAudioSession.ts`](https://github.com/ProtonMail/WebClients/blob/main/packages/meet/utils/iosAudioSession.ts): patrón `auto` → `getUserMedia` → `play-and-record` en iOS Safari.
- [superpoweredSDK/WebBrowserAudioLatencyMeasurement](https://github.com/superpoweredSDK/WebBrowserAudioLatencyMeasurement): medición acústica del retardo real de ida y vuelta.
- [WebKit – `AudioSessionIOS.mm`](https://github.com/apple-oss-distributions/WebKit/blob/main/Source/WebCore/platform/audio/ios/AudioSessionIOS.mm) y [Apple – `AVAudioSession.CategoryOptions`](https://developer.apple.com/documentation/avfaudio/avaudiosession/categoryoptions): qué opciones de sesión pone Safari en `play-and-record` (HFP y A2DP a la vez) y por qué la web no puede elegir perfil ni códec.
- [WebKit bug 326286](https://bugs.webkit.org/show_bug.cgi?id=326286) (crujidos con captura cancelada en iOS 26.x) y [WebKit bug 311451](https://bugs.webkit.org/show_bug.cgi?id=311451) (la captura degrada la reproducción).
- [Bluetooth Mic – prueba de latencia real](https://bluetoothmic.appsoverflow.com/bluetooth-mic-latency-test/) y [guía iPhone → parlante Bluetooth](https://bluetoothmic.appsoverflow.com/guides/connect-iphone-microphone-bluetooth-speaker/): referencia del método de barrido + correlación y de los valores típicos (120–220 ms).
- [WNA Infotech – benchmark de latencia de micrófono (2026)](https://wna-infotech.com/blog/phone-mic-usb-latency-benchmark-2026): mediciones de ida y vuelta, incluida la ruta HFP (~168 ms de mediana).
- Plan B nativo (Swift): [thomaswinckell/voxrelay](https://github.com/thomaswinckell/voxrelay), [Flavius-S-Mercurius/mic-to-speaker-ios](https://github.com/Flavius-S-Mercurius/mic-to-speaker-ios) y [kasimok/AECAudioStream](https://github.com/kasimok/AECAudioStream).

## Estructura

```
index.html              Interfaz (español)
css/styles.css          Estilos (móvil primero, modo oscuro)
js/app.js               Motor de audio, medidor, ajustes, diagnóstico, medición de retardo y primeros pasos
js/antifeedback-worklet.js  Anti-eco del parlante (filtro adaptativo, supresor y guardia)
js/karaoke.js           Reproductor de YouTube incrustado para karaoke
js/latency-dsp.js       Señal de barrido, correlación cruzada y resumen de la medición (sin dependencias)
js/latency-worklet.js   AudioWorklet que graba el micrófono con marcas de fotograma del contexto
sw.js                   Service worker (caché sin conexión)
manifest.webmanifest    Manifiesto PWA
icons/                  Iconos 180, 192, 512 y maskable
tools/make-icons.ps1    Genera los iconos PNG con System.Drawing
tools/test-antifeedback.mjs  Prueba del anti-eco con un parlante simulado
tools/serve.mjs         Servidor local de pruebas (http://localhost:5173)
```

## Desarrollo

```bash
# Probarla en el ordenador (el micrófono funciona en localhost)
node tools/serve.mjs

# Regenerar iconos (Windows)
powershell -ExecutionPolicy Bypass -File tools/make-icons.ps1
```

Para publicar cambios: sube el commit a `main`; GitHub Pages se actualiza solo. Si cambias archivos cacheados, sube la versión de `CACHE` en `sw.js` (ahora `microfono-bt-v9`) y añade los archivos nuevos a `ASSETS` para que los iPhone descarguen la nueva versión.

## Privacidad

Todo ocurre en el dispositivo: no hay servidor propio, ni analítica, ni cuentas. El audio no se graba ni se envía a ninguna parte. La única excepción es el karaoke: al abrir un video, la app se conecta con YouTube, que aplica su propia política de privacidad.
