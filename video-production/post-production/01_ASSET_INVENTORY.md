# 01 — Asset Inventory (Original Raw Recordings)

All recordings are stored untouched outside git in the session artifact directory.
*(Note: `ffmpeg`/`ffprobe` are not installed on this machine; durations and timings below are verified directly from Playwright recording logs and inspected keyframes. Install FFmpeg before running batch remux/contact-sheet commands.)*

| Filename | Path | Size | Resolution | Format | Audio | Duration | Quality / Status |
|---|---|---:|---|---|---|---|---|
| `page@88da3333aab0c8495ee4ae0384733fa7.webm` | `gst_demo_video_raw/` | `11.54 MB` | `1600×900` (16:9) | WebM (VP8) | None (silent) | `~184s` | **Primary master take** — clean workbench, project selection, human-paced prompt typing, live execution, final summary, clickable deliverable pills. |
| `page@c84a0e1d23af22755ab934d6087a5dcf.webm` | `gst_demo_video_raw/` | `0.41 MB` | `1600×900` (16:9) | WebM (VP8) | None (silent) | `~17s` | Superseded viewer test (project scope was unbound, showed *Unable to preview workbook* — **do not use**). |
| `page@5909fe46188585e6b9350e742fba2ccf.webm` | `gst_demo_video_raw/` | `1.54 MB` | `1600×900` (16:9) | WebM (VP8) | None (silent) | `~23.5s` | **Supplementary Excel viewer clip** — opens real `GSTR2B_Reconciliation.xlsx` and switches `Summary` → `Reconciliation` → `Exceptions`. *(QA note below: dark-mode pastel fills show white-on-pastel low contrast!)* |

## Verified Keyframes (from Primary Master Take)
- `gst_demo_1_project_selected.png` (`+14.1s`): Clean dark workbench, `GST Reconciliation April 2026` selected in both sidebar and composer scope.
- `gst_demo_2_prompt_typed.png` (`+34.9s`): Full GST prompt typed naturally inside composer before clicking Send.
- `gst_demo_3_running.png` (`+47.7s`): Live execution activity (`Working · 2 files`, `Inspecting source workbook structures ...`).
- `gst_demo_4_summary.png` (`+180.2s`): Completed draft summary with `Part 5: Limitations`, `Part 6: Deliverables`, and clickable `GSTR2B_Reconciliation.xlsx` + `GSTR2B_Reconciliation_Workpaper.md` pills.

## Privacy / Hygiene Check
- Demo identity: `Audit Partner` / `demo@ledgervouch.local` (no personal email or client data).
- Dataset: fictional `DEMO-GSTIN-*` records only.
- Notifications / unrelated windows: None.
