"""Zero-token unit tests for mid-run proactive and reactive 401 TOKEN_EXPIRED refresh."""

from __future__ import annotations

import types
from unittest.mock import AsyncMock, patch

import pytest

from nexau.archs.main_sub.execution.llm_caller import (
    _apply_refreshed_token,
    _is_token_expired_401,
    _maybe_refresh_client_token_async,
    _maybe_refresh_client_token_sync,
)


def test_is_token_expired_401_classification():
    e401 = RuntimeError("Error code: 401 - {'error': {'code': 'TOKEN_EXPIRED', 'message': 'The access token has expired.'}}")
    assert _is_token_expired_401(e401) is True
    assert _is_token_expired_401(types.SimpleNamespace(status_code=401)) is True
    assert _is_token_expired_401(RuntimeError("Error code: 400 - INVALID_REQUEST")) is False
    assert _is_token_expired_401(RuntimeError("Error code: 429 - quota exceeded")) is False
    assert _is_token_expired_401(RuntimeError("Error code: 500 - internal error")) is False


def test_apply_refreshed_token_updates_client_api_key():
    client = types.SimpleNamespace(api_key="old_jwt")
    assert _apply_refreshed_token(client, "old_jwt") is False
    assert _apply_refreshed_token(client, None) is False
    assert _apply_refreshed_token(client, "") is False
    assert _apply_refreshed_token(client, "new_jwt") is True
    assert client.api_key == "new_jwt"


def test_sync_refresh_updates_client_token_proactively_and_reactively():
    client = types.SimpleNamespace(api_key="expired_jwt")
    with patch("app.services.auth_tokens.ensure_valid_token", new=AsyncMock(return_value="fresh_jwt")) as mock_refresh:
        changed = _maybe_refresh_client_token_sync(client, force_refresh=True)
        assert changed is True
        assert client.api_key == "fresh_jwt"
        mock_refresh.assert_awaited_once_with(force_refresh=True)


@pytest.mark.anyio
async def test_async_refresh_updates_client_token():
    client = types.SimpleNamespace(api_key="old_async_jwt")
    with patch("app.services.auth_tokens.ensure_valid_token", new=AsyncMock(return_value="fresh_async_jwt")) as mock_refresh:
        changed = await _maybe_refresh_client_token_async(client, force_refresh=False)
        assert changed is True
        assert client.api_key == "fresh_async_jwt"
        mock_refresh.assert_awaited_once_with(force_refresh=False)
