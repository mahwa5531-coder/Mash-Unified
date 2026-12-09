import os
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))
sys.path.insert(0, str(Path(__file__).parent.parent.parent / "NexAU"))

from app.routers.artifacts import get_file_content


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.anyio
async def test_file_content_rejects_unregistered_downloads_root() -> None:
    """Local Downloads is not an app workspace unless the user registers it."""
    downloads_dir = Path.home() / "Downloads"
    downloads_dir.mkdir(parents=True, exist_ok=True)
    with pytest.raises(HTTPException) as exc_info:
        await get_file_content(path=str(downloads_dir), engine=None)

    assert exc_info.value.status_code == 403


@pytest.mark.anyio
async def test_file_content_allows_the_app_workspace() -> None:
    response = await get_file_content(path=str(Path(__file__)), engine=None)

    assert "test_file_content_allows_the_app_workspace" in response["content"]


@pytest.mark.anyio
async def test_file_content_missing_file_inside_workspace_returns_404() -> None:
    """N-02: Missing file inside workspace returns 404 with clear message."""
    non_existent = Path(__file__).parent / "non_existent_test_file_12345.txt"
    with pytest.raises(HTTPException) as exc_info:
        await get_file_content(path=str(non_existent), engine=None)
    assert exc_info.value.status_code == 404
    assert "not found on local disk" in exc_info.value.detail


@pytest.mark.anyio
async def test_file_content_missing_file_outside_workspace_returns_404() -> None:
    """Under Desktop Read Model doctrine, missing local files return 404 (not 403)."""
    outside_missing = Path("C:/DefinitelyNonExistentFolder123/non_existent.txt") if os.name == "nt" else Path("/DefinitelyNonExistentFolder123/non_existent.txt")
    with pytest.raises(HTTPException) as exc_info:
        await get_file_content(path=str(outside_missing), engine=None)
    assert exc_info.value.status_code == 404
    assert "not found on local disk" in exc_info.value.detail


@pytest.mark.anyio
async def test_file_content_returns_fresh_etag_on_external_update(tmp_path) -> None:
    """HEAD/GET /files/content returns ETag that updates immediately when disk content changes."""
    import httpx
    import time
    from app.main import app, lifespan

    sample_xlsx = tmp_path / "Basic balance sheet1.xlsx"
    sample_xlsx.write_bytes(b"v1-bytes")
    sample_csv = tmp_path / "trial balance.csv"
    sample_csv.write_text("a,b\n1,2\n", encoding="utf-8")

    async with lifespan(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            res1 = await client.head("/files/content", params={"path": str(sample_xlsx), "raw": "true"})
            assert res1.status_code == 200
            etag1 = res1.headers.get("etag")
            assert etag1

            csv_res1 = await client.head("/files/content", params={"path": str(sample_csv)})
            assert csv_res1.status_code == 200
            csv_etag1 = csv_res1.headers.get("etag")
            assert csv_etag1

            time.sleep(0.02)
            sample_xlsx.write_bytes(b"v2-updated-bytes")
            sample_csv.write_text("a,b\n1,999\n", encoding="utf-8")

            res2 = await client.head("/files/content", params={"path": str(sample_xlsx), "raw": "true"})
            assert res2.status_code == 200
            etag2 = res2.headers.get("etag")
            assert etag2 and etag2 != etag1

            csv_res2 = await client.head("/files/content", params={"path": str(sample_csv)})
            assert csv_res2.status_code == 200
            csv_etag2 = csv_res2.headers.get("etag")
            assert csv_etag2 and csv_etag2 != csv_etag1


def test_collect_tracked_file_mtimes_detects_external_edit(tmp_path) -> None:
    """collect_tracked_file_mtimes detects mtime changes and formats a compact <system_note>."""
    import time
    from app.services.chat_session_prep import (
        collect_tracked_file_mtimes,
        format_external_file_changes_note,
    )

    wb = tmp_path / "Basic balance sheet1.xlsx"
    wb.write_bytes(b"initial")
    ctx = {"working_directory": str(tmp_path), "attached_files": [str(wb)]}

    m1 = collect_tracked_file_mtimes(ctx)
    key = str(wb.resolve()).replace("\\", "/")
    assert key in m1

    time.sleep(0.02)
    wb.write_bytes(b"modified-externally")
    m2 = collect_tracked_file_mtimes(ctx)
    changed = [p for p, mt in m2.items() if p in m1 and m1[p] != mt]
    assert changed == [key]

    note = format_external_file_changes_note(changed)
    assert "<system_note>" in note and "Basic balance sheet1.xlsx" in note
