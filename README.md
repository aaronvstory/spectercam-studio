# SpecterCam Studio

Cross-platform desktop app for macOS (Apple Silicon) and Windows (x64) that combines a 1-click HTTPS/WebSocket capture proxy, live read-only iPhone telemetry, an offline NV12 video-pipeline Oracle, and a searchable run history ledger.

## Features

- **Zero external installs:** Bundles `ffmpeg` (`ffmpeg-static`), a pure JavaScript/TypedArray NV12 analyzer, and a pure-Node HTTP/HTTPS/WSS capture proxy inside the app. No Python, NumPy, `otool`, or `mitmdump` required on macOS or Windows.
- **1-Click Network & WebSocket Capture (`Live Capture`):** Built-in local proxy auto-detects your LAN IP, generates a local Root CA into app data, and displays a scannable QR code + `/ca.crt` profile download URL for standard Safari installation on iOS (never modifies the iOS keychain over SSH). Captures WSS and WS frames (including RFC 6455 fragmented continuation frames, RFC 7692 `permessage-deflate`, Socket.IO, and plain JSON `detect`/`liveness` payloads). Click **Stop & Analyze** to write a self-contained run folder (`capture.har` + `oracle.json` + `vendor_report.pdf`) and update `manifest.csv` / `manifest.md` (with optional workspace mirror directory).
- **Built-in Camera Tester Web App (`Camera Tester`):** Hosts a reusable HTTPS mobile camera tester (`https://<lan-ip>:8443/tester` + `http://127.0.0.1:8444/tester` for USB `iproxy`) with a scannable QR code, Front/Rear + device picker, portrait **`480×640 @ 30 (Ingest)`** default preset alongside `640×480 @ 15`, `720p @ 30`, `1080p @ 30`, and `Auto/Max`, orientation/framing grid overlay, Snap Frame & 3s Clip checks, and live WebSocket telemetry streamed back into Studio.
- **Live iPhone Connection Bar & Snapshot:** One-click read-only SSH probe shows device model, SpecterCam build version, Mach-O `__text` SHA-256 hash, active clip, pipeline flags, and DEV vs KEYED ship-build status. Native file picker makes selecting an SSH key effortless on macOS and Windows.
- **Visual Offline Oracle & Vendor PDF 11-Check Parser (`Oracle Analysis`):** Supports both **Ingest (`480×640 @ 30, 936k, 155 frames`)** and **Legacy (`640×480 @ 15, 1000k, 60 frames`)** VP8 profiles, reports exact **Ours/Sensor ratios** (`×` and `Δ dB`) on every metric, detects Bench #2 **24→30 periodic-hold cadence** (`mad_6hz_db`, `mod5_min_ratio`, `hold_dup_frames`) even under grain, inspects WebSocket `detect` transition bars, and parses attached **Vendor Verification PDFs** in pure JS (11 checks per run with **Liveness** as the primary readout).
- **Run History & Side-by-Side Comparison (`Run History`):** Filter by verdict or search text, inspect and attach Vendor PDFs or open run folders directly from the slide-over drawer, compare any two runs side by side, and export to CSV or Markdown.
- **Built-in Auto-Updater:** Checks GitHub Releases (`aaronvstory/spectercam-studio`), streams live download progress, and applies staged updates with Restart & Update on macOS and Windows.

## Download

Get the latest installers from [GitHub Releases](https://github.com/aaronvstory/spectercam-studio/releases):

- **macOS (Apple Silicon):** `SpecterCam-Studio-*-mac-arm64.dmg` or `.zip`
- **Windows (x64):** `SpecterCam-Studio-*-win-x64-nsis.exe` (installer), `.zip`, or `-portable.exe`

## Local development

```bash
npm install
npm test
npm start
```
