# 08 — Post-Production Handoff (DaVinci Resolve)

Use the full-frame raw recording as a **single master source** so all camera moves are crisp, non-destructive, and 100% genuine.

## Timeline Setup
- Timeline resolution: `1920x1080` (if source is `1440p`/`4K`, you get clean lossless zoom headroom up to `1.33x`–`2.0x`).
- Frame rate: match source (`30 fps`).
- Keep raw MKV/WEBM untouched in a `01_RAW` bin.

## Virtual Camera Move Sequence (Keyframe Transform + Ease In/Out)
1. **Establishing (Full View):** `1.0x` centered — clean workbench & Workspaces sidebar (`2–3s`).
2. **Push to Composer:** Ease to `1.35x` anchored bottom-center while typing prompt & clicking Send.
3. **Move to Execution Area:** Pan gently up-center (`1.2x`) as tool activity runs (speed-ramp quiet wait sections to `2x–4x` with subtle label, never hide failures/outcomes).
4. **Focus on Final Summary & Artifact Card:** Ease to `1.25x` showing statutory callout, aligned variance table, and `GSTR2B_Reconciliation.xlsx` deliverable card.
5. **Pull Back on Right Sidebar Open:** Smooth ease back to `1.0x` as the user clicks the workbook pill and the Right Sidebar opens.
6. **Push into Excel Viewer:** Ease to `1.35x` anchored right-center while switching `Summary` → `Reconciliation` → `Exceptions`.
7. **Closing Hold:** Return to `1.0x` split view (`3–4s`) and fade to minimal title card.

## Style Rules
- Use subtle ease-in/ease-out keyframes, clean minimal lower-thirds, and light highlight rectangles only where helpful.
- Avoid 3D tilt/rotation, fake floating UI panels, heavy glows, or fabricated animations.
