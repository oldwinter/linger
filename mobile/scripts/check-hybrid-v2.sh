#!/usr/bin/env bash
set -euo pipefail

# Verify Mobile Hybrid v2 invariants:
#   1. Zero forbidden legacy MyGo/WebRTC/Opus/purego imports across core packages
#   2. Race-enabled Go unit tests across shared mobile packages and corebridge
#   3. Host C ABI shared library smoke build (./cmd/liblingercore)
#   4. Android EN vs zh-rCN strings.xml key/format parity & ASCII-clean base strings
#   5. Canonical 81 music agent avatar VectorDrawables under mobile/android/app/src/main/res/drawable/ (and zero retired .webp avatars)
#
# Optional standalone modes:
#   --all-go                 Run the full module race suite in place of the core subset
#   --verify-elf <path.so>   Verify ELF64 PT_LOAD p_align >= 16384 (16 KB Android page alignment)
#   --verify-apk <path.apk> [abi] [--require-uncompressed] [--expect-voice-excluded|--expect-voice-bundled]
#                            Verify native libs, compression mode, voice-lib split state, and 16 KB ELF alignment inside APK
#   --verify-voice-pack <split.apk> [abi] [--require-uncompressed]
#                            Verify LiveKit Voice Pack Split APK native libs and 16 KB ELF alignment
#   --verify-infer-pack <split.apk> [abi] [--require-uncompressed] [--allow-dsp-skels]
#                            Verify infer_pack_base_arm64 Split APK native libs, 16 KB ELF alignment,
#                            path-free DT_NEEDED, and zero libomp.so linkage (optional non-ARM64 DSP skel hook)
#   --verify-hexagon-pack <split.apk> [abi] [--require-uncompressed]
#                            Verify infer_pack_hexagon_arm64 Split APK libggml-hexagon.so (16 KB ELF),
#                            assets/htp/ QDSP6 skels + manifest.json, and zero QDSP6 skels in lib/<abi>/
#   --verify-manifest-fastrpc
#                            Verify AndroidManifest.xml declares optional FastRPC native libs (libcdsprpc.so, libadsprpc.so)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${MOBILE_DIR}/.." && pwd)"

verify_elf_16k() {
  local so_path="$1"
  local forbid_libomp="${2:-false}"
  python3 - "$so_path" "$forbid_libomp" <<'PY'
import struct, sys

path = sys.argv[1]
forbid_libomp = sys.argv[2] == "true"
with open(path, "rb") as f:
    ehdr = f.read(64)
if len(ehdr) < 64 or ehdr[:4] != b"\x7fELF":
    sys.exit(f"ERROR: {path} is not a valid ELF file")
ei_class = ehdr[4]
ei_data = ehdr[5]
if ei_class != 2:
    sys.exit(f"ERROR: {path} is not ELF64 (class={ei_class})")
endian = "<" if ei_data == 1 else ">"
e_phoff, = struct.unpack_from(endian + "Q", ehdr, 32)
e_phentsize, e_phnum = struct.unpack_from(endian + "HH", ehdr, 54)
if e_phnum == 0 or e_phentsize < 56:
    sys.exit(f"ERROR: {path} has invalid program headers (phnum={e_phnum}, phentsize={e_phentsize})")

pt_load_count = 0
min_align = None
loads = []
dynamic = None
with open(path, "rb") as f:
    for i in range(e_phnum):
        f.seek(e_phoff + i * e_phentsize)
        ph = f.read(56)
        p_type, p_flags, p_offset, p_vaddr, p_paddr, p_filesz, p_memsz, p_align = struct.unpack(
            endian + "IIQQQQQQ", ph
        )
        if p_type == 2:  # PT_DYNAMIC
            dynamic = (p_offset, p_filesz)
        if p_type == 1:  # PT_LOAD
            loads.append((p_vaddr, p_offset, p_filesz))
            pt_load_count += 1
            if min_align is None or p_align < min_align:
                min_align = p_align
            if p_align < 16384 or (p_align % 16384) != 0:
                sys.exit(
                    f"ERROR: {path} PT_LOAD[{i}] p_align={p_align} ({hex(p_align)}) < 16384 (16 KB)"
                )
if pt_load_count == 0:
    sys.exit(f"ERROR: {path} has zero PT_LOAD segments")

# Android resolves DT_NEEDED by name inside the APK, so a host path recorded by
# the linker (when a dependency has no DT_SONAME) makes dlopen fail on device.
def vaddr_to_offset(vaddr):
    for seg_vaddr, seg_offset, seg_filesz in loads:
        if seg_vaddr <= vaddr < seg_vaddr + seg_filesz:
            return vaddr - seg_vaddr + seg_offset
    sys.exit(f"ERROR: {path} dynamic string table address {hex(vaddr)} is outside PT_LOAD segments")

needed_offsets, soname_offset, strtab = [], None, None
if dynamic is not None:
    with open(path, "rb") as f:
        f.seek(dynamic[0])
        raw = f.read(dynamic[1])
    for off in range(0, len(raw) - 15, 16):
        tag, val = struct.unpack_from(endian + "qQ", raw, off)
        if tag == 0:
            break
        if tag == 1:
            needed_offsets.append(val)
        elif tag == 5:
            strtab = val
        elif tag == 14:
            soname_offset = val

def read_dyn_str(rel):
    with open(path, "rb") as f:
        f.seek(vaddr_to_offset(strtab) + rel)
        return f.read(256).split(b"\0", 1)[0].decode("utf-8", "replace")

needed = [read_dyn_str(o) for o in needed_offsets] if strtab is not None else []
soname = read_dyn_str(soname_offset) if strtab is not None and soname_offset is not None else None
for dep in needed:
    if "/" in dep:
        sys.exit(f"ERROR: {path} has DT_NEEDED with a path ({dep!r}); give that library a DT_SONAME")
    if forbid_libomp and dep.lower().startswith("libomp.so"):
        sys.exit(f"ERROR: {path} must not link {dep!r} (Android OpenMP runtime is forbidden in infer packs)")
basename = path.rsplit("/", 1)[-1]
if basename == "liblingercore.so" and soname != "liblingercore.so":
    sys.exit(f"ERROR: {path} must have DT_SONAME liblingercore.so (got {soname!r})")
if basename == "liblingercore.so" and any("sqlite" in dep.lower() for dep in needed):
    sys.exit(
        f"ERROR: {path} must statically embed SQLite rather than linking private Android {needed!r}"
    )
print(f"OK: {path} ({pt_load_count} PT_LOAD segments, min p_align={min_align} bytes, soname={soname}, needed={needed})")
PY
}

verify_apk_native_libs() {
  local apk_path="$1"
  local abi="${2:-arm64-v8a}"
  local require_uncompressed="${3:-false}"
  local voice_expectation="${4:-any}"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir}"' RETURN

  python3 - "$apk_path" "$abi" "$tmp_dir" "$require_uncompressed" "$voice_expectation" <<'PY'
import os, sys, zipfile

apk_path, abi, tmp_dir, req_uncomp_raw, voice_expectation = sys.argv[1:6]
require_uncompressed = req_uncomp_raw == "true"
prefix = f"lib/{abi}/"
required = [
    f"{prefix}liblingercore.so",
    f"{prefix}liblingercore_jni.so",
]
voice_libs = [
    f"{prefix}liblkjingle_peerconnection_so.so",
    f"{prefix}liblivekit_ffi.so",
    f"{prefix}libjnidispatch.so",
]
forbidden_infer_libs = [
    f"{prefix}liblinger_infer.so",
    f"{prefix}liblinger_infer_jni.so",
    f"{prefix}libggml-hexagon.so",
]
with zipfile.ZipFile(apk_path, "r") as zf:
    names = set(zf.namelist())
    for entry in required:
        if entry not in names:
            sys.exit(f"ERROR: Missing required native library in APK: {entry}")
    leaked_infer = [entry for entry in forbidden_infer_libs if entry in names]
    leaked_htp = sorted(n for n in names if "libggml-htp-" in n)
    if leaked_infer or leaked_htp:
        sys.exit(
            f"ERROR: Base APK must stay slim and must not bundle inference/Hexagon native libs or HTP skels, found: {leaked_infer + leaked_htp}"
        )

    present_voice = [entry for entry in voice_libs if entry in names]
    missing_voice = [entry for entry in voice_libs if entry not in names]
    if voice_expectation == "excluded" and present_voice:
        sys.exit(
            f"ERROR: Slim APK must not bundle LiveKit voice native libs, found: {present_voice}"
        )
    if voice_expectation == "bundled" and missing_voice:
        sys.exit(
            f"ERROR: Full APK must bundle all LiveKit voice native libs, missing: {missing_voice}"
        )

    so_entries = sorted(n for n in names if n.startswith(prefix) and n.endswith(".so"))
    for entry in so_entries:
        info = zf.getinfo(entry)
        if info.file_size == 0:
            sys.exit(f"ERROR: {entry} is empty")
        if require_uncompressed:
            if info.compress_type != zipfile.ZIP_STORED:
                sys.exit(
                    f"ERROR: {entry} must be stored uncompressed (ZIP_STORED) when --require-uncompressed is set, got compress_type={info.compress_type}"
                )
        elif info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            sys.exit(
                f"ERROR: {entry} has unsupported ZIP compression type {info.compress_type}"
            )
        dst = os.path.join(tmp_dir, os.path.basename(entry))
        with zf.open(info, "r") as src, open(dst, "wb") as out:
            out.write(src.read())
        mode = "uncompressed" if info.compress_type == zipfile.ZIP_STORED else "compressed"
        print(
            f"OK: APK contains {mode} {entry} ({info.compress_size} / {info.file_size} bytes)"
        )
    if voice_expectation == "excluded":
        print("OK: Verified slim APK excludes all 3 LiveKit voice native libraries")
    elif voice_expectation == "bundled":
        print("OK: Verified full APK bundles all 3 LiveKit voice native libraries")
PY

  local so_file
  for so_file in "${tmp_dir}"/*.so; do
    verify_elf_16k "${so_file}"
  done
}

verify_infer_pack_apk() {
  local apk_path="$1"
  local abi="${2:-arm64-v8a}"
  local require_uncompressed="${3:-false}"
  local allow_dsp_skels="${4:-false}"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir}"' RETURN

  python3 - "$apk_path" "$abi" "$tmp_dir" "$require_uncompressed" "$allow_dsp_skels" <<'PY'
import os, sys, zipfile

apk_path, abi, tmp_dir, req_uncomp_raw, allow_dsp_raw = sys.argv[1:6]
require_uncompressed = req_uncomp_raw == "true"
allow_dsp_skels = allow_dsp_raw == "true"
prefix = f"lib/{abi}/"
required = [
    f"{prefix}liblinger_infer.so",
    f"{prefix}liblinger_infer_jni.so",
]
forbidden = [
    f"{prefix}liblingercore.so",
    f"{prefix}liblingercore_jni.so",
    f"{prefix}libomp.so",
    f"{prefix}libggml-hexagon.so",
]
with zipfile.ZipFile(apk_path, "r") as zf:
    names = set(zf.namelist())
    if "AndroidManifest.xml" not in names:
        sys.exit("ERROR: Infer Pack Split APK is missing AndroidManifest.xml")
    for entry in forbidden:
        if entry in names:
            sys.exit(f"ERROR: Infer Pack Split APK contains forbidden library: {entry}")
    misplaced_htp = sorted(n for n in names if n.startswith(prefix) and "libggml-htp-" in n)
    if misplaced_htp:
        sys.exit(f"ERROR: Base Infer Pack Split APK must not contain Hexagon HTP skels in {prefix}: {misplaced_htp}")
    for entry in required:
        if entry not in names:
            sys.exit(f"ERROR: Missing required inference native library in Infer Pack APK: {entry}")

    so_entries = sorted(n for n in names if n.startswith(prefix) and n.endswith(".so"))
    for entry in so_entries:
        info = zf.getinfo(entry)
        if info.file_size == 0:
            sys.exit(f"ERROR: {entry} is empty")
        if require_uncompressed:
            if info.compress_type != zipfile.ZIP_STORED:
                sys.exit(
                    f"ERROR: {entry} must be stored uncompressed (ZIP_STORED) when --require-uncompressed is set, got compress_type={info.compress_type}"
                )
        elif info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            sys.exit(
                f"ERROR: {entry} has unsupported ZIP compression type {info.compress_type}"
            )
        dst = os.path.join(tmp_dir, os.path.basename(entry))
        with zf.open(info, "r") as src, open(dst, "wb") as out:
            out.write(src.read())
        mode = "uncompressed" if info.compress_type == zipfile.ZIP_STORED else "compressed"
        print(
            f"OK: Infer Pack contains {mode} {entry} ({info.compress_size} / {info.file_size} bytes)"
        )

    dsp_entries = sorted(
        n for n in names if (n.startswith("assets/dsp/") or n.startswith("assets/htp/")) and n.endswith(".so")
    )
    if dsp_entries and not allow_dsp_skels:
        sys.exit(
            f"ERROR: Unexpected DSP/HTP skeleton binaries in base infer pack without --allow-dsp-skels: {dsp_entries}"
        )
    if dsp_entries:
        print(f"OK: Exempted {len(dsp_entries)} non-ARM64 DSP/HTP skeleton(s) from AArch64 ELF check")
PY

  local so_file
  for so_file in "${tmp_dir}"/*.so; do
    verify_elf_16k "${so_file}" "true"
  done
}

verify_hexagon_pack_apk() {
  local apk_path="$1"
  local abi="${2:-arm64-v8a}"
  local require_uncompressed="${3:-false}"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir}"' RETURN

  python3 - "$apk_path" "$abi" "$tmp_dir" "$require_uncompressed" <<'PY'
import json, os, sys, zipfile

apk_path, abi, tmp_dir, req_uncomp_raw = sys.argv[1:5]
require_uncompressed = req_uncomp_raw == "true"
prefix = f"lib/{abi}/"
required_libs = [
    f"{prefix}libggml-hexagon.so",
]
forbidden_libs = [
    f"{prefix}liblingercore.so",
    f"{prefix}liblingercore_jni.so",
    f"{prefix}liblinger_infer.so",
    f"{prefix}liblinger_infer_jni.so",
    f"{prefix}libomp.so",
]
required_htp_assets = [
    "assets/htp/libggml-htp-v73.so",
    "assets/htp/libggml-htp-v75.so",
    "assets/htp/libggml-htp-v79.so",
    "assets/htp/libggml-htp-v81.so",
    "assets/htp/libggml-htp-v85.so",
    "assets/htp/manifest.json",
]

with zipfile.ZipFile(apk_path, "r") as zf:
    names = set(zf.namelist())
    if "AndroidManifest.xml" not in names:
        sys.exit("ERROR: Hexagon Pack Split APK is missing AndroidManifest.xml")
    for entry in forbidden_libs:
        if entry in names:
            sys.exit(f"ERROR: Hexagon Pack Split APK contains forbidden library: {entry}")
    misplaced_skels = sorted(n for n in names if n.startswith(prefix) and "libggml-htp-" in n)
    if misplaced_skels:
        sys.exit(
            f"ERROR: Hexagon QDSP6 skels must reside in assets/htp/, NEVER in {prefix}: {misplaced_skels}"
        )
    for entry in required_libs:
        if entry not in names:
            sys.exit(f"ERROR: Missing required Hexagon plugin library in Split APK: {entry}")
    for entry in required_htp_assets:
        if entry not in names:
            sys.exit(f"ERROR: Missing required signed Hexagon HTP asset in Split APK: {entry}")
        info = zf.getinfo(entry)
        if info.file_size == 0:
            sys.exit(f"ERROR: Hexagon HTP asset is empty: {entry}")

    manifest_raw = zf.read("assets/htp/manifest.json").decode("utf-8")
    manifest_obj = json.loads(manifest_raw)
    if manifest_obj.get("abi_version", 0) < 3:
        sys.exit(f"ERROR: Hexagon assets/htp/manifest.json abi_version < 3: {manifest_obj}")

    so_entries = sorted(n for n in names if n.startswith(prefix) and n.endswith(".so"))
    for entry in so_entries:
        info = zf.getinfo(entry)
        if info.file_size == 0:
            sys.exit(f"ERROR: {entry} is empty")
        if require_uncompressed:
            if info.compress_type != zipfile.ZIP_STORED:
                sys.exit(
                    f"ERROR: {entry} must be stored uncompressed (ZIP_STORED) when --require-uncompressed is set, got compress_type={info.compress_type}"
                )
        elif info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            sys.exit(
                f"ERROR: {entry} has unsupported ZIP compression type {info.compress_type}"
            )
        dst = os.path.join(tmp_dir, os.path.basename(entry))
        with zf.open(info, "r") as src, open(dst, "wb") as out:
            out.write(src.read())
        mode = "uncompressed" if info.compress_type == zipfile.ZIP_STORED else "compressed"
        print(
            f"OK: Hexagon Pack contains {mode} {entry} ({info.compress_size} / {info.file_size} bytes)"
        )
    print(f"OK: Hexagon Pack contains all 5 QDSP6 skels + manifest.json under assets/htp/ (zero skels in {prefix})")
PY

  local so_file
  for so_file in "${tmp_dir}"/*.so; do
    verify_elf_16k "${so_file}" "true"
  done
}

verify_manifest_fastrpc() {
  local manifest_path="${MOBILE_DIR}/android/app/src/main/AndroidManifest.xml"
  python3 - "$manifest_path" <<'PY'
import sys
import xml.etree.ElementTree as ET

manifest_path = sys.argv[1]
ns = {"android": "http://schemas.android.com/apk/res/android"}
root = ET.parse(manifest_path).getroot()
app = root.find("application")
if app is None:
    sys.exit(f"ERROR: {manifest_path} is missing <application>")

libs = {}
for el in app.findall("uses-native-library"):
    name = el.attrib.get(f"{{{ns['android']}}}name", "")
    req = el.attrib.get(f"{{{ns['android']}}}required", "")
    libs[name] = req

for required_name in ("libcdsprpc.so", "libadsprpc.so"):
    if required_name not in libs:
        sys.exit(f"ERROR: {manifest_path} is missing <uses-native-library android:name=\"{required_name}\" android:required=\"false\" />")
    if libs[required_name].lower() != "false":
        sys.exit(f"ERROR: {manifest_path} must declare {required_name} with android:required=\"false\" (got {libs[required_name]!r})")

print("OK: AndroidManifest.xml declares optional FastRPC native libraries (libcdsprpc.so, libadsprpc.so, required=false)")
PY
}

verify_voice_pack_apk() {
  local apk_path="$1"
  local abi="${2:-arm64-v8a}"
  local require_uncompressed="${3:-false}"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "${tmp_dir}"' RETURN

  python3 - "$apk_path" "$abi" "$tmp_dir" "$require_uncompressed" <<'PY'
import os, sys, zipfile

apk_path, abi, tmp_dir, req_uncomp_raw = sys.argv[1:5]
require_uncompressed = req_uncomp_raw == "true"
prefix = f"lib/{abi}/"
required = [
    f"{prefix}liblkjingle_peerconnection_so.so",
    f"{prefix}liblivekit_ffi.so",
    f"{prefix}libjnidispatch.so",
]
forbidden = [
    f"{prefix}liblingercore.so",
    f"{prefix}liblingercore_jni.so",
]
with zipfile.ZipFile(apk_path, "r") as zf:
    names = set(zf.namelist())
    if "AndroidManifest.xml" not in names:
        sys.exit("ERROR: Voice Pack Split APK is missing AndroidManifest.xml")
    for entry in forbidden:
        if entry in names:
            sys.exit(f"ERROR: Voice Pack Split APK must not duplicate base native lib: {entry}")
    for entry in required:
        if entry not in names:
            sys.exit(f"ERROR: Missing required LiveKit native library in Voice Pack APK: {entry}")

    so_entries = sorted(n for n in names if n.startswith(prefix) and n.endswith(".so"))
    for entry in so_entries:
        info = zf.getinfo(entry)
        if info.file_size == 0:
            sys.exit(f"ERROR: {entry} is empty")
        if require_uncompressed:
            if info.compress_type != zipfile.ZIP_STORED:
                sys.exit(
                    f"ERROR: {entry} must be stored uncompressed (ZIP_STORED) when --require-uncompressed is set, got compress_type={info.compress_type}"
                )
        elif info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            sys.exit(
                f"ERROR: {entry} has unsupported ZIP compression type {info.compress_type}"
            )
        dst = os.path.join(tmp_dir, os.path.basename(entry))
        with zf.open(info, "r") as src, open(dst, "wb") as out:
            out.write(src.read())
        mode = "uncompressed" if info.compress_type == zipfile.ZIP_STORED else "compressed"
        print(
            f"OK: Voice Pack contains {mode} {entry} ({info.compress_size} / {info.file_size} bytes)"
        )
PY

  local so_file
  for so_file in "${tmp_dir}"/*.so; do
    verify_elf_16k "${so_file}"
  done
}

if [[ "${1:-}" == "--verify-elf" ]]; then
  if [[ $# -ne 2 ]]; then
    echo "Usage: $0 --verify-elf <path.so>" >&2
    exit 2
  fi
  verify_elf_16k "$2"
  exit 0
fi

if [[ "${1:-}" == "--verify-apk" ]]; then
  if [[ $# -lt 2 || $# -gt 5 ]]; then
    echo "Usage: $0 --verify-apk <path.apk> [abi] [--require-uncompressed] [--expect-voice-excluded|--expect-voice-bundled]" >&2
    exit 2
  fi
  apk_arg="$2"
  abi_arg="arm64-v8a"
  req_uncomp="false"
  voice_expect="any"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --require-uncompressed) req_uncomp="true" ;;
      --expect-voice-excluded) voice_expect="excluded" ;;
      --expect-voice-bundled) voice_expect="bundled" ;;
      *) abi_arg="$1" ;;
    esac
    shift
  done
  verify_apk_native_libs "${apk_arg}" "${abi_arg}" "${req_uncomp}" "${voice_expect}"
  exit 0
fi

if [[ "${1:-}" == "--verify-voice-pack" ]]; then
  if [[ $# -lt 2 || $# -gt 4 ]]; then
    echo "Usage: $0 --verify-voice-pack <split.apk> [abi] [--require-uncompressed]" >&2
    exit 2
  fi
  apk_arg="$2"
  abi_arg="arm64-v8a"
  req_uncomp="false"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --require-uncompressed) req_uncomp="true" ;;
      *) abi_arg="$1" ;;
    esac
    shift
  done
  verify_voice_pack_apk "${apk_arg}" "${abi_arg}" "${req_uncomp}"
  exit 0
fi

if [[ "${1:-}" == "--verify-infer-pack" ]]; then
  if [[ $# -lt 2 || $# -gt 5 ]]; then
    echo "Usage: $0 --verify-infer-pack <split.apk> [abi] [--require-uncompressed] [--allow-dsp-skels]" >&2
    exit 2
  fi
  apk_arg="$2"
  abi_arg="arm64-v8a"
  req_uncomp="false"
  allow_dsp="false"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --require-uncompressed) req_uncomp="true" ;;
      --allow-dsp-skels) allow_dsp="true" ;;
      *) abi_arg="$1" ;;
    esac
    shift
  done
  verify_infer_pack_apk "${apk_arg}" "${abi_arg}" "${req_uncomp}" "${allow_dsp}"
  exit 0
fi

if [[ "${1:-}" == "--verify-hexagon-pack" ]]; then
  if [[ $# -lt 2 || $# -gt 4 ]]; then
    echo "Usage: $0 --verify-hexagon-pack <split.apk> [abi] [--require-uncompressed]" >&2
    exit 2
  fi
  apk_arg="$2"
  abi_arg="arm64-v8a"
  req_uncomp="false"
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --require-uncompressed) req_uncomp="true" ;;
      *) abi_arg="$1" ;;
    esac
    shift
  done
  verify_hexagon_pack_apk "${apk_arg}" "${abi_arg}" "${req_uncomp}"
  exit 0
fi

if [[ "${1:-}" == "--verify-manifest-fastrpc" ]]; then
  verify_manifest_fastrpc
  exit 0
fi

echo "==> [1/5] Checking mobile Go core dependency isolation..."
python3 - "${MOBILE_DIR}" <<'PY'
import os, subprocess, sys

mobile_dir = sys.argv[1]
packages = [
    "./corebridge",
    "./cmd/liblingercore",
    "./internal/api",
    "./internal/cache",
    "./internal/config",
    "./internal/deeplink",
    "./internal/discovery",
    "./internal/edgemodel",
    "./internal/helpers",
    "./internal/herdr",
    "./internal/i18n",
    "./internal/pushbridge",
    "./internal/qrscan",
    "./internal/realtime",
    "./internal/relaytransport",
    "./internal/state",
    "./internal/updater",
    "./internal/voice",
]
forbidden = (
    "github.com/egoist/mygo",
    "livekit/server-sdk-go",
    "pion/webrtc",
    "ebitengine/purego",
    "opus",
)

failed = False
for pkg in packages:
    res = subprocess.run(
        ["go", "list", "-f", '{{join .Deps "\\n"}}', pkg],
        cwd=mobile_dir,
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print(f"ERROR: go list failed for {pkg}:\n{res.stderr}", file=sys.stderr)
        failed = True
        continue
    leaks = [d for d in res.stdout.splitlines() if any(f in d for f in forbidden)]
    if leaks:
        print(f"ERROR: {pkg} leaks forbidden deps: {leaks[:8]}", file=sys.stderr)
        failed = True
if failed:
    sys.exit(1)

android_env = dict(os.environ, GOOS="android", GOARCH="arm64", CGO_ENABLED="1")
android_res = subprocess.run(
    ["go", "list", "-tags", "sqlite_fts5", "-f", '{{join .Deps "\\n"}}', "./cmd/liblingercore"],
    cwd=mobile_dir,
    env=android_env,
    capture_output=True,
    text=True,
)
if android_res.returncode != 0:
    sys.exit(f"ERROR: Android go list failed for ./cmd/liblingercore:\n{android_res.stderr}")
android_deps = android_res.stdout.splitlines()
if "github.com/mattn/go-sqlite3" not in android_deps:
    sys.exit("ERROR: Android ./cmd/liblingercore must use CGo github.com/mattn/go-sqlite3 under -tags sqlite_fts5")
modernc_leaks = [d for d in android_deps if d.startswith("modernc.org/")]
if modernc_leaks:
    sys.exit(f"ERROR: Android ./cmd/liblingercore leaks modernc.org deps: {modernc_leaks[:8]}")
android_forbidden = [d for d in android_deps if any(f in d for f in forbidden)]
if android_forbidden:
    sys.exit(f"ERROR: Android ./cmd/liblingercore leaks forbidden deps: {android_forbidden[:8]}")

print(f"OK: {len(packages)} mobile core packages have zero forbidden imports (Android CGo SQLite3 verified)")
PY

echo "==> [2/5] Running mobile core Go vet & race tests..."
(
  cd "${MOBILE_DIR}"
  export GORACE="${GORACE:-atexit_sleep_ms=0}"
  go vet ./corebridge/... ./cmd/liblingercore/... ./internal/qrscan/...
  if [[ "${1:-}" == "--all-go" ]]; then
    go test -race -p 2 -count=1 ./...
  else
    go test -race -count=1 \
      ./internal/i18n/... \
      ./internal/config/... \
      ./internal/cache/... \
      ./internal/deeplink/... \
      ./internal/discovery/... \
      ./internal/helpers/... \
      ./internal/herdr/... \
      ./internal/pushbridge/... \
      ./internal/qrscan/... \
      ./internal/relaytransport/... \
      ./internal/updater/... \
      ./internal/voice/... \
      ./internal/state/... \
      ./corebridge/...
  fi
  go test -race -count=1 -tags sqlite_fts5 ./internal/cache/...
)

echo "==> [3/5] Smoke-building host C ABI shared library (./cmd/liblingercore)..."
SMOKE_DIR="$(mktemp -d)"
trap 'rm -rf "${SMOKE_DIR}"' EXIT
case "$(uname -s)" in
  Darwin) SMOKE_LIB="${SMOKE_DIR}/liblingercore.dylib" ;;
  *) SMOKE_LIB="${SMOKE_DIR}/liblingercore.so" ;;
esac
(
  cd "${MOBILE_DIR}"
  CGO_ENABLED=1 go build -buildmode=c-shared -tags sqlite_fts5 -o "${SMOKE_LIB}" ./cmd/liblingercore
)
if [[ ! -s "${SMOKE_LIB}" || ! -s "${SMOKE_DIR}/liblingercore.h" ]]; then
  echo "ERROR: Missing C ABI smoke build output or generated header" >&2
  exit 1
fi
echo "OK: Built ${SMOKE_LIB} ($(wc -c < "${SMOKE_LIB}" | tr -d ' ') bytes) + liblingercore.h"

echo "==> [4/5] Checking Android strings*.xml EN vs zh-rCN parity..."
python3 - "${MOBILE_DIR}/android/app/src/main/res" <<'PY'
import glob, os, re, sys
import xml.etree.ElementTree as ET

res_dir = sys.argv[1]
# Feature screens may keep their strings in values/strings_<feature>.xml; every
# EN file needs a zh-rCN file of the same name, and keys are unique across files.
en_paths = sorted(glob.glob(os.path.join(res_dir, "values", "strings*.xml")))
zh_paths = sorted(glob.glob(os.path.join(res_dir, "values-zh-rCN", "strings*.xml")))
en_names = [os.path.basename(p) for p in en_paths]
zh_names = [os.path.basename(p) for p in zh_paths]
if en_names != zh_names:
    sys.exit(f"ERROR: strings file drift: values={en_names} values-zh-rCN={zh_names}")

cjk_re = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
for en_path in en_paths:
    if cjk_re.search(open(en_path, "r", encoding="utf-8").read()):
        sys.exit(f"ERROR: {en_path} contains raw CJK characters (use XML entities for autonyms)")

def load_strings(paths):
    out = {}
    for path in paths:
        tree = ET.parse(path)
        for el in tree.getroot().findall("string"):
            name = el.attrib["name"]
            if name in out:
                sys.exit(f"ERROR: duplicate string key {name!r} in {path}")
            out[name] = "".join(el.itertext())
    return out

en = load_strings(en_paths)
zh = load_strings(zh_paths)
missing_zh = sorted(set(en) - set(zh))
extra_zh = sorted(set(zh) - set(en))
if missing_zh or extra_zh:
    sys.exit(f"ERROR: strings key drift: missing_in_zh={missing_zh}, extra_in_zh={extra_zh}")

fmt_re = re.compile(r"%(?:\d+\$)?[-#+ 0,(]*\d*(?:\.\d+)?[a-zA-Z%]")
for key in sorted(en):
    fe = sorted(m for m in fmt_re.findall(en[key]) if m != "%%")
    fz = sorted(m for m in fmt_re.findall(zh[key]) if m != "%%")
    if fe != fz:
        sys.exit(f"ERROR: format placeholder mismatch for {key!r}: EN={fe} vs ZH={fz}")
    if not en[key].strip() or not zh[key].strip():
        sys.exit(f"ERROR: empty translation value for {key!r}")

print(f"OK: {len(en)} Android strings verified in strict 1:1 EN/zh-rCN parity")
PY

echo "==> [5/5] Checking canonical 81 Android music agent avatar VectorDrawables..."
python3 - "${REPO_ROOT}" <<'PY'
import glob, os, sys
import xml.etree.ElementTree as ET

repo_root = sys.argv[1]
dst_dir = os.path.join(repo_root, "mobile/android/app/src/main/res/drawable")
legacy_dir = os.path.join(repo_root, "mobile/android/app/src/main/res/drawable-nodpi")
src_dir = os.path.join(repo_root, "apps/web/public/agent-avatars")

families = ("note", "beat", "band")
canonical = [
    f"{families[i % len(families)]}_{(i // len(families)) + 1:02d}"
    for i in range(len(families) * 27)
]
expected_xmls = {f"avatar_{name}.xml" for name in canonical}

retired_webps = sorted(glob.glob(os.path.join(legacy_dir, "avatar_*.webp")))
if retired_webps:
    sys.exit(f"ERROR: Retired WebP agent avatars still present: {retired_webps[:5]}")

actual_xmls = {
    os.path.basename(p)
    for p in glob.glob(os.path.join(dst_dir, "avatar_*.xml"))
}
extra_xmls = sorted(actual_xmls - expected_xmls)
if extra_xmls:
    sys.exit(f"ERROR: Unexpected non-canonical avatar drawables in {dst_dir}: {extra_xmls[:5]}")

for name in canonical:
    src = os.path.join(src_dir, f"{name}.svg")
    if not os.path.isfile(src) or os.path.getsize(src) == 0:
        sys.exit(f"ERROR: Missing or empty source Web avatar SVG: {src}")
    dst = os.path.join(dst_dir, f"avatar_{name}.xml")
    if not os.path.isfile(dst) or os.path.getsize(dst) == 0:
        sys.exit(f"ERROR: Missing or empty Android avatar VectorDrawable: {dst}")
    try:
        root = ET.parse(dst).getroot()
    except ET.ParseError as exc:
        sys.exit(f"ERROR: Invalid XML in Android avatar VectorDrawable {dst}: {exc}")
    if root.tag != "vector" or not list(root.iter("path")):
        sys.exit(f"ERROR: Malformed VectorDrawable (missing <vector> or <path>) in {dst}")

print(f"OK: {len(canonical)} canonical music agent avatar VectorDrawables verified (0 retired .webp files)")
PY

echo "==> [6/6] Checking AndroidManifest.xml optional FastRPC native library declarations..."
verify_manifest_fastrpc

echo "All Mobile Hybrid v2 checks passed."
