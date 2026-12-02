/**
 * Browser audio for the voice session: microphone capture as 16 kHz PCM (via
 * an AudioWorklet), an input level for the UI, and gapless playback of the
 * model's 24 kHz PCM replies that stops at once when the user interrupts.
 */

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.len = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let offset = 0;
    while (offset < ch.length) {
      const take = Math.min(this.buf.length - this.len, ch.length - offset);
      this.buf.set(ch.subarray(offset, offset + take), this.len);
      this.len += take;
      offset += take;
      if (this.len === this.buf.length) {
        this.port.postMessage(this.buf.slice(0));
        this.len = 0;
      }
    }
    return true;
  }
}
registerProcessor('capture', Capture);
`;

export const INPUT_RATE = 16000;
/** 1024 samples of 16 kHz mono 16-bit PCM = 64 ms (~15.6 WebSocket frames/sec). */
export const INPUT_CHUNK_SAMPLES = 1024;
export const INPUT_CHUNK_BYTES = INPUT_CHUNK_SAMPLES * 2;

/**
 * Buffers small resampled PCM frames into fixed-size chunks (default 64 ms)
 * so the browser sends ~16 WebSocket frames/sec instead of ~375.
 */
export class PcmChunker {
  private buf: Uint8Array;
  private len = 0;

  constructor(private readonly chunkBytes = INPUT_CHUNK_BYTES) {
    this.buf = new Uint8Array(chunkBytes);
  }

  /** Appends PCM bytes and calls `emit` for every full chunk. */
  push(pcm: Uint8Array, emit: (chunk: Uint8Array) => void) {
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(this.chunkBytes - this.len, pcm.length - offset);
      this.buf.set(pcm.subarray(offset, offset + take), this.len);
      this.len += take;
      offset += take;
      if (this.len === this.chunkBytes) {
        emit(this.buf.slice(0));
        this.len = 0;
      }
    }
  }

  /** Emits any partial trailing PCM bytes (e.g. right before sending audioStreamEnd). */
  flush(emit: (chunk: Uint8Array) => void) {
    if (this.len > 0) {
      emit(this.buf.slice(0, this.len));
      this.len = 0;
    }
  }

  reset() {
    this.len = 0;
  }
}

export interface AudioCallbacks {
  onPcm: (pcm: Uint8Array) => void;
  /** Input level 0..1, about 30 times per second. */
  onLevel?: (level: number) => void;
  /** True while the model's reply is playing. */
  onPlayback?: (playing: boolean) => void;
}

export class AudioIO {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private carry: Float32Array | null = null;
  private chunker = new PcmChunker();
  private playing: AudioBufferSourceNode[] = [];
  private playTime = 0;
  private lastLevel = 0;
  private workletLoaded = false;
  private startingMic = false;
  muted = false;

  constructor(private cb: AudioCallbacks) {}

  static isSupported(): boolean {
    return typeof window !== 'undefined' && window.isSecureContext !== false && typeof AudioContext !== 'undefined' &&
      navigator.mediaDevices != null && typeof navigator.mediaDevices.getUserMedia === 'function';
  }

  /** Must run in a user gesture so the audio context may start. */
  async start(withMic: boolean) {
    this.ctx = new AudioContext();
    this.workletLoaded = false;
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    if (withMic) await this.startMic();
  }

  get micActive(): boolean {
    return this.stream != null;
  }

  async startMic() {
    if (this.ctx == null || this.stream != null || this.startingMic) return;
    this.startingMic = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (this.ctx == null) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.stream = stream;
      if (!this.workletLoaded) {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        try {
          await this.ctx.audioWorklet.addModule(url);
          this.workletLoaded = true;
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      // Stopped while the worklet loaded: stop() already ended the stream's tracks
      if (this.ctx == null || this.stream !== stream) return;
      this.source = this.ctx.createMediaStreamSource(stream);
      this.node = new AudioWorkletNode(this.ctx, 'capture');
      const rate = this.ctx.sampleRate;
      this.node.port.onmessage = (e: MessageEvent<Float32Array>) => {
        if (this.muted) {
          this.chunker.reset();
          return;
        }
        this.level(e.data);
        this.chunker.push(this.resample(e.data, rate), this.cb.onPcm);
      };
      this.source.connect(this.node);
    } finally {
      this.startingMic = false;
    }
  }

  stopMic(flush = true) {
    if (flush && !this.muted) this.chunker.flush(this.cb.onPcm);
    this.chunker.reset();
    this.node?.port.close();
    try {
      this.source?.disconnect();
      this.node?.disconnect();
    } catch {
      // ignore
    }
    this.node = null;
    this.source = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.carry = null;
    this.cb.onLevel?.(0);
  }

  stop() {
    this.stopMic(false);
    this.stopPlayback();
    this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  private level(data: Float32Array) {
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const rms = Math.sqrt(sum / data.length);
    // Smoothed, scaled so that normal speech reaches about 0.6
    this.lastLevel = Math.max(rms * 6, this.lastLevel * 0.85);
    this.cb.onLevel?.(Math.min(1, this.lastLevel));
  }

  /**
   * Downsamples to 16 kHz by averaging (a simple low-pass filter) and returns
   * little-endian 16-bit PCM; leftover samples are kept for the next frame.
   */
  private resample(data: Float32Array, rate: number): Uint8Array {
    let input = data;
    if (this.carry != null && this.carry.length > 0) {
      input = new Float32Array(this.carry.length + data.length);
      input.set(this.carry, 0);
      input.set(data, this.carry.length);
    }
    const ratio = rate / INPUT_RATE;
    const outLen = Math.floor(input.length / ratio);
    const view = new DataView(new ArrayBuffer(outLen * 2));
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.max(start + 1, Math.min(input.length, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      const s = Math.max(-1, Math.min(1, sum / (end - start)));
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    const consumed = Math.min(input.length, Math.floor(outLen * ratio));
    this.carry = input.slice(consumed);
    return new Uint8Array(view.buffer);
  }

  play(base64: string, rate: number) {
    const ctx = this.ctx;
    if (ctx == null) return;
    const bin = atob(base64);
    const len = bin.length >> 1;
    if (len === 0) return;
    const buffer = ctx.createBuffer(1, len, rate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      samples[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    // Small lead time so that chunks arriving late do not click
    this.playTime = Math.max(this.playTime, ctx.currentTime + 0.05);
    src.start(this.playTime);
    this.playTime += buffer.duration;
    this.playing.push(src);
    if (this.playing.length === 1) this.cb.onPlayback?.(true);
    src.onended = () => {
      this.playing = this.playing.filter((p) => p !== src);
      if (this.playing.length === 0) this.cb.onPlayback?.(false);
    };
  }

  stopPlayback() {
    const playing = this.playing;
    this.playing = [];
    this.playTime = 0;
    for (const p of playing) {
      p.onended = null;
      try {
        p.stop();
      } catch {
        // ignore
      }
    }
    if (playing.length > 0) this.cb.onPlayback?.(false);
  }
}
