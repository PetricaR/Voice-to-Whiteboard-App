-- AlloyDB for PostgreSQL schema for Enterprise RAG & Document Processing
-- Matches the Low-Level Design in spec/architecture.md and infra/data.tf
-- (scann.enable_index_scan = "on").

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS alloydb_scann;

CREATE TABLE IF NOT EXISTS document_chunks (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   TEXT        NOT NULL,
  doc_id      TEXT        NOT NULL,
  chunk_index INTEGER     NOT NULL,
  source_uri  TEXT        NOT NULL,
  content     TEXT        NOT NULL,
  content_sha TEXT        NOT NULL,
  embedding   VECTOR(768) NOT NULL,
  metadata    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_document_chunks_idempotent UNIQUE (tenant_id, doc_id, chunk_index)
);

-- High-recall ScaNN cosine similarity index for AlloyDB pgvector
CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding_scann
  ON document_chunks
  USING scann (embedding cosine)
  WITH (num_leaves = 64);

CREATE INDEX IF NOT EXISTS idx_document_chunks_tenant_doc
  ON document_chunks (tenant_id, doc_id);

-- Strict tenant isolation via Row-Level Security.
-- IMPORTANT: Application handlers MUST execute `SET LOCAL app.tenant_id = $1`
-- inside an explicit transaction block (never session-level SET with pooling).
ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_chunks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON document_chunks;
CREATE POLICY tenant_isolation_policy
  ON document_chunks
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
