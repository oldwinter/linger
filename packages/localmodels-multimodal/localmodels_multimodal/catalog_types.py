"""Shared immutable dataclasses for multimodal engine and model catalogs."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Tuple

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
    packages: Tuple[str, ...] = ()
    extra_packages: Tuple[str, ...] = ()
    verify_imports: Tuple[str, ...] = ()
    python_version_spec: str = ""
    min_python: str = ""
    platform_python_version_specs: Tuple[Tuple[str, str], ...] = ()
    prefer_binary_wheels: bool = False
    launcher_name: str = ""
    launcher_module: str = ""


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
    prequant_quant_bits: int = 0
    supported_quant_bits: Tuple[int, ...] = ()
    prequant_repos: Tuple[Tuple[int, str], ...] = ()
    supports_small_text_encoder: bool = False
    small_text_encoder_repo_id: str = ""
    small_text_encoder_savings_gb: float = 0.0
    full_text_encoder_peak_bytes: int = 0
    default_steps: int = 0
    no_vae: bool = False
    min_mflux_version: str = ""

    def effective_upstream_repo_id(self) -> str:
        return self.upstream_repo_id or self.repo_id

    def effective_artifact_repo_id(self) -> str:
        return self.artifact_repo_id or self.repo_id

    def prequant_repo_for_bits(self, quant_bits: int) -> str:
        for bits, repo in self.prequant_repos:
            if bits == quant_bits and repo:
                return repo
        return ""

    def effective_artifacts(self) -> Tuple[ArtifactSpec, ...]:
        if self.artifacts:
            return self.artifacts
        return (
            ArtifactSpec(
                repo_id=self.effective_artifact_repo_id(),
                modelscope_repo_id=self.modelscope_repo_id,
            ),
        )
