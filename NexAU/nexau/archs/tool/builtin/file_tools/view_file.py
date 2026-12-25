# Copyright 2026 NexAU Engine
# SPDX-License-Identifier: Apache-2.0
"""
view_file tool - Universal, high-performance polymorphic file and directory viewer.

Directly composes:
- Calamine & Polars fast-bundle engine for spreadsheets (.xlsx, .csv, .parquet)
- Read visual file engine for images, video, and PDFs
- Directory tree engine for folder inspection
- Batch glob engine for wildcard patterns
- Precise 1-indexed line slicing and byte pagination for source code & text
"""

import base64
import logging
from pathlib import Path
from typing import Any

from nexau.archs.main_sub.agent_state import AgentState
from nexau.archs.sandbox import BaseSandbox, SandboxStatus
from nexau.archs.tool.builtin._sandbox_utils import get_sandbox, resolve_path
from nexau.archs.tool.builtin.file_tools.list_directory import list_directory
from nexau.archs.tool.builtin.file_tools.read_many_files import read_many_files
from nexau.archs.tool.builtin.file_tools.read_visual_file import read_visual_file

logger = logging.getLogger(__name__)

DEFAULT_WINDOW_SIZE = 100  # SWE-agent windowing discipline
MAX_LINES_PER_VIEW = 800
MAX_BYTES_PER_VIEW = 46_080

TABULAR_EXTENSIONS = {".xlsx", ".xls", ".csv", ".tsv"}
VISUAL_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tiff", ".tif", ".svg",
    ".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv", ".wmv", ".m4v",
    ".pdf"
}


def _is_visual_file(file_path: str) -> bool:
    return Path(file_path).suffix.lower() in VISUAL_EXTENSIONS


_TABULAR_PREVIEW_NOTICE = (
    "\n\n> **NOTE — Phase 1 Preview Only:** This Markdown rendering is an initial reconnaissance view "
    "to inspect sheets, columns, and sample rows. Do NOT treat it as authoritative for exact cell/row "
    "positions, totals, formulas, or final audit figures. Always verify directly against the source "
    "file using Python (`openpyxl` / `pandas` / `duckdb`) before citing exact coordinates or values."
)


def view_file(
    AbsolutePath: str | None = None,
    file_path: str | None = None,
    path: str | None = None,
    file: str | None = None,
    StartLine: int | None = None,
    start_line: int | None = None,
    EndLine: int | None = None,
    end_line: int | None = None,
    ContentOffset: int | None = None,
    content_offset: int | None = None,
    ByteOffset: int | None = None,
    byte_offset: int | None = None,
    offset: int | None = None,
    sheet_name: str | None = None,
    toolAction: str | None = None,
    toolSummary: str | None = None,
    agent_state: AgentState | None = None,
    sandbox: BaseSandbox | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    """Polymorphic file viewer supporting text, code, spreadsheets, directories, and visual media."""

    target_path = (
        AbsolutePath
        or file_path
        or path
        or file
        or kwargs.get("Path")
        or kwargs.get("File")
        or kwargs.get("filePath")
        or kwargs.get("filepath")
        or kwargs.get("target_path")
        or kwargs.get("target_file")
    )
    if not target_path:
        return {
            "content": "Error: 'file_path' parameter is required for view_file.",
            "returnDisplay": "Error: Missing file_path",
            "isError": True,
        }

    # RFC-0019: permission check in review / restrictive modes
    ctx = kwargs.get("ctx")
    if ctx is not None:
        from nexau.archs.permissions.helpers import check_path_permission
        check_path_permission(ctx, target_path)

    # Normalize aliases
    start = StartLine if StartLine is not None else start_line
    end = EndLine if EndLine is not None else end_line
    offset_val = (
        ContentOffset if ContentOffset is not None
        else (content_offset if content_offset is not None
        else (ByteOffset if ByteOffset is not None
        else (byte_offset if byte_offset is not None else offset)))
    )

    # 1. Check for Batch / Glob Wildcard patterns (*, ?, [)
    if any(char in target_path for char in ["*", "?", "["]):
        return read_many_files(include=[target_path], agent_state=agent_state)

    # Resolve sandbox environment
    if sandbox is None:
        sandbox = get_sandbox(agent_state)

    try:
        resolved_path = resolve_path(target_path, sandbox)
    except PermissionError as e:
        return {
            "content": str(e),
            "returnDisplay": "Error: Permission denied",
            "isError": True,
        }
    except Exception as e:
        return {
            "content": f"Error resolving path: {e}",
            "returnDisplay": "Error resolving path",
            "isError": True,
        }

    # 2. Check if target is a Directory (Fast stat check without 64KB chardet read)
    try:
        is_dir = False
        if Path(resolved_path).is_dir():
            is_dir = True
        elif hasattr(sandbox, "_resolve_path") and sandbox._resolve_path(resolved_path).is_dir():
            is_dir = True
        elif sandbox.file_exists(resolved_path):
            info = sandbox.get_file_info(resolved_path)
            is_dir = getattr(info, "is_directory", False)
        if is_dir:
            return list_directory(dir_path=target_path, agent_state=agent_state)
    except Exception:
        pass

    # Extract extension
    ext = Path(resolved_path).suffix.lower()

    # 3. Tabular Datasets (.xlsx, .xls, .csv, .parquet) -> Calamine Engine
    if ext in [".xlsx", ".xls"]:
        from nexau.ingestion_pipeline.excel_to_md import parse_excel_to_markdown

        proj_id = None
        sess_id = None
        if agent_state:
            ctx = getattr(agent_state, "context", None)
            if ctx is not None:
                ctx_dict = getattr(ctx, "context", None) or (ctx if isinstance(ctx, dict) else {})
                proj_id = ctx_dict.get("project_id")
                sess_id = ctx_dict.get("session_id")

        parsed_md = parse_excel_to_markdown(
            resolved_path,
            project_id=proj_id,
            session_id=sess_id,
            sheet_name=sheet_name,
        )
        return {
            "content": parsed_md + _TABULAR_PREVIEW_NOTICE,
            "returnDisplay": f"Read Excel workbook ({ext}): {Path(target_path).name}",
        }

    if ext in [".csv", ".tsv"]:
        from nexau.ingestion_pipeline.csv_to_md_parquet import parse_csv_to_markdown

        proj_id = None
        sess_id = None
        if agent_state:
            ctx = getattr(agent_state, "context", None)
            if ctx is not None:
                ctx_dict = getattr(ctx, "context", None) or (ctx if isinstance(ctx, dict) else {})
                proj_id = ctx_dict.get("project_id")
                sess_id = ctx_dict.get("session_id")

        parsed_md = parse_csv_to_markdown(
            resolved_path,
            project_id=proj_id,
            session_id=sess_id,
        )
        return {
            "content": parsed_md + _TABULAR_PREVIEW_NOTICE,
            "returnDisplay": f"Read CSV dataset ({ext}): {Path(target_path).name}",
        }

    # 4. Antigravity & Gemini CLI-Grade Native PDF Ingestion Engine
    if ext == ".pdf":
        max_pdf_bytes = 50 * 1024 * 1024  # 50MB limit matching Gemini Files API
        read_res = sandbox.read_file(resolved_path, binary=True)
        if read_res.status != SandboxStatus.SUCCESS:
            error_msg = read_res.error or f"Failed to read PDF file: {target_path}"
            return {"content": f"Error: {error_msg}", "returnDisplay": f"Error: {error_msg}", "isError": True}

        raw_bytes = bytes(read_res.content) if isinstance(read_res.content, (bytes, bytearray)) else b""
        if not raw_bytes:
            return {"content": "Error: PDF file is empty.", "returnDisplay": "PDF file is empty", "isError": True}

        if len(raw_bytes) > max_pdf_bytes:
            error_msg = f"PDF file too large ({len(raw_bytes)} bytes). Maximum size is {max_pdf_bytes} bytes (50MB)."
            return {
                "content": error_msg,
                "returnDisplay": "PDF file too large (exceeds 50MB limit).",
                "isError": True,
            }

        try:
            import io
            from pypdf import PdfReader

            reader = PdfReader(io.BytesIO(raw_bytes))
            num_pages = len(reader.pages)
        except Exception as e:
            return {
                "content": f"Error opening PDF document: {e}",
                "returnDisplay": f"Corrupted or invalid PDF: {Path(target_path).name}",
                "isError": True,
            }

        if num_pages == 0:
            return {
                "content": f"[PDF file '{Path(target_path).name}' contains 0 pages.]",
                "returnDisplay": f"Empty PDF ({Path(target_path).name})",
            }

        # Pure Vision-First Multimodal PDF Engine (Antigravity & Gemini CLI pattern):
        # Renders document pages directly into high-res visual images and converts to base64.
        # Zero brittle text extraction: preserves tables, columns, charts, and geometry natively.
        # ponytail: 10 pages default window protects single-turn context from blowing up on large PDFs
        MAX_SAFE_PAGES = 10
        if start is not None or end is not None:
            p_start = max(1, start if start is not None else 1)
            p_end = min(num_pages, end if end is not None else num_pages)
        else:
            # Default: Send all pages of the document directly to the vision LLM
            p_start = 1
            p_end = min(num_pages, MAX_SAFE_PAGES)

        if p_end < p_start:
            p_end = p_start

        meta_title = getattr(reader.metadata, "title", None) if reader.metadata else None
        title_str = f" - '{meta_title}'" if meta_title else ""
        header_text = (
            f"[PDF Document: {Path(target_path).name}{title_str} ({num_pages} total pages)]\n"
            f"Pages {p_start} to {p_end} ingested with hybrid digital-text & 140 DPI visual engine."
        )
        if p_end < num_pages:
            header_text += (
                f"\n(Displaying pages {p_start} to {p_end}. {num_pages - p_end} more pages remaining. "
                f"Specify start_line={p_end + 1}, end_line={min(num_pages, p_end + MAX_SAFE_PAGES)} to view next window)."
            )

        content_parts: list[dict[str, Any]] = [{"type": "text", "text": header_text}]
        digital_pages = 0
        scanned_pages = 0
        total_b64_bytes = 0
        MAX_B64_BYTES = 1_500_000  # ponytail: keep multimodal payload <= 1.5 MB per call to prevent gateway WinError 10054 resets
        truncated_at_page: int | None = None
        pdfium_doc = None

        try:
            for p_idx in range(p_start - 1, p_end):
                p_no = p_idx + 1
                page_text = (reader.pages[p_idx].extract_text() or "").strip()

                # ponytail: hybrid threshold. >=50 chars indicates native digital text.
                # <50 chars indicates scanned bitmap, seal/signature, invoice, or diagram.
                if len(page_text) >= 50:
                    content_parts.append({
                        "type": "text",
                        "text": f"--- [Page {p_no}: Digital Text] ---\n{page_text}\n",
                    })
                    digital_pages += 1
                else:
                    # 140 DPI + Q=75 (~1158x1638px) halves payload vs 200 DPI while staying sharp for vision models
                    import pypdfium2 as pdfium

                    if pdfium_doc is None:
                        pdfium_doc = pdfium.PdfDocument(raw_bytes)
                    bitmap = pdfium_doc[p_idx].render(scale=140 / 72)
                    pil_img = bitmap.to_pil().convert("RGB")
                    buf = io.BytesIO()
                    pil_img.save(buf, format="JPEG", quality=75)
                    img_b64 = base64.b64encode(buf.getvalue()).decode("utf-8")
                    if scanned_pages >= 1 and total_b64_bytes + len(img_b64) > MAX_B64_BYTES:
                        truncated_at_page = p_no
                        break
                    total_b64_bytes += len(img_b64)
                    content_parts.append({
                        "type": "image",
                        "image_url": f"data:image/jpeg;base64,{img_b64}",
                        "detail": "high",
                    })
                    scanned_pages += 1
            if truncated_at_page is not None:
                content_parts.append({
                    "type": "text",
                    "text": (
                        f"[Payload cap reached at page {truncated_at_page - 1} (~{total_b64_bytes // 1024} KB). "
                        f"Call view_file with start_line={truncated_at_page}, end_line={min(num_pages, truncated_at_page + 2)} to read remaining pages.]"
                    ),
                })
        finally:
            if pdfium_doc is not None:
                pdfium_doc.close()

        if digital_pages > 0 and scanned_pages > 0:
            display_desc = f"Read PDF {Path(target_path).name} (hybrid: {digital_pages} digital text pages, {scanned_pages} visual pages)"
        elif scanned_pages > 0:
            display_desc = f"Read PDF {Path(target_path).name} (rendered {scanned_pages} visual pages for multimodal model)"
        else:
            display_desc = f"Read PDF {Path(target_path).name} ({digital_pages} digital text pages)"

        return {
            "content": content_parts,
            "returnDisplay": display_desc,
        }

    # 5. Multimodal Visual / Media -> Visual Engine
    if ext in VISUAL_EXTENSIONS or _is_visual_file(resolved_path):
        return read_visual_file(
            file_path=target_path,
            agent_state=agent_state,
        )

    # 5. Guard against complex office documents, compiled binaries, databases, and archives
    # ponytail: explicit rejection prevents context flooding with corrupt binary strings
    unsupported_binary_exts = {
        ".docx", ".doc", ".pptx", ".ppt", ".zip", ".tar", ".gz", ".7z", ".rar",
        ".exe", ".bin", ".iso", ".dmg", ".dll", ".so", ".dylib", ".msi", ".sys",
        ".pyc", ".pyo", ".pyd", ".class", ".o", ".obj", ".lib", ".a",
        ".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm", ".sst",
        ".mp3", ".wav", ".aac", ".flac", ".ogg",
        ".parquet",
    }
    if ext == ".parquet":
        return {
            "content": (
                f"Viewing binary columnar file '{Path(target_path).name}' directly is not supported. "
                "Use run_shell_command with Python, DuckDB, or Polars (e.g. python -c \"import duckdb; print(duckdb.read_parquet('...'))\") to query this dataset."
            ),
            "returnDisplay": f"Binary columnar format: {ext} (query via DuckDB/Python)",
            "isError": True,
        }
    if ext in unsupported_binary_exts:
        return {
            "content": (
                f"Viewing binary document or archive '{Path(target_path).name}' ({ext}) is not supported. "
                "MASH natively renders PDF, images, JSON, tabular files (.xlsx, .csv), and text/code files."
            ),
            "returnDisplay": f"Unsupported format: {ext}",
            "isError": True,
        }

    # 6. Source Code & Text Files -> 1-Indexed Line Slicing with SWE-agent windowing
    read_res = sandbox.read_file(resolved_path, binary=True)
    if read_res.status != SandboxStatus.SUCCESS:
        error_msg = read_res.error or f"Failed to read file: {target_path}"
        return {
            "content": f"Error: {error_msg}",
            "returnDisplay": f"Error: {error_msg}",
            "isError": True,
        }

    content_val = read_res.content
    if isinstance(content_val, (bytes, bytearray)):
        raw_bytes = bytes(content_val)
    elif isinstance(content_val, str):
        raw_bytes = content_val.encode("utf-8")
    else:
        raw_bytes = b""

    total_bytes = len(raw_bytes)

    # Case A: Line-based indexing (when offset_val is None)
    if offset_val is None:
        text_content = raw_bytes.decode("utf-8", errors="replace")
        all_lines = text_content.splitlines(keepends=True)
        total_lines = len(all_lines)

        is_unbounded = (start is None and end is None)
        req_start = max(1, start) if start is not None else 1
        if end is not None:
            req_end = min(total_lines, end)
        elif is_unbounded and total_lines > DEFAULT_WINDOW_SIZE:
            req_end = min(total_lines, DEFAULT_WINDOW_SIZE)
        else:
            req_end = min(total_lines, req_start + MAX_LINES_PER_VIEW - 1)

        if req_end < req_start:
            req_end = req_start

        if (req_end - req_start + 1) > MAX_LINES_PER_VIEW:
            req_end = req_start + MAX_LINES_PER_VIEW - 1

        selected_lines = all_lines[req_start - 1 : req_end]

        formatted_chunks = []
        if req_start > 1:
            formatted_chunks.append(f"[({req_start - 1} lines above)]")

        accumulated_chars = 0
        truncated_due_to_budget = False
        for idx, line in enumerate(selected_lines):
            line_no = req_start + idx
            clean_line = line.rstrip("\r\n")
            chunk = f"{line_no:5d} | {clean_line}"
            accumulated_chars += len(chunk) + 1
            if accumulated_chars > MAX_BYTES_PER_VIEW and idx > 0:
                truncated_due_to_budget = True
                break
            formatted_chunks.append(chunk)

        if truncated_due_to_budget:
            formatted_chunks.append(f"\n[Output reached {MAX_BYTES_PER_VIEW} byte limit. Specify narrower StartLine/EndLine window.]")
        elif req_end < total_lines:
            remaining = total_lines - req_end
            next_start = req_end + 1
            next_end = min(total_lines, next_start + DEFAULT_WINDOW_SIZE - 1)
            formatted_chunks.append(
                f"\n[({remaining} more lines below. Use StartLine={next_start}, EndLine={next_end} to view next window)]"
            )

        output_text = "\n".join(formatted_chunks)
        display_info = f"Viewed {target_path}"
        if total_lines > 0:
            display_info += f" (lines {req_start}-{req_end} of {total_lines})"

        return {
            "content": output_text,
            "returnDisplay": display_info,
        }
    else:
        # Case B: Byte-based indexing (when ContentOffset / ByteOffset is explicitly provided)
        byte_start = max(0, offset_val)
        if byte_start >= total_bytes and total_bytes > 0:
            return {
                "content": f"[ContentOffset {byte_start} exceeds total file size ({total_bytes} bytes).]",
                "returnDisplay": f"End of file reached ({total_bytes} bytes)",
            }

        byte_chunk = raw_bytes[byte_start : byte_start + MAX_BYTES_PER_VIEW]
        is_byte_truncated = (byte_start + len(byte_chunk)) < total_bytes

        text_content = byte_chunk.decode("utf-8", errors="replace")
        all_lines = text_content.splitlines(keepends=True)
        total_lines = len(all_lines)

        formatted_chunks = []
        for idx, line in enumerate(all_lines):
            clean_line = line.rstrip("\r\n")
            formatted_chunks.append(clean_line)

        if is_byte_truncated:
            next_offset = byte_start + len(byte_chunk)
            formatted_chunks.append(f"\n[Byte content truncated at {next_offset}/{total_bytes} bytes. Use ContentOffset={next_offset} to view next chunk.]")

        return {
            "content": "\n".join(formatted_chunks),
            "returnDisplay": f"Viewed {target_path} (bytes {byte_start}-{byte_start + len(byte_chunk)} of {total_bytes})",
        }
