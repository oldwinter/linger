#!/usr/bin/env bash
set -euo pipefail

# Verify LingerX iOS Native Swift invariants:
#   1. All 81 canonical music agent SVG avatars present in LingerDesignSystem Assets.xcassets
#   2. Strict 1:1 Town & Graphite template SVG icon parity across Android drawable/ic_*.xml,
#      iOS Assets.xcassets/Icons/*.imageset, and TownAssetCatalog.generated.swift
#   3. Brand rasters, AppIcon, Geist Variable TTF, and World Radio catalog present
#   4. Strict 1:1 EN vs zh-Hans .strings parity across Localizable.strings and modular feature
#      tables against all Android strings*.xml catalogs, with zero raw CJK in en.lproj/*.strings
#   5. Optional --require-xcframework verification of LingerCore.xcframework slices

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${MOBILE_DIR}/.." && pwd)"
REQUIRE_XCFW=false
SKIP_SWIFT_TESTS=false

for arg in "$@"; do
  case "${arg}" in
    --require-xcframework) REQUIRE_XCFW=true ;;
    --skip-swift-tests) SKIP_SWIFT_TESTS=true ;;
    *)
      echo "Usage: $0 [--require-xcframework] [--skip-swift-tests]" >&2
      exit 2
      ;;
  esac
done

echo "==> [1/6] Checking 81 music agent SVG avatars and Town/Graphite template icons..."
python3 - "${REPO_ROOT}" <<'PY'
import glob, json, os, re, sys

repo = sys.argv[1]
ds_root = os.path.join(repo, "mobile/ios/Packages/LingerDesignSystem/Sources/LingerDesignSystem")
ds_res = os.path.join(ds_root, "Resources")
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
    with open(contents, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not data.get("properties", {}).get("preserves-vector-representation"):
        sys.exit(f"ERROR: Avatar {name} missing preserves-vector-representation")

android_icons = sorted(
    os.path.basename(p).removesuffix(".xml")
    for p in glob.glob(os.path.join(repo, "mobile/android/app/src/main/res/drawable/ic_*.xml"))
)
if len(android_icons) < 63:
    sys.exit(f"ERROR: Expected at least 63 Android ic_*.xml icons, found {len(android_icons)}")

ios_icons = sorted(
    os.path.basename(p).removesuffix(".imageset")
    for p in glob.glob(os.path.join(assets, "Icons", "*.imageset"))
)
missing_ios_icons = sorted(set(android_icons) - set(ios_icons))
extra_ios_icons = sorted(set(ios_icons) - set(android_icons))
if missing_ios_icons or extra_ios_icons:
    sys.exit(
        "ERROR: iOS icon catalog drift against Android drawables "
        f"(run `node mobile/scripts/sync-ios-assets.mjs`): "
        f"missing_in_ios={missing_ios_icons[:10]}, extra_in_ios={extra_ios_icons[:10]}"
    )

for name in android_icons:
    imageset = os.path.join(assets, "Icons", f"{name}.imageset")
    svg = os.path.join(imageset, f"{name}.svg")
    contents = os.path.join(imageset, "Contents.json")
    if not os.path.isfile(svg) or os.path.getsize(svg) == 0:
        sys.exit(f"ERROR: Missing or empty iOS icon SVG: {svg}")
    with open(contents, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    props = data.get("properties", {})
    if not props.get("preserves-vector-representation") or props.get("template-rendering-intent") != "template":
        sys.exit(f"ERROR: Icon {name} must preserve vector representation as template")

catalog_path = os.path.join(ds_root, "Generated/TownAssetCatalog.generated.swift")
if not os.path.isfile(catalog_path):
    sys.exit(f"ERROR: Missing generated Swift asset catalog: {catalog_path}")
with open(catalog_path, "r", encoding="utf-8") as fh:
    catalog_src = fh.read()
enum_match = re.search(r"public enum TownIconName\b[^{]*\{([^}]*)\}", catalog_src, re.S)
if not enum_match:
    sys.exit(f"ERROR: Missing TownIconName enum in {catalog_path}")
catalog_icons = sorted(re.findall(r'case\s+\w+\s*=\s*"(ic_[^"]+)"', enum_match.group(1)))
if catalog_icons != android_icons:
    missing_cat = sorted(set(android_icons) - set(catalog_icons))
    extra_cat = sorted(set(catalog_icons) - set(android_icons))
    sys.exit(
        "ERROR: TownAssetCatalog.generated.swift TownIconName drift "
        f"(run `node mobile/scripts/sync-ios-assets.mjs`): "
        f"missing={missing_cat[:10]}, extra={extra_cat[:10]}"
    )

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

print(f"OK: {len(canonical_avatars)} avatars, {len(android_icons)} template icons, generated Swift catalog, and all brand/font/data assets verified")
PY

echo "==> [2/6] Checking iOS EN vs zh-Hans .strings parity against Android..."
python3 - "${REPO_ROOT}" <<'PY'
import glob, os, re, sys
import xml.etree.ElementTree as ET

repo = sys.argv[1]
android_en = sorted(glob.glob(os.path.join(repo, "mobile/android/app/src/main/res/values/strings*.xml")))
expected_keys = set()
for p in android_en:
    for el in ET.parse(p).getroot().findall("string"):
        key = el.attrib["name"]
        if key in expected_keys:
            sys.exit(f"ERROR: Duplicate Android string key {key!r} in {p}")
        expected_keys.add(key)

ds_res = os.path.join(repo, "mobile/ios/Packages/LingerDesignSystem/Sources/LingerDesignSystem/Resources")
en_dir = os.path.join(ds_res, "en.lproj")
zh_dir = os.path.join(ds_res, "zh-Hans.lproj")

en_tables = sorted(os.path.basename(p) for p in glob.glob(os.path.join(en_dir, "*.strings")))
zh_tables = sorted(os.path.basename(p) for p in glob.glob(os.path.join(zh_dir, "*.strings")))
if en_tables != zh_tables:
    sys.exit(f"ERROR: iOS .strings table drift: en.lproj={en_tables} vs zh-Hans.lproj={zh_tables}")
if "Localizable.strings" not in en_tables:
    sys.exit(f"ERROR: Missing Localizable.strings in {en_dir}")

entry_re = re.compile(r'^"([^"]+)"\s*=\s*"((?:[^"\\]|\\.)*)";$')
cjk_re = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
fmt_re = re.compile(r"%(?:\d+\$)?(?:[-+# 0,(]*\d*(?:\.\d+)?)(?:lld|llu|ld|lu|@|%|f|d|u)")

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

runtime_en = {}
runtime_zh = {}
runtime_table_names = []

for table in en_tables:
    en_path = os.path.join(en_dir, table)
    zh_path = os.path.join(zh_dir, table)
    with open(en_path, "r", encoding="utf-8") as fh:
        en_raw = fh.read()
    if cjk_re.search(en_raw):
        sys.exit(f"ERROR: {en_path} contains raw CJK characters")

    en = parse_strings(en_path)
    zh = parse_strings(zh_path)
    extra_zh = sorted(set(zh) - set(en))
    extra_en = sorted(set(en) - set(zh))
    if extra_zh or extra_en:
        sys.exit(
            f"ERROR: iOS {table} EN/zh-Hans key drift: "
            f"extra_zh={extra_zh[:10]}, extra_en={extra_en[:10]}"
        )
    for key in sorted(en):
        fe = sorted(m for m in fmt_re.findall(en[key]) if m != "%%")
        fz = sorted(m for m in fmt_re.findall(zh[key]) if m != "%%")
        if fe != fz:
            sys.exit(f"ERROR: iOS format placeholder mismatch in {table} for {key!r}: EN={fe} vs ZH={fz}")
        if not en[key].strip() or not zh[key].strip():
            sys.exit(f"ERROR: Empty iOS string value in {table} for {key!r}")

    # iOSExtras.strings is a source table merged into Localizable.strings by sync-ios-assets.mjs.
    if table == "iOSExtras.strings":
        continue
    runtime_table_names.append(table)
    for key, val in en.items():
        if key in runtime_en and (runtime_en[key] != val or runtime_zh[key] != zh[key]):
            sys.exit(
                f"ERROR: Conflicting iOS string value for {key!r} across runtime tables (found in {table})"
            )
        runtime_en[key] = val
        runtime_zh[key] = zh[key]

missing_en = sorted(expected_keys - set(runtime_en))
missing_zh = sorted(expected_keys - set(runtime_zh))
if missing_en or missing_zh:
    sys.exit(
        "ERROR: iOS strings missing Android keys "
        f"(run `node mobile/scripts/sync-ios-assets.mjs`): "
        f"missing_en({len(missing_en)})={missing_en[:10]}, "
        f"missing_zh({len(missing_zh)})={missing_zh[:10]}"
    )

print(
    f"OK: {len(runtime_en)} iOS EN/zh-Hans strings across {len(runtime_table_names)} runtime table(s) "
    f"({', '.join(runtime_table_names)}) verified in 1:1 parity with Android ({len(android_en)} catalogs)"
)
PY

echo "==> [3/6] Checking Wave 8 LiveKit Package.resolved & Info.plist audio/radio config..."
python3 - "${REPO_ROOT}" <<'PY'
import json, os, plistlib, sys

repo = sys.argv[1]
resolved_path = os.path.join(repo, "mobile/ios/Package.resolved")
if not os.path.isfile(resolved_path):
    sys.exit(f"ERROR: Missing SwiftPM lockfile: {resolved_path}")

with open(resolved_path, "r", encoding="utf-8") as fh:
    resolved = json.load(fh)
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
with open(plist_path, "rb") as fh:
    plist = plistlib.load(fh)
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
with open(widget_plist_path, "rb") as fh:
    wplist = plistlib.load(fh)
ext = wplist.get("NSExtension") or {}
if ext.get("NSExtensionPointIdentifier") != "com.apple.widgetkit-extension":
    sys.exit(f"ERROR: {widget_plist_path} missing com.apple.widgetkit-extension point identifier")
if wplist.get("NSSupportsLiveActivities") is not True:
    sys.exit(f"ERROR: {widget_plist_path} must declare NSSupportsLiveActivities = true")

widget_bundle = os.path.join(repo, "mobile/ios/LingerXWidgets/LingerXWidgetBundle.swift")
if not os.path.isfile(widget_bundle) or os.path.getsize(widget_bundle) == 0:
    sys.exit(f"ERROR: Missing LingerXWidgets entry point: {widget_bundle}")

with open(os.path.join(repo, "mobile/ios/project.yml"), "r", encoding="utf-8") as fh:
    project_yml = fh.read()
if "LingerXWidgets:" not in project_yml:
    sys.exit("ERROR: mobile/ios/project.yml must define LingerXWidgets extension target")

print(f"OK: LiveKit client-sdk-swift pinned at {ver}; Info.plist APNs/audio/Live Activities & LingerXWidgets verified")
PY

echo "==> [4/6] Running SwiftPM unit tests for LingerPocketHandoff and LingerEdgeBridge..."
if [[ "${SKIP_SWIFT_TESTS}" == "true" ]]; then
  echo "INFO: Skipping SwiftPM unit tests (--skip-swift-tests)"
elif [[ "$(uname -s)" != "Darwin" ]]; then
  echo "INFO: Skipping Apple-only SwiftPM tests on $(uname -s) (LingerEdgeBridge requires Darwin Network.framework)"
elif command -v swift >/dev/null 2>&1; then
  (cd "${MOBILE_DIR}/native/ios/LingerPocketHandoff" && swift test)
  (cd "${MOBILE_DIR}/native/ios/LingerEdgeBridge" && swift test)
else
  echo "INFO: swift CLI not available in PATH; skipping native SwiftPM tests"
fi

echo "==> [5/6] Checking shell script syntax..."
bash -n "${MOBILE_DIR}/scripts/build-ios-corebridge.sh"
bash -n "${MOBILE_DIR}/scripts/check-ios.sh"
if [[ -f "${MOBILE_DIR}/scripts/check-corebridge-drift.sh" ]]; then
  bash -n "${MOBILE_DIR}/scripts/check-corebridge-drift.sh"
fi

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
