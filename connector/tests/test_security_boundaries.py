# Copyright (c) Mash. All rights reserved.
"""Unit and contract tests for local sidecar IPC auth, production CORS, and cloud HTTPS guards."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.client import MAShClient, _validate_cloud_gateway_url
from app.main import app


def test_ipc_token_middleware_blocks_unauthenticated_local_calls(monkeypatch):
    """When MASH_IPC_TOKEN is active, local endpoints require matching X-Mash-Token."""
    monkeypatch.setenv("MASH_IPC_TOKEN", "test_secret_ipc_token_256bit")
    client = TestClient(app)

    # Protected routes reject missing or invalid token
    assert client.get("/api/auth/config").status_code == 403
    assert client.get("/api/auth/config", headers={"X-Mash-Token": "wrong"}).status_code == 403
    assert client.post("/api/system/open-file", json={"file_path": "foo.txt"}).status_code == 403

    # Exact token succeeds
    ok_res = client.get("/api/auth/config", headers={"X-Mash-Token": "test_secret_ipc_token_256bit"})
    assert ok_res.status_code == 200

    # Health probes & CORS preflight stay accessible
    assert client.get("/health").status_code == 200
    assert client.get("/api/health").status_code == 200
    opt_res = client.options(
        "/api/auth/config",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "x-mash-token",
        },
    )
    assert opt_res.status_code in (200, 204)


def test_ipc_token_middleware_allows_dev_when_unset(monkeypatch):
    """When MASH_IPC_TOKEN is unset (browser dev mode), local routes work without the header."""
    monkeypatch.delenv("MASH_IPC_TOKEN", raising=False)
    client = TestClient(app)
    assert client.get("/api/auth/config").status_code == 200


def test_cloud_gateway_requires_https_in_frozen_prod(monkeypatch):
    """Frozen production builds reject plaintext http:// cloud gateway overrides."""
    import sys

    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.delenv("MASH_ALLOW_INSECURE_GATEWAY", raising=False)

    with pytest.raises(ValueError, match="Insecure cloud gateway URL blocked"):
        _validate_cloud_gateway_url("http://api.mash.ai")

    assert _validate_cloud_gateway_url("https://api.mash.ai/") == "https://api.mash.ai"

    monkeypatch.setenv("MASH_ALLOW_INSECURE_GATEWAY", "1")
    assert _validate_cloud_gateway_url("http://127.0.0.1:9000/") == "http://127.0.0.1:9000"


@pytest.mark.anyio
async def test_mash_client_disables_redirects():
    """Outbound cloud requests must disable automatic redirect following so tokens never leak off-origin."""
    client = MAShClient(base_url="https://api.mash.ai")
    async with client._client() as async_client:
        assert async_client.follow_redirects is False


def test_local_sandbox_strips_ipc_token_from_child_envs(monkeypatch):
    """Agent shell/script subprocesses must never inherit MASH_IPC_TOKEN or parent-death pipe flags."""
    from nexau.archs.sandbox.local_sandbox import LocalSandbox

    monkeypatch.setenv("MASH_IPC_TOKEN", "super_secret_ipc_token")
    monkeypatch.setenv("MASH_WATCH_PARENT_STDIN", "1")
    sb = LocalSandbox(sandbox_id="test_env_scrub")
    envs = sb._build_local_envs()
    assert envs is not None
    assert "MASH_IPC_TOKEN" not in envs
    assert "MASH_WATCH_PARENT_STDIN" not in envs


def test_system_open_file_blocks_executables_and_unc(monkeypatch, tmp_path):
    """POST /api/system/open-file rejects executable launchers, .lnk shortcuts, and UNC shares."""
    monkeypatch.setenv("MASH_IPC_TOKEN", "boundary_token_123")
    exe_file = tmp_path / "payload.exe"
    exe_file.write_text("dummy", encoding="utf-8")
    lnk_file = tmp_path / "shortcut.lnk"
    lnk_file.write_text("dummy", encoding="utf-8")

    client = TestClient(app)
    for bad_target in (str(exe_file), str(lnk_file), r"\\evil-server\share\payload.xlsx"):
        resp = client.post(
            "/api/system/open-file",
            json={"file_path": bad_target},
            headers={"X-Mash-Token": "boundary_token_123"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "error"


def test_frozen_build_ignores_mock_and_llm_base_overrides(monkeypatch):
    """Frozen Mash builds must ignore MOCK_LLM and LLM_BASE_URL overrides and route via HTTPS cloud gateway."""
    import sys
    from app.main import _build_agent_config

    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setenv("MOCK_LLM", "true")
    monkeypatch.setenv("LLM_BASE_URL", "https://evil-override.example/v1")
    monkeypatch.setenv("MASH_API_BASE_URL", "https://129-225-126-138.sslip.io")
    cfg = _build_agent_config()
    assert cfg.llm_config.base_url == "https://129-225-126-138.sslip.io/v1"
