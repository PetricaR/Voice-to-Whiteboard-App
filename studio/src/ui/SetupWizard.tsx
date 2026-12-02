/**
 * Visual 6-Stage Step-by-Step GCP Configuration Wizard with AI Auto-Setup &
 * Real-Time Streaming Infrastructure Logs.
 *
 * Strictly follows the discovery-first workflow:
 *   1. GCP Project & Auth         (verify CLI/auth, pick existing or bootstrap new sandbox)
 *   2. Data & Live Infra Discovery (scan live GCP assets + audit attached data for gaps)
 *   3. Architecture & Docs         (draw/refine whiteboard grounded in Step 2 findings)
 *   4. Validate Terraform & App    (offline terraform fmt/validate, bash -n, py_compile)
 *   5. Read-Only Plan              (terraform plan -out=tfplan diff preview)
 *   6. Approve Apply & Live Logs   (human-confirmed apply gate + live Cloud Audit Logs)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  gcpInfraApi,
  type GcpAuditLogEntry,
  type GcpBootstrapInfo,
  type InfraAction,
  type InfraLogEvent,
  type TerraformPlanSummary,
} from '../data/gcpInfraClient';
import type { DataArchitectureAudit, GcpAssetSummary } from '../engine/dataArchitect';
import {
  generateImplementationBundle,
  type ImplementationBundle,
  type ImplementationOptions,
} from '../engine/implement';
import type { Scene } from '../engine/types';
import { Icon } from './context';
import type { IconName } from './icons';

export type WizardStageId = 'project' | 'discover' | 'arch' | 'validate' | 'plan' | 'apply';
export type WizardStageStatus = 'pending' | 'running' | 'passed' | 'warn' | 'failed' | 'needs_approval';

interface StageState {
  status: WizardStageStatus;
  summary: string;
}

function shortTime(iso: string): string {
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso);
  return m ? m[1] : iso.slice(0, 8);
}

function statusIcon(status: WizardStageStatus): IconName {
  switch (status) {
    case 'passed':
      return 'check_circle';
    case 'running':
      return 'refresh';
    case 'needs_approval':
      return 'shield';
    case 'warn':
      return 'warning';
    case 'failed':
      return 'error';
    default:
      return 'layers';
  }
}

function statusLabel(status: WizardStageStatus): string {
  switch (status) {
    case 'passed':
      return 'Done';
    case 'running':
      return 'Running…';
    case 'needs_approval':
      return 'Approval gate';
    case 'warn':
      return 'Needs setup';
    case 'failed':
      return 'Failed';
    default:
      return 'Pending';
  }
}

export function SetupWizard({
  bundle,
  diagramReady,
  opts,
  setOpts,
  dataAudit,
  dataGoal,
  setDataGoal,
  onRunDataAudit,
  onDrawFromData,
  onOpenDataTab,
  onOpenDataSources,
  onGenerateDocs,
  autoRunSignal,
  notify,
}: {
  bundle: ImplementationBundle;
  diagramReady: boolean;
  opts: ImplementationOptions;
  setOpts: (updater: (prev: ImplementationOptions) => ImplementationOptions) => void;
  dataAudit: DataArchitectureAudit | null;
  dataGoal: string;
  setDataGoal: (goal: string) => void;
  onRunDataAudit: (goalOverride?: string, existingInfra?: GcpAssetSummary[]) => Promise<DataArchitectureAudit>;
  onDrawFromData: (auditOverride?: DataArchitectureAudit) => Promise<Scene | null>;
  onOpenDataTab: () => void;
  onOpenDataSources: () => void;
  onGenerateDocs: () => void;
  /** Incrementing token triggered when Gemini Live calls `run_setup_wizard`. */
  autoRunSignal: number;
  notify: (message: string) => void;
}) {
  const [bootstrap, setBootstrap] = useState<GcpBootstrapInfo | null>(null);
  const [bootstrapLoading, setBootstrapLoading] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const [projectMode, setProjectMode] = useState<'existing' | 'new'>('existing');
  const [selectedBillingId, setSelectedBillingId] = useState('');
  const [createStateBucket, setCreateStateBucket] = useState(true);
  const [confirmBootstrapId, setConfirmBootstrapId] = useState('');

  const [activeStage, setActiveStage] = useState<WizardStageId>('project');
  const [stages, setStages] = useState<Record<WizardStageId, StageState>>({
    project: { status: 'pending', summary: 'Verify gcloud auth, pick existing project or create sandbox.' },
    discover: { status: 'pending', summary: 'Scan live GCP infra & audit attached data (have vs. missing).' },
    arch: {
      status: diagramReady ? 'passed' : 'pending',
      summary: diagramReady
        ? `${bundle.title} (${bundle.readiness.score}% readiness)`
        : 'Draw data-driven GCP architecture & LLD docs from Step 2.',
    },
    validate: { status: 'pending', summary: 'Run offline terraform fmt, validate, bash & python checks.' },
    plan: { status: 'pending', summary: 'Generate read-only terraform plan diff.' },
    apply: { status: 'pending', summary: 'Human-approved apply & live Cloud Audit Logs.' },
  });

  const [runningLabel, setRunningLabel] = useState<string | null>(null);
  const [logs, setLogs] = useState<InfraLogEvent[]>([]);
  const [consoleExpanded, setConsoleExpanded] = useState(true);
  const [inventoryAssets, setInventoryAssets] = useState<GcpAssetSummary[]>([]);
  const [auditLogs, setAuditLogs] = useState<GcpAuditLogEntry[]>([]);
  const [watchAuditLogs, setWatchAuditLogs] = useState(false);
  const [planReady, setPlanReady] = useState(false);
  const [planSummary, setPlanSummary] = useState<TerraformPlanSummary | null>(null);
  const [confirmApplyId, setConfirmApplyId] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const consoleRef = useRef<HTMLDivElement>(null);
  const lastAutoRunRef = useRef(0);

  const setStage = useCallback((id: WizardStageId, status: WizardStageStatus, summary: string) => {
    setStages((prev) => ({ ...prev, [id]: { status, summary } }));
  }, []);

  const appendLog = useCallback((kind: InfraLogEvent['kind'], message: string) => {
    setLogs((prev) => [...prev.slice(-450), { ts: new Date().toISOString(), kind, message }]);
  }, []);

  // Keep Step 3 synced when diagram changes
  useEffect(() => {
    setStages((prev) => {
      if (prev.arch.status === 'running') return prev;
      return {
        ...prev,
        arch: {
          status: diagramReady ? 'passed' : prev.arch.status === 'pending' ? 'pending' : 'warn',
          summary: diagramReady
            ? `${bundle.title} · ${bundle.mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external').length} GCP components (${bundle.readiness.score}% ready)`
            : 'Draw data-driven GCP architecture & LLD docs from Step 2.',
        },
      };
    });
  }, [diagramReady, bundle.title, bundle.readiness.score, bundle.mappings]);

  // Load local GCP bootstrap info (read-only: CLI versions, account, projects, billing accounts)
  const loadBootstrapInfo = useCallback(async () => {
    setBootstrapLoading(true);
    setBootstrapError(null);
    try {
      const info = await gcpInfraApi.bootstrapInfo();
      setBootstrap(info);
      const openBilling = info.billingAccounts.find((b) => b.open) ?? info.billingAccounts[0];
      if (openBilling) setSelectedBillingId((cur) => cur || openBilling.id);
      const existsInList = info.projects.some((p) => p.projectId === opts.projectId);
      if (existsInList) {
        setProjectMode('existing');
      } else if (info.projects.length > 0 && opts.projectId.endsWith('-dev')) {
        setProjectMode('existing');
      } else {
        setProjectMode('new');
      }
    } catch (e: unknown) {
      setBootstrapError(e instanceof Error ? e.message : String(e));
    } finally {
      setBootstrapLoading(false);
    }
  }, [opts.projectId]);

  useEffect(() => {
    void loadBootstrapInfo();
    return () => {
      abortRef.current?.abort();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-scroll streaming log console
  useEffect(() => {
    const el = consoleRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length]);

  // Live 5s polling for GCP Cloud Audit Logs
  useEffect(() => {
    if (!watchAuditLogs || !opts.projectId) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await gcpInfraApi.auditLogs(opts.projectId, 20);
        if (active) setAuditLogs(res.entries);
      } catch {
        // Keep watching silently
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [watchAuditLogs, opts.projectId]);

  /** Low-level SSE runner for a single server action. */
  const runStream = useCallback(async (
    action: InfraAction,
    ctrl: AbortController,
    extra?: {
      projectId?: string;
      bundleOverride?: ImplementationBundle;
      confirmProjectId?: string;
    },
  ): Promise<{
    doneData: Record<string, unknown>;
    assets?: GcpAssetSummary[];
    entries?: GcpAuditLogEntry[];
  }> => {
    const activeBundle = extra?.bundleOverride ?? bundle;
    const targetProject = (extra?.projectId ?? opts.projectId).trim();
    const needsFiles = action === 'validate' || action === 'plan';
    let assets: GcpAssetSummary[] | undefined;
    let entries: GcpAuditLogEntry[] | undefined;

    const done = await gcpInfraApi.streamRun(
      {
        action,
        projectId: targetProject,
        region: opts.region,
        environment: opts.environment,
        slug: activeBundle.slug,
        ...(needsFiles ? { files: activeBundle.files.map((f) => ({ path: f.path, content: f.content })) } : {}),
        ...(extra?.confirmProjectId ? { confirmProjectId: extra.confirmProjectId } : {}),
        ...(action === 'bootstrap_project'
          ? {
              billingAccountId: selectedBillingId || undefined,
              createStateBucket,
              projectDisplayName: activeBundle.title,
            }
          : {}),
      },
      (ev) => {
        setLogs((prev) => [...prev.slice(-450), ev]);
        if (ev.kind === 'inventory' && ev.data && typeof ev.data === 'object') {
          const d = ev.data as { assets?: GcpAssetSummary[] };
          if (Array.isArray(d.assets)) {
            assets = d.assets;
            setInventoryAssets(d.assets);
          }
        }
        if (ev.kind === 'audit_logs' && ev.data && typeof ev.data === 'object') {
          const d = ev.data as { entries?: GcpAuditLogEntry[] };
          if (Array.isArray(d.entries)) {
            entries = d.entries;
            setAuditLogs(d.entries);
          }
        }
      },
      ctrl.signal,
    );

    return {
      doneData: (done?.data && typeof done.data === 'object' ? done.data : {}) as Record<string, unknown>,
      assets,
      entries,
    };
  }, [bundle, opts.projectId, opts.region, opts.environment, selectedBillingId, createStateBucket]);

  /** Step 1: Verify Project & Billing */
  const runStep1Preflight = useCallback(async () => {
    const targetProject = opts.projectId.trim();
    if (!targetProject) {
      notify('Enter or select a GCP Project ID first.');
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 1 · Preflight');
    setActiveStage('project');
    setConsoleExpanded(true);
    setStage('project', 'running', `Verifying gcloud auth & project "${targetProject}"…`);
    try {
      const { doneData } = await runStream('preflight', ctrl);
      const exists = Boolean(doneData.projectExists);
      setStage(
        'project',
        exists ? 'passed' : 'needs_approval',
        exists
          ? `Project "${targetProject}" verified & accessible.`
          : `Project "${targetProject}" not found — create it below or pick an existing project.`,
      );
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('project', 'failed', 'Preflight check failed — inspect logs.');
    } finally {
      setRunningLabel(null);
    }
  }, [opts.projectId, runStream, setStage, appendLog, notify]);

  /** Step 1 (New Sandbox): Human-Confirmed Project Bootstrap */
  const runStep1Bootstrap = useCallback(async () => {
    const targetProject = opts.projectId.trim();
    if (!targetProject || confirmBootstrapId.trim() !== targetProject) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 1 · Bootstrap Sandbox');
    setActiveStage('project');
    setConsoleExpanded(true);
    setStage('project', 'running', `Bootstrapping sandbox project "${targetProject}"…`);
    try {
      const { doneData } = await runStream('bootstrap_project', ctrl, { confirmProjectId: confirmBootstrapId });
      setConfirmBootstrapId('');
      setStage(
        'project',
        doneData.ok ? 'passed' : 'warn',
        doneData.ok ? `Sandbox "${targetProject}" bootstrapped and APIs enabled.` : 'Bootstrap finished with warnings — inspect logs.',
      );
      void loadBootstrapInfo();
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('project', 'failed', 'Sandbox bootstrap failed.');
    } finally {
      setRunningLabel(null);
    }
  }, [opts.projectId, confirmBootstrapId, runStream, setStage, loadBootstrapInfo, appendLog]);

  /** Step 2: Live GCP Inventory + Data-First Audit combined */
  const runStep2Discovery = useCallback(async () => {
    const targetProject = opts.projectId.trim();
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 2 · Data & Infra Discovery');
    setActiveStage('discover');
    setConsoleExpanded(true);
    setStage('discover', 'running', `Scanning live GCP assets in "${targetProject}" & auditing attached data…`);
    try {
      let assets: GcpAssetSummary[] = inventoryAssets;
      if (targetProject) {
        const invRes = await runStream('inventory', ctrl);
        assets = invRes.assets ?? [];
      }
      const audit = await onRunDataAudit(dataGoal, assets);
      appendLog(
        'ok',
        `Data & Infra Discovery complete: ${audit.tableCount} table(s) (${audit.totalRows.toLocaleString()} rows), ${assets.length} live GCP asset(s), ${audit.gaps.length} gap(s) flagged.`,
      );
      setStage(
        'discover',
        'passed',
        `${audit.tableCount} table(s) + ${assets.length} live GCP asset(s) · ${audit.gaps.length} gap(s) identified.`,
      );
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('discover', 'warn', 'Discovery hit a warning — inspect logs below.');
    } finally {
      setRunningLabel(null);
    }
  }, [opts.projectId, inventoryAssets, dataGoal, runStream, onRunDataAudit, setStage, appendLog]);

  /** Step 3: Draw/Refresh Architecture from Step 2 Discovery */
  const runStep3DrawArchitecture = useCallback(async () => {
    setRunningLabel('Step 3 · Drawing Architecture');
    setActiveStage('arch');
    setStage('arch', 'running', 'Auditing data + live GCP inventory and drawing whiteboard architecture…');
    try {
      const freshAudit = await onRunDataAudit(dataGoal, inventoryAssets);
      const scene = await onDrawFromData(freshAudit);
      if (scene) {
        appendLog('ok', `Drew "${scene.title}" (${scene.nodes.length} components) grounded in ${freshAudit.tableCount} table(s) & ${inventoryAssets.length} live GCP asset(s).`);
        setStage('arch', 'passed', `${scene.title} · ${scene.nodes.length} nodes grounded in Step 2 discovery.`);
      } else {
        setStage('arch', 'warn', 'Could not draw architecture.');
      }
    } finally {
      setRunningLabel(null);
    }
  }, [dataGoal, inventoryAssets, onRunDataAudit, onDrawFromData, setStage, appendLog]);

  /** Step 4: Offline Validate Terraform + App */
  const runStep4Validate = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 4 · Offline Validate');
    setActiveStage('validate');
    setConsoleExpanded(true);
    setStage('validate', 'running', 'Running terraform fmt, init -backend=false, validate, bash -n & py_compile…');
    try {
      const { doneData } = await runStream('validate', ctrl);
      setStage(
        'validate',
        doneData.ok ? 'passed' : 'failed',
        doneData.ok ? 'Terraform fmt + validate, Bash & Python checks all passed.' : 'Validation failed — inspect logs.',
      );
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('validate', 'failed', 'Validation failed.');
    } finally {
      setRunningLabel(null);
    }
  }, [runStream, setStage, appendLog]);

  /** Step 5: Read-Only Terraform Plan */
  const runStep5Plan = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 5 · Read-Only Plan');
    setActiveStage('plan');
    setConsoleExpanded(true);
    setPlanReady(false);
    setPlanSummary(null);
    setStage('plan', 'running', `Running read-only terraform plan against "${opts.projectId}"…`);
    try {
      const { doneData } = await runStream('plan', ctrl);
      const ready = Boolean(doneData.planReady);
      const summary = (doneData.planSummary as TerraformPlanSummary | null | undefined) ?? null;
      setPlanReady(ready);
      setPlanSummary(summary);
      setStage(
        'plan',
        ready ? 'needs_approval' : 'warn',
        ready ? `Read-only plan ready (${summary?.summary ?? 'infra/tfplan saved'}).` : 'Plan reported issues — check logs.',
      );
      if (ready) {
        setStage('apply', 'needs_approval', 'Plan saved — review diff and confirm project ID to apply.');
        setActiveStage('apply');
      }
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('plan', 'failed', 'Plan failed.');
    } finally {
      setRunningLabel(null);
    }
  }, [opts.projectId, runStream, setStage, appendLog]);

  /** Step 6a: Fetch Live Cloud Audit Logs */
  const runStep6AuditLogs = useCallback(async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 6 · Cloud Audit Logs');
    setActiveStage('apply');
    setConsoleExpanded(true);
    try {
      const { entries } = await runStream('audit_logs', ctrl);
      const count = entries?.length ?? 0;
      setStage('apply', planReady ? 'needs_approval' : 'passed', `Loaded ${count} live Cloud Audit Log entries.`);
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
    } finally {
      setRunningLabel(null);
    }
  }, [runStream, planReady, setStage, appendLog]);

  /** Step 6b: Human-Confirmed Terraform Apply */
  const runStep6Apply = useCallback(async () => {
    const targetProject = opts.projectId.trim();
    if (!targetProject || confirmApplyId.trim() !== targetProject) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningLabel('Step 6 · Applying Plan');
    setActiveStage('apply');
    setConsoleExpanded(true);
    setStage('apply', 'running', `Applying human-approved infra/tfplan to "${targetProject}"…`);
    try {
      const { doneData } = await runStream('apply', ctrl, { confirmProjectId: confirmApplyId });
      setPlanReady(false);
      setConfirmApplyId('');
      setStage('apply', doneData.ok ? 'passed' : 'failed', doneData.ok ? 'Provisioned! Inspect Cloud Audit Logs below.' : 'Apply exited with errors.');
    } catch (e: unknown) {
      appendLog('error', e instanceof Error ? e.message : String(e));
      setStage('apply', 'failed', 'Apply failed.');
    } finally {
      setRunningLabel(null);
    }
  }, [opts.projectId, confirmApplyId, runStream, setStage, appendLog]);

  /**
   * Full AI Automated Safe Setup (strict 1 → 2 → 3 → 4 → 5 → 6 order, ZERO cloud mutations):
   *   1. Verify GCP Project & Auth
   *   2. Scan Live GCP Infrastructure + Audit Attached Data (combined)
   *   3. Draw Data + Infra Grounded Architecture (if canvas is blank)
   *   4. Validate Generated Terraform + App Offline
   *   5. Run Read-Only Terraform Plan (if project exists & Step 4 passed)
   *   6. Fetch Live Cloud Audit Logs & pause at Human-Approved Apply Gate
   */
  const runAiAutoSetup = useCallback(async () => {
    const targetProject = opts.projectId.trim();
    if (!targetProject) {
      notify('Enter or select a GCP Project ID first.');
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setConsoleExpanded(true);
    setPlanReady(false);
    setPlanSummary(null);

    try {
      // --- STEP 1: GCP Project & Auth ---
      setRunningLabel('Step 1/6 · GCP Project & Auth');
      setActiveStage('project');
      setStage('project', 'running', `Verifying gcloud, terraform, auth & project "${targetProject}"…`);
      const s1 = await runStream('preflight', ctrl);
      const projectExists = Boolean(s1.doneData.projectExists);
      setStage(
        'project',
        projectExists ? 'passed' : 'needs_approval',
        projectExists
          ? `CLI ready & project "${targetProject}" verified.`
          : `Project "${targetProject}" does not exist yet — approve Bootstrap in Step 1 to create it.`,
      );

      // --- STEP 2: Data & Live Infra Discovery ---
      setRunningLabel('Step 2/6 · Data & Live Infra Discovery');
      setActiveStage('discover');
      setStage('discover', 'running', 'Scanning live GCP infrastructure & auditing attached data…');
      let discoveredAssets: GcpAssetSummary[] = [];
      if (projectExists) {
        const s2Inv = await runStream('inventory', ctrl);
        discoveredAssets = s2Inv.assets ?? [];
      } else {
        appendLog('warn', 'Skipped live GCP inventory scan until sandbox project is created in Step 1.');
      }
      const freshAudit = await onRunDataAudit(dataGoal, discoveredAssets);
      appendLog(
        'ok',
        `Step 2 Discovery: ${freshAudit.tableCount} table(s) (${freshAudit.totalRows.toLocaleString()} rows) + ${discoveredAssets.length} live GCP asset(s) · ${freshAudit.gaps.length} gap(s) flagged.`,
      );
      setStage(
        'discover',
        'passed',
        `${freshAudit.tableCount} table(s) + ${discoveredAssets.length} live GCP asset(s) · ${freshAudit.gaps.length} gap(s) found.`,
      );

      // --- STEP 3: Architecture & Docs (Whiteboard) ---
      setRunningLabel('Step 3/6 · Architecture & Docs');
      setActiveStage('arch');
      let effectiveBundle = bundle;
      if (!diagramReady) {
        setStage('arch', 'running', 'Drawing GCP architecture grounded in Step 2 data & live infrastructure…');
        const drawnScene = await onDrawFromData(freshAudit);
        if (drawnScene) {
          const nextOpts: ImplementationOptions = {
            ...opts,
            includeAgentScaffold: opts.includeAgentScaffold || freshAudit.recommendedServices.some((s) => s.kind === 'ai'),
          };
          effectiveBundle = generateImplementationBundle(drawnScene, nextOpts);
          appendLog('ok', `Drew "${drawnScene.title}" (${drawnScene.nodes.length} components) reusing discovered GCP assets.`);
          setStage('arch', 'passed', `${drawnScene.title} · ${drawnScene.nodes.length} components (${effectiveBundle.readiness.score}% ready).`);
        } else {
          setStage('arch', 'warn', 'Could not auto-draw architecture.');
        }
      } else {
        setStage(
          'arch',
          'passed',
          `${bundle.title} · ${bundle.mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external').length} GCP components (${bundle.readiness.score}% ready).`,
        );
      }

      // --- STEP 4: Offline Validate Terraform & App ---
      setRunningLabel('Step 4/6 · Offline Validate');
      setActiveStage('validate');
      setStage('validate', 'running', `Validating ${effectiveBundle.files.length} generated files (Terraform + Bash + Python)…`);
      const s4 = await runStream('validate', ctrl, { bundleOverride: effectiveBundle });
      const validateOk = Boolean(s4.doneData.ok);
      setStage(
        'validate',
        validateOk ? 'passed' : 'failed',
        validateOk ? 'Terraform fmt + validate, Bash & Python checks all passed.' : 'Offline validation failed — inspect logs.',
      );

      // --- STEP 5: Read-Only Terraform Plan ---
      setRunningLabel('Step 5/6 · Read-Only Plan');
      setActiveStage('plan');
      let isPlanReady = false;
      if (projectExists && validateOk) {
        setStage('plan', 'running', `Running read-only terraform plan against "${targetProject}"…`);
        const s5 = await runStream('plan', ctrl, { bundleOverride: effectiveBundle });
        isPlanReady = Boolean(s5.doneData.planReady);
        const summary = (s5.doneData.planSummary as TerraformPlanSummary | null | undefined) ?? null;
        setPlanReady(isPlanReady);
        setPlanSummary(summary);
        setStage(
          'plan',
          isPlanReady ? 'needs_approval' : 'warn',
          isPlanReady
            ? `Read-only plan ready (${summary?.summary ?? 'infra/tfplan saved'}). Review diff before applying.`
            : 'terraform plan reported warnings — check logs.',
        );
      } else {
        setStage(
          'plan',
          'warn',
          !projectExists ? 'Create/select an existing GCP project in Step 1 before running plan.' : 'Fix Step 4 validation errors before running plan.',
        );
      }

      // --- STEP 6: Live Cloud Audit Logs + Human Approval Gate ---
      setRunningLabel('Step 6/6 · Cloud Audit Logs');
      setActiveStage('apply');
      if (projectExists) {
        const s6 = await runStream('audit_logs', ctrl);
        const count = s6.entries?.length ?? 0;
        setStage(
          'apply',
          isPlanReady ? 'needs_approval' : 'passed',
          `Loaded ${count} live Cloud Audit Log entries.${isPlanReady ? ' Awaiting human confirmation to apply.' : ''}`,
        );
      } else {
        setStage('apply', 'warn', 'Cloud Audit Logs will stream once the sandbox project exists.');
      }

      appendLog('done', 'AI Auto-Setup finished cleanly in 1 → 6 order (0 live GCP mutations performed).');
    } catch (e: unknown) {
      if ((e as { name?: string })?.name === 'AbortError') {
        appendLog('warn', 'AI Auto-Setup stopped by user.');
      } else {
        appendLog('error', e instanceof Error ? e.message : String(e));
      }
    } finally {
      setRunningLabel(null);
    }
  }, [opts, bundle, diagramReady, dataGoal, runStream, onRunDataAudit, onDrawFromData, setStage, appendLog, notify]);

  // Triggered automatically when Gemini Live invokes `run_setup_wizard`
  // Micro-delay prevents React 19 StrictMode's synthetic cleanup from aborting the SSE stream.
  useEffect(() => {
    if (autoRunSignal <= 0 || autoRunSignal === lastAutoRunRef.current) return;
    const timer = window.setTimeout(() => {
      if (autoRunSignal === lastAutoRunRef.current) return;
      lastAutoRunRef.current = autoRunSignal;
      void runAiAutoSetup();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [autoRunSignal, runAiAutoSetup]);

  const assetCountsByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of inventoryAssets) {
      counts.set(a.category, (counts.get(a.category) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [inventoryAssets]);

  const projectExistsInList = bootstrap?.projects.some((p) => p.projectId === opts.projectId) ?? false;

  const stepList: { id: WizardStageId; num: number; title: string }[] = [
    { id: 'project', num: 1, title: 'GCP Project & Auth' },
    { id: 'discover', num: 2, title: 'Data & Live Infra Discovery' },
    { id: 'arch', num: 3, title: 'Architecture & Docs' },
    { id: 'validate', num: 4, title: 'Validate Terraform & App' },
    { id: 'plan', num: 5, title: 'Read-Only Plan' },
    { id: 'apply', num: 6, title: 'Approve Apply & Live Logs' },
  ];

  const completedCount = stepList.filter((s) => stages[s.id].status === 'passed').length;

  return (
    <div className="wizard-root">
      {/* Top Hero Banner with Toolchain Pills & 1-Click AI Auto-Setup */}
      <div className="wizard-hero">
        <div className="wizard-hero-left">
          <div className="wizard-hero-title">
            <Icon name="smart_toy" size={20} />
            <strong>AI-Guided GCP Setup Wizard</strong>
            <span className="wizard-progress-chip">{completedCount}/{stepList.length} stages done</span>
          </div>
          <div className="wizard-env-pills">
            {bootstrapLoading ? (
              <span className="wizard-env-pill">Detecting local GCP toolchain…</span>
            ) : bootstrapError ? (
              <span className="wizard-env-pill warn">{bootstrapError}</span>
            ) : bootstrap ? (
              <>
                <span className={`wizard-env-pill ${bootstrap.gcloudVersion ? 'ok' : 'warn'}`}>
                  <Icon name={bootstrap.gcloudVersion ? 'check_circle' : 'warning'} size={13} />
                  gcloud {bootstrap.gcloudVersion ?? 'missing'}
                </span>
                <span className={`wizard-env-pill ${bootstrap.terraformVersion ? 'ok' : 'warn'}`}>
                  <Icon name={bootstrap.terraformVersion ? 'check_circle' : 'warning'} size={13} />
                  Terraform {bootstrap.terraformVersion ?? 'missing'}
                </span>
                <span className={`wizard-env-pill ${bootstrap.activeAccount ? 'ok' : 'warn'}`}>
                  <Icon name={bootstrap.activeAccount ? 'verified_user' : 'warning'} size={13} />
                  {bootstrap.activeAccount ?? 'Not signed in'}
                </span>
                <span className={`wizard-env-pill ${bootstrap.adcConfigured ? 'ok' : 'warn'}`}>
                  <Icon name={bootstrap.adcConfigured ? 'lock' : 'warning'} size={13} />
                  ADC {bootstrap.adcConfigured ? 'ready' : 'run gcloud auth application-default login'}
                </span>
              </>
            ) : null}
          </div>
        </div>
        <div className="wizard-hero-actions">
          {runningLabel ? (
            <button type="button" className="tonal-btn" onClick={() => abortRef.current?.abort()}>
              <Icon name="stop" size={16} />
              <span>Stop ({runningLabel})</span>
            </button>
          ) : (
            <button
              type="button"
              className="filled-btn"
              onClick={() => { void runAiAutoSetup(); }}
            >
              <Icon name="play_arrow" size={18} />
              <span>Run AI Auto-Setup (Safe)</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Split: Left 6-Step Visual Stepper + Right Active Stage Card */}
      <div className="wizard-grid">
        <nav className="wizard-stepper" aria-label="Setup steps">
          {stepList.map((s) => {
            const st = stages[s.id];
            const active = activeStage === s.id;
            return (
              <button
                key={s.id}
                type="button"
                className={`wizard-step-btn status-${st.status}${active ? ' active' : ''}`}
                onClick={() => setActiveStage(s.id)}
              >
                <span className="wizard-step-num">{s.num}</span>
                <div className="wizard-step-copy">
                  <div className="wizard-step-head">
                    <strong>{s.title}</strong>
                    <span className={`wizard-status-badge status-${st.status}`}>
                      <Icon name={statusIcon(st.status)} size={12} />
                      {statusLabel(st.status)}
                    </span>
                  </div>
                  <span className="wizard-step-summary">{st.summary}</span>
                </div>
              </button>
            );
          })}
        </nav>

        <div className="wizard-detail-card">
          {activeStage === 'project' && (
            <div className="wizard-stage-body">
              <h3>Step 1 · GCP Project &amp; Auth</h3>
              <p>
                Start by choosing an existing GCP project to inspect or creating an isolated sandbox project before
                scanning data, live infrastructure, and designing the architecture.
              </p>
              <div className="wizard-mode-row" role="radiogroup" aria-label="Project setup mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={projectMode === 'existing'}
                  className={`wizard-mode-card${projectMode === 'existing' ? ' active' : ''}`}
                  onClick={() => setProjectMode('existing')}
                >
                  <strong>Use Existing Project</strong>
                  <span>Scan live resources &amp; run read-only plan safely</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={projectMode === 'new'}
                  className={`wizard-mode-card${projectMode === 'new' ? ' active' : ''}`}
                  onClick={() => setProjectMode('new')}
                >
                  <strong>Create New Sandbox Project</strong>
                  <span>Creates isolated project, links billing, APIs &amp; tfstate bucket</span>
                </button>
              </div>

              {projectMode === 'existing' ? (
                <div className="wizard-form-block">
                  {bootstrap && bootstrap.projects.length > 0 ? (
                    <label className="implement-field">
                      <span>Accessible GCP Projects ({bootstrap.projects.length})</span>
                      <select
                        value={projectExistsInList ? opts.projectId : ''}
                        onChange={(e) => {
                          if (e.target.value) {
                            setOpts((o) => ({ ...o, projectId: e.target.value }));
                            setPlanReady(false);
                          }
                        }}
                      >
                        <option value="">Select an existing project…</option>
                        {bootstrap.projects.map((p) => (
                          <option key={p.projectId} value={p.projectId}>
                            {p.projectId} ({p.name})
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <p className="wizard-muted">No accessible projects listed yet — verify <code>gcloud auth login</code> or type a project ID above.</p>
                  )}
                  <div className="wizard-stage-actions">
                    <button
                      type="button"
                      className="filled-btn"
                      disabled={runningLabel != null}
                      onClick={() => { void runStep1Preflight(); }}
                    >
                      <Icon name="verified_user" size={16} /> Verify Project &amp; Auth
                    </button>
                    <button type="button" className="tonal-btn" onClick={() => { void loadBootstrapInfo(); }}>
                      <Icon name="refresh" size={16} /> Refresh Projects
                    </button>
                    <button type="button" className="text-btn" onClick={() => setActiveStage('discover')}>
                      Next: Data &amp; Live Infra →
                    </button>
                  </div>
                </div>
              ) : (
                <div className="wizard-form-block">
                  <div className="wizard-two-col">
                    <label className="implement-field">
                      <span>New Sandbox Project ID (globally unique)</span>
                      <input
                        value={opts.projectId}
                        onChange={(e) => setOpts((o) => ({ ...o, projectId: e.target.value.trim() }))}
                        spellCheck={false}
                        placeholder="my-rag-sandbox-dev"
                      />
                    </label>
                    <label className="implement-field">
                      <span>Billing Account</span>
                      <select
                        value={selectedBillingId}
                        onChange={(e) => setSelectedBillingId(e.target.value)}
                      >
                        <option value="">(Skip billing link for now)</option>
                        {(bootstrap?.billingAccounts ?? []).map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.displayName} ({b.id}){b.open ? '' : ' [closed]'}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <label className="implement-check">
                    <input
                      type="checkbox"
                      checked={createStateBucket}
                      onChange={(e) => setCreateStateBucket(e.target.checked)}
                    />
                    <span>Create versioned <code>gs://{opts.projectId || '<project>'}-tfstate</code> bucket &amp; enable bootstrap APIs</span>
                  </label>
                  <div className="implement-apply-gate">
                    <div>
                      <strong>Approval Required — Creates Live GCP Project</strong>
                      <p>Type <code>{opts.projectId}</code> to confirm creating &amp; bootstrapping this sandbox project.</p>
                    </div>
                    <div className="implement-apply-controls">
                      <input
                        value={confirmBootstrapId}
                        onChange={(e) => setConfirmBootstrapId(e.target.value)}
                        placeholder={`Type ${opts.projectId}`}
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="filled-btn"
                        disabled={runningLabel != null || !opts.projectId || confirmBootstrapId.trim() !== opts.projectId}
                        onClick={() => { void runStep1Bootstrap(); }}
                      >
                        <Icon name="rocket_launch" size={16} /> Bootstrap Sandbox
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeStage === 'discover' && (
            <div className="wizard-stage-body">
              <h3>Step 2 · Data &amp; Live Infra Discovery (What You Have vs. Missing)</h3>
              <p>
                Scans existing live GCP resources in <code>{opts.projectId}</code> (via Cloud Asset Inventory) AND audits
                your attached CSV/Parquet/BigQuery datasets so Step 3 designs on top of what already exists and flags
                missing data, PII protection, or streaming gaps.
              </p>
              <label className="implement-field">
                <span>Architecture goal for your data</span>
                <input
                  value={dataGoal}
                  onChange={(e) => setDataGoal(e.target.value)}
                  placeholder="e.g. Real-time customer RAG assistant + churn analytics"
                />
              </label>
              {dataAudit && (
                <div className="wizard-kv-row">
                  <span><strong>{dataAudit.tableCount}</strong> attached tables ({dataAudit.totalRows.toLocaleString()} rows)</span>
                  <span><strong>{inventoryAssets.length}</strong> live GCP assets</span>
                  <span><strong>{dataAudit.gaps.length}</strong> gaps flagged</span>
                </div>
              )}
              {assetCountsByCategory.length > 0 && (
                <div className="wizard-env-pills">
                  {assetCountsByCategory.map(([cat, count]) => (
                    <span key={cat} className="wizard-env-pill ok">{cat}: {count}</span>
                  ))}
                </div>
              )}
              <div className="wizard-stage-actions">
                <button
                  type="button"
                  className="filled-btn"
                  disabled={runningLabel != null}
                  onClick={() => { void runStep2Discovery(); }}
                >
                  <Icon name="find_in_page" size={16} /> Scan GCP Infra &amp; Audit Data
                </button>
                <button type="button" className="tonal-btn" onClick={onOpenDataSources}>
                  <Icon name="upload_file" size={16} /> Upload Data / BigQuery
                </button>
                <button type="button" className="tonal-btn" onClick={onOpenDataTab}>
                  <Icon name="database" size={16} /> Full Gap Report
                </button>
                <button type="button" className="text-btn" onClick={() => setActiveStage('arch')}>
                  Next: Architecture &amp; Docs →
                </button>
              </div>
              {inventoryAssets.length > 0 && (
                <div className="implement-table-wrap" style={{ maxHeight: 145, overflowY: 'auto' }}>
                  <table className="implement-table">
                    <thead>
                      <tr><th>Live GCP Product ({inventoryAssets.length})</th><th>Resource</th><th>Location</th></tr>
                    </thead>
                    <tbody>
                      {inventoryAssets.slice(0, 10).map((a) => (
                        <tr key={a.name}>
                          <td><strong>{a.gcpProduct}</strong></td>
                          <td><code>{a.displayName}</code></td>
                          <td>{a.location ?? 'global'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {activeStage === 'arch' && (
            <div className="wizard-stage-body">
              <h3>Step 3 · Architecture &amp; Docs (Whiteboard)</h3>
              <p>
                Generate or refine your GCP architecture on the whiteboard directly from Step 2&apos;s data audit and
                existing live GCP assets, then optionally ground full Low-Level Design (LLD) chapters via Google
                Developer Knowledge MCP.
              </p>
              <div className="wizard-kv-row">
                <span><strong>{diagramReady ? bundle.title : 'Not drawn yet'}</strong></span>
                {diagramReady && (
                  <>
                    <span><strong>{bundle.mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external').length}</strong> GCP components</span>
                    <span><strong>{bundle.readiness.score}%</strong> readiness</span>
                  </>
                )}
              </div>
              <div className="wizard-stage-actions">
                <button
                  type="button"
                  className="filled-btn"
                  disabled={runningLabel != null}
                  onClick={() => { void runStep3DrawArchitecture(); }}
                >
                  <Icon name="account_tree" size={16} /> {diagramReady ? 'Redraw from Step 2 Discovery' : 'Draw Architecture from Discovery'}
                </button>
                {diagramReady && (
                  <button type="button" className="tonal-btn" onClick={onGenerateDocs}>
                    <Icon name="menu_book" size={16} /> Generate Full Google-Grounded Docs
                  </button>
                )}
                <button type="button" className="text-btn" onClick={() => setActiveStage('validate')}>
                  Next: Validate Terraform →
                </button>
              </div>
            </div>
          )}

          {activeStage === 'validate' && (
            <div className="wizard-stage-body">
              <h3>Step 4 · Validate Terraform &amp; App (Offline)</h3>
              <p>
                Writes all <strong>{bundle.files.length} generated files</strong> (Terraform + Cloud Foundation Fabric /
                Terraform Google Modules / Agents CLI references + FastAPI/ADK app) into{' '}
                <code>.studio-workspaces/{bundle.slug}/</code> and runs <code>terraform fmt -check</code>,{' '}
                <code>terraform init -backend=false</code>, <code>terraform validate</code>, <code>bash -n</code>, and{' '}
                <code>python3 -m py_compile</code> — zero cloud mutations.
              </p>
              <div className="wizard-stage-actions">
                <button
                  type="button"
                  className="filled-btn"
                  disabled={runningLabel != null || !diagramReady}
                  onClick={() => { void runStep4Validate(); }}
                >
                  <Icon name="fact_check" size={16} /> Run Offline Validation
                </button>
                <button type="button" className="text-btn" onClick={() => setActiveStage('plan')}>
                  Next: Read-Only Plan →
                </button>
              </div>
            </div>
          )}

          {activeStage === 'plan' && (
            <div className="wizard-stage-body">
              <h3>Step 5 · Read-Only <code>terraform plan</code></h3>
              <p>
                Runs a strictly read-only <code>terraform plan -out=tfplan</code> against <code>{opts.projectId}</code>{' '}
                (<code>{opts.region}</code>, <code>{opts.environment}</code>) so you can inspect every API, IAM role,
                VPC, database, and Cloud Run service before approving provisioning.
              </p>
              {planSummary && (
                <div className="wizard-plan-badge">
                  <Icon name="check_circle" size={16} />
                  <strong>{planSummary.summary}</strong>
                </div>
              )}
              <div className="wizard-stage-actions">
                <button
                  type="button"
                  className="filled-btn"
                  disabled={runningLabel != null || !diagramReady}
                  onClick={() => { void runStep5Plan(); }}
                >
                  <Icon name="visibility" size={16} /> Run Read-Only Plan
                </button>
                <button type="button" className="text-btn" onClick={() => setActiveStage('apply')}>
                  Next: Approve Apply &amp; Logs →
                </button>
              </div>
            </div>
          )}

          {activeStage === 'apply' && (
            <div className="wizard-stage-body">
              <h3>Step 6 · Approve Apply &amp; Live Cloud Audit Logs</h3>
              {planReady ? (
                <div className="implement-apply-gate">
                  <div>
                    <strong>Ready to Provision ({planSummary?.summary ?? 'infra/tfplan saved'})</strong>
                    <p>Type <code>{opts.projectId}</code> to approve applying the reviewed Terraform plan and watch live logs.</p>
                  </div>
                  <div className="implement-apply-controls">
                    <input
                      value={confirmApplyId}
                      onChange={(e) => setConfirmApplyId(e.target.value)}
                      placeholder={`Type ${opts.projectId}`}
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="filled-btn"
                      disabled={runningLabel != null || confirmApplyId.trim() !== opts.projectId}
                      onClick={() => { void runStep6Apply(); }}
                    >
                      <Icon name="rocket_launch" size={16} /> Apply Reviewed Plan
                    </button>
                  </div>
                </div>
              ) : (
                <p className="wizard-muted">
                  Run <strong>Step 5 (Read-Only Plan)</strong> first to unlock the Human-Approved Apply Gate.
                </p>
              )}

              <div className="wizard-stage-actions">
                <button
                  type="button"
                  className="tonal-btn"
                  disabled={runningLabel != null}
                  onClick={() => { void runStep6AuditLogs(); }}
                >
                  <Icon name="monitoring" size={16} /> Fetch Cloud Audit Logs
                </button>
                <label className="implement-check">
                  <input
                    type="checkbox"
                    checked={watchAuditLogs}
                    onChange={(e) => setWatchAuditLogs(e.target.checked)}
                  />
                  <span>Live Watch Audit Logs (5s)</span>
                </label>
              </div>

              {auditLogs.length > 0 && (
                <div className="implement-table-wrap" style={{ maxHeight: 155, overflowY: 'auto' }}>
                  <table className="implement-table">
                    <thead>
                      <tr><th>Time</th><th>Actor</th><th>Method</th><th>Resource</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                      {auditLogs.slice(0, 12).map((e, idx) => (
                        <tr key={`${e.timestamp}-${idx}`}>
                          <td><code>{shortTime(e.timestamp)}</code></td>
                          <td>{e.principalEmail}</td>
                          <td><code>{e.methodName}</code></td>
                          <td><code>{e.resourceName.split('/').slice(-2).join('/') || e.resourceName}</code></td>
                          <td>{e.statusMessage}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Real-Time Streaming Infrastructure Console */}
      <div className={`implement-console-wrap wizard-console${consoleExpanded ? '' : ' collapsed'}`}>
        <div className="implement-console-head">
          <span>
            <Icon name="terminal" size={14} /> Real-Time Infrastructure Stream ({opts.projectId} · {opts.region})
            {logs.length > 0 && <code> · {logs.length} lines</code>}
          </span>
          <div className="implement-console-actions">
            <button type="button" className="text-btn small" onClick={() => setConsoleExpanded((v) => !v)}>
              {consoleExpanded ? 'Collapse' : 'Expand'}
            </button>
            <button
              type="button"
              className="text-btn small"
              disabled={logs.length === 0}
              onClick={() => {
                const txt = logs.map((l) => `[${shortTime(l.ts)}] [${l.kind.toUpperCase()}] ${l.message}`).join('\n');
                navigator.clipboard?.writeText(txt).then(() => notify('Copied live infrastructure logs')).catch(() => undefined);
              }}
            >
              Copy
            </button>
            <button type="button" className="text-btn small" disabled={logs.length === 0} onClick={() => setLogs([])}>
              Clear
            </button>
          </div>
        </div>
        {consoleExpanded && (
          <div ref={consoleRef} className="implement-console" role="log" aria-live="polite">
            {logs.length === 0 ? (
              <div className="implement-console-empty">
                Click <strong>Run AI Auto-Setup (Safe)</strong> above — or ask Gemini <em>&ldquo;Run the GCP setup wizard&rdquo;</em> — to
                execute Steps 1 → 6 in order (Project Auth → Data &amp; Live Infra Discovery → Architecture → Offline Validate → Read-Only Plan → Cloud Audit Logs).
              </div>
            ) : logs.map((ev, i) => (
              <div key={i} className={`implement-log-line kind-${ev.kind}`}>
                <span className="implement-log-ts">{shortTime(ev.ts)}</span>
                <span className="implement-log-tag">{ev.kind.toUpperCase()}</span>
                <span className="implement-log-msg">{ev.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
