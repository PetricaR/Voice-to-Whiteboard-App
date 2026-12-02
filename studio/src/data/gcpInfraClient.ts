/**
 * Browser client for the studio server's GCP Setup Wizard, Infrastructure Discovery,
 * Live Cloud Audit Logs & Real-Time SSE Terraform Runner (`/api/gcp/*`).
 */
import type { GcpAssetSummary } from '../engine/dataArchitect';

export type InfraAction =
  | 'preflight'
  | 'inventory'
  | 'validate'
  | 'plan'
  | 'audit_logs'
  | 'apply'
  | 'auto_prepare'
  | 'bootstrap_project';

export interface GcpBootstrapProject {
  projectId: string;
  name: string;
  lifecycleState: string;
}

export interface GcpBillingAccount {
  id: string;
  displayName: string;
  open: boolean;
}

export interface GcpBootstrapInfo {
  gcloudVersion: string | null;
  terraformVersion: string | null;
  activeAccount: string | null;
  adcConfigured: boolean;
  defaultProject: string | null;
  projects: GcpBootstrapProject[];
  billingAccounts: GcpBillingAccount[];
}

export interface TerraformPlanSummary {
  add: number;
  change: number;
  destroy: number;
  summary: string;
}

export interface GcpAuditLogEntry {
  timestamp: string;
  severity: string;
  principalEmail: string;
  serviceName: string;
  methodName: string;
  resourceName: string;
  statusMessage: string;
}

export interface WizardStepPayload {
  step: 'preflight' | 'inventory' | 'validate' | 'plan' | 'audit_logs';
  status: 'running' | 'passed' | 'warn' | 'failed' | 'needs_approval';
  summary: string;
  projectExists?: boolean;
  count?: number;
  planReady?: boolean;
  planSummary?: TerraformPlanSummary | null;
}

export interface InfraLogEvent {
  ts: string;
  kind: 'step' | 'cmd' | 'stdout' | 'stderr' | 'ok' | 'warn' | 'error' | 'inventory' | 'audit_logs' | 'wizard_step' | 'done';
  message: string;
  data?: unknown;
}

export interface GcpInventoryResponse {
  projectId: string;
  assets: GcpAssetSummary[];
  source: 'cloud-asset-api' | 'gcloud-fallback';
  note?: string;
}

export interface GcpAuditLogsResponse {
  projectId: string;
  entries: GcpAuditLogEntry[];
}

export interface StreamInfraRunRequest {
  action: InfraAction;
  projectId: string;
  region: string;
  environment: string;
  slug: string;
  files?: { path: string; content: string }[];
  confirmProjectId?: string;
  billingAccountId?: string;
  createStateBucket?: boolean;
  projectDisplayName?: string;
}

export interface GcpInfraClient {
  bootstrapInfo(): Promise<GcpBootstrapInfo>;
  inventory(projectId: string): Promise<GcpInventoryResponse>;
  auditLogs(projectId: string, limit?: number): Promise<GcpAuditLogsResponse>;
  streamRun(
    req: StreamInfraRunRequest,
    onEvent: (event: InfraLogEvent) => void,
    signal?: AbortSignal,
  ): Promise<InfraLogEvent | null>;
}

async function readError(res: Response): Promise<string> {
  try {
    const data = await res.json() as { message?: string; error?: string };
    return data.message || data.error || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

export const gcpInfraApi: GcpInfraClient = {
  async bootstrapInfo(): Promise<GcpBootstrapInfo> {
    const res = await fetch('/api/gcp/bootstrap-info', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(await readError(res));
    return res.json() as Promise<GcpBootstrapInfo>;
  },

  async inventory(projectId: string): Promise<GcpInventoryResponse> {
    const res = await fetch(`/api/gcp/inventory?project_id=${encodeURIComponent(projectId)}`, {
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error(await readError(res));
    return res.json() as Promise<GcpInventoryResponse>;
  },

  async auditLogs(projectId: string, limit = 25): Promise<GcpAuditLogsResponse> {
    const res = await fetch(`/api/gcp/audit-logs?project_id=${encodeURIComponent(projectId)}&limit=${limit}`, {
      credentials: 'same-origin',
    });
    if (!res.ok) throw new Error(await readError(res));
    return res.json() as Promise<GcpAuditLogsResponse>;
  },

  async streamRun(
    req: StreamInfraRunRequest,
    onEvent: (event: InfraLogEvent) => void,
    signal?: AbortSignal,
  ): Promise<InfraLogEvent | null> {
    const res = await fetch('/api/gcp/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(req),
      signal,
    });
    if (!res.ok) {
      throw new Error(await readError(res));
    }
    if (!res.body) return null;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let lastDone: InfraLogEvent | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';
      for (const chunk of chunks) {
        const line = chunk
          .split('\n')
          .find((l) => l.startsWith('data:'));
        if (!line) continue;
        const jsonText = line.slice(5).trim();
        if (!jsonText) continue;
        try {
          const ev = JSON.parse(jsonText) as InfraLogEvent;
          if (ev.kind === 'done') lastDone = ev;
          onEvent(ev);
        } catch {
          // Ignore malformed SSE frame
        }
      }
    }
    return lastDone;
  },
};
