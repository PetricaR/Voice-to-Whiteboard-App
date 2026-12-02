/**
 * The voice agent's session lifecycle (agent/session.ts) with the browser
 * audio and the token server replaced: what the dock shows must match what
 * is really running.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let releaseMic: () => void = () => undefined;

vi.mock('../src/voice/audio', () => ({
  AudioIO: class {
    private stream: object | null = null;
    private stopped = false;
    get micActive() {
      return this.stream != null;
    }
    async start() {}
    async startMic() {
      // Waits like the browser's microphone permission prompt
      await new Promise<void>((r) => { releaseMic = r; });
      if (!this.stopped) this.stream = {};
    }
    stopMic() {
      this.stream = null;
    }
    stop() {
      this.stopped = true;
      this.stream = null;
    }
    play() {}
    stopPlayback() {}
  },
}));

vi.mock('../src/voice/liveToken', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/voice/liveToken')>();
  return {
    ...actual,
    fetchLiveToken: async () => {
      throw new actual.StudioServerError('Sign in with Google to talk to the studio.', 'signed-out');
    },
  };
});

const { VoiceAgent, DEFAULT_SETTINGS } = await import('../src/agent/session');
const { Workspace } = await import('../src/engine/workspace');

describe('VoiceAgent session lifecycle', () => {
  const realWebSocket = globalThis.WebSocket;
  beforeAll(() => {
    (globalThis as { WebSocket: unknown }).WebSocket = class { close() {} };
  });
  afterAll(() => {
    (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
  });

  it('does not show the microphone as on when the session failed while the browser asked for it', async () => {
    const agent = new VoiceAgent(new Workspace(), () => DEFAULT_SETTINGS);
    const started = agent.start(true);
    // The token is refused while the permission prompt is still open
    await new Promise((r) => setTimeout(r, 0));
    expect(agent.snapshot.status).toBe('error');
    expect(agent.snapshot.errorCode).toBe('signed-out');
    releaseMic();
    await started;
    expect(agent.snapshot.micOn).toBe(false);
    expect(agent.snapshot.status).toBe('error');
    expect(agent.active).toBe(false);
  });
});

describe('settings model defaults and migration', () => {
  it('defaults to gemini-4-live and migrates a stored gemini-3.8-live default once', async () => {
    const store = new Map<string, string>();
    const prev = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    };
    try {
      const { loadSettings, saveSettings } = await import('../src/ui/settings');
      expect(loadSettings().model).toBe('gemini-4-live');

      store.clear();
      store.set('studio.settings', JSON.stringify({ model: 'gemini-3.8-live', voice: 'Puck' }));
      const upgraded = loadSettings();
      expect(upgraded.model).toBe('gemini-4-live');
      expect(upgraded.voice).toBe('Puck');

      // Explicit subsequent choice is preserved
      saveSettings({ ...upgraded, model: 'gemini-3.8-live' });
      expect(loadSettings().model).toBe('gemini-3.8-live');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prev;
    }
  });
});

describe('PcmChunker', () => {
  it('batches small frames into fixed 64 ms (2048-byte) chunks and flushes trailing audio', async () => {
    const { PcmChunker, INPUT_CHUNK_BYTES } = await vi.importActual<typeof import('../src/voice/audio')>('../src/voice/audio');
    expect(INPUT_CHUNK_BYTES).toBe(2048);

    const chunker = new PcmChunker(2048);
    const emitted: Uint8Array[] = [];
    const emit = (c: Uint8Array) => emitted.push(c);

    // 3 × 700 bytes = 2100 bytes → 1 full 2048-byte chunk + 52-byte tail
    for (let i = 0; i < 3; i++) {
      chunker.push(new Uint8Array(700).fill(i + 1), emit);
    }
    expect(emitted).toHaveLength(1);
    expect(emitted[0].length).toBe(2048);
    expect(emitted[0][0]).toBe(1);
    expect(emitted[0][700]).toBe(2);
    expect(emitted[0][1400]).toBe(3);

    // Flush emits the 52-byte trailing tail right before audioStreamEnd
    chunker.flush(emit);
    expect(emitted).toHaveLength(2);
    expect(emitted[1].length).toBe(52);
    expect(emitted[1][0]).toBe(3);

    // Flushing again emits nothing
    chunker.flush(emit);
    expect(emitted).toHaveLength(2);

    // Reset discards buffered bytes without emitting
    chunker.push(new Uint8Array(500).fill(9), emit);
    chunker.reset();
    chunker.flush(emit);
    expect(emitted).toHaveLength(2);
  });
});
