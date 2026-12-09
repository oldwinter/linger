# LingerX Privacy NER Sidecar (Loopback ONNX)

Lightweight local loopback HTTP sidecar that runs a dedicated multilingual PII/NER model (default: **GLiNER Multi-PII ONNX**, ~280-380 MB RAM, CPU-fast ~20-60 ms) for LingerX's Privacy Airlock and Side-by-Side Comparison Lab.

## Quick start (with `uv`)

```bash
cd apps/computer/local-daemon/scripts/privacy-ner-sidecar
uv run server.py --port 18421
```

Optional backends:

- `--backend gliner` (default): `onnx-community/gliner_multi_pii-v1` (or `--model urchade/gliner_multi_pii-v1`)
- `--backend piiranha`: `iiiorg/piiranha-v1-detect-personal-information` (`uv run --extra piiranha server.py --backend piiranha`)
- `--backend heuristic`: zero-download deterministic smoke backend for local wiring tests

Security guarantees:

- Refuses to bind any non-loopback address (`127.0.0.1` / `::1` / `localhost` only).
- Never logs request payloads or detected raw strings.
- Strict payload size ceiling (256 KiB).
