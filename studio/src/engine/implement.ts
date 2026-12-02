/**
 * Whiteboard-to-Implementation compiler grounded in official Google Cloud
 * reference repositories:
 *  - GoogleCloudPlatform/cloud-foundation-fabric (verified modules/*)
 *  - terraform-google-modules / GoogleCloudPlatform Terraform Registry modules
 *  - google/agents-cli (successor to GoogleCloudPlatform/agent-starter-pack)
 *
 * Pure deterministic engine (no DOM, no live GCP mutations). Generates a
 * ready-to-validate repository bundle: Spec + Mermaid + Reference Mapping +
 * Terraform IaC + Application Scaffold + Safe CI/CD + gcloud verify scripts +
 * AGENT_PROMPT.md.
 */
import JSZip from 'jszip';
import { bookToMarkdown } from './book';
import { sceneToMermaid } from './diagramSvg';
import { hasDiagram, type DNode, type Scene } from './types';

export type IacStyle = 'native' | 'fabric' | 'registry';
export type TargetEnvironment = 'dev' | 'staging' | 'prod';

export interface ImplementationOptions {
  projectId: string;
  region: string;
  environment: TargetEnvironment;
  iacStyle: IacStyle;
  includeAgentScaffold: boolean;
  includeCiCd: boolean;
}

export type GcpResourceKind =
  | 'cloud_run'
  | 'cloud_functions'
  | 'gke'
  | 'cloud_sql'
  | 'alloydb'
  | 'memorystore'
  | 'firestore'
  | 'spanner'
  | 'gcs'
  | 'pubsub'
  | 'bigquery'
  | 'secret_manager'
  | 'kms'
  | 'cloud_armor'
  | 'load_balancer'
  | 'api_gateway'
  | 'apigee'
  | 'vertex_ai'
  | 'agent_runtime'
  | 'document_ai'
  | 'artifact_registry'
  | 'workflows'
  | 'cloud_tasks'
  | 'cloud_scheduler'
  | 'eventarc'
  | 'dataform'
  | 'dataplex'
  | 'cloud_dlp'
  | 'bigtable'
  | 'cloud_cdn'
  | 'iap'
  | 'cloud_composer'
  | 'dataflow'
  | 'datastream'
  | 'looker'
  | 'observability'
  | 'vpc'
  | 'actor'
  | 'external'
  | 'custom';

export interface ReferenceModulePointer {
  ecosystem: 'cloud-foundation-fabric' | 'terraform-google-modules' | 'agents-cli';
  label: string;
  source: string;
  url: string;
  notes: string;
}

export interface ComponentMapping {
  nodeId: string;
  label: string;
  tech: string;
  provider: string;
  resourceKind: GcpResourceKind;
  tfName: string;
  apis: string[];
  fabric?: ReferenceModulePointer;
  registry?: ReferenceModulePointer;
  agentsCli?: ReferenceModulePointer;
  isWorkload: boolean;
  isAi: boolean;
  needsVpc: boolean;
}

export interface ServiceAccountPlan {
  id: string;
  accountId: string;
  nodeId: string;
  label: string;
  roles: { role: string; reason: string }[];
}

export interface ReadinessCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn';
  detail: string;
}

export interface ImplementationReadiness {
  score: number;
  checks: ReadinessCheck[];
  warnings: string[];
  detectedEcosystems: ('cloud-foundation-fabric' | 'terraform-google-modules' | 'agents-cli')[];
  hasAiWorkload: boolean;
  hasPrivateData: boolean;
  hasVpcGroup: boolean;
  recommendedIac: 'terraform' | 'gcloud';
  recommendedIacReason: string;
}

export interface BundleFile {
  path: string;
  language: 'hcl' | 'markdown' | 'json' | 'yaml' | 'python' | 'bash' | 'dockerfile' | 'toml' | 'makefile';
  category: 'spec' | 'infra' | 'app' | 'ops';
  description: string;
  content: string;
}

export interface ImplementationBundle {
  slug: string;
  title: string;
  options: ImplementationOptions;
  readiness: ImplementationReadiness;
  mappings: ComponentMapping[];
  serviceAccounts: ServiceAccountPlan[];
  apis: string[];
  files: BundleFile[];
}

const CFF_BASE = 'https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules';
const CFF_SRC = 'github.com/GoogleCloudPlatform/cloud-foundation-fabric//modules';
const REG_BASE = 'https://registry.terraform.io/modules';
const AGENTS_CLI_URL = 'https://github.com/google/agents-cli';
const ASP_URL = 'https://github.com/GoogleCloudPlatform/agent-starter-pack';

interface KindSpec {
  apis: string[];
  isWorkload?: boolean;
  isAi?: boolean;
  needsVpc?: boolean;
  fabric?: { module: string; notes: string };
  registry?: { source: string; urlPath: string; notes: string };
  agentsCli?: { label: string; source: string; notes: string };
}

const KIND_SPECS: Record<GcpResourceKind, KindSpec> = {
  vpc: {
    apis: ['compute.googleapis.com', 'servicenetworking.googleapis.com'],
    fabric: { module: 'net-vpc', notes: 'VPC network, regional subnets, Private Service Access & routes' },
    registry: {
      source: 'terraform-google-modules/network/google',
      urlPath: 'terraform-google-modules/network/google/latest',
      notes: 'Official VPC, subnets & firewall module',
    },
  },
  cloud_run: {
    apis: ['run.googleapis.com', 'artifactregistry.googleapis.com', 'cloudbuild.googleapis.com'],
    isWorkload: true,
    fabric: { module: 'cloud-run-v2', notes: 'Cloud Run v2 service/job with IAM, VPC egress & secret mounts' },
    registry: {
      source: 'GoogleCloudPlatform/cloud-run/google//modules/v2',
      urlPath: 'GoogleCloudPlatform/cloud-run/google/latest',
      notes: 'Official Google Cloud Run v2 module',
    },
  },
  cloud_functions: {
    apis: ['cloudfunctions.googleapis.com', 'run.googleapis.com', 'cloudbuild.googleapis.com', 'artifactregistry.googleapis.com'],
    isWorkload: true,
    fabric: { module: 'cloud-function-v2', notes: '2nd-gen Cloud Run Functions with Eventarc triggers' },
    registry: {
      source: 'GoogleCloudPlatform/cloud-functions/google',
      urlPath: 'GoogleCloudPlatform/cloud-functions/google/latest',
      notes: 'Official Cloud Functions module',
    },
  },
  gke: {
    apis: ['container.googleapis.com', 'artifactregistry.googleapis.com'],
    isWorkload: true,
    needsVpc: true,
    fabric: { module: 'gke-cluster-autopilot', notes: 'Hardened GKE Autopilot cluster with Workload Identity' },
    registry: {
      source: 'terraform-google-modules/kubernetes-engine/google//modules/beta-autopilot-public-cluster',
      urlPath: 'terraform-google-modules/kubernetes-engine/google/latest',
      notes: 'Official GKE Autopilot module',
    },
  },
  cloud_sql: {
    apis: ['sqladmin.googleapis.com', 'servicenetworking.googleapis.com'],
    needsVpc: true,
    fabric: { module: 'cloudsql-instance', notes: 'Private-IP Cloud SQL HA instance, DBs, users & PITR backups' },
    registry: {
      source: 'GoogleCloudPlatform/sql-db/google//modules/postgresql',
      urlPath: 'GoogleCloudPlatform/sql-db/google/latest/submodules/postgresql',
      notes: 'Official Cloud SQL PostgreSQL module',
    },
  },
  alloydb: {
    apis: ['alloydb.googleapis.com', 'servicenetworking.googleapis.com', 'compute.googleapis.com'],
    needsVpc: true,
    fabric: { module: 'alloydb', notes: 'AlloyDB cluster + primary/read-pool instances (pgvector / ScaNN ready)' },
    registry: {
      source: 'GoogleCloudPlatform/alloy-db/google',
      urlPath: 'GoogleCloudPlatform/alloy-db/google/latest',
      notes: 'Official AlloyDB for PostgreSQL module',
    },
  },
  memorystore: {
    apis: ['redis.googleapis.com', 'servicenetworking.googleapis.com'],
    needsVpc: true,
    fabric: { module: 'net-vpc', notes: 'Pair google_redis_instance with Fabric net-vpc private peering' },
    registry: {
      source: 'terraform-google-modules/memorystore/google',
      urlPath: 'terraform-google-modules/memorystore/google/latest',
      notes: 'Official Memorystore for Redis module',
    },
  },
  firestore: {
    apis: ['firestore.googleapis.com'],
    fabric: { module: 'firestore', notes: 'Firestore Native database & index configuration' },
  },
  spanner: {
    apis: ['spanner.googleapis.com'],
    fabric: { module: 'spanner-instance', notes: 'Cloud Spanner instance, databases & IAM' },
  },
  gcs: {
    apis: ['storage.googleapis.com'],
    fabric: { module: 'gcs', notes: 'Uniform-access GCS bucket with versioning, lifecycle & CMEK hooks' },
    registry: {
      source: 'terraform-google-modules/cloud-storage/google',
      urlPath: 'terraform-google-modules/cloud-storage/google/latest',
      notes: 'Official Cloud Storage bucket module',
    },
  },
  pubsub: {
    apis: ['pubsub.googleapis.com'],
    fabric: { module: 'pubsub', notes: 'Pub/Sub topic, subscriptions, dead-letter policy & IAM' },
    registry: {
      source: 'terraform-google-modules/pubsub/google',
      urlPath: 'terraform-google-modules/pubsub/google/latest',
      notes: 'Official Pub/Sub topic & subscription module',
    },
  },
  bigquery: {
    apis: ['bigquery.googleapis.com'],
    fabric: { module: 'bigquery-dataset', notes: 'Governed BigQuery dataset, tables, authorized views & IAM' },
    registry: {
      source: 'terraform-google-modules/bigquery/google',
      urlPath: 'terraform-google-modules/bigquery/google/latest',
      notes: 'Official BigQuery dataset & table module',
    },
  },
  secret_manager: {
    apis: ['secretmanager.googleapis.com'],
    fabric: { module: 'secret-manager', notes: 'Secret Manager containers & per-secret accessor IAM' },
    registry: {
      source: 'GoogleCloudPlatform/secret-manager/google',
      urlPath: 'GoogleCloudPlatform/secret-manager/google/latest',
      notes: 'Official Secret Manager module',
    },
  },
  kms: {
    apis: ['cloudkms.googleapis.com'],
    fabric: { module: 'kms', notes: 'Cloud KMS key rings, rotation schedules & CMEK IAM' },
    registry: {
      source: 'terraform-google-modules/kms/google',
      urlPath: 'terraform-google-modules/kms/google/latest',
      notes: 'Official Cloud KMS module',
    },
  },
  cloud_armor: {
    apis: ['compute.googleapis.com'],
    fabric: { module: 'net-cloud-armor', notes: 'Cloud Armor WAF, OWASP rules & adaptive rate limiting' },
    registry: {
      source: 'GoogleCloudPlatform/cloud-armor/google',
      urlPath: 'GoogleCloudPlatform/cloud-armor/google/latest',
      notes: 'Official Cloud Armor security policy module',
    },
  },
  load_balancer: {
    apis: ['compute.googleapis.com'],
    fabric: { module: 'net-lb-app-ext', notes: 'Global External Application Load Balancer + serverless NEG' },
    registry: {
      source: 'GoogleCloudPlatform/lb-http/google//modules/serverless_negs',
      urlPath: 'GoogleCloudPlatform/lb-http/google/latest/submodules/serverless_negs',
      notes: 'Official Global HTTP(S) Load Balancer with Serverless NEGs',
    },
  },
  api_gateway: {
    apis: ['apigateway.googleapis.com', 'servicemanagement.googleapis.com', 'servicecontrol.googleapis.com'],
    fabric: { module: 'api-gateway', notes: 'Managed API Gateway OpenAPI spec & backend routing' },
  },
  apigee: {
    apis: ['apigee.googleapis.com'],
    needsVpc: true,
    fabric: { module: 'apigee', notes: 'Enterprise Apigee X organization, environments & PSC routing' },
  },
  vertex_ai: {
    apis: ['aiplatform.googleapis.com', 'cloudtrace.googleapis.com', 'logging.googleapis.com'],
    isAi: true,
    fabric: { module: 'ai-applications', notes: 'Vertex AI / Gemini grounding & enterprise AI data stores' },
    agentsCli: {
      label: 'google/agents-cli (ADK + Gemini)',
      source: 'uvx google-agents-cli create',
      notes: 'ADK agent logic, Vertex AI Gemini SDK, eval harnesses & Cloud Trace OpenTelemetry',
    },
  },
  agent_runtime: {
    apis: ['aiplatform.googleapis.com', 'discoveryengine.googleapis.com', 'cloudtrace.googleapis.com'],
    isWorkload: true,
    isAi: true,
    fabric: { module: 'geap-agent-runtime', notes: 'Gemini Enterprise Agent Platform runtime & gateway' },
    agentsCli: {
      label: 'google/agents-cli (Agent Runtime / Starter Pack)',
      source: 'uvx google-agents-cli create --deployment-target agent_runtime',
      notes: 'Production multi-agent orchestration, ADK sessions, Terraform & CI/CD (successor to agent-starter-pack)',
    },
  },
  document_ai: {
    apis: ['documentai.googleapis.com', 'storage.googleapis.com'],
    isAi: true,
    agentsCli: {
      label: 'google/agents-cli (RAG Ingestion Pipeline)',
      source: 'uvx google-agents-cli create',
      notes: 'Document AI OCR/layout parsing into chunked Vertex AI embeddings',
    },
  },
  artifact_registry: {
    apis: ['artifactregistry.googleapis.com'],
    fabric: { module: 'artifact-registry', notes: 'Docker/Python Artifact Registry repository & IAM' },
    registry: {
      source: 'GoogleCloudPlatform/artifact-registry/google',
      urlPath: 'GoogleCloudPlatform/artifact-registry/google/latest',
      notes: 'Official Artifact Registry module',
    },
  },
  workflows: {
    apis: ['workflows.googleapis.com'],
    isWorkload: true,
    fabric: { module: 'workflows', notes: 'Cloud Workflows serverless orchestration & SA bindings' },
  },
  cloud_tasks: {
    apis: ['cloudtasks.googleapis.com'],
  },
  cloud_scheduler: {
    apis: ['cloudscheduler.googleapis.com'],
  },
  eventarc: {
    apis: ['eventarc.googleapis.com', 'pubsub.googleapis.com'],
  },
  dataform: {
    apis: ['dataform.googleapis.com', 'bigquery.googleapis.com'],
    fabric: { module: 'dataform-repository', notes: 'Dataform SQLX transformation repository & workflow configs' },
  },
  dataplex: {
    apis: ['dataplex.googleapis.com'],
    fabric: { module: 'dataplex', notes: 'Dataplex data governance lake, zones & quality scans' },
  },
  cloud_dlp: {
    apis: ['dlp.googleapis.com'],
  },
  bigtable: {
    apis: ['bigtableadmin.googleapis.com', 'bigtable.googleapis.com'],
    fabric: { module: 'bigtable-instance', notes: 'Cloud Bigtable instance, clusters & tables' },
  },
  cloud_cdn: {
    apis: ['compute.googleapis.com'],
    fabric: { module: 'net-lb-app-ext', notes: 'Cloud CDN edge caching attached to External Application LB' },
  },
  iap: {
    apis: ['iap.googleapis.com'],
    fabric: { module: 'net-lb-app-ext', notes: 'Identity-Aware Proxy zero-trust edge authentication' },
  },
  cloud_composer: {
    apis: ['composer.googleapis.com', 'compute.googleapis.com'],
    needsVpc: true,
    registry: {
      source: 'terraform-google-modules/composer/google//modules/create_environment_v2',
      urlPath: 'terraform-google-modules/composer/google/latest',
      notes: 'Official Cloud Composer (Managed Apache Airflow) module',
    },
  },
  dataflow: {
    apis: ['dataflow.googleapis.com', 'compute.googleapis.com'],
    isWorkload: true,
    needsVpc: true,
    registry: {
      source: 'terraform-google-modules/dataflow/google',
      urlPath: 'terraform-google-modules/dataflow/google/latest',
      notes: 'Official Dataflow streaming/batch pipeline module',
    },
  },
  datastream: {
    apis: ['datastream.googleapis.com', 'servicenetworking.googleapis.com'],
    needsVpc: true,
  },
  looker: {
    apis: ['looker.googleapis.com'],
    fabric: { module: 'looker-core', notes: 'Looker (Google Cloud core) BI instance & OAuth config' },
  },
  observability: {
    apis: ['monitoring.googleapis.com', 'logging.googleapis.com', 'cloudtrace.googleapis.com'],
    fabric: { module: 'logging-bucket', notes: 'Centralized Cloud Logging bucket & OpenTelemetry trace sinks' },
    agentsCli: {
      label: 'google/agents-cli (OpenTelemetry Observability)',
      source: 'google-agents-cli-observability',
      notes: 'Cloud Trace + Cloud Logging instrumentation for Gen AI reasoning traces',
    },
  },
  actor: { apis: [] },
  external: { apis: [] },
  custom: { apis: [] },
};

/** Safe lowercase identifier for Terraform resource names (`[a-z][a-z0-9_]*`). */
export function toTfIdentifier(raw: string, fallback = 'resource'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `r_${cleaned}` : cleaned;
}

/** Safe DNS/GCP resource slug (`[a-z][a-z0-9-]*`, maxLen chars). */
export function toGcpSlug(raw: string, fallback = 'whiteboard-app', maxLen = 28): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `app-${cleaned}`.slice(0, maxLen) : cleaned;
}

/** Infers a GCP region from group labels/subtitles when mentioned (e.g., "us-central1", "europe-west4"). */
export function inferRegionFromScene(scene: Scene): string {
  const haystack = [
    scene.title,
    scene.subtitle ?? '',
    ...scene.groups.map((g) => g.label),
    ...scene.nodes.map((n) => `${n.label} ${n.tech ?? ''} ${n.description ?? ''}`),
  ].join(' ');
  const m = /\b((?:us|europe|asia|northamerica|southamerica|australia|me|africa)-[a-z]+[0-9])\b/i.exec(haystack);
  return m ? m[1].toLowerCase() : 'us-central1';
}

/** Maps a whiteboard DNode to its canonical GCP resource kind. */
export function classifyNode(node: DNode): GcpResourceKind {
  if (node.kind === 'user' || node.kind === 'client' || node.kind === 'mobile') return 'actor';
  if (node.kind === 'external' || node.kind === 'note') return 'external';

  const text = `${node.tech ?? ''} ${node.label} ${node.description ?? ''}`.toLowerCase();

  if (/\balloydb\b/.test(text)) return 'alloydb';
  if (/\b(cloud ?sql|postgres|postgresql|mysql)\b/.test(text)) return 'cloud_sql';
  if (/\b(memorystore|redis|memcached)\b/.test(text)) return 'memorystore';
  if (/\b(firestore|datastore)\b/.test(text)) return 'firestore';
  if (/\bspanner\b/.test(text)) return 'spanner';
  if (/\b(document ?ai|docai|ocr|document parser)\b/.test(text)) return 'document_ai';
  if (/\b(agent ?builder|agent ?engine|agent ?runtime|agent ?orchestrator|multi-?agent|adk|contact center ai|ccai|dialogflow)\b/.test(text)) {
    return 'agent_runtime';
  }
  if (/\b(gemini|vertex ?ai|vector search|embeddings|model armor|llm|reasoning model)\b/.test(text)) return 'vertex_ai';
  if (/\b(cloud ?run)\b/.test(text)) return 'cloud_run';
  if (/\b(cloud ?functions?)\b/.test(text)) return 'cloud_functions';
  if (/\b(gke|kubernetes|autopilot|k8s)\b/.test(text)) return 'gke';
  if (/\b(pub\/?sub|pubsub)\b/.test(text)) return 'pubsub';
  if (/\b(bigquery|lakehouse)\b/.test(text)) return 'bigquery';
  if (/\b(cloud ?storage|gcs|bucket)\b/.test(text)) return 'gcs';
  if (/\b(secret ?manager)\b/.test(text)) return 'secret_manager';
  if (/\b(cloud ?kms|kms|cmek)\b/.test(text)) return 'kms';
  if (/\b(cloud ?armor|waf)\b/.test(text)) return 'cloud_armor';
  if (/\b(load ?balanc|anycast|ingress lb)\b/.test(text)) return 'load_balancer';
  if (/\b(api ?gateway)\b/.test(text)) return 'api_gateway';
  if (/\bapigee\b/.test(text)) return 'apigee';
  if (/\b(artifact ?registry)\b/.test(text)) return 'artifact_registry';
  if (/\b(cloud ?workflows?|workflows)\b/.test(text)) return 'workflows';
  if (/\b(cloud ?tasks?)\b/.test(text)) return 'cloud_tasks';
  if (/\b(cloud ?scheduler|cron job)\b/.test(text)) return 'cloud_scheduler';
  if (/\beventarc\b/.test(text)) return 'eventarc';
  if (/\bdataform\b/.test(text)) return 'dataform';
  if (/\bdataplex\b/.test(text)) return 'dataplex';
  if (/\b(cloud ?dlp|sensitive data protection|dlp|pii mask|de-?identif)\b/.test(text)) return 'cloud_dlp';
  if (/\bbigtable\b/.test(text)) return 'bigtable';
  if (/\b(cloud ?cdn|cdn)\b/.test(text)) return 'cloud_cdn';
  if (/\b(identity-?aware proxy|\biap\b)\b/.test(text)) return 'iap';
  if (/\b(cloud ?composer|airflow)\b/.test(text)) return 'cloud_composer';
  if (/\b(dataflow|apache beam)\b/.test(text)) return 'dataflow';
  if (/\bdatastream\b/.test(text)) return 'datastream';
  if (/\blooker\b/.test(text)) return 'looker';
  if (/\b(cloud ?monitoring|cloud ?logging|cloud ?trace|opentelemetry|observability|telemetry)\b/.test(text)) return 'observability';
  if (/\b(vpc|subnet|cloud ?nat|interconnect|vpn)\b/.test(text)) return 'vpc';

  // Fallback by node.kind when tech is omitted or generic
  switch (node.kind) {
    case 'service':
    case 'api':
    case 'container':
      return 'cloud_run';
    case 'function':
      return 'cloud_functions';
    case 'database':
      return 'cloud_sql';
    case 'cache':
      return 'memorystore';
    case 'queue':
      return 'pubsub';
    case 'storage':
      return 'gcs';
    case 'analytics':
      return 'bigquery';
    case 'ai':
      return 'vertex_ai';
    case 'loadbalancer':
      return 'load_balancer';
    case 'security':
      return 'cloud_armor';
    case 'gateway':
      return 'api_gateway';
    case 'network':
      return 'vpc';
    default:
      return 'custom';
  }
}

export function mapSceneComponents(scene: Scene): ComponentMapping[] {
  const usedNames = new Set<string>();
  const uniqueName = (raw: string, fallback: string) => {
    const base = toTfIdentifier(raw, fallback);
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let i = 2;
    while (usedNames.has(`${base}_${i}`)) i++;
    const name = `${base}_${i}`;
    usedNames.add(name);
    return name;
  };

  return scene.nodes.map((node) => {
    const resourceKind = classifyNode(node);
    const spec = KIND_SPECS[resourceKind];
    const tfName = uniqueName(node.id || node.label, resourceKind);
    return {
      nodeId: node.id,
      label: node.label,
      tech: node.tech?.trim() || '(unspecified)',
      provider: node.provider ?? 'gcp',
      resourceKind,
      tfName,
      apis: [...spec.apis],
      fabric: spec.fabric
        ? {
            ecosystem: 'cloud-foundation-fabric',
            label: `modules/${spec.fabric.module}`,
            source: `${CFF_SRC}/${spec.fabric.module}`,
            url: `${CFF_BASE}/${spec.fabric.module}`,
            notes: spec.fabric.notes,
          }
        : undefined,
      registry: spec.registry
        ? {
            ecosystem: 'terraform-google-modules',
            label: spec.registry.source,
            source: spec.registry.source,
            url: `${REG_BASE}/${spec.registry.urlPath}`,
            notes: spec.registry.notes,
          }
        : undefined,
      agentsCli: spec.agentsCli
        ? {
            ecosystem: 'agents-cli',
            label: spec.agentsCli.label,
            source: spec.agentsCli.source,
            url: AGENTS_CLI_URL,
            notes: spec.agentsCli.notes,
          }
        : undefined,
      isWorkload: Boolean(spec.isWorkload),
      isAi: Boolean(spec.isAi),
      needsVpc: Boolean(spec.needsVpc),
    };
  });
}

function iamRolesForTarget(target: ComponentMapping, direction: 'outbound' | 'inbound'): { role: string; reason: string }[] {
  switch (target.resourceKind) {
    case 'cloud_sql':
      return [{ role: 'roles/cloudsql.client', reason: `Connect to Cloud SQL (${target.label})` }];
    case 'alloydb':
      return [{ role: 'roles/alloydb.client', reason: `Connect to AlloyDB (${target.label})` }];
    case 'vertex_ai':
    case 'agent_runtime':
      return [{ role: 'roles/aiplatform.user', reason: `Invoke Vertex AI / Gemini (${target.label})` }];
    case 'document_ai':
      return [{ role: 'roles/documentai.apiUser', reason: `Call Document AI processor (${target.label})` }];
    case 'gcs':
      return [{ role: 'roles/storage.objectUser', reason: `Read/write Cloud Storage (${target.label})` }];
    case 'pubsub':
      return direction === 'outbound'
        ? [{ role: 'roles/pubsub.publisher', reason: `Publish messages to Pub/Sub (${target.label})` }]
        : [{ role: 'roles/pubsub.subscriber', reason: `Consume messages from Pub/Sub (${target.label})` }];
    case 'bigquery':
      return [
        { role: 'roles/bigquery.dataEditor', reason: `Write/query BigQuery dataset (${target.label})` },
        { role: 'roles/bigquery.jobUser', reason: `Run BigQuery jobs (${target.label})` },
      ];
    case 'firestore':
      return [{ role: 'roles/datastore.user', reason: `Read/write Firestore (${target.label})` }];
    case 'spanner':
      return [{ role: 'roles/spanner.databaseUser', reason: `Query Cloud Spanner (${target.label})` }];
    case 'secret_manager':
      return [{ role: 'roles/secretmanager.secretAccessor', reason: `Access secrets in Secret Manager (${target.label})` }];
    case 'cloud_tasks':
      return [{ role: 'roles/cloudtasks.enqueuer', reason: `Enqueue tasks in Cloud Tasks (${target.label})` }];
    case 'cloud_dlp':
      return [{ role: 'roles/dlp.user', reason: `Inspect/de-identify PII via Sensitive Data Protection (${target.label})` }];
    case 'bigtable':
      return [{ role: 'roles/bigtable.user', reason: `Read/write Cloud Bigtable (${target.label})` }];
    case 'dataform':
      return [{ role: 'roles/dataform.editor', reason: `Trigger Dataform compilations/workflows (${target.label})` }];
    case 'eventarc':
      return [{ role: 'roles/eventarc.eventReceiver', reason: `Receive Eventarc events (${target.label})` }];
    case 'cloud_run':
      return direction === 'outbound'
        ? [{ role: 'roles/run.invoker', reason: `Invoke downstream Cloud Run (${target.label})` }]
        : [];
    default:
      return [];
  }
}

export function deriveServiceAccounts(scene: Scene, mappings: ComponentMapping[]): ServiceAccountPlan[] {
  const byId = new Map(mappings.map((m) => [m.nodeId, m]));
  const workloads = mappings.filter((m) => m.isWorkload);

  // If the diagram has AI/data nodes but no explicit compute workload node, synthesize one app runtime SA.
  const targets: ComponentMapping[] = workloads.length > 0
    ? workloads
    : mappings.some((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external')
      ? [{
          nodeId: 'app_service',
          label: scene.title || 'App Service',
          tech: 'Cloud Run',
          provider: 'gcp',
          resourceKind: 'cloud_run',
          tfName: 'app_service',
          apis: ['run.googleapis.com'],
          isWorkload: true,
          isAi: mappings.some((m) => m.isAi),
          needsVpc: false,
        }]
      : [];

  return targets.map((wl) => {
    const roleMap = new Map<string, string>();
    const addRole = (role: string, reason: string) => {
      const existing = roleMap.get(role);
      roleMap.set(role, existing ? `${existing}; ${reason}` : reason);
    };

    // Baseline least-privilege telemetry roles
    addRole('roles/logging.logWriter', 'Emit structured logs to Cloud Logging');
    addRole('roles/monitoring.metricWriter', 'Write workload metrics to Cloud Monitoring');
    addRole('roles/cloudtrace.agent', 'Export OpenTelemetry spans to Cloud Trace');

    // Edge-derived roles
    for (const edge of scene.edges) {
      if (edge.from === wl.nodeId) {
        const target = byId.get(edge.to);
        if (target) {
          for (const r of iamRolesForTarget(target, 'outbound')) addRole(r.role, r.reason);
        }
      } else if (edge.to === wl.nodeId) {
        const source = byId.get(edge.from);
        if (source && source.resourceKind === 'pubsub') {
          for (const r of iamRolesForTarget(source, 'inbound')) addRole(r.role, r.reason);
        }
      }
    }

    // Always allow reading workload secrets when Secret Manager is in the bundle
    if (mappings.some((m) => m.resourceKind === 'secret_manager') || mappings.some((m) => m.resourceKind === 'cloud_sql' || m.resourceKind === 'alloydb')) {
      addRole('roles/secretmanager.secretAccessor', 'Read runtime secrets from Secret Manager');
    }

    // If this is the sole workload and there are AI/data components connected indirectly (e.g. GCS -> DocAI -> AlloyDB)
    if (targets.length === 1) {
      for (const m of mappings) {
        if (m.nodeId === wl.nodeId) continue;
        if (m.resourceKind === 'vertex_ai' || m.resourceKind === 'document_ai' || m.resourceKind === 'gcs') {
          for (const r of iamRolesForTarget(m, 'outbound')) {
            if (!roleMap.has(r.role)) addRole(r.role, r.reason);
          }
        }
      }
    }

    const accountId = toGcpSlug(`${wl.tfName}-sa`, 'workload-sa', 28);
    return {
      id: `${wl.tfName}_sa`,
      accountId,
      nodeId: wl.nodeId,
      label: wl.label,
      roles: Array.from(roleMap.entries()).map(([role, reason]) => ({ role, reason })),
    };
  });
}

export function analyzeImplementationReadiness(
  scene: Scene,
  mappings = mapSceneComponents(scene),
): ImplementationReadiness {
  const infraNodes = mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external');
  const specifiedTech = infraNodes.filter((m) => m.tech !== '(unspecified)');
  const hasVpcGroup = scene.groups.some((g) => g.kind === 'vpc' || g.kind === 'subnet' || /\bvpc\b/i.test(g.label));
  const hasRegionGroup = scene.groups.some((g) => g.kind === 'region' || g.kind === 'zone' || g.kind === 'boundary');
  const labeledEdges = scene.edges.filter((e) => (e.label ?? '').trim().length > 0);
  const hasDocs = scene.blocks.length > 0;
  const hasPrivateData = mappings.some((m) => m.needsVpc);
  const hasAiWorkload = mappings.some((m) => m.isAi);

  const checks: ReadinessCheck[] = [
    {
      id: 'tech_specificity',
      label: 'Concrete cloud services specified',
      status: infraNodes.length > 0 && specifiedTech.length === infraNodes.length ? 'pass' : 'warn',
      detail: infraNodes.length === 0
        ? 'No cloud infrastructure nodes on the canvas yet.'
        : `${specifiedTech.length}/${infraNodes.length} infrastructure components specify an exact product/technology.`,
    },
    {
      id: 'boundaries',
      label: 'Network & trust boundaries drawn',
      status: hasVpcGroup || hasRegionGroup ? 'pass' : 'warn',
      detail: hasVpcGroup
        ? 'VPC/subnet boundary present — private networking will be wired automatically.'
        : hasRegionGroup
          ? 'Cloud/region boundary present; add a VPC group if private DB networking is required.'
          : 'No VPC or region group drawn — a default private VPC will be scaffolded if data stores require it.',
    },
    {
      id: 'edge_protocols',
      label: 'Edge protocols & intent labeled',
      status: scene.edges.length > 0 && labeledEdges.length >= Math.ceil(scene.edges.length * 0.6) ? 'pass' : 'warn',
      detail: scene.edges.length === 0
        ? 'No directed edges drawn — least-privilege IAM roles cannot be inferred from service flows.'
        : `${labeledEdges.length}/${scene.edges.length} connections declare protocol or data-flow labels.`,
    },
    {
      id: 'lld_docs',
      label: 'Low-Level Design documentation present',
      status: hasDocs ? 'pass' : 'warn',
      detail: hasDocs
        ? `${scene.blocks.length} documentation ${scene.blocks.length === 1 ? 'chapter' : 'chapters'} included in spec/architecture.md.`
        : 'No Docs chapters yet — click "Full architecture docs" in Docs so the agent gets LLD invariants, schemas & ADRs.',
    },
  ];

  const warnings: string[] = [];
  for (const m of infraNodes) {
    if (m.tech === '(unspecified)') {
      warnings.push(`Node "${m.label}" has no technology set (defaulted to ${m.resourceKind.replace(/_/g, ' ')}). Set its product name on the whiteboard for exact IaC.`);
    }
  }
  if (hasPrivateData && !hasVpcGroup) {
    warnings.push('Private data store detected (Cloud SQL / AlloyDB / Memorystore / GKE) without a VPC group — bundle includes a dedicated VPC + Private Service Access peering.');
  }
  if (!hasDocs) {
    warnings.push('No Docs chapters attached. Generating full docs grounded via Google Developer Knowledge MCP will significantly improve AI agent code accuracy.');
  }
  const nonGcp = infraNodes.filter((m) => m.provider !== 'gcp' && m.provider !== 'generic');
  if (nonGcp.length > 0) {
    warnings.push(`Non-GCP components detected (${nonGcp.map((n) => `${n.label} [${n.provider}]`).join(', ')}). GCP resources are generated directly; cross-cloud resources are documented as TODO modules.`);
  }

  const passed = checks.filter((c) => c.status === 'pass').length;
  const score = Math.round((passed / checks.length) * 100);

  const detectedEcosystems: ('cloud-foundation-fabric' | 'terraform-google-modules' | 'agents-cli')[] = [];
  if (mappings.some((m) => m.fabric != null) || hasVpcGroup || hasPrivateData) {
    detectedEcosystems.push('cloud-foundation-fabric');
  }
  if (mappings.some((m) => m.registry != null) || hasVpcGroup || hasPrivateData) {
    detectedEcosystems.push('terraform-google-modules');
  }
  if (hasAiWorkload) {
    detectedEcosystems.push('agents-cli');
  }

  const useTerraform = infraNodes.length >= 3 || hasPrivateData || hasVpcGroup;
  return {
    score,
    checks,
    warnings,
    detectedEcosystems,
    hasAiWorkload,
    hasPrivateData,
    hasVpcGroup,
    recommendedIac: useTerraform ? 'terraform' : 'gcloud',
    recommendedIacReason: useTerraform
      ? `${infraNodes.length} cloud components${hasPrivateData ? ' with private VPC/data networking' : ''} — Terraform gives an idempotent plan/apply loop and clean sandbox teardown.`
      : 'Small 1–2 service topology — a gcloud script is viable, though Terraform is still included for repeatable CI/CD.',
  };
}

export function defaultImplementationOptions(scene: Scene): ImplementationOptions {
  const mappings = mapSceneComponents(scene);
  const slug = toGcpSlug(scene.title || 'whiteboard-app', 'whiteboard-app', 22);
  return {
    projectId: `${slug}-dev`,
    region: inferRegionFromScene(scene),
    environment: 'dev',
    iacStyle: 'native',
    includeAgentScaffold: mappings.some((m) => m.isAi),
    includeCiCd: true,
  };
}

function docAiLocation(region: string): 'us' | 'eu' {
  return region.startsWith('europe-') ? 'eu' : 'us';
}

function buildApisList(mappings: ComponentMapping[], needsVpc: boolean, includeSecret: boolean, hasWorkload: boolean): string[] {
  const set = new Set<string>([
    'iam.googleapis.com',
    'logging.googleapis.com',
    'monitoring.googleapis.com',
    'cloudtrace.googleapis.com',
  ]);
  for (const m of mappings) {
    for (const api of m.apis) set.add(api);
  }
  if (needsVpc) {
    set.add('compute.googleapis.com');
    set.add('servicenetworking.googleapis.com');
  }
  if (includeSecret) set.add('secretmanager.googleapis.com');
  if (hasWorkload) {
    set.add('run.googleapis.com');
    set.add('artifactregistry.googleapis.com');
    set.add('cloudbuild.googleapis.com');
  }
  return Array.from(set).sort();
}

function generateVersionsTf(slug: string, needsRandom: boolean, needsBeta: boolean): string {
  const randomBlock = needsRandom
    ? `\n    random = {\n      source  = "hashicorp/random"\n      version = "~> 3.6"\n    }`
    : '';
  const betaRequired = needsBeta
    ? `\n    google-beta = {\n      source  = "hashicorp/google-beta"\n      version = "~> 6.0"\n    }`
    : '';
  const betaProvider = needsBeta
    ? `\nprovider "google-beta" {\n  project = var.project_id\n  region  = var.region\n}\n`
    : '';
  return `# Generated from Voice Whiteboard Studio
# Run: terraform fmt -check && terraform init -backend=false && terraform validate

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }${betaRequired}${randomBlock}
  }

  # Uncomment after creating your GCS state bucket (one-time per project):
  # gcloud storage buckets create gs://<PROJECT_ID>-tfstate --location=<REGION> --uniform-bucket-level-access
  # backend "gcs" {
  #   bucket = "<PROJECT_ID>-tfstate"
  #   prefix = "${slug}/terraform/state"
  # }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
${betaProvider}`;
}

function willEmitCloudRun(mappings: ComponentMapping[], serviceAccounts: ServiceAccountPlan[]): boolean {
  if (mappings.some((m) => m.resourceKind === 'cloud_run')) return true;
  return !mappings.some((m) => m.resourceKind === 'gke' || m.resourceKind === 'cloud_functions') && serviceAccounts.length > 0;
}

function generateVariablesTf(
  slug: string,
  opts: ImplementationOptions,
  mappings: ComponentMapping[],
  serviceAccounts: ServiceAccountPlan[],
): string {
  const hasCloudRun = willEmitCloudRun(mappings, serviceAccounts);
  const hasDb = mappings.some((m) => m.resourceKind === 'cloud_sql');
  const lines: string[] = [
    `variable "project_id" {`,
    `  description = "Target Google Cloud project ID (use an isolated dev/sandbox project first)."`,
    `  type        = string`,
    `}`,
    ``,
    `variable "region" {`,
    `  description = "Primary Google Cloud region."`,
    `  type        = string`,
    `  default     = "${opts.region}"`,
    `}`,
    ``,
    `variable "environment" {`,
    `  description = "Deployment environment (dev, staging, prod)."`,
    `  type        = string`,
    `  default     = "${opts.environment}"`,
    ``,
    `  validation {`,
    `    condition     = contains(["dev", "staging", "prod"], var.environment)`,
    `    error_message = "environment must be one of: dev, staging, prod."`,
    `  }`,
    `}`,
    ``,
    `variable "name_prefix" {`,
    `  description = "Short DNS-safe prefix for created resources."`,
    `  type        = string`,
    `  default     = "${slug}"`,
    `}`,
    ``,
    `variable "deletion_protection" {`,
    `  description = "Protect stateful resources and services from accidental terraform destroy."`,
    `  type        = bool`,
    `  default     = ${opts.environment === 'prod' ? 'true' : 'false'}`,
    `}`,
  ];

  if (hasCloudRun) {
    lines.push(
      ``,
      `variable "container_image" {`,
      `  description = "Container image URI for Cloud Run services (replace with Artifact Registry image after first build)."`,
      `  type        = string`,
      `  default     = "us-docker.pkg.dev/cloudrun/container/hello"`,
      `}`,
      ``,
      `variable "max_instances" {`,
      `  description = "Upper autoscaling ceiling for Cloud Run services (cost guardrail)."`,
      `  type        = number`,
      `  default     = ${opts.environment === 'prod' ? 20 : 5}`,
      `}`,
      ``,
      `variable "allow_unauthenticated" {`,
      `  description = "Allow unauthenticated public HTTPS invocation on ingress Cloud Run services."`,
      `  type        = bool`,
      `  default     = false`,
      `}`,
    );
  }

  if (hasDb) {
    lines.push(
      ``,
      `variable "db_tier" {`,
      `  description = "Machine tier for Cloud SQL (e.g. db-f1-micro for dev, db-custom-2-7680 for prod)."`,
      `  type        = string`,
      `  default     = "${opts.environment === 'prod' ? 'db-custom-2-7680' : 'db-g1-small'}"`,
      `}`,
    );
  }

  return lines.join('\n') + '\n';
}

function generateApisTf(apis: string[]): string {
  const list = apis.map((a) => `    "${a}",`).join('\n');
  return `# Required Google Cloud APIs inferred from the whiteboard architecture.

locals {
  required_apis = toset([
${list}
  ])

  common_labels = {
    managed_by  = "terraform"
    environment = var.environment
    source      = "voice-whiteboard-studio"
  }
}

resource "google_project_service" "enabled" {
  for_each = local.required_apis

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}
`;
}

function alignCommentedList(items: { value: string; comment: string }[], indent: string): string[] {
  const maxLen = items.reduce((m, x) => Math.max(m, x.value.length + 3), 0); // `"role",`
  return items.map((x) => {
    const token = `"${x.value}",`;
    return `${indent}${token.padEnd(maxLen, ' ')} # ${x.comment}`;
  });
}

function generateIamTf(serviceAccounts: ServiceAccountPlan[], iacStyle: IacStyle): string {
  if (serviceAccounts.length === 0) {
    return `# No compute workload service accounts inferred from this diagram.\n`;
  }

  const blocks: string[] = [
    `# Dedicated least-privilege Service Accounts & edge-derived IAM bindings.`,
    `# Reference: ${CFF_BASE}/iam-service-account`,
    ``,
  ];

  for (const sa of serviceAccounts) {
    const roleItems = sa.roles.map((r) => ({ value: r.role, comment: r.reason }));
    if (iacStyle === 'fabric') {
      blocks.push(
        `module "${sa.id}" {`,
        `  source       = "${CFF_SRC}/iam-service-account"`,
        `  project_id   = var.project_id`,
        `  name         = "\${var.name_prefix}-${sa.accountId}"`,
        `  display_name = "${sa.label} Runtime SA"`,
        `  iam_project_roles = {`,
        `    (var.project_id) = [`,
        ...alignCommentedList(roleItems, '      '),
        `    ]`,
        `  }`,
        `}`,
        ``,
      );
    } else {
      blocks.push(
        `resource "google_service_account" "${sa.id}" {`,
        `  project      = var.project_id`,
        `  account_id   = "${sa.accountId}"`,
        `  display_name = "${sa.label} Runtime SA"`,
        `  description  = "Least-privilege runtime identity for ${sa.label} (Voice Whiteboard Studio)"`,
        ``,
        `  depends_on = [google_project_service.enabled]`,
        `}`,
        ``,
        `locals {`,
        `  ${sa.id}_roles = toset([`,
        ...alignCommentedList(roleItems, '    '),
        `  ])`,
        `}`,
        ``,
        `resource "google_project_iam_member" "${sa.id}_roles" {`,
        `  for_each = local.${sa.id}_roles`,
        ``,
        `  project = var.project_id`,
        `  role    = each.value`,
        `  member  = "serviceAccount:\${google_service_account.${sa.id}.email}"`,
        `}`,
        ``,
      );
    }
  }

  return blocks.join('\n').trimEnd() + '\n';
}

function generateNetworkTf(
  mappings: ComponentMapping[],
  needsVpc: boolean,
  needsPsa: boolean,
  iacStyle: IacStyle,
): string {
  const hasArmor = mappings.some((m) => m.resourceKind === 'cloud_armor');
  const blocks: string[] = [];

  if (!needsVpc && !hasArmor) {
    return `# No custom VPC or Cloud Armor security policy required by this topology.\n`;
  }

  if (needsVpc) {
    if (iacStyle === 'fabric') {
      blocks.push(
        `# Reference: ${CFF_BASE}/net-vpc`,
        `module "vpc" {`,
        `  source     = "${CFF_SRC}/net-vpc"`,
        `  project_id = var.project_id`,
        `  name       = "\${var.name_prefix}-\${var.environment}-vpc"`,
        `  subnets = [`,
        `    {`,
        `      name                  = "\${var.name_prefix}-\${var.environment}-app"`,
        `      ip_cidr_range         = "10.10.0.0/20"`,
        `      region                = var.region`,
        `      enable_private_access = true`,
        `    }`,
        `  ]`,
        ...(needsPsa
          ? [
              `  psa_configs = [{`,
              `    ranges = {`,
              `      private-services = "10.20.0.0/16"`,
              `    }`,
              `  }]`,
            ]
          : []),
        `}`,
        ``,
      );
    } else if (iacStyle === 'registry') {
      blocks.push(
        `# Reference: ${REG_BASE}/terraform-google-modules/network/google/latest`,
        `module "vpc" {`,
        `  source       = "terraform-google-modules/network/google"`,
        `  version      = "~> 10.0"`,
        `  project_id   = var.project_id`,
        `  network_name = "\${var.name_prefix}-\${var.environment}-vpc"`,
        `  routing_mode = "REGIONAL"`,
        ``,
        `  subnets = [`,
        `    {`,
        `      subnet_name           = "\${var.name_prefix}-\${var.environment}-app"`,
        `      subnet_ip             = "10.10.0.0/20"`,
        `      subnet_region         = var.region`,
        `      subnet_private_access = "true"`,
        `    }`,
        `  ]`,
        `}`,
        ``,
      );
      if (needsPsa) {
        blocks.push(
          `resource "google_compute_global_address" "private_service_range" {`,
          `  project       = var.project_id`,
          `  name          = "\${var.name_prefix}-\${var.environment}-psa-range"`,
          `  purpose       = "VPC_PEERING"`,
          `  address_type  = "INTERNAL"`,
          `  prefix_length = 16`,
          `  network       = module.vpc.network_id`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_service_networking_connection" "private_vpc_connection" {`,
          `  network                 = module.vpc.network_id`,
          `  service                 = "servicenetworking.googleapis.com"`,
          `  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]`,
          `}`,
          ``,
        );
      }
    } else {
      blocks.push(
        `# Private VPC & Subnetwork`,
        `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/net-vpc`,
        `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/network/google/latest`,
        ``,
        `resource "google_compute_network" "main" {`,
        `  project                 = var.project_id`,
        `  name                    = "\${var.name_prefix}-\${var.environment}-vpc"`,
        `  auto_create_subnetworks = false`,
        ``,
        `  depends_on = [google_project_service.enabled]`,
        `}`,
        ``,
        `resource "google_compute_subnetwork" "app" {`,
        `  project                  = var.project_id`,
        `  name                     = "\${var.name_prefix}-\${var.environment}-app"`,
        `  ip_cidr_range            = "10.10.0.0/20"`,
        `  region                   = var.region`,
        `  network                  = google_compute_network.main.id`,
        `  private_ip_google_access = true`,
        `}`,
        ``,
      );
      if (needsPsa) {
        blocks.push(
          `resource "google_compute_global_address" "private_service_range" {`,
          `  project       = var.project_id`,
          `  name          = "\${var.name_prefix}-\${var.environment}-psa-range"`,
          `  purpose       = "VPC_PEERING"`,
          `  address_type  = "INTERNAL"`,
          `  prefix_length = 16`,
          `  network       = google_compute_network.main.id`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_service_networking_connection" "private_vpc_connection" {`,
          `  network                 = google_compute_network.main.id`,
          `  service                 = "servicenetworking.googleapis.com"`,
          `  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]`,
          `}`,
          ``,
        );
      }
    }
  }

  if (hasArmor) {
    blocks.push(
      `# Edge WAF & Rate-Limiting Policy`,
      `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/net-cloud-armor`,
      `resource "google_compute_security_policy" "edge_waf" {`,
      `  project     = var.project_id`,
      `  name        = "\${var.name_prefix}-\${var.environment}-waf"`,
      `  description = "Cloud Armor WAF policy (OWASP SQLi/XSS + default allow)"`,
      ``,
      `  rule {`,
      `    action      = "deny(403)"`,
      `    priority    = 1000`,
      `    description = "Block common SQLi attacks"`,
      `    match {`,
      `      expr {`,
      `        expression = "evaluatePreconfiguredWaf('sqli-v33-stable')"`,
      `      }`,
      `    }`,
      `  }`,
      ``,
      `  rule {`,
      `    action      = "deny(403)"`,
      `    priority    = 1100`,
      `    description = "Block common XSS attacks"`,
      `    match {`,
      `      expr {`,
      `        expression = "evaluatePreconfiguredWaf('xss-v33-stable')"`,
      `      }`,
      `    }`,
      `  }`,
      ``,
      `  rule {`,
      `    action      = "allow"`,
      `    priority    = 2147483647`,
      `    description = "Default allow rule"`,
      `    match {`,
      `      versioned_expr = "SRC_IPS_V1"`,
      `      config {`,
      `        src_ip_ranges = ["*"]`,
      `      }`,
      `    }`,
      `  }`,
      ``,
      `  depends_on = [google_project_service.enabled]`,
      `}`,
      ``,
    );
  }

  return blocks.join('\n').trimEnd() + '\n';
}

function vpcIdRef(iacStyle: IacStyle): string {
  if (iacStyle === 'fabric') return 'module.vpc.id';
  if (iacStyle === 'registry') return 'module.vpc.network_id';
  return 'google_compute_network.main.id';
}

function subnetNameRef(iacStyle: IacStyle): string {
  if (iacStyle === 'fabric') return 'module.vpc.subnet_ids["${var.region}/${var.name_prefix}-${var.environment}-app"]';
  if (iacStyle === 'registry') return 'module.vpc.subnets["${var.region}/${var.name_prefix}-${var.environment}-app"].id';
  return 'google_compute_subnetwork.app.id';
}

function generateDataTf(
  mappings: ComponentMapping[],
  opts: ImplementationOptions,
  needsPsa: boolean,
  includeSecret: boolean,
): string {
  const blocks: string[] = [
    `# Stateful data, messaging, vector storage & secret containers.`,
    ``,
  ];
  const vpcRef = vpcIdRef(opts.iacStyle);
  const psaDepends = needsPsa && opts.iacStyle !== 'fabric'
    ? 'google_service_networking_connection.private_vpc_connection, google_project_service.enabled'
    : 'google_project_service.enabled';

  // Secret Manager container (always created when DB or explicit Secret Manager node is present)
  const secretNodes = mappings.filter((m) => m.resourceKind === 'secret_manager');
  if (includeSecret) {
    const names = secretNodes.length > 0
      ? secretNodes.map((n) => ({ tf: n.tfName, id: toGcpSlug(n.tfName, 'app-secret', 24) }))
      : [{ tf: 'runtime_config', id: 'runtime-config' }];
    for (const s of names) {
      blocks.push(
        `# Secret container (populate secret version out-of-band; never commit secret values)`,
        `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/secret-manager`,
        `resource "google_secret_manager_secret" "${s.tf}" {`,
        `  project   = var.project_id`,
        `  secret_id = "\${var.name_prefix}-\${var.environment}-${s.id}"`,
        `  labels    = local.common_labels`,
        ``,
        `  replication {`,
        `    auto {}`,
        `  }`,
        ``,
        `  depends_on = [google_project_service.enabled]`,
        `}`,
        ``,
      );
    }
  }

  for (const m of mappings) {
    switch (m.resourceKind) {
      case 'gcs':
        blocks.push(
          `# Cloud Storage Bucket (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/gcs`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/cloud-storage/google/latest`,
          `resource "google_storage_bucket" "${m.tfName}" {`,
          `  project                     = var.project_id`,
          `  name                        = "\${var.project_id}-\${var.name_prefix}-${toGcpSlug(m.tfName, 'bucket', 18)}-\${var.environment}"`,
          `  location                    = var.region`,
          `  uniform_bucket_level_access = true`,
          `  public_access_prevention    = "enforced"`,
          `  force_destroy               = var.environment != "prod"`,
          `  labels                      = local.common_labels`,
          ``,
          `  versioning {`,
          `    enabled = true`,
          `  }`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'pubsub':
        blocks.push(
          `# Pub/Sub Topic + Dead-Letter Topic & Subscription (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/pubsub`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/pubsub/google/latest`,
          `resource "google_pubsub_topic" "${m.tfName}_dlq" {`,
          `  project    = var.project_id`,
          `  name       = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'events', 18)}-dlq-\${var.environment}"`,
          `  labels     = local.common_labels`,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_pubsub_topic" "${m.tfName}" {`,
          `  project    = var.project_id`,
          `  name       = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'events', 18)}-\${var.environment}"`,
          `  labels     = local.common_labels`,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_pubsub_subscription" "${m.tfName}_sub" {`,
          `  project = var.project_id`,
          `  name    = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'events', 18)}-sub-\${var.environment}"`,
          `  topic   = google_pubsub_topic.${m.tfName}.id`,
          `  labels  = local.common_labels`,
          ``,
          `  ack_deadline_seconds = 60`,
          ``,
          `  retry_policy {`,
          `    minimum_backoff = "10s"`,
          `    maximum_backoff = "600s"`,
          `  }`,
          ``,
          `  dead_letter_policy {`,
          `    dead_letter_topic     = google_pubsub_topic.${m.tfName}_dlq.id`,
          `    max_delivery_attempts = 5`,
          `  }`,
          `}`,
          ``,
        );
        break;

      case 'bigquery':
        blocks.push(
          `# BigQuery Dataset (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/bigquery-dataset`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/bigquery/google/latest`,
          `resource "google_bigquery_dataset" "${m.tfName}" {`,
          `  project                    = var.project_id`,
          `  dataset_id                 = "${toTfIdentifier(`${m.tfName}_${opts.environment}`, 'analytics_dev')}"`,
          `  friendly_name              = "${m.label}"`,
          `  description                = "Governed BigQuery dataset for ${m.label}"`,
          `  location                   = var.region`,
          `  delete_contents_on_destroy = var.environment != "prod"`,
          `  labels                     = local.common_labels`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'cloud_sql':
        blocks.push(
          `# Private-IP Cloud SQL for PostgreSQL (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/cloudsql-instance`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/GoogleCloudPlatform/sql-db/google/latest/submodules/postgresql`,
          `resource "google_sql_database_instance" "${m.tfName}" {`,
          `  project             = var.project_id`,
          `  name                = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'pg', 14)}-\${var.environment}"`,
          `  region              = var.region`,
          `  database_version    = "POSTGRES_16"`,
          `  deletion_protection = var.deletion_protection`,
          ``,
          `  settings {`,
          `    tier              = var.db_tier`,
          `    availability_type = var.environment == "prod" ? "REGIONAL" : "ZONAL"`,
          `    user_labels       = local.common_labels`,
          ``,
          `    ip_configuration {`,
          `      ipv4_enabled    = false`,
          `      private_network = ${vpcRef}`,
          `    }`,
          ``,
          `    backup_configuration {`,
          `      enabled                        = true`,
          `      point_in_time_recovery_enabled = true`,
          `    }`,
          `  }`,
          ``,
          `  depends_on = [${psaDepends}]`,
          `}`,
          ``,
          `resource "google_sql_database" "${m.tfName}_app" {`,
          `  project  = var.project_id`,
          `  name     = "app"`,
          `  instance = google_sql_database_instance.${m.tfName}.name`,
          `}`,
          ``,
        );
        break;

      case 'alloydb':
        blocks.push(
          `# AlloyDB for PostgreSQL + pgvector / ScaNN (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/alloydb`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/GoogleCloudPlatform/alloy-db/google/latest`,
          `resource "random_password" "${m.tfName}_admin" {`,
          `  length  = 24`,
          `  special = false`,
          `}`,
          ``,
          `resource "google_secret_manager_secret" "${m.tfName}_admin_password" {`,
          `  project   = var.project_id`,
          `  secret_id = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'alloydb', 16)}-admin-pwd-\${var.environment}"`,
          `  labels    = local.common_labels`,
          ``,
          `  replication {`,
          `    auto {}`,
          `  }`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_secret_manager_secret_version" "${m.tfName}_admin_password" {`,
          `  secret      = google_secret_manager_secret.${m.tfName}_admin_password.id`,
          `  secret_data = random_password.${m.tfName}_admin.result`,
          `}`,
          ``,
          `resource "google_alloydb_cluster" "${m.tfName}" {`,
          `  project         = var.project_id`,
          `  cluster_id      = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'alloydb', 16)}-\${var.environment}"`,
          `  location        = var.region`,
          `  deletion_policy = var.deletion_protection ? "DEFAULT" : "FORCE"`,
          `  labels          = local.common_labels`,
          ``,
          `  network_config {`,
          `    network = ${vpcRef}`,
          `  }`,
          ``,
          `  initial_user {`,
          `    user     = "postgres"`,
          `    password = random_password.${m.tfName}_admin.result`,
          `  }`,
          ``,
          `  depends_on = [${psaDepends}]`,
          `}`,
          ``,
          `resource "google_alloydb_instance" "${m.tfName}_primary" {`,
          `  cluster       = google_alloydb_cluster.${m.tfName}.name`,
          `  instance_id   = "primary"`,
          `  instance_type = "PRIMARY"`,
          `  labels        = local.common_labels`,
          ``,
          `  database_flags = {`,
          `    "scann.enable_index_scan" = "on"`,
          `  }`,
          ``,
          `  machine_config {`,
          `    cpu_count = var.environment == "prod" ? 4 : 2`,
          `  }`,
          `}`,
          ``,
        );
        break;

      case 'memorystore':
        blocks.push(
          `# Memorystore for Redis (${m.label})`,
          `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/memorystore/google/latest`,
          `resource "google_redis_instance" "${m.tfName}" {`,
          `  project                 = var.project_id`,
          `  name                    = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'redis', 14)}-\${var.environment}"`,
          `  tier                    = var.environment == "prod" ? "STANDARD_HA" : "BASIC"`,
          `  memory_size_gb          = var.environment == "prod" ? 4 : 1`,
          `  region                  = var.region`,
          `  authorized_network      = ${vpcRef}`,
          `  transit_encryption_mode = "SERVER_AUTHENTICATION"`,
          `  auth_enabled            = true`,
          `  labels                  = local.common_labels`,
          ``,
          `  depends_on = [${psaDepends}]`,
          `}`,
          ``,
        );
        break;

      case 'firestore':
        blocks.push(
          `# Firestore Native Database (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/firestore`,
          `resource "google_firestore_database" "${m.tfName}" {`,
          `  project     = var.project_id`,
          `  name        = "(default)"`,
          `  location_id = var.region`,
          `  type        = "FIRESTORE_NATIVE"`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'spanner':
        blocks.push(
          `# Cloud Spanner Instance (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/spanner-instance`,
          `resource "google_spanner_instance" "${m.tfName}" {`,
          `  project          = var.project_id`,
          `  config           = "regional-\${var.region}"`,
          `  display_name     = "${m.label}"`,
          `  processing_units = var.environment == "prod" ? 1000 : 100`,
          `  labels           = local.common_labels`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'kms':
        blocks.push(
          `# Cloud KMS Key Ring & Rotation Key (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/kms`,
          `resource "google_kms_key_ring" "${m.tfName}" {`,
          `  project    = var.project_id`,
          `  name       = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'kms', 14)}-\${var.environment}"`,
          `  location   = var.region`,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
          `resource "google_kms_crypto_key" "${m.tfName}_key" {`,
          `  name            = "app-cmek"`,
          `  key_ring        = google_kms_key_ring.${m.tfName}.id`,
          `  rotation_period = "7776000s" # 90 days`,
          `}`,
          ``,
        );
        break;

      case 'document_ai':
        blocks.push(
          `# Document AI Layout/OCR Processor (${m.label})`,
          `resource "google_document_ai_processor" "${m.tfName}" {`,
          `  project      = var.project_id`,
          `  location     = "${docAiLocation(opts.region)}"`,
          `  display_name = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'docai', 16)}-\${var.environment}"`,
          `  type         = "OCR_PROCESSOR"`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'cloud_tasks':
        blocks.push(
          `# Cloud Tasks Queue (${m.label})`,
          `resource "google_cloud_tasks_queue" "${m.tfName}" {`,
          `  project  = var.project_id`,
          `  name     = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'tasks', 16)}-\${var.environment}"`,
          `  location = var.region`,
          ``,
          `  rate_limits {`,
          `    max_dispatches_per_second = 10`,
          `    max_concurrent_dispatches = 5`,
          `  }`,
          ``,
          `  retry_config {`,
          `    max_attempts = 5`,
          `    min_backoff  = "5s"`,
          `    max_backoff  = "300s"`,
          `  }`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'dataform':
        blocks.push(
          `# Dataform Repository (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/dataform-repository`,
          `resource "google_dataform_repository" "${m.tfName}" {`,
          `  provider = google-beta`,
          `  project  = var.project_id`,
          `  region   = var.region`,
          `  name     = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'dataform', 14)}-\${var.environment}"`,
          `  labels   = local.common_labels`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'dataplex':
        blocks.push(
          `# Dataplex Governance Lake (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/dataplex`,
          `resource "google_dataplex_lake" "${m.tfName}" {`,
          `  project      = var.project_id`,
          `  location     = var.region`,
          `  name         = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'lake', 14)}-\${var.environment}"`,
          `  display_name = "${m.label}"`,
          `  labels       = local.common_labels`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'cloud_dlp':
        blocks.push(
          `# Sensitive Data Protection / Cloud DLP Inspection Template (${m.label})`,
          `resource "google_data_loss_prevention_inspect_template" "${m.tfName}" {`,
          `  parent       = "projects/\${var.project_id}/locations/\${var.region}"`,
          `  display_name = "${m.label} PII Inspection"`,
          `  description  = "Detects common PII fields (email, phone, SSN, credit card) prior to analytics or LLM indexing"`,
          ``,
          `  inspect_config {`,
          `    info_types {`,
          `      name = "EMAIL_ADDRESS"`,
          `    }`,
          `    info_types {`,
          `      name = "PHONE_NUMBER"`,
          `    }`,
          `    info_types {`,
          `      name = "CREDIT_CARD_NUMBER"`,
          `    }`,
          `    min_likelihood = "POSSIBLE"`,
          `  }`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      case 'bigtable':
        blocks.push(
          `# Cloud Bigtable Instance (${m.label})`,
          `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/bigtable-instance`,
          `resource "google_bigtable_instance" "${m.tfName}" {`,
          `  project             = var.project_id`,
          `  name                = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'bt', 12)}-\${var.environment}"`,
          `  deletion_protection = var.deletion_protection`,
          `  labels              = local.common_labels`,
          ``,
          `  cluster {`,
          `    cluster_id   = "primary"`,
          `    zone         = "\${var.region}-a"`,
          `    num_nodes    = 1`,
          `    storage_type = "SSD"`,
          `  }`,
          ``,
          `  depends_on = [google_project_service.enabled]`,
          `}`,
          ``,
        );
        break;

      default:
        break;
    }
  }

  return blocks.join('\n').trimEnd() + '\n';
}

function generateServicesTf(
  mappings: ComponentMapping[],
  serviceAccounts: ServiceAccountPlan[],
  opts: ImplementationOptions,
  needsVpc: boolean,
): string {
  const blocks: string[] = [
    `# Container Registry, Compute Services & Edge Load Balancing.`,
    ``,
    `# Artifact Registry Docker repository for workload images`,
    `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/artifact-registry`,
    `resource "google_artifact_registry_repository" "containers" {`,
    `  project       = var.project_id`,
    `  location      = var.region`,
    `  repository_id = "\${var.name_prefix}-\${var.environment}"`,
    `  description   = "Container images for \${var.name_prefix}"`,
    `  format        = "DOCKER"`,
    `  labels        = local.common_labels`,
    ``,
    `  depends_on = [google_project_service.enabled]`,
    `}`,
    ``,
  ];

  const saEmailFor = (nodeId: string) => {
    const plan = serviceAccounts.find((s) => s.nodeId === nodeId) ?? serviceAccounts[0];
    if (!plan) return null;
    return opts.iacStyle === 'fabric'
      ? `module.${plan.id}.email`
      : `google_service_account.${plan.id}.email`;
  };

  // Discover connected env vars for Cloud Run services
  const firstGcs = mappings.find((m) => m.resourceKind === 'gcs');
  const firstBq = mappings.find((m) => m.resourceKind === 'bigquery');
  const firstPubsub = mappings.find((m) => m.resourceKind === 'pubsub');
  const firstAlloy = mappings.find((m) => m.resourceKind === 'alloydb');
  const firstSql = mappings.find((m) => m.resourceKind === 'cloud_sql');
  const firstRedis = mappings.find((m) => m.resourceKind === 'memorystore');
  const firstDocAi = mappings.find((m) => m.resourceKind === 'document_ai');
  const hasAi = mappings.some((m) => m.isAi);
  const hasLb = mappings.some((m) => m.resourceKind === 'load_balancer');
  const hasArmor = mappings.some((m) => m.resourceKind === 'cloud_armor');
  const hasCdn = mappings.some((m) => m.resourceKind === 'cloud_cdn');

  let cloudRunNodes = mappings.filter((m) => m.resourceKind === 'cloud_run');
  if (cloudRunNodes.length === 0 && !mappings.some((m) => m.resourceKind === 'gke' || m.resourceKind === 'cloud_functions')) {
    // Provide one Cloud Run service if the diagram has AI/agent/data nodes without an explicit compute node
    if (serviceAccounts.length > 0) {
      cloudRunNodes = [{
        nodeId: serviceAccounts[0].nodeId,
        label: serviceAccounts[0].label,
        tech: 'Cloud Run',
        provider: 'gcp',
        resourceKind: 'cloud_run',
        tfName: 'app_service',
        apis: ['run.googleapis.com'],
        isWorkload: true,
        isAi: hasAi,
        needsVpc: false,
      }];
    }
  }

  for (const cr of cloudRunNodes) {
    const saEmail = saEmailFor(cr.nodeId);
    const envs: { name: string; valueExpr: string }[] = [
      { name: 'GOOGLE_CLOUD_PROJECT', valueExpr: 'var.project_id' },
      { name: 'GOOGLE_CLOUD_LOCATION', valueExpr: 'var.region' },
      { name: 'ENVIRONMENT', valueExpr: 'var.environment' },
      { name: 'OTEL_SERVICE_NAME', valueExpr: `"${toGcpSlug(cr.tfName, 'service', 24)}"` },
    ];
    if (hasAi) envs.push({ name: 'GOOGLE_GENAI_USE_VERTEXAI', valueExpr: '"TRUE"' });
    if (firstGcs) envs.push({ name: 'GCS_BUCKET_NAME', valueExpr: `google_storage_bucket.${firstGcs.tfName}.name` });
    if (firstBq) envs.push({ name: 'BIGQUERY_DATASET', valueExpr: `google_bigquery_dataset.${firstBq.tfName}.dataset_id` });
    if (firstPubsub) envs.push({ name: 'PUBSUB_TOPIC', valueExpr: `google_pubsub_topic.${firstPubsub.tfName}.name` });
    if (firstAlloy) envs.push({ name: 'ALLOYDB_HOST', valueExpr: `google_alloydb_instance.${firstAlloy.tfName}_primary.ip_address` });
    if (firstSql) envs.push({ name: 'CLOUD_SQL_HOST', valueExpr: `google_sql_database_instance.${firstSql.tfName}.private_ip_address` });
    if (firstRedis) envs.push({ name: 'REDIS_HOST', valueExpr: `google_redis_instance.${firstRedis.tfName}.host` });
    if (firstDocAi) envs.push({ name: 'DOCAI_PROCESSOR_NAME', valueExpr: `google_document_ai_processor.${firstDocAi.tfName}.name` });

    const vpcBlock = needsVpc
      ? [
          ``,
          `    vpc_access {`,
          `      network_interfaces {`,
          `        network    = ${vpcIdRef(opts.iacStyle)}`,
          `        subnetwork = ${subnetNameRef(opts.iacStyle)}`,
          `      }`,
          `      egress = "PRIVATE_RANGES_ONLY"`,
          `    }`,
        ]
      : [];

    blocks.push(
      `# Cloud Run v2 Service (${cr.label})`,
      `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/cloud-run-v2`,
      `# Terraform Google Modules equivalent: ${REG_BASE}/GoogleCloudPlatform/cloud-run/google/latest`,
      `resource "google_cloud_run_v2_service" "${cr.tfName}" {`,
      `  project             = var.project_id`,
      `  name                = "\${var.name_prefix}-${toGcpSlug(cr.tfName, 'svc', 18)}-\${var.environment}"`,
      `  location            = var.region`,
      `  deletion_protection = var.deletion_protection`,
      `  ingress             = ${hasLb ? '"INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"' : '"INGRESS_TRAFFIC_ALL"'}`,
      `  labels              = local.common_labels`,
      ``,
      `  template {`,
      ...(saEmail ? [`    service_account = ${saEmail}`] : []),
      ``,
      `    scaling {`,
      `      min_instance_count = var.environment == "prod" ? 1 : 0`,
      `      max_instance_count = var.max_instances`,
      `    }`,
      ...vpcBlock,
      ``,
      `    containers {`,
      `      image = var.container_image`,
      ``,
      `      ports {`,
      `        container_port = 8080`,
      `      }`,
      ``,
      `      resources {`,
      `        limits = {`,
      `          cpu    = "1"`,
      `          memory = "1Gi"`,
      `        }`,
      `      }`,
      ``,
      ...envs.flatMap((e) => [
        `      env {`,
        `        name  = "${e.name}"`,
        `        value = ${e.valueExpr}`,
        `      }`,
      ]),
      ``,
      `      startup_probe {`,
      `        http_get {`,
      `          path = "/healthz"`,
      `        }`,
      `      }`,
      ``,
      `      liveness_probe {`,
      `        http_get {`,
      `          path = "/healthz"`,
      `        }`,
      `      }`,
      `    }`,
      `  }`,
      ``,
      `  depends_on = [google_project_service.enabled]`,
      `}`,
      ``,
      `resource "google_cloud_run_v2_service_iam_member" "${cr.tfName}_public_invoker" {`,
      `  count    = var.allow_unauthenticated ? 1 : 0`,
      `  project  = google_cloud_run_v2_service.${cr.tfName}.project`,
      `  location = google_cloud_run_v2_service.${cr.tfName}.location`,
      `  name     = google_cloud_run_v2_service.${cr.tfName}.name`,
      `  role     = "roles/run.invoker"`,
      `  member   = "allUsers"`,
      `}`,
      ``,
    );
  }

  for (const gke of mappings.filter((m) => m.resourceKind === 'gke')) {
    blocks.push(
      `# GKE Autopilot Cluster (${gke.label})`,
      `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/gke-cluster-autopilot`,
      `# Terraform Google Modules equivalent: ${REG_BASE}/terraform-google-modules/kubernetes-engine/google/latest`,
      `resource "google_container_cluster" "${gke.tfName}" {`,
      `  project             = var.project_id`,
      `  name                = "\${var.name_prefix}-${toGcpSlug(gke.tfName, 'gke', 14)}-\${var.environment}"`,
      `  location            = var.region`,
      `  enable_autopilot    = true`,
      `  network             = ${vpcIdRef(opts.iacStyle)}`,
      `  subnetwork          = ${subnetNameRef(opts.iacStyle)}`,
      `  deletion_protection = var.deletion_protection`,
      `  resource_labels     = local.common_labels`,
      ``,
      `  depends_on = [google_project_service.enabled]`,
      `}`,
      ``,
    );
  }

  for (const wf of mappings.filter((m) => m.resourceKind === 'workflows')) {
    const saEmail = saEmailFor(wf.nodeId);
    blocks.push(
      `# Cloud Workflows (${wf.label})`,
      `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/workflows`,
      `resource "google_workflows_workflow" "${wf.tfName}" {`,
      `  project         = var.project_id`,
      `  name            = "\${var.name_prefix}-${toGcpSlug(wf.tfName, 'wf', 16)}-\${var.environment}"`,
      `  region          = var.region`,
      `  description     = "Serverless workflow for ${wf.label}"`,
      ...(saEmail ? [`  service_account = ${saEmail}`] : []),
      `  labels          = local.common_labels`,
      `  source_contents = <<-YAML`,
      `    main:`,
      `      steps:`,
      `        - health:`,
      `            return: "ok"`,
      `  YAML`,
      ``,
      `  depends_on = [google_project_service.enabled]`,
      `}`,
      ``,
    );
  }

  if (hasLb && cloudRunNodes.length > 0) {
    const primary = cloudRunNodes[0];
    blocks.push(
      `# Serverless NEG & Backend Service for Global External Load Balancer`,
      `# Cloud Foundation Fabric equivalent: ${CFF_BASE}/net-lb-app-ext`,
      `# Terraform Google Modules equivalent: ${REG_BASE}/GoogleCloudPlatform/lb-http/google/latest/submodules/serverless_negs`,
      `resource "google_compute_region_network_endpoint_group" "serverless_neg" {`,
      `  project               = var.project_id`,
      `  name                  = "\${var.name_prefix}-\${var.environment}-neg"`,
      `  network_endpoint_type = "SERVERLESS"`,
      `  region                = var.region`,
      ``,
      `  cloud_run {`,
      `    service = google_cloud_run_v2_service.${primary.tfName}.name`,
      `  }`,
      `}`,
      ``,
      `resource "google_compute_backend_service" "app_backend" {`,
      `  project               = var.project_id`,
      `  name                  = "\${var.name_prefix}-\${var.environment}-backend"`,
      `  load_balancing_scheme = "EXTERNAL_MANAGED"`,
      `  protocol              = "HTTPS"`,
      ...(hasCdn ? [`  enable_cdn            = true`] : []),
      ...(hasArmor ? [`  security_policy       = google_compute_security_policy.edge_waf.id`] : []),
      ``,
      `  backend {`,
      `    group = google_compute_region_network_endpoint_group.serverless_neg.id`,
      `  }`,
      `}`,
      ``,
    );
  }

  return blocks.join('\n').trimEnd() + '\n';
}

function generateOutputsTf(
  mappings: ComponentMapping[],
  serviceAccounts: ServiceAccountPlan[],
  opts: ImplementationOptions,
  needsVpc: boolean,
): string {
  const lines: string[] = [
    `output "artifact_registry_url" {`,
    `  description = "Docker image repository URI for gcloud builds submit."`,
    `  value       = "\${var.region}-docker.pkg.dev/\${var.project_id}/\${google_artifact_registry_repository.containers.repository_id}"`,
    `}`,
    ``,
  ];

  const cloudRunNodes = mappings.filter((m) => m.resourceKind === 'cloud_run');
  const crList = cloudRunNodes.length > 0
    ? cloudRunNodes
    : (!mappings.some((m) => m.resourceKind === 'gke' || m.resourceKind === 'cloud_functions') && serviceAccounts.length > 0
        ? [{ tfName: 'app_service', label: serviceAccounts[0].label }]
        : []);

  for (const cr of crList) {
    lines.push(
      `output "${cr.tfName}_url" {`,
      `  description = "HTTPS endpoint of Cloud Run service (${cr.label})."`,
      `  value       = google_cloud_run_v2_service.${cr.tfName}.uri`,
      `}`,
      ``,
    );
  }

  for (const sa of serviceAccounts) {
    const emailExpr = opts.iacStyle === 'fabric'
      ? `module.${sa.id}.email`
      : `google_service_account.${sa.id}.email`;
    lines.push(
      `output "${sa.id}_email" {`,
      `  description = "Runtime service account email for ${sa.label}."`,
      `  value       = ${emailExpr}`,
      `}`,
      ``,
    );
  }

  if (needsVpc) {
    lines.push(
      `output "vpc_network_id" {`,
      `  description = "VPC network resource ID."`,
      `  value       = ${vpcIdRef(opts.iacStyle)}`,
      `}`,
      ``,
    );
  }

  for (const gcs of mappings.filter((m) => m.resourceKind === 'gcs')) {
    lines.push(
      `output "${gcs.tfName}_bucket" {`,
      `  description = "Cloud Storage bucket name (${gcs.label})."`,
      `  value       = google_storage_bucket.${gcs.tfName}.name`,
      `}`,
      ``,
    );
  }

  for (const alloy of mappings.filter((m) => m.resourceKind === 'alloydb')) {
    lines.push(
      `output "${alloy.tfName}_private_ip" {`,
      `  description = "AlloyDB primary instance private IP (${alloy.label})."`,
      `  value       = google_alloydb_instance.${alloy.tfName}_primary.ip_address`,
      `}`,
      ``,
    );
  }

  for (const sql of mappings.filter((m) => m.resourceKind === 'cloud_sql')) {
    lines.push(
      `output "${sql.tfName}_private_ip" {`,
      `  description = "Cloud SQL private IP (${sql.label})."`,
      `  value       = google_sql_database_instance.${sql.tfName}.private_ip_address`,
      `}`,
      ``,
    );
  }

  return lines.join('\n').trimEnd() + '\n';
}

function generateFabricAlternativeExample(
  mappings: ComponentMapping[],
  serviceAccounts: ServiceAccountPlan[],
  needsVpc: boolean,
  needsPsa: boolean,
): string {
  const blocks: string[] = [
    `# Cloud Foundation Fabric (GoogleCloudPlatform/cloud-foundation-fabric) Alternative`,
    `# Swap individual resources in infra/*.tf with these official Fabric modules when`,
    `# adopting an enterprise landing zone (FAST). Pin ?ref=v<release-tag> in production.`,
    ``,
  ];

  if (needsVpc) {
    blocks.push(
      `module "vpc" {`,
      `  source     = "${CFF_SRC}/net-vpc"`,
      `  project_id = var.project_id`,
      `  name       = "\${var.name_prefix}-\${var.environment}-vpc"`,
      `  subnets = [{`,
      `    name                  = "\${var.name_prefix}-\${var.environment}-app"`,
      `    ip_cidr_range         = "10.10.0.0/20"`,
      `    region                = var.region`,
      `    enable_private_access = true`,
      `  }]`,
      ...(needsPsa
        ? [
            `  psa_configs = [{`,
            `    ranges = { private-services = "10.20.0.0/16" }`,
            `  }]`,
          ]
        : []),
      `}`,
      ``,
    );
  }

  for (const sa of serviceAccounts.slice(0, 2)) {
    blocks.push(
      `module "${sa.id}" {`,
      `  source     = "${CFF_SRC}/iam-service-account"`,
      `  project_id = var.project_id`,
      `  name       = "\${var.name_prefix}-${sa.accountId}"`,
      `  iam_project_roles = {`,
      `    (var.project_id) = [`,
      ...sa.roles.map((r) => `      "${r.role}",`),
      `    ]`,
      `  }`,
      `}`,
      ``,
    );
  }

  for (const m of mappings) {
    if (!m.fabric) continue;
    if (m.resourceKind === 'cloud_run') {
      blocks.push(
        `module "${m.tfName}" {`,
        `  source     = "${CFF_SRC}/cloud-run-v2"`,
        `  project_id = var.project_id`,
        `  region     = var.region`,
        `  name       = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'svc', 16)}-\${var.environment}"`,
        `  containers = {`,
        `    app = { image = var.container_image }`,
        `  }`,
        `}`,
        ``,
      );
    } else if (m.resourceKind === 'gcs') {
      blocks.push(
        `module "${m.tfName}" {`,
        `  source     = "${CFF_SRC}/gcs"`,
        `  project_id = var.project_id`,
        `  name       = "\${var.project_id}-\${var.name_prefix}-${toGcpSlug(m.tfName, 'gcs', 16)}"`,
        `  location   = var.region`,
        `  versioning = true`,
        `}`,
        ``,
      );
    } else if (m.resourceKind === 'alloydb') {
      blocks.push(
        `module "${m.tfName}" {`,
        `  source       = "${CFF_SRC}/alloydb"`,
        `  project_id   = var.project_id`,
        `  cluster_name = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'alloydb', 14)}-\${var.environment}"`,
        `  location     = var.region`,
        `  network_config = { network = module.vpc.id }`,
        `}`,
        ``,
      );
    } else if (m.resourceKind === 'bigquery') {
      blocks.push(
        `module "${m.tfName}" {`,
        `  source     = "${CFF_SRC}/bigquery-dataset"`,
        `  project_id = var.project_id`,
        `  id         = "${toTfIdentifier(m.tfName, 'analytics')}"`,
        `  location   = var.region`,
        `}`,
        ``,
      );
    } else if (m.resourceKind === 'pubsub') {
      blocks.push(
        `module "${m.tfName}" {`,
        `  source     = "${CFF_SRC}/pubsub"`,
        `  project_id = var.project_id`,
        `  name       = "\${var.name_prefix}-${toGcpSlug(m.tfName, 'topic', 16)}"`,
        `}`,
        ``,
      );
    }
  }

  return blocks.join('\n');
}

function generateRegistryAlternativeExample(mappings: ComponentMapping[], needsVpc: boolean): string {
  const blocks: string[] = [
    `# Official Terraform Registry Modules (terraform-google-modules / GoogleCloudPlatform)`,
    `# Drop-in registry module alternatives for components detected on the whiteboard.`,
    ``,
  ];

  if (needsVpc) {
    blocks.push(
      `module "vpc" {`,
      `  source       = "terraform-google-modules/network/google"`,
      `  version      = "~> 10.0"`,
      `  project_id   = var.project_id`,
      `  network_name = "\${var.name_prefix}-\${var.environment}-vpc"`,
      `  subnets = [{`,
      `    subnet_name           = "\${var.name_prefix}-\${var.environment}-app"`,
      `    subnet_ip             = "10.10.0.0/20"`,
      `    subnet_region         = var.region`,
      `    subnet_private_access = "true"`,
      `  }]`,
      `}`,
      ``,
    );
  }

  for (const m of mappings) {
    if (!m.registry) continue;
    blocks.push(
      `# ${m.label} (${m.tech}) — ${m.registry.url}`,
      `module "${m.tfName}" {`,
      `  source     = "${m.registry.source}"`,
      `  project_id = var.project_id`,
      `  # Configure inputs per ${m.registry.url}`,
      `}`,
      ``,
    );
  }

  return blocks.join('\n');
}

function generateReferenceMappingMd(
  scene: Scene,
  mappings: ComponentMapping[],
  serviceAccounts: ServiceAccountPlan[],
): string {
  const rows = mappings
    .filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external')
    .map((m) => {
      const fab = m.fabric ? `[${m.fabric.label}](${m.fabric.url})` : '—';
      const reg = m.registry ? `[${m.registry.label}](${m.registry.url})` : '—';
      const cli = m.agentsCli ? `[${m.agentsCli.label}](${m.agentsCli.url})` : '—';
      const apis = m.apis.length > 0 ? m.apis.map((a) => `\`${a}\``).join(', ') : '—';
      return `| **${m.label}** | ${m.tech} | ${apis} | ${fab} | ${reg} | ${cli} |`;
    });

  const iamRows = serviceAccounts.flatMap((sa) =>
    sa.roles.map((r) => `| \`${sa.accountId}\` (${sa.label}) | \`${r.role}\` | ${r.reason} |`),
  );

  return `# Official Google Cloud Reference Mapping — ${scene.title || 'Architecture'}

This implementation bundle combines patterns from three official Google Cloud reference ecosystems:

1. **Cloud Foundation Fabric** ([GoogleCloudPlatform/cloud-foundation-fabric](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric)) — lean, composable GCP Terraform modules and FAST landing zone patterns.
2. **Terraform Google Modules** ([Terraform Registry · Google Provider](https://registry.terraform.io/browse/modules?provider=google)) — HashiCorp-verified modules under \`terraform-google-modules\` and \`GoogleCloudPlatform\`.
3. **Google Agents CLI** ([google/agents-cli](${AGENTS_CLI_URL}), successor to [GoogleCloudPlatform/agent-starter-pack](${ASP_URL})) — production ADK agent code, evaluation harnesses, CI/CD, and OpenTelemetry Cloud Trace observability.

## Component → Reference Module Matrix

| Whiteboard Component | Technology | Required GCP APIs | Cloud Foundation Fabric | Terraform Google Modules | Agents CLI / ADK |
| --- | --- | --- | --- | --- | --- |
${rows.length > 0 ? rows.join('\n') : '| _(No cloud infrastructure nodes mapped)_ | — | — | — | — | — |'}

## Edge-Derived Least-Privilege IAM Matrix

| Service Account | IAM Role | Inferred From Whiteboard |
| --- | --- | --- |
${iamRows.length > 0 ? iamRows.join('\n') : '| _(No workload service accounts inferred)_ | — | — |'}
`;
}

function generateDeploymentParamsYaml(
  scene: Scene,
  slug: string,
  opts: ImplementationOptions,
  apis: string[],
  serviceAccounts: ServiceAccountPlan[],
): string {
  const saYaml = serviceAccounts
    .map(
      (sa) =>
        `  - id: ${sa.accountId}\n    workload: "${sa.label}"\n    roles:\n${sa.roles.map((r) => `      - ${r.role}`).join('\n')}`,
    )
    .join('\n');

  return `# Machine-readable deployment contract for AI coding agents
architecture:
  title: "${(scene.title || 'Whiteboard Architecture').replace(/"/g, '\\"')}"
  slug: "${slug}"
  components: ${scene.nodes.length}
  connections: ${scene.edges.length}
  groups: ${scene.groups.length}

target:
  cloud: gcp
  project_id: "${opts.projectId}"
  region: "${opts.region}"
  environment: "${opts.environment}"
  iac_style: "${opts.iacStyle}"

guardrails:
  auto_apply_terraform: false
  require_human_plan_approval: true
  deletion_protection: ${opts.environment === 'prod'}
  max_cloud_run_instances: ${opts.environment === 'prod' ? 20 : 5}
  uniform_bucket_level_access: true
  private_database_ip_only: true

required_apis:
${apis.map((a) => `  - ${a}`).join('\n')}

service_accounts:
${saYaml || '  []'}
`;
}

function generateAgentPromptMd(
  scene: Scene,
  slug: string,
  opts: ImplementationOptions,
  readiness: ImplementationReadiness,
  mappings: ComponentMapping[],
): string {
  const warningsSection = readiness.warnings.length > 0
    ? `## Open Architecture Clarifications\n\nResolve or confirm these with the user before applying to GCP:\n\n${readiness.warnings.map((w) => `- ${w}`).join('\n')}\n`
    : `## Readiness\n\nAll baseline whiteboard readiness checks passed (${readiness.score}%).\n`;

  const agentCliSection = opts.includeAgentScaffold || readiness.hasAiWorkload
    ? `### Gen AI / ADK Alignment (\`google/agents-cli\`)\n- This architecture includes AI/Agent components (${mappings.filter((m) => m.isAi).map((m) => m.label).join(', ')}).\n- Follow [google/agents-cli](${AGENTS_CLI_URL}) (successor to \`agent-starter-pack\`) conventions for \`app/agent.py\`, OpenTelemetry Cloud Trace spans, and Vertex AI evaluation tests.\n- Optionally bootstrap or enhance the agent package with \`uvx google-agents-cli setup\`.\n`
    : '';

  return `# AI Coding Agent Implementation Brief — ${scene.title || slug}

You are implementing the Google Cloud architecture exported from **Voice Whiteboard Studio**.

## Source-of-Truth Files in This Repository

1. \`spec/architecture.md\` — Full architecture diagram (Mermaid), Low-Level Design (LLD), ADRs, and rollout plan.
2. \`spec/scene.json\` — Exact whiteboard node/edge/group topology.
3. \`spec/deployment-params.yaml\` — Target GCP project (\`${opts.projectId}\`), region (\`${opts.region}\`), environment (\`${opts.environment}\`), and IAM guardrails.
4. \`spec/reference-mapping.md\` — Official \`cloud-foundation-fabric\`, \`terraform-google-modules\`, and \`google/agents-cli\` mappings for every component.
5. \`infra/\` — Generated starter Terraform (\`iac_style = ${opts.iacStyle}\`) + alternative module examples in \`infra/alternatives/\`.
6. \`app/\` — Starter service scaffold + Dockerfile + OpenTelemetry health/query endpoints.

${warningsSection}
## Strict Execution Rules (Two-Phase Safe Loop)

### Phase 1 — Autonomous Build & Static Verification (NO live GCP mutations)
1. Read \`spec/architecture.md\`, \`spec/deployment-params.yaml\`, and \`spec/reference-mapping.md\`.
2. Ground any Terraform or GCP SDK refinements in official Google documentation (via Google Developer Knowledge MCP if available).
3. Refine \`infra/*.tf\` and \`app/\` to match every LLD invariant, SQL schema, retry/DLQ policy, and API route in \`spec/architecture.md\`.
4. Run offline validation until every check passes cleanly:
   \`\`\`bash
   terraform -chdir=infra fmt -check -recursive
   terraform -chdir=infra init -backend=false
   terraform -chdir=infra validate
   bash -n scripts/deploy.sh scripts/verify.sh
   python3 -m py_compile app/*.py
   \`\`\`
5. Generate a read-only execution plan (requires authenticated sandbox project):
   \`\`\`bash
   terraform -chdir=infra plan -var-file=terraform.tfvars -out=tfplan
   \`\`\`

### Phase 2 — Human Approval Gate (STOP BEFORE APPLY)
- **STOP and present the exact \`terraform plan\` summary** (resources to add/change/destroy, IAM bindings, and estimated monthly cost drivers) to the human reviewer.
- **NEVER run \`terraform apply -auto-approve\`** without explicit confirmation.
- After human approval and apply, run \`./scripts/verify.sh\` to validate health endpoints, IAM least-privilege boundaries, and observability traces.

${agentCliSection}`;
}

function generateAppFiles(scene: Scene, slug: string, opts: ImplementationOptions, mappings: ComponentMapping[]): BundleFile[] {
  const hasAi = opts.includeAgentScaffold || mappings.some((m) => m.isAi);
  const hasAlloy = mappings.some((m) => m.resourceKind === 'alloydb');
  const hasSql = mappings.some((m) => m.resourceKind === 'cloud_sql');
  const hasGcs = mappings.some((m) => m.resourceKind === 'gcs');
  const hasDocAi = mappings.some((m) => m.resourceKind === 'document_ai');
  const hasBq = mappings.some((m) => m.resourceKind === 'bigquery');

  const files: BundleFile[] = [];

  if (hasAi) {
    files.push({
      path: 'app/agent.py',
      language: 'python',
      category: 'app',
      description: 'ADK / Vertex AI Gemini agent definition following google/agents-cli conventions',
      content: `"""Root AI Agent definition aligned with google/agents-cli (ADK + Vertex AI).

Architecture: ${scene.title || slug}
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class AgentConfig:
    project_id: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLOUD_PROJECT", "${opts.projectId}"))
    location: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLOUD_LOCATION", "${opts.region}"))
    model: str = field(default_factory=lambda: os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"))
    use_vertexai: bool = field(default_factory=lambda: os.environ.get("GOOGLE_GENAI_USE_VERTEXAI", "TRUE").upper() == "TRUE")
${hasGcs ? '    gcs_bucket: str = field(default_factory=lambda: os.environ.get("GCS_BUCKET_NAME", ""))\n' : ''}${hasAlloy ? '    alloydb_host: str = field(default_factory=lambda: os.environ.get("ALLOYDB_HOST", ""))\n' : ''}${hasSql ? '    cloud_sql_host: str = field(default_factory=lambda: os.environ.get("CLOUD_SQL_HOST", ""))\n' : ''}${hasDocAi ? '    docai_processor: str = field(default_factory=lambda: os.environ.get("DOCAI_PROCESSOR_NAME", ""))\n' : ''}${hasBq ? '    bigquery_dataset: str = field(default_factory=lambda: os.environ.get("BIGQUERY_DATASET", ""))\n' : ''}

def retrieve_grounded_context(query: str, limit: int = 5) -> dict[str, Any]:
    """Tool hook: query the architecture's context store (AlloyDB pgvector / Cloud SQL / BigQuery).

    Replace the placeholder return with your parameterized SQL/pgvector retrieval query.
    """
    return {
        "query": query,
        "limit": limit,
        "source": "${hasAlloy ? 'alloydb-pgvector' : hasBq ? 'bigquery' : hasSql ? 'cloud-sql' : 'vertex-ai'}",
        "chunks": [],
    }


def build_adk_agent(config: AgentConfig | None = None) -> Any:
    """Constructs a Google ADK LlmAgent when google-adk is installed."""
    cfg = config or AgentConfig()
    from google.adk.agents import LlmAgent  # type: ignore[import-not-found]

    return LlmAgent(
        name="${toTfIdentifier(slug, 'whiteboard_agent')}",
        model=cfg.model,
        description="${(scene.title || 'Whiteboard Agent').replace(/"/g, '\\"')}",
        instruction=(
            "You are a production Google Cloud assistant. Always ground answers in "
            "retrieve_grounded_context before responding, and cite every source."
        ),
        tools=[retrieve_grounded_context],
    )
`,
    });
  }

  files.push({
    path: 'app/main.py',
    language: 'python',
    category: 'app',
    description: 'Cloud Run FastAPI service with /healthz probe, environment wiring & OpenTelemetry hook',
    content: `"""Cloud Run HTTP entrypoint for ${scene.title || slug}."""

from __future__ import annotations

import os
from typing import Any

from fastapi import FastAPI
from pydantic import BaseModel

${hasAi ? 'from app.agent import AgentConfig, retrieve_grounded_context\n' : ''}
app = FastAPI(
    title="${(scene.title || slug).replace(/"/g, '\\"')}",
    version="0.1.0",
)


class QueryRequest(BaseModel):
    prompt: str
    top_k: int = 5


@app.get("/healthz")
def healthz() -> dict[str, Any]:
    """Startup & liveness probe target configured in infra/services.tf."""
    return {
        "status": "ok",
        "service": os.environ.get("OTEL_SERVICE_NAME", "${slug}"),
        "environment": os.environ.get("ENVIRONMENT", "${opts.environment}"),
        "project": os.environ.get("GOOGLE_CLOUD_PROJECT", "${opts.projectId}"),
        "region": os.environ.get("GOOGLE_CLOUD_LOCATION", "${opts.region}"),
    }


@app.post("/v1/query")
def query_endpoint(req: QueryRequest) -> dict[str, Any]:
    """Primary application route — wire business logic & Vertex AI / DB calls here."""
${hasAi
    ? `    cfg = AgentConfig()
    context = retrieve_grounded_context(req.prompt, limit=req.top_k)
    return {
        "model": cfg.model,
        "use_vertexai": cfg.use_vertexai,
        "context": context,
        "status": "scaffold_ready",
    }`
    : `    return {
        "prompt": req.prompt,
        "environment": os.environ.get("ENVIRONMENT", "${opts.environment}"),
        "status": "scaffold_ready",
    }`}
`,
  });

  files.push({
    path: 'app/pyproject.toml',
    language: 'toml',
    category: 'app',
    description: 'Python project dependencies (FastAPI, Uvicorn, OpenTelemetry, Google GenAI / ADK)',
    content: `[project]
name = "${slug}"
version = "0.1.0"
description = "${(scene.title || 'Whiteboard Architecture Service').replace(/"/g, '\\"')}"
requires-python = ">=3.11"
dependencies = [
  "fastapi>=0.115.0",
  "uvicorn[standard]>=0.32.0",
  "pydantic>=2.9.0",
  "opentelemetry-api>=1.28.0",
  "opentelemetry-sdk>=1.28.0",
  "opentelemetry-exporter-gcp-trace>=1.8.0",${hasAi ? '\n  "google-adk>=1.0.0",\n  "google-genai>=1.0.0",' : ''}${hasAlloy || hasSql ? '\n  "psycopg[binary]>=3.2.0",' : ''}${hasGcs ? '\n  "google-cloud-storage>=2.18.0",' : ''}${hasDocAi ? '\n  "google-cloud-documentai>=3.0.0",' : ''}${hasBq ? '\n  "google-cloud-bigquery>=3.26.0",' : ''}
]

[project.optional-dependencies]
dev = ["pytest>=8.3.0", "httpx>=0.27.0"]
`,
  });

  files.push({
    path: 'app/Dockerfile',
    language: 'dockerfile',
    category: 'app',
    description: 'Non-root multi-stage Cloud Run container image',
    content: `FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \\
    PYTHONUNBUFFERED=1 \\
    PORT=8080

WORKDIR /workspace

RUN useradd --create-home --shell /bin/bash appuser
COPY app/pyproject.toml /workspace/app/pyproject.toml
RUN pip install --no-cache-dir --upgrade pip && \\
    pip install --no-cache-dir /workspace/app

COPY app /workspace/app
RUN chown -R appuser:appuser /workspace
USER appuser

EXPOSE 8080
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]
`,
  });

  return files;
}

function generateOpsFiles(
  scene: Scene,
  slug: string,
  opts: ImplementationOptions,
  serviceAccounts: ServiceAccountPlan[],
): BundleFile[] {
  const primaryCr = serviceAccounts[0] ? `${slug}-${toGcpSlug(serviceAccounts[0].nodeId, 'svc', 18)}-${opts.environment}` : `${slug}-svc-${opts.environment}`;
  const files: BundleFile[] = [
    {
      path: 'Makefile',
      language: 'makefile',
      category: 'ops',
      description: 'Standardized validation, plan, container build & verification targets (agent-starter-pack style)',
      content: `PROJECT_ID ?= ${opts.projectId}
REGION     ?= ${opts.region}
ENV        ?= ${opts.environment}

.PHONY: tf-fmt tf-validate tf-plan tf-apply build verify

tf-fmt:
\tterraform -chdir=infra fmt -check -recursive

tf-validate:
\tterraform -chdir=infra init -backend=false
\tterraform -chdir=infra validate

tf-plan:
\tterraform -chdir=infra init
\tterraform -chdir=infra plan -var="project_id=$(PROJECT_ID)" -var="region=$(REGION)" -var="environment=$(ENV)" -out=tfplan

tf-apply:
\t@echo "Review infra/tfplan carefully before confirming apply."
\tterraform -chdir=infra apply tfplan

build:
\t./scripts/deploy.sh build

verify:
\t./scripts/verify.sh
`,
    },
    {
      path: 'scripts/deploy.sh',
      language: 'bash',
      category: 'ops',
      description: 'Safe two-phase Terraform plan + gcloud Cloud Build image rollout helper',
      content: `#!/usr/bin/env bash
# Safe deployment helper for ${scene.title || slug}.
# Usage:
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh validate
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh plan
#   PROJECT_ID=<your-sandbox-project> ./scripts/deploy.sh build
set -euo pipefail

PROJECT_ID="\${PROJECT_ID:-${opts.projectId}}"
REGION="\${REGION:-${opts.region}}"
ENVIRONMENT="\${ENVIRONMENT:-${opts.environment}}"
REPO="${slug}-\${ENVIRONMENT}"
IMAGE="\${REGION}-docker.pkg.dev/\${PROJECT_ID}/\${REPO}/app:\$(git rev-parse --short HEAD 2>/dev/null || echo latest)"

case "\${1:-help}" in
  validate)
    terraform -chdir=infra fmt -check -recursive
    terraform -chdir=infra init -backend=false
    terraform -chdir=infra validate
    ;;
  plan)
    terraform -chdir=infra init
    terraform -chdir=infra plan \\
      -var="project_id=\${PROJECT_ID}" \\
      -var="region=\${REGION}" \\
      -var="environment=\${ENVIRONMENT}" \\
      -out=tfplan
    echo "Plan saved to infra/tfplan. Inspect carefully, then run: terraform -chdir=infra apply tfplan"
    ;;
  build)
    gcloud builds submit \\
      --project="\${PROJECT_ID}" \\
      --region="\${REGION}" \\
      --tag="\${IMAGE}" \\
      -f app/Dockerfile .
    echo "Built image: \${IMAGE}"
    echo "Pass -var=\"container_image=\${IMAGE}\" to terraform plan/apply."
    ;;
  *)
    echo "Usage: PROJECT_ID=<gcp-project> \$0 {validate|plan|build}"
    exit 1
    ;;
esac
`,
    },
    {
      path: 'scripts/verify.sh',
      language: 'bash',
      category: 'ops',
      description: 'Post-deploy read-only smoke test for Cloud Run healthz & IAM boundary checks',
      content: `#!/usr/bin/env bash
# Read-only post-deployment verification script for ${scene.title || slug}.
set -euo pipefail

PROJECT_ID="\${PROJECT_ID:-${opts.projectId}}"
REGION="\${REGION:-${opts.region}}"
SERVICE_NAME="\${SERVICE_NAME:-${primaryCr}}"

echo "1. Checking Cloud Run service status..."
URL="\$(gcloud run services describe "\${SERVICE_NAME}" \\
  --project="\${PROJECT_ID}" \\
  --region="\${REGION}" \\
  --format='value(status.url)')"
echo "   Service URL: \${URL}"

echo "2. Verifying authenticated /healthz endpoint (OIDC identity token)..."
TOKEN="\$(gcloud auth print-identity-token)"
curl --fail --silent --show-error \\
  -H "Authorization: Bearer \${TOKEN}" \\
  "\${URL}/healthz"
echo ""

echo "3. Checking unauthenticated access is rejected by default (expect HTTP 401/403)..."
HTTP_CODE="\$(curl --silent --output /dev/null --write-out '%{http_code}' "\${URL}/healthz")"
echo "   Unauthenticated HTTP status: \${HTTP_CODE}"
if [[ "\${HTTP_CODE}" == "200" ]]; then
  echo "   WARNING: Service allows unauthenticated access. Confirm allow_unauthenticated=true was intentional."
fi

echo "Verification complete."
`,
    },
  ];

  if (opts.includeCiCd) {
    files.push({
      path: '.github/workflows/terraform-plan.yml',
      language: 'yaml',
      category: 'ops',
      description: 'GitHub Actions PR guardrail: fmt + validate + plan via Workload Identity Federation (no auto-apply)',
      content: `name: Terraform Validate & Plan

on:
  pull_request:
    paths:
      - "infra/**"
      - "spec/**"

permissions:
  contents: read
  id-token: write
  pull-requests: write

jobs:
  validate:
    name: Offline Validate
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "~1.14"
      - name: Terraform Format Check
        run: terraform -chdir=infra fmt -check -recursive
      - name: Terraform Init (No Backend) & Validate
        run: |
          terraform -chdir=infra init -backend=false
          terraform -chdir=infra validate

  plan:
    name: Sandbox Plan (Read-Only)
    needs: validate
    if: vars.GCP_WORKLOAD_IDENTITY_PROVIDER != ''
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: google-github-actions/auth@v2
        with:
          workload_identity_provider: \${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}
          service_account: \${{ vars.GCP_TERRAFORM_PLAN_SA }}
      - uses: hashicorp/setup-terraform@v3
        with:
          terraform_version: "~1.14"
      - name: Terraform Plan
        run: |
          terraform -chdir=infra init
          terraform -chdir=infra plan -no-color \\
            -var="project_id=\${{ vars.GCP_PROJECT_ID }}" \\
            -var="region=${opts.region}" \\
            -var="environment=${opts.environment}"
`,
    });
  }

  return files;
}

function generateSetupGuideMd(
  scene: Scene,
  slug: string,
  opts: ImplementationOptions,
  apis: string[],
): string {
  return `# Step-by-Step GCP Sandbox Setup & Real-Time Infrastructure Logs — ${scene.title || slug}

This guide takes you from zero to a verified Google Cloud sandbox project with real-time infrastructure logs.

## Step 1 — Create an Isolated GCP Sandbox Project & Billing Budget

\`\`\`bash
# 1. Authenticate gcloud & Application Default Credentials (for Terraform)
gcloud auth login
gcloud auth application-default login

# 2. Create a dedicated sandbox project (never test against production!)
export PROJECT_ID="${opts.projectId}"
export REGION="${opts.region}"
gcloud projects create "$PROJECT_ID" --name="${(scene.title || slug).slice(0, 28)}"
gcloud config set project "$PROJECT_ID"
gcloud auth application-default set-quota-project "$PROJECT_ID"

# 3. Link your billing account (list billing accounts first)
gcloud billing accounts list
export BILLING_ACCOUNT_ID="<YOUR_BILLING_ACCOUNT_ID>"
gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING_ACCOUNT_ID"

# 4. Set a safety budget alert (e.g., $25/month) in Cloud Billing
# Console: https://console.cloud.google.com/billing/budgets
\`\`\`

## Step 2 — Create a GCS Bucket for Terraform Remote State

\`\`\`bash
gcloud services enable storage.googleapis.com serviceusage.googleapis.com --project="$PROJECT_ID"
gcloud storage buckets create "gs://\${PROJECT_ID}-tfstate" \\
  --project="$PROJECT_ID" \\
  --location="$REGION" \\
  --uniform-bucket-level-access
gcloud storage buckets update "gs://\${PROJECT_ID}-tfstate" --versioning
\`\`\`

Uncomment the \`backend "gcs"\` block in \`infra/versions.tf\` and set \`bucket = "\${PROJECT_ID}-tfstate"\`.

## Step 3 — Validate Offline & Preview Exact Cloud Changes (Zero Mutations)

\`\`\`bash
cp infra/terraform.tfvars.example infra/terraform.tfvars
# Update project_id in infra/terraform.tfvars if different from ${opts.projectId}

make tf-fmt
make tf-validate
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make tf-plan
\`\`\`

Review every resource to be created (${apis.length} APIs, least-privilege IAM service accounts, networking, data stores, compute).

## Step 4 — Watch Real-Time Infrastructure Logs While Applying

Open **two terminals** (or use the **Setup Wizard** tab inside Voice Whiteboard Studio):

**Terminal A — Stream live GCP Cloud Audit Logs (control-plane infrastructure events):**
\`\`\`bash
gcloud alpha logging tail 'logName:"cloudaudit.googleapis.com"' \\
  --project="$PROJECT_ID" \\
  --format="table(timestamp,protoPayload.authenticationInfo.principalEmail,protoPayload.serviceName,protoPayload.methodName,protoPayload.resourceName)"
\`\`\`
*(Or fetch recent audit entries anytime without alpha:)*
\`\`\`bash
gcloud logging read 'logName:"cloudaudit.googleapis.com"' \\
  --project="$PROJECT_ID" \\
  --limit=30 \\
  --format="table(timestamp,protoPayload.serviceName,protoPayload.methodName,protoPayload.resourceName)"
\`\`\`

**Terminal B — Apply the reviewed Terraform plan & build the app container:**
\`\`\`bash
# Human-approved apply from saved plan
make tf-apply

# Build & push your application container via Cloud Build
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make build

# Verify authenticated /healthz and IAM boundaries
PROJECT_ID="$PROJECT_ID" REGION="$REGION" make verify
\`\`\`

## Step 5 — Clean Sandbox Teardown (Optional)

\`\`\`bash
terraform -chdir=infra destroy -var="project_id=$PROJECT_ID" -var="region=$REGION" -var="environment=${opts.environment}"
\`\`\`
`;
}

function generateReadmeMd(
  scene: Scene,
  slug: string,
  opts: ImplementationOptions,
  readiness: ImplementationReadiness,
  mappings: ComponentMapping[],
): string {
  const mermaid = hasDiagram(scene) ? sceneToMermaid(scene) : '';
  return `# ${scene.title || slug} — Implementation Bundle

> Generated from **Voice Whiteboard Studio** · Target: \`${opts.projectId}\` (\`${opts.region}\`, \`${opts.environment}\`) · IaC style: \`${opts.iacStyle}\`

## Architecture Topology

${mermaid ? `\`\`\`mermaid\n${mermaid}\n\`\`\`\n` : '_Exported from Voice Whiteboard Studio._\n'}
## Combined Official Google Cloud References

- **Cloud Foundation Fabric**: [GoogleCloudPlatform/cloud-foundation-fabric](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric) (see \`spec/reference-mapping.md\` & \`infra/alternatives/cloud-foundation-fabric.tf.example\`)
- **Terraform Google Modules**: [Terraform Registry · Google Provider](https://registry.terraform.io/browse/modules?provider=google) (see \`infra/alternatives/terraform-google-modules.tf.example\`)
- **Google Agents CLI** (successor to \`agent-starter-pack\`): [google/agents-cli](${AGENTS_CLI_URL}) (\`app/agent.py\`, \`Makefile\`, OpenTelemetry tracing)

## Safe Quickstart (No Live Mutations Until Approved)

\`\`\`bash
# 1. Validate HCL formatting and provider schema offline
make tf-fmt
make tf-validate

# 2. Authenticate to an isolated GCP sandbox project
gcloud auth application-default login
cp infra/terraform.tfvars.example infra/terraform.tfvars
# Edit infra/terraform.tfvars with your sandbox project_id

# 3. Preview exact cloud changes (read-only)
PROJECT_ID=<your-sandbox-project> make tf-plan

# 4. After reviewing the plan diff, apply & verify
make tf-apply
PROJECT_ID=<your-sandbox-project> make verify
\`\`\`

## Hand Off to an AI Coding Agent

Open this folder in **Antigravity**, **Claude Code**, **Gemini CLI**, or **Codex** and paste \`AGENT_PROMPT.md\`.
Readiness score at export time: **${readiness.score}%** (${mappings.filter((m) => m.resourceKind !== 'actor' && m.resourceKind !== 'external').length} cloud components mapped).
`;
}

/**
 * Compiles a Voice Whiteboard Studio `Scene` into a complete, safe,
 * reference-grounded GCP implementation repository bundle.
 */
export function generateImplementationBundle(
  scene: Scene,
  partialOpts?: Partial<ImplementationOptions>,
): ImplementationBundle {
  const defaults = defaultImplementationOptions(scene);
  const opts: ImplementationOptions = { ...defaults, ...partialOpts };
  const slug = toGcpSlug(scene.title || 'whiteboard-app', 'whiteboard-app', 22);
  const mappings = mapSceneComponents(scene);
  const readiness = analyzeImplementationReadiness(scene, mappings);
  const serviceAccounts = deriveServiceAccounts(scene, mappings);

  const needsVpc = readiness.hasVpcGroup || readiness.hasPrivateData || mappings.some((m) => m.resourceKind === 'vpc');
  const needsPsa = mappings.some((m) => m.resourceKind === 'cloud_sql' || m.resourceKind === 'alloydb' || m.resourceKind === 'memorystore');
  const needsRandom = mappings.some((m) => m.resourceKind === 'alloydb');
  const needsBeta = mappings.some((m) => m.resourceKind === 'dataform');
  const includeSecret = mappings.some((m) => m.resourceKind === 'secret_manager' || m.resourceKind === 'cloud_sql' || m.resourceKind === 'alloydb');
  const hasWorkload = serviceAccounts.length > 0;
  const apis = buildApisList(mappings, needsVpc, includeSecret, hasWorkload);

  const architectureMd = bookToMarkdown(scene, { includeDiagram: true });
  const sceneJson = JSON.stringify({ format: 'voice-diagram-studio', version: 1, scene }, null, 2) + '\n';

  const tfvarsExample = [
    `project_id          = "${opts.projectId}"`,
    `region              = "${opts.region}"`,
    `environment         = "${opts.environment}"`,
    `name_prefix         = "${slug}"`,
    `deletion_protection = ${opts.environment === 'prod' ? 'true' : 'false'}`,
    ``,
  ].join('\n');

  const files: BundleFile[] = [
    {
      path: 'README.md',
      language: 'markdown',
      category: 'spec',
      description: 'Project overview, Mermaid topology, reference links & safe quickstart',
      content: generateReadmeMd(scene, slug, opts, readiness, mappings),
    },
    {
      path: 'AGENT_PROMPT.md',
      language: 'markdown',
      category: 'spec',
      description: 'Drop-in engineering brief & safety rules for AI coding agents',
      content: generateAgentPromptMd(scene, slug, opts, readiness, mappings),
    },
    {
      path: 'SETUP_GUIDE.md',
      language: 'markdown',
      category: 'spec',
      description: 'Step-by-step GCP sandbox setup, billing guardrails & real-time audit logs guide',
      content: generateSetupGuideMd(scene, slug, opts, apis),
    },
    {
      path: 'spec/architecture.md',
      language: 'markdown',
      category: 'spec',
      description: 'Exported Whiteboard Docs + Mermaid architecture diagram',
      content: architectureMd,
    },
    {
      path: 'spec/scene.json',
      language: 'json',
      category: 'spec',
      description: 'Deterministic Voice Whiteboard Studio scene graph (re-openable in Studio)',
      content: sceneJson,
    },
    {
      path: 'spec/deployment-params.yaml',
      language: 'yaml',
      category: 'spec',
      description: 'Machine-readable target project, guardrails, APIs & IAM matrix',
      content: generateDeploymentParamsYaml(scene, slug, opts, apis, serviceAccounts),
    },
    {
      path: 'spec/reference-mapping.md',
      language: 'markdown',
      category: 'spec',
      description: 'Component mapping to Cloud Foundation Fabric, Terraform Google Modules & Agents CLI',
      content: generateReferenceMappingMd(scene, mappings, serviceAccounts),
    },
    {
      path: 'infra/versions.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Terraform version, Google provider (~> 6.0) & GCS remote state template',
      content: generateVersionsTf(slug, needsRandom, needsBeta),
    },
    {
      path: 'infra/variables.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Validated Terraform input variables and cost/safety guardrails',
      content: generateVariablesTf(slug, opts, mappings, serviceAccounts),
    },
    {
      path: 'infra/apis.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Required Google Cloud Service Usage API activations',
      content: generateApisTf(apis),
    },
    {
      path: 'infra/iam.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Dedicated workload Service Accounts & edge-inferred least-privilege IAM roles',
      content: generateIamTf(serviceAccounts, opts.iacStyle),
    },
    {
      path: 'infra/network.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Private VPC, subnet, Private Service Access peering & Cloud Armor WAF',
      content: generateNetworkTf(mappings, needsVpc, needsPsa, opts.iacStyle),
    },
    {
      path: 'infra/data.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Databases (Cloud SQL / AlloyDB / Firestore), Redis, GCS, Pub/Sub (+ DLQ), BigQuery & Secrets',
      content: generateDataTf(mappings, opts, needsPsa, includeSecret),
    },
    {
      path: 'infra/services.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Artifact Registry, Cloud Run v2, GKE Autopilot, Workflows & Serverless NEG Load Balancer',
      content: generateServicesTf(mappings, serviceAccounts, opts, needsVpc),
    },
    {
      path: 'infra/outputs.tf',
      language: 'hcl',
      category: 'infra',
      description: 'Service URLs, Artifact Registry URI, Service Accounts & Private IPs',
      content: generateOutputsTf(mappings, serviceAccounts, opts, needsVpc),
    },
    {
      path: 'infra/terraform.tfvars.example',
      language: 'hcl',
      category: 'infra',
      description: 'Copy to terraform.tfvars for local sandbox plan/apply',
      content: tfvarsExample,
    },
    {
      path: 'infra/alternatives/cloud-foundation-fabric.tf.example',
      language: 'hcl',
      category: 'infra',
      description: 'Side-by-side GoogleCloudPlatform/cloud-foundation-fabric module equivalents',
      content: generateFabricAlternativeExample(mappings, serviceAccounts, needsVpc, needsPsa),
    },
    {
      path: 'infra/alternatives/terraform-google-modules.tf.example',
      language: 'hcl',
      category: 'infra',
      description: 'Side-by-side terraform-google-modules Registry module equivalents',
      content: generateRegistryAlternativeExample(mappings, needsVpc),
    },
    ...generateAppFiles(scene, slug, opts, mappings),
    ...generateOpsFiles(scene, slug, opts, serviceAccounts),
  ];

  return {
    slug,
    title: scene.title || 'Whiteboard Architecture',
    options: opts,
    readiness,
    mappings,
    serviceAccounts,
    apis,
    files,
  };
}

/** Packages an ImplementationBundle into a downloadable ZIP archive using JSZip. */
export async function bundleToZipBlob(bundle: ImplementationBundle): Promise<Blob> {
  const zip = new JSZip();
  const root = zip.folder(bundle.slug) ?? zip;
  for (const file of bundle.files) {
    root.file(file.path, file.content);
  }
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

export function bundleToZipUint8Array(bundle: ImplementationBundle): Promise<Uint8Array> {
  const zip = new JSZip();
  const root = zip.folder(bundle.slug) ?? zip;
  for (const file of bundle.files) {
    root.file(file.path, file.content);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
