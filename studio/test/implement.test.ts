import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { handleToolCall } from '../src/agent/dispatcher';
import { BLUEPRINT_CATALOG } from '../src/engine/catalog';
import { auditDataForArchitecture } from '../src/engine/dataArchitect';
import {
  analyzeImplementationReadiness,
  bundleToZipUint8Array,
  generateImplementationBundle,
  inferRegionFromScene,
  mapSceneComponents,
} from '../src/engine/implement';
import { buildScene } from '../src/engine/ops';
import { DiagramStore } from '../src/engine/store';
import { Workspace } from '../src/engine/workspace';
import {
  InfraRunnerError,
  parseTerraformPlanSummary,
  validateBillingAccountId,
  validateProjectId,
  validateRegion,
  validateSlug,
  writeSandboxWorkspace,
} from '../server/gcpInfraRunner';
import type { TableSchemaInfo } from '../src/data/sqlEngine';

function blueprintScene(id: string) {
  const bp = BLUEPRINT_CATALOG.find((b) => b.id === id);
  if (!bp) throw new Error(`Blueprint ${id} not found`);
  return buildScene(bp.diagram, 1).scene;
}

describe('Whiteboard-to-Implementation compiler & GCP reference mapping', () => {
  it('maps Enterprise RAG & Document AI blueprint to Cloud Foundation Fabric, Terraform Google Modules & Agents CLI', () => {
    const scene = blueprintScene('genai-rag-document-ai');
    const bundle = generateImplementationBundle(scene, {
      projectId: 'rag-sandbox-dev',
      region: 'europe-west4',
      environment: 'dev',
      iacStyle: 'native',
    });

    expect(bundle.readiness.hasAiWorkload).toBe(true);
    expect(bundle.readiness.hasPrivateData).toBe(true);
    expect(bundle.readiness.recommendedIac).toBe('terraform');
    expect(bundle.readiness.detectedEcosystems).toEqual(
      expect.arrayContaining(['cloud-foundation-fabric', 'terraform-google-modules', 'agents-cli']),
    );

    // Exact verified GCP APIs
    expect(bundle.apis).toEqual(
      expect.arrayContaining([
        'run.googleapis.com',
        'alloydb.googleapis.com',
        'aiplatform.googleapis.com',
        'documentai.googleapis.com',
        'storage.googleapis.com',
        'servicenetworking.googleapis.com',
        'secretmanager.googleapis.com',
      ]),
    );

    // Edge-inferred least-privilege IAM roles on the Cloud Run RAG API service account
    const ragSa = bundle.serviceAccounts.find((s) => s.nodeId === 'app');
    expect(ragSa).toBeDefined();
    const roleNames = ragSa!.roles.map((r) => r.role);
    expect(roleNames).toEqual(
      expect.arrayContaining([
        'roles/alloydb.client',
        'roles/aiplatform.user',
        'roles/storage.objectUser',
        'roles/documentai.apiUser',
        'roles/secretmanager.secretAccessor',
        'roles/cloudtrace.agent',
      ]),
    );

    // Verified reference URLs in spec/reference-mapping.md
    const refMd = bundle.files.find((f) => f.path === 'spec/reference-mapping.md')?.content ?? '';
    expect(refMd).toContain('github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/cloud-run-v2');
    expect(refMd).toContain('github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/alloydb');
    expect(refMd).toContain('github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/gcs');
    expect(refMd).toContain('registry.terraform.io/modules/GoogleCloudPlatform/cloud-run/google');
    expect(refMd).toContain('github.com/google/agents-cli');

    // Document AI region defaults to "eu" for European regions
    const dataTf = bundle.files.find((f) => f.path === 'infra/data.tf')?.content ?? '';
    expect(dataTf).toContain('location     = "eu"');
    expect(dataTf).toContain('scann.enable_index_scan');

    // ADK agent scaffold + CI workflow + safe AGENT_PROMPT.md included
    const paths = bundle.files.map((f) => f.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'README.md',
        'AGENT_PROMPT.md',
        'spec/architecture.md',
        'spec/scene.json',
        'spec/deployment-params.yaml',
        'spec/reference-mapping.md',
        'infra/versions.tf',
        'infra/variables.tf',
        'infra/apis.tf',
        'infra/iam.tf',
        'infra/network.tf',
        'infra/data.tf',
        'infra/services.tf',
        'infra/outputs.tf',
        'infra/alternatives/cloud-foundation-fabric.tf.example',
        'infra/alternatives/terraform-google-modules.tf.example',
        'app/agent.py',
        'app/main.py',
        'app/Dockerfile',
        'app/pyproject.toml',
        'Makefile',
        'scripts/deploy.sh',
        'scripts/verify.sh',
        '.github/workflows/terraform-plan.yml',
      ]),
    );
  });

  it('infers region from Three-Tier Web App blueprint and wires Cloud Armor + Serverless NEG + Cloud SQL + Redis', () => {
    const scene = blueprintScene('gcp-three-tier');
    expect(inferRegionFromScene(scene)).toBe('us-central1');

    const bundle = generateImplementationBundle(scene);
    expect(bundle.readiness.score).toBe(100);
    expect(bundle.readiness.hasAiWorkload).toBe(false);

    const networkTf = bundle.files.find((f) => f.path === 'infra/network.tf')?.content ?? '';
    const dataTf = bundle.files.find((f) => f.path === 'infra/data.tf')?.content ?? '';
    const servicesTf = bundle.files.find((f) => f.path === 'infra/services.tf')?.content ?? '';
    expect(networkTf).toContain('resource "google_compute_security_policy" "edge_waf"');
    expect(dataTf).toContain('resource "google_sql_database_instance"');
    expect(dataTf).toContain('resource "google_redis_instance"');
    expect(servicesTf).toContain('resource "google_compute_region_network_endpoint_group" "serverless_neg"');
    expect(servicesTf).toContain('security_policy       = google_compute_security_policy.edge_waf.id');
  });

  it('supports Cloud Foundation Fabric and Terraform Google Modules styles', () => {
    const scene = blueprintScene('gcp-three-tier');

    const fabricBundle = generateImplementationBundle(scene, { iacStyle: 'fabric' });
    const fabricNet = fabricBundle.files.find((f) => f.path === 'infra/network.tf')?.content ?? '';
    const fabricIam = fabricBundle.files.find((f) => f.path === 'infra/iam.tf')?.content ?? '';
    expect(fabricNet).toContain('github.com/GoogleCloudPlatform/cloud-foundation-fabric//modules/net-vpc');
    expect(fabricIam).toContain('github.com/GoogleCloudPlatform/cloud-foundation-fabric//modules/iam-service-account');

    const regBundle = generateImplementationBundle(scene, { iacStyle: 'registry' });
    const regNet = regBundle.files.find((f) => f.path === 'infra/network.tf')?.content ?? '';
    expect(regNet).toContain('source       = "terraform-google-modules/network/google"');
  });

  it('recommends gcloud for tiny 1-service diagrams and flags missing tech/docs in readiness', () => {
    const tiny = buildScene({
      diagram_type: 'architecture',
      title: 'Tiny Webhook',
      nodes: [
        { id: 'client', label: 'Client', kind: 'user' },
        { id: 'hook', label: 'Webhook', kind: 'service' },
      ],
      edges: [{ from: 'client', to: 'hook' }],
    }, 1).scene;

    const mappings = mapSceneComponents(tiny);
    const readiness = analyzeImplementationReadiness(tiny, mappings);
    expect(readiness.recommendedIac).toBe('gcloud');
    expect(readiness.warnings.some((w) => w.includes('has no technology set'))).toBe(true);
    expect(readiness.warnings.some((w) => w.includes('No Docs chapters attached'))).toBe(true);
  });

  it('packages a valid ZIP archive containing all generated files under the project slug', async () => {
    const scene = blueprintScene('genai-rag-document-ai');
    const bundle = generateImplementationBundle(scene);
    const bytes = await bundleToZipUint8Array(bundle);
    const zip = await JSZip.loadAsync(bytes);

    expect(zip.file(`${bundle.slug}/AGENT_PROMPT.md`)).not.toBeNull();
    expect(zip.file(`${bundle.slug}/infra/services.tf`)).not.toBeNull();
    expect(zip.file(`${bundle.slug}/spec/scene.json`)).not.toBeNull();
    expect(zip.file(`${bundle.slug}/app/agent.py`)).not.toBeNull();

    const sceneText = await zip.file(`${bundle.slug}/spec/scene.json`)!.async('string');
    const parsed = JSON.parse(sceneText);
    expect(parsed.format).toBe('voice-diagram-studio');
    expect(parsed.scene.nodes.length).toBe(scene.nodes.length);
  });

  it('exposes prepare_implementation voice tool safely and opens the UI dialog', async () => {
    const ws = new Workspace();
    const emptyRes = await handleToolCall('prepare_implementation', {}, { workspace: ws, source: 'voice' });
    expect(emptyRes.ok).toBe(false);

    const scene = blueprintScene('genai-rag-document-ai');
    const store = new DiagramStore(scene);
    const openImplement = vi.fn();
    const okRes = await handleToolCall(
      'prepare_implementation',
      { project_id: 'voice-test-dev', region: 'europe-west4', iac_style: 'fabric' },
      { store, source: 'voice', studio: { openImplement } },
    );

    expect(okRes.ok).toBe(true);
    expect(openImplement).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'voice-test-dev',
        region: 'europe-west4',
        iacStyle: 'fabric',
      }),
    );
    expect(Array.isArray(okRes.files)).toBe(true);
    expect((okRes.files as string[]).includes('AGENT_PROMPT.md')).toBe(true);
    expect((okRes.files as string[]).includes('SETUP_GUIDE.md')).toBe(true);
  });

  it('audits attached data for PII, missing RAG corpus, missing streaming feeds, and reuses existing GCP infra', () => {
    const tables: TableSchemaInfo[] = [
      {
        name: 'customers_batch',
        source: 'bigquery:analytics-prod',
        dataset: 'crm',
        datasetLabel: 'crm',
        description: 'Daily customer snapshot',
        rowCount: 120_000,
        columns: [
          { name: 'customer_id', type: 'STRING' },
          { name: 'email', type: 'STRING' },
          { name: 'phone', type: 'STRING' },
          { name: 'arr_usd', type: 'FLOAT64' },
        ],
      },
    ];

    const audit = auditDataForArchitecture({
      tables,
      goal: 'Real-time customer support RAG assistant with fraud alerts',
      gcpInventory: [
        {
          assetType: 'bigquery.googleapis.com/Dataset',
          name: '//bigquery.googleapis.com/projects/analytics-prod/datasets/crm',
          displayName: 'crm',
          location: 'europe-west4',
          category: 'data',
          gcpProduct: 'BigQuery',
        },
      ],
    });

    const gapCategories = audit.gaps.map((g) => g.category);
    expect(gapCategories).toEqual(
      expect.arrayContaining(['privacy_pii', 'missing_data', 'streaming_freshness', 'infra_reuse']),
    );
    const techs = audit.recommendedServices.map((s) => s.tech);
    expect(techs).toEqual(
      expect.arrayContaining(['Cloud Run', 'Pub/Sub', 'BigQuery', 'AlloyDB (pgvector)', 'Gemini on Vertex AI', 'Cloud DLP']),
    );
    const bqRec = audit.recommendedServices.find((s) => s.tech === 'BigQuery');
    expect(bqRec?.existingAsset).toBe('crm');
    expect(audit.suggestedDiagram.blocks?.some((b) => b.id === 'data_gaps')).toBe(true);
  });

  it('dispatches audit_data_for_architecture and inspect_gcp_inventory tools cleanly', async () => {
    const ws = new Workspace();
    const mockInfra = {
      bootstrapInfo: vi.fn(),
      inventory: vi.fn().mockResolvedValue({
        projectId: 'my-sandbox-dev',
        source: 'cloud-asset-api' as const,
        assets: [
          {
            assetType: 'run.googleapis.com/Service',
            name: '//run.googleapis.com/projects/my-sandbox-dev/locations/europe-west4/services/existing-api',
            displayName: 'existing-api',
            location: 'europe-west4',
            category: 'compute' as const,
            gcpProduct: 'Cloud Run',
          },
        ],
      }),
      auditLogs: vi.fn(),
      streamRun: vi.fn(),
    };

    const invRes = await handleToolCall(
      'inspect_gcp_inventory',
      { project_id: 'my-sandbox-dev' },
      { workspace: ws, source: 'voice', gcpInfra: mockInfra },
    );
    expect(invRes.ok).toBe(true);
    expect(invRes.asset_count).toBe(1);

    const auditRes = await handleToolCall(
      'audit_data_for_architecture',
      { goal: 'RAG knowledge assistant', project_id: 'my-sandbox-dev', draw_diagram: true },
      { workspace: ws, source: 'voice', gcpInfra: mockInfra },
    );
    expect(auditRes.ok).toBe(true);
    expect(ws.store.scene.nodes.length).toBeGreaterThan(3);
    expect(ws.store.scene.blocks.some((b) => b.id === 'data_inventory')).toBe(true);
  });

  it('enforces strict input validation and path traversal safety on gcpInfraRunner', () => {
    expect(validateProjectId('enterprise-rag-dev')).toBe('enterprise-rag-dev');
    expect(() => validateProjectId('bad;rm -rf /')).toThrow(InfraRunnerError);
    expect(validateRegion('europe-west4')).toBe('europe-west4');
    expect(() => validateRegion('us-central1;echo')).toThrow(InfraRunnerError);
    expect(validateSlug('my-rag-app')).toBe('my-rag-app');
    expect(() => validateSlug('../escape')).toThrow(InfraRunnerError);
    expect(validateBillingAccountId('billingAccounts/01AB23-45CD67-89EF01')).toBe('01AB23-45CD67-89EF01');
    expect(() => validateBillingAccountId('invalid;cmd')).toThrow(InfraRunnerError);
    expect(parseTerraformPlanSummary(['Plan: 14 to add, 1 to change, 0 to destroy.'])).toEqual({
      add: 14,
      change: 1,
      destroy: 0,
      summary: '+14 to add · ~1 to change · -0 to destroy',
    });
    expect(() =>
      writeSandboxWorkspace('/tmp/fake-root', 'ok-slug', [{ path: '../../etc/passwd', content: 'x' }]),
    ).toThrow(InfraRunnerError);
  });

  it('launches the 6-step discovery-first Setup Wizard via run_setup_wizard voice tool', async () => {
    const ws = new Workspace();
    const openImplement = vi.fn();
    const res = await handleToolCall(
      'run_setup_wizard',
      { project_id: 'my-wizard-dev', region: 'europe-west4', goal: 'Enterprise RAG assistant', auto_run: true },
      { workspace: ws, source: 'voice', studio: { openImplement } },
    );
    expect(res.ok).toBe(true);
    expect(res.steps).toEqual([
      '1. GCP Project & Auth',
      '2. Data & Live Infra Discovery',
      '3. Architecture & Docs',
      '4. Validate Terraform & App',
      '5. Read-Only Plan',
      '6. Approve Apply & Live Logs',
    ]);
    expect(openImplement).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'my-wizard-dev',
        region: 'europe-west4',
        goal: 'Enterprise RAG assistant',
        tab: 'wizard',
        autoRun: true,
      }),
    );
  });

  it('generates valid HCL for extended GCP services (Cloud Tasks, Dataform, Dataplex, Cloud DLP, Bigtable, CDN)', () => {
    const scene = buildScene({
      diagram_type: 'architecture',
      title: 'Extended Data & Governance Platform',
      nodes: [
        { id: 'api', label: 'API', kind: 'service', tech: 'Cloud Run', provider: 'gcp' },
        { id: 'tasks', label: 'Jobs', kind: 'queue', tech: 'Cloud Tasks', provider: 'gcp' },
        { id: 'dlp', label: 'PII Guard', kind: 'security', tech: 'Cloud DLP', provider: 'gcp' },
        { id: 'df', label: 'Transforms', kind: 'analytics', tech: 'Dataform', provider: 'gcp' },
        { id: 'dp', label: 'Lake', kind: 'analytics', tech: 'Dataplex', provider: 'gcp' },
        { id: 'bt', label: 'Metrics DB', kind: 'database', tech: 'Cloud Bigtable', provider: 'gcp' },
      ],
      edges: [
        { from: 'api', to: 'tasks', label: 'enqueue' },
        { from: 'api', to: 'dlp', label: 'scan PII' },
        { from: 'api', to: 'bt', label: 'read/write' },
      ],
    }, 1).scene;

    const bundle = generateImplementationBundle(scene);
    const dataTf = bundle.files.find((f) => f.path === 'infra/data.tf')?.content ?? '';
    const versionsTf = bundle.files.find((f) => f.path === 'infra/versions.tf')?.content ?? '';
    expect(versionsTf).toContain('google-beta');
    expect(dataTf).toContain('google_cloud_tasks_queue');
    expect(dataTf).toContain('google_data_loss_prevention_inspect_template');
    expect(dataTf).toContain('google_dataform_repository');
    expect(dataTf).toContain('google_dataplex_lake');
    expect(dataTf).toContain('google_bigtable_instance');
  });
});
