# SpecterCam Studio v1.7.0 UI simplification design

**Date:** 2026-11-30
**Status:** Planned (ship after the first 2x2 study cells complete)
**Scope:** Presentation-only refactor in `src/renderer/`. Zero changes to `manifest.csv` columns, `oracle.json` keys, `studies.json`, `physics_calibration.json`, or backend IPC contracts.

---

## 1. Goals and constraints

1. Reduce top-level navigation from 6 tabs to **3 core tabs** (`Capture`, `Sessions`, `Lab`) plus two lightweight top-bar popovers (`Phone Setup QR`, `Camera Tester`).
2. Make Studio feel calm and natural for **general captures** (any mobile app, Safari flow, HTTP/HTTPS/WebSocket traffic, or camera dump) while keeping every verification, Oracle, study, and calibration tool one click away.
3. Freeze the entire data model (`manifest.csv`, `oracle.json`, `studies.json`, `physics_calibration.json`, and all `studio:*` IPC handlers).
4. Ship a **Classic UI toggle** for one full release (`v1.7.0`) so the operator can revert to the `v1.6.0` layout at any time without losing state.

---

## 2. Information architecture

### Persistent status strip (always visible above the workspace)
One single-line horizontal strip replaces scattered sidebar telemetry cards and duplicated device-flag panels:

`Device (online/offline) · build + __text sha8 · physics[5] + grain · active arm (k/N) · capture state (Ready / Live 00:12.4) · profile (General / Verification)`

- Clicking **Device / build** refreshes or opens SSH settings.
- Clicking **Physics + grain** opens a compact device-vector popover.
- Clicking **Active arm** jumps to that arm in `Lab -> Study` (or lets the operator exit the arm).
- Clicking **Profile** toggles `Auto` / `General` / `Verification` override.
- Because the active arm and active profile stay pinned in this strip on every screen, a wrong profile or forgotten arm is always visible and never silent.

### Top bar
- Brand + version (`v1.7.0`)
- Quick popover buttons: **Phone Setup (QR)** (Wi-Fi proxy + CA install instructions), **Camera Tester** (HTTPS `:8443` QR + live client badge), **Settings** (contains the `Classic UI` toggle).

### Three sidebar tabs
1. **Capture**
   - Clean hero deck: Run name input, `Start Capture` / `Stop & Analyze` primary CTA, stopwatch, and compact live counters (`HTTP/HTTPS`, `WebSocket`, `Detect` shown when `Verification` profile is active).
   - Active arm pill/controls appear inline when a study arm is active (including `Apply Arm Vector` and `Exit Arm`).
   - Three collapsed-by-default drawers below the hero:
     - **Clip Gate & Level Suggestion** (auto-expands when a clip is scored or dropped; shows recommended vs current phone levels and `Apply Recommended Levels`).
     - **Verdict, Eligibility & Manual Files** (run verdict, capture eligibility selector for `Eligible` / `Callback / Access Denied` / `Document Expired`, optional `.bin`/`.har`/`.pdf` dropzones, notes, `Save Offline Run`).
     - **Session Activity Log** (collapsed toggle with unread count badge).
2. **Sessions** (merges `Run History` + `Oracle Analysis`)
   - Master-detail split layout: searchable, filterable session list on the left; selected session view on the right.
   - **Session headline card** (always compact):
     - Primary readout: the three delivered numbers (`luma_std`, `frame_diff`, `near_dup`) + `verdict` + `eligibility` badge (for general traffic-only captures without video, displays `HTTP requests`, `WebSocket frames`, `duration`, and `verdict`).
     - Quick action row: `Open Folder`, `Attach Files / Bundle`, `Compare With...`, `Edit / Delete`.
   - **Artifact-driven panels** (only rendered when the matching files exist for that session):
     - **Traffic (HAR):** shown when `capture.har` exists (HTTP sequence, WebSocket summary, `Export Redacted HAR`).
     - **Video Stream:** shown when `liveness_video.*` or `dump.bin` exists (three delivered numbers beside stored fixture references + band verdict).
     - **Verification Checks:** shown only when `vendor_report.pdf` exists (compact `Liveness` primary badge + `k/11` score).
   - **Per-session "Details" expander** (collapsed by default):
     - Holds the heavy technical panels: 5-bench NV12 + post-VP8 ratio table & comparison chart, SDP codec summary, `getUserMedia` constraints, full 11-check table + multi-attempt PDF history, and raw manifest/device flags.
3. **Lab** (three clean sub-tabs)
   - **Study:** Named-arm study selector, `Export (.md + .json)`, Named-Arm Study Builder (`2x2`, `5-Arm Ablation L2`, `Content Compare`), arm cards with 95% Wilson CI bars + `Apply Vector` + `Run Session`, existing-run assignment bar, and per-arm 11-check matrix.
   - **Pass vs Fail:** Capture stats bar, fixture source-of-truth strip, three-metric pass-vs-fail tracks, head-to-head run comparison, and capture ledger.
   - **Calibration:** Projected-vs-delivered per-arm error table, Bench Prior vs Active curves, `Hint Only (<6/arm)` guardrail badge, `Refit Table on Delivered`, and `Reset to Bench Prior`.

---

## 3. Capture Profile auto-detection rules

Profile resolution order (evaluated live and per session):
1. **Explicit user override** (`General` or `Verification`) takes precedence when pinned; status strip displays `General · pinned` or `Verification · pinned`.
2. **Auto-detect (`Auto`, default):**
   - Resolves to **`Verification · auto`** when any of the following is true:
     - An active study arm is selected (`S.activeStudyArm !== null`), OR
     - Live proxy or loaded HAR contains WebSocket `detect` frames (`detectEvents > 0`), OR
     - The selected/attached run contains a `vendor_report.pdf`.
   - Otherwise resolves to **`General · auto`**.
3. **Safety invariant:** Auto-detection never disables or hides active study arm controls. Selecting an arm from `Lab -> Study` immediately activates `Verification` mode and highlights the arm in the persistent status strip.

---

## 4. Classic UI toggle and frozen data model

- Stored in `settings.json` as `uiMode: 'modern' | 'classic'` (default `'modern'` in `v1.7.0`).
- Toggling `Classic UI` in Settings switches a root attribute (`body[data-ui="classic"]`) and restores the 6-tab sidebar layout with zero restart and zero data migration.
- No files under `src/store.js`, `src/study.js`, `src/calibration.js`, `src/bench.js`, `src/device.js`, `src/har.js`, or `src/pdf_parser.js` change schema.
- Classic mode remains available for all of `v1.7.x` and can be retired in `v1.8.0` after operator sign-off.

---

## 5. Verification plan (when implementation begins)

1. Run existing `npm test` (all 7 suites) unchanged to prove zero backend or schema drift.
2. Add renderer smoke checks covering:
   - Status strip live updates (device, physics + grain, active arm, capture state, profile).
   - Auto-detection switching `General -> Verification` on active study arm, detect frames, or PDF attach, plus explicit override visibility.
   - Artifact-driven session view (traffic-only HAR shows Traffic only; video/dump adds Video Stream; PDF adds Verification Checks; deep panels stay behind the `Details` expander).
   - `Classic UI` toggle switching cleanly back and forth without losing state.
3. Capture offscreen headless Electron screenshots at `1340x860` and narrow `980x660` for `Capture (General)`, `Capture (Verification + Active Arm)`, `Sessions (headline + Details expanded)`, `Lab (Study / Pass vs Fail / Calibration)`, `Phone Setup QR popover`, and `Classic UI`.
4. Run the four-leg review gauntlet before building and installing `v1.7.0`.
