import { createContext, useContext, useSyncExternalStore } from 'react';
import type { VoiceAgent, VoiceSnapshot } from '../agent/session';
import type { OpenImplementRequest } from './ImplementDialog';
import type { OpenGithubSyncRequest } from './projects/GitHubSyncDialog';
import type { DiagramStore } from '../engine/store';
import type { Workspace } from '../engine/workspace';
import type { ProjectMeta, ProjectPatch, ProjectSources, ProjectStore } from '../projects/projectStore';
import type { AuthStatus, KeyStatus } from '../voice/liveToken';
import { ICONS, type IconName } from './icons';
import type { Settings } from './settings';

export interface Studio {
  /** The project this tab works on. */
  project: ProjectMeta;
  /** Where projects are saved; undefined when the browser blocks storage (nothing is saved then). */
  projects?: ProjectStore;
  /** Renames the project or changes its brief or sources. */
  updateProject: (patch: ProjectPatch) => Promise<void>;
  /** Saves now, then opens another project (or the project list, for null) in this tab. */
  goToProject: (id: string | null) => void;
  /** Changes the project's data sources from their latest saved state (changes run one after another). */
  editSources: (change: (sources: ProjectSources) => ProjectSources) => Promise<void>;
  /** Runs `run` when the project has the sample tables; otherwise first asks to turn them on. */
  requireSampleData: (what: string, run: () => void) => void;
  workspace: Workspace;
  /** The diagram of the active page. */
  store: DiagramStore;
  agent: VoiceAgent;
  settings: Settings;
  setSettings: (s: Settings) => void;
  /** Whether the studio server has a Gemini API key (the page never sees the key). */
  liveKey: KeyStatus;
  /** OAuth web client id for Google Drive access (deck → Google Slides), when the server has one. */
  googleClientId?: string;
  refreshLiveKey: () => void;
  notify: (message: string, action?: { label: string; run: () => void }) => void;
  openSettings: () => void;
  openDataSources: (tab?: 'bigquery' | 'files') => void;
  openImplement: (opts?: OpenImplementRequest) => void;
  openGithubSync: (opts?: OpenGithubSyncRequest) => void;
  /** Starts or stops the voice session. */
  toggleVoice: () => void;
  /** Whether the studio server requires sign-in, and who is signed in. */
  auth: AuthStatus;
  requestSignIn: () => void;
  signOut: () => void;
  /** True when Gemini can be asked now; otherwise it asks for sign-in or a key and returns false. */
  ensureCanTalk: () => boolean;
}

export const StudioContext = createContext<Studio | null>(null);

export function useStudio(): Studio {
  const s = useContext(StudioContext);
  if (s == null) throw new Error('StudioContext missing');
  return s;
}

/** Re-renders on every change of any page, and when pages are added, closed or switched. */
export function useWorkspaceRevision(workspace: Workspace): number {
  return useSyncExternalStore((l) => workspace.subscribe(l), () => workspace.revision);
}

/** Re-renders on every store change. */
export function useStoreRevision(store: DiagramStore): number {
  return useSyncExternalStore((l) => store.subscribe(l), () => store.revision);
}

export function useVoice(agent: VoiceAgent): VoiceSnapshot {
  return useSyncExternalStore((l) => agent.subscribe(l), () => agent.snapshot);
}

export function Icon({ name, size = 20, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <span
      className={'icon' + (className ? ' ' + className : '')}
      style={{ width: size, height: size }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

export function IconButton(props: {
  icon: IconName;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  selected?: boolean;
  variant?: 'standard' | 'tonal' | 'filled';
  shortcut?: string;
  className?: string;
}) {
  const { icon, label, onClick, disabled, selected, variant = 'standard', shortcut, className } = props;
  return (
    <button
      type="button"
      className={`icon-btn ${variant}${selected ? ' selected' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={selected}
      data-tooltip={shortcut ? `${label} (${shortcut})` : label}
    >
      <Icon name={icon} />
    </button>
  );
}
