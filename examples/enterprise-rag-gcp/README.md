# Enterprise RAG & Document Processing — Implementation Bundle

> Generated from **Voice Whiteboard Studio** · Target: `enterprise-rag-sandbox-dev` (`europe-west4`, `dev`) · IaC style: `native`

## Architecture Topology

```mermaid
flowchart LR
  subgraph g_gcp["Google Cloud"]
    subgraph g_vpc["Application & Data VPC"]
      n_app["RAG Assistant API<br/><i>Cloud Run</i>"]
      n_alloydb[("Vector Store<br/><i>AlloyDB (pgvector)</i>")]
    end
    n_gemini["LLM Grounding<br/><i>Gemini on Vertex AI</i>"]
    n_gcs["Raw Documents<br/><i>Cloud Storage</i>"]
    n_docai["Document Parser<br/><i>Document AI</i>"]
  end
  n_user(["Enterprise Users"])
  n_user -->|"HTTPS"| n_app
  n_app -->|"vector search"| n_alloydb
  n_app -->|"grounded prompt"| n_gemini
  n_gcs -.->|"PDFs"| n_docai
  n_docai -.->|"embeddings"| n_alloydb
```

## Combined Official Google Cloud References

- **Cloud Foundation Fabric**: [GoogleCloudPlatform/cloud-foundation-fabric](https://github.com/GoogleCloudPlatform/cloud-foundation-fabric) (see `spec/reference-mapping.md` & `infra/alternatives/cloud-foundation-fabric.tf.example`)
- **Terraform Google Modules**: [Terraform Registry · Google Provider](https://registry.terraform.io/browse/modules?provider=google) (see `infra/alternatives/terraform-google-modules.tf.example`)
- **Google Agents CLI** (successor to `agent-starter-pack`): [google/agents-cli](https://github.com/google/agents-cli) (`app/agent.py`, `Makefile`, OpenTelemetry tracing)

## Safe Quickstart (No Live Mutations Until Approved)

```bash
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
```

## Hand Off to an AI Coding Agent

Open this folder in **Antigravity**, **Claude Code**, **Gemini CLI**, or **Codex** and paste `AGENT_PROMPT.md`.
Readiness score at export time: **100%** (5 cloud components mapped).
