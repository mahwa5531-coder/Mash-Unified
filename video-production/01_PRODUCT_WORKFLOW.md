# 01 — Product Workflow (Verified Source Path)

Repository: `mahwa5531-coder/Mash-Unified` (commit `f0623bb`)

## End-to-End Flow
1. **Desktop Boot:** `electron/main.js` starts `electron/supervisor.js`, which spawns the local FastAPI connector (`connector/app/main.py`) on `127.0.0.1`, polls `/health`, and exposes `window.__MASH_DESKTOP__.apiUrl` + IPC status via `electron/preload.js`.
2. **Workbench Shell:** `frontend/src/app/page.tsx` → `WorkbenchShell.tsx` (3-pane layout: left sidebar, central chat canvas, collapsible right sidebar viewer).
3. **Workspace / Project Selection:**
   - Sidebar (`Sidebar.tsx` → `WorkspacesSection.tsx` → `QuickProjectModal.tsx`) registers a local folder via `POST /api/projects`.
   - Composer scope dropdown binds a new conversation to that registered workspace folder.
4. **Prompt Submission & Live Stream:**
   - `ChatComposer.tsx` submits to `useChatStream.ts` → `streamQuery()` (`frontend/src/services/stream.ts`), calling `POST /stream` on the local connector with `client_request_id` and `after_event_seq`.
   - `connector/app/services/chat_streamer.py` streams AG-UI SSE events (`TEXT_MESSAGE_CONTENT`, `TOOL_CALL_*`, `COMPACTION_*`, `RETRY`, `RUN_FINISHED`).
5. **Activity & Deliverables:**
   - `AssistantMessage.tsx` renders tool activity via `TaskWorkLogAccordion.tsx` / `TimelineRow.tsx`.
   - After turn finalization (`applyStreamCompletion()` in `streamRetryManager.ts`), `ArtifactCard.tsx` / `WorkingPaperCard.tsx` show generated deliverables in chat.
6. **Right-Side Viewer:**
   - Clicking a deliverable opens `RightSidebar.tsx` → `SafeFileViewer.tsx` → `ExcelViewerCard.tsx` → `ExcelViewer.tsx` (`@extend-ai/react-xlsx` `0.23.0`, `readOnly={true}`, `renderScroller` + `.custom-scrollbar`).
   - Authoritative calculations come from Python/DuckDB; the Excel viewer is a read-only preview with an **Open in Excel** action.

## Permission Note
Default mode is **Standard Audit** (requires approval for shell/file writes/web fetch). Local commands execute on the host OS without OS-level sandbox isolation.
