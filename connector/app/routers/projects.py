import logging
import os
from pathlib import Path

from fastapi import APIRouter, HTTPException
from nexau.archs.session.orm import ComparisonFilter
from pydantic import BaseModel

from app.dependencies import DatabaseEngineDep
from app.models.project import ProjectModel
from app.workspace import invalidate_roots_cache

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/projects", tags=["projects"])


class CreateProjectRequest(BaseModel):
    user_id: str = "default_user"
    name: str
    local_folder_path: str


class QuickProjectRequest(BaseModel):
    user_id: str = "default_user"
    name: str


@router.post("/quick")
async def create_quick_project(request: QuickProjectRequest, engine: DatabaseEngineDep):
    import re
    import time

    clean_name = request.name.strip()
    if not clean_name:
        clean_name = f"Project-{int(time.time())}"
    else:
        # Sanitize Windows invalid filesystem characters (<>:"/\|?*)
        clean_name = re.sub(r'[<>:"/\\|?*]', '_', clean_name).strip(" .")
        if not clean_name:
            clean_name = f"Project-{int(time.time())}"

    # Target directory: Documents first, LedgerVouchProjects fallback if Documents is protected
    target_dir = None
    try:
        docs_dir = Path.home() / "Documents"
        docs_dir.mkdir(parents=True, exist_ok=True)
        target_dir = docs_dir / clean_name
        target_dir.mkdir(parents=True, exist_ok=True)
    except Exception:
        fallback_dir = Path.home() / "LedgerVouchProjects"
        fallback_dir.mkdir(parents=True, exist_ok=True)
        target_dir = fallback_dir / clean_name
        target_dir.mkdir(parents=True, exist_ok=True)

    try:
        from app.paths import scaffold_workspace_storage
        scaffold_workspace_storage(target_dir)
    except Exception:
        pass

    normalized_path = os.path.normpath(str(target_dir)).replace("\\", "/")

    all_projects = await engine.find_many(ProjectModel)
    for p in all_projects:
        p_norm_path = os.path.normpath(p.local_folder_path).replace("\\", "/") if p.local_folder_path else ""
        if p.name.strip().lower() == clean_name.lower():
            if p_norm_path.lower() == normalized_path.lower():
                return p
            raise HTTPException(
                status_code=409,
                detail=f"A workspace named '{clean_name}' already exists at '{p.local_folder_path}'. Please choose a different name.",
            )
        if p_norm_path and p_norm_path.lower() == normalized_path.lower():
            return p

    project = ProjectModel(user_id=request.user_id, name=clean_name, local_folder_path=normalized_path)
    await engine.create(project)
    invalidate_roots_cache()
    return project


@router.post("")
async def create_project(request: CreateProjectRequest, engine: DatabaseEngineDep):
    # B-11 validate stripped name immediately
    clean_name = request.name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Project name cannot be empty")

    # B-07 guard workspace folder exists as directory prior to creation
    folder_path = Path(request.local_folder_path)
    if not folder_path.is_dir():
        raise HTTPException(status_code=422, detail="Workspace directory does not exist or is not a directory")

    normalized_path = os.path.normpath(str(folder_path.resolve())).replace("\\", "/")
    try:
        from app.paths import scaffold_workspace_storage
        scaffold_workspace_storage(normalized_path)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to create directory: {e}")

    # B-12 case-insensitive uniqueness check & return existing project with stripped name
    all_projects = await engine.find_many(ProjectModel)
    for p in all_projects:
        p_norm_path = os.path.normpath(p.local_folder_path).replace("\\", "/") if p.local_folder_path else ""
        if p.name.strip().lower() == clean_name.lower():
            if p_norm_path.lower() == normalized_path.lower():
                return p
            raise HTTPException(
                status_code=409,
                detail=f"A workspace named '{clean_name}' already exists at '{p.local_folder_path}'. Please choose a different name or path.",
            )
        if p_norm_path and p_norm_path.lower() == normalized_path.lower():
            return p

    project = ProjectModel(user_id=request.user_id, name=clean_name, local_folder_path=normalized_path)
    await engine.create(project)
    invalidate_roots_cache()
    return project


@router.get("")
@router.get("/")
async def list_all_projects(engine: DatabaseEngineDep):
    from nexau.archs.session.models import SessionModel
    try:
        projects = await engine.find_many(ProjectModel)
        all_sessions = await engine.find_many(SessionModel)
    except Exception as e:
        logger.error(f"Error querying projects: {e}")
        raise HTTPException(status_code=503, detail="Database engine is unavailable")

    results = []
    seen_paths = set()
    for p in reversed(projects):
        norm_p_path = os.path.normpath(p.local_folder_path).replace("\\", "/").lower() if p.local_folder_path else ""
        if norm_p_path and norm_p_path in seen_paths:
            continue
        if norm_p_path:
            seen_paths.add(norm_p_path)

        count = 0
        for s in all_sessions:
            ctx = s.context or {}
            ws_uri = getattr(s, "workspace_uri", "") or ctx.get("workspace_uri", "")
            pid = ctx.get("project_id")
            norm_ws = os.path.normpath(ws_uri).replace("\\", "/").lower() if ws_uri else ""
            if (pid and pid == p.id) or (norm_ws and norm_p_path and norm_ws == norm_p_path):
                count += 1

        p_dict = p.model_dump() if hasattr(p, "model_dump") else p.dict()
        p_dict["local_folder_path"] = os.path.normpath(p.local_folder_path).replace("\\", "/") if p.local_folder_path else ""
        p_dict["session_count"] = count
        results.append(p_dict)

    return {"projects": results}


@router.get("/{user_id}")
async def list_projects(user_id: str, engine: DatabaseEngineDep):
    from nexau.archs.session.models import SessionModel
    projects = await engine.find_many(ProjectModel, filters=ComparisonFilter.eq("user_id", user_id))
    all_sessions = await engine.find_many(SessionModel)

    results = []
    seen_names = set()
    for p in reversed(projects):
        name_key = p.name.strip().lower()
        if name_key in seen_names:
            continue
        seen_names.add(name_key)

        count = 0
        norm_p_path = os.path.normpath(p.local_folder_path).replace("\\", "/").lower()
        for s in all_sessions:
            ctx = s.context or {}
            ws_uri = getattr(s, "workspace_uri", "") or ctx.get("workspace_uri", "")
            pid = ctx.get("project_id")
            norm_ws = os.path.normpath(ws_uri).replace("\\", "/").lower() if ws_uri else ""
            if (pid and (pid == p.id or pid.lower() == name_key)) or \
               (norm_ws and (norm_ws == norm_p_path or os.path.basename(norm_ws) == name_key or ws_uri == p.name)):
                count += 1

        p_dict = p.model_dump() if hasattr(p, "model_dump") else p.dict()
        p_dict["local_folder_path"] = os.path.normpath(p.local_folder_path).replace("\\", "/")
        p_dict["session_count"] = count
        results.append(p_dict)

    return {"projects": results}


class RenameProjectRequest(BaseModel):
    name: str


@router.post("/{project_id}/rename")
@router.patch("/{project_id}")
async def rename_project(project_id: str, request: RenameProjectRequest, engine: DatabaseEngineDep):
    clean_name = request.name.strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Project name cannot be empty")
    project = await engine.find_first(ProjectModel, filters=ComparisonFilter.eq("id", project_id))
    if not project:
        project = await engine.find_first(ProjectModel, filters=ComparisonFilter.eq("name", project_id))
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    project.name = clean_name
    await engine.update(project)
    return {"status": "success", "id": project.id, "name": clean_name}


@router.delete("/{project_id}")
async def delete_project(project_id: str, engine: DatabaseEngineDep):
    import shutil
    from urllib.parse import unquote

    from nexau.archs.session.models import SessionModel

    from app.paths import get_nexau_home

    clean_id = unquote(project_id).strip()

    # Find project by id OR name (case-insensitive fallback)
    project = await engine.find_first(ProjectModel, filters=ComparisonFilter.eq("id", clean_id))
    if not project:
        project = await engine.find_first(ProjectModel, filters=ComparisonFilter.eq("name", clean_id))
    if not project:
        all_projs = await engine.find_many(ProjectModel)
        for p in all_projs:
            if p.id == clean_id or p.name.strip().lower() == clean_id.lower():
                project = p
                break
    if not project:
        # Return 404 on missing project to standardize deletion contract with sessions (B-13)
        raise HTTPException(status_code=404, detail=f"Project '{clean_id}' not found")

    deleted_sessions_count = 0
    failed_sessions = []
    # 1. Find all sessions strictly tied to this workspace project and delete their data
    try:
        all_sessions = await engine.find_many(SessionModel)
        norm_p_path = os.path.normpath(project.local_folder_path).replace("\\", "/").lower() if project.local_folder_path else ""

        for s in all_sessions:
            ctx = s.context or {}
            ws_uri = getattr(s, "workspace_uri", "") or ctx.get("workspace_uri", "")
            pid = str(ctx.get("project_id") or "")
            norm_ws = os.path.normpath(ws_uri).replace("\\", "/").lower() if ws_uri else ""

            matches = (pid and pid == project.id) or (norm_ws and norm_p_path and norm_ws == norm_p_path)

            if matches:
                sid = s.session_id
                from app.services.session_lifecycle import delete_existing_session
                try:
                    await delete_existing_session(engine=engine, session_id=sid)
                    deleted_sessions_count += 1
                except Exception as exc:
                    logger.error(f"Failed to delete session {sid} for project {project.id}: {exc}")
                    failed_sessions.append(sid)
    except Exception as e:
        logger.error(f"Error listing sessions during project deletion: {e}")

    # 2. Clean up project storage directory in .ledgervouch, .mash, and .nexau
    for root in [
        (get_nexau_home() / "projects").resolve(),
        (Path.home() / ".mash" / "projects").resolve(),
        (Path.home() / ".nexau" / "projects").resolve(),
    ]:
        proj_dir = (root / str(project.id)).resolve()
        if proj_dir.exists() and proj_dir.is_relative_to(root) and proj_dir != root:
            shutil.rmtree(proj_dir, ignore_errors=True)

    # 3. Clean up .ledgervouch, .mash, and .nexau metadata directory inside the workspace folder if it exists (local user files preserved!)
    if project.local_folder_path and os.path.isdir(project.local_folder_path):
        for hidden_dir in [".ledgervouch", ".mash", ".nexau"]:
            local_meta = os.path.join(project.local_folder_path, hidden_dir)
            if os.path.exists(local_meta):
                shutil.rmtree(local_meta, ignore_errors=True)

    # 4. Delete the project record from database strictly by project ID
    try:
        await engine.delete(ProjectModel, filters=ComparisonFilter.eq("id", project.id))
    except Exception as e:
        logger.error(f"Failed to delete project record {project.id}: {e}")

    invalidate_roots_cache()
    return {
        "status": "success" if not failed_sessions else "success_with_warnings",
        "message": f"Project '{project.name}' deleted successfully ({deleted_sessions_count} sessions removed). Local files preserved.",
        "deleted_sessions_count": deleted_sessions_count,
        "failed_session_ids": failed_sessions,
        "deleted_project_id": project.id,
        "deleted_project_name": project.name,
    }
