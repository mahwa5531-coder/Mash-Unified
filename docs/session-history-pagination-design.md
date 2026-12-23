# Session History, Pagination and Reading Reliability — Engineering Design

**Baseline:** `main` @ `1a725c1`  
**Status:** Implemented & verified with persistent SQLite `session_transcript_entries` projection + incremental `APPEND` (replaces the earlier ephemeral in-memory `_TRANSCRIPT_CACHE`).

---

## A. Existing Architecture

```text
React/Next.js Frontend
  useChatStream.ts / useSessionHistory.ts / streamEventParser.ts / sessionStore.ts
        │
        ▼ HTTP/SSE (limit, offset, before_seq, through_seq, projection_version)
FastAPI Connector
  connector/app/routers/sessions.py
  connector/app/services/session_transcript.py
        │
        ▼ SQLite (authoritative append-only ledger)
NexAU Persistence (AgentRunActionModel / AgentRunActionService)
  load_messages()          → model-facing context (follows compaction REPLACE)
  load_display_messages()  → user-visible transcript (preserves APPEND across compaction)
```

Five distinct sequence/identity domains (never conflated):
1. **SSE stream event sequence** (`after_event_seq`) — in-memory replay cursor for a live run.
2. **Action ledger order** (`(created_at_ns, action_id)`) — durable mutation order in `agent_run_actions`.
3. **Message identity** (`Message.id`) — per-message ID used for UI deduplication and run mapping.
4. **Visible transcript entry index** (`entry_seq`) — 0-based position in the display projection for a snapshot.
5. **Frontend pagination boundary** (`snapshotTotal`, `beforeSeq`, `hasMore`, `projectionVersion`) — client window state.

---

## B. Existing Source-Code Map

| File | Current Responsibility | Key Functions |
| --- | --- | --- |
| `NexAU/nexau/archs/session/models/agent_run_action_model.py` | Append-only SQLite ledger (`agent_run_actions`) with composite indexes on `(user_id, session_id, agent_id, created_at_ns)` | `AgentRunActionModel`, `_monotonic_time_ns()` |
| `NexAU/nexau/archs/session/agent_run_action_service.py` | Event-sourcing reducer separating model vs display history | `load_messages()`, `load_display_messages()`, `persist_append()`, `persist_undo()` |
| `connector/app/routers/sessions.py` | FastAPI transcript & session endpoints | `get_transcript()` |
| `connector/app/services/session_transcript_store.py` | Persistent, rebuildable SQLite read-model (`session_transcript_entries` + `session_transcript_meta`), B-tree indexes, atomic rebuild/append, read-time `shallow_tools` truncation | `ensure_projection_tables()`, `replace_projection_atomically()`, `append_projection_entries_atomically()`, `query_projection_page()`, `has_existing_message_ids()` |
| `connector/app/services/session_transcript.py` | Checks watermark, serves indexed pages, runs incremental `APPEND` fast path when safe, falls back to `load_display_messages()` + atomic rebuild on `UNDO`/clear/edge cases | `load_session_transcript()`, `_try_incremental_projection_append()`, `_hydrate_run_metadata()`, `messages_to_transcript_lines()` |
| `frontend/src/services/sessions.ts` | HTTP client for transcript & session APIs | `fetchTranscript()` |
| `frontend/src/features/chat/state/sessionStore.ts` | Per-session in-memory runtime cache | `SessionRuntimeState`, `getOrCreateSessionState()` |
| `frontend/src/features/chat/hooks/streamEventParser.ts` | Initial transcript rehydration & SSE parsing | `rehydrateSessionTranscript()` |
| `frontend/src/features/chat/hooks/useSessionHistory.ts` | Older-page loading, dedup, pagination state | `loadEarlierTurns()`, `updatePaginationState()` |
| `frontend/src/features/chat/hooks/useChatStream.ts` | Optimistic send, stream lifecycle, end-of-run reconciliation, undo | `handleSendMessage()`, `handleUndo()` |
| `frontend/src/features/chat/components/ChatCanvas.tsx` | Native `overflow-y-auto` scroll container (`0` jumps verified) | `ChatCanvas` |

---

## C. Existing Semantic Invariants

1. `APPEND` appends messages (may contain multiple messages and multiple assistant iterations per turn).
2. Compaction `REPLACE` replaces model context (`load_messages()`) without erasing visible conversation (`load_display_messages()`).
3. User-clear `REPLACE` resets **both** model and visible history.
4. `UNDO` removes the interval `[target_first_action, undo_action)` in both model and display projections; subsequent `APPEND`s remain visible.
5. `RUN_START` without `RUN_END` is `running` only if the live transport reports active; otherwise `interrupted`.
6. `ToolUseBlock` without `ToolResultBlock` is synthesized with `outcome_unknown=True` and rendered as `unknown`.
7. Undo failure returns HTTP `500` and triggers client rollback (`1a725c1`).

---

## D. Defects Identified (Profiled, Not Guessed)

Real phase-by-phase profiling on an isolated SQLite DB (`1,140` action rows, `5,168` logical messages, `2,964` visible lines, **without** `tracemalloc`):

```text
db_load_and_pydantic :  167.2 ms  (44.3%)
sort                 :    1.6 ms  ( 0.4%)
load_display_messages:   17.5 ms  ( 4.6%)
to_transcript_lines  :  151.7 ms  (40.2%)
json_dumps(last 100) :   39.2 ms  (10.4%)
TOTAL                :  377.2 ms
```

1. **Full-session line conversion on every page (Proven):** `messages_to_transcript_lines()` ran on all `2,964` lines (`151.7 ms`) even when requesting only `40` or `100` lines, and repeated full DB loads on every older-page scroll (`~377 ms` per page).
2. **Unnecessary `onStreamEnd` full rebuild (Proven):** `useChatStream.ts` calls `fetchTranscript(sid, 1, true, 0)` after every turn just to read `total`, re-running the full pipeline.
3. **No snapshot cursor / `projection_version` / stale-request generation guard (Proven):** `useSessionHistory.ts` sends mutable `offset`, sets `loadedRawCount = totalHistoryCount` on an empty response (permanently hiding older history on transient empty slice), and does not reject stale responses after session switches.
4. **Streaming rehydration duplicate risk (Proven by inspection):** `streamEventParser.ts:80` concatenates `[...parsedMsgs, ...s.chatMessages]` when `s.isStreaming` is true without deduplicating by message ID.

---

## E. Design Alternatives Evaluated

| Option | Correctness | Complexity / Risk | Performance | Decision |
| --- | --- | --- | --- | --- |
| Keep full rebuild + offset only | Fragile on concurrent/empty | Lowest | `377 ms` every page | Reject |
| Ephemeral LRU in-memory cache (`_TRANSCRIPT_CACHE`) | High while warm | Low | Warm `< 5 ms`, but cold open after restart `~13 s` on `12.5k` msgs | Superseded |
| **Persistent, rebuildable SQLite `session_transcript_entries` + incremental `APPEND` + snapshot cursor contract** | **High** (derived strictly from `agent_run_actions`, watermark-checked, self-healing on corruption) | **Medium (additive `CREATE TABLE IF NOT EXISTS`, 0 migrations to existing tables)** | **Cold open after restart `15.6 ms`, older page `~7 ms` at `12.5k` entries** | **Selected & implemented** |
| Checkpointed reconstruction | Complex on `UNDO` | High | Medium | Reject |

---

## F. Final Contracts

### Backend API (`GET /sessions/{session_id}/transcript`)
Backward-compatible query params:
- `limit: int | None` (page size)
- `offset: int = 0` (legacy tail offset)
- `shallow_tools: bool = False`
- `before_seq: int | None = None` (exclusive 0-based upper index in snapshot; overrides `offset` when supplied)
- `through_seq: int | None = None` (inclusive 0-based upper index captured at initial open)
- `projection_version: str | None = None` (optional client check; mismatch returns `projection_stale: true`)

Response payload (strictly superset of legacy `{lines, total}`):
```json
{
  "lines": [],
  "total": 2964,
  "snapshot_total": 2964,
  "next_before_seq": 2864,
  "has_more": true,
  "projection_version": "1140:act_last:1798033506123"
}
```

### Frontend State (`SessionRuntimeState`)
Existing `loadedRawCount` and `totalHistoryCount` stay synchronized for backward compatibility alongside:
- `nextBeforeSeq: number | null`
- `snapshotTotal: number`
- `hasMore: boolean`
- `projectionVersion: string | null`
- `historyGeneration: number` (monotonically incremented per session load/reset to reject stale async page responses)

---

## G. Migration and Compatibility Plan

- **Additive only** — `CREATE TABLE IF NOT EXISTS session_transcript_entries` and `session_transcript_meta` run lazily on first access; `agent_run_actions` stays untouched as the single authoritative source of truth.
- **100% backward-compatible** with legacy `{lines, total}` callers and existing `ledgervouch.db` files.
- **Crash recovery & rollback:** every rebuild / incremental append runs in a single SQLite transaction. Dropping or corrupting the projection tables self-heals automatically on the next transcript read from `agent_run_actions`.

---

## H. File-by-File Implementation Plan

| File | Change | Reason |
| --- | --- | --- |
| `connector/app/routers/sessions.py` | Pass `before_seq`, `through_seq`, `projection_version` query params | Expose cursor contract |
| `connector/app/services/session_transcript_store.py` | Persistent SQLite `session_transcript_entries` + `session_transcript_meta` with `(session_id, visible, entry_seq DESC)` and `(session_id, message_id)` indexes | `O(log N + K)` cold open & older-page queries |
| `connector/app/services/session_transcript.py` | Watermark check, incremental `APPEND` fast path (`_try_incremental_projection_append()`), shared `_hydrate_run_metadata()`, atomic rebuild fallback, cursor slicing | Eliminate `~13s` restart cold open & `~1-2s` post-turn rebuild |
| `frontend/src/services/sessions.ts` | Support cursor params & return new response fields | Client contract |
| `frontend/src/features/chat/state/sessionStore.ts` | Add `nextBeforeSeq`, `hasMore`, `projectionVersion`, `historyGeneration` | Per-session cursor window |
| `frontend/src/features/chat/hooks/streamEventParser.ts` | Store cursor metadata on initial load; dedup when `s.isStreaming` | Prevent duplicates & capture snapshot |
| `frontend/src/features/chat/hooks/useSessionHistory.ts` | Send `before_seq`, reject stale generation responses, stop setting `loadedRawCount = total` on empty page | Reliable non-advancing pagination |
| `frontend/src/features/chat/hooks/useChatStream.ts` | Sync cursor state safely on `onStreamEnd` without corrupting active older-page boundary | Keep tail accurate |
| `connector/tests/test_session_history_pagination.py` | Focused unit, concurrency, cache-invalidation, cursor, and benchmark tests | Prove all invariants |

---

## I. Risks and Limitations

- **Incremental `APPEND` fallback cases:** `UNDO`, user-clear `REPLACE`, duplicate `message_id`, cross-batch `ToolResultBlock` updates, and appends to an already-started open run intentionally fall back to full atomic rebuild for exact equivalence with `load_display_messages()`.
- **Full evidence preserved:** `session_transcript_entries` stores full (non-shallow) lines; `shallow_tools` truncation is applied strictly at read time to the returned page so opening full tool details never loses data.
- **Frontend memory:** Initial load fetches `limit=100` lines and prepends `40` per "Load earlier" click. There is no DOM virtualization, so scrolling through *thousands* of expanded tool blocks in one tab grows DOM nodes linearly; normal reading stays bounded (~1k nodes on initial load, ~28 MB JS heap).

---

## J. Test & Benchmark Plan

- Run `pytest connector/tests/test_session_history_pagination.py connector/tests/test_compaction_transcript_storage.py connector/tests/test_fault_injection_boundaries.py`.
- Run `tsc --noEmit`, `eslint src --max-warnings=0`, `npm run build --prefix frontend`.
- Re-run `repro_pagination_drift.mjs` (Playwright) and measure cold vs cached page latency on the `5,168`-message fixture (without `tracemalloc`).
