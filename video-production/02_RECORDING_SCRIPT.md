# 02 — Recording Script (Exact Operator Steps)

## Pre-Flight
- Close notifications (Windows Do Not Disturb ON), hide personal browser tabs/folders, verify clean `Documents/LedgerVouch_Demo/GST_Reconciliation_April_2026/` contains only: `Purchase_Register.xlsx`, `GSTR2B_Extract.xlsx`, `README.md`.
- Launch LedgerVouch at fixed 16:9 size (native 1440p or 4K), dark theme, 100% UI zoom.

## Continuous Master Take
1. **00:00–00:03** — Hold on clean LedgerVouch workbench (Workspaces visible in left sidebar).
2. **00:03–00:08** — Move cursor deliberately to **Add workspace project** / **New Project**, select `Documents/LedgerVouch_Demo/GST_Reconciliation_April_2026/`.
3. **00:08–00:12** — Confirm **GST Reconciliation April 2026** appears under Workspaces and select it in the composer project scope dropdown.
4. **00:12–00:25** — Click inside the composer (`Audit prompt input`) and **type** (do not paste) the exact GST reconciliation prompt from `06_EXPECTED_RESULTS.md`. Pause 1s.
5. **00:25–00:28** — Click **Send prompt**.
6. **00:28–END** — Keep recording continuously through real execution: reading both workbooks, running deterministic reconciliation, writing `GSTR2B_Reconciliation.xlsx` and `GSTR2B_Reconciliation_Workpaper.md`, and rendering the final summary + deliverable cards.
7. **Post-completion** — Scroll gently to display the full summary table, statutory callouts, and generated deliverable card. Pause 2s.
8. **Open Deliverable** — Click `GSTR2B_Reconciliation.xlsx`. Wait for the right-side Excel viewer to render cleanly. Switch through `Summary` → `Reconciliation` → `Exceptions`.
9. **Closing Hold** — Hold final split view (chat summary + rendered Excel workbook) for 4–5 seconds. Stop recording.

## Detail Pass (Second Recording)
Capture tight pauses for each area using the same dataset:
1. Workspace creation & project selection.
2. Composer typing & submit click.
3. Live tool activity accordion expanded.
4. Generated deliverable card + clickable file pill.
5. Right-side Excel viewer tab switching.
