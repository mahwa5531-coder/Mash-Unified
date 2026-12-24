# Copyright (c) Nex-AGI. All rights reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Web-related tools for searching and fetching web content."""

import hashlib
import logging
import os
import time
from typing import Any

import httpx

logger = logging.getLogger(__name__)

# Maximum content length for web tools to prevent overwhelming responses
MAX_WEB_CONTENT_LENGTH = 64 * 1024  # 64KB


class HtmlParser:
    """HTML parser for web content extraction."""

    def __init__(self):
        self.base_url: str | None = os.getenv("BP_HTML_PARSER_URL")
        self.api_key: str | None = os.getenv("BP_HTML_PARSER_API_KEY")
        self.secret: str | None = os.getenv("BP_HTML_PARSER_SECRET")

    def parse(self, url: str) -> tuple[bool, str]:
        if not self.base_url or not self.api_key or not self.secret:
            # ponytail: Silently fall through when optional external parser credentials are not set
            return False, ""

        timestamp = str(int(time.time()))
        headers = {
            "X-API-KEY": self.api_key,
            "X-TIMESTAMP": timestamp,
            "X-SIGNATURE": (
                hashlib.sha256(
                    (self.api_key + timestamp + self.secret).encode(),
                ).hexdigest()
            ),
        }
        try:
            with httpx.Client() as client:
                response = client.post(
                    self.base_url,
                    json={"url": url},
                    headers=headers,
                    timeout=30,
                )
        except Exception as e:
            logger.warning(f"Failed to parser {url} with error: {e}")
            return False, ""
        if response.status_code == 200:
            response_data = response.json()
            page_content = response_data.get("content", "")
            return True, page_content
        else:
            logger.warning(
                f"Failed to parser {url} with status code {response.status_code}",
            )
            return False, ""


# Global instances
_html_parser: HtmlParser | None = None


def _extract_markdown_from_html(content: str) -> tuple[str, str]:
    """Convert HTML to clean structured Markdown without external dependencies beyond bs4."""
    # ponytail: Priority ladder:
    # 1. Trafilatura (if available) for precision article extraction
    # 2. Native bs4 element-to-markdown transformation (zero extra dependencies, always installed)
    text = ""
    title = ""

    try:
        import trafilatura

        extracted = trafilatura.extract(content, output_format="markdown")
        if extracted and extracted.strip():
            text = extracted.strip()
    except Exception:
        pass

    if not text:
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(content, "html.parser")
        title = soup.title.string.strip() if soup.title and soup.title.string else ""

        for tag in soup(["script", "style", "noscript", "svg", "iframe"]):
            tag.decompose()

        for h in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6"]):
            level = int(h.name[1])
            h.replace_with(f"\n\n{'#' * level} {h.get_text().strip()}\n\n")

        for p in soup.find_all("p"):
            p.replace_with(f"\n\n{p.get_text().strip()}\n\n")

        for li in soup.find_all("li"):
            li.replace_with(f"\n- {li.get_text().strip()}\n")

        for a in soup.find_all("a"):
            href = a.get("href", "")
            a_text = a.get_text().strip()
            if href and a_text:
                a.replace_with(f"[{a_text}]({href})")

        lines = [line.strip() for line in soup.get_text().splitlines()]
        text = "\n".join(line for line in lines if line)
    else:
        try:
            from bs4 import BeautifulSoup

            soup = BeautifulSoup(content[:4096], "html.parser")
            title = soup.title.string.strip() if soup.title and soup.title.string else ""
        except Exception:
            pass

    return text, title


def _fetch_via_electron_browser(url: str, timeout: int) -> dict[str, Any] | None:
    """Fallback renderer using LedgerVouch's local sandboxed Electron BrowserWindow (zero external proxy)."""
    bridge_url = os.getenv("MASH_BROWSER_FETCH_URL")
    ipc_token = os.getenv("MASH_IPC_TOKEN")
    if not bridge_url or not ipc_token:
        return None
    try:
        timeout_ms = min(max(int(timeout) * 1000, 3000), 25000)
        with httpx.Client(timeout=(timeout_ms / 1000.0) + 3.0) as client:
            resp = client.post(
                bridge_url,
                json={"url": url, "timeout_ms": timeout_ms},
                headers={"X-Mash-Token": ipc_token},
            )
            resp.raise_for_status()
        data = resp.json()
        html = str(data.get("html") or "")
        if not html.strip():
            return None
        text, title = _extract_markdown_from_html(html)
        if not text.strip():
            return None
        max_cap = 32 * 1024
        truncated = False
        text_bytes = text.encode("utf-8")
        if len(text_bytes) > max_cap:
            text = text_bytes[:max_cap].decode("utf-8", errors="ignore") + "\n\n... [Content truncated at 32KB to prevent context bloat.]"
            truncated = True
        return {
            "status": "success",
            "url": str(data.get("url") or url),
            "status_code": 200,
            "content_type": "text/html",
            "content_length": len(html),
            "method": "electron_browser",
            "extracted_text": text,
            "title": str(data.get("title") or title or ""),
            "text_truncated": truncated,
        }
    except Exception as e:
        logger.debug("Electron browser fetch fallback failed for %s: %s", url, e)
        return None


_MAX_WEB_REDIRECTS = 5
_CGNAT_NETWORK = None


def _is_disallowed_ip(raw_ip: str) -> bool:
    """Return True if an IPv4/IPv6 literal is non-public (loopback, private, link-local, CGNAT, multicast, reserved)."""
    import ipaddress

    global _CGNAT_NETWORK
    if _CGNAT_NETWORK is None:
        _CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")

    clean = raw_ip.strip().strip("[]").split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(clean)
    except ValueError:
        return True
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    ):
        return True
    if isinstance(addr, ipaddress.IPv4Address) and addr in _CGNAT_NETWORK:
        return True
    return False


def _assert_public_http_url(raw_url: str) -> str:
    """Validate that raw_url is http(s) and resolves exclusively to public IP addresses."""
    import socket
    from urllib.parse import urlparse

    parsed = urlparse(str(raw_url).strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Disallowed URL scheme: {parsed.scheme or 'none'}")
    host = (parsed.hostname or "").strip().strip("[]").lower()
    if not host or host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError(f"Disallowed local hostname: {host or 'empty'}")

    # Direct IP literal check before DNS lookup.
    try:
        import ipaddress

        ipaddress.ip_address(host.split("%", 1)[0])
        if _is_disallowed_ip(host):
            raise ValueError(f"Disallowed non-public IP: {host}")
        return parsed.geturl()
    except ValueError as ip_err:
        if "Disallowed" in str(ip_err):
            raise

    infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    if not infos:
        raise ValueError(f"Could not resolve host: {host}")
    for info in infos:
        sockaddr = info[4]
        resolved_ip = str(sockaddr[0])
        if _is_disallowed_ip(resolved_ip):
            raise ValueError(f"Host {host} resolved to disallowed non-public IP: {resolved_ip}")
    return parsed.geturl()


def _get_with_validated_redirects(client: httpx.Client, url: str, headers: dict[str, str]) -> httpx.Response:
    """Perform HTTP GET with manual redirect handling, validating every hop against SSRF."""
    from urllib.parse import urljoin

    current_url = _assert_public_http_url(url)
    for _ in range(_MAX_WEB_REDIRECTS + 1):
        response = client.get(current_url, headers=headers)
        if response.status_code in (301, 302, 303, 307, 308):
            location = response.headers.get("location")
            if not location:
                response.raise_for_status()
            next_url = urljoin(current_url, location)
            current_url = _assert_public_http_url(next_url)
            continue
        response.raise_for_status()
        return response
    raise ValueError(f"Too many redirects (max {_MAX_WEB_REDIRECTS})")


def web_read(
    url: str,
    timeout: int = 100,
    use_html_parser: bool = True,
) -> dict[str, Any]:
    """
    Fetch and read content from a web URL.

    Args:
        url: URL to fetch
        timeout: Request timeout in seconds
        use_html_parser: Whether to use HTML parser service

    Returns:
        Dict containing web page content
    """
    global _html_parser

    # Try HTML parser service first if configured
    if use_html_parser:
        try:
            if _html_parser is None:
                _html_parser = HtmlParser()

            if all([_html_parser.base_url, _html_parser.api_key, _html_parser.secret]):
                success, content = _html_parser.parse(url)
                if success:
                    # Truncate content if too long (based on byte size)
                    truncated = False
                    content_bytes = content.encode("utf-8")
                    if len(content_bytes) > MAX_WEB_CONTENT_LENGTH:
                        content = content_bytes[:MAX_WEB_CONTENT_LENGTH].decode("utf-8", errors="ignore") + "..."
                        truncated = True
                    return {
                        "status": "success",
                        "url": url,
                        "content": content,
                        "content_truncated": truncated,
                        "method": "html_parser",
                    }
        except Exception as e:
            logger.warning(f"HTML parser failed for {url}: {e}")

    # Direct HTTP request with redirect following & standard browser user agent
    try:
        user_agent = (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        )
        headers = {
            "User-Agent": user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
        }

        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            response = _get_with_validated_redirects(client, url, headers)

        content = response.text
        content_type = response.headers.get("content-type", "")

        result: dict[str, Any] = {
            "status": "success",
            "url": str(response.url),
            "status_code": response.status_code,
            "content_type": content_type,
            "content_length": len(content),
            "method": "direct_http",
        }

        # Extract markdown if content is HTML
        if "html" in content_type.lower():
            try:
                text, title = _extract_markdown_from_html(content)

                # Cap extracted markdown at 32KB to prevent context bloat
                MAX_CAP = 32 * 1024
                text_bytes = text.encode("utf-8")
                if len(text_bytes) > MAX_CAP:
                    text = text_bytes[:MAX_CAP].decode("utf-8", errors="ignore") + "\n\n... [Content truncated at 32KB to prevent context bloat.]"
                    result["text_truncated"] = True

                result["extracted_text"] = text
                result["title"] = title

                if len(text.strip()) < 120:
                    browser_res = _fetch_via_electron_browser(url, timeout)
                    if browser_res and len(browser_res.get("extracted_text", "")) > len(text.strip()):
                        return browser_res

            except Exception as e:
                result["text_extraction_error"] = str(e)
        else:
            # Non-HTML (plain text, JSON, etc.): store raw content with truncation
            content_bytes = content.encode("utf-8")
            if len(content_bytes) > MAX_WEB_CONTENT_LENGTH:
                result["content"] = content_bytes[:MAX_WEB_CONTENT_LENGTH].decode("utf-8", errors="ignore") + "..."
                result["content_truncated"] = True
            else:
                result["content"] = content

        return result

    except httpx.TimeoutException:
        return {
            "status": "error",
            "error": f"Request timed out after {timeout} seconds",
            "url": url,
            "error_type": "timeout",
        }

    except httpx.HTTPStatusError as e:
        if e.response.status_code in (401, 403, 429, 503):
            browser_res = _fetch_via_electron_browser(url, timeout)
            if browser_res is not None:
                return browser_res
        return {
            "status": "error",
            "error": f"HTTP {e.response.status_code}: {str(e)}",
            "url": url,
            "error_type": "http_error",
            "status_code": e.response.status_code,
        }

    except Exception as e:
        return {
            "status": "error",
            "error": str(e),
            "error_type": type(e).__name__,
            "url": url,
        }
