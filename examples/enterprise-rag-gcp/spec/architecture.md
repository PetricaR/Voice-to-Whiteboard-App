# Enterprise RAG & Document Processing

_Gen AI Technical Blueprint · Cloud Foundation Fabric + Terraform Google Modules + Agents CLI_

1. Architecture Overview & System Topology
2. Low-Level Design — AlloyDB pgvector & ScaNN Retrieval
3. Rollout & Verification Checklist

## 1. Architecture Overview & System Topology

This production **Enterprise RAG & Document Processing** architecture isolates private vector retrieval inside a dedicated Google Cloud VPC while grounding Gemini responses strictly in parsed enterprise documents.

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

_Enterprise RAG & Document Processing — Full System Architecture_

### Quality goals
- **Availability:** 99.9% monthly SLO for the RAG Assistant API (_Assumption_)
- **P95 grounded query latency:** < 2.5 s including AlloyDB ScaNN vector search + Gemini generation (_Assumption_)
- **Isolation:** Zero public IP on AlloyDB; uniform bucket-level access + enforced public access prevention on Cloud Storage; least-privilege dedicated service account.

### Topology and trust boundaries
- **Compute & Data VPC:** `RAG Assistant API` (Cloud Run v2) attaches directly to the private app subnet (`PRIVATE_RANGES_ONLY`) to reach `Vector Store` (AlloyDB for PostgreSQL) over Private Service Access.
- **Managed Google APIs:** `LLM Grounding` (Gemini on Vertex AI), `Document Parser` (Document AI), and `Raw Documents` (Cloud Storage) are invoked over Private Google Access using Workload/Service Account OIDC credentials.

## 2. Low-Level Design — AlloyDB pgvector & ScaNN Retrieval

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
  classDef focus stroke:#1a73e8,stroke-width:3px;
  class n_app,n_alloydb,n_docai,n_gcs focus;
```

_Ingestion & Vector Retrieval Subsystem_

### Low-Level Design
- Enable `vector` and `alloydb_scann` extensions in AlloyDB (`scann.enable_index_scan = on` configured via Terraform `database_flags`).
- Partition or filter every vector lookup by `tenant_id` using Row-Level Security (`USING` and `WITH CHECK`) and transaction-scoped `SET LOCAL app.tenant_id` so connection pooling never leaks cross-tenant context.
- Store document chunk SHA-256 hashes with a `UNIQUE (tenant_id, doc_id, chunk_index)` constraint for idempotent Document AI re-ingestion.

> [!WARNING] Never use session-level `SET` for tenant context behind connection pooling; always bind `SET LOCAL` inside an explicit transaction block.

### Implementation Guidelines
See `app/schema.sql` for the complete AlloyDB DDL, ScaNN cosine index, and RLS policies.

## 3. Rollout & Verification Checklist

1. **Stage 1 — Static & Plan Validation:** Run `make tf-fmt && make tf-validate`, then `PROJECT_ID=<sandbox> make tf-plan` and review every resource diff.
2. **Stage 2 — Apply & Schema Bootstrap:** After human approval of `infra/tfplan`, run `make tf-apply` and apply `app/schema.sql` to AlloyDB.
3. **Stage 3 — Image Build & Smoke Verification:** Run `make build`, update `container_image`, and execute `make verify` to confirm authenticated `/healthz` returns HTTP 200 and unauthenticated access returns HTTP 401/403.
