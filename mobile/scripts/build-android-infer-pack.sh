#!/usr/bin/env bash
set -euo pipefail

# Package signed Android Inference Split APKs from pinned `oldwinter/linger-infer-android` v0.3.0:
#   - base    (split="infer_pack_base_arm64"):    liblinger_infer.so, liblinger_infer_jni.so
#   - hexagon (split="infer_pack_hexagon_arm64"): lib/arm64-v8a/libggml-hexagon.so +
#                                                 assets/htp/libggml-htp-v{73,75,79,81,85}.so +
#                                                 assets/htp/manifest.json
#
# Enforces:
#   - Exact pinned upstream tarball URL + SHA-256 verification for both v0.3.0 artifacts
#   - min_android_api = 29 (Android 10+ Vulkan 1.1)
#   - 16 KB ELF PT_LOAD alignment, path-free DT_NEEDED, zero libomp.so linkage on ARM64 .so libs
#   - QDSP6 skels strictly placed in assets/htp/ (NEVER in lib/arm64-v8a/)
#   - zipalign -c -P 16 4 and apksigner certificate match against the base APK
#
# Usage:
#   ./mobile/scripts/build-android-infer-pack.sh [--pack base|hexagon|all]
#       [--variant release|debug] [--abi arm64-v8a] [--base-apk <path>]
#       [--tarball <path>] [--hexagon-tarball <path>] [--libs-dir <dir>] [--htp-dir <dir>]
#       [--out-dir <dir>] [--apk-filename <name.apk>] [--hexagon-apk-filename <name.apk>]
#       [--uncompressed]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ANDROID_DIR="${MOBILE_DIR}/android"

LINGER_INFER_ENGINE_VERSION="0.3.0"
LINGER_INFER_ARCHIVE_NAME="linger-infer-android-0.3.0-arm64-v8a.tar.gz"
LINGER_INFER_ARCHIVE_URL="https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/${LINGER_INFER_ARCHIVE_NAME}"
LINGER_INFER_ARCHIVE_SHA256="9c791807fa4018ce7237871467650d55e2bab86b27d9a7a6c4bf4bca830b0c5a"
BASE_SPLIT_NAME="infer_pack_base_arm64"

LINGER_INFER_HEXAGON_ARCHIVE_NAME="linger-infer-hexagon-0.3.0-arm64-v8a.tar.gz"
LINGER_INFER_HEXAGON_ARCHIVE_URL="https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/${LINGER_INFER_HEXAGON_ARCHIVE_NAME}"
LINGER_INFER_HEXAGON_ARCHIVE_SHA256="1168cba5690f2b6c63c460210302328e06d3ddc939d7b50f2566978f7436cfd0"
HEXAGON_SPLIT_NAME="infer_pack_hexagon_arm64"

MIN_ANDROID_API="29"

PACK_MODE="base"
VARIANT="release"
ABI="arm64-v8a"
BASE_APK=""
TARBALL_PATH=""
HEXAGON_TARBALL_PATH=""
LIBS_DIR=""
HTP_DIR=""
OUT_DIR=""
APK_FILENAME_OVERRIDE=""
HEXAGON_APK_FILENAME_OVERRIDE=""
UNCOMPRESSED="false"
RESOLVE_SDK_TOOLS_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pack)
      PACK_MODE="$2"
      shift 2
      ;;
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
    --hexagon-tarball)
      HEXAGON_TARBALL_PATH="$2"
      shift 2
      ;;
    --libs-dir)
      LIBS_DIR="$2"
      shift 2
      ;;
    --htp-dir)
      HTP_DIR="$2"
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
    --hexagon-apk-filename)
      HEXAGON_APK_FILENAME_OVERRIDE="$2"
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
      sed -n '3,24p' "$0"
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

case "${PACK_MODE}" in
  base|hexagon|all) ;;
  *)
    echo "Unsupported --pack: ${PACK_MODE} (expected base, hexagon, or all)" >&2
    exit 2
    ;;
esac

case "${VARIANT}" in
  release|debug) ;;
  *)
    echo "Unsupported --variant: ${VARIANT} (expected release or debug)" >&2
    exit 2
    ;;
esac

if [[ "${ABI}" != "arm64-v8a" ]]; then
  echo "Unsupported --abi: ${ABI} (infer packs currently support arm64-v8a only)" >&2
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

validate_apk_filename() {
  local name="$1"
  if [[ ! "${name}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$ || "${name}" == *".."* ]]; then
    echo "Error: invalid APK filename (must be a bare .apk filename): ${name}" >&2
    exit 2
  fi
}

ensure_verified_tarball() {
  local archive_name="$1"
  local archive_url="$2"
  local expected_sha="$3"
  local override_path="$4"
  local resolved="${override_path}"

  if [[ -z "${resolved}" ]]; then
    local cache_dir="${LINGER_INFER_CACHE_DIR:-${ANDROID_DIR}/app/build/intermediates/infer-pack-cache}"
    mkdir -p "${cache_dir}"
    resolved="${cache_dir}/${archive_name}"
    if [[ ! -f "${resolved}" ]] || [[ "$(sha256_of "${resolved}")" != "${expected_sha}" ]]; then
      echo "==> Downloading pinned ${archive_name} (v${LINGER_INFER_ENGINE_VERSION})..." >&2
      local part="${resolved}.part.$$"
      curl -fsSL --retry 3 --connect-timeout 30 --max-time 300 -o "${part}" "${archive_url}"
      mv "${part}" "${resolved}"
    fi
  fi

  local actual_sha
  actual_sha="$(sha256_of "${resolved}")"
  if [[ "${actual_sha}" != "${expected_sha}" ]]; then
    echo "Error: SHA-256 mismatch for ${resolved}" >&2
    echo "  expected: ${expected_sha}" >&2
    echo "  actual:   ${actual_sha}" >&2
    exit 1
  fi
  echo "OK: Verified ${archive_name} SHA-256 (${actual_sha})" >&2
  printf '%s\n' "${resolved}"
}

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

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
mkdir -p "${OUT_DIR}"

EXTRACT_NATIVE_LIBS="true"
if [[ "${UNCOMPRESSED}" == "true" ]]; then
  EXTRACT_NATIVE_LIBS="false"
fi

BUILT_SUMS_ENTRIES=()

sign_and_verify_split_apk() {
  local aligned_apk="$1"
  local out_apk="$2"
  echo "==> Signing $(basename "${out_apk}")..."
  "${APKSIGNER}" sign \
    --ks "${KEYSTORE_PATH}" \
    --ks-pass "pass:${KEYSTORE_PASS}" \
    --ks-key-alias "${KEY_ALIAS}" \
    --key-pass "pass:${KEY_PASS}" \
    --out "${out_apk}" \
    "${aligned_apk}"

  "${ZIPALIGN}" -c -P 16 4 "${out_apk}"
  local split_cert_sha
  split_cert_sha="$("${APKSIGNER}" verify --print-certs "${out_apk}" | awk '/certificate SHA-256 digest:/ {print tolower($NF); exit}')"
  if [[ "${split_cert_sha}" != "${BASE_CERT_SHA256}" ]]; then
    echo "Error: split APK certificate (${split_cert_sha}) does not match base APK (${BASE_CERT_SHA256})" >&2
    exit 1
  fi
}

build_base_pack() {
  local work_dir="${TMP_DIR}/base"
  mkdir -p "${work_dir}"
  local base_libs_dir="${LIBS_DIR}"

  if [[ -z "${base_libs_dir}" ]]; then
    local resolved_tarball
    resolved_tarball="$(ensure_verified_tarball \
      "${LINGER_INFER_ARCHIVE_NAME}" \
      "${LINGER_INFER_ARCHIVE_URL}" \
      "${LINGER_INFER_ARCHIVE_SHA256}" \
      "${TARBALL_PATH}")"

    local extract_dir="${work_dir}/extracted"
    mkdir -p "${extract_dir}"
    tar -xzf "${resolved_tarball}" -C "${extract_dir}"

    base_libs_dir="${work_dir}/libs/${ABI}"
    mkdir -p "${base_libs_dir}"
    for lib in liblinger_infer.so liblinger_infer_jni.so; do
      local found
      found="$(find "${extract_dir}" -type f -name "${lib}" | head -n 1)"
      if [[ -z "${found}" || ! -s "${found}" ]]; then
        echo "Error: ${lib} not found inside ${resolved_tarball}" >&2
        exit 1
      fi
      cp "${found}" "${base_libs_dir}/${lib}"
    done
  fi

  echo "==> Verifying 16 KB ELF page alignment, path-free DT_NEEDED, and zero libomp.so (${BASE_SPLIT_NAME})..."
  for lib in liblinger_infer.so liblinger_infer_jni.so; do
    local lib_path="${base_libs_dir}/${lib}"
    if [[ ! -s "${lib_path}" ]]; then
      echo "Error: missing native library: ${lib_path}" >&2
      exit 1
    fi
    bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-elf "${lib_path}"
  done

  cat >"${work_dir}/AndroidManifest.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${PKG_NAME}"
    android:versionCode="${VERSION_CODE}"
    android:versionName="${VERSION_NAME}"
    split="${BASE_SPLIT_NAME}">
    <uses-sdk android:minSdkVersion="${MIN_ANDROID_API}" android:targetSdkVersion="${TARGET_SDK}" />
    <application
        android:hasCode="false"
        android:extractNativeLibs="${EXTRACT_NATIVE_LIBS}" />
</manifest>
XML

  echo "==> Linking ${BASE_SPLIT_NAME} Split APK manifest (${PKG_NAME} v${VERSION_NAME} code=${VERSION_CODE} minSdk=${MIN_ANDROID_API})..."
  "${AAPT2}" link \
    --manifest "${work_dir}/AndroidManifest.xml" \
    -I "${ANDROID_JAR}" \
    -o "${work_dir}/split_proto.apk"

  python3 - "${work_dir}/split_proto.apk" "${base_libs_dir}" "${ABI}" "${work_dir}/split_unsigned.apk" "${UNCOMPRESSED}" <<'PY'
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

  "${ZIPALIGN}" -f -P 16 4 "${work_dir}/split_unsigned.apk" "${work_dir}/split_aligned.apk"

  local apk_filename
  if [[ -n "${APK_FILENAME_OVERRIDE}" ]]; then
    validate_apk_filename "${APK_FILENAME_OVERRIDE}"
    apk_filename="${APK_FILENAME_OVERRIDE}"
  else
    apk_filename="lingerx-android-infer-pack-base-${ABI}-v${VERSION_NAME}.apk"
  fi
  local out_apk="${OUT_DIR}/${apk_filename}"

  sign_and_verify_split_apk "${work_dir}/split_aligned.apk" "${out_apk}"
  bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-infer-pack "${out_apk}" "${ABI}"

  local manifest_filename="infer-pack-base-manifest-${ABI}.json"
  local manifest_path="${OUT_DIR}/${manifest_filename}"

  python3 - "${out_apk}" "${base_libs_dir}" "${PKG_NAME}" "${VERSION_NAME}" "${VERSION_CODE}" "${ABI}" "${MIN_ANDROID_API}" "${LINGER_INFER_ENGINE_VERSION}" "${LINGER_INFER_ARCHIVE_SHA256}" "${BASE_CERT_SHA256}" "${manifest_path}" <<'PY'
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
) = sys.argv[1:12]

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

print(f"OK: Base Infer Pack Split APK built: {apk_path} ({apk_size:,} bytes, sha256={apk_sha})")
print(f"OK: Manifest written: {manifest_path}")
PY

  BUILT_SUMS_ENTRIES+=("${apk_filename}" "${manifest_filename}")
}

build_hexagon_pack() {
  local work_dir="${TMP_DIR}/hexagon"
  mkdir -p "${work_dir}"
  local hex_libs_dir=""
  local hex_htp_dir=""
  local hex_manifest_src=""

  if [[ -n "${LIBS_DIR}" && -n "${HTP_DIR}" && "${PACK_MODE}" == "hexagon" ]]; then
    hex_libs_dir="${LIBS_DIR}"
    hex_htp_dir="${HTP_DIR}"
    hex_manifest_src="${HTP_DIR}/manifest.json"
  else
    local override_hex_tarball="${HEXAGON_TARBALL_PATH}"
    if [[ -z "${override_hex_tarball}" && "${PACK_MODE}" == "hexagon" ]]; then
      override_hex_tarball="${TARBALL_PATH}"
    fi
    local resolved_tarball
    resolved_tarball="$(ensure_verified_tarball \
      "${LINGER_INFER_HEXAGON_ARCHIVE_NAME}" \
      "${LINGER_INFER_HEXAGON_ARCHIVE_URL}" \
      "${LINGER_INFER_HEXAGON_ARCHIVE_SHA256}" \
      "${override_hex_tarball}")"

    local extract_dir="${work_dir}/extracted"
    mkdir -p "${extract_dir}"
    tar -xzf "${resolved_tarball}" -C "${extract_dir}"

    hex_libs_dir="${work_dir}/libs/${ABI}"
    hex_htp_dir="${work_dir}/htp"
    mkdir -p "${hex_libs_dir}" "${hex_htp_dir}"

    local plugin_found
    plugin_found="$(find "${extract_dir}" -type f -name "libggml-hexagon.so" | head -n 1)"
    if [[ -z "${plugin_found}" || ! -s "${plugin_found}" ]]; then
      echo "Error: libggml-hexagon.so not found inside ${resolved_tarball}" >&2
      exit 1
    fi
    cp "${plugin_found}" "${hex_libs_dir}/libggml-hexagon.so"

    for skel in libggml-htp-v73.so libggml-htp-v75.so libggml-htp-v79.so libggml-htp-v81.so libggml-htp-v85.so; do
      local skel_found
      skel_found="$(find "${extract_dir}" -type f -name "${skel}" | head -n 1)"
      if [[ -z "${skel_found}" || ! -s "${skel_found}" ]]; then
        echo "Error: ${skel} not found inside ${resolved_tarball}" >&2
        exit 1
      fi
      cp "${skel_found}" "${hex_htp_dir}/${skel}"
    done

    hex_manifest_src="$(find "${extract_dir}" -maxdepth 2 -type f -name "manifest.json" | head -n 1)"
    if [[ -z "${hex_manifest_src}" || ! -s "${hex_manifest_src}" ]]; then
      echo "Error: manifest.json not found inside ${resolved_tarball}" >&2
      exit 1
    fi
    cp "${hex_manifest_src}" "${hex_htp_dir}/manifest.json"
  fi

  echo "==> Verifying 16 KB ELF page alignment, path-free DT_NEEDED, and zero libomp.so (${HEXAGON_SPLIT_NAME})..."
  local plugin_path="${hex_libs_dir}/libggml-hexagon.so"
  if [[ ! -s "${plugin_path}" ]]; then
    echo "Error: missing Hexagon plugin library: ${plugin_path}" >&2
    exit 1
  fi
  bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-elf "${plugin_path}"

  cat >"${work_dir}/AndroidManifest.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${PKG_NAME}"
    android:versionCode="${VERSION_CODE}"
    android:versionName="${VERSION_NAME}"
    split="${HEXAGON_SPLIT_NAME}">
    <uses-sdk android:minSdkVersion="${MIN_ANDROID_API}" android:targetSdkVersion="${TARGET_SDK}" />
    <application
        android:hasCode="false"
        android:extractNativeLibs="${EXTRACT_NATIVE_LIBS}" />
</manifest>
XML

  echo "==> Linking ${HEXAGON_SPLIT_NAME} Split APK manifest (${PKG_NAME} v${VERSION_NAME} code=${VERSION_CODE} minSdk=${MIN_ANDROID_API})..."
  "${AAPT2}" link \
    --manifest "${work_dir}/AndroidManifest.xml" \
    -I "${ANDROID_JAR}" \
    -o "${work_dir}/split_proto.apk"

  python3 - "${work_dir}/split_proto.apk" "${hex_libs_dir}" "${hex_htp_dir}" "${ABI}" "${work_dir}/split_unsigned.apk" "${UNCOMPRESSED}" <<'PY'
import os, sys, zipfile

proto_apk, libs_dir, htp_dir, abi, out_apk, uncomp_raw = sys.argv[1:7]
uncompressed = uncomp_raw == "true"
fixed_time = (2020, 1, 1, 0, 0, 0)
htp_files = [
    "libggml-htp-v73.so",
    "libggml-htp-v75.so",
    "libggml-htp-v79.so",
    "libggml-htp-v81.so",
    "libggml-htp-v85.so",
    "manifest.json",
]

with zipfile.ZipFile(proto_apk, "r") as zin, zipfile.ZipFile(out_apk, "w") as zout:
    for info in zin.infolist():
        zi = zipfile.ZipInfo(info.filename, date_time=fixed_time)
        zi.compress_type = info.compress_type
        zout.writestr(zi, zin.read(info.filename))

    # ARM64 FastRPC host plugin goes under lib/<abi>/
    plugin_src = os.path.join(libs_dir, "libggml-hexagon.so")
    with open(plugin_src, "rb") as f:
        plugin_data = f.read()
    zi_plugin = zipfile.ZipInfo(f"lib/{abi}/libggml-hexagon.so", date_time=fixed_time)
    zi_plugin.compress_type = zipfile.ZIP_STORED if uncompressed else zipfile.ZIP_DEFLATED
    zout.writestr(zi_plugin, plugin_data)

    # Hexagon QDSP6 skels + manifest.json MUST go under assets/htp/ (NEVER lib/<abi>/)
    for name in htp_files:
        src = os.path.join(htp_dir, name)
        with open(src, "rb") as f:
            data = f.read()
        zi = zipfile.ZipInfo(f"assets/htp/{name}", date_time=fixed_time)
        zi.compress_type = zipfile.ZIP_DEFLATED
        zout.writestr(zi, data)
PY

  "${ZIPALIGN}" -f -P 16 4 "${work_dir}/split_unsigned.apk" "${work_dir}/split_aligned.apk"

  local apk_filename
  if [[ -n "${HEXAGON_APK_FILENAME_OVERRIDE}" ]]; then
    validate_apk_filename "${HEXAGON_APK_FILENAME_OVERRIDE}"
    apk_filename="${HEXAGON_APK_FILENAME_OVERRIDE}"
  elif [[ "${PACK_MODE}" == "hexagon" && -n "${APK_FILENAME_OVERRIDE}" ]]; then
    validate_apk_filename "${APK_FILENAME_OVERRIDE}"
    apk_filename="${APK_FILENAME_OVERRIDE}"
  else
    apk_filename="lingerx-android-infer-pack-hexagon-${ABI}-v${VERSION_NAME}.apk"
  fi
  local out_apk="${OUT_DIR}/${apk_filename}"

  sign_and_verify_split_apk "${work_dir}/split_aligned.apk" "${out_apk}"
  bash "${SCRIPT_DIR}/check-hybrid-v2.sh" --verify-hexagon-pack "${out_apk}" "${ABI}"

  local manifest_filename="infer-pack-hexagon-manifest-${ABI}.json"
  local manifest_path="${OUT_DIR}/${manifest_filename}"

  python3 - "${out_apk}" "${hex_libs_dir}" "${hex_htp_dir}" "${PKG_NAME}" "${VERSION_NAME}" "${VERSION_CODE}" "${ABI}" "${MIN_ANDROID_API}" "${LINGER_INFER_ENGINE_VERSION}" "${LINGER_INFER_HEXAGON_ARCHIVE_SHA256}" "${BASE_CERT_SHA256}" "${manifest_path}" <<'PY'
import hashlib, json, os, sys

(
    apk_path,
    libs_dir,
    htp_dir,
    pkg_name,
    version_name,
    version_code,
    abi,
    min_api,
    engine_version,
    upstream_sha,
    cert_sha,
    manifest_path,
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

plugin_path = os.path.join(libs_dir, "libggml-hexagon.so")
libraries = [{
    "name": "libggml-hexagon.so",
    "size_bytes": os.path.getsize(plugin_path),
    "sha256": sha256_file(plugin_path),
}]

htp_assets = []
for name in (
    "libggml-htp-v73.so",
    "libggml-htp-v75.so",
    "libggml-htp-v79.so",
    "libggml-htp-v81.so",
    "libggml-htp-v85.so",
    "manifest.json",
):
    p = os.path.join(htp_dir, name)
    htp_assets.append({
        "name": f"assets/htp/{name}",
        "size_bytes": os.path.getsize(p),
        "sha256": sha256_file(p),
    })

manifest = {
    "schema_version": 1,
    "split_name": "infer_pack_hexagon_arm64",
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
    "htp_assets": htp_assets,
}

with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

print(f"OK: Hexagon Infer Pack Split APK built: {apk_path} ({apk_size:,} bytes, sha256={apk_sha})")
print(f"OK: Manifest written: {manifest_path}")
PY

  BUILT_SUMS_ENTRIES+=("${apk_filename}" "${manifest_filename}")
}

case "${PACK_MODE}" in
  base)
    build_base_pack
    ;;
  hexagon)
    build_hexagon_pack
    ;;
  all)
    build_base_pack
    build_hexagon_pack
    ;;
esac

SUMS_PATH="${OUT_DIR}/SHA256SUMS.txt"
python3 - "${OUT_DIR}" "${SUMS_PATH}" "${BUILT_SUMS_ENTRIES[@]}" <<'PY'
import hashlib, os, sys

out_dir = sys.argv[1]
sums_path = sys.argv[2]
entries = sys.argv[3:]

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

with open(sums_path, "w", encoding="utf-8") as f:
    for name in entries:
        p = os.path.join(out_dir, name)
        f.write(f"{sha256_file(p)}  {name}\n")

print(f"OK: Checksums written: {sums_path} ({len(entries)} entries)")
PY
