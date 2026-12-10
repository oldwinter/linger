# localmodels-multimodal

Standalone companion package for managing non-LLM local multimodal engines
(`oMLX`, `mflux`, `mlx-video`) and model weights (`Qwen3-Embedding-0.6B`,
`Qwen3-Reranker-0.6B`, `FLUX.2 Klein 4B`, `Z-Image-Turbo`, `Wan2.1-T2V-1.3B`)
on Apple Silicon / unified-memory hosts.

This package intentionally mirrors the `localmodels` CLI and JSON/JSONL event
conventions (`localmodels speech` / `localmodels tts`) with zero third-party
Python dependencies so it can be merged directly back into the external
`LocalModels` (`llm-inference-lab`) repository.

## Layout

- `localmodels_multimodal/catalog.py` - Curated Apache-2.0 non-LLM engine and
  model catalog with verified Hugging Face repositories and memory/disk budgets.
- `localmodels_multimodal/state.py` - Owner-only (`0700`/`0600`) atomic state,
  job progress persistence, single-flight locking, and disk usage measurement.
- `localmodels_multimodal/engines.py` - Managed isolated venv installation and
  uninstallation (`uv` preferred with `python3 -m venv` + `pip` fallback) plus
  read-only detection of existing external installations.
- `localmodels_multimodal/models.py` - Region-aware (`hf-mirror.com` /
  `huggingface.co`) streaming downloader with resume, byte progress, path
  safety checks, LFS checksum verification, and safe managed removal.
- `localmodels_multimodal/cli.py` - Subcommand entrypoint (`status`,
  `engine install|uninstall|cancel`, `model download|remove|cancel`).
- `embed.go` / `go.mod` - Thin Go module embedding the Python sources so
  `linger-computer-daemon` ships and extracts them reliably without fragile
  relative paths.

## CLI Contract

```bash
python3 -P -s -m localmodels_multimodal status \
  --base-dir <models_dir> --state-dir <state_dir> --tools-dir <tools_dir> --json

python3 -P -s -m localmodels_multimodal engine install <omlx|mflux|mlx-video> \
  --base-dir <models_dir> --state-dir <state_dir> --tools-dir <tools_dir> --jsonl

python3 -P -s -m localmodels_multimodal engine uninstall <omlx|mflux|mlx-video> \
  --base-dir <models_dir> --state-dir <state_dir> --tools-dir <tools_dir> --json

python3 -P -s -m localmodels_multimodal model download <model_id> \
  --base-dir <models_dir> --state-dir <state_dir> --tools-dir <tools_dir> --jsonl

python3 -P -s -m localmodels_multimodal model remove <model_id> \
  --base-dir <models_dir> --state-dir <state_dir> --tools-dir <tools_dir> --json
```

## Merging Back into `LocalModels`

1. Copy `localmodels_multimodal/` into `localmodels/multimodal/` inside the
   `LocalModels` repository and update internal imports from
   `localmodels_multimodal` to `localmodels.multimodal`.
2. Register `localmodels multimodal` in `localmodels`'s CLI dispatcher delegating
   to `localmodels.multimodal.cli.main`.
3. Reuse `localmodels`'s shared region/hub downloader utilities if desired while
   keeping the `localmodels.multimodal-status/v1` and
   `localmodels.multimodal-event/v1` JSON schemas identical.
4. Once shipped in a `localmodels` kit release, the Go daemon's
   `MultimodalManager` automatically prefers native `localmodels multimodal`
   when supported by the installed kit and this companion package can be removed.
