"""Cloud Run HTTP entrypoint for Enterprise RAG & Document Processing."""

from __future__ import annotations

import os
from typing import Any

from fastapi import FastAPI
from pydantic import BaseModel

from app.agent import AgentConfig, retrieve_grounded_context

app = FastAPI(
    title="Enterprise RAG & Document Processing",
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
        "service": os.environ.get("OTEL_SERVICE_NAME", "enterprise-rag-documen"),
        "environment": os.environ.get("ENVIRONMENT", "dev"),
        "project": os.environ.get("GOOGLE_CLOUD_PROJECT", "enterprise-rag-sandbox-dev"),
        "region": os.environ.get("GOOGLE_CLOUD_LOCATION", "europe-west4"),
    }


@app.post("/v1/query")
def query_endpoint(req: QueryRequest) -> dict[str, Any]:
    """Primary application route — wire business logic & Vertex AI / DB calls here."""
    cfg = AgentConfig()
    context = retrieve_grounded_context(req.prompt, limit=req.top_k)
    return {
        "model": cfg.model,
        "use_vertexai": cfg.use_vertexai,
        "context": context,
        "status": "scaffold_ready",
    }
