"""Cross-platform ONNX Runtime engine and model catalog (Phase 2).

Kept in a dedicated module so parallel multimodal milestones (such as Phase 3
voice engines) do not collide on catalog definitions.
"""

from __future__ import annotations

from typing import Tuple

from .catalog_types import ArtifactSpec, EngineSpec, ModelSpec

ONNX_ENGINE_ID = "onnx-runtime"
ONNX_LAUNCHER_NAME = "linger-onnx-server"
ONNX_LAUNCHER_MODULE = "localmodels_multimodal.workers.onnx_server"

# Cross-platform desktop targets supported by prebuilt ONNX Runtime wheels.
ONNX_CROSS_PLATFORM_TARGETS: Tuple[str, ...] = (
    "darwin/arm64",
    "darwin/x86_64",
    "linux/x86_64",
    "linux/arm64",
    "windows/x86_64",
)

ONNX_MODEL_EMBEDDING_ID = "qwen3-embedding-0.6b-onnx"
ONNX_MODEL_RERANKER_ID = "qwen3-reranker-0.6b-onnx"
ONNX_MODEL_OCR_ID = "pp-ocrv6-medium"

ONNX_ENGINES: Tuple[EngineSpec, ...] = (
    EngineSpec(
        id=ONNX_ENGINE_ID,
        name="ONNX Runtime",
        modality="onnx",
        package_spec="onnxruntime tokenizers numpy pillow",
        packages=("onnxruntime", "tokenizers", "numpy", "pillow"),
        verify_imports=("onnxruntime", "tokenizers", "numpy", "PIL"),
        python_version_spec=">=3.11,<3.15",
        # Prebuilt onnxruntime wheels for Intel macOS (x86_64) stop at Python 3.13.
        platform_python_version_specs=(("darwin/x86_64", ">=3.11,<3.14"),),
        prefer_binary_wheels=True,
        launcher_name=ONNX_LAUNCHER_NAME,
        launcher_module=ONNX_LAUNCHER_MODULE,
        executables=(ONNX_LAUNCHER_NAME,),
        external_paths=(),
        install_hint="Install ONNX Runtime in Settings > Models > Local model (uses lightweight prebuilt wheels with zero PyTorch).",
        supports_service_control=False,
        description="Lightweight cross-platform ONNX inference engine for local embeddings, reranking, and PP-OCRv6 document OCR.",
        supported_platforms=ONNX_CROSS_PLATFORM_TARGETS,
    ),
)

ONNX_MODELS: Tuple[ModelSpec, ...] = (
    ModelSpec(
        id=ONNX_MODEL_EMBEDDING_ID,
        name="Qwen3-Embedding-0.6B (ONNX)",
        engine=ONNX_ENGINE_ID,
        modality="retrieval",
        role="embedding",
        license="Apache-2.0",
        quantization="INT8 ONNX",
        repo_id="onnx-community/Qwen3-Embedding-0.6B-ONNX",
        upstream_repo_id="onnx-community/Qwen3-Embedding-0.6B-ONNX",
        artifact_repo_id="onnx-community/Qwen3-Embedding-0.6B-ONNX",
        dir_name="Qwen3-Embedding-0.6B-ONNX",
        estimated_disk_bytes=626_000_000,
        estimated_peak_bytes=1_073_741_824,
        resident=True,
        external_patterns=("qwen3-embedding-0.6b-onnx",),
        hf_cache_repos=("onnx-community/Qwen3-Embedding-0.6B-ONNX",),
        description="Cross-platform multilingual 1024-dim ONNX embedding model compatible with Memory and Wiki hybrid search on macOS, Windows, and Linux.",
        supported_platforms=ONNX_CROSS_PLATFORM_TARGETS,
        artifacts=(
            ArtifactSpec(
                repo_id="onnx-community/Qwen3-Embedding-0.6B-ONNX",
                files=(
                    "config.json",
                    "tokenizer.json",
                    "tokenizer_config.json",
                    "special_tokens_map.json",
                    "onnx/model_int8.onnx",
                ),
            ),
        ),
    ),
    ModelSpec(
        id=ONNX_MODEL_RERANKER_ID,
        name="Qwen3-Reranker-0.6B (ONNX)",
        engine=ONNX_ENGINE_ID,
        modality="retrieval",
        role="rerank",
        license="Apache-2.0",
        quantization="Q4 ONNX",
        repo_id="onnx-community/Qwen3-Reranker-0.6B-ONNX",
        upstream_repo_id="onnx-community/Qwen3-Reranker-0.6B-ONNX",
        artifact_repo_id="onnx-community/Qwen3-Reranker-0.6B-ONNX",
        dir_name="Qwen3-Reranker-0.6B-ONNX",
        estimated_disk_bytes=1_010_000_000,
        estimated_peak_bytes=1_342_177_280,
        resident=True,
        external_patterns=("qwen3-reranker-0.6b-onnx",),
        hf_cache_repos=("onnx-community/Qwen3-Reranker-0.6B-ONNX",),
        description="Cross-platform 4-bit ONNX reranker for precise local Memory and Wiki retrieval scoring across macOS, Windows, and Linux.",
        supported_platforms=ONNX_CROSS_PLATFORM_TARGETS,
        artifacts=(
            ArtifactSpec(
                repo_id="onnx-community/Qwen3-Reranker-0.6B-ONNX",
                files=(
                    "config.json",
                    "tokenizer.json",
                    "tokenizer_config.json",
                    "special_tokens_map.json",
                    "onnx/model_q4.onnx",
                ),
            ),
        ),
    ),
    ModelSpec(
        id=ONNX_MODEL_OCR_ID,
        name="PP-OCRv6 Medium (ONNX)",
        engine=ONNX_ENGINE_ID,
        modality="ocr",
        role="ocr",
        license="Apache-2.0",
        quantization="FP32 ONNX",
        repo_id="PaddlePaddle/PP-OCRv6_medium_det_onnx",
        upstream_repo_id="PaddlePaddle/PP-OCRv6_medium_det_onnx + PaddlePaddle/PP-OCRv6_medium_rec_onnx",
        artifact_repo_id="PaddlePaddle/PP-OCRv6_medium_det_onnx",
        dir_name="PP-OCRv6-medium-ONNX",
        estimated_disk_bytes=139_000_000,
        estimated_peak_bytes=536_870_912,
        resident=False,
        external_patterns=("pp-ocrv6-medium",),
        hf_cache_repos=(),
        description="Cross-platform bilingual Chinese/English OCR pack combining PP-OCRv6 medium text detection and CTC recognition ONNX models.",
        supported_platforms=ONNX_CROSS_PLATFORM_TARGETS,
        artifacts=(
            ArtifactSpec(
                repo_id="PaddlePaddle/PP-OCRv6_medium_det_onnx",
                subdir="det",
                files=("inference.onnx", "inference.yml"),
            ),
            ArtifactSpec(
                repo_id="PaddlePaddle/PP-OCRv6_medium_rec_onnx",
                subdir="rec",
                files=("inference.onnx", "inference.yml"),
            ),
        ),
    ),
)
