# Visual Evidence — Issue #3062 (R3)

## Bound Commits
- **Before (base)**: `f093dd5dcfea2aaa8d00f052aaf1997e14cc4e81` (identical `privacy-shield-popover.tsx`, `privacy-router.messages.ts`, and `privacy-paused-badge-lingerx.zh-CN.json` to `oldwinter/main` at `daacaaf9eb27cf1671825fa2f5cd32895914281c`)
- **After (candidate R3 HEAD)**: `6873c114384873e6930c7881f3d65ab96be84e7e` (stacked on preserved R2 commit `e6b0f28b234e9851835d033788637aabbb80ebe0` and preserved R1 commit `cd0da53ff29471e1417ea3399d68683974ea9073`)

## Capture Matrix Counts
- **Independent scenarios**: `8`
- **Before + After browser capture runs**: `16` (`8 before` + `8 after`)
- **Raw non-composite PNG files**: `18` (`9 before` + `9 after`; mobile `zh-mobile-off-cold` records both initial viewport and scrolled `-hotrow` frames)
- **Matched before/after visual comparison pairs**: `9` (`7` desktop pairs + `2` mobile frame pairs)
- **Total files in this evidence commit**: `21` (`18` raw PNGs + `before-report.json` + `after-report.json` + `README.md`)

## Evidence Boundary & Uncovered Items
- **Rendered surface**: Real Vite dev bundle (`@linger/web`) rendered in headless Chromium via Playwright on the full route `Settings -> Privacy Airlock` (`RoomShell` -> `SettingsLayout` -> `PrivacyRouterPage` -> `PrivacyAirlockSettingsPanel` -> `PrivacyAirlockControls`) in Engineering Mode (`mode: "expert"`).
- **Mocked HTTP API boundary**: Local `/v0/` HTTP API responses were intercepted with deterministic, desensitized fixtures (`ten_sample_3062`, `comp_sample_3062`, `Sample User`, `Local Workstation`, `Project Aurora`).
- **Daemon passthrough verification**: Server-side `PolicyModeOff` direct passthrough (bypassing L1 rules before inspection) is verified in Go source at `apps/computer/local-daemon/internal/privacy/airlock_proxy.go`:
  - `AirlockRoundTripper.RoundTrip`: `L742-L745` (`PolicyModeOff` guard at `L743-L745`)
  - `AirlockHandler.ServeHTTP`: `L924-L928` (`PolicyModeOff` guard at `L925-L928`)
- **Uncovered items (explicit)**:
  - No live PostgreSQL TeamHub server or Local Computer Daemon process was launched for end-to-end network/SSE vault round-trips during browser capture.
  - `strict` and `permissive` active policy modes, missing `classifierStatus`, saved `local_classifier_enabled=false` under `policyMode="off"`, and toggle click callbacks are verified by automated bilingual Vitest unit and page tests rather than dedicated browser screenshots.
- **Capture integrity**: Every PNG is a raw, unedited browser screenshot (no composite or synthetic images). All `16` runs passed with `0px` horizontal overflow, `0` console errors, and `0` page errors.

## Files (Relative Filenames Only)
- Reports: `before-report.json`, `after-report.json`
- Desktop `1280x860` (`@2x`) — 7 matched pairs:
  1. `before-zh-light-off-cold.png` / `after-zh-light-off-cold.png` (`zh-CN`, Light, `policyMode="off"`, `hot_llm_available=false`)
  2. `before-zh-black-off-cold.png` / `after-zh-black-off-cold.png` (`zh-CN`, Black/Dark, `policyMode="off"`, `hot_llm_available=false`)
  3. `before-en-light-off-cold.png` / `after-en-light-off-cold.png` (`en`, Light, `policyMode="off"`, `hot_llm_available=false`)
  4. `before-en-black-off-cold.png` / `after-en-black-off-cold.png` (`en`, Black/Dark, `policyMode="off"`, `hot_llm_available=false`)
  5. `before-zh-light-off-hot.png` / `after-zh-light-off-hot.png` (`zh-CN`, Light, `policyMode="off"`, `hot_llm_available=true`)
  6. `before-zh-light-active-cold.png` / `after-zh-light-active-cold.png` (`zh-CN`, Light, `policyMode="standard"`, `hot_llm_available=false`)
  7. `before-en-light-active-hot.png` / `after-en-light-active-hot.png` (`en`, Light, `policyMode="standard"`, `hot_llm_available=true`)
- Mobile `375x812` (`@2x`) — 2 matched frame pairs (1 independent scenario):
  8. `before-zh-mobile-off-cold.png` / `after-zh-mobile-off-cold.png` (initial viewport)
  9. `before-zh-mobile-off-cold-hotrow.png` / `after-zh-mobile-off-cold-hotrow.png` (scrolled to hot-model row)
