from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any

from dotenv import load_dotenv

if TYPE_CHECKING:
    from nexau import AgentConfig

logger = logging.getLogger(__name__)

_connector_dir = Path(__file__).resolve().parent.parent
_root_dir = _connector_dir.parent
load_dotenv(_root_dir / ".env" if (_root_dir / ".env").exists() else _connector_dir / ".env")

# Ensure NexAU engine is importable when launched directly via uvicorn without run_server.py
_nexau_dir = _root_dir / "NexAU"
if _nexau_dir.exists() and str(_nexau_dir) not in sys.path:
    sys.path.insert(0, str(_nexau_dir))

# Add bundled ripgrep binary directory to PATH so shell tools inherit it in dev and frozen builds
_rg_bin_dir = (
    Path(getattr(sys, "_MEIPASS", "")) / "nexau" / "bin"
    if getattr(sys, "frozen", False)
    else _nexau_dir / "bin"
)
if _rg_bin_dir.exists() and str(_rg_bin_dir) not in os.environ.get("PATH", ""):
    os.environ["PATH"] = str(_rg_bin_dir) + os.pathsep + os.environ.get("PATH", "")

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app import dependencies as _deps
from app.client import resolve_cloud_gateway_url
from app.dependencies import init_engine
from app.models.project import ProjectModel
from app.paths import get_database_path, scaffold_nexau_system_storage
from app.routers import (
    artifacts,
    auth,
    chat,
    projects,
    sessions,
    settings,
    system,
    tasks,
    uploads,
)


def _build_agent_config() -> AgentConfig:
    """Build runtime AgentConfig from manifest, encrypted local vault, and cloud gateway config."""
    import nexau
    from nexau import AgentConfig, LLMConfig
    from nexau.archs.platform.crypto_vault import _IN_MEMORY_AUTH_META, load_secure_vault

    local_manifest = Path(__file__).resolve().parent / "resources" / "main_agent.yaml"
    fallback_manifest = Path(nexau.__file__).parent / "agents" / "main_agent.yaml"
    agent_config = AgentConfig.from_yaml(local_manifest if local_manifest.exists() else fallback_manifest)

    vault = load_secure_vault() or {}
    cloud_gateway = resolve_cloud_gateway_url()
    active_key = _IN_MEMORY_AUTH_META.get("access_token") or "bearer-pending-auth"
    active_model = os.getenv("MASH_MODEL") or os.getenv("LLM_MODEL") or os.getenv("OPENAI_MODEL") or "mash/auto"

    is_mock = os.getenv("MOCK_LLM", "").lower() in ("true", "1", "yes") or active_key.lower() in ("mock", "none", "test")
    if is_mock:
        default_base_url = "http://mock"
    else:
        llm_base = os.getenv("LLM_BASE_URL") or os.getenv("OPENAI_BASE_URL")
        if llm_base:
            default_base_url = llm_base.rstrip("/")
        else:
            clean_gw = cloud_gateway.removesuffix("/v1/agent")
            default_base_url = clean_gw if clean_gw.endswith("/v1") else f"{clean_gw}/v1"

    retries = int(os.getenv("LLM_MAX_RETRIES", "7"))
    agent_config.retry_attempts = retries
    agent_config.retry_backoff_max_seconds = int(os.getenv("LLM_RETRY_BACKOFF_MAX", "256"))

    agent_config.llm_config = LLMConfig(
        api_type="openai_chat_completion",
        model=active_model,
        base_url=default_base_url,
        api_key=active_key,
        max_tokens=int(os.getenv("LLM_MAX_TOKENS")) if os.getenv("LLM_MAX_TOKENS") else None,
        timeout=float(os.getenv("LLM_TIMEOUT", "120.0")),
        stream_idle_timeout=float(os.getenv("LLM_STREAM_IDLE_TIMEOUT", "45.0")),
        max_retries=retries,
    )

    agent_config.max_context_tokens = int(
        os.getenv("LLM_MAX_CONTEXT_TOKENS")
        or vault.get("max_context_tokens")
        or 1048576
    )

    if os.getenv("AGENT_MAX_ITERATIONS"):
        agent_config.max_iterations = int(os.getenv("AGENT_MAX_ITERATIONS"))

    return agent_config


def _ensure_sse_server(app: FastAPI, engine: Any) -> Any:
    """Lazily construct and wire the shared SSETransportServer once per app lifespan."""
    sse_server = getattr(app.state, "sse_server", None) or getattr(chat, "_sse_server", None)
    if sse_server is None:
        from nexau.archs.transports.http import HTTPConfig, SSETransportServer

        sse_server = SSETransportServer(engine=engine, config=HTTPConfig(), default_agent_config=_build_agent_config())

    app.state.sse_server = sse_server
    app.state.session_manager = sse_server._session_manager
    _deps._session_manager = sse_server._session_manager
    chat._sse_server = sse_server
    return sse_server


async def _warmup_runtime(app: FastAPI, engine: Any) -> None:
    """Initialize agent transport and token state without blocking /health."""
    try:
        _ensure_sse_server(app, engine)
        app.state.warmup_error = None
    except Exception as e:
        app.state.warmup_error = str(e)
        logger.exception("Background runtime warmup failed: %s", e)
    try:
        await auth.ensure_valid_token()
    except Exception as e:
        logger.warning("Cold boot token refresh skipped or offline: %s", e)


@asynccontextmanager
async def lifespan(app: FastAPI):
    scaffold_nexau_system_storage()
    engine = init_engine(f"sqlite+aiosqlite:///{get_database_path()}")
    await engine.setup_models([ProjectModel])

    # Move IPC capability token out of process env while running so agent/MCP subprocesses cannot inherit it.
    ipc_token = os.environ.pop("MASH_IPC_TOKEN", "")
    app.state.engine = engine
    app.state.ipc_token = ipc_token
    app.state.sse_server = None
    app.state.session_manager = None
    app.state.warmup_error = None
    chat._sse_server_factory = lambda: _ensure_sse_server(app, engine)
    warmup_task = asyncio.create_task(_warmup_runtime(app, engine))

    try:
        yield
    finally:
        if ipc_token and not os.environ.get("MASH_IPC_TOKEN"):
            os.environ["MASH_IPC_TOKEN"] = ipc_token
        app.state.ipc_token = ""
        warmup_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await warmup_task
        sse_server = getattr(app.state, "sse_server", None)
        chat._sse_server_factory = None
        if getattr(app.state, "engine", None) is engine:
            app.state.engine = None
            app.state.sse_server = None
            app.state.session_manager = None
        if getattr(_deps, "_engine", None) is engine:
            _deps._engine = None
            _deps._session_manager = None
        if sse_server is not None and getattr(chat, "_sse_server", None) is sse_server:
            chat._sse_server = None
        try:
            await engine.dispose()
        except Exception as e:
            logger.debug("Engine dispose on shutdown failed: %s", e)


_PUBLIC_LOCAL_PATHS = frozenset({"/health", "/api/health", "/api/system/health", "/api/auth/callback"})


class _IpcTokenMiddleware(BaseHTTPMiddleware):
    """Require per-launch X-Mash-Token from Electron when MASH_IPC_TOKEN is active."""

    async def dispatch(self, request: Request, call_next):
        expected = os.getenv("MASH_IPC_TOKEN", "") or getattr(request.app.state, "ipc_token", "")
        if expected and request.method != "OPTIONS" and request.url.path not in _PUBLIC_LOCAL_PATHS:
            provided = request.headers.get("x-mash-token", "")
            if not provided or not hmac.compare_digest(provided, expected):
                return JSONResponse({"detail": "Forbidden"}, status_code=403)
        return await call_next(request)


is_debug = os.getenv("MASH_DEBUG", "").lower() in ("true", "1", "yes")
is_frozen = getattr(sys, "frozen", False)
is_prod = is_frozen or os.getenv("MASH_ENV", "").lower() in ("production", "prod")
show_docs = is_debug or not is_prod

app = FastAPI(
    title="Mash Desktop Connector API",
    description="Local desktop sidecar API for Mash.",
    version="0.1.0",
    docs_url="/docs" if show_docs else None,
    redoc_url="/redoc" if show_docs else None,
    openapi_url="/openapi.json" if show_docs else None,
    lifespan=lifespan,
)

# Register IPC auth inside CORSMiddleware so CORS preflights/headers still evaluate outermost.
app.add_middleware(_IpcTokenMiddleware)

# Packaged desktop accepts strictly app://mash; dev mode allows local Next dev servers.
_cors_origin_regex = (
    r"^app://mash$"
    if is_frozen
    else r"^(https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|app://mash)$"
)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_cors_origin_regex,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(projects.router)
app.include_router(sessions.router)
app.include_router(chat.router)
app.include_router(artifacts.router)
app.include_router(artifacts.router, prefix="/api")
app.include_router(uploads.router)
app.include_router(tasks.router)
app.include_router(tasks.router, prefix="/api")
app.include_router(system.router)
app.include_router(auth.router)
app.include_router(settings.router)


@app.get("/health", tags=["system"])
async def root_health(request: Request):
    """Root /health probe used by Electron's backend supervisor."""
    return await system.get_system_health(request)
