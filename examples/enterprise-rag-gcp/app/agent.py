"""Root AI Agent definition aligned with google/agents-cli (ADK + Vertex AI).

Architecture: Enterprise RAG & Document Processing
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class AgentConfig:
    project_id: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLOUD_PROJECT", "enterprise-rag-sandbox-dev"))
    location: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLOUD_LOCATION", "europe-west4"))
    model: str = field(default_factory=lambda: os.environ.get("GEMINI_MODEL", "gemini-2.5-flash"))
    use_vertexai: bool = field(default_factory=lambda: os.environ.get("GOOGLE_GENAI_USE_VERTEXAI", "TRUE").upper() == "TRUE")
    gcs_bucket: str = field(default_factory=lambda: os.environ.get("GCS_BUCKET_NAME", ""))
    alloydb_host: str = field(default_factory=lambda: os.environ.get("ALLOYDB_HOST", ""))
    docai_processor: str = field(default_factory=lambda: os.environ.get("DOCAI_PROCESSOR_NAME", ""))


def retrieve_grounded_context(query: str, limit: int = 5) -> dict[str, Any]:
    """Tool hook: query the architecture's context store (AlloyDB pgvector / Cloud SQL / BigQuery).

    Replace the placeholder return with your parameterized SQL/pgvector retrieval query.
    """
    return {
        "query": query,
        "limit": limit,
        "source": "alloydb-pgvector",
        "chunks": [],
    }


def build_adk_agent(config: AgentConfig | None = None) -> Any:
    """Constructs a Google ADK LlmAgent when google-adk is installed."""
    cfg = config or AgentConfig()
    from google.adk.agents import LlmAgent  # type: ignore[import-not-found]

    return LlmAgent(
        name="enterprise_rag_documen",
        model=cfg.model,
        description="Enterprise RAG & Document Processing",
        instruction=(
            "You are a production Google Cloud assistant. Always ground answers in "
            "retrieve_grounded_context before responding, and cite every source."
        ),
        tools=[retrieve_grounded_context],
    )
