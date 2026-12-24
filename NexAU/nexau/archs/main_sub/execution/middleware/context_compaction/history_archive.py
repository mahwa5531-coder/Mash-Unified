# Copyright (c) Nex-AGI. All rights reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
# http://www.apache.org/licenses/LICENSE-2.0
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Durable local history archive writer for context compaction.

Compacted or modified pre-compaction messages plus a boundary marker are
appended to:

    <session-brain>/.system_generated/nexau_history_archive/<namespace>/transcript.jsonl

Externalized base64 images are stored under ``images/`` inside the same
archive directory so the agent can recall both text and visual evidence
using its standard file tools across desktop application restarts.
"""

from __future__ import annotations

import base64 as _b64
import hashlib
import json
import logging
import os
import re
import shutil
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast

from nexau.archs.platform.path_helpers import get_session_brain_dir
from nexau.archs.sandbox.base_sandbox import BaseSandbox, SandboxStatus
from nexau.core.messages import ImageBlock, Message, Role, TextBlock, ToolResultBlock

logger = logging.getLogger(__name__)

ARCHIVE_SUBDIR = "nexau_history_archive"
LEGACY_ARCHIVE_SUBDIR = ".nexau_history_archive"
TRANSCRIPT_FILENAME = "transcript.jsonl"
IMAGES_SUBDIR = "images"
ARCHIVED_IMAGE_URL_PREFIX = "file:"
BOUNDARY_KEY = "_boundary"
PREVIEW_MAX_CHARS = 300
_SAFE_ARCHIVE_COMPONENT_RE = re.compile(r"[^A-Za-z0-9_.-]+")

_PATH_LOCKS_GUARD = threading.Lock()
_PATH_LOCKS: dict[str, threading.Lock] = {}

_MIME_EXT: dict[str, str] = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "image/bmp": "bmp",
    "image/tiff": "tiff",
}


class ArchiveError(RuntimeError):
    """Raised when a required durable archive operation fails."""


def _get_path_lock(path_str: str) -> threading.Lock:
    key = str(Path(path_str).resolve())
    with _PATH_LOCKS_GUARD:
        lock = _PATH_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _PATH_LOCKS[key] = lock
        return lock


def _ext_from_mime(mime: str) -> str:
    return _MIME_EXT.get(mime.lower(), "bin")


def _safe_archive_component(value: Any) -> str:
    """Return a filesystem-safe, human-readable namespace component."""
    if value is None:
        return ""
    safe = _SAFE_ARCHIVE_COMPONENT_RE.sub("_", str(value)).strip("._-")
    return safe[:64]


def _archive_namespace(*, agent_state: Any, sandbox: BaseSandbox) -> str:
    """Build a stable per-agent namespace for compaction history archives."""
    agent_id = agent_state.agent_id if hasattr(agent_state, "agent_id") else None
    sandbox_id = sandbox.sandbox_id
    work_dir = str(sandbox.work_dir) if sandbox.work_dir else ""
    seed = "\0".join(
        [
            sandbox.__class__.__name__,
            str(agent_id or ""),
            str(sandbox_id or ""),
            work_dir,
        ]
    )
    digest = hashlib.sha256(seed.encode("utf-8", errors="replace")).hexdigest()[:12]
    label = "sandbox"
    for raw_label in (agent_id, sandbox_id):
        if raw_label is None:
            continue
        safe_label = _safe_archive_component(raw_label)
        if safe_label:
            label = safe_label
            break
    return f"{label}-{digest}"


def _resolve_session_id(*, agent_state: Any, sandbox: BaseSandbox) -> str | None:
    """Resolve explicit session identity without guessing from work_dir."""
    candidates: list[Any] = [getattr(agent_state, "session_id", None)]
    global_storage = getattr(agent_state, "global_storage", None)
    if global_storage is not None and hasattr(global_storage, "get"):
        try:
            candidates.append(global_storage.get("session_id"))
        except Exception:
            pass
    ctx = getattr(agent_state, "context", None)
    if ctx is not None:
        candidates.append(getattr(ctx, "session_id", None))
    candidates.append(getattr(sandbox, "sandbox_id", None))

    for cand in candidates:
        if isinstance(cand, str) and cand.strip():
            return cand.strip()
    return None


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _extract_image_refs_from_line(line: str) -> list[str]:
    """Extract archive-relative ``images/...`` paths referenced by a JSONL line.

    Supports both legacy ``file:images/...`` and namespace-qualified
    ``file:nexau_history_archive/<namespace>/images/...`` URIs.
    """
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return []
    refs: list[str] = []
    legacy_prefix = f"{ARCHIVED_IMAGE_URL_PREFIX}{IMAGES_SUBDIR}/"
    ns_prefix = f"{ARCHIVED_IMAGE_URL_PREFIX}{ARCHIVE_SUBDIR}/"

    def _walk(node: Any) -> None:
        if isinstance(node, dict):
            url = node.get("url")
            if isinstance(url, str):
                if url.startswith(legacy_prefix):
                    refs.append(url[len(ARCHIVED_IMAGE_URL_PREFIX) :])
                elif url.startswith(ns_prefix):
                    rest = url[len(ns_prefix) :]
                    marker = f"/{IMAGES_SUBDIR}/"
                    idx = rest.find(marker)
                    if idx != -1:
                        refs.append(rest[idx + 1 :])
            for v in node.values():
                _walk(v)
        elif isinstance(node, list):
            for item in node:
                _walk(item)

    _walk(obj)
    return refs


def migrate_legacy_temp_archive(
    *,
    legacy_dir: Path,
    dest_dir: Path,
) -> dict[str, Any]:
    """Idempotently migrate a legacy temp-dir archive into the session brain.

    - Never deletes the legacy source directory.
    - Never blindly overwrites existing destination records.
    - Reconciles unique valid JSONL lines when both locations contain data.
    - Verifies every migrated JSONL line and referenced image exists.
    """
    result: dict[str, Any] = {
        "status": "noop",
        "migrated_lines": 0,
        "migrated_images": 0,
        "conflicts": 0,
    }
    legacy_transcript = legacy_dir / TRANSCRIPT_FILENAME
    dest_transcript = dest_dir / TRANSCRIPT_FILENAME

    if not legacy_transcript.is_file():
        return result

    try:
        raw_legacy = legacy_transcript.read_text(encoding="utf-8")
    except Exception as exc:
        raise ArchiveError(f"Failed to read legacy archive {legacy_transcript}: {exc}") from exc

    legacy_lines: list[str] = []
    corrupt_lines = 0
    for raw_line in raw_legacy.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            json.loads(line)
            legacy_lines.append(line)
        except json.JSONDecodeError:
            corrupt_lines += 1

    if corrupt_lines:
        result["conflicts"] += corrupt_lines
        logger.warning(
            "[HistoryArchiveWriter] Legacy archive %s has %d corrupt/partial line(s); preserving valid records only.",
            legacy_transcript,
            corrupt_lines,
        )

    dest_lines: list[str] = []
    if dest_transcript.is_file():
        raw_dest = dest_transcript.read_text(encoding="utf-8")
        for raw_line in raw_dest.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            try:
                json.loads(line)
                dest_lines.append(line)
            except json.JSONDecodeError:
                result["conflicts"] += 1

    dest_set = set(dest_lines)
    missing_from_dest = [ln for ln in legacy_lines if ln not in dest_set]

    dest_dir.mkdir(parents=True, exist_ok=True)
    # Copy any missing images before appending/writing transcript lines.
    legacy_images = legacy_dir / IMAGES_SUBDIR
    if legacy_images.is_dir():
        dest_images = dest_dir / IMAGES_SUBDIR
        dest_images.mkdir(parents=True, exist_ok=True)
        for src_img in legacy_images.iterdir():
            if not src_img.is_file():
                continue
            dst_img = dest_images / src_img.name
            if not dst_img.exists():
                tmp_img = dst_img.with_name(f".{dst_img.name}.tmp_{os.getpid()}")
                shutil.copy2(src_img, tmp_img)
                os.replace(tmp_img, dst_img)
                result["migrated_images"] += 1

    # Verify referenced images exist before finalizing transcript migration.
    for line in missing_from_dest:
        for rel in _extract_image_refs_from_line(line):
            img_path = dest_dir / rel
            if not img_path.is_file():
                raise ArchiveError(f"Legacy archive migration missing referenced image: {img_path}")

    if not missing_from_dest:
        result["status"] = "already_synced"
        return result

    lock = _get_path_lock(str(dest_transcript))
    with lock:
        combined = dest_lines + missing_from_dest
        payload = "\n".join(combined) + "\n"
        tmp_path = dest_transcript.with_name(f".{dest_transcript.name}.tmp_{os.getpid()}")
        try:
            with open(tmp_path, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, dest_transcript)
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass

    # Verify written transcript is readable and contains all valid JSONL lines.
    verified_lines = [ln for ln in dest_transcript.read_text(encoding="utf-8").splitlines() if ln.strip()]
    for ln in verified_lines:
        json.loads(ln)

    result["status"] = "reconciled" if dest_lines else "migrated"
    result["migrated_lines"] = len(missing_from_dest)
    logger.info(
        "[HistoryArchiveWriter] Legacy archive %s: %d lines, %d images (%s -> %s)",
        result["status"],
        result["migrated_lines"],
        result["migrated_images"],
        legacy_dir,
        dest_dir,
    )
    return result


@dataclass(frozen=True)
class BoundaryRecord:
    """Boundary marker appended at the end of each compaction archive round."""

    round: int
    compacted_at: str
    agent_id: str | None
    run_id: str | None
    trigger_reason: str
    strategy: str
    tokens_before: int | None
    tokens_after: int | None
    removed_message_count: int
    first_message_id: str
    last_message_id: str
    summary_message_id: str | None
    preview: str
    extracted_images: int = 0
    op_id: str | None = None
    source_digest: str | None = None

    def to_line_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "round": self.round,
            "compacted_at": self.compacted_at,
            "agent_id": self.agent_id,
            "run_id": self.run_id,
            "trigger_reason": self.trigger_reason,
            "strategy": self.strategy,
            "tokens_before": self.tokens_before,
            "tokens_after": self.tokens_after,
            "removed_message_count": self.removed_message_count,
            "first_message_id": self.first_message_id,
            "last_message_id": self.last_message_id,
            "summary_message_id": self.summary_message_id,
            "preview": self.preview,
            "extracted_images": self.extracted_images,
        }
        if self.op_id is not None:
            payload["op_id"] = self.op_id
        if self.source_digest is not None:
            payload["source_digest"] = self.source_digest
        return {BOUNDARY_KEY: payload}


class HistoryArchiveWriter:
    """Append-only durable compaction history archive stored in the session brain."""

    def __init__(
        self,
        *,
        sandbox: BaseSandbox,
        archive_dir: str,
        next_round: int = 1,
        total_archived: int = 0,
    ) -> None:
        self._sandbox: BaseSandbox = sandbox
        self._archive_dir = archive_dir
        self._transcript_path = sandbox.join_path(archive_dir, TRANSCRIPT_FILENAME)
        self._next_round = next_round
        self._total_archived = total_archived

    @classmethod
    def from_sandbox(
        cls,
        *,
        agent_state: Any,
        strict: bool = False,
    ) -> HistoryArchiveWriter | None:
        """Build a durable archive writer anchored inside the canonical session brain.

        When ``strict=True``, raises ``ArchiveError`` instead of returning ``None``
        if a sandbox is attached but durable archive setup/migration fails.
        """
        if agent_state is None:
            return None
        get_sb = getattr(agent_state, "get_sandbox", None)  # noqa: B009 - duck-typing
        if not callable(get_sb):
            logger.debug("[HistoryArchiveWriter] agent_state has no get_sandbox; skip.")
            return None

        try:
            sandbox = get_sb()
            if not isinstance(sandbox, BaseSandbox):
                logger.debug("[HistoryArchiveWriter] Sandbox unavailable; skip archiving.")
                return None

            session_id = _resolve_session_id(agent_state=agent_state, sandbox=sandbox)
            if not session_id:
                msg = "Cannot initialize durable history archive: missing stable session_id (refusing OS temp fallback)."
                if strict:
                    raise ArchiveError(msg)
                logger.warning("[HistoryArchiveWriter] %s", msg)
                return None

            namespace = _archive_namespace(agent_state=agent_state, sandbox=sandbox)
            brain_root = get_session_brain_dir(session_id).resolve()
            dest_path = (brain_root / ".system_generated" / ARCHIVE_SUBDIR / namespace).resolve()
            if not _is_within(dest_path, brain_root):
                raise ArchiveError(f"Resolved archive path {dest_path} escapes session brain {brain_root}")

            dest_path.mkdir(parents=True, exist_ok=True)
            archive_dir = str(dest_path)

            # Idempotent migration from legacy OS-temp archive if present.
            try:
                temp_dir = str(sandbox.get_temp_dir() or "")
                if temp_dir:
                    legacy_path = Path(temp_dir) / LEGACY_ARCHIVE_SUBDIR / namespace
                    if legacy_path.is_dir() and legacy_path.resolve() != dest_path:
                        migrate_legacy_temp_archive(legacy_dir=legacy_path, dest_dir=dest_path)
            except ArchiveError:
                raise
            except Exception as mig_exc:
                logger.warning("[HistoryArchiveWriter] Legacy archive check failed: %s", mig_exc)
                if strict:
                    raise ArchiveError(f"Legacy archive migration failed: {mig_exc}") from mig_exc
        except ArchiveError:
            raise
        except Exception as exc:
            if strict:
                raise ArchiveError(f"Archive sandbox setup failed: {exc}") from exc
            logger.warning("[HistoryArchiveWriter] sandbox setup failed: %s", exc)
            return None

        next_round, total_archived = cls._scan_transcript(sandbox, archive_dir)
        logger.info(
            "[HistoryArchiveWriter] Initialized at %s (next_round=%d, prior_archived=%d)",
            archive_dir,
            next_round,
            total_archived,
        )
        return cls(
            sandbox=sandbox,
            archive_dir=archive_dir,
            next_round=next_round,
            total_archived=total_archived,
        )

    @staticmethod
    def _compute_op_identity(archive_dir: str, removed: list[Message]) -> tuple[str, str]:
        """Compute deterministic (op_id, source_digest) for idempotent compaction retries."""
        h = hashlib.sha256()
        for m in removed:
            h.update(str(m.id).encode("utf-8", errors="replace"))
            h.update(b"\0")
            h.update(m.model_dump_json(exclude={"created_at"}).encode("utf-8", errors="replace"))
            h.update(b"\n")
        source_digest = h.hexdigest()
        op_seed = f"{archive_dir}\0{source_digest}".encode("utf-8", errors="replace")
        op_id = hashlib.sha256(op_seed).hexdigest()[:24]
        return op_id, source_digest

    @staticmethod
    def _scan_transcript_full(sandbox: BaseSandbox, archive_dir: str) -> tuple[int, int, dict[str, BoundaryRecord]]:
        """Validate existing transcript.jsonl and return (next_round, total_archived, committed_ops)."""
        path = sandbox.join_path(archive_dir, TRANSCRIPT_FILENAME)
        if not sandbox.file_exists(path):
            return 1, 0, {}
        try:
            res = sandbox.read_file(path, encoding="utf-8", binary=False)
        except Exception as exc:
            raise ArchiveError(f"Failed reading existing archive {path}: {exc}") from exc
        if res.status != SandboxStatus.SUCCESS or not isinstance(res.content, str):
            raise ArchiveError(f"Existing archive unreadable at {path}: status={res.status}")

        non_empty_lines = [raw.strip() for raw in res.content.splitlines() if raw.strip()]
        max_round = 0
        total = 0
        ops: dict[str, BoundaryRecord] = {}
        last_idx = len(non_empty_lines) - 1

        for idx, line in enumerate(non_empty_lines):
            try:
                obj = json.loads(line)
            except json.JSONDecodeError as exc:
                if idx == last_idx:
                    logger.warning(
                        "[HistoryArchiveWriter] Incomplete trailing record detected in %s; preserving bytes untouched: %s",
                        path,
                        exc,
                    )
                    continue
                raise ArchiveError(f"Corrupt interior record at non-empty line {idx + 1} in {path}: {exc}") from exc

            if isinstance(obj, dict) and BOUNDARY_KEY in obj:
                obj_dict: dict[str, Any] = cast("dict[str, Any]", obj)
                b_raw = obj_dict[BOUNDARY_KEY]
                if not isinstance(b_raw, dict):
                    raise ArchiveError(f"Malformed boundary record at line {idx + 1} in {path}")
                bd: dict[str, Any] = cast("dict[str, Any]", b_raw)
                r = bd.get("round")
                if isinstance(r, int) and r > max_round:
                    max_round = r
                removed = bd.get("removed_message_count")
                if isinstance(removed, int):
                    total += removed
                op_id = bd.get("op_id")
                if isinstance(op_id, str) and op_id:
                    ops[op_id] = BoundaryRecord(
                        round=int(r) if isinstance(r, int) else max_round,
                        compacted_at=str(bd.get("compacted_at") or ""),
                        agent_id=bd.get("agent_id") if isinstance(bd.get("agent_id"), str) else None,
                        run_id=bd.get("run_id") if isinstance(bd.get("run_id"), str) else None,
                        trigger_reason=str(bd.get("trigger_reason") or ""),
                        strategy=str(bd.get("strategy") or ""),
                        tokens_before=bd.get("tokens_before") if isinstance(bd.get("tokens_before"), int) else None,
                        tokens_after=bd.get("tokens_after") if isinstance(bd.get("tokens_after"), int) else None,
                        removed_message_count=int(removed) if isinstance(removed, int) else 0,
                        first_message_id=str(bd.get("first_message_id") or ""),
                        last_message_id=str(bd.get("last_message_id") or ""),
                        summary_message_id=bd.get("summary_message_id") if isinstance(bd.get("summary_message_id"), str) else None,
                        preview=str(bd.get("preview") or ""),
                        extracted_images=int(bd.get("extracted_images") or 0),
                        op_id=op_id,
                        source_digest=bd.get("source_digest") if isinstance(bd.get("source_digest"), str) else None,
                    )
        return max_round + 1, total, ops

    @staticmethod
    def _scan_transcript(sandbox: BaseSandbox, archive_dir: str) -> tuple[int, int]:
        """Scan existing transcript.jsonl boundaries to recover (next_round, total_archived)."""
        next_round, total, _ = HistoryArchiveWriter._scan_transcript_full(sandbox, archive_dir)
        return next_round, total

    def write_round(
        self,
        *,
        removed: list[Message],
        tokens_before: int | None,
        tokens_after: int | None,
        trigger_reason: str,
        strategy_name: str,
        run_id: str | None,
        agent_id: str | None,
    ) -> BoundaryRecord | None:
        """Append one compaction round atomically and idempotently.

        Uses a per-path lock + transcript re-scan + op_id idempotency check +
        binary append + ``flush()`` + ``os.fsync()`` and verifies file growth
        and image persistence. Raises ``ArchiveError`` on integrity/conflict
        violations; returns ``None`` on unexpected I/O failure.
        """
        if not removed:
            return None
        op_id, source_digest = self._compute_op_identity(self._archive_dir, removed)
        try:
            lock = _get_path_lock(self._transcript_path)
            with lock:
                # Re-scan under lock so separate writer instances never collide on round numbers.
                round_num, total_archived, committed_ops = self._scan_transcript_full(self._sandbox, self._archive_dir)
                self._next_round = round_num
                self._total_archived = total_archived

                existing = committed_ops.get(op_id)
                if existing is not None:
                    if existing.source_digest is not None and existing.source_digest != source_digest:
                        raise ArchiveError(f"Archive op_id conflict for {op_id}: digest mismatch")
                    logger.info("[HistoryArchiveWriter] Reusing committed archive op_id=%s (round=%d)", op_id, existing.round)
                    return existing

                # 1. Externalize base64 images before serializing JSONL lines.
                processed, extracted_images = self._externalize_images(removed)

                # 2. Build boundary record.
                preview = self._build_preview(removed)
                summary_id = self._find_summary_id(removed)
                record = BoundaryRecord(
                    round=round_num,
                    compacted_at=datetime.now(UTC).isoformat(),
                    agent_id=agent_id,
                    run_id=run_id,
                    trigger_reason=trigger_reason,
                    strategy=strategy_name,
                    tokens_before=tokens_before,
                    tokens_after=tokens_after,
                    removed_message_count=len(removed),
                    first_message_id=str(removed[0].id),
                    last_message_id=str(removed[-1].id),
                    summary_message_id=summary_id,
                    preview=preview,
                    extracted_images=extracted_images,
                    op_id=op_id,
                    source_digest=source_digest,
                )

                # 3. Verify all referenced images exist before writing lines.
                new_lines: list[str] = [m.model_dump_json() for m in processed]
                new_lines.append(json.dumps(record.to_line_dict(), ensure_ascii=False))
                archive_root = Path(self._archive_dir)
                for ln in new_lines:
                    for rel in _extract_image_refs_from_line(ln):
                        if not (archive_root / rel).is_file():
                            raise ArchiveError(f"Externalized image missing on disk: {archive_root / rel}")

                # 4. True append-only write (never reads/rewrites full history).
                transcript = Path(self._transcript_path)
                transcript.parent.mkdir(parents=True, exist_ok=True)
                prefix = b""
                prev_size = 0
                if transcript.exists():
                    prev_size = transcript.stat().st_size
                    if prev_size > 0:
                        with open(transcript, "rb") as rf:
                            rf.seek(-1, os.SEEK_END)
                            if rf.read(1) != b"\n":
                                prefix = b"\n"

                encoded = prefix + ("\n".join(new_lines) + "\n").encode("utf-8")
                with open(transcript, "ab") as af:
                    written = af.write(encoded)
                    af.flush()
                    os.fsync(af.fileno())

                after_size = transcript.stat().st_size
                if written != len(encoded) or after_size < prev_size + len(encoded):
                    raise ArchiveError(
                        f"Archive append verification failed: "
                        f"prev={prev_size}, wrote={written}, expected={len(encoded)}, after={after_size}"
                    )

                self._next_round = round_num + 1
                self._total_archived += len(removed)
                logger.info(
                    "[HistoryArchiveWriter] Round %d archived: %d messages -> %s",
                    round_num,
                    len(removed),
                    transcript,
                )
                return record
        except ArchiveError:
            raise
        except Exception as exc:
            logger.warning("[HistoryArchiveWriter] write_round failed: %s", exc)
            return None

    @property
    def archive_dir(self) -> str:
        return self._archive_dir

    @property
    def archive_subdir_name(self) -> str:
        return ARCHIVE_SUBDIR

    @property
    def transcript_path(self) -> str:
        return self._transcript_path

    @property
    def total_rounds(self) -> int:
        return self._next_round - 1

    @property
    def total_archived(self) -> int:
        return self._total_archived

    def _externalize_images(self, removed: list[Message]) -> tuple[list[Message], int]:
        """Extract base64 ImageBlocks into ``images/{msg_id}-{path}.{ext}``."""

        def _has_b64_image(block: Any) -> bool:
            if isinstance(block, ImageBlock) and block.base64:
                return True
            if isinstance(block, ToolResultBlock) and isinstance(block.content, list):
                return any(isinstance(c, ImageBlock) and c.base64 for c in block.content)
            return False

        needs_processing = any(_has_b64_image(b) for msg in removed for b in msg.content)
        if not needs_processing:
            return removed, 0

        images_dir_abs = self._sandbox.join_path(self._archive_dir, IMAGES_SUBDIR)
        try:
            self._sandbox.create_directory(images_dir_abs, parents=True)
        except Exception as exc:
            raise ArchiveError(f"Cannot create archive images dir {images_dir_abs}: {exc}") from exc

        extracted = 0

        def _externalize_one(msg_id: str, path_label: str, img: ImageBlock) -> ImageBlock:
            nonlocal extracted
            ext = _ext_from_mime(img.mime_type)
            rel = f"{IMAGES_SUBDIR}/{msg_id}-{path_label}.{ext}"
            abs_path = self._sandbox.join_path(self._archive_dir, rel)
            img_bytes = _b64.b64decode(img.base64 or "")
            res = self._sandbox.write_file(
                abs_path,
                img_bytes,
                binary=True,
                create_directories=True,
            )
            if hasattr(res, "status") and res.status != SandboxStatus.SUCCESS:
                raise ArchiveError(f"Failed writing archived image {abs_path}: {res.error}")
            if not Path(abs_path).is_file():
                raise ArchiveError(f"Archived image verification failed: {abs_path}")
            extracted += 1
            namespace = Path(self._archive_dir).name
            return img.model_copy(
                update={
                    "base64": None,
                    "url": f"{ARCHIVED_IMAGE_URL_PREFIX}{ARCHIVE_SUBDIR}/{namespace}/{rel}",
                }
            )

        result: list[Message] = []
        for msg in removed:
            if not any(_has_b64_image(b) for b in msg.content):
                result.append(msg)
                continue

            new_content: list[Any] = []
            for idx, block in enumerate(msg.content):
                if isinstance(block, ImageBlock) and block.base64:
                    new_content.append(_externalize_one(str(msg.id), str(idx), block))
                elif (
                    isinstance(block, ToolResultBlock)
                    and isinstance(block.content, list)
                    and any(isinstance(c, ImageBlock) and c.base64 for c in block.content)
                ):
                    new_inner: list[Any] = []
                    for jdx, inner in enumerate(block.content):
                        if isinstance(inner, ImageBlock) and inner.base64:
                            new_inner.append(_externalize_one(str(msg.id), f"{idx}-{jdx}", inner))
                        else:
                            new_inner.append(inner)
                    new_content.append(block.model_copy(update={"content": new_inner}))
                else:
                    new_content.append(block)

            result.append(msg.model_copy(update={"content": new_content}))
        return result, extracted

    @staticmethod
    def _build_preview(removed: list[Message]) -> str:
        for msg in removed:
            if msg.role in (Role.SYSTEM, Role.FRAMEWORK):
                continue
            text = _extract_text_for_preview(msg)
            if text:
                return text[:PREVIEW_MAX_CHARS]
        return _extract_text_for_preview(removed[0])[:PREVIEW_MAX_CHARS]

    @staticmethod
    def _find_summary_id(removed: list[Message]) -> str | None:
        for msg in removed:
            md = msg.metadata or {}
            if md.get("isSummary") is True or md.get("is_compacted") is True:
                return str(msg.id)
        return None


def _extract_text_for_preview(msg: Message) -> str:
    parts: list[str] = []
    for block in msg.content:
        if isinstance(block, TextBlock):
            parts.append(block.text)
        elif isinstance(block, ToolResultBlock):
            if isinstance(block.content, str):
                parts.append(block.content)
    return " ".join(p.strip() for p in parts if p).strip()


def build_archive_hint(
    *,
    total_archived: int,
    total_rounds: int,
    latest_round: int,
    archive_dir: str,
    transcript_path: str,
) -> str:
    """Build the model-facing recall hint pointing at the durable archive."""
    return (
        f"📁 [Archive] {total_archived} earlier message(s) archived across "
        f"{total_rounds} compaction round(s) (latest: round {latest_round}).\n"
        f"To recall earlier conversation, use your file tools on `{transcript_path}`:\n"
        f"  • `search_file_content` with dir_path `{archive_dir}` to grep for keywords "
        f"(each matched line is a serialized Message)\n"
        f"  • `read_file` on `{transcript_path}` for full chronological view\n"
        f'  • Boundary lines `{{"{BOUNDARY_KEY}": ...}}` mark each compaction round'
    )
