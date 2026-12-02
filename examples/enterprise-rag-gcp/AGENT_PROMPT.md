# AI Coding Agent Implementation Brief — Enterprise RAG & Document Processing

You are implementing the Google Cloud architecture exported from **Voice Whiteboard Studio**.

## Source-of-Truth Files in This Repository

1. `spec/architecture.md` — Full architecture diagram (Mermaid), Low-Level Design (LLD), ADRs, and rollout plan.
2. `spec/scene.json` — Exact whiteboard node/edge/group topology.
3. `spec/deployment-params.yaml` — Target GCP project (`enterprise-rag-sandbox-dev`), region (`europe-west4`), environment (`dev`), and IAM guardrails.
4. `spec/reference-mapping.md` — Official `cloud-foundation-fabric`, `terraform-google-modules`, and `google/agents-cli` mappings for every component.
5. `infra/` — Generated starter Terraform (`iac_style = native`) + alternative module examples in `infra/alternatives/`.
6. `app/` — Starter service scaffold + Dockerfile + OpenTelemetry health/query endpoints.

## Readiness

All baseline whiteboard readiness checks passed (100%).

## Strict Execution Rules (Two-Phase Safe Loop)

### Phase 1 — Autonomous Build & Static Verification (NO live GCP mutations)
1. Read `spec/architecture.md`, `spec/deployment-params.yaml`, and `spec/reference-mapping.md`.
2. Ground any Terraform or GCP SDK refinements in official Google documentation (via Google Developer Knowledge MCP if available).
3. Refine `infra/*.tf` and `app/` to match every LLD invariant, SQL schema, retry/DLQ policy, and API route in `spec/architecture.md`.
4. Run offline validation until every check passes cleanly:
   ```bash
   terraform -chdir=infra fmt -check -recursive
   terraform -chdir=infra init -backend=false
   terraform -chdir=infra validate
   bash -n scripts/deploy.sh scripts/verify.sh
   python3 -m py_compile app/*.py
   ```
5. Generate a read-only execution plan (requires authenticated sandbox project):
   ```bash
   terraform -chdir=infra plan -var-file=terraform.tfvars -out=tfplan
   ```

### Phase 2 — Human Approval Gate (STOP BEFORE APPLY)
- **STOP and present the exact `terraform plan` summary** (resources to add/change/destroy, IAM bindings, and estimated monthly cost drivers) to the human reviewer.
- **NEVER run `terraform apply -auto-approve`** without explicit confirmation.
- After human approval and apply, run `./scripts/verify.sh` to validate health endpoints, IAM least-privilege boundaries, and observability traces.

### Gen AI / ADK Alignment (`google/agents-cli`)
- This architecture includes AI/Agent components (LLM Grounding, Document Parser).
- Follow [google/agents-cli](https://github.com/google/agents-cli) (successor to `agent-starter-pack`) conventions for `app/agent.py`, OpenTelemetry Cloud Trace spans, and Vertex AI evaluation tests.
- Optionally bootstrap or enhance the agent package with `uvx google-agents-cli setup`.
