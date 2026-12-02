import { DEFAULT_SETTINGS, type VoiceSettings } from '../voice/liveSetup';
import type { ThemeMode } from './theme';

export { LIVE_MODELS, THINKING_LEVELS, VOICES, supportsThinkingLevel } from '../voice/liveSetup';

export interface Settings extends VoiceSettings {
  themeMode: ThemeMode;
  seedColor: string;
}

const KEY = 'studio.settings';
const MODEL_MIGRATION_KEY = 'studio.settings.modelMigratedTo';

export const DEFAULTS: Settings = { ...DEFAULT_SETTINGS, themeMode: 'system', seedColor: '#3367d6' };

/** Reads the settings; storage may be unavailable (private windows), so it never throws. */
export function loadSettings(): Settings {
  let stored: Partial<Settings> & { apiKey?: unknown } = {};
  try {
    stored = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    let dirty = false;
    // Earlier versions kept the Gemini API key here; it now stays on the server
    if (stored != null && 'apiKey' in stored) {
      delete stored.apiKey;
      dirty = true;
    }
    // Upgrade browsers that saved the previous default model once to the new default
    if (
      stored != null &&
      stored.model === 'gemini-3.8-live' &&
      localStorage.getItem(MODEL_MIGRATION_KEY) !== DEFAULT_SETTINGS.model
    ) {
      stored.model = DEFAULT_SETTINGS.model;
      dirty = true;
    }
    if (localStorage.getItem(MODEL_MIGRATION_KEY) !== DEFAULT_SETTINGS.model) {
      localStorage.setItem(MODEL_MIGRATION_KEY, DEFAULT_SETTINGS.model);
    }
    if (dirty) {
      localStorage.setItem(KEY, JSON.stringify(stored));
    }
  } catch {
    // defaults
  }
  return { ...DEFAULTS, ...stored };
}

export function saveSettings(settings: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // not persisted
  }
}
