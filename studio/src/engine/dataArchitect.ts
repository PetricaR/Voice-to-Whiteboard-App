/**
 * Data-First Architecture Auditor: inspects the user's real attached data
 * (local CSV/Parquet/JSON tables, BigQuery catalog datasets, optional live GCP
 * infrastructure inventory) and determines:
 *   1. What data & GCP assets you ALREADY have
 *   2. What data, quality guardrails, or infrastructure are MISSING for your goal
 *   3. The recommended Google Cloud architecture grounded in official references
 *      (Cloud Foundation Fabric, Terraform Google Modules, Google Agents CLI)
 *   4. A ready-to-draw CreateRequest wired to your actual datasets/tables.
 */
import type { TableSchemaInfo } from '../data/sqlEngine';
import type { CreateRequest, EdgeInput, GroupInput, NodeInput } from './ops';
import { toTfIdentifier } from './implement';

export interface GcpAssetSummary {
  assetType: string;
  name: string;
  displayName: string;
  location?: string;
  category: 'compute' | 'data' | 'network' | 'ai' | 'security' | 'messaging' | 'other';
  gcpProduct: string;
}

export interface DataAuditAsset {
  name: string;
  source: string;
  rowCount: number;
  sizeBytes?: number | null;
  kind: string;
  timeGrain?: string;
  columns: number;
  piiColumns: string[];
  textColumns: string[];
  highNullColumns: { column: string; nullPct: number }[];
  joinKeyCandidates: string[];
}

export interface DataGapItem {
  severity: 'high' | 'medium' | 'low';
  category: 'missing_data' | 'data_quality' | 'privacy_pii' | 'streaming_freshness' | 'infra_reuse';
  title: string;
  detail: string;
  recommendation: string;
}

export interface RecommendedService {
  id: string;
  label: string;
  tech: string;
  kind: NodeInput['kind'];
  reason: string;
  existingAsset?: string;
}

export interface DataArchitectureAudit {
  goal: string;
  dataSourceCount: number;
  tableCount: number;
  totalRows: number;
  hasUserUploadedData: boolean;
  hasBigQueryData: boolean;
  haveAssets: DataAuditAsset[];
  existingGcpInfra: GcpAssetSummary[];
  gaps: DataGapItem[];
  recommendedServices: RecommendedService[];
  suggestedDiagram: CreateRequest;
}

const PII_COLUMN_RE = /\b(email|e_mail|phone|mobile|tel|ssn|social_security|tax_id|passport|iban|credit_card|card_number|cvv|dob|date_of_birth|birth_date|street_address|home_address|address|ip_address|salary|compensation|patient_name|full_name|first_name|last_name)\b/i;
const TEXT_COLUMN_RE = /\b(note|notes|body|content|description|transcript|ticket|message|comment|review|feedback|document|doc_text|summary|article|prompt|response|chat|email_body|narrative)\b/i;
const ID_COLUMN_RE = /(?:^id$|_id$|_key$|_code$|uuid|guid|account_id|customer_id|user_id|order_id|tenant_id|product_id)/i;
const TIME_COLUMN_RE = /(?:date|time|timestamp|created_at|updated_at|month|week|day|year|period|event_ts)/i;

function detectPiiColumns(table: TableSchemaInfo): string[] {
  return table.columns
    .filter((c) => PII_COLUMN_RE.test(c.name))
    .map((c) => c.name);
}

function detectTextColumns(table: TableSchemaInfo): string[] {
  const fromProfile = table.profile?.columns
    .filter((c) => c.role === 'text')
    .map((c) => c.name) ?? [];
  const fromNames = table.columns
    .filter((c) => TEXT_COLUMN_RE.test(c.name) && /text|str|char|varchar|string/i.test(c.type || 'text'))
    .map((c) => c.name);
  return Array.from(new Set([...fromProfile, ...fromNames]));
}

function detectHighNullColumns(table: TableSchemaInfo): { column: string; nullPct: number }[] {
  if (!table.profile) return [];
  return table.profile.columns
    .filter((c) => c.nullPct >= 10 && c.role !== 'empty')
    .map((c) => ({ column: c.name, nullPct: Math.round(c.nullPct) }))
    .sort((a, b) => b.nullPct - a.nullPct)
    .slice(0, 6);
}

function detectJoinKeys(table: TableSchemaInfo): string[] {
  const fromProfile = table.profile?.columns
    .filter((c) => c.role === 'id' || c.unique)
    .map((c) => c.name) ?? [];
  const fromNames = table.columns
    .filter((c) => ID_COLUMN_RE.test(c.name))
    .map((c) => c.name);
  return Array.from(new Set([...fromProfile, ...fromNames])).slice(0, 8);
}

function findExistingAsset(inventory: GcpAssetSummary[], pattern: RegExp): GcpAssetSummary | undefined {
  return inventory.find((a) => pattern.test(`${a.gcpProduct} ${a.assetType} ${a.displayName}`));
}

/**
 * Runs a complete data-first architecture assessment over all attached tables
 * and optional live GCP Cloud Asset Inventory entries.
 */
export function auditDataForArchitecture(params: {
  tables: TableSchemaInfo[];
  goal?: string;
  gcpInventory?: GcpAssetSummary[];
}): DataArchitectureAudit {
  const goal = (params.goal ?? '').trim() || 'Production Google Cloud analytics and AI platform grounded in attached data';
  const goalLower = goal.toLowerCase();
  const tables = params.tables;
  const inventory = params.gcpInventory ?? [];

  const haveAssets: DataAuditAsset[] = tables.map((t) => {
    const timeCol = t.profile?.columns.find((c) => c.role === 'time' && c.time);
    return {
      name: t.fullName || t.name,
      source: t.source,
      rowCount: t.rowCount,
      sizeBytes: t.sizeBytes,
      kind: t.profile?.kind ?? (t.tableType?.toLowerCase() || 'table'),
      timeGrain: timeCol?.time?.grain,
      columns: t.columns.length,
      piiColumns: detectPiiColumns(t),
      textColumns: detectTextColumns(t),
      highNullColumns: detectHighNullColumns(t),
      joinKeyCandidates: detectJoinKeys(t),
    };
  });

  const totalRows = tables.reduce((s, t) => s + (Number.isFinite(t.rowCount) ? t.rowCount : 0), 0);
  const sources = new Set(tables.map((t) => t.source));
  const hasUserUploadedData = tables.some((t) => t.uploaded);
  const hasBigQueryData = tables.some((t) => t.source === 'bigquery' || t.source.startsWith('bigquery:'));

  const allPii = haveAssets.flatMap((a) => a.piiColumns.map((col) => `${a.name}.${col}`));
  const allText = haveAssets.flatMap((a) => a.textColumns.map((col) => `${a.name}.${col}`));
  const allHighNulls = haveAssets.flatMap((a) => a.highNullColumns.map((h) => `${a.name}.${h.column} (${h.nullPct}% null)`));
  const hasTimestamp = tables.some((t) =>
    t.profile?.columns.some((c) => c.role === 'time') ||
    t.columns.some((c) => TIME_COLUMN_RE.test(c.name) || /date|time/i.test(c.type)),
  );
  const hasSubDailyGrain = haveAssets.some((a) => a.timeGrain != null && /(sec|min|hour|irregular)/i.test(a.timeGrain));

  // Detect shared join keys across tables
  const keyToTables = new Map<string, string[]>();
  for (const a of haveAssets) {
    for (const k of a.joinKeyCandidates) {
      const norm = k.toLowerCase();
      const list = keyToTables.get(norm) ?? [];
      list.push(a.name);
      keyToTables.set(norm, list);
    }
  }
  const sharedKeys = Array.from(keyToTables.entries()).filter(([, list]) => list.length >= 2);

  // Goal intent signals
  const wantsRag = /\b(rag|document|pdf|knowledge|search|qa|q&a|chatbot|assistant|support|semantic|vector|embedding|agent)\b/.test(goalLower);
  const wantsStreaming = /\b(real-?time|stream|event|fraud|alert|iot|live|cdc|kafka|pubsub|pub\/sub|anomaly)\b/.test(goalLower);
  const wantsAnalytics = /\b(analytics|dashboard|bi|report|forecast|warehouse|lakehouse|nl2sql|revenue|churn|metrics|kpi)\b/.test(goalLower) || hasBigQueryData || totalRows >= 50_000;
  const wantsTransactional = /\b(app|api|checkout|order|saas|transactional|crud|user|booking|multi-?tenant|web)\b/.test(goalLower);

  const gaps: DataGapItem[] = [];

  if (tables.length === 0) {
    gaps.push({
      severity: 'high',
      category: 'missing_data',
      title: 'No datasets attached yet',
      detail: 'No local files (CSV/Parquet/JSON) or BigQuery tables are attached to this project.',
      recommendation: 'Upload a sample dataset or connect a BigQuery project in Data Sources so Gemini can tailor schemas, partitioning, and IAM to your real data.',
    });
  }

  if (allPii.length > 0) {
    gaps.push({
      severity: 'high',
      category: 'privacy_pii',
      title: `Sensitive / PII columns detected (${allPii.length})`,
      detail: `Found likely PII fields: ${allPii.slice(0, 6).join(', ')}${allPii.length > 6 ? '…' : ''}.`,
      recommendation: 'Add Sensitive Data Protection (Cloud DLP) inspection/de-identification before indexing into LLMs/embeddings or exposing BigQuery tables, plus BigQuery policy tags and Cloud KMS.',
    });
  }

  if (wantsRag && allText.length === 0) {
    gaps.push({
      severity: 'high',
      category: 'missing_data',
      title: 'Missing unstructured document corpus for RAG',
      detail: 'Your goal involves RAG / knowledge retrieval, but attached tables contain only structured numeric/categorical columns (no free-text/document body columns).',
      recommendation: 'Provision a Cloud Storage bucket for raw PDFs/docs + Document AI layout parser + Vertex AI Embeddings feeding AlloyDB (pgvector / ScaNN).',
    });
  }

  if (wantsStreaming && !hasSubDailyGrain) {
    gaps.push({
      severity: 'high',
      category: 'streaming_freshness',
      title: 'Missing real-time event stream (batch data only)',
      detail: 'Your goal mentions real-time/streaming/alerting, but current datasets appear to be static or coarse-grained snapshots (no sub-hourly event feed).',
      recommendation: 'Add a Pub/Sub ingestion topic (+ Dead-Letter Topic) and Dataflow / Cloud Run streaming consumer to capture live events alongside historical tables.',
    });
  }

  if (tables.length > 0 && !hasTimestamp) {
    gaps.push({
      severity: 'medium',
      category: 'missing_data',
      title: 'No event or audit timestamp columns found',
      detail: 'None of the attached tables include a clear timestamp/date column for partitioning, incremental loads, or time-series tracking.',
      recommendation: 'Add `created_at` / `updated_at` (UTC TIMESTAMP) columns in your ingestion pipeline to enable BigQuery date partitioning and CDC.',
    });
  }

  if (tables.length >= 2 && sharedKeys.length === 0) {
    gaps.push({
      severity: 'medium',
      category: 'data_quality',
      title: 'No shared join keys across attached tables',
      detail: `Attached ${tables.length} tables without matching foreign-key column names (e.g., \`customer_id\`, \`account_id\`).`,
      recommendation: 'Introduce a conformed entity key / Dataform staging model so downstream analytics and agents can join entities deterministically.',
    });
  }

  if (allHighNulls.length > 0) {
    gaps.push({
      severity: 'medium',
      category: 'data_quality',
      title: 'High null rate in key columns',
      detail: `Columns with >=10% missing values: ${allHighNulls.slice(0, 5).join(', ')}.`,
      recommendation: 'Add Dataform assertions and Dataplex Data Quality scans before serving metrics or feeding LLM prompts.',
    });
  }

  if (wantsTransactional && !tables.some((t) => t.columns.some((c) => /tenant|org_id|user_id/i.test(c.name)))) {
    gaps.push({
      severity: 'medium',
      category: 'missing_data',
      title: 'Missing tenant / user identity column for multi-tenant isolation',
      detail: 'No `tenant_id`, `org_id`, or `user_id` column was found in the attached tables.',
      recommendation: 'Add `tenant_id` with PostgreSQL Row-Level Security (`SET LOCAL app.tenant_id`) or Cloud IAM / Identity Platform boundaries before production.',
    });
  }

  if (inventory.length > 0) {
    gaps.push({
      severity: 'low',
      category: 'infra_reuse',
      title: `Discovered ${inventory.length} existing GCP resource${inventory.length === 1 ? '' : 's'} to reuse`,
      detail: `Existing live assets detected: ${inventory.slice(0, 5).map((a) => `${a.gcpProduct} (${a.displayName})`).join(', ')}${inventory.length > 5 ? '…' : ''}.`,
      recommendation: 'Reference existing VPCs, buckets, or datasets via Terraform `data` sources instead of recreating duplicate infrastructure.',
    });
  }

  // Build recommended GCP architecture grounded in the data signals + existing live inventory
  const recommendedServices: RecommendedService[] = [];
  const addSvc = (svc: Omit<RecommendedService, 'existingAsset'>, matchRe?: RegExp) => {
    if (recommendedServices.some((s) => s.id === svc.id)) return;
    const existing = matchRe ? findExistingAsset(inventory, matchRe) : undefined;
    recommendedServices.push({
      ...svc,
      existingAsset: existing?.displayName,
    });
  };

  const region = tables.find((t) => t.location)?.location?.toLowerCase().match(/^[a-z]+-[a-z]+[0-9]$/)?.[0] ?? 'europe-west4';
  const needsPrivateVpc = wantsRag || wantsTransactional || allText.length > 0;

  addSvc(
    {
      id: 'app_api',
      label: wantsRag ? 'RAG & Agent API' : 'Application API',
      tech: 'Cloud Run',
      kind: 'service',
      reason: 'Serverless container runtime with least-privilege SA, scale-to-zero dev cost & OpenTelemetry tracing.',
    },
    /cloud run/i,
  );

  if (wantsStreaming || hasSubDailyGrain) {
    addSvc(
      {
        id: 'event_bus',
        label: 'Real-Time Event Bus',
        tech: 'Pub/Sub',
        kind: 'queue',
        reason: 'Decoupled event ingestion with dead-letter topic and exponential backoff retries.',
      },
      /pub\/?sub/i,
    );
  }

  if (wantsAnalytics || hasBigQueryData || tables.length > 0) {
    const bqNames = tables.filter((t) => t.source.startsWith('bigquery')).map((t) => t.dataset).filter(Boolean);
    const label = bqNames.length > 0 ? `BigQuery (${Array.from(new Set(bqNames)).slice(0, 2).join(', ')})` : 'Analytics Warehouse';
    addSvc(
      {
        id: 'warehouse',
        label,
        tech: 'BigQuery',
        kind: 'analytics',
        reason: hasBigQueryData
          ? `Grounded directly in your existing BigQuery dataset(s) (${tables.length} tables, ${totalRows.toLocaleString()} rows).`
          : `Serverless warehouse for your ${tables.length} dataset(s) (${totalRows.toLocaleString()} rows) with partitioning & SQL governance.`,
      },
      /bigquery/i,
    );
  }

  if (allHighNulls.length > 0 || (tables.length >= 2 && sharedKeys.length === 0) || wantsAnalytics) {
    addSvc(
      {
        id: 'transforms',
        label: 'SQL Transforms & Quality',
        tech: 'Dataform',
        kind: 'analytics',
        reason: 'Declarative SQLX cleaning, entity joins, and data-quality assertions before analytics or AI consumption.',
      },
      /dataform/i,
    );
  }

  if (wantsRag || allText.length > 0) {
    addSvc(
      {
        id: 'raw_docs',
        label: 'Raw Documents & Staging',
        tech: 'Cloud Storage',
        kind: 'storage',
        reason: 'Uniform-access object store for raw PDFs, uploaded files, and staging artifacts.',
      },
      /storage|bucket/i,
    );
    addSvc(
      {
        id: 'doc_parser',
        label: 'Document Parser',
        tech: 'Document AI',
        kind: 'ai',
        reason: 'Layout & table extraction for unstructured files prior to chunking.',
      },
      /document ai/i,
    );
    addSvc(
      {
        id: 'vector_db',
        label: 'Vector & Operational DB',
        tech: 'AlloyDB (pgvector)',
        kind: 'database',
        reason: 'Private-VPC PostgreSQL with ScaNN vector index and Row-Level Security for grounded retrieval.',
      },
      /alloydb/i,
    );
    addSvc(
      {
        id: 'gemini_ai',
        label: 'Gemini Reasoning',
        tech: 'Gemini on Vertex AI',
        kind: 'ai',
        reason: 'Grounded LLM generation & embeddings over Vertex AI with Cloud Trace observability.',
      },
      /vertex|aiplatform/i,
    );
  } else if (wantsTransactional) {
    addSvc(
      {
        id: 'transactional_db',
        label: 'Transactional DB',
        tech: 'Cloud SQL for PostgreSQL',
        kind: 'database',
        reason: 'Private-IP PostgreSQL 16 with PITR backups for operational state.',
      },
      /cloud sql/i,
    );
  }

  if (allPii.length > 0) {
    addSvc(
      {
        id: 'pii_guard',
        label: 'PII Protection',
        tech: 'Cloud DLP',
        kind: 'security',
        reason: `Protects ${allPii.length} detected PII column(s) via inspection & de-identification templates.`,
      },
      /dlp/i,
    );
  }

  addSvc(
    {
      id: 'secrets',
      label: 'Runtime Secrets',
      tech: 'Secret Manager',
      kind: 'security',
      reason: 'Stores API credentials and DB passwords outside code and container images.',
    },
    /secret/i,
  );

  // Assemble ready-to-draw Whiteboard diagram + Data Audit Docs tables
  const groups: GroupInput[] = [
    { id: 'gcp', label: `Google Cloud (${region})`, kind: 'region' },
  ];
  if (needsPrivateVpc) {
    groups.push({ id: 'vpc', label: 'Private Application & Data VPC', kind: 'vpc', parent: 'gcp' });
  }

  const nodes: NodeInput[] = [
    { id: 'users', label: 'Users & Analysts', kind: 'user' },
    ...recommendedServices.map((s) => ({
      id: s.id,
      label: s.existingAsset ? `${s.label} (Existing)` : s.label,
      kind: s.kind,
      tech: s.tech,
      provider: 'gcp' as const,
      group: needsPrivateVpc && ['app_api', 'vector_db', 'transactional_db'].includes(s.id) ? 'vpc' : 'gcp',
      description: s.reason.slice(0, 90),
    })),
  ];

  const hasNode = (id: string) => nodes.some((n) => n.id === id);
  const edges: EdgeInput[] = [];
  const addEdge = (from: string, to: string, label: string, style?: EdgeInput['style']) => {
    if (hasNode(from) && hasNode(to)) edges.push({ from, to, label, ...(style ? { style } : {}) });
  };

  addEdge('users', 'app_api', 'HTTPS / OIDC');
  addEdge('app_api', 'vector_db', 'pgvector search');
  addEdge('app_api', 'transactional_db', 'SQL (private IP)');
  addEdge('app_api', 'gemini_ai', 'grounded prompt');
  addEdge('app_api', 'warehouse', 'SQL analytics');
  addEdge('app_api', 'secrets', 'secretAccessor');
  addEdge('app_api', 'pii_guard', 'inspect / redact');
  addEdge('app_api', 'event_bus', 'publish events', 'dashed');
  addEdge('event_bus', 'warehouse', 'stream load', 'dashed');
  addEdge('raw_docs', 'doc_parser', 'PDFs / files', 'dashed');
  addEdge('doc_parser', 'vector_db', 'embeddings', 'dashed');
  addEdge('transforms', 'warehouse', 'SQLX assertions', 'dashed');

  const dataTitle = tables.length > 0
    ? `Data-Driven GCP Architecture (${tables[0].dataset || tables[0].name})`
    : 'Data-Driven Google Cloud Architecture';

  const suggestedDiagram: CreateRequest = {
    diagram_type: 'architecture',
    direction: 'LR',
    title: dataTitle,
    subtitle: `Grounded in ${tables.length} attached dataset(s) · ${gaps.length} data/infra gap(s) identified`,
    groups,
    nodes,
    edges,
    blocks: [
      {
        id: 'data_inventory',
        kind: 'table',
        title: 'Attached Data Inventory (What You Have)',
        columns: ['Table / Dataset', 'Source', 'Rows', 'Grain / Kind', 'PII / Text / Quality Signals'],
        rows: haveAssets.length > 0
          ? haveAssets.map((a) => [
              a.name,
              a.source,
              a.rowCount.toLocaleString(),
              a.timeGrain ? `${a.kind} (${a.timeGrain})` : a.kind,
              [
                a.piiColumns.length ? `PII: ${a.piiColumns.join(', ')}` : null,
                a.textColumns.length ? `Text: ${a.textColumns.join(', ')}` : null,
                a.highNullColumns.length ? `Nulls: ${a.highNullColumns.map((h) => `${h.column} ${h.nullPct}%`).join(', ')}` : null,
              ].filter(Boolean).join(' · ') || 'Clean structured schema',
            ])
          : [['(No tables attached yet)', '—', '0', '—', 'Upload CSV/Parquet or connect BigQuery']],
      },
      {
        id: 'data_gaps',
        kind: 'table',
        title: 'Missing Data & Architecture Gaps (What Else You Need)',
        columns: ['Severity', 'Gap', 'Finding', 'GCP Mitigation'],
        rows: gaps.length > 0
          ? gaps.map((g) => [g.severity.toUpperCase(), g.title, g.detail, g.recommendation])
          : [['LOW', 'Baseline complete', 'No critical data gaps detected for this goal.', 'Proceed to LLD docs and Terraform plan.']],
      },
      {
        id: toTfIdentifier('data_architecture_thesis', 'data_thesis'),
        kind: 'text',
        title: 'Data-First Architecture Rationale',
        text: [
          `**Goal:** ${goal}`,
          '',
          `{{diagram | ${dataTitle} — Data-Driven Topology}}`,
          '',
          '## Why these GCP services were selected from your data',
          ...recommendedServices.map((s) =>
            `- **${s.label} (${s.tech})${s.existingAsset ? ` — reuses existing \`${s.existingAsset}\`` : ''}:** ${s.reason}`,
          ),
          '',
          '> [!IMPORTANT] Open **Implement Architecture** (rocket icon) to validate the generated Terraform, inspect Cloud Foundation Fabric / Terraform Google Modules / Agents CLI mappings, and stream live sandbox setup logs.',
        ].join('\n'),
      },
    ],
  };

  return {
    goal,
    dataSourceCount: sources.size,
    tableCount: tables.length,
    totalRows,
    hasUserUploadedData,
    hasBigQueryData,
    haveAssets,
    existingGcpInfra: inventory,
    gaps,
    recommendedServices,
    suggestedDiagram,
  };
}
