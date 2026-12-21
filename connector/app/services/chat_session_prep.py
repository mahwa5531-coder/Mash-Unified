# Copyright (c) Mash. All rights reserved.
"""Session scaffolding and preparation service for Mash Desktop Connector.

Provides workspace/session storage scaffolding, null project normalization,
project model auto-lookup/creation, non-destructive title resolution,
and sandbox/model configuration.
"""

from __future__ import annotations

import copy
import logging
import os
import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nexau.archs.sandbox.base_sandbox import LocalSandboxConfig
from nexau.archs.session.models import SessionModel
from nexau.archs.session.orm import ComparisonFilter

from app.models.project import ProjectModel
from app.paths import (
    resolve_deliverables_dir,
    resolve_sandbox_work_dir,
    scaffold_session_storage,
    scaffold_workspace_storage,
)
from app.services.session_transcript import generate_clean_session_title

logger = logging.getLogger(__name__)

__all__ = [
    "normalize_project_id",
    "collect_tracked_file_mtimes",
    "format_external_file_changes_note",
    "ensure_project_and_context",
    "setup_sandbox_and_model",
]


def collect_tracked_file_mtimes(context: dict[str, Any] | None) -> dict[str, int]:
    """Snapshot st_mtime_ns for bounded session attachments and top-level workspace/deliverable files."""
    if not isinstance(context, dict):
        return {}
    # ponytail: cap scan at 200 files across flat roots; upgrade path: OS file watcher if nested watch needed
    MAX_TRACKED_FILES = 200
    mtimes: dict[str, int] = {}

    def _record_file(path_obj: Path) -> None:
        if len(mtimes) >= MAX_TRACKED_FILES:
            return
        try:
            st = path_obj.stat()
            if path_obj.is_file():
                mtimes[str(path_obj.resolve()).replace("\\", "/")] = st.st_mtime_ns
        except OSError:
            pass

    work_dir = context.get("working_directory")
    base_dir = Path(work_dir) if work_dir and work_dir != "No Repo" else None

    for raw_att in context.get("attached_files") or []:
        if not raw_att or not isinstance(raw_att, str):
            continue
        p = Path(raw_att)
        if not p.is_absolute() and base_dir and base_dir.is_dir():
            p = base_dir / p
        _record_file(p)

    scan_dirs: list[Path] = []
    for raw_dir in (work_dir, context.get("brain_directory")):
        if not raw_dir or raw_dir == "No Repo":
            continue
        d = Path(raw_dir)
        if d.is_dir():
            scan_dirs.extend([d, d / "working_papers", d / "Audit_Deliverables"])

    for d in scan_dirs:
        if len(mtimes) >= MAX_TRACKED_FILES or not d.is_dir():
            continue
        try:
            with os.scandir(d) as it:
                for entry in it:
                    if len(mtimes) >= MAX_TRACKED_FILES:
                        break
                    if entry.name.startswith((".", "~$")):
                        continue
                    if entry.is_file(follow_symlinks=False):
                        _record_file(Path(entry.path))
        except OSError:
            pass
    return mtimes


def _apply_brain_dirs(resolved_context: dict[str, Any], sid: str, project_id: str | None) -> Path:
    brain_path = scaffold_session_storage(sid, project_id)
    resolved_context.update({
        "brain_directory": str(brain_path),
        "working_papers_directory": str(brain_path / "working_papers"),
        "scratch_directory": str(brain_path / "scratch"),
        "cache_directory": str(brain_path / "cache"),
        "session_id": sid,
    })
    return brain_path


def _extract_attached_files(resolved_context: dict[str, Any]) -> list[str]:
    raw_msg = resolved_context.get("_raw_message") or ""
    files = list(resolved_context.get("attached_files") or [])
    for m in re.finditer(r'<file\s+[^>]*path=["\']([^"\']+)["\']', raw_msg, re.I):
        files.append(m.group(1).strip())
    for m in re.finditer(r'\[Attached (?:file|files):\s*([^\]]+)\]', raw_msg, re.I):
        files.append(m.group(1).strip().rstrip(']"\''))
    return list(dict.fromkeys(f for f in files if f))


def _restore_workspace_fields(target: dict[str, Any], stored: dict[str, Any]) -> None:
    if not (stored.get("workspace_uri") and stored.get("workspace_uri") != "No Repo"):
        return
    if target.get("workspace_uri") in ("No Repo", None, ""):
        target["workspace_uri"] = stored["workspace_uri"]
    if target.get("working_directory") in ("No Repo", None, ""):
        target["working_directory"] = stored.get("working_directory", stored["workspace_uri"])
    if not target.get("project_id") and stored.get("project_id"):
        target["project_id"] = stored["project_id"]
    if not target.get("section") and stored.get("section"):
        target["section"] = stored["section"]


def format_external_file_changes_note(changed_paths: list[str]) -> str:
    """Format a compact runtime note listing files modified externally since the previous turn."""
    if not changed_paths:
        return ""
    shown = changed_paths[:8]
    extra = f" (+{len(changed_paths) - 8} more)" if len(changed_paths) > 8 else ""
    return (
        "<system_note>Updated on disk externally since last turn "
        f"(re-read directly before answering): {', '.join(shown)}{extra}</system_note>\n"
    )


def normalize_project_id(raw_id: Any) -> str | None:
    """Normalize string representations of null ('null', 'undefined', 'none', '') to None."""
    # stdlib string check handles JS null/undefined strings at boundary
    if raw_id is None:
        return None
    val = str(raw_id).strip()
    return None if val.lower() in ("null", "undefined", "none", "") else val


async def ensure_project_and_context(
    eng: Any,
    user_id: str,
    sid: str,
    resolved_context: dict[str, Any],
    workspace_target: str,
    sse_server: Any = None,
) -> None:
    """App-specific prep: auto-create project, scaffold storage, enrich context.

    NexAU handles session creation itself via SessionManager._get_or_create_session().
    This function prepares the context dict and pre-creates/updates session metadata.
    """
    project_id = normalize_project_id(resolved_context.get("project_id"))
    resolved_context["project_id"] = project_id
    _apply_brain_dirs(resolved_context, sid, project_id)
    if not resolved_context.get("working_directory"):
        resolved_context["working_directory"] = workspace_target

    is_proj = bool(workspace_target and workspace_target != "No Repo" and os.path.exists(workspace_target))
    resolved_context["is_project_session"] = is_proj
    if is_proj:
        try:
            scaffold_workspace_storage(workspace_target)
        except Exception:
            pass

    if not eng:
        return

    existing_session = None
    try:
        existing_session = await eng.find_first(SessionModel, filters=ComparisonFilter.eq("session_id", sid))
        if existing_session and existing_session.context:
            prev_ws = resolved_context.get("workspace_uri")
            _restore_workspace_fields(resolved_context, existing_session.context)
            if resolved_context.get("workspace_uri") != prev_ws:
                workspace_target = resolved_context["workspace_uri"]
            if resolved_context.get("project_id") and resolved_context["project_id"] != project_id:
                project_id = resolved_context["project_id"]
                _apply_brain_dirs(resolved_context, sid, project_id)
    except Exception as e:
        logger.warning("Session pre-lookup error: %s", e)

    # Resolve or create ProjectModel from workspace context
    try:
        if workspace_target and workspace_target != "No Repo":
            existing_proj = await eng.find_first(ProjectModel, filters=ComparisonFilter.eq("id", workspace_target))
            target_path = str(Path(workspace_target).resolve()) if (not existing_proj and os.path.exists(workspace_target)) else None
            if not existing_proj and target_path:
                existing_proj = await eng.find_first(
                    ProjectModel, filters=ComparisonFilter.eq("local_folder_path", target_path)
                )
            if not existing_proj:
                existing_proj = await eng.find_first(
                    ProjectModel, filters=ComparisonFilter.eq("name", workspace_target)
                )
            if not existing_proj and target_path:
                existing_proj = ProjectModel(
                    user_id=user_id, name=Path(target_path).name, local_folder_path=target_path
                )
                await eng.create(existing_proj)

            if existing_proj:
                project_id = existing_proj.id
                resolved_context["project_id"] = project_id
                resolved_context["workspace_uri"] = existing_proj.local_folder_path or existing_proj.name
                resolved_context["working_directory"] = existing_proj.local_folder_path
                _apply_brain_dirs(resolved_context, sid, project_id)
    except Exception as e:
        logger.warning("Project auto-create error: %s", e)

    # Pre-create/update session metadata so NexAU reuses app-specific workspace, attachments, and file mtimes
    try:
        session = existing_session
        now_utc = datetime.now(UTC)
        now_iso = now_utc.isoformat()
        parsed_attachments = _extract_attached_files(resolved_context)
        if not session:
            clean_title = generate_clean_session_title(resolved_context.get("_raw_message", ""), sid)
            title_val = resolved_context.get("title") or resolved_context.get("custom_title") or clean_title or "New Conversation"
            resolved_context["title"] = resolved_context["custom_title"] = title_val
            resolved_context.setdefault("section", "workspace" if workspace_target != "No Repo" else "conversation")
            resolved_context["last_user_view_time"] = now_iso

            init_context = {
                "title": title_val, "custom_title": title_val,
                "workspace_uri": resolved_context.get("workspace_uri", workspace_target),
                "working_directory": resolved_context["working_directory"],
                "section": resolved_context.get("section"),
                "project_id": resolved_context.get("project_id"),
                "brain_directory": resolved_context["brain_directory"],
                "scratch_directory": resolved_context["scratch_directory"],
                "permission_mode": resolved_context.get("permission_mode", "default"),
                "attached_files": parsed_attachments,
                "file_mtimes": collect_tracked_file_mtimes({**resolved_context, "attached_files": parsed_attachments}),
                "updated_at": now_iso,
                "last_user_view_time": now_iso,
            }
            sm = getattr(sse_server, "_session_manager", None) if sse_server else None
            if sm:
                _, session = await sm.register_agent(
                    user_id=user_id, session_id=sid, agent_name="nexau_main_auditor", is_root=True
                )
                session.created_at, session.updated_at, session.context = now_utc, now_utc, init_context
                await sm._update_session(session)
            else:
                session = SessionModel(
                    session_id=sid, user_id=user_id,
                    created_at=now_utc, updated_at=now_utc,
                    context=init_context,
                )
                await eng.create(session)
        else:
            session.updated_at = now_utc
            ctx = dict(session.context or {})
            if parsed_attachments:
                existing_att = list(ctx.get("attached_files") or [])
                merged_att = list(dict.fromkeys(existing_att + parsed_attachments))
                if merged_att != existing_att:
                    ctx["attached_files"] = merged_att
                    from app.workspace import invalidate_roots_cache
                    invalidate_roots_cache()

            ctx["updated_at"] = ctx["last_user_view_time"] = now_iso
            resolved_context["last_user_view_time"] = now_iso

            if not ctx.get("title") or ctx.get("title") in ("New Session", "New Conversation", "Untitled Session", "New Chat") or str(ctx.get("title", "")).startswith("Session sess_"):
                clean_title = generate_clean_session_title(resolved_context.get("_raw_message", ""), sid)
                if clean_title and clean_title not in ("New Conversation", "New Session", "Untitled Session"):
                    ctx["title"] = ctx["custom_title"] = clean_title

            title_val = ctx.get("custom_title") or ctx.get("title") or "New Conversation"
            resolved_context["title"] = resolved_context["custom_title"] = title_val
            ctx["permission_mode"] = resolved_context.get("permission_mode") or ctx.get("permission_mode") or "default"
            _restore_workspace_fields(resolved_context, ctx)
            for k, v in ctx.items():
                if k != "file_mtimes":
                    resolved_context.setdefault(k, v)

            prev_mtimes = ctx.get("file_mtimes")
            curr_mtimes = collect_tracked_file_mtimes({
                "working_directory": resolved_context.get("working_directory"),
                "brain_directory": resolved_context.get("brain_directory"),
                "attached_files": ctx.get("attached_files") or resolved_context.get("attached_files") or [],
            })
            if isinstance(prev_mtimes, dict) and prev_mtimes:
                changed_files = [p for p, mt in curr_mtimes.items() if p in prev_mtimes and prev_mtimes[p] != mt]
                if changed_files:
                    resolved_context["_externally_modified_files"] = changed_files
            ctx["file_mtimes"] = curr_mtimes
            session.context = ctx
            await eng.update(session)
    except Exception as e:
        logger.warning("Session context enrichment error: %s", e)


def setup_sandbox_and_model(
    effective_agent_config: Any,
    resolved_context: dict[str, Any],
    live_token: str | None = None,
) -> Any:
    """Resolve sandbox directories and dynamic LLM credentials into config."""
    # Bind deliverables and sandbox work_dir into context and agent config
    target_work_dir = resolve_sandbox_work_dir(
        resolved_context.get("working_directory"),
        resolved_context.get("scratch_directory"),
        resolved_context.get("brain_directory"),
    )
    work_dir = resolved_context.get("working_directory")
    is_project_session = bool(work_dir and work_dir != "No Repo" and os.path.exists(work_dir))
    resolved_context["is_project_session"] = is_project_session

    if is_project_session:
        resolved_context["outputs_directory"] = str(
            resolve_deliverables_dir(
                work_dir,
                resolved_context.get("brain_directory"),
            )
        )
    else:
        resolved_context["outputs_directory"] = None
    if "working_papers_directory" not in resolved_context and resolved_context.get("brain_directory"):
        resolved_context["working_papers_directory"] = str(Path(resolved_context["brain_directory"]) / "working_papers")

    if effective_agent_config is None:
        return None

    llm_cfg = getattr(effective_agent_config, "llm_config", None)
    cfg_updates: dict[str, Any] = {}
    if llm_cfg:
        ctx_model = resolved_context.get("model")
        env_model = os.getenv("MASH_MODEL") or os.getenv("LLM_MODEL") or os.getenv("OPENAI_MODEL")
        target_model = (
            str(ctx_model)
            if isinstance(ctx_model, str) and ctx_model.strip()
            else (
                env_model
                if (not llm_cfg.model or llm_cfg.model == "mash/auto") and env_model
                else (llm_cfg.model or "mash/auto")
            )
        )
        api_key = live_token or llm_cfg.api_key or "bearer-pending-auth"

        runtime: dict[str, Any] = {}
        try:
            from nexau.archs.platform.crypto_vault import get_auth_metadata, load_secure_vault

            meta = get_auth_metadata()
            if isinstance(meta.get("runtime"), dict):
                runtime = meta["runtime"]
            else:
                vault = load_secure_vault() or {}
                if isinstance(vault.get("runtime"), dict):
                    runtime = vault["runtime"]
        except Exception:
            pass

        is_frozen = getattr(sys, "frozen", False)
        env_ctx = None if is_frozen else os.getenv("LLM_MAX_CONTEXT_TOKENS")
        model_specs = runtime.get("model_specs") if isinstance(runtime.get("model_specs"), dict) else {}
        spec = model_specs.get(target_model) if isinstance(model_specs.get(target_model), dict) else None
        synced_ctx = (spec or {}).get("max_context_tokens") or runtime.get("max_context_tokens")

        target_ctx: int | None = None
        if env_ctx and str(env_ctx).isdigit() and int(env_ctx) > 0:
            target_ctx = int(env_ctx)
        elif isinstance(synced_ctx, (int, float)) and int(synced_ctx) > 0:
            target_ctx = int(synced_ctx)
        elif live_token and live_token != "bearer-pending-auth" and (is_frozen or not os.getenv("LLM_BASE_URL")):
            # ponytail: conservative 128k ceiling before first /v1/me sync prevents 1M compaction delay on 128k/200k models.
            target_ctx = 128000

        if target_ctx and getattr(effective_agent_config, "max_context_tokens", None) != target_ctx:
            cfg_updates["max_context_tokens"] = target_ctx

        env_idle = None if is_frozen else os.getenv("LLM_STREAM_IDLE_TIMEOUT")
        synced_idle = runtime.get("stream_idle_timeout_s")
        target_idle_ms = (
            int(float(synced_idle) * 1000)
            if not env_idle and isinstance(synced_idle, (int, float)) and synced_idle > 0
            else None
        )

        synced_out = (spec or {}).get("max_output_tokens") or runtime.get("max_output_tokens")
        target_max_tokens = int(synced_out) if isinstance(synced_out, (int, float)) and int(synced_out) > 0 else None

        model_changed = llm_cfg.model != target_model
        max_tokens_changed = target_max_tokens is not None and getattr(llm_cfg, "max_tokens", None) != target_max_tokens

        if (
            llm_cfg.api_key != api_key
            or model_changed
            or (target_idle_ms and getattr(llm_cfg, "stream_idle_timeout_ms", None) != target_idle_ms)
            or max_tokens_changed
        ):
            new_llm = copy.copy(llm_cfg)
            new_llm.api_key, new_llm.model = api_key, target_model
            if target_idle_ms:
                new_llm.stream_idle_timeout_ms = target_idle_ms
            if model_changed or target_max_tokens is not None:
                new_llm.max_tokens = target_max_tokens
            cfg_updates["llm_config"] = new_llm

    cur_sb = getattr(effective_agent_config, "sandbox_config", None)
    new_sb = (
        cur_sb.model_copy(update={"work_dir": target_work_dir})
        if cur_sb and hasattr(cur_sb, "model_copy")
        else LocalSandboxConfig(work_dir=target_work_dir)
    )
    cfg_updates["sandbox_config"] = new_sb
    if hasattr(effective_agent_config, "model_copy"):
        return effective_agent_config.model_copy(update=cfg_updates)
    for k, v in cfg_updates.items():
        setattr(effective_agent_config, k, v)
    return effective_agent_config
