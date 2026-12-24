import os
import sys
import tempfile
from pathlib import Path

# Hermetic Test Isolation: Ensure test runs never touch live ~/.mash database or ~/Documents
if "MASH_HOME" not in os.environ:
    _TEST_HOME = Path(tempfile.gettempdir()) / "mash_test_env"
    _TEST_HOME.mkdir(parents=True, exist_ok=True)
    os.environ["MASH_HOME"] = str(_TEST_HOME)
    os.environ["NEXAU_HOME"] = str(_TEST_HOME)

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import json

import httpx
import respx

# Ensure test suite runs in isolated offline mock mode unless live LLM is explicitly requested
# QA-BUG-4 Hermetic Test Contract: provide default offline mock keys so fresh clones pass 100%
os.environ.setdefault("MOCK_LLM", "true")
os.environ.setdefault("LLM_API_KEY", "test-mock-key")
os.environ.setdefault("LLM_BASE_URL", "http://127.0.0.1:9777/v1")
os.environ.setdefault("LLM_MODEL", "mock-audit-v1")
os.environ["MASH_BYPASS_AUTH"] = "false"

@pytest.fixture
def anyio_backend():
    return "asyncio"

def pytest_collection_modifyitems(items):
    for item in items:
        if item.get_closest_marker("asyncio"):
            item.add_marker(pytest.mark.anyio)

@pytest.fixture(autouse=True)
def mock_llm_offline_environment():
    """Intercept dead http://mock endpoints so offline test runs never fail with DNS getaddrinfo."""
    if os.getenv("MOCK_LLM", "").lower() in ("true", "1", "yes"):
        def mock_chat_handler(request):
            try:
                body = json.loads(request.content)
            except Exception:
                body = {}
            if body.get("stream"):
                sse = (
                    'data: {"id":"chatcmpl-mock","choices":[{"index":0,"delta":{"role":"assistant","content":"Offline mock response."}}]}\n\n'
                    'data: {"id":"chatcmpl-mock","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
                    'data: [DONE]\n\n'
                )
                return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})
            return httpx.Response(200, json={
                "id": "chatcmpl-mock",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "Offline mock response."}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
            })

        with respx.mock(assert_all_called=False) as respx_mock:
            respx_mock.post("http://mock/chat/completions").mock(side_effect=mock_chat_handler)
            respx_mock.get("http://mock/models").mock(return_value=httpx.Response(200, json={"data": []}))
            # Allow local loopback test servers (e.g., scripted HTTP models) while keeping external calls blocked.
            respx_mock.route(host="127.0.0.1").pass_through()
            respx_mock.route(host="localhost").pass_through()
            yield
    else:
        yield


def pytest_sessionfinish(session, exitstatus):
    """Clean up background SQLAlchemy / aiosqlite connection pools so Python exits immediately."""
    import asyncio
    try:
        import app.dependencies as deps
        import app.main as app_main

        engines = []
        if deps._engine is not None:
            engines.append(deps._engine)
        app_engine = getattr(getattr(app_main.app, "state", None), "engine", None)
        if app_engine is not None and app_engine not in engines:
            engines.append(app_engine)

        async def _dispose_all():
            for eng in engines:
                if hasattr(eng, "dispose"):
                    await eng.dispose()
                elif hasattr(eng, "_inner") and hasattr(eng._inner, "_engine"):
                    await eng._inner._engine.dispose()

        if engines:
            asyncio.run(_dispose_all())
    except Exception:
        pass


