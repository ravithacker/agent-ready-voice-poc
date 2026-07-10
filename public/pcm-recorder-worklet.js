// AudioWorklet: captures mic audio, resamples to 16 kHz mono, converts to
// PCM16, and posts ~100ms chunks (as transferable ArrayBuffers) to the main
// thread. The main thread base64-encodes and sends them over the app WebSocket.
class PCMRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    // `sampleRate` is a global inside the worklet = the context's rate.
    this.inRate = (options.processorOptions && options.processorOptions.inputSampleRate) || sampleRate;
    this.outRate = 16000;
    this.step = this.inRate / this.outRate; // source samples per output sample
    this.pos = 0;                            // fractional read cursor
    this.src = new Float32Array(0);          // leftover source samples
    this.out = [];                           // pending output samples
    this.chunk = 1600;                       // ~100ms at 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch) return true;

    // Append incoming block to the leftover source buffer.
    const merged = new Float32Array(this.src.length + ch.length);
    merged.set(this.src, 0);
    merged.set(ch, this.src.length);
    this.src = merged;

    // Linear-interpolate down to 16kHz.
    while (this.pos + 1 < this.src.length) {
      const i = this.pos | 0;
      const frac = this.pos - i;
      this.out.push(this.src[i] * (1 - frac) + this.src[i + 1] * frac);
      this.pos += this.step;
    }

    // Drop fully-consumed source, keep the tail for continuity.
    const consumed = this.pos | 0;
    if (consumed > 0) {
      this.src = this.src.slice(consumed);
      this.pos -= consumed;
    }

    // Flush a chunk once we have enough output.
    if (this.out.length >= this.chunk) {
      const pcm = new Int16Array(this.out.length);
      for (let k = 0; k < this.out.length; k++) {
        let s = Math.max(-1, Math.min(1, this.out[k]));
        pcm[k] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.out.length = 0;
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm-recorder', PCMRecorder);
