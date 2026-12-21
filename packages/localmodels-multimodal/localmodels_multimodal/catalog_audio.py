"""Audio engine and voice model catalog (Phase 3: Sherpa-ONNX & MLX Audio)."""

from __future__ import annotations

import os
import stat
import tarfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .state import assert_no_symlink_in_tree, ensure_private_dir

SHERPA_ONNX_PLATFORMS: Tuple[str, ...] = (
    "darwin/arm64",
    "darwin/x86_64",
    "linux/x86_64",
    "linux/arm64",
    "windows/x86_64",
)

AUDIO_ENGINE_SHERPA_ONNX = "sherpa-onnx"
AUDIO_ENGINE_MLX_AUDIO = "mlx-audio"

MODEL_ID_KOKORO_V11 = "lx-kokoro-v1.1-multi"
MODEL_ID_FUNASR_NANO = "lx-funasr-nano-int8"
MODEL_ID_QWEN3_ASR_8BIT = "lx-qwen3-asr-1.7b-8bit"
MODEL_ID_QWEN3_TTS_CUSTOMVOICE = "lx-qwen3-tts-0.6b-customvoice"

def build_audio_catalog(
    engine_spec_cls: Any,
    model_spec_cls: Any,
    artifact_spec_cls: Any,
    apple_silicon_platforms: Tuple[str, ...],
) -> Tuple[Tuple[Any, ...], Tuple[Any, ...]]:
    """Build Phase 3 audio EngineSpec and ModelSpec tuples without circular imports."""
    engines = (
        engine_spec_cls(
            id=AUDIO_ENGINE_SHERPA_ONNX,
            name="Sherpa-ONNX",
            modality="audio",
            package_spec="sherpa-onnx",
            extra_packages=("numpy",),
            executables=("sherpa-onnx-cli",),
            external_paths=(),
            install_hint="Install Sherpa-ONNX in an isolated venv with `uv pip install sherpa-onnx numpy`.",
            supports_service_control=False,
            description="Cross-platform ONNX voice runtime for Kokoro v1.1 bilingual TTS and FunASR Nano ASR.",
            supported_platforms=SHERPA_ONNX_PLATFORMS,
        ),
        engine_spec_cls(
            id=AUDIO_ENGINE_MLX_AUDIO,
            name="MLX Audio",
            modality="audio",
            package_spec="mlx-audio",
            extra_packages=(),
            executables=("mlx_audio.stt.generate", "mlx_audio.tts.generate"),
            external_paths=(),
            install_hint="Install MLX Audio on Apple Silicon macOS with `uv pip install mlx-audio`.",
            supports_service_control=False,
            description="Apple Silicon Metal MLX audio engine for 8-bit Qwen3-ASR 1.7B and Qwen3-TTS CustomVoice.",
            supported_platforms=apple_silicon_platforms,
            min_python="3.11",
        ),
    )
    models = (
        model_spec_cls(
            id=MODEL_ID_KOKORO_V11,
            name="Kokoro v1.1 (ZH/EN)",
            engine=AUDIO_ENGINE_SHERPA_ONNX,
            modality="audio",
            role="tts",
            license="Apache-2.0",
            quantization="ONNX FP32",
            repo_id="csukuangfj/kokoro-multi-lang-v1_1",
            upstream_repo_id="csukuangfj/kokoro-multi-lang-v1_1",
            artifact_repo_id="csukuangfj/kokoro-multi-lang-v1_1",
            dir_name="kokoro-multi-lang-v1_1",
            estimated_disk_bytes=426_600_000,
            estimated_peak_bytes=805_306_368,
            resident=False,
            external_patterns=("kokoro-multi-lang-v1_1", "kokoro-v1.1"),
            hf_cache_repos=("csukuangfj/kokoro-multi-lang-v1_1",),
            description="Cross-platform bilingual Chinese and English text-to-speech model running on Sherpa-ONNX.",
            supported_platforms=SHERPA_ONNX_PLATFORMS,
        ),
        model_spec_cls(
            id=MODEL_ID_FUNASR_NANO,
            name="FunASR Nano",
            engine=AUDIO_ENGINE_SHERPA_ONNX,
            modality="audio",
            role="asr",
            license="Apache-2.0",
            quantization="INT8 ONNX",
            repo_id="csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
            upstream_repo_id="csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
            artifact_repo_id="csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
            dir_name="sherpa-onnx-funasr-nano-int8-2025-12-30",
            estimated_disk_bytes=1_009_700_000,
            estimated_peak_bytes=1_288_490_188,
            resident=False,
            external_patterns=("funasr-nano-int8",),
            hf_cache_repos=("csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",),
            description="Cross-platform INT8 ONNX speech recognition model with strong Chinese-English code-switching.",
            supported_platforms=SHERPA_ONNX_PLATFORMS,
            artifacts=(
                artifact_spec_cls(
                    repo_id="csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
                    files=(
                        "encoder_adaptor.int8.onnx",
                        "llm.int8.onnx",
                        "embedding.int8.onnx",
                        "Qwen3-0.6B/tokenizer.json",
                        "Qwen3-0.6B/vocab.json",
                        "Qwen3-0.6B/merges.txt",
                    ),
                ),
            ),
        ),
        model_spec_cls(
            id=MODEL_ID_QWEN3_ASR_8BIT,
            name="Qwen3-ASR 1.7B (8-bit)",
            engine=AUDIO_ENGINE_MLX_AUDIO,
            modality="audio",
            role="asr",
            license="Apache-2.0",
            quantization="8-bit MLX",
            repo_id="mlx-community/Qwen3-ASR-1.7B-8bit",
            upstream_repo_id="Qwen/Qwen3-ASR-1.7B-hf",
            artifact_repo_id="mlx-community/Qwen3-ASR-1.7B-8bit",
            dir_name="Qwen3-ASR-1.7B-8bit",
            estimated_disk_bytes=2_467_900_000,
            estimated_peak_bytes=3_400_000_000,
            resident=False,
            external_patterns=("qwen3-asr-1.7b",),
            hf_cache_repos=("mlx-community/Qwen3-ASR-1.7B-8bit",),
            description="High-accuracy 8-bit MLX multilingual speech recognition model for Apple Silicon.",
            supported_platforms=apple_silicon_platforms,
        ),
        model_spec_cls(
            id=MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
            name="Qwen3-TTS CustomVoice (8-bit)",
            engine=AUDIO_ENGINE_MLX_AUDIO,
            modality="audio",
            role="tts",
            license="Apache-2.0",
            quantization="8-bit MLX",
            repo_id="mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",
            upstream_repo_id="Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
            artifact_repo_id="mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",
            dir_name="Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",
            estimated_disk_bytes=1_973_600_000,
            estimated_peak_bytes=2_800_000_000,
            resident=False,
            external_patterns=("qwen3-tts-12hz-0.6b-customvoice",),
            hf_cache_repos=("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",),
            description="8-bit MLX CustomVoice text-to-speech with 9 preset multilingual voices on Apple Silicon.",
            supported_platforms=apple_silicon_platforms,
        ),
    )
    return engines, models


def __getattr__(name: str) -> Any:
    if name in ("AUDIO_ENGINES", "AUDIO_MODELS"):
        from . import catalog

        return getattr(catalog, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

# Curated Kokoro v1.1 multi-lang speakers using lx_kokoro_* IDs so they never
# collide with retired upstream v1.0 Kokoro voice filters.
KOKORO_V11_VOICES: Tuple[Dict[str, object], ...] = (
    {"id": "lx_kokoro_zf_001", "name": "Xiaomei (ZH/EN Female)", "language": "zh", "gender": "female", "is_clone": False, "sid": 3},
    {"id": "lx_kokoro_zf_002", "name": "Xiaoxue (ZH/EN Soft)", "language": "zh", "gender": "female", "is_clone": False, "sid": 4},
    {"id": "lx_kokoro_zf_003", "name": "Xiaolin (ZH/EN Clear)", "language": "zh", "gender": "female", "is_clone": False, "sid": 5},
    {"id": "lx_kokoro_zm_009", "name": "Yunfei (ZH/EN Male)", "language": "zh", "gender": "male", "is_clone": False, "sid": 58},
    {"id": "lx_kokoro_zm_010", "name": "Yunyang (ZH/EN News)", "language": "zh", "gender": "male", "is_clone": False, "sid": 59},
    {"id": "lx_kokoro_af_maple", "name": "Maple (US Female)", "language": "en", "gender": "female", "is_clone": False, "sid": 0},
    {"id": "lx_kokoro_af_sol", "name": "Sol (US Female Warm)", "language": "en", "gender": "female", "is_clone": False, "sid": 1},
    {"id": "lx_kokoro_bf_vale", "name": "Vale (UK Female)", "language": "en", "gender": "female", "is_clone": False, "sid": 2},
)

# Official 9 preset speakers from Qwen3-TTS-12Hz-0.6B-CustomVoice config.json.
QWEN3_TTS_CUSTOM_VOICES: Tuple[Dict[str, object], ...] = (
    {"id": "vivian", "name": "Vivian (ZH Bright Female)", "language": "zh", "gender": "female", "is_clone": False},
    {"id": "serena", "name": "Serena (ZH Warm Female)", "language": "zh", "gender": "female", "is_clone": False},
    {"id": "uncle_fu", "name": "Uncle Fu (ZH Deep Male)", "language": "zh", "gender": "male", "is_clone": False},
    {"id": "dylan", "name": "Dylan (Beijing Male)", "language": "zh", "gender": "male", "is_clone": False},
    {"id": "eric", "name": "Eric (Sichuan Male)", "language": "zh", "gender": "male", "is_clone": False},
    {"id": "ryan", "name": "Ryan (EN Dynamic Male)", "language": "en", "gender": "male", "is_clone": False},
    {"id": "aiden", "name": "Aiden (EN Clear Male)", "language": "en", "gender": "male", "is_clone": False},
    {"id": "ono_anna", "name": "Ono Anna (JA Female)", "language": "ja", "gender": "female", "is_clone": False},
    {"id": "sohee", "name": "Sohee (KO Female)", "language": "ko", "gender": "female", "is_clone": False},
)

AUDIO_MODEL_VOICES: Dict[str, Tuple[Dict[str, object], ...]] = {
    MODEL_ID_KOKORO_V11: KOKORO_V11_VOICES,
    MODEL_ID_QWEN3_TTS_CUSTOMVOICE: QWEN3_TTS_CUSTOM_VOICES,
}

_KOKORO_ALIAS_TO_SID: Dict[str, int] = {
    "af_maple": 0,
    "af_sol": 1,
    "bf_vale": 2,
    "zf_001": 3,
    "zf_002": 4,
    "zf_003": 5,
    "zm_009": 58,
    "zm_010": 59,
}
for _v in KOKORO_V11_VOICES:
    _KOKORO_ALIAS_TO_SID[str(_v["id"]).lower()] = int(_v["sid"])  # type: ignore[arg-type]


def resolve_kokoro_v11_speaker(voice: Optional[str]) -> Tuple[str, int]:
    """Resolve a Kokoro v1.1 voice ID or alias to (canonical_voice_id, sid)."""
    default_id = str(KOKORO_V11_VOICES[0]["id"])
    default_sid = int(KOKORO_V11_VOICES[0]["sid"])  # type: ignore[arg-type]
    if not voice or not voice.strip():
        return default_id, default_sid
    key = voice.strip().lower()
    if key in _KOKORO_ALIAS_TO_SID:
        sid = _KOKORO_ALIAS_TO_SID[key]
        for entry in KOKORO_V11_VOICES:
            if int(entry["sid"]) == sid:  # type: ignore[arg-type]
                return str(entry["id"]), sid
        return key, sid
    if key.isdigit():
        sid_num = int(key)
        if 0 <= sid_num < 103:
            for entry in KOKORO_V11_VOICES:
                if int(entry["sid"]) == sid_num:  # type: ignore[arg-type]
                    return str(entry["id"]), sid_num
            return f"lx_kokoro_sid_{sid_num}", sid_num
    raise ValueError(f"Unknown Kokoro v1.1 voice: {voice!r}")


def resolve_qwen3_tts_speaker(voice: Optional[str]) -> str:
    """Resolve a Qwen3-TTS CustomVoice speaker ID."""
    default_id = str(QWEN3_TTS_CUSTOM_VOICES[0]["id"])
    if not voice or not voice.strip():
        return default_id
    key = voice.strip().lower()
    valid = {str(v["id"]).lower(): str(v["id"]) for v in QWEN3_TTS_CUSTOM_VOICES}
    if key in valid:
        return valid[key]
    raise ValueError(f"Unknown Qwen3-TTS CustomVoice speaker: {voice!r}")


MAX_ARCHIVE_FILES = 4096
MAX_ARCHIVE_EXTRACTED_BYTES = 4 * (1 << 30)
_ARCHIVE_COPY_CHUNK = 64 * 1024


def _safe_archive_rel_path(raw_name: str, *, strip_components: int = 0) -> Optional[Path]:
    normalized = raw_name.replace("\\", "/")
    if "\x00" in normalized or normalized.startswith("/"):
        return None
    parts = [p for p in normalized.split("/") if p and p != "."]
    if any(p == ".." or ":" in p for p in parts):
        return None
    if strip_components > 0:
        parts = parts[strip_components:]
    if not parts:
        return None
    return Path(*parts)


def safe_extract_tar_archive(
    archive_path: Path,
    dest_dir: Path,
    trusted_root: Path,
    *,
    strip_components: int = 0,
    max_files: int = MAX_ARCHIVE_FILES,
    max_total_bytes: int = MAX_ARCHIVE_EXTRACTED_BYTES,
) -> List[Path]:
    """Safely extract a .tar / .tar.bz2 / .tar.gz archive into dest_dir.

    Enforces:
    - No path traversal (absolute paths, '..', drive letters, NUL bytes)
    - No symlinks, hardlinks, FIFOs, or device nodes
    - Bounded file count and bounded total decompressed bytes (anti-bomb)
    - Strict trusted_root symlink confinement on every destination path
    """
    assert_no_symlink_in_tree(dest_dir, trusted_root)
    ensure_private_dir(dest_dir, trusted_root=trusted_root)

    extracted_files: List[Path] = []
    total_written = 0

    with tarfile.open(str(archive_path), mode="r:*") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk():
                raise ValueError(f"refusing symlink or hardlink entry in archive: {member.name!r}")
            if not (member.isdir() or member.isreg()):
                raise ValueError(f"refusing unsupported special entry in archive: {member.name!r}")

            rel = _safe_archive_rel_path(member.name, strip_components=strip_components)
            if rel is None:
                if member.isdir() and strip_components > 0:
                    continue
                raise ValueError(f"refusing unsafe archive member path: {member.name!r}")

            target = dest_dir / rel
            assert_no_symlink_in_tree(target, trusted_root)

            if member.isdir():
                ensure_private_dir(target, trusted_root=trusted_root)
                continue

            if len(extracted_files) >= max_files:
                raise ValueError(f"archive exceeds maximum file count ({max_files})")
            if member.size < 0 or (total_written + member.size) > max_total_bytes:
                raise ValueError(f"archive exceeds maximum extracted size ({max_total_bytes} bytes)")

            ensure_private_dir(target.parent, trusted_root=trusted_root)
            if os.path.lexists(str(target)):
                st = target.lstat()
                if stat.S_ISLNK(st.st_mode):
                    raise ValueError(f"refusing to overwrite symlink: {target}")

            src = tf.extractfile(member)
            if src is None:
                raise ValueError(f"cannot read archive member payload: {member.name!r}")
            with src, open(target, "wb") as out:
                member_written = 0
                while True:
                    chunk = src.read(_ARCHIVE_COPY_CHUNK)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    member_written += len(chunk)
                    if total_written > max_total_bytes:
                        raise ValueError(f"archive stream exceeded maximum extracted size ({max_total_bytes} bytes)")
                    out.write(chunk)
            extracted_files.append(target)

    return extracted_files
