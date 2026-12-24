"""Regression tests for SSRF guards and per-hop redirect validation in web_tool.py."""

from __future__ import annotations

import httpx
import pytest

from nexau.archs.tool.builtin.web_tools import web_tool


@pytest.mark.parametrize(
    "ip",
    [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.64.0.1",  # CGNAT
        "224.0.0.1",  # multicast
        "0.0.0.0",
        "::1",
        "[::1]",
        "fe80::1",
        "febf::1",
        "::ffff:127.0.0.1",
        "fc00::1",
    ],
)
def test_is_disallowed_ip_blocks_non_public_addresses(ip: str) -> None:
    assert web_tool._is_disallowed_ip(ip) is True


def test_is_disallowed_ip_allows_public_addresses() -> None:
    assert web_tool._is_disallowed_ip("93.184.216.34") is False
    assert web_tool._is_disallowed_ip("2606:2800:220:1:248:1893:25c8:1946") is False


def test_redirect_to_loopback_is_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "socket.getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("93.184.216.34", port))],
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "example.com":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1:8000/api/auth/me"})
        raise AssertionError(f"SSRF guard failed — contacted forbidden host: {request.url}")

    transport = httpx.MockTransport(_handler)
    with httpx.Client(transport=transport, follow_redirects=False) as client:
        with pytest.raises(ValueError, match="Disallowed"):
            web_tool._get_with_validated_redirects(client, "https://example.com/report", {})


def test_redirect_to_private_ipv4_and_scheme_change_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "socket.getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("93.184.216.34", port))],
    )

    for bad_location in ("http://192.168.1.10/admin", "http://100.64.0.9/internal", "file:///etc/passwd"):
        def _handler(request: httpx.Request, target: str = bad_location) -> httpx.Response:
            return httpx.Response(302, headers={"Location": target})

        with httpx.Client(transport=httpx.MockTransport(_handler), follow_redirects=False) as client:
            with pytest.raises(ValueError, match="Disallowed"):
                web_tool._get_with_validated_redirects(client, "https://example.com/start", {})
