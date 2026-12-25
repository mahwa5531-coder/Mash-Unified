# 04 — OBS Studio Configuration

- **Canvas / Base Resolution:** Native monitor 16:9 — prefer `3840x2160` (4K) or `2560x1440` (1440p).
- **Output (Scaled) Resolution:** Same as Base (no downscaling).
- **FPS:** `30` (test `60` only if zero dropped frames and smooth cursor motion).
- **Source:** **Window Capture** targeting `LedgerVouch` (Windows 10/11 capture method: *Windows 10 (1903 and up)*).
- **Cursor:** Capture Cursor = **ON**.
- **Audio:** Mute desktop & mic tracks (add narration/music only in post-production).
- **Recording Format:** **MKV** (crash-safe; remux to MP4 inside OBS after recording via *File → Remux Recordings* if needed).
- **Encoder:** Hardware (`NVENC` / `QuickSync` / `AMF`) or `x264` Veryfast; Rate Control **CQP 16–18** (or **CRF 16–18**).
- **Color Format:** `NV12`, Color Space `Rec. 709`, Color Range `Partial`.
- **Window Hygiene:** Fixed size & position, 100% zoom, Windows Do Not Disturb **ON**, no floating popups/email/personal paths visible.
