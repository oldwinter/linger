"""Curated Apache-2.0 non-LLM multimodal engine and model catalog."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Tuple

GIB = 1 << 30
MIB = 1 << 20

APPLE_SILICON_PLATFORMS: Tuple[str, ...] = ("darwin/arm64",)
CROSS_PLATFORM_TARGETS: Tuple[str, ...] = (
    "darwin/arm64",
    "darwin/x86_64",
    "linux/x86_64",
    "linux/arm64",
    "windows/x86_64",
    "windows/arm64",
)


@dataclass(frozen=True)
class ArtifactSpec:
    """One downloadable repository component of a single- or multi-repo model."""

    repo_id: str
    subdir: str = ""
    files: Tuple[str, ...] = ()
    revision: str = "main"
    modelscope_repo_id: str = ""


@dataclass(frozen=True)
class EngineSpec:
    id: str
    name: str
    modality: str
    package_spec: str
    executables: Tuple[str, ...]
    external_paths: Tuple[str, ...]
    install_hint: str
    supports_service_control: bool = False
    description: str = ""
    supported_platforms: Tuple[str, ...] = APPLE_SILICON_PLATFORMS
    extra_packages: Tuple[str, ...] = ()
    min_python: str = ""


@dataclass(frozen=True)
class ModelSpec:
    id: str
    name: str
    engine: str
    modality: str
    role: str
    license: str
    quantization: str
    repo_id: str
    dir_name: str
    estimated_disk_bytes: int
    estimated_peak_bytes: int
    resident: bool = False
    supports_edit: bool = False
    requires_exclusive_lease: bool = False
    external_patterns: Tuple[str, ...] = ()
    hf_cache_repos: Tuple[str, ...] = ()
    description: str = ""
    supported_platforms: Tuple[str, ...] = APPLE_SILICON_PLATFORMS
    upstream_repo_id: str = ""
    artifact_repo_id: str = ""
    modelscope_repo_id: str = ""
    artifacts: Tuple[ArtifactSpec, ...] = ()

    def effective_upstream_repo_id(self) -> str:
        return self.upstream_repo_id or self.repo_id

    def effective_artifact_repo_id(self) -> str:
        return self.artifact_repo_id or self.repo_id

    def effective_artifacts(self) -> Tuple[ArtifactSpec, ...]:
        if self.artifacts:
            return self.artifacts
        return (
            ArtifactSpec(
                repo_id=self.effective_artifact_repo_id(),
                modelscope_repo_id=self.modelscope_repo_id,
            ),
        )


_BASE_ENGINES: Tuple[EngineSpec, ...] = (
    EngineSpec(
        id="omlx",
        name="oMLX",
        modality="retrieval",
        package_spec="omlx",
        executables=("omlx", "omlx-cli"),
        external_paths=(
            "/Applications/oMLX.app/Contents/MacOS/omlx-cli",
            "~/.omlx/bin/omlx",
        ),
        install_hint="Install oMLX on Apple Silicon macOS with `uv tool install omlx` or oMLX.app.",
        supports_service_control=True,
        description="Apple Silicon MLX server for resident retrieval, reranking, and /v1/systemone decisions.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    EngineSpec(
        id="mflux",
        name="mflux",
        modality="image",
        package_spec="mflux",
        executables=(
            "mflux-generate-flux2",
            "mflux-generate-flux2-edit",
            "mflux-generate-z-image-turbo",
        ),
        external_paths=(),
        install_hint="Install mflux on Apple Silicon macOS with `uv tool install mflux`.",
        supports_service_control=False,
        description="One-shot Apple Silicon MLX image diffusion engine that exits after each render to release Metal RAM.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    EngineSpec(
        id="mlx-video",
        name="mlx-video",
        modality="video",
        package_spec="git+https://github.com/Blaizzy/mlx-video.git",
        executables=("mlx_video.wan_2.generate",),
        external_paths=(),
        install_hint="Install mlx-video on Apple Silicon macOS with `uv tool install git+https://github.com/Blaizzy/mlx-video.git`.",
        supports_service_control=False,
        description="Exclusive-lease Apple Silicon MLX short-clip video engine for Wan2.1-T2V-1.3B.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
)

_BASE_MODELS: Tuple[ModelSpec, ...] = (
    ModelSpec(
        id="qwen3-embedding-0.6b",
        name="Qwen3-Embedding-0.6B",
        engine="omlx",
        modality="retrieval",
        role="embedding",
        license="Apache-2.0",
        quantization="8-bit MLX",
        repo_id="mlx-community/Qwen3-Embedding-0.6B-8bit",
        upstream_repo_id="Qwen/Qwen3-Embedding-0.6B",
        artifact_repo_id="mlx-community/Qwen3-Embedding-0.6B-8bit",
        dir_name="Qwen3-Embedding-0.6B-8bit",
        estimated_disk_bytes=680_000_000,
        estimated_peak_bytes=750_000_000,
        resident=True,
        external_patterns=("qwen3-embedding-0.6b",),
        hf_cache_repos=("mlx-community/Qwen3-Embedding-0.6B-8bit",),
        description="Multilingual 8-bit MLX embedding model pinned in oMLX for local hybrid memory and wiki search.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    ModelSpec(
        id="qwen3-reranker-0.6b",
        name="Qwen3-Reranker-0.6B",
        engine="omlx",
        modality="retrieval",
        role="rerank",
        license="Apache-2.0",
        quantization="4-bit MLX",
        repo_id="mlx-community/Qwen3-Reranker-0.6B-4bit",
        upstream_repo_id="Qwen/Qwen3-Reranker-0.6B",
        artifact_repo_id="mlx-community/Qwen3-Reranker-0.6B-4bit",
        dir_name="Qwen3-Reranker-0.6B-4bit",
        estimated_disk_bytes=420_000_000,
        estimated_peak_bytes=645_864_371,
        resident=True,
        external_patterns=("qwen3-reranker-0.6b",),
        hf_cache_repos=(
            "mlx-community/Qwen3-Reranker-0.6B-4bit",
            "mlx-community/Qwen3-Reranker-0.6B-mxfp8",
        ),
        description="Cross-encoder MLX reranker pinned in oMLX for precise retrieval scoring.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    ModelSpec(
        id="flux2-klein-4b",
        name="FLUX.2 Klein 4B",
        engine="mflux",
        modality="image",
        role="image_generation",
        license="Apache-2.0",
        quantization="4-bit MLX",
        repo_id="mflux-community/flux2-klein-4b-mflux-q4",
        upstream_repo_id="black-forest-labs/FLUX.2-klein-4B",
        artifact_repo_id="mflux-community/flux2-klein-4b-mflux-q4",
        dir_name="flux2-klein-4b",
        estimated_disk_bytes=4_617_089_843,
        estimated_peak_bytes=(10 * GIB) + (512 * MIB),
        supports_edit=True,
        external_patterns=("flux2-klein-4b", "flux.2-klein-4b"),
        hf_cache_repos=(
            "mflux-community/flux2-klein-4b-mflux-q4",
            "black-forest-labs/FLUX.2-klein-4B",
        ),
        description="Fast 4-bit MLX text-to-image and instruction-based image editing model.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    ModelSpec(
        id="z-image-turbo",
        name="Z-Image-Turbo",
        engine="mflux",
        modality="image",
        role="image_generation",
        license="Apache-2.0",
        quantization="4-bit MLX",
        repo_id="mflux-community/z-image-turbo-mflux-q4",
        upstream_repo_id="Tongyi-MAI/Z-Image-Turbo",
        artifact_repo_id="mflux-community/z-image-turbo-mflux-q4",
        dir_name="z-image-turbo",
        estimated_disk_bytes=5_905_580_032,
        estimated_peak_bytes=(5 * GIB) + (512 * MIB),
        external_patterns=("z-image-turbo",),
        hf_cache_repos=(
            "mflux-community/z-image-turbo-mflux-q4",
            "filipstrand/Z-Image-Turbo-mflux-4bit",
            "Tongyi-MAI/Z-Image-Turbo",
        ),
        description="Low-memory 4-bit MLX image generator that coexists with a 9B LLM on 24 GB Macs.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
    ModelSpec(
        id="wan2.1-t2v-1.3b",
        name="Wan2.1-T2V-1.3B",
        engine="mlx-video",
        modality="video",
        role="video_generation",
        license="Apache-2.0",
        quantization="4-bit/8-bit staged",
        repo_id="Wan-AI/Wan2.1-T2V-1.3B",
        upstream_repo_id="Wan-AI/Wan2.1-T2V-1.3B",
        artifact_repo_id="Wan-AI/Wan2.1-T2V-1.3B",
        dir_name="Wan2.1-T2V-1.3B",
        estimated_disk_bytes=5_153_960_755,
        estimated_peak_bytes=(6 * GIB) + (512 * MIB),
        requires_exclusive_lease=True,
        external_patterns=("wan2.1-t2v-1.3b",),
        hf_cache_repos=("Wan-AI/Wan2.1-T2V-1.3B",),
        description="Apache-2.0 short-clip text-to-video model executed under ExclusiveLease on 24 GB Macs.",
        supported_platforms=APPLE_SILICON_PLATFORMS,
    ),
)

from .catalog_audio import build_audio_catalog

AUDIO_ENGINES, AUDIO_MODELS = build_audio_catalog(
    EngineSpec,
    ModelSpec,
    ArtifactSpec,
    APPLE_SILICON_PLATFORMS,
)

ENGINES: Tuple[EngineSpec, ...] = _BASE_ENGINES + AUDIO_ENGINES
MODELS: Tuple[ModelSpec, ...] = _BASE_MODELS + AUDIO_MODELS

ENGINES_BY_ID: Dict[str, EngineSpec] = {spec.id: spec for spec in ENGINES}
MODELS_BY_ID: Dict[str, ModelSpec] = {spec.id: spec for spec in MODELS}
