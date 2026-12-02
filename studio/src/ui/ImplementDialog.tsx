/**
 * Implement Architecture Dialog:
 *  1. Setup Wizard — AI-guided step-by-step GCP project setup, live Cloud Asset
 *     Inventory, offline Terraform validation, read-only plan, human-approved
 *     apply & real-time Cloud Audit Logs stream.
 *  2. Data-First Audit — inspects attached CSV/Parquet/BigQuery tables + live GCP
 *     inventory to show what data you HAVE, what is MISSING, and draw a tailored
 *     GCP architecture directly on the whiteboard.
 *  3. Files & Code — full Terraform + ADK app + CI/CD + SETUP_GUIDE.md + AGENT_PROMPT.md.
 *  4. Reference Projects — combined mappings to Cloud Foundation Fabric, Terraform
 *     Google Modules, and Google Agents CLI (agent-starter-pack).
 *  5. IAM & Readiness — readiness checklist + edge-inferred least-privilege SAs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { inspectDataSchema, listAllDataSources, type TableSchemaInfo } from '../data/sqlEngine';
import {
  auditDataForArchitecture,
  type DataArchitectureAudit,
  type GcpAssetSummary,
} from '../engine/dataArchitect';
import {
  bundleToZipBlob,
  defaultImplementationOptions,
  generateImplementationBundle,
  type BundleFile,
  type IacStyle,
  type ImplementationOptions,
  type TargetEnvironment,
} from '../engine/implement';
import { hasDiagram, type Scene } from '../engine/types';
import { Icon, IconButton, useStoreRevision, useStudio } from './context';
import { closeTopLayerElement, useDialogLightDismiss } from './domTransitions';
import { download } from './export';
import { SetupWizard } from './SetupWizard';

export type ImplementDialogTab = 'wizard' | 'data' | 'files' | 'references' | 'readiness';

export interface OpenImplementRequest extends Partial<ImplementationOptions> {
  tab?: ImplementDialogTab;
  autoRun?: boolean;
  goal?: string;
}

const REGIONS = [
  'us-central1',
  'us-east1',
  'us-west1',
  'europe-west4',
  'europe-west1',
  'europe-west3',
  'asia-southeast1',
  'asia-northeast1',
];

const CATEGORY_LABELS: Record<BundleFile['category'], string> = {
  spec: 'Spec, Setup & Agent Brief',
  infra: 'Terraform Infrastructure',
  app: 'Application Scaffold',
  ops: 'CI/CD & Scripts',
};

const CATEGORY_ORDER: BundleFile['category'][] = ['spec', 'infra', 'app', 'ops'];

export function ImplementDialog({
  open,
  onClose,
  initialOptions,
}: {
  open: boolean;
  onClose: () => void;
  initialOptions?: OpenImplementRequest | null;
}) {
  const { store, workspace, agent, ensureCanTalk, openDataSources, openGithubSync, notify } = useStudio();
  useStoreRevision(store);
  const scene = store.scene;
  const diagramReady = hasDiagram(scene);
  const ref = useRef<HTMLDialogElement>(null);

  const [opts, setOpts] = useState<ImplementationOptions>(() => ({
    ...defaultImplementationOptions(scene),
    ...(initialOptions ?? {}),
  }));
  const [tab, setTab] = useState<ImplementDialogTab>(initialOptions?.tab ?? 'wizard');
  const [selectedPath, setSelectedPath] = useState<string>('SETUP_GUIDE.md');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [autoRunSignal, setAutoRunSignal] = useState(0);

  // Data-first audit state
  const [dataGoal, setDataGoal] = useState(
    initialOptions?.goal || 'Enterprise RAG assistant and real-time analytics grounded in my attached data',
  );
  const [auditingData, setAuditingData] = useState(false);
  const [dataAudit, setDataAudit] = useState<DataArchitectureAudit | null>(null);
  const [inventoryAssets, setInventoryAssets] = useState<GcpAssetSummary[]>([]);

  const runDataAudit = useCallback(async (
    goalOverride?: string,
    existingInfra?: GcpAssetSummary[],
  ): Promise<DataArchitectureAudit> => {
    setAuditingData(true);
    try {
      if (existingInfra) setInventoryAssets(existingInfra);
      const sources = await listAllDataSources();
      const tables: TableSchemaInfo[] = [];
      for (const s of sources) {
        try {
          const found = await inspectDataSchema({ source: s.id, profile: s.id === 'local' });
          tables.push(...found.tables);
        } catch {
          // Skip unavailable source
        }
      }
      const audit = auditDataForArchitecture({
        tables,
        goal: goalOverride ?? dataGoal,
        gcpInventory: existingInfra ?? inventoryAssets,
      });
      setDataAudit(audit);
      return audit;
    } finally {
      setAuditingData(false);
    }
  }, [dataGoal, inventoryAssets]);

  // Reset defaults only when opening the dialog or receiving a new voice request
  useEffect(() => {
    if (!open) return;
    const { tab: reqTab, autoRun, goal: reqGoal, ...implOpts } = initialOptions ?? {};
    setOpts({
      ...defaultImplementationOptions(scene),
      ...implOpts,
    });
    if (reqGoal) setDataGoal(reqGoal);
    setTab(reqTab ?? 'wizard');
    setSelectedPath('SETUP_GUIDE.md');
    void runDataAudit(reqGoal);
    if (autoRun) {
      setTab('wizard');
      setAutoRunSignal((n) => n + 1);
    }
  }, [open, initialOptions]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const d = ref.current;
    if (d == null) return;
    if (open) {
      d.removeAttribute('data-closing');
      if (!d.open) d.showModal();
      return;
    }
    if (!d.open) return;
    let cancelled = false;
    void closeTopLayerElement(d, () => {
      if (!cancelled && d.open) d.close();
    }, 240);
    return () => {
      cancelled = true;
    };
  }, [open]);

  useDialogLightDismiss(ref, onClose);

  const bundle = useMemo(() => generateImplementationBundle(scene, opts), [scene, opts]);

  const activeFile = useMemo(
    () => bundle.files.find((f) => f.path === selectedPath) ?? bundle.files[0],
    [bundle.files, selectedPath],
  );

  const groupedFiles = useMemo(() => {
    return CATEGORY_ORDER.map((cat) => ({
      category: cat,
      label: CATEGORY_LABELS[cat],
      files: bundle.files.filter((f) => f.category === cat),
    })).filter((g) => g.files.length > 0);
  }, [bundle.files]);

  const copyText = (text: string, key: string, toastMsg: string) => {
    if (!navigator.clipboard?.writeText) {
      notify('Clipboard access is unavailable in this browser; download the ZIP bundle instead.');
      return;
    }
    navigator.clipboard.writeText(text).then(() => {
      setCopiedPath(key);
      notify(toastMsg);
      window.setTimeout(() => setCopiedPath((cur) => (cur === key ? null : cur)), 1800);
    }).catch(() => {
      notify('Could not copy to clipboard.');
    });
  };

  const downloadZip = async () => {
    setDownloading(true);
    try {
      const blob = await bundleToZipBlob(bundle);
      download(`${bundle.slug}-implementation.zip`, blob, 'application/zip');
      notify(`Downloaded ${bundle.slug}-implementation.zip (${bundle.files.length} files).`);
    } catch (e: unknown) {
      notify(`Could not create ZIP archive (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      setDownloading(false);
    }
  };

  const applyDataDrivenDiagram = useCallback(async (auditOverride?: DataArchitectureAudit): Promise<Scene | null> => {
    const audit = auditOverride ?? dataAudit;
    if (!audit) return null;
    const res = await store.create(audit.suggestedDiagram, {
      source: 'manual',
      label: `Data-driven architecture (${audit.tableCount} tables)`,
    });
    if (!res.ok) {
      notify(res.errors[0] ?? 'Could not draw data-driven architecture.');
      return null;
    }
    workspace.showView('diagram');
    if (audit.recommendedServices.some((s) => s.kind === 'ai')) {
      setOpts((o) => ({ ...o, includeAgentScaffold: true }));
    }
    setTab('wizard');
    notify(`Drew data-driven GCP architecture with ${audit.recommendedServices.length} services — ready in Setup Wizard.`);
    return store.scene;
  }, [dataAudit, store, workspace, notify]);

  const promptFile = bundle.files.find((f) => f.path === 'AGENT_PROMPT.md');
  const scoreTone = bundle.readiness.score >= 75 ? 'ready' : 'warn';

  const generateMissingDocs = () => {
    onClose();
    workspace.showView('doc');
    if (ensureCanTalk()) {
      agent.sendText(
        'Write full documentation for this architecture grounded strictly in the latest official Google documentation via Google Developer Knowledge MCP (search_google_docs and get_google_docs), including Low-Level Design, IAM boundaries, implementation code, and verification steps.',
      ).catch(() => undefined);
    }
  };

  return (
    <dialog
      ref={ref}
      className="dialog implement-dialog"
      closedby="any"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={onClose}
      aria-labelledby="implement-title"
    >
      <div className="implement-shell">
        <header className="dialog-header implement-header">
          <div className="implement-title-wrap">
            <div className="implement-title-row">
              <Icon name="rocket_launch" size={22} />
              <h2 id="implement-title">Implement Architecture</h2>
              {diagramReady && (
                <span className={`implement-score-pill tone-${scoreTone}`}>
                  <Icon name={scoreTone === 'ready' ? 'check_circle' : 'warning'} size={14} />
                  Readiness {bundle.readiness.score}%
                </span>
              )}
            </div>
            <p className="implement-subtitle">
              {diagramReady
                ? `${bundle.title} · ${bundle.mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external').length} cloud components · ${bundle.apis.length} GCP APIs · ${bundle.files.length} files`
                : 'Start from your attached data, let AI guide GCP setup step by step, validate Terraform & watch live logs'}
            </p>
          </div>
          <div className="implement-header-actions">
            <button
              type="button"
              className="tonal-btn"
              onClick={() => {
                onClose();
                openGithubSync();
              }}
            >
              <Icon name="cloud_sync" size={17} /> Sync to GitHub
            </button>
            <IconButton icon="close" label="Close" onClick={onClose} />
          </div>
        </header>

        <section className="implement-controls" aria-label="Implementation options">
          <label className="implement-field">
            <span>GCP Sandbox Project ID</span>
            <input
              value={opts.projectId}
              onChange={(e) => setOpts((o) => ({ ...o, projectId: e.target.value.trim() }))}
              spellCheck={false}
              placeholder="my-sandbox-dev"
            />
          </label>

          <label className="implement-field">
            <span>Region</span>
            <input
              list="implement-gcp-regions"
              value={opts.region}
              onChange={(e) => setOpts((o) => ({ ...o, region: e.target.value.trim() }))}
              spellCheck={false}
            />
            <datalist id="implement-gcp-regions">
              {REGIONS.map((r) => <option key={r} value={r} />)}
            </datalist>
          </label>

          <label className="implement-field">
            <span>Environment</span>
            <select
              value={opts.environment}
              onChange={(e) => setOpts((o) => ({ ...o, environment: e.target.value as TargetEnvironment }))}
            >
              <option value="dev">dev (sandbox)</option>
              <option value="staging">staging</option>
              <option value="prod">prod (HA + deletion protection)</option>
            </select>
          </label>

          <label className="implement-field implement-field-wide">
            <span>Terraform Style</span>
            <select
              value={opts.iacStyle}
              onChange={(e) => setOpts((o) => ({ ...o, iacStyle: e.target.value as IacStyle }))}
            >
              <option value="native">Standalone Google Provider (offline validate ready)</option>
              <option value="fabric">Cloud Foundation Fabric modules</option>
              <option value="registry">Terraform Google Modules (Registry)</option>
            </select>
          </label>

          <div className="implement-toggles">
            <label className="implement-check">
              <input
                type="checkbox"
                checked={opts.includeAgentScaffold}
                onChange={(e) => setOpts((o) => ({ ...o, includeAgentScaffold: e.target.checked }))}
              />
              <span>ADK / Agents CLI scaffold</span>
            </label>
            <label className="implement-check">
              <input
                type="checkbox"
                checked={opts.includeCiCd}
                onChange={(e) => setOpts((o) => ({ ...o, includeCiCd: e.target.checked }))}
              />
              <span>GitHub Actions plan CI</span>
            </label>
          </div>
        </section>

        <div className="implement-tabs" role="tablist" aria-label="Implementation preview tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'wizard'}
            className={`implement-tab${tab === 'wizard' ? ' active' : ''}`}
            onClick={() => setTab('wizard')}
          >
            <Icon name="rocket_launch" size={16} />
            <span>Setup Wizard</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'data'}
            className={`implement-tab${tab === 'data' ? ' active' : ''}`}
            onClick={() => setTab('data')}
          >
            <Icon name="database" size={16} />
            <span>Data-First Audit{dataAudit ? ` (${dataAudit.tableCount})` : ''}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
            className={`implement-tab${tab === 'files' ? ' active' : ''}`}
            onClick={() => setTab('files')}
          >
            <Icon name="code" size={16} />
            <span>Files &amp; Code ({bundle.files.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'references'}
            className={`implement-tab${tab === 'references' ? ' active' : ''}`}
            onClick={() => setTab('references')}
          >
            <Icon name="library_books" size={16} />
            <span>Reference Projects</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'readiness'}
            className={`implement-tab${tab === 'readiness' ? ' active' : ''}`}
            onClick={() => setTab('readiness')}
          >
            <Icon name="verified_user" size={16} />
            <span>IAM &amp; Readiness</span>
          </button>
        </div>

        <div className="implement-body">
          {tab === 'wizard' && (
            <SetupWizard
              bundle={bundle}
              diagramReady={diagramReady}
              opts={opts}
              setOpts={setOpts}
              dataAudit={dataAudit}
              dataGoal={dataGoal}
              setDataGoal={setDataGoal}
              onRunDataAudit={runDataAudit}
              onDrawFromData={applyDataDrivenDiagram}
              onOpenDataTab={() => setTab('data')}
              onOpenDataSources={() => { onClose(); openDataSources('bigquery'); }}
              onGenerateDocs={generateMissingDocs}
              autoRunSignal={autoRunSignal}
              notify={notify}
            />
          )}

          {tab === 'data' && (
            <div className="implement-readiness-pane">
              <div className="implement-data-bar">
                <label className="implement-field" style={{ flex: 1 }}>
                  <span>What do you want to build on top of your data?</span>
                  <input
                    value={dataGoal}
                    onChange={(e) => setDataGoal(e.target.value)}
                    placeholder="e.g. Real-time customer RAG assistant + churn analytics"
                  />
                </label>
                <button
                  type="button"
                  className="tonal-btn"
                  disabled={auditingData}
                  onClick={() => { void runDataAudit(); }}
                >
                  <Icon name="refresh" size={16} />
                  <span>{auditingData ? 'Auditing…' : 'Audit Data'}</span>
                </button>
                <button
                  type="button"
                  className="tonal-btn"
                  onClick={() => { onClose(); openDataSources('bigquery'); }}
                >
                  <Icon name="upload_file" size={16} />
                  <span>Add Data / BigQuery</span>
                </button>
              </div>

              {dataAudit && (
                <>
                  <div className="implement-rec-banner">
                    <Icon name="query_stats" size={18} />
                    <div style={{ flex: 1 }}>
                      <strong>
                        Found {dataAudit.tableCount} table{dataAudit.tableCount === 1 ? '' : 's'} ({dataAudit.totalRows.toLocaleString()} rows) · {dataAudit.gaps.length} gap{dataAudit.gaps.length === 1 ? '' : 's'} · {dataAudit.recommendedServices.length} GCP services recommended
                      </strong>
                      <p>
                        {dataAudit.existingGcpInfra.length > 0
                          ? `Combined with ${dataAudit.existingGcpInfra.length} existing live GCP asset(s) from "${opts.projectId}".`
                          : 'Tip: Run "Run AI Auto-Setup (Safe)" in the Setup Wizard tab to also scan existing VPCs, buckets, DBs & services in your GCP project.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="filled-btn"
                      onClick={() => { void applyDataDrivenDiagram(); }}
                    >
                      <Icon name="account_tree" size={16} />
                      <span>Draw Architecture</span>
                    </button>
                  </div>

                  <div className="implement-iam-section">
                    <h4>What Else You Need (Missing Data, PII &amp; Freshness Gaps)</h4>
                    <div className="implement-checks-grid">
                      {dataAudit.gaps.map((g, idx) => (
                        <div key={idx} className={`implement-check-card status-${g.severity === 'low' ? 'pass' : 'warn'}`}>
                          <Icon name={g.severity === 'low' ? 'check_circle' : 'warning'} size={18} />
                          <div>
                            <strong>[{g.severity.toUpperCase()}] {g.title}</strong>
                            <p>{g.detail}</p>
                            <p className="implement-gap-rec"><strong>GCP fix:</strong> {g.recommendation}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="implement-iam-section">
                    <h4>What Data You Already Have</h4>
                    <div className="implement-table-wrap">
                      <table className="implement-table">
                        <thead>
                          <tr>
                            <th>Table / Dataset</th>
                            <th>Source</th>
                            <th>Rows</th>
                            <th>Grain / Kind</th>
                            <th>Signals (PII / Text / Nulls)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dataAudit.haveAssets.length === 0 ? (
                            <tr><td colSpan={5}>No datasets attached yet — upload a CSV/Parquet file or sync BigQuery in Data Sources.</td></tr>
                          ) : dataAudit.haveAssets.slice(0, 12).map((a) => (
                            <tr key={`${a.source}:${a.name}`}>
                              <td><strong>{a.name}</strong></td>
                              <td><code>{a.source}</code></td>
                              <td>{a.rowCount.toLocaleString()}</td>
                              <td>{a.timeGrain ? `${a.kind} (${a.timeGrain})` : a.kind}</td>
                              <td>
                                {[
                                  a.piiColumns.length ? `PII: ${a.piiColumns.join(', ')}` : null,
                                  a.textColumns.length ? `RAG text: ${a.textColumns.join(', ')}` : null,
                                  a.highNullColumns.length ? `Nulls: ${a.highNullColumns.map((h) => `${h.column} ${h.nullPct}%`).join(', ')}` : null,
                                ].filter(Boolean).join(' · ') || 'Structured, ready'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === 'files' && (
            !diagramReady ? (
              <div className="implement-empty">
                <Icon name="account_tree" size={32} />
                <h3>No architecture on the canvas yet</h3>
                <p>Start in <strong>Data-First Audit</strong> or the <strong>Setup Wizard</strong> to generate a GCP architecture from your data.</p>
                <button type="button" className="filled-btn" onClick={() => setTab('data')}>
                  <Icon name="database" size={16} /> Go to Data-First Audit
                </button>
              </div>
            ) : (
              <div className="implement-files-grid">
                <aside className="implement-file-tree" aria-label="Generated files">
                  {groupedFiles.map((group) => (
                    <div key={group.category} className="implement-tree-group">
                      <div className="implement-tree-heading">{group.label}</div>
                      {group.files.map((f) => (
                        <button
                          key={f.path}
                          type="button"
                          className={`implement-tree-item${activeFile?.path === f.path ? ' active' : ''}`}
                          onClick={() => setSelectedPath(f.path)}
                          title={f.description}
                        >
                          <span className="implement-file-path">{f.path}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </aside>
                <div className="implement-code-pane">
                  {activeFile && (
                    <>
                      <div className="implement-code-head">
                        <div className="implement-code-meta">
                          <code>{activeFile.path}</code>
                          <span>{activeFile.description}</span>
                        </div>
                        <button
                          type="button"
                          className="tonal-btn implement-copy-btn"
                          onClick={() => copyText(activeFile.content, activeFile.path, `Copied ${activeFile.path}`)}
                        >
                          <Icon name={copiedPath === activeFile.path ? 'check' : 'content_copy'} size={15} />
                          <span>{copiedPath === activeFile.path ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>
                      <pre className="implement-code"><code>{activeFile.content}</code></pre>
                    </>
                  )}
                </div>
              </div>
            )
          )}

          {tab === 'references' && (
            <div className="implement-refs-pane">
              <div className="implement-eco-grid">
                <a
                  className="implement-eco-card"
                  href="https://github.com/GoogleCloudPlatform/cloud-foundation-fabric"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <div className="implement-eco-head">
                    <strong>Cloud Foundation Fabric</strong>
                    <Icon name="open_in_new" size={14} />
                  </div>
                  <p>Composable Google Cloud Terraform modules &amp; FAST enterprise landing zone blueprints.</p>
                </a>
                <a
                  className="implement-eco-card"
                  href="https://registry.terraform.io/browse/modules?provider=google"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <div className="implement-eco-head">
                    <strong>Terraform Google Modules</strong>
                    <Icon name="open_in_new" size={14} />
                  </div>
                  <p>Official HashiCorp Registry modules (network, sql-db, cloud-run, pubsub, bigquery, gcs).</p>
                </a>
                <a
                  className="implement-eco-card"
                  href="https://github.com/google/agents-cli"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <div className="implement-eco-head">
                    <strong>Google Agents CLI (Starter Pack)</strong>
                    <Icon name="open_in_new" size={14} />
                  </div>
                  <p>ADK agent code, Vertex AI Agent Runtime, evaluation &amp; OpenTelemetry Cloud Trace.</p>
                </a>
              </div>

              <div className="implement-table-wrap">
                <table className="implement-table">
                  <thead>
                    <tr>
                      <th>Component</th>
                      <th>Tech</th>
                      <th>Cloud Foundation Fabric</th>
                      <th>Terraform Registry</th>
                      <th>Agents CLI / ADK</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bundle.mappings
                      .filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external')
                      .map((m) => (
                        <tr key={m.nodeId}>
                          <td><strong>{m.label}</strong></td>
                          <td><code>{m.tech}</code></td>
                          <td>
                            {m.fabric ? (
                              <a href={m.fabric.url} target="_blank" rel="noopener noreferrer">
                                {m.fabric.label}
                              </a>
                            ) : '—'}
                          </td>
                          <td>
                            {m.registry ? (
                              <a href={m.registry.url} target="_blank" rel="noopener noreferrer">
                                {m.registry.label}
                              </a>
                            ) : '—'}
                          </td>
                          <td>
                            {m.agentsCli ? (
                              <a href={m.agentsCli.url} target="_blank" rel="noopener noreferrer">
                                {m.agentsCli.label}
                              </a>
                            ) : '—'}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'readiness' && (
            <div className="implement-readiness-pane">
              <div className="implement-rec-banner">
                <Icon name="build" size={18} />
                <div>
                  <strong>Recommended IaC: {bundle.readiness.recommendedIac === 'terraform' ? 'Terraform + gcloud' : 'gcloud or Terraform'}</strong>
                  <p>{bundle.readiness.recommendedIacReason}</p>
                </div>
              </div>

              <div className="implement-checks-grid">
                {bundle.readiness.checks.map((c) => (
                  <div key={c.id} className={`implement-check-card status-${c.status}`}>
                    <Icon name={c.status === 'pass' ? 'check_circle' : 'warning'} size={18} />
                    <div>
                      <strong>{c.label}</strong>
                      <p>{c.detail}</p>
                    </div>
                  </div>
                ))}
              </div>

              {diagramReady && scene.blocks.length === 0 && (
                <div className="implement-doc-cta">
                  <span>Add Google-Docs-grounded LLD, schemas &amp; ADRs before handing off to an agent.</span>
                  <button type="button" className="tonal-btn" onClick={generateMissingDocs}>
                    <Icon name="menu_book" size={16} /> Generate full Docs
                  </button>
                </div>
              )}

              {bundle.serviceAccounts.length > 0 && (
                <div className="implement-iam-section">
                  <h4>Edge-Inferred Least-Privilege Service Accounts</h4>
                  <div className="implement-sa-grid">
                    {bundle.serviceAccounts.map((sa) => (
                      <div key={sa.id} className="implement-sa-card">
                        <div className="implement-sa-head">
                          <Icon name="shield" size={16} />
                          <strong>{sa.label}</strong>
                          <code>{sa.accountId}</code>
                        </div>
                        <ul>
                          {sa.roles.map((r) => (
                            <li key={r.role}>
                              <code>{r.role}</code>
                              <span>{r.reason}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="implement-footer">
          <span className="implement-guardrail">
            <Icon name="lock" size={15} />
            AI Auto-Setup runs read-only checks &amp; offline validation — creating projects or applying Terraform always requires explicit confirmation.
          </span>
          <div className="implement-footer-actions">
            {diagramReady && promptFile && (
              <button
                type="button"
                className="tonal-btn"
                onClick={() => copyText(promptFile.content, '__prompt__', 'Copied AGENT_PROMPT.md — paste into your AI coding agent')}
              >
                <Icon name={copiedPath === '__prompt__' ? 'check' : 'smart_toy'} size={17} />
                <span>{copiedPath === '__prompt__' ? 'Copied Prompt' : 'Copy Agent Prompt'}</span>
              </button>
            )}
            {diagramReady && (
              <button
                type="button"
                className="filled-btn"
                disabled={downloading}
                onClick={() => { void downloadZip(); }}
              >
                <Icon name="download" size={18} />
                <span>{downloading ? 'Packaging…' : 'Download Repo (.zip)'}</span>
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
