#!/usr/bin/env bash
set -euo pipefail

# Cross-compile Linger's shared Go core (mobile/cmd/liblingercore) into Android
# JNI libraries with 16 KB ELF page alignment (Android 15/16 Play requirement)
# and export the matching cgo C header for the native JNI shim.
#
# Usage:
#   ./mobile/scripts/build-android-core.sh                 # arm64-v8a (default)
#   ./mobile/scripts/build-android-core.sh x86_64          # emulator x86_64
#   ./mobile/scripts/build-android-core.sh all             # arm64-v8a + x86_64
#   ANDROID_API=26 ANDROID_NDK_HOME=/path/to/ndk ./mobile/scripts/build-android-core.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ANDROID_MAIN_DIR="${MOBILE_DIR}/android/app/src/main"
JNI_LIBS_DIR="${ANDROID_MAIN_DIR}/jniLibs"
HEADER_DIR="${ANDROID_MAIN_DIR}/cpp/include"
ANDROID_API="${ANDROID_API:-26}"
TARGET="${1:-arm64-v8a}"

resolve_ndk_home() {
  if [[ -n "${ANDROID_NDK_HOME:-}" && -d "${ANDROID_NDK_HOME}" ]]; then
    printf '%s\n' "${ANDROID_NDK_HOME}"
    return 0
  fi
  if [[ -n "${ANDROID_NDK_ROOT:-}" && -d "${ANDROID_NDK_ROOT}" ]]; then
    printf '%s\n' "${ANDROID_NDK_ROOT}"
    return 0
  fi
  local sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
  if [[ -n "${sdk}" && -d "${sdk}/ndk" ]]; then
    local newest
    newest="$(find "${sdk}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
    if [[ -n "${newest}" ]]; then
      printf '%s\n' "${newest}"
      return 0
    fi
  fi
  return 1
}

resolve_host_tag() {
  local uname_s uname_m
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"
  case "${uname_s}" in
    Darwin)
      # Android NDK ships universal binaries under darwin-x86_64.
      if [[ -d "${NDK_HOME}/toolchains/llvm/prebuilt/darwin-arm64" ]]; then
        printf 'darwin-arm64\n'
      else
        printf 'darwin-x86_64\n'
      fi
      ;;
    Linux)
      case "${uname_m}" in
        x86_64) printf 'linux-x86_64\n' ;;
        aarch64|arm64) printf 'linux-aarch64\n' ;;
        *)
          echo "Unsupported Linux host architecture: ${uname_m}" >&2
          return 1
          ;;
      esac
      ;;
    *)
      echo "Unsupported host OS for NDK cross-compilation: ${uname_s}" >&2
      return 1
      ;;
  esac
}

build_abi() {
  local abi="$1"
  local goarch clang_triple
  case "${abi}" in
    arm64-v8a)
      goarch="arm64"
      clang_triple="aarch64-linux-android${ANDROID_API}-clang"
      ;;
    x86_64)
      goarch="amd64"
      clang_triple="x86_64-linux-android${ANDROID_API}-clang"
      ;;
    *)
      echo "Unsupported Android ABI: ${abi} (expected arm64-v8a, x86_64, or all)" >&2
      exit 1
      ;;
  esac

  local cc="${TOOLCHAIN_BIN}/${clang_triple}"
  if [[ ! -x "${cc}" ]]; then
    echo "NDK compiler not found: ${cc}" >&2
    exit 1
  fi

  local out_dir="${JNI_LIBS_DIR}/${abi}"
  local out_so="${out_dir}/liblingercore.so"
  local out_h="${out_dir}/liblingercore.h"
  mkdir -p "${out_dir}" "${HEADER_DIR}"

  echo "Building liblingercore.so (${abi}, api=${ANDROID_API})..."
  # -soname: without it the NDK linker records this file's absolute host path
  # as DT_NEEDED in liblingercore_jni.so, so dlopen fails on every device.
  # -tags sqlite_fts5: select native CGo SQLite3 with FTS5 instead of modernc.org/sqlite,
  # and keep temp B-trees in memory (-DSQLITE_TEMP_STORE=3) since Android has no /tmp.
  (
    cd "${MOBILE_DIR}"
    GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
      GOOS=android \
      GOARCH="${goarch}" \
      CGO_ENABLED=1 \
      CC="${cc}" \
      CGO_CFLAGS="-Os -DSQLITE_TEMP_STORE=3" \
      CGO_LDFLAGS="-Wl,-z,max-page-size=16384" \
      go build \
        -trimpath \
        -tags sqlite_fts5 \
        -buildmode=c-shared \
        -ldflags "-s -w -extldflags '-Wl,-z,max-page-size=16384 -Wl,-soname,liblingercore.so'" \
        -o "${out_so}" \
        ./cmd/liblingercore
  )

  if [[ -f "${out_h}" ]]; then
    cp "${out_h}" "${HEADER_DIR}/liblingercore.h"
    rm -f "${out_h}"
  fi

  local size_bytes
  size_bytes="$(wc -c < "${out_so}" | tr -d ' ')"
  echo "  -> ${out_so} (${size_bytes} bytes)"
}

NDK_HOME="$(resolve_ndk_home || true)"
if [[ -z "${NDK_HOME}" ]]; then
  cat >&2 <<'EOF'
Error: Android NDK not found.
Set ANDROID_NDK_HOME (e.g. $ANDROID_SDK_ROOT/ndk/27.2.12479018) and retry.
EOF
  exit 1
fi

HOST_TAG="$(resolve_host_tag)"
TOOLCHAIN_BIN="${NDK_HOME}/toolchains/llvm/prebuilt/${HOST_TAG}/bin"
if [[ ! -d "${TOOLCHAIN_BIN}" ]]; then
  echo "Error: NDK LLVM toolchain directory missing: ${TOOLCHAIN_BIN}" >&2
  exit 1
fi

case "${TARGET}" in
  all)
    build_abi "arm64-v8a"
    build_abi "x86_64"
    ;;
  arm64-v8a|x86_64)
    build_abi "${TARGET}"
    ;;
  *)
    echo "Usage: $0 [arm64-v8a|x86_64|all]" >&2
    exit 1
    ;;
esac

echo "Header synced to ${HEADER_DIR}/liblingercore.h"
