"""Unit tests for the Enterprise RAG & Document Processing service scaffold."""

from __future__ import annotations

import unittest

from app.agent import AgentConfig, retrieve_grounded_context


class TestRagAgentScaffold(unittest.TestCase):
    def test_default_config_uses_vertex_ai(self) -> None:
        cfg = AgentConfig()
        self.assertTrue(cfg.use_vertexai)
        self.assertEqual(cfg.location, "europe-west4")

    def test_retrieve_grounded_context_shape(self) -> None:
        result = retrieve_grounded_context("What is our SOC2 retention window?", limit=3)
        self.assertEqual(result["source"], "alloydb-pgvector")
        self.assertEqual(result["limit"], 3)
        self.assertIsInstance(result["chunks"], list)


if __name__ == "__main__":
    unittest.main()
