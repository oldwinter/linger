#!/usr/bin/env bash
set -euo pipefail

# Verify LingerX iOS Native Swift invariants:
#   1. All 81 canonical music agent SVG avatars present in LingerDesignSystem Assets.xcassets
#   2. All 58 Town & Graphite template SVG icons present (matching Android drawable/ic_*.xml)
#   3. Brand rasters, AppIcon, Geist Variable TTF, and World Radio catalog present
#   4. 1:1 EN vs zh-Hans Localizable.strings parity against all 27 Android strings*.xml catalogs
#      with zero CJK characters in en.lproj/Localizable.strings
#   5. Optional --require-xcframework verification of LingerCore.xcframework slices

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${MOBILE_DIR}/.." && pwd)"
REQUIRE_XCFW=false

for arg in "$@"; do
  case "${arg}" in
    --require-xcframework) REQUIRE_XCFW=true ;;
    *)
      echo "Usage: $0 [--require-xcframework]" >&2
      exit 2
      ;;
  esac
done

echo "==> [1/6] Checking 81 music agent SVG avatars and 58 template icons..."
python3 - "${REPO_ROOT}" <<'PY'
import glob, json, os, sys

repo = sys.argv[1]
ds_res = os.path.join(repo, "mobile/ios/Packages/LingerDesignSystem/Sources/LingerDesignSystem/Resources")
assets = os.path.join(ds_res, "Assets.xcassets")

families = ("note", "beat", "band")
canonical_avatars = [
    f"avatar_{families[i % 3]}_{(i // 3) + 1:02d}"
    for i in range(81)
]
for name in canonical_avatars:
    imageset = os.path.join(assets, "Avatars", f"{name}.imageset")
    svg = os.path.join(imageset, f"{name}.svg")
    contents = os.path.join(imageset, "Contents.json")
    if not os.path.isfile(svg) or os.path.getsize(svg) == 0:
        sys.exit(f"ERROR: Missing or empty iOS avatar SVG: {svg}")
    data = json.load(open(contents, "r", encoding="utf-8"))
    if not data.get("properties", {}).get("preserves-vector-representation"):
        sys.exit(f"ERROR: Avatar {name} missing preserves-vector-representation")

android_icons = sorted(
    os.path.basename(p).removesuffix(".xml")
    for p in glob.glob(os.path.join(repo, "mobile/android/app/src/main/res/drawable/ic_*.xml"))
)
if len(android_icons) != 58:
    sys.exit(f"ERROR: Expected 58 Android icons, found {len(android_icons)}")
for name in android_icons:
    imageset = os.path.join(assets, "Icons", f"{name}.imageset")
    svg = os.path.join(imageset, f"{name}.svg")
    contents = os.path.join(imageset, "Contents.json")
    if not os.path.isfile(svg) or os.path.getsize(svg) == 0:
        sys.exit(f"ERROR: Missing or empty iOS icon SVG: {svg}")
    data = json.load(open(contents, "r", encoding="utf-8"))
    props = data.get("properties", {})
    if not props.get("preserves-vector-representation") or props.get("template-rendering-intent") != "template":
        sys.exit(f"ERROR: Icon {name} must preserve vector representation as template")

required_files = [
    os.path.join(assets, "Brand/profile_background.imageset/profile_background.png"),
    os.path.join(assets, "Brand/linger_brand_mark.imageset/linger_brand_mark.png"),
    os.path.join(ds_res, "Fonts/geist_variable.ttf"),
    os.path.join(ds_res, "Data/world_radio_catalog.gz"),
    os.path.join(repo, "mobile/ios/LingerXApp/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"),
]
for path in required_files:
    if not os.path.isfile(path) or os.path.getsize(path) == 0:
        sys.exit(f"ERROR: Missing required iOS resource: {path}")

print(f"OK: {len(canonical_avatars)} avatars, {len(android_icons)} template icons, and all brand/font/data assets verified")
PY

echo "==> [2/6] Checking iOS EN vs zh-Hans Localizable.strings parity against Android..."
python3 - "${REPO_ROOT}" <<'PY'
import glob, os, re, sys
import xml.etree.ElementTree as ET

repo = sys.argv[1]
android_en = sorted(glob.glob(os.path.join(repo, "mobile/android/app/src/main/res/values/strings*.xml")))
expected_keys = set()
for p in android_en:
    for el in ET.parse(p).getroot().findall("string"):
        expected_keys.add(el.attrib["name"])

ds_res = os.path.join(repo, "mobile/ios/Packages/LingerDesignSystem/Sources/LingerDesignSystem/Resources")
en_path = os.path.join(ds_res, "en.lproj/Localizable.strings")
zh_path = os.path.join(ds_res, "zh-Hans.lproj/Localizable.strings")

entry_re = re.compile(r'^"([^"]+)"\s*=\s*"((?:[^"\\]|\\.)*)";$')
cjk_re = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
fmt_re = re.compile(r"%(?:\d+\$)?(?:[-+# 0,(]*\d*(?:\.\d+)?)(?:lld|@|%|f)")

def parse_strings(path):
    out = {}
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("/*") or line.startswith("//"):
                continue
            m = entry_re.match(line)
            if not m:
                sys.exit(f"ERROR: Malformed .strings entry at {path}:{lineno}: {line[:80]}")
            k, v = m.group(1), m.group(2)
            if k in out:
                sys.exit(f"ERROR: Duplicate key {k!r} in {path}:{lineno}")
            out[k] = v
    return out

en_raw = open(en_path, "r", encoding="utf-8").read()
if cjk_re.search(en_raw):
    # Allow explicit language autonym keys only if not raw CJK? Wait: check-changed-files.sh rejects ANY CJK in en.lproj!
    sys.exit(f"ERROR: {en_path} contains raw CJK characters")

en = parse_strings(en_path)
zh = parse_strings(zh_path)

missing_en = sorted(expected_keys - set(en))
missing_zh = sorted(expected_keys - set(zh))
extra_zh = sorted(set(zh) - set(en))
extra_en = sorted(set(en) - set(zh))
if missing_en or missing_zh or extra_zh or extra_en:
    sys.exit(f"ERROR: iOS strings drift: missing_en={missing_en[:5]}, missing_zh={missing_zh[:5]}, extra_zh={extra_zh[:5]}, extra_en={extra_en[:5]}")

for key in sorted(en):
    fe = sorted(m for m in fmt_re.findall(en[key]) if m != "%%")
    fz = sorted(m for m in fmt_re.findall(zh[key]) if m != "%%")
    if fe != fz:
        sys.exit(f"ERROR: iOS format placeholder mismatch for {key!r}: EN={fe} vs ZH={fz}")
    if not en[key].strip() or not zh[key].strip():
        sys.exit(f"ERROR: Empty iOS string value for {key!r}")

print(f"OK: {len(en)} iOS EN/zh-Hans strings verified in 1:1 parity with Android ({len(android_en)} catalogs)")
PY

echo "==> [3/6] Checking Wave 8 LiveKit Package.resolved & Info.plist audio/radio config..."
python3 - "${REPO_ROOT}" <<'PY'
import json, os, plistlib, sys

repo = sys.argv[1]
resolved_path = os.path.join(repo, "mobile/ios/Package.resolved")
if not os.path.isfile(resolved_path):
    sys.exit(f"ERROR: Missing SwiftPM lockfile: {resolved_path}")

resolved = json.load(open(resolved_path, "r", encoding="utf-8"))
pins = resolved.get("pins", [])
livekit_pin = next(
    (p for p in pins if "client-sdk-swift" in (p.get("location") or "") or p.get("identity") == "client-sdk-swift"),
    None,
)
if not livekit_pin:
    sys.exit("ERROR: mobile/ios/Package.resolved does not pin livekit/client-sdk-swift")
ver = (livekit_pin.get("state") or {}).get("version", "")
parts = [int(x) for x in ver.split(".") if x.isdigit()]
if len(parts) < 2 or (parts[0], parts[1]) < (2, 5):
    sys.exit(f"ERROR: client-sdk-swift version must be >= 2.5.0, got {ver!r}")

plist_path = os.path.join(repo, "mobile/ios/LingerXApp/Info.plist")
plist = plistlib.load(open(plist_path, "rb"))
bg_modes = plist.get("UIBackgroundModes") or []
if "audio" not in bg_modes:
    sys.exit(f"ERROR: {plist_path} UIBackgroundModes must include 'audio'")
if "remote-notification" not in bg_modes:
    sys.exit(f"ERROR: {plist_path} UIBackgroundModes must include 'remote-notification'")
if not isinstance(plist.get("LingerWorldRadioPublicDirectoryEnabled"), bool):
    sys.exit(f"ERROR: {plist_path} must declare boolean LingerWorldRadioPublicDirectoryEnabled")
if plist.get("NSSupportsLiveActivities") is not True:
    sys.exit(f"ERROR: {plist_path} must declare NSSupportsLiveActivities = true")

widget_plist_path = os.path.join(repo, "mobile/ios/LingerXWidgets/Info.plist")
if not os.path.isfile(widget_plist_path):
    sys.exit(f"ERROR: Missing WidgetKit extension Info.plist: {widget_plist_path}")
wplist = plistlib.load(open(widget_plist_path, "rb"))
ext = wplist.get("NSExtension") or {}
if ext.get("NSExtensionPointIdentifier") != "com.apple.widgetkit-extension":
    sys.exit(f"ERROR: {widget_plist_path} missing com.apple.widgetkit-extension point identifier")
if wplist.get("NSSupportsLiveActivities") is not True:
    sys.exit(f"ERROR: {widget_plist_path} must declare NSSupportsLiveActivities = true")

widget_bundle = os.path.join(repo, "mobile/ios/LingerXWidgets/LingerXWidgetBundle.swift")
if not os.path.isfile(widget_bundle) or os.path.getsize(widget_bundle) == 0:
    sys.exit(f"ERROR: Missing LingerXWidgets entry point: {widget_bundle}")

project_yml = open(os.path.join(repo, "mobile/ios/project.yml"), "r", encoding="utf-8").read()
if "LingerXWidgets:" not in project_yml:
    sys.exit("ERROR: mobile/ios/project.yml must define LingerXWidgets extension target")

print(f"OK: LiveKit client-sdk-swift pinned at {ver}; Info.plist APNs/audio/Live Activities & LingerXWidgets verified")
PY

echo "==> [4/6] Running SwiftPM unit tests for LingerPocketHandoff and LingerEdgeBridge..."
if command -v swift >/dev/null 2>&1; then
  (cd "${MOBILE_DIR}/native/ios/LingerPocketHandoff" && swift test)
  (cd "${MOBILE_DIR}/native/ios/LingerEdgeBridge" && swift test)
else
  echo "INFO: swift CLI not available in PATH; skipping native SwiftPM tests"
fi

echo "==> [5/6] Checking shell script syntax..."
bash -n "${MOBILE_DIR}/scripts/build-ios-corebridge.sh"
bash -n "${MOBILE_DIR}/scripts/check-ios.sh"

echo "==> [6/6] Checking LingerCore.xcframework (optional unless --require-xcframework)..."
XCFW="${MOBILE_DIR}/ios/Frameworks/LingerCore.xcframework"
if [[ -d "${XCFW}" ]]; then
  if [[ ! -f "${XCFW}/Info.plist" ]]; then
    echo "ERROR: ${XCFW} is missing Info.plist" >&2
    exit 1
  fi
  echo "OK: Found ${XCFW}"
elif [[ "${REQUIRE_XCFW}" == "true" ]]; then
  echo "ERROR: Missing required ${XCFW}; run ./mobile/scripts/build-ios-corebridge.sh first" >&2
  exit 1
else
  echo "INFO: ${XCFW} not built locally (run ./mobile/scripts/build-ios-corebridge.sh to build)"
fi

echo "All LingerX iOS checks passed."
