# SpecterCam Studio

Cross-platform desktop app for macOS (Apple Silicon) and Windows (x64) that combines a 1-click HTTPS/WebSocket capture proxy, live read-only iPhone telemetry, an offline NV12 video-pipeline Oracle, and a searchable run history ledger.

## Features

- **Zero external installs:** Bundles `ffmpeg` (`ffmpeg-static`), a pure JavaScript/TypedArray NV12 analyzer, and a pure-Node HTTP/HTTPS/WSS capture proxy inside the app. No Python, NumPy, `otool`, or `mitmdump` required on macOS or Windows.
- **1-Click Network & WebSocket Capture (`Live Capture`):** Built-in local proxy auto-detects your LAN IP, generates a local Root CA into app data, and displays a scannable QR code + `/ca.crt` profile download URL for standard Safari installation on iOS (never modifies the iOS keychain over SSH). Click **Start Capture** to watch live HTTP/HTTPS request, WebSocket frame, and `detect` mask counters, then **Stop & Analyze** to auto-export a `.har` (with `_webSocketMessages`) and open Oracle Analysis immediately.
- **Built-in Camera Tester Web App (`Camera Tester`):** Hosts a reusable HTTPS mobile camera tester (`https://<lan-ip>:8443/tester` + `http://127.0.0.1:8444/tester` for USB `iproxy`) with a scannable QR code, Front/Rear + device picker, resolution/FPS presets (`640×480 @ 15`, `720p @ 30`, `1080p @ 30`, `Auto/Max`), orientation/framing grid overlay, Snap Frame & 3s Clip checks, and live WebSocket telemetry streamed back into Studio.
- **Live iPhone Connection Bar & Snapshot:** One-click read-only SSH probe shows device model, SpecterCam build version, Mach-O `__text` SHA-256 hash, active clip, pipeline flags, and DEV vs KEYED ship-build status. Native file picker makes selecting an SSH key effortless on macOS and Windows.
- **Visual Offline Oracle (`Oracle Analysis`):** Automatically inspects captured HAR sessions or dropped `.bin` NV12 dumps and `.har` archives (plus 1-click **Load Sample Baseline** for the bundled iPhone 11 real front camera reference). Displays a plain-English verdict summary, 5 color-coded metric cards, a Retina comparison chart, WebSocket `detect` duration bars, `getUserMedia` constraints, SDP codec summary, and 1-click **Export Redacted HAR**.
- **Run History & Side-by-Side Comparison (`Run History`):** Filter by verdict or search text, inspect and edit run details in a slide-over drawer, compare any two runs side by side, and export to CSV or Markdown.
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
