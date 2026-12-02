/**
 * Dialog for uploading a Markdown (`.md`) research report (or pasting Markdown
 * directly from Gemini Deep Research / Google Docs; `.docx` is also accepted),
 * previewing its parsed structure (sections, tables, embedded chart/diagram
 * visuals, citations), running multimodal Gemini insight extraction, and
 * building a complete Voice Whiteboard Studio project.
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  getGithubStatus,
  syncProjectToGithub,
  toProjectGithubLink,
  type GithubStatusResponse,
} from '../../data/githubClient';
import {
  prepareResearchExtractRequest,
  requestResearchExtraction,
  ResearchApiError,
} from '../../data/researchClient';
import { buildProjectRepoFiles, suggestedGithubRepoSlug } from '../../projects/projectRepoBundle';
import {
  isSupportedResearchFileName,
  parseResearchFile,
  type ParsedResearchDocument,
} from '../../projects/researchParser';
import { buildProjectFromResearch, type BuiltResearchResult } from '../../projects/researchProjectBuilder';
import { buildFallbackResearchBlueprint } from '../../projects/researchTypes';
import { defaultSources, MAX_NAME_LENGTH, type ProjectMeta } from '../../projects/projectStore';
import { fetchServerStatus, type ServerStatus } from '../../voice/liveToken';
import { Icon, IconButton } from '../context';
import { useDialogLightDismiss } from '../domTransitions';
import { useModalDialog } from './ProjectDialogs';

type BuildStage = 'idle' | 'parsing' | 'extracting' | 'building' | 'syncing' | 'saving';
type InputMode = 'file' | 'paste';

function suggestProjectName(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_NAME_LENGTH) return clean;
  const cut = clean.slice(0, MAX_NAME_LENGTH);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 32 ? cut.slice(0, lastSpace) : cut).replace(/[:–—,-]+$/, '').trim();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ResearchImportDialog({
  open,
  initialFile,
  submitLabel = 'Extract insights & build project',
  onBuilt,
  onClose,
}: {
  open: boolean;
  /** Optional pre-selected `.md` (or `.docx`) file (e.g. chosen via Home's Import button). */
  initialFile?: File | null;
  submitLabel?: string;
  onBuilt: (result: BuiltResearchResult) => Promise<void>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const id = useId();

  const [inputMode, setInputMode] = useState<InputMode>('file');
  const [pastedMarkdown, setPastedMarkdown] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedResearchDocument | null>(null);
  const [thumbUrls, setThumbUrls] = useState<{ index: number; url: string; label: string }[]>([]);
  const [projectName, setProjectName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [focusPrompt, setFocusPrompt] = useState('');
  const [syncGithub, setSyncGithub] = useState(false);
  const [githubRepo, setGithubRepo] = useState('');
  const [githubRepoEdited, setGithubRepoEdited] = useState(false);
  const [githubVisibility, setGithubVisibility] = useState<'private' | 'public'>('private');
  const [githubStatus, setGithubStatus] = useState<GithubStatusResponse | null>(null);
  const [pendingBuilt, setPendingBuilt] = useState<BuiltResearchResult | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [stage, setStage] = useState<BuildStage>('idle');
  const [error, setError] = useState<string | null>(null);
  const [canFallbackLocal, setCanFallbackLocal] = useState(false);
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null);

  const busy = stage !== 'idle';

  useModalDialog(ref, open);
  useDialogLightDismiss(ref, onClose, busy);

  // Check Gemini API and GitHub availability whenever the dialog opens
  useEffect(() => {
    if (!open) return;
    let active = true;
    fetchServerStatus()
      .then((s) => {
        if (active) setServerStatus(s);
      })
      .catch(() => {
        if (active) setServerStatus(null);
      });
    getGithubStatus()
      .then((g) => {
        if (active) setGithubStatus(g);
      })
      .catch(() => {
        if (active) setGithubStatus(null);
      });
    return () => {
      active = false;
    };
  }, [open]);

  // Reset state when opening or closing
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setStage('idle');
      setError(null);
      setCanFallbackLocal(false);
      setPendingBuilt(null);
      setDragOver(false);
      return;
    }
    setError(null);
    setCanFallbackLocal(false);
    setPendingBuilt(null);
    setStage('idle');
    setFocusPrompt('');
    setSyncGithub(false);
    setGithubRepo('');
    setGithubRepoEdited(false);
    setGithubVisibility('private');
    setPastedMarkdown('');
    setInputMode('file');
    if (initialFile) {
      void loadResearchFile(initialFile);
    } else {
      setFile(null);
      setParsed(null);
      setProjectName('');
      setNameEdited(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFile]);

  // Auto-suggest GitHub repo name from project name when user hasn't typed a custom repo
  useEffect(() => {
    if (!open || githubRepoEdited || !projectName.trim()) return;
    const slug = suggestedGithubRepoSlug({ name: projectName });
    setGithubRepo(githubStatus?.authenticated && githubStatus.login ? `${githubStatus.login}/${slug}` : slug);
  }, [open, githubRepoEdited, projectName, githubStatus]);

  // Manage object URLs for embedded chart/diagram thumbnails cleanly
  useEffect(() => {
    if (!parsed || parsed.images.length === 0) {
      setThumbUrls([]);
      return;
    }
    const urls = parsed.images.slice(0, 6).map((img) => {
      const copy = new Uint8Array(img.bytes.byteLength);
      copy.set(img.bytes);
      const blob = new Blob([copy.buffer], { type: img.mimeType });
      return {
        index: img.index,
        url: URL.createObjectURL(blob),
        label: img.sectionHeading || img.fileName,
      };
    });
    setThumbUrls(urls);
    return () => {
      for (const u of urls) URL.revokeObjectURL(u.url);
    };
  }, [parsed]);

  const loadResearchFile = async (nextFile: File) => {
    setError(null);
    setCanFallbackLocal(false);
    if (!isSupportedResearchFileName(nextFile.name)) {
      setError('Please select a Markdown (.md) research file (or a .markdown, .txt, or .docx export).');
      return;
    }
    setStage('parsing');
    try {
      const buf = await nextFile.arrayBuffer();
      const doc = await parseResearchFile(buf, nextFile.name);
      setFile(nextFile);
      setParsed(doc);
      setProjectName(suggestProjectName(doc.title));
      setNameEdited(false);
    } catch (e) {
      setFile(null);
      setParsed(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage('idle');
    }
  };

  const loadPastedMarkdown = async (rawText: string) => {
    setError(null);
    setCanFallbackLocal(false);
    if (!rawText.trim()) {
      setError('Paste a Markdown research report first.');
      return;
    }
    setStage('parsing');
    try {
      const doc = await parseResearchFile(rawText, 'pasted-research.md');
      setFile(null);
      setParsed(doc);
      setProjectName(suggestProjectName(doc.title));
      setNameEdited(false);
    } catch (e) {
      setParsed(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStage('idle');
    }
  };

  const geminiReady =
    serverStatus == null
      ? true
      : serverStatus.key === 'configured' &&
        (!serverStatus.auth.required || (serverStatus.auth.configured && serverStatus.auth.account != null));

  const runBuild = async (mode: 'gemini' | 'local') => {
    if (busy) return;
    let doc = parsed;
    if (!doc && inputMode === 'paste' && pastedMarkdown.trim()) {
      try {
        doc = await parseResearchFile(pastedMarkdown, 'pasted-research.md');
        setParsed(doc);
        if (!projectName.trim()) setProjectName(doc.title.slice(0, MAX_NAME_LENGTH));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
    if (!doc) return;

    setError(null);
    setCanFallbackLocal(false);
    setPendingBuilt(null);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let blueprint;
      if (mode === 'gemini') {
        setStage('extracting');
        const payload = await prepareResearchExtractRequest(doc, { focusPrompt });
        const extracted = await requestResearchExtraction(payload, { signal: controller.signal });
        blueprint = extracted.blueprint;
      } else {
        blueprint = buildFallbackResearchBlueprint(doc);
      }

      if (controller.signal.aborted) return;
      setStage('building');
      const built = await buildProjectFromResearch(doc, blueprint, {
        nameOverride: nameEdited || mode === 'local' ? projectName.trim() || undefined : undefined,
      });

      if (controller.signal.aborted) return;

      if (syncGithub && githubRepo.trim()) {
        setStage('syncing');
        try {
          const now = Date.now();
          const previewMeta: ProjectMeta = {
            id: 'new',
            name: built.project.name,
            brief: built.project.brief ?? '',
            createdAt: now,
            updatedAt: now,
            lastOpenedAt: now,
            pageCount: built.project.workspace?.pages.length ?? 0,
            sources: defaultSources(built.project.sources),
            ...(built.project.buildSpec ? { buildSpec: built.project.buildSpec } : {}),
          };
          const files = buildProjectRepoFiles({
            project: previewMeta,
            workspace: built.project.workspace ?? null,
            tables: built.project.tables ?? [],
          });
          const description = (built.project.buildSpec?.objective || built.project.brief || built.project.name)
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 320);
          const syncRes = await syncProjectToGithub(
            {
              repo: githubRepo.trim(),
              createIfMissing: true,
              visibility: githubVisibility,
              description,
              commitMessage: `Initial project build from ${doc.fileName} via Voice Whiteboard Studio`,
              files: files.map((f) => ({ path: f.path, content: f.content })),
            },
            controller.signal,
          );
          built.project.github = toProjectGithubLink(syncRes);
        } catch (syncErr) {
          if (controller.signal.aborted) {
            setStage('idle');
            return;
          }
          setPendingBuilt(built);
          setError(
            `Project built successfully, but GitHub sync failed: ${
              syncErr instanceof Error ? syncErr.message : String(syncErr)
            }`,
          );
          setStage('idle');
          return;
        }
      }

      if (controller.signal.aborted) return;
      setStage('saving');
      await onBuilt(built);
    } catch (e) {
      if (controller.signal.aborted) {
        setStage('idle');
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      if (mode === 'gemini') {
        setCanFallbackLocal(true);
      }
      if (e instanceof ResearchApiError && (e.code === 'no-key' || e.code === 'signed-out')) {
        setCanFallbackLocal(true);
      }
      setStage('idle');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const handleCancel = () => {
    if (busy) {
      abortRef.current?.abort();
      abortRef.current = null;
      setStage('idle');
      return;
    }
    onClose();
  };

  const canSubmit =
    !busy &&
    ((parsed != null && projectName.trim() !== '') ||
      (parsed == null && inputMode === 'paste' && pastedMarkdown.trim().length > 20));

  return (
    <dialog
      ref={ref}
      className="dialog research-dialog"
      closedby={busy ? 'none' : 'any'}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClose={() => {
        if (!busy) onClose();
      }}
      aria-labelledby={`${id}-title`}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runBuild(geminiReady ? 'gemini' : 'local');
        }}
      >
        <header className="dialog-header">
          <div className="research-dialog-title">
            <Icon name="document_scanner" size={22} />
            <div>
              <h2 id={`${id}-title`}>Build project from Deep Research (.md)</h2>
              <p className="research-dialog-sub">
                Upload a Markdown (.md) report from Gemini Deep Research or Google Docs — or paste Markdown directly —
                to extract all insights, SQL tables, charts, diagrams &amp; slides into a live project.
              </p>
            </div>
          </div>
          <IconButton icon="close" label="Close" disabled={busy} onClick={onClose} />
        </header>

        <div className="research-dialog-body">
          {!parsed && !busy && (
            <div className="research-mode-tabs" role="tablist" aria-label="Research input method">
              <button
                type="button"
                role="tab"
                aria-selected={inputMode === 'file'}
                className={`research-mode-tab${inputMode === 'file' ? ' active' : ''}`}
                onClick={() => {
                  setInputMode('file');
                  setError(null);
                }}
              >
                <Icon name="upload_file" size={16} /> Upload .md file
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={inputMode === 'paste'}
                className={`research-mode-tab${inputMode === 'paste' ? ' active' : ''}`}
                onClick={() => {
                  setInputMode('paste');
                  setError(null);
                }}
              >
                <Icon name="article" size={16} /> Paste Markdown
              </button>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".md,.markdown,.txt,text/markdown,text/plain,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            hidden
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = '';
              if (picked) {
                setInputMode('file');
                void loadResearchFile(picked);
              }
            }}
          />

          {!parsed && inputMode === 'file' && (
            <div
              className={`research-dropzone${dragOver ? ' drag-over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (busy) return;
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) void loadResearchFile(dropped);
              }}
            >
              <div className="research-drop-empty">
                <Icon name="upload_file" size={32} />
                <strong>Drop a Markdown (.md) research report here</strong>
                <span>
                  Supports Gemini Deep Research &amp; Google Docs Markdown exports (including tables, links &amp;
                  embedded figures), plus .docx files
                </span>
                <button
                  type="button"
                  className="tonal-btn"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="folder_open" size={18} /> Choose .md file
                </button>
              </div>
            </div>
          )}

          {!parsed && inputMode === 'paste' && (
            <div className="research-paste-box">
              <textarea
                value={pastedMarkdown}
                rows={7}
                placeholder={'# Deep Research Topic\n\nPaste your Gemini Deep Research Markdown report here (headings, tables, lists, citations)...'}
                disabled={busy}
                onChange={(e) => setPastedMarkdown(e.target.value)}
              />
              <div className="research-paste-actions">
                <small>{pastedMarkdown.trim() ? `${pastedMarkdown.trim().split(/\s+/).length.toLocaleString()} words pasted` : 'Tip: Click Copy in Gemini Deep Research and paste directly here'}</small>
                <button
                  type="button"
                  className="tonal-btn"
                  disabled={busy || !pastedMarkdown.trim()}
                  onClick={() => void loadPastedMarkdown(pastedMarkdown)}
                >
                  <Icon name="document_scanner" size={16} /> Preview structure
                </button>
              </div>
            </div>
          )}

          {parsed && (
            <div className="research-dropzone has-file">
              <div className="research-preview">
                <div className="research-preview-head">
                  <div className="research-preview-file">
                    <Icon name="article" size={20} />
                    <div>
                      <strong>{parsed.title}</strong>
                      <small>
                        {file ? `${file.name} · ${formatBytes(file.size)}` : 'Pasted Markdown'}
                      </small>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={busy}
                    onClick={() => {
                      setParsed(null);
                      setFile(null);
                      setError(null);
                    }}
                  >
                    Change source
                  </button>
                </div>

                <div className="research-stats">
                  <span className="research-stat">
                    <Icon name="menu_book" size={15} /> {parsed.sections.length} sections · {parsed.wordCount.toLocaleString()} words
                  </span>
                  <span className="research-stat">
                    <Icon name="table_chart" size={15} /> {parsed.tables.length} {parsed.tables.length === 1 ? 'table' : 'tables'}
                  </span>
                  {parsed.images.length > 0 && (
                    <span className="research-stat">
                      <Icon name="image" size={15} /> {parsed.images.length} embedded {parsed.images.length === 1 ? 'visual' : 'visuals'}
                    </span>
                  )}
                  {parsed.citations.length > 0 && (
                    <span className="research-stat">
                      <Icon name="library_books" size={15} /> {parsed.citations.length} cited sources
                    </span>
                  )}
                </div>

                {thumbUrls.length > 0 && (
                  <div className="research-thumb-strip" aria-label="Embedded visuals detected in document">
                    {thumbUrls.map((t) => (
                      <figure key={t.index} className="research-thumb" title={`Visual #${t.index}: ${t.label}`}>
                        <img src={t.url} alt={`Embedded visual ${t.index} from ${t.label}`} />
                        <figcaption>#{t.index}</figcaption>
                      </figure>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {parsed && !busy && (
            <>
              <label className="field">
                <span>Project name</span>
                <input
                  value={projectName}
                  maxLength={MAX_NAME_LENGTH}
                  required
                  placeholder="Project title"
                  onChange={(e) => {
                    setProjectName(e.target.value);
                    setNameEdited(true);
                  }}
                />
                {geminiReady && !nameEdited && (
                  <small>Gemini will generate a concise project title unless you customize this name.</small>
                )}
              </label>

              <label className="field">
                <span>Focus or custom instructions (optional)</span>
                <textarea
                  value={focusPrompt}
                  rows={2}
                  maxLength={500}
                  placeholder="e.g. Emphasize financial scorecard metrics, system architecture, and executive pitch slides"
                  onChange={(e) => setFocusPrompt(e.target.value)}
                />
              </label>

              <div className="research-github-box">
                <label className="research-github-toggle">
                  <input
                    type="checkbox"
                    checked={syncGithub}
                    onChange={(e) => setSyncGithub(e.target.checked)}
                  />
                  <Icon name="cloud_sync" size={17} />
                  <span>
                    <strong>Create or sync a GitHub repository</strong>
                    {githubStatus?.authenticated && githubStatus.login ? (
                      <small>Signed in as @{githubStatus.login}</small>
                    ) : (
                      <small>Auto-creates repo &amp; pushes build spec, docs, SQL, datasets &amp; starter code</small>
                    )}
                  </span>
                </label>

                {syncGithub && (
                  <div className="research-github-fields">
                    <div className="research-github-row">
                      <label className="field">
                        <span>Repository URL or new repo name</span>
                        <input
                          value={githubRepo}
                          placeholder={
                            githubStatus?.login
                              ? `${githubStatus.login}/stage-proof or https://github.com/owner/repo`
                              : 'https://github.com/owner/repo or new-repo-name'
                          }
                          required={syncGithub}
                          onChange={(e) => {
                            setGithubRepo(e.target.value);
                            setGithubRepoEdited(true);
                          }}
                        />
                      </label>
                      <div className="field research-github-vis">
                        <span>Visibility</span>
                        <div className="github-vis-toggle" role="radiogroup" aria-label="New repository visibility">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={githubVisibility === 'private'}
                            className={`github-vis-btn${githubVisibility === 'private' ? ' active' : ''}`}
                            onClick={() => setGithubVisibility('private')}
                          >
                            <Icon name="lock" size={14} /> Private
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={githubVisibility === 'public'}
                            className={`github-vis-btn${githubVisibility === 'public' ? ' active' : ''}`}
                            onClick={() => setGithubVisibility('public')}
                          >
                            <Icon name="public" size={14} /> Public
                          </button>
                        </div>
                      </div>
                    </div>
                    {githubStatus != null && !githubStatus.authenticated && (
                      <small className="research-github-warn">
                        <Icon name="warning" size={14} />{' '}
                        {githubStatus.message || 'Authenticate with `gh auth login` or set GITHUB_TOKEN in studio/.env.'}
                      </small>
                    )}
                  </div>
                )}
              </div>

              <div className="research-outputs-strip" aria-label="Project surfaces that will be built">
                <span><Icon name="build" size={15} /> Product Build Plan</span>
                <span><Icon name="dashboard" size={15} /> Live SQL Dashboard</span>
                <span><Icon name="query_stats" size={15} /> Exploration Board</span>
                <span><Icon name="slideshow" size={15} /> Executive Deck</span>
                <span><Icon name="account_tree" size={15} /> Architecture Diagrams</span>
                <span><Icon name="menu_book" size={15} /> Full Docs &amp; Citations</span>
              </div>

              {serverStatus != null && !geminiReady && (
                <div className="research-mode-note">
                  <Icon name="info" size={16} />
                  <span>
                    {serverStatus.auth.required && (!serverStatus.auth.configured || serverStatus.auth.account == null)
                      ? 'Sign in with Google to run Gemini extraction, or build locally from the document sections & tables.'
                      : 'No Gemini API key configured on the studio server. This import will build locally from document sections, tables & citations.'}
                  </span>
                </div>
              )}
            </>
          )}

          {busy && (
            <div className="research-progress" role="status" aria-live="polite">
              <div className={`research-step ${stage === 'parsing' ? 'active' : 'done'}`}>
                <Icon name={stage === 'parsing' ? 'document_scanner' : 'check_circle'} size={18} />
                <span>Parsed Markdown sections, tables, embedded visuals &amp; citations</span>
              </div>
              <div className={`research-step ${stage === 'extracting' ? 'active' : stage === 'building' || stage === 'syncing' || stage === 'saving' ? 'done' : ''}`}>
                <Icon name={stage === 'building' || stage === 'syncing' || stage === 'saving' ? 'check_circle' : 'lightbulb'} size={18} />
                <span>
                  {stage === 'extracting'
                    ? parsed && parsed.images.length > 0
                      ? `Reading Markdown & ${parsed.images.length} embedded visual figure(s) with Gemini to extract build plan, insights, SQL datasets, charts, diagrams & slides…`
                      : 'Analyzing Markdown research with Gemini to extract build plan, insights, SQL datasets, charts, diagrams & slides…'
                    : 'Extracted build plan, insights, SQL datasets, charts, diagrams & deck'}
                </span>
              </div>
              <div className={`research-step ${stage === 'building' ? 'active' : stage === 'syncing' || stage === 'saving' ? 'done' : ''}`}>
                <Icon name={stage === 'syncing' || stage === 'saving' ? 'check_circle' : 'auto_awesome_mosaic'} size={18} />
                <span>
                  {stage === 'building'
                    ? 'Materializing SQLite tables, verifying SQL queries & laying out diagrams…'
                    : 'Verified live SQL queries, laid out diagrams & synced slide data'}
                </span>
              </div>
              {syncGithub && githubRepo.trim() && (
                <div className={`research-step ${stage === 'syncing' ? 'active' : stage === 'saving' ? 'done' : ''}`}>
                  <Icon name={stage === 'saving' ? 'check_circle' : 'cloud_sync'} size={18} />
                  <span>
                    {stage === 'syncing'
                      ? `Creating / syncing GitHub repository (${githubRepo.trim()})…`
                      : `Synced project files to GitHub (${githubRepo.trim()})`}
                  </span>
                </div>
              )}
              <div className={`research-step ${stage === 'saving' ? 'active' : ''}`}>
                <Icon name="folder_open" size={18} />
                <span>{stage === 'saving' ? 'Saving project & opening workspace…' : 'Save project & open workspace'}</span>
              </div>
            </div>
          )}

          {error && (
            <div className="dialog-error research-error" role="alert">
              <p>{error}</p>
              <div className="research-error-actions">
                {pendingBuilt && (
                  <button
                    type="button"
                    className="tonal-btn"
                    onClick={async () => {
                      const built = pendingBuilt;
                      setPendingBuilt(null);
                      setError(null);
                      setStage('saving');
                      try {
                        await onBuilt(built);
                      } catch (e) {
                        setError(e instanceof Error ? e.message : String(e));
                        setStage('idle');
                      }
                    }}
                  >
                    Open project without GitHub sync
                  </button>
                )}
                {canFallbackLocal && !pendingBuilt && (parsed || pastedMarkdown.trim()) && (
                  <button
                    type="button"
                    className="tonal-btn"
                    onClick={() => void runBuild('local')}
                  >
                    Build locally without Gemini
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="dialog-actions">
          <button type="button" className="text-btn" onClick={handleCancel}>
            {busy ? 'Stop' : 'Cancel'}
          </button>
          {(parsed || (inputMode === 'paste' && pastedMarkdown.trim().length > 20)) && geminiReady && !busy && (
            <button
              type="button"
              className="text-btn"
              onClick={() => void runBuild('local')}
              title="Skip Gemini AI and build directly from the document's sections and tables"
            >
              Quick local import
            </button>
          )}
          <button
            type="submit"
            className="filled-btn"
            disabled={!canSubmit}
          >
            <Icon name={geminiReady ? 'lightbulb' : 'upload_file'} size={18} />
            {busy
              ? stage === 'extracting'
                ? 'Extracting insights…'
                : stage === 'syncing'
                  ? 'Syncing to GitHub…'
                  : 'Building project…'
              : geminiReady
                ? syncGithub && githubRepo.trim()
                  ? 'Build & sync to GitHub'
                  : submitLabel
                : 'Build project locally'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
