/* Micrófono BT — grabador del micrófono para medir el retardo real.
   Copia las muestras de entrada en bloques con su número de fotograma del
   contexto: así se puede comparar su llegada con el instante en que se
   programó el barrido, sin depender de temporizadores de JavaScript. */

const BATCH = 4096; // ~85 ms a 48 kHz

class LatencyRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.filled = 0;
    this.batchStart = 0;
    this.processed = 0; // reserva por si el entorno no expone currentFrame
    this.buffer = new Float32Array(BATCH);
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'start') {
        this.recording = true;
        this.filled = 0;
        this.batchStart = 0;
      } else if (msg.type === 'stop') {
        this.flush();
        this.recording = false;
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  flush() {
    if (this.filled <= 0) return;
    const samples = this.buffer;
    const length = this.filled;
    const frame = this.batchStart;
    this.buffer = new Float32Array(BATCH);
    this.filled = 0;
    this.port.postMessage({ type: 'chunk', frame, samples, length }, [samples.buffer]);
  }

  process(inputs, outputs) {
    // La salida va a una ganancia a cero; se escribe silencio para no dejar basura.
    const out = outputs[0];
    if (out) {
      for (let c = 0; c < out.length; c++) out[c].fill(0);
    }
    const quantum = out && out[0] ? out[0].length : 128;
    const frameNow = (typeof currentFrame === 'number') ? currentFrame : this.processed;
    this.processed += quantum;

    if (!this.recording) return true;

    const input = inputs[0];
    const channel = input && input[0];
    const block = channel && channel.length ? channel : null;
    const length = block ? block.length : quantum;
    if (this.filled + length > BATCH) this.flush();
    if (this.filled === 0) this.batchStart = frameNow;
    if (block) this.buffer.set(block, this.filled);
    else this.buffer.fill(0, this.filled, this.filled + length);
    this.filled += length;
    if (this.filled >= BATCH) this.flush();
    return true;
  }
}

registerProcessor('latency-recorder', LatencyRecorderProcessor);
