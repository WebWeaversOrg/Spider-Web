"""Tests for /api/agents endpoint resilience to incomplete configs."""
from unittest.mock import patch

from fastapi.testclient import TestClient

from agentic_hub.main import app
from agentic_hub.core.auth import AUTH_TOKEN

AUTH = {"Authorization": f"Bearer {AUTH_TOKEN}"}


def test_list_agents_skips_tools_only_default_entry():
    """`agents.default` is a tools fallback; the endpoint must skip it
    instead of crashing with KeyError on `display_name`."""
    fake_config = {
        "agents": {
            "default": {"tools": ["shell", "read_file"]},
        }
    }
    with patch("agentic_hub.api.agents.load_models_config", return_value=fake_config):
        client = TestClient(app)
        resp = client.get("/api/agents", headers=AUTH)
    assert resp.status_code == 200
    body = resp.json()
    assert all(a["name"] != "default" for a in body["agents"])
    assert any(a["name"] == "code_team" for a in body["agents"])


def test_list_agents_includes_real_agents_with_display_name():
    fake_config = {
        "agents": {
            "default": {"tools": ["shell"]},
            "scholar": {
                "display_name": "Scholar",
                "description": "Research agent",
                "local_model": "qwen-fast",
                "xp_base": 5,
            },
        }
    }
    with patch("agentic_hub.api.agents.load_models_config", return_value=fake_config):
        client = TestClient(app)
        resp = client.get("/api/agents", headers=AUTH)
    body = resp.json()
    names = {a["name"]: a for a in body["agents"]}
    assert "scholar" in names
    assert names["scholar"]["display_name"] == "Scholar"
    assert names["scholar"]["type"] == "local"


def test_list_agents_surfaces_money_maker_spiders():
    fake_config = {
        "agents": {},
        "money_maker": {
            "research_spiders": {
                "markets": {
                    "display_name": "Market Scanner",
                    "description": "scans markets",
                    "model": "qwen-fast",
                },
                "_default_tools": {"tools": ["x"]},
            }
        },
    }
    with patch("agentic_hub.api.agents.load_models_config", return_value=fake_config):
        client = TestClient(app)
        resp = client.get("/api/agents", headers=AUTH)
    body = resp.json()
    names = {a["name"]: a for a in body["agents"]}
    assert "spider.markets" in names
    assert names["spider.markets"]["type"] == "spider"
    assert names["spider.markets"]["display_name"] == "Market Scanner"
    assert "spider._default_tools" not in names
