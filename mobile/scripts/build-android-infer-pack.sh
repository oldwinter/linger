#!/usr/bin/env bash
set -euo pipefail

# Package the signed Android Inference Base Pack Split APK (split="infer_pack_base_arm64")
# containing the pinned `oldwinter/linger-infer-android` v0.2.0 native runtime libraries:
#   - liblinger_infer.so
#   - liblinger_infer_jni.so
#
# Enforces:
#   - Exact pinned upstream tarball URL + SHA-256 verification
#   - min_android_api = 29 (Android 10+ Vulkan 1.1)
#   - 16 KB ELF PT_LOAD alignment, path-free DT_NEEDED, zero libomp.so linkage
#   - zipalign -c -P 16 4 and apksigner certificate match against the base APK
#
# Usage:
#   ./mobile/scripts/build-android-infer-pack.sh [--variant release|debug] [--abi arm64-v8a]
#       [--base-apk <path>] [--tarball <path>] [--libs-dir <dir>] [--out-dir <dir>]
#       [--apk-filename <name.apk>] [--uncompressed]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ANDROID_DIR="${MOBILE_DIR}/android"

LINGER_INFER_ENGINE_VERSION="0.2.0"
LINGER_INFER_ARCHIVE_NAME="linger-infer-android-0.2.0-arm64-v8a.tar.gz"
LINGER_INFER_ARCHIVE_URL="https://github.com/oldwinter/linger-infer-android/releases/download/v0.2.0/${LINGER_INFER_ARCHIVE_NAME}"
LINGER_INFER_ARCHIVE_SHA256="b024bd7b28e134c764518b9eaac5b632c1cba1657cef8c140280f62bee53576e"
SPLIT_NAME="infer_pack_base_arm64"
MIN_ANDROID_API="29"

VARIANT="release"
ABI="arm64-v8a"
BASE_APK=""
TARBALL_PATH=""
LIBS_DIR=""
OUT_DIR=""
APK_FILENAME_OVERRIDE=""
UNCOMPRESSED="false"
RESOLVE_SDK_TOOLS_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --variant)
      VARIANT="$2"
      shift 2
      ;;
    --abi)
      ABI="$2"
      shift 2
      ;;
    --base-apk)
      BASE_APK="$2"
      shift 2
      ;;
    --tarball)
      TARBALL_PATH="$2"
      shift 2
      ;;
    --libs-dir)
      LIBS_DIR="$2"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --apk-filename)
      APK_FILENAME_OVERRIDE="$2"
      shift 2
      ;;
    --uncompressed)
      UNCOMPRESSED="true"
      shift
      ;;
    --resolve-sdk-tools)
      RESOLVE_SDK_TOOLS_DIR="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '3,20p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

resolve_highest_build_tools_dir() {
  local sdk_root="$1"
  python3 - "${sdk_root}" <<'PY'
import os, re, sys

root = os.path.join(sys.argv[1], "build-tools")
preferred = os.path.join(root, "36.0.0")
if os.path.isdir(preferred):
    print(preferred)
    sys.exit(0)
if not os.path.isdir(root):
    sys.exit(0)

def natural_tokens(text):
    return tuple(
        (0, int(part)) if part.isdigit() else (1, part.lower())
        for part in re.split(r"(\d+)", text)
        if part
    )

def version_key(name):
    m = re.match(r"^(\d+(?:\.\d+)*)(?:[- ](.+))?$", name)
    if m:
        nums = tuple(int(p) for p in m.group(1).split("."))
        is_final = 1 if m.group(2) is None else 0
        suffix = natural_tokens(m.group(2) or "")
        return (1, nums, is_final, suffix)
    return (0, (), 0, natural_tokens(name))

candidates = [
    entry
    for entry in os.listdir(root)
    if os.path.isdir(os.path.join(root, entry))
]
if candidates:
    best = max(candidates, key=version_key)
    print(os.path.join(root, best))
PY
}

resolve_highest_android_jar() {
  local sdk_root="$1"
  python3 - "${sdk_root}" <<'PY'
import os, re, sys

root = os.path.join(sys.argv[1], "platforms")
preferred = os.path.join(root, "android-36", "android.jar")
if os.path.isfile(preferred):
    print(preferred)
    sys.exit(0)
if not os.path.isdir(root):
    sys.exit(0)

def natural_tokens(text):
    return tuple(
        (0, int(part)) if part.isdigit() else (1, part.lower())
        for part in re.split(r"(\d+)", text)
        if part
    )

def platform_key(name):
    m = re.match(r"^android-(\d+(?:\.\d+)*)(?:[- ](.+))?$", name)
    if m:
        nums = tuple(int(p) for p in m.group(1).split("."))
        is_final = 1 if m.group(2) is None else 0
        suffix = natural_tokens(m.group(2) or "")
        return (1, nums, is_final, suffix)
    return (0, (), 0, natural_tokens(name))

candidates = [
    entry
    for entry in os.listdir(root)
    if os.path.isfile(os.path.join(root, entry, "android.jar"))
]
if candidates:
    best = max(candidates, key=platform_key)
    print(os.path.join(root, best, "android.jar"))
PY
}

if [[ -n "${RESOLVE_SDK_TOOLS_DIR}" ]]; then
  printf 'BUILD_TOOLS_DIR=%s\n' "$(resolve_highest_build_tools_dir "${RESOLVE_SDK_TOOLS_DIR}")"
  printf 'ANDROID_JAR=%s\n' "$(resolve_highest_android_jar "${RESOLVE_SDK_TOOLS_DIR}")"
  exit 0
fi

case "${VARIANT}" in
  release|debug) ;;
  *)
    echo "Unsupported --variant: ${VARIANT} (expected release or debug)" >&2
    exit 2
    ;;
esac

if [[ "${ABI}" != "arm64-v8a" ]]; then
  echo "Unsupported --abi: ${ABI} (${SPLIT_NAME} currently supports arm64-v8a only)" >&2
  exit 2
fi

if [[ -z "${BASE_APK}" ]]; then
  BASE_APK="${ANDROID_DIR}/app/build/outputs/apk/${VARIANT}/app-${VARIANT}.apk"
fi
if [[ ! -f "${BASE_APK}" ]]; then
  echo "Error: base APK not found: ${BASE_APK}" >&2
  echo "Build the base APK first (e.g. ./gradlew :app:assembleRelease or :app:assembleDebug)." >&2
  exit 1
fi

if [[ -z "${OUT_DIR}" ]]; then
  OUT_DIR="${ANDROID_DIR}/app/build/outputs/infer-pack/${VARIANT}"
fi

resolve_sdk_home() {
  if [[ -n "${ANDROID_HOME:-}" && -d "${ANDROID_HOME}" ]]; then
    printf '%s\n' "${ANDROID_HOME}"
    return 0
  fi
  if [[ -n "${ANDROID_SDK_ROOT:-}" && -d "${ANDROID_SDK_ROOT}" ]]; then
    printf '%s\n' "${ANDROID_SDK_ROOT}"
    return 0
  fi
  if [[ -d "${HOME}/Library/Android/sdk" ]]; then
    printf '%s\n' "${HOME}/Library/Android/sdk"
    return 0
  fi
  if [[ -d "/opt/homebrew/share/android-commandlinetools" ]]; then
    printf '%s\n' "/opt/homebrew/share/android-commandlinetools"
    return 0
  fi
  return 1
}

SDK_HOME="$(resolve_sdk_home || true)"
if [[ -z "${SDK_HOME}" ]]; then
  echo "Error: Android SDK not found. Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
  exit 1
fi

BUILD_TOOLS_DIR="$(resolve_highest_build_tools_dir "${SDK_HOME}")"
AAPT2="${BUILD_TOOLS_DIR}/aapt2"
ZIPALIGN="${BUILD_TOOLS_DIR}/zipalign"
APKSIGNER="${BUILD_TOOLS_DIR}/apksigner"
ANDROID_JAR="$(resolve_highest_android_jar "${SDK_HOME}")"

for tool in "${AAPT2}" "${ZIPALIGN}" "${APKSIGNER}"; do
  if [[ ! -x "${tool}" ]]; then
    echo "Error: required Android build tool missing: ${tool}" >&2
    exit 1
  fi
done
if [[ ! -f "${ANDROID_JAR}" ]]; then
  echo "Error: android.jar not found under ${SDK_HOME}/platforms" >&2
  exit 1
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum <"$1" | cut -d' ' -f1
  else
    shasum -a 256 <"$1" | cut -d' ' -f1
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

if [[ -z "${LIBS_DIR}" ]]; then
  if [[ -z "${TARBALL_PATH}" ]]; then
    CACHE_DIR="${LINGER_INFER_CACHE_DIR:-${ANDROID_DIR}/app/build/intermediates/infer-pack-cache}"
    mkdir -p "${CACHE_DIR}"
    TARBALL_PATH="${CACHE_DIR}/${LINGER_INFER_ARCHIVE_NAME}"
    if [[ ! -f "${TARBALL_PATH}" ]] || [[ "$(sha256_of "${TARBALL_PATH}")" != "${LINGER_INFER_ARCHIVE_SHA256}" ]]; then
      echo "==> Downloading pinned ${LINGER_INFER_ARCHIVE_NAME} (v${LINGER_INFER_ENGINE_VERSION})..."
      part="${TARBALL_PATH}.part.$$"
      curl -fsSL --retry 3 --connect-timeout 30 --max-time 300 -o "${part}" "${LINGER_INFER_ARCHIVE_URL}"
      mv "${part}" "${TARBALL_PATH}"
    fi
  fi

  ACTUAL_SHA256="$(sha256_of "${TARBALL_PATH}")"
  if [[ "${ACTUAL_SHA256}" != "${LINGER_INFER_ARCHIVE_SHA256}" ]]; then
    echo "Error: SHA-256 mismatch for ${TARBALL_PATH}" >&2
    echo "  expected: ${LINGER_INFER_ARCHIVE_SHA256}" >&2
    echo "  actual:   ${ACTUAL_SHA256}" >&2
    exit 1
  fi
  echo "OK: Verified ${LINGER_INFER_ARCHIVE_NAME} SHA-256 (${ACTUAL_SHA256})"

  EXTRACT_DIR="${TMP_DIR}/extracted"
  mkdir -p "${EXTRACT_DIR}"
  tar -xzf "${TARBALL_PATH}" -C "${EXTRACT_DIR}"

  LIBS_DIR="${TMP_DIR}/libs/${ABI}"
  mkdir -p "${LIBS_DIR}"
  for lib in liblinger_infer.so liblinger_infer_jni.so; do
    found="$(find "${EXTRACT_DIR}" -type f -name "${lib}" | head -n 1)"
    if [[ -z "${found}" || ! -s "${found}" ]]; then
      echo "Error: ${lib} not found inside ${TARBALL_PATH}" >&2
      exit 1
    fi
    cp "${found}" "${LIBS_DIR}/${lib}"
  done
fi

REQUIRED_LIBS=(
  "liblinger_infer.so"
  "liblinger_infer_jni.so"
)

echo "==> Verifying 16 KB ELF page alignment, path-free DT_NEEDED, and zero libomp.so..."
for lib in "${REQUIRED_LIBS[@]}"; do
  lib_path="${LIBS_DIR}/${lib}"
  if [[ ! -s "${lib_path}" ]]; then
    echo "Error: missing native library: ${lib_path}" >&2
    exit 1
  fi
  bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-elf "${lib_path}"
done

BADGING="$("${AAPT2}" dump badging "${BASE_APK}")"
read -r PKG_NAME VERSION_CODE VERSION_NAME TARGET_SDK < <(
  python3 - "${BADGING}" <<'PY'
import re, sys

text = sys.argv[1]
pkg_m = re.search(r"package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']+)'", text)
if not pkg_m:
    sys.exit("ERROR: failed to parse package badging from base APK")
tgt_m = re.search(r"targetSdkVersion:'(\d+)'", text)
print(
    pkg_m.group(1),
    pkg_m.group(2),
    pkg_m.group(3),
    tgt_m.group(1) if tgt_m else "36",
)
PY
)

BASE_CERT_SHA256="$("${APKSIGNER}" verify --print-certs "${BASE_APK}" | awk '/certificate SHA-256 digest:/ {print tolower($NF); exit}')"
if [[ -z "${BASE_CERT_SHA256}" ]]; then
  echo "Error: failed to read signing certificate SHA-256 from ${BASE_APK}" >&2
  exit 1
fi

EXTRACT_NATIVE_LIBS="true"
if [[ "${UNCOMPRESSED}" == "true" ]]; then
  EXTRACT_NATIVE_LIBS="false"
fi

cat >"${TMP_DIR}/AndroidManifest.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${PKG_NAME}"
    android:versionCode="${VERSION_CODE}"
    android:versionName="${VERSION_NAME}"
    split="${SPLIT_NAME}">
    <uses-sdk android:minSdkVersion="${MIN_ANDROID_API}" android:targetSdkVersion="${TARGET_SDK}" />
    <application
        android:hasCode="false"
        android:extractNativeLibs="${EXTRACT_NATIVE_LIBS}" />
</manifest>
XML

echo "==> Linking ${SPLIT_NAME} Split APK manifest (${PKG_NAME} v${VERSION_NAME} code=${VERSION_CODE} minSdk=${MIN_ANDROID_API})..."
"${AAPT2}" link \
  --manifest "${TMP_DIR}/AndroidManifest.xml" \
  -I "${ANDROID_JAR}" \
  -o "${TMP_DIR}/split_proto.apk"

python3 - "${TMP_DIR}/split_proto.apk" "${LIBS_DIR}" "${ABI}" "${TMP_DIR}/split_unsigned.apk" "${UNCOMPRESSED}" <<'PY'
import os, sys, zipfile

proto_apk, libs_dir, abi, out_apk, uncomp_raw = sys.argv[1:6]
uncompressed = uncomp_raw == "true"
lib_names = [
    "liblinger_infer.so",
    "liblinger_infer_jni.so",
]
fixed_time = (2020, 1, 1, 0, 0, 0)

with zipfile.ZipFile(proto_apk, "r") as zin, zipfile.ZipFile(out_apk, "w") as zout:
    for info in zin.infolist():
        zi = zipfile.ZipInfo(info.filename, date_time=fixed_time)
        zi.compress_type = info.compress_type
        zout.writestr(zi, zin.read(info.filename))
    for name in lib_names:
        src = os.path.join(libs_dir, name)
        with open(src, "rb") as f:
            data = f.read()
        zi = zipfile.ZipInfo(f"lib/{abi}/{name}", date_time=fixed_time)
        zi.compress_type = zipfile.ZIP_STORED if uncompressed else zipfile.ZIP_DEFLATED
        zout.writestr(zi, data)
PY

"${ZIPALIGN}" -f -P 16 4 "${TMP_DIR}/split_unsigned.apk" "${TMP_DIR}/split_aligned.apk"

mkdir -p "${OUT_DIR}"
if [[ -n "${APK_FILENAME_OVERRIDE}" ]]; then
  if [[ ! "${APK_FILENAME_OVERRIDE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$ || "${APK_FILENAME_OVERRIDE}" == *".."* ]]; then
    echo "Error: invalid --apk-filename (must be a bare .apk filename): ${APK_FILENAME_OVERRIDE}" >&2
    exit 2
  fi
  APK_FILENAME="${APK_FILENAME_OVERRIDE}"
else
  APK_FILENAME="lingerx-android-infer-pack-base-${ABI}-v${VERSION_NAME}.apk"
fi
OUT_APK="${OUT_DIR}/${APK_FILENAME}"

resolve_debug_keystore() {
  local candidates=()
  if [[ -n "${ANDROID_USER_HOME:-}" ]]; then
    candidates+=("${ANDROID_USER_HOME}/debug.keystore")
  fi
  if [[ -n "${ANDROID_PREFS_ROOT:-}" ]]; then
    candidates+=("${ANDROID_PREFS_ROOT}/.android/debug.keystore")
  fi
  if [[ -n "${ANDROID_SDK_HOME:-}" ]]; then
    candidates+=("${ANDROID_SDK_HOME}/.android/debug.keystore")
  fi
  if [[ -n "${TEST_TMPDIR:-}" ]]; then
    candidates+=("${TEST_TMPDIR}/.android/debug.keystore")
  fi
  if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
    candidates+=("${XDG_CONFIG_HOME}/.android/debug.keystore")
  fi
  candidates+=(
    "${HOME}/.config/.android/debug.keystore"
    "${HOME}/.android/debug.keystore"
  )

  local first_existing=""
  local cand=""
  local cand_sha=""
  for cand in "${candidates[@]}"; do
    [[ -f "${cand}" ]] || continue
    if [[ -z "${first_existing}" ]]; then
      first_existing="${cand}"
    fi
    if command -v keytool >/dev/null 2>&1; then
      cand_sha="$(
        (keytool -J-Duser.language=en -list -v -keystore "${cand}" -storepass android -alias androiddebugkey 2>/dev/null || true) \
          | awk '/SHA256:/ {gsub(":", "", $2); print tolower($2); exit}'
      )"
      if [[ -n "${cand_sha}" && "${cand_sha}" == "${BASE_CERT_SHA256}" ]]; then
        printf '%s\n' "${cand}"
        return 0
      fi
    fi
  done

  if [[ -n "${first_existing}" ]]; then
    printf '%s\n' "${first_existing}"
    return 0
  fi
  return 1
}

KEYSTORE_PATH=""
KEYSTORE_PASS=""
KEY_ALIAS=""
KEY_PASS=""
if [[ "${VARIANT}" == "release" && -n "${ANDROID_KEYSTORE_PATH:-}" && -f "${ANDROID_KEYSTORE_PATH}" ]]; then
  KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH}"
  KEYSTORE_PASS="${ANDROID_KEYSTORE_PASSWORD:-}"
  KEY_ALIAS="${ANDROID_KEY_ALIAS:-lingerx}"
  KEY_PASS="${ANDROID_KEY_PASSWORD:-${KEYSTORE_PASS}}"
else
  KEYSTORE_PATH="$(resolve_debug_keystore || true)"
  KEYSTORE_PASS="android"
  KEY_ALIAS="androiddebugkey"
  KEY_PASS="android"
fi

if [[ -z "${KEYSTORE_PATH}" || ! -f "${KEYSTORE_PATH}" ]]; then
  echo "Error: signing keystore not found for ${VARIANT} build" >&2
  exit 1
fi

echo "==> Signing ${APK_FILENAME}..."
"${APKSIGNER}" sign \
  --ks "${KEYSTORE_PATH}" \
  --ks-pass "pass:${KEYSTORE_PASS}" \
  --ks-key-alias "${KEY_ALIAS}" \
  --key-pass "pass:${KEY_PASS}" \
  --out "${OUT_APK}" \
  "${TMP_DIR}/split_aligned.apk"

"${ZIPALIGN}" -c -P 16 4 "${OUT_APK}"
SPLIT_CERT_SHA256="$("${APKSIGNER}" verify --print-certs "${OUT_APK}" | awk '/certificate SHA-256 digest:/ {print tolower($NF); exit}')"
if [[ "${SPLIT_CERT_SHA256}" != "${BASE_CERT_SHA256}" ]]; then
  echo "Error: split APK certificate (${SPLIT_CERT_SHA256}) does not match base APK (${BASE_CERT_SHA256})" >&2
  exit 1
fi

bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-infer-pack "${OUT_APK}" "${ABI}"

MANIFEST_FILENAME="infer-pack-base-manifest-${ABI}.json"
MANIFEST_PATH="${OUT_DIR}/${MANIFEST_FILENAME}"
SUMS_PATH="${OUT_DIR}/SHA256SUMS.txt"

python3 - "${OUT_APK}" "${LIBS_DIR}" "${PKG_NAME}" "${VERSION_NAME}" "${VERSION_CODE}" "${ABI}" "${MIN_ANDROID_API}" "${LINGER_INFER_ENGINE_VERSION}" "${LINGER_INFER_ARCHIVE_SHA256}" "${SPLIT_CERT_SHA256}" "${MANIFEST_PATH}" "${SUMS_PATH}" <<'PY'
import hashlib, json, os, sys

(
    apk_path,
    libs_dir,
    pkg_name,
    version_name,
    version_code,
    abi,
    min_api,
    engine_version,
    upstream_sha,
    cert_sha,
    manifest_path,
    sums_path,
) = sys.argv[1:13]

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

apk_sha = sha256_file(apk_path)
apk_size = os.path.getsize(apk_path)
apk_name = os.path.basename(apk_path)

libraries = []
for name in ("liblinger_infer.so", "liblinger_infer_jni.so"):
    p = os.path.join(libs_dir, name)
    libraries.append({
        "name": name,
        "size_bytes": os.path.getsize(p),
        "sha256": sha256_file(p),
    })

manifest = {
    "schema_version": 1,
    "split_name": "infer_pack_base_arm64",
    "package_name": pkg_name,
    "version_name": version_name,
    "version_code": int(version_code),
    "abi": abi,
    "min_android_api": int(min_api),
    "engine_version": engine_version,
    "upstream_archive_sha256": upstream_sha,
    "apk_filename": apk_name,
    "apk_size_bytes": apk_size,
    "apk_sha256": apk_sha,
    "cert_sha256": cert_sha,
    "min_page_align_bytes": 16384,
    "libraries": libraries,
}

with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

manifest_sha = sha256_file(manifest_path)
with open(sums_path, "w", encoding="utf-8") as f:
    f.write(f"{apk_sha}  {apk_name}\n")
    f.write(f"{manifest_sha}  {os.path.basename(manifest_path)}\n")

print(f"OK: Infer Pack Split APK built: {apk_path} ({apk_size:,} bytes, sha256={apk_sha})")
print(f"OK: Manifest written: {manifest_path}")
print(f"OK: Checksums written: {sums_path}")
PY
