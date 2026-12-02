/**
 * The Live API session setup (BidiGenerateContentSetup). Pure, so that the
 * browser, the eval in Node and the token server build exactly the same
 * setup: the server locks the tokens it issues to it.
 */

export const LIVE_MODELS = [
  'gemini-4-live',
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.1-flash-live-preview',
  'gemini-2.5-flash-native-audio-preview-12-2025',
];

export const VOICES = ['Zephyr', 'Fola', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Leda', 'Orus'];

export const THINKING_LEVELS = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];

/** Gemini 4 Live and explicit "-thinking" models accept `thinkingConfig.thinkingLevel`. */
export function supportsThinkingLevel(model: string): boolean {
  return /thinking/i.test(model) || /^(?:models\/)?gemini-4(?:[.-]|$)/i.test(model.trim());
}

export interface VoiceSettings {
  model: string;
  voice: string;
  thinkingLevel: string;
  silenceDurationMs: number;
  /** Live API WebSocket endpoint; only changed for tests or a proxy. */
  endpoint?: string;
}

export const DEFAULT_SETTINGS: VoiceSettings = {
  model: 'gemini-4-live',
  voice: 'Zephyr',
  thinkingLevel: 'LOW',
  silenceDurationMs: 600,
};

export interface LiveSessionOptions {
  model: string;
  voice?: string;
  /** Sent to models that support thinking levels (Gemini 4 Live and "-thinking" models). */
  thinkingLevel?: string;
  silenceDurationMs?: number;
  systemInstruction?: string;
  tools?: unknown[];
}

/** The setup of a new session, or of a resumed one when `handle` is given. */
export function liveSetup(o: LiveSessionOptions, handle: string | null): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {
    responseModalities: ['AUDIO'],
    speechConfig: {
      languageCode: 'en-US',
      ...(o.voice ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice } } } : {}),
    },
  };
  if (o.thinkingLevel && supportsThinkingLevel(o.model)) {
    generationConfig.thinkingConfig = { thinkingLevel: o.thinkingLevel };
  }
  const setup: Record<string, unknown> = {
    model: o.model.startsWith('models/') ? o.model : `models/${o.model}`,
    generationConfig,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    contextWindowCompression: { triggerTokens: 104857, slidingWindow: { targetTokens: 52428 } },
    sessionResumption: handle != null ? { handle } : {},
  };
  if (o.silenceDurationMs != null) {
    setup.realtimeInputConfig = { automaticActivityDetection: { silenceDurationMs: o.silenceDurationMs } };
  }
  if (o.systemInstruction) {
    setup.systemInstruction = { parts: [{ text: o.systemInstruction }] };
  }
  if (o.tools) {
    setup.tools = [{ functionDeclarations: o.tools }];
  }
  return setup;
}
