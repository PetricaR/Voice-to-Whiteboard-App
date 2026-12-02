# Official Google Cloud Reference Mapping — Enterprise RAG & Document Processing

This implementation bundle combines patterns from three official Google Cloud reference ecosystems:

1. **Cloud Foundation Fabric** ([GoogleCloudPlatform/cloud-foundation-fabric](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric)) — lean, composable GCP Terraform modules and FAST landing zone patterns.
2. **Terraform Google Modules** ([Terraform Registry · Google Provider](https://registry.terraform.io/browse/modules?provider=google)) — HashiCorp-verified modules under `terraform-google-modules` and `GoogleCloudPlatform`.
3. **Google Agents CLI** ([google/agents-cli](https://github.com/google/agents-cli), successor to [GoogleCloudPlatform/agent-starter-pack](https://github.com/GoogleCloudPlatform/agent-starter-pack)) — production ADK agent code, evaluation harnesses, CI/CD, and OpenTelemetry Cloud Trace observability.

## Component → Reference Module Matrix

| Whiteboard Component | Technology | Required GCP APIs | Cloud Foundation Fabric | Terraform Google Modules | Agents CLI / ADK |
| --- | --- | --- | --- | --- | --- |
| **RAG Assistant API** | Cloud Run | `run.googleapis.com`, `artifactregistry.googleapis.com`, `cloudbuild.googleapis.com` | [modules/cloud-run-v2](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/cloud-run-v2) | [GoogleCloudPlatform/cloud-run/google//modules/v2](https://registry.terraform.io/modules/GoogleCloudPlatform/cloud-run/google/latest) | — |
| **LLM Grounding** | Gemini on Vertex AI | `aiplatform.googleapis.com`, `cloudtrace.googleapis.com`, `logging.googleapis.com` | [modules/ai-applications](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/ai-applications) | — | [google/agents-cli (ADK + Gemini)](https://github.com/google/agents-cli) |
| **Vector Store** | AlloyDB (pgvector) | `alloydb.googleapis.com`, `servicenetworking.googleapis.com`, `compute.googleapis.com` | [modules/alloydb](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/alloydb) | [GoogleCloudPlatform/alloy-db/google](https://registry.terraform.io/modules/GoogleCloudPlatform/alloy-db/google/latest) | — |
| **Raw Documents** | Cloud Storage | `storage.googleapis.com` | [modules/gcs](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric/tree/master/modules/gcs) | [terraform-google-modules/cloud-storage/google](https://registry.terraform.io/modules/terraform-google-modules/cloud-storage/google/latest) | — |
| **Document Parser** | Document AI | `documentai.googleapis.com`, `storage.googleapis.com` | — | — | [google/agents-cli (RAG Ingestion Pipeline)](https://github.com/google/agents-cli) |

## Edge-Derived Least-Privilege IAM Matrix

| Service Account | IAM Role | Inferred From Whiteboard |
| --- | --- | --- |
| `app-sa` (RAG Assistant API) | `roles/logging.logWriter` | Emit structured logs to Cloud Logging |
| `app-sa` (RAG Assistant API) | `roles/monitoring.metricWriter` | Write workload metrics to Cloud Monitoring |
| `app-sa` (RAG Assistant API) | `roles/cloudtrace.agent` | Export OpenTelemetry spans to Cloud Trace |
| `app-sa` (RAG Assistant API) | `roles/alloydb.client` | Connect to AlloyDB (Vector Store) |
| `app-sa` (RAG Assistant API) | `roles/aiplatform.user` | Invoke Vertex AI / Gemini (LLM Grounding) |
| `app-sa` (RAG Assistant API) | `roles/secretmanager.secretAccessor` | Read runtime secrets from Secret Manager |
| `app-sa` (RAG Assistant API) | `roles/storage.objectUser` | Read/write Cloud Storage (Raw Documents) |
| `app-sa` (RAG Assistant API) | `roles/documentai.apiUser` | Call Document AI processor (Document Parser) |
