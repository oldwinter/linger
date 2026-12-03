# Android Automated E2E Testing Guide

This document explains how LingerX Mobile verifies real Android APKs automatically on both local physical/emulated devices and GitHub Actions CI.

## Architecture & Key Technical Choices

### 1. Matching APK ABI to Target CPU Architecture

`mygo` (`v0.10.1-0.20261123162213-5fe46f2dd0be`) packages the Go app as `lib/<abi>/libmygoapp.so` and natively supports three Android ABIs:

| `mygo build -platform` | Android ABI (`ro.product.cpu.abi`) | Target Environment                                                   |
| ---------------------- | ---------------------------------- | -------------------------------------------------------------------- |
| `android/arm64`        | `arm64-v8a`                        | Physical Android phones, Apple Silicon ARM64 emulators, release APKs |
| `android/amd64`        | `x86_64`                           | GitHub Actions `ubuntu-latest` KVM x86_64 Android Emulator           |
| `android/arm`          | `armeabi-v7a`                      | Legacy 32-bit ARM Android devices                                    |

Before calling `adb install`, the E2E harness inspects the APK ZIP archive (`VerifyAPKContainsABI`) to confirm `lib/<device-abi>/libmygoapp.so` is present and fails fast with the exact `mygo build -platform ...` command if an ABI mismatch occurs.

In CI (`.github/workflows/mobile-ci.yml`), `mobile-android-apk-build` continues to verify the release `android/arm64` APK, while `mobile-android-e2e` builds `android/amd64` and boots a KVM-accelerated `system-images;android-34;default;x86_64` emulator on `ubuntu-latest` with emulated front and back cameras (`-camera-back emulated -camera-front emulated`).

### 2. UI Automation on MyGo Release APKs vs. Debug Builds

MyGo renders native UI using OpenGL ES into an Android `SurfaceView`, and its Kotlin host (`SurfaceWindow.kt`) implements a full `AccessibilityNodeProvider` that bridges Go's accessibility tree (roles, labels, bounds, clickable/checked/selected states) into Android's standard accessibility framework.

This enables two complementary driving modes:

1. **Primary Mode — Release APK via `adb` + `uiautomator dump` (Default, Local & CI)**:
   - Drives the exact R8/ProGuard-minified release APK produced by `mygo build -platform android/<arch>`.
   - Queries live accessibility trees (`adb shell uiautomator dump`), matches localized English (`en`) and Simplified Chinese (`zh-Hans`) labels dynamically via `mobile/internal/i18n`, injects real touch events (`adb shell input tap` / `swipe`), and captures composited `SurfaceView` frames (`adb exec-out screencap -p`).
   - Requires zero external frameworks (no Maestro, Appium, or JVM test harness).
2. **Optional Mode — `mygo/plugins/automation` over `adb forward` (Debuggable Builds Only)**:
   - `mygo/plugins/automation` supports Android abstract namespace sockets (`MYGO_AUTOMATION=@lingerx` + `adb forward tcp:<port> localabstract:lingerx`).
   - Because MyGo's Android host (`HostImpl.kt`) only honors `--es mygo.env` when `ApplicationInfo.FLAG_DEBUGGABLE != 0` (Gradle `:app:assembleDebug` via `mygo dev`), `mygo build` release APKs ignore `mygo.env` and strip `plugins/automation`.
   - `mobile/internal/androide2e` includes `AutomationClient` (`DialAutomationTCP`) and `--automation-socket` for debuggable builds while relying on UIAutomator for unmodified release APKs.

### 3. Verification Matrix (7 Phases)

Every run executes 7 sequential phases and writes `<artifacts-dir>/report.json`:

| Phase                   | What It Verifies                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preflight`             | Detects online `adb` device, reads ABI/API/screen size, verifies `lib/<abi>/libmygoapp.so` inside the APK.                                                                                                                                                                                                                                                                                                                             |
| `install_and_manifest`  | Runs `adb install -r -d` (without `-g`), checks `dumpsys package` for all 7 permissions declared in `mobile/mygo.json`, and checks `resolve-activity` for `lingerx://` and `linger://`.                                                                                                                                                                                                                                                |
| `cold_launch_smoke`     | Clears app data (`pm clear`), clears logcat, launches `dev.oldwinter.lingerx.mobile/dev.mygo.MyGoActivity`, waits for process PID and Connect Hub accessibility tree, captures & pixel-validates `01-cold-launch-connect-hub.png`.                                                                                                                                                                                                     |
| `camera_permissions`    | Revokes `CAMERA` (`pm revoke`), verifies `granted=false`, taps **Scan QR Code**, handles any system permission dialog cleanly without crashing; then grants `CAMERA` (`pm grant`), verifies `granted=true`, taps **Scan QR Code**, captures screenshots, dismisses any opened scanner sheet safely, and verifies process survival.                                                                                                     |
| `pairing_deep_link_e2e` | Boots an in-process TLS 1.3 SPKI-pinned Companion + TeamHub test server (`testutil.NewFakeServer(true)`), tunnels it via `adb reverse tcp:<port> tcp:<port>`, delivers `lingerx://pair?v=1&host=127.0.0.1&...` via `am start -a android.intent.action.VIEW`, taps **Pair Link**, asserts server-side `POST /companion/v1/pair` + `GET /v0/tenants/.../rooms` + `GET /v0/events` SSE, and asserts `"Product Launch"` renders on screen. |
| `tab_navigation`        | Taps through **Live**, **Work**, **Library**, and **More** tabs (supporting both bottom dock bar on phones and left Navigation Rail on foldables/tablets), capturing and pixel-validating every screenshot.                                                                                                                                                                                                                            |
| `logcat_audit`          | Saves `logcat-full.txt` and `logcat-app.txt`, and fails if any `FATAL EXCEPTION`, `ANR`, Go `panic:`, native `SIGSEGV`/`SIGABRT`, or TLS SPKI mismatch occurred for `dev.oldwinter.lingerx.mobile`.                                                                                                                                                                                                                                    |

Every screenshot PNG is validated (`InspectScreenshotPNG`) to reject empty, all-black (stuck OpenGL surface), all-white (stuck splash), or single-color frames.

---

## Running Locally on a Physical Android Phone (USB or Wireless `adb`)

### Prerequisites

- `go` (matching `mobile/go.mod`)
- `adb` (`brew install android-platform-tools` on macOS)
- Optional live screen mirror: `scrcpy` (`brew install scrcpy` on macOS)
- For building a fresh APK locally: JDK 17 + Android SDK/NDK + CMake + `mygo` CLI (`go install github.com/egoist/mygo/cmd/mygo@v0.10.1-0.20261123162213-5fe46f2dd0be`)

### 1. Connect the Device & Optional Live Mirror

Enable **USB Debugging** (or **Wireless Debugging**) on your Android phone, connect it, and verify:

```sh
adb devices -l
```

Optional — open `scrcpy` in a second terminal to watch the automated interactions live:

```sh
scrcpy -s <device-serial>
```

### 2. Run the Full E2E Suite

From the repository root (auto-detects `arm64-v8a` / `x86_64`, builds the matching APK via `mygo build`, installs it, and runs all 7 phases):

```sh
make -C mobile test-android-e2e
```

### Common Local Variations

```sh
# Target a specific phone when multiple devices/emulators are connected:
make -C mobile test-android-e2e SERIAL=<device-serial>

# Test a pre-built APK (for example downloaded from CI) without installing Android NDK locally:
make -C mobile test-android-e2e APK=/path/to/lingerx-0.1.0.apk

# Test the APK already installed on the phone (skip build and install):
make -C mobile test-android-e2e ARGS="--skip-install"

# Keep existing paired data on the phone (skip pm clear and deep-link pairing):
make -C mobile test-android-e2e ARGS="--skip-install --keep-app-data --skip-pairing"

# Dry-run argument validation without an attached device:
mobile/scripts/android-e2e.sh --dry-run
```

Artifacts are written to `mobile/.artifacts/android-e2e/` (`report.json`, `01-*.png` through `08-*.png`, `*.xml`, `logcat-full.txt`, `logcat-app.txt`).

---

## Running in GitHub Actions CI

The `mobile-android-e2e` job in [`.github/workflows/mobile-ci.yml`](../../.github/workflows/mobile-ci.yml) runs automatically on pull requests and `main` pushes touching `mobile/**` or `.github/workflows/mobile-ci.yml`, and can also be triggered manually via **Actions -> Mobile Companion CI -> Run workflow** (`workflow_dispatch`).

On every run (pass or fail), CI uploads the `mobile-android-e2e-artifacts` bundle containing:

- `report.json` (structured step timings, device metadata, metrics, and any fatal findings)
- `01-cold-launch-connect-hub.png` through `08-tab-more.png` (and matching UIAutomator `.xml` snapshots)
- `logcat-app.txt`, `logcat-full.txt`, and `emulator.log`

---

## Troubleshooting

- **`APK ... is missing native library lib/x86_64/libmygoapp.so`**: You tried to install an `android/arm64` APK onto an `x86_64` emulator (or vice versa). Rebuild with `make -C mobile build-android-amd64` for x86_64 emulators or `make -C mobile build-android-arm64` for ARM64 phones.
- **`adb devices` shows `unauthorized`**: Unlock the phone screen and accept the RSA USB debugging prompt.
- **`uiautomator dump` fails with idle-state error**: Pass `--disable-animations` (the harness automatically restores your original Android animation scales on exit).
- **Pairing hangs on a physical phone**: Confirm `adb reverse tcp:<port> tcp:<port>` is permitted by the USB/wireless adb connection (wireless adb on Android 11+ supports `adb reverse`; check `adb reverse --list`).
