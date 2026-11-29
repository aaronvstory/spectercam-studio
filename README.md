# SpecterCam Studio

Cross-platform desktop application for macOS (Apple Silicon) and Windows (x64) that pairs a live run capture timer with an offline video-pipeline analyzer and run manifest ledger.

## Features

- **Zero external installs:** Bundles `ffmpeg` (`ffmpeg-static`) and a pure JavaScript/TypedArray NV12 analyzer inside the desktop app. Users on Windows and macOS do not need Python, NumPy, or `otool`.
- **Timed Capture Runner:** Start/stop stopwatch (`00:00.0`), run presets (`Control`, `VCam Run 1–3`), verdict and detect-mask pickers, live iPhone SSH telemetry (build version, pure-JS Mach-O `__text` SHA-256, five pipeline tunables, active clip hash), and optional DEV `.spcam_dump_s1` arm/pull.
- **Offline Oracle Analyzer:** Computes all five pipeline metrics (Format/Colorimetry, Cadence, 10-bucket Luma Variance `sigma^2(Y)`, Temporal Lag-1, 2D Radix-2 FFT 8x8 Peak dB, Chroma Siting Lag, and High-Frequency Texture `LapVar` / `HP_E`) both pre-encode and through a deterministic single-thread VP8 roundtrip (`-deadline good -cpu-used 4 -threads 1`) against the bundled iPhone 11 `sensor_arm0.json` reference.
- **Side-by-Side Comparator and Offline HAR Inspector:** Compare Run A against Run B with visual bar charts and inspect offline `.har` archives for redacted HTTP request sequences, SDP/media constraints, and WebSocket detect transitions.
- **Run Manifest Ledger:** Stores every run in `manifest.csv` and `manifest.md` inside the OS app data folder with one-click CSV and Markdown export.

## Download

Get the latest installers from [GitHub Releases](https://github.com/aaronvstory/spectercam-studio/releases):

- **macOS (Apple Silicon):** `SpecterCam-Studio-*-mac-arm64.dmg` or `.zip`
- **Windows (x64):** `SpecterCam-Studio-*-win-x64-nsis.exe` (installer) or `SpecterCam-Studio-*-win-x64-portable.exe` (no install)

## Local development

```bash
npm install
npm test
npm start
```
