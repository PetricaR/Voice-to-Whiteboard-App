/**
 * GitHub Repository Connect, Auto-Create & Atomic Multi-File Sync Dialog.
 *
 * Allows connecting a Studio project to an existing GitHub repository (e.g.
 * `https://github.com/PetricaR/stage-proof`) OR entering a brand-new repository
 * name/URL to automatically create the repository on GitHub and sync the full
 * built project (tailored README, AGENT_PROMPT, ProjectBuildSpec, Docs, SQL,
 * Deck outline, CSV datasets, Terraform/app scaffold, and `.studio/project.json`).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  checkGithubRepo,
  getGithubStatus,
  GithubApiError,
  syncProjectToGithub,
  toProjectGithubLink,
  type GithubRepoCheckResponse,
  type GithubStatusResponse,
  type GithubSyncResponse,
} from '../../data/githubClient';
import type { Workspace } from '../../engine/workspace';
import {
  buildProjectRepoFiles,
  suggestedGithubRepoSlug,
  type RepoBundleFile,
  type RepoFileCategory,
} from '../../projects/projectRepoBundle';
import type { ProjectGithubLink, ProjectMeta, ProjectStore, StoredTable } from '../../projects/projectStore';
import { Icon, IconButton } from '../context';
import { useDialogLightDismiss } from '../domTransitions';
import { useModalDialog } from './ProjectDialogs';

export interface OpenGithubSyncRequest {
  repo?: string;
}

const CATEGORY_LABELS: Record<RepoFileCategory, string> = {
  root: 'Overview & Agent Brief',
  spec: 'Build Spec & Architecture',
  docs: 'Documentation',
  analytics: 'Dashboard SQL & Slide Deck',
  data: 'Structured CSV Datasets',
  infra: 'Terraform Infrastructure',
  app: 'Application Scaffold',
  ops: 'CI/CD & Verification Scripts',
  studio: 'Studio Snapshot',
};

const CATEGORY_ORDER: RepoFileCategory[] = ['root', 'spec', 'docs', 'analytics', 'data', 'infra', 'app', 'ops', 'studio'];

function formatShortTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function GitHubSyncDialog({
  open,
  initialRepo,
  project,
  projects,
  workspace,
  onSynced,
  onClose,
}: {
  open: boolean;
  initialRepo?: string;
  project: ProjectMeta;
  projects?: ProjectStore;
  workspace: Workspace;
  onSynced: (github: ProjectGithubLink) => Promise<void> | void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const checkTimerRef = useRef<number | null>(null);
  const checkAbortRef = useRef<AbortController | null>(null);
  const projectRef = useRef(project);
  projectRef.current = project;

  const [status, setStatus] = useState<GithubStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [tables, setTables] = useState<StoredTable[]>([]);
  const [repoInput, setRepoInput] = useState('');
  const [repoEdited, setRepoEdited] = useState(false);
  const [visibility, setVisibility] = useState<'private' | 'public'>('private');
  const [branch, setBranch] = useState('main');
  const [commitMessage, setCommitMessage] = useState('');
  const [repoCheck, setRepoCheck] = useState<GithubRepoCheckResponse | null>(null);
  const [checkingRepo, setCheckingRepo] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GithubSyncResponse | null>(null);

  useModalDialog(ref, open);
  useDialogLightDismiss(ref, onClose, syncing);

  // Load GitHub auth status, project tables, and reset form when dialog opens
  useEffect(() => {
    if (!open) {
      if (checkTimerRef.current != null) window.clearTimeout(checkTimerRef.current);
      checkAbortRef.current?.abort();
      return;
    }

    let cancelled = false;
    setError(null);
    setCheckError(null);
    setResult(null);
    setRepoCheck(null);
    setShowFiles(false);

    const cur = projectRef.current;
    const defaultRepo = initialRepo?.trim() || cur.github?.repo || suggestedGithubRepoSlug(cur);
    setRepoInput(defaultRepo);
    setRepoEdited(Boolean(initialRepo?.trim() || cur.github?.repo));
    setVisibility(cur.github?.visibility ?? 'private');
    setBranch(cur.github?.branch || 'main');
    setCommitMessage(`Sync ${cur.name} from Voice Whiteboard Studio`);

    setLoadingStatus(true);
    getGithubStatus()
      .then((s) => {
        if (cancelled) return;
        setStatus(s);
        if (s.authenticated && s.login && !initialRepo?.trim() && !cur.github?.repo) {
          setRepoInput((prev) => {
            if (prev.includes('/') || prev.includes('github.com')) return prev;
            return `${s.login}/${prev || suggestedGithubRepoSlug(cur)}`;
          });
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setStatus({
          authenticated: false,
          method: 'none',
          canCreateRepo: false,
          message: e instanceof Error ? e.message : 'Could not check GitHub status on the studio server.',
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingStatus(false);
      });

    if (projects) {
      projects.listTables(project.id)
        .then((list) => {
          if (!cancelled) setTables(list);
        })
        .catch(() => {
          if (!cancelled) setTables([]);
        });
    } else {
      setTables([]);
    }

    return () => {
      cancelled = true;
    };
  }, [open, initialRepo, project.id, projects]);

  // Compile project repo file bundle whenever dialog is open
  const bundleFiles = useMemo<RepoBundleFile[]>(() => {
    if (!open) return [];
    return buildProjectRepoFiles({
      project,
      workspace: workspace.serialize(),
      tables,
    });
  }, [open, project, workspace, tables]);

  const groupedFiles = useMemo(() => {
    return CATEGORY_ORDER.map((cat) => ({
      category: cat,
      label: CATEGORY_LABELS[cat],
      files: bundleFiles.filter((f) => f.category === cat),
    })).filter((g) => g.files.length > 0);
  }, [bundleFiles]);

  const runRepoCheck = (rawRepo: string) => {
    const trimmed = rawRepo.trim();
    if (!trimmed || !status?.authenticated) {
      setRepoCheck(null);
      setCheckError(null);
      return;
    }
    checkAbortRef.current?.abort();
    const controller = new AbortController();
    checkAbortRef.current = controller;
    setCheckingRepo(true);
    setCheckError(null);
    checkGithubRepo(trimmed, controller.signal)
      .then((info) => {
        if (controller.signal.aborted) return;
        setRepoCheck(info);
        if (info.exists && info.defaultBranch && !project.github?.branch) {
          setBranch(info.defaultBranch);
        }
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setRepoCheck(null);
        setCheckError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setCheckingRepo(false);
      });
  };

  // Debounced live lookup of repository existence
  useEffect(() => {
    if (!open || !status?.authenticated) return;
    const trimmed = repoInput.trim();
    if (!trimmed) {
      setRepoCheck(null);
      setCheckError(null);
      return;
    }
    if (checkTimerRef.current != null) window.clearTimeout(checkTimerRef.current);
    checkTimerRef.current = window.setTimeout(() => {
      runRepoCheck(trimmed);
    }, 360);
    return () => {
      if (checkTimerRef.current != null) window.clearTimeout(checkTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, status?.authenticated, repoInput]);

  const handleSync = async (e: React.FormEvent) => {
    e.preventDefault();
    if (syncing || !repoInput.trim() || !status?.authenticated) return;
    setSyncing(true);
    setError(null);
    setResult(null);

    try {
      const description = (project.buildSpec?.objective || project.brief || project.name).replace(/\s+/g, ' ').trim().slice(0, 320);
      const res = await syncProjectToGithub({
        repo: repoInput.trim(),
        createIfMissing: true,
        visibility,
        description,
        branch: branch.trim() || 'main',
        commitMessage: commitMessage.trim() || `Sync ${project.name} from Voice Whiteboard Studio`,
        files: bundleFiles.map((f) => ({ path: f.path, content: f.content })),
      });
      setResult(res);
      setRepoCheck({
        exists: true,
        owner: res.repo.split('/')[0] ?? '',
        name: res.repo.split('/')[1] ?? '',
        fullName: res.repo,
        url: res.url,
        private: res.visibility === 'private',
        defaultBranch: res.branch,
      });
      await onSynced(toProjectGithubLink(res));
    } catch (err: unknown) {
      if (err instanceof GithubApiError) {
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'GitHub sync failed.');
      }
    } finally {
      setSyncing(false);
    }
  };

  const willCreate = repoCheck != null && !repoCheck.exists;
  const canSubmit = !syncing && !loadingStatus && Boolean(status?.authenticated) && repoInput.trim().length > 0 && bundleFiles.length > 0;

  return (
    <dialog
      ref={ref}
      className="dialog github-dialog"
      closedby={syncing ? 'none' : 'any'}
      onCancel={(e) => {
        e.preventDefault();
        if (!syncing) onClose();
      }}
      onClose={() => {
        if (!syncing) onClose();
      }}
      aria-labelledby={`${id}-title`}
    >
      <form onSubmit={handleSync}>
        <header className="dialog-header">
          <div className="github-dialog-title">
            <Icon name="cloud_sync" size={22} />
            <div>
              <h2 id={`${id}-title`}>GitHub Repository Sync</h2>
              <p className="github-dialog-sub">
                Create a new GitHub repository or sync to an existing one — pushing your build spec, docs, diagrams, SQL, datasets &amp; starter code.
              </p>
            </div>
          </div>
          <IconButton icon="close" label="Close" disabled={syncing} onClick={onClose} />
        </header>

        <div className="github-dialog-body">
          {/* GitHub Server Auth Status */}
          <div className={`github-status-bar ${status?.authenticated ? 'ok' : loadingStatus ? 'loading' : 'warn'}`}>
            <Icon
              name={loadingStatus ? 'refresh' : status?.authenticated ? 'check_circle' : 'warning'}
              size={18}
            />
            <div className="github-status-text">
              {loadingStatus ? (
                <span>Checking GitHub authentication on the studio server…</span>
              ) : status?.authenticated ? (
                <span>
                  Connected as <strong>@{status.login}</strong>
                  {status.name ? ` (${status.name})` : ''} · via{' '}
                  <code>{status.method === 'gh-cli' ? 'gh CLI' : 'GITHUB_TOKEN'}</code>
                </span>
              ) : (
                <span>
                  <strong>GitHub not authenticated on server.</strong>{' '}
                  {status?.message || 'Run `gh auth login` locally or set `GITHUB_TOKEN` in studio/.env.'}
                </span>
              )}
            </div>
          </div>

          {/* Connected repo summary if previously synced */}
          {project.github && !result && (
            <div className="github-linked-pill">
              <Icon name="code" size={16} />
              <span>
                Linked to{' '}
                <a href={project.github.url} target="_blank" rel="noopener noreferrer">
                  {project.github.repo}
                </a>{' '}
                ({project.github.branch})
                {project.github.lastSyncedAt ? ` · last synced ${formatShortTime(project.github.lastSyncedAt)}` : ''}
              </span>
            </div>
          )}

          {/* Build plan badge */}
          {project.buildSpec && (
            <div className="github-buildspec-banner">
              <Icon name="build" size={16} />
              <span>
                <strong>Build Plan included:</strong> {project.buildSpec.productName} ·{' '}
                {project.buildSpec.modules.length} {project.buildSpec.modules.length === 1 ? 'module' : 'modules'} ·{' '}
                {project.buildSpec.techStack.slice(0, 4).join(', ')}
              </span>
            </div>
          )}

          {/* Repository URL or name */}
          <label className="field">
            <span>GitHub repository (URL, owner/repo, or new repo name)</span>
            <div className="github-repo-row">
              <input
                value={repoInput}
                disabled={syncing || !status?.authenticated}
                required
                placeholder={status?.login ? `${status.login}/stage-proof or https://github.com/owner/repo` : 'owner/repo or https://github.com/owner/repo'}
                onChange={(e) => {
                  setRepoInput(e.target.value);
                  setRepoEdited(true);
                  setResult(null);
                  setError(null);
                }}
              />
              <button
                type="button"
                className="tonal-btn"
                disabled={syncing || checkingRepo || !status?.authenticated || !repoInput.trim()}
                onClick={() => runRepoCheck(repoInput)}
              >
                <Icon name="refresh" size={16} /> {checkingRepo ? 'Checking…' : 'Check'}
              </button>
            </div>
            {!repoEdited && status?.login && (
              <small>Enter a new name to auto-create a repo under @{status.login}, or paste any GitHub URL.</small>
            )}
          </label>

          {/* Live Repo Existence Banner */}
          {repoCheck && (
            <div className={`github-repo-status ${repoCheck.exists ? 'exists' : 'create'}`}>
              <Icon name={repoCheck.exists ? 'check_circle' : 'add'} size={18} />
              <div>
                {repoCheck.exists ? (
                  <>
                    <strong>
                      Repository exists: <a href={repoCheck.url} target="_blank" rel="noopener noreferrer">{repoCheck.fullName}</a>
                    </strong>
                    <small>
                      {repoCheck.private ? 'Private' : 'Public'} · default branch <code>{repoCheck.defaultBranch || 'main'}</code> ·
                      syncing commits cleanly to <code>{branch || 'main'}</code> and preserves existing files (like <code>LICENSE</code>).
                    </small>
                  </>
                ) : (
                  <>
                    <strong>New repository: <code>{repoCheck.fullName}</code></strong>
                    <small>
                      Does not exist on GitHub yet — Studio will automatically create this {visibility} repository and push all {bundleFiles.length} files.
                    </small>
                  </>
                )}
              </div>
            </div>
          )}

          {checkError && (
            <div className="github-check-error">
              <Icon name="warning" size={16} /> <span>{checkError}</span>
            </div>
          )}

          {/* Visibility (when creating) + Branch */}
          <div className="github-options-grid">
            {(!repoCheck || !repoCheck.exists) && (
              <div className="field">
                <span>Visibility (if creating)</span>
                <div className="github-vis-toggle" role="radiogroup" aria-label="Repository visibility">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={visibility === 'private'}
                    className={`github-vis-btn${visibility === 'private' ? ' active' : ''}`}
                    disabled={syncing}
                    onClick={() => setVisibility('private')}
                  >
                    <Icon name="lock" size={15} /> Private
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={visibility === 'public'}
                    className={`github-vis-btn${visibility === 'public' ? ' active' : ''}`}
                    disabled={syncing}
                    onClick={() => setVisibility('public')}
                  >
                    <Icon name="public" size={15} /> Public
                  </button>
                </div>
              </div>
            )}

            <label className="field">
              <span>Target branch</span>
              <input
                value={branch}
                disabled={syncing}
                placeholder="main"
                onChange={(e) => setBranch(e.target.value)}
              />
            </label>
          </div>

          <label className="field">
            <span>Commit message</span>
            <input
              value={commitMessage}
              disabled={syncing}
              placeholder={`Sync ${project.name} from Voice Whiteboard Studio`}
              onChange={(e) => setCommitMessage(e.target.value)}
            />
          </label>

          {/* Collapsible file manifest preview */}
          <div className="github-files-preview">
            <button
              type="button"
              className="github-files-toggle"
              aria-expanded={showFiles}
              onClick={() => setShowFiles((v) => !v)}
            >
              <Icon name={showFiles ? 'keyboard_arrow_up' : 'keyboard_arrow_down'} size={18} />
              <span>
                Files to sync: <strong>{bundleFiles.length} files</strong>
                {tables.length > 0 ? ` · ${tables.length} CSV datasets` : ''}
                {project.buildSpec ? ' · Build Spec + AGENT_PROMPT.md' : ''}
              </span>
            </button>
            {showFiles && (
              <div className="github-files-list">
                {groupedFiles.map((group) => (
                  <div key={group.category} className="github-files-group">
                    <div className="github-files-group-label">{group.label}</div>
                    <ul>
                      {group.files.map((f) => (
                        <li key={f.path}>
                          <code>{f.path}</code>
                          <span>{f.description}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Success panel */}
          {result && (
            <div className="github-sync-success" role="status">
              <Icon name="check_circle" size={20} />
              <div>
                <strong>
                  {result.created ? 'Created repository & synced!' : 'Synced to GitHub!'}{' '}
                  ({result.filesSynced} files on <code>{result.branch}</code>)
                </strong>
                <div className="github-sync-links">
                  <a href={result.url} target="_blank" rel="noopener noreferrer" className="tonal-btn">
                    <Icon name="open_in_new" size={15} /> Open {result.repo}
                  </a>
                  <a href={result.commitUrl} target="_blank" rel="noopener noreferrer" className="text-btn">
                    Commit <code>{result.commitSha.slice(0, 7)}</code>
                  </a>
                </div>
              </div>
            </div>
          )}

          {error && (
            <div className="dialog-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <footer className="dialog-actions">
          <button type="button" className="text-btn" disabled={syncing} onClick={onClose}>
            {result ? 'Done' : 'Cancel'}
          </button>
          <button type="submit" className="filled-btn" disabled={!canSubmit}>
            <Icon name={willCreate ? 'add' : 'cloud_sync'} size={18} />
            {syncing
              ? willCreate
                ? 'Creating repo & syncing…'
                : 'Syncing to GitHub…'
              : willCreate
                ? 'Create repo & sync'
                : result
                  ? 'Sync again'
                  : 'Sync to GitHub'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
