#!/usr/bin/env python3
"""Lightweight loopback-only ONNX PII/NER sidecar for LingerX Privacy Airlock.

Strictly binds loopback interfaces only and never logs raw input text or secrets.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import resource
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

MAX_BODY_BYTES = 256 * 1024
DEFAULT_PORT = 18421
DEFAULT_GLINER_MODEL = "urchade/gliner_multi_pii-v1"
DEFAULT_PIIRANHA_MODEL = "iiiorg/piiranha-v1-detect-personal-information"

GLINER_LABELS = [
    "person",
    "organization",
    "email",
    "phone number",
    "street address",
    "id number",
    "credit card number",
    "password",
    "api key",
    "confidential project",
]

LABEL_TO_CATEGORY: dict[str, tuple[str, str]] = {
    "person": ("PERSON", "medium"),
    "per": ("PERSON", "medium"),
    "givenname": ("PERSON", "medium"),
    "surname": ("PERSON", "medium"),
    "organization": ("COMPANY", "medium"),
    "org": ("COMPANY", "medium"),
    "company": ("COMPANY", "medium"),
    "email": ("EMAIL", "medium"),
    "phone number": ("PHONE", "medium"),
    "telephonenum": ("PHONE", "medium"),
    "street address": ("CUSTOM_TERM", "medium"),
    "street": ("CUSTOM_TERM", "medium"),
    "buildingnum": ("CUSTOM_TERM", "medium"),
    "city": ("CUSTOM_TERM", "low"),
    "id number": ("SSN", "high"),
    "idcardnum": ("SSN", "high"),
    "socialnum": ("SSN", "high"),
    "taxnum": ("SSN", "high"),
    "driverlicensenum": ("SSN", "high"),
    "passportnum": ("SSN", "high"),
    "credit card number": ("CREDIT_CARD", "high"),
    "creditcardnumber": ("CREDIT_CARD", "high"),
    "accountnum": ("CREDIT_CARD", "high"),
    "password": ("SECRET", "high"),
    "api key": ("API_KEY", "high"),
    "confidential project": ("CUSTOM_TERM", "medium"),
}

# Common public open-source tools/platforms that should not be flagged as private companies.
PUBLIC_TECH_ALLOWLIST = {
    "react",
    "tailscale",
    "docker",
    "kubernetes",
    "postgresql",
    "postgres",
    "mysql",
    "redis",
    "sqlite",
    "linux",
    "macos",
    "windows",
    "github",
    "gitlab",
    "python",
    "golang",
    "typescript",
    "javascript",
    "nodejs",
    "vite",
    "vitest",
    "onnx",
    "onnxruntime",
    "openai",
    "anthropic",
    "claude",
    "gemini",
    "codex",
    "antigravity",
}


def current_rss_mb() -> float:
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports ru_maxrss in bytes; Linux reports kilobytes.
    if sys.platform == "darwin":
        return round(usage / (1024 * 1024), 1)
    return round(usage / 1024, 1)


def is_loopback_host(host: str) -> bool:
    norm = host.strip().lower()
    return norm in {"127.0.0.1", "localhost", "::1"}


class NERBackend:
    def __init__(self, backend_name: str, model_id: str) -> None:
        self.backend_name = backend_name
        self.model_id = model_id
        self.ready = False
        self.detail = ""

    def detect(self, text: str, threshold: float) -> list[dict[str, Any]]:
        raise NotImplementedError


class GLiNERBackend(NERBackend):
    def __init__(self, model_id: str, use_onnx: bool = True) -> None:
        super().__init__("gliner_onnx" if use_onnx else "gliner", model_id)
        try:
            from gliner import GLiNER  # type: ignore

            try:
                self._model = GLiNER.from_pretrained(model_id, load_onnx_model=use_onnx)
            except TypeError:
                self._model = GLiNER.from_pretrained(model_id)
            self.ready = True
            self.detail = "Loaded GLiNER multilingual PII model"
        except Exception as exc:  # noqa: BLE001
            self._model = None
            self.ready = False
            self.detail = f"GLiNER unavailable: {exc}"

    def detect(self, text: str, threshold: float) -> list[dict[str, Any]]:
        if not self.ready or self._model is None:
            raise RuntimeError(self.detail or "GLiNER model not ready")
        raw_preds = self._model.predict_entities(
            text, GLINER_LABELS, threshold=threshold
        )
        out: list[dict[str, Any]] = []
        for pred in raw_preds:
            span_text = str(pred.get("text", "")).strip()
            if len(span_text) < 2 or span_text.lower() in PUBLIC_TECH_ALLOWLIST:
                continue
            raw_label = str(pred.get("label", "")).strip().lower()
            cat, risk = LABEL_TO_CATEGORY.get(raw_label, ("CUSTOM_TERM", "medium"))
            out.append(
                {
                    "text": span_text,
                    "start_rune": int(pred.get("start", 0)),
                    "end_rune": int(pred.get("end", 0)),
                    "category": cat,
                    "label": f"GLINER_{cat}",
                    "risk": risk,
                    "confidence": round(float(pred.get("score", 0.75)), 4),
                }
            )
        return out


class PiiranhaBackend(NERBackend):
    def __init__(self, model_id: str) -> None:
        super().__init__("piiranha_onnx", model_id)
        try:
            from transformers import AutoTokenizer, pipeline  # type: ignore

            try:
                from optimum.onnxruntime import (  # type: ignore
                    ORTModelForTokenClassification,
                )

                model = ORTModelForTokenClassification.from_pretrained(
                    model_id, export=True
                )
            except Exception:  # noqa: BLE001
                from transformers import (  # type: ignore
                    AutoModelForTokenClassification,
                )

                model = AutoModelForTokenClassification.from_pretrained(model_id)
            tokenizer = AutoTokenizer.from_pretrained(model_id)
            self._pipe = pipeline(
                "token-classification",
                model=model,
                tokenizer=tokenizer,
                aggregation_strategy="simple",
            )
            self.ready = True
            self.detail = "Loaded Piiranha multilingual PII classifier"
        except Exception as exc:  # noqa: BLE001
            self._pipe = None
            self.ready = False
            self.detail = f"Piiranha unavailable: {exc}"

    def detect(self, text: str, threshold: float) -> list[dict[str, Any]]:
        if not self.ready or self._pipe is None:
            raise RuntimeError(self.detail or "Piiranha model not ready")
        preds = self._pipe(text)
        out: list[dict[str, Any]] = []
        for pred in preds:
            score = float(pred.get("score", 0.0))
            if score < threshold:
                continue
            start = int(pred.get("start", 0))
            end = int(pred.get("end", 0))
            span_text = text[start:end].strip()
            if len(span_text) < 2 or span_text.lower() in PUBLIC_TECH_ALLOWLIST:
                continue
            group = str(pred.get("entity_group", "")).strip().lower()
            cat, risk = LABEL_TO_CATEGORY.get(group, ("CUSTOM_TERM", "medium"))
            out.append(
                {
                    "text": span_text,
                    "start_rune": start,
                    "end_rune": end,
                    "category": cat,
                    "label": f"PIIRANHA_{cat}",
                    "risk": risk,
                    "confidence": round(score, 4),
                }
            )
        return out


class HeuristicSmokeBackend(NERBackend):
    """Zero-download smoke backend for deterministic local integration testing."""

    _PERSON_RE = re.compile(
        r"\b(?:Dr\.|Mr\.|Ms\.|Mrs\.)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\b"
    )
    _COMPANY_RE = re.compile(
        r"\b[A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+)*\s+(?:Holdings|Labs|Corp|Inc|LLC|Tech|Technologies|Systems|Capital)\b"
    )
    _PROJECT_RE = re.compile(r"\bProject\s+[A-Z][A-Za-z0-9-]{2,}\b")

    def __init__(self) -> None:
        super().__init__("heuristic_smoke", "heuristic-ner-smoke-v1")
        self.ready = True
        self.detail = "Smoke heuristic NER backend (for testing without model weights)"

    def detect(self, text: str, threshold: float) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for pattern, cat, conf in (
            (self._PERSON_RE, "PERSON", 0.88),
            (self._COMPANY_RE, "COMPANY", 0.86),
            (self._PROJECT_RE, "CUSTOM_TERM", 0.84),
        ):
            if conf < threshold:
                continue
            for m in pattern.finditer(text):
                if m.group(0).lower() in PUBLIC_TECH_ALLOWLIST:
                    continue
                out.append(
                    {
                        "text": m.group(0),
                        "start_rune": m.start(),
                        "end_rune": m.end(),
                        "category": cat,
                        "label": f"HEURISTIC_{cat}",
                        "risk": "medium",
                        "confidence": conf,
                    }
                )
        return out


def load_backend(backend: str, model_id: str | None) -> NERBackend:
    if backend == "heuristic":
        return HeuristicSmokeBackend()
    if backend == "piiranha":
        return PiiranhaBackend(model_id or DEFAULT_PIIRANHA_MODEL)
    if backend == "gliner":
        return GLiNERBackend(model_id or DEFAULT_GLINER_MODEL, use_onnx=True)
    # auto: try GLiNER ONNX first, then Piiranha.
    primary = GLiNERBackend(model_id or DEFAULT_GLINER_MODEL, use_onnx=True)
    if primary.ready:
        return primary
    secondary = PiiranhaBackend(DEFAULT_PIIRANHA_MODEL)
    if secondary.ready:
        return secondary
    return primary


def make_handler(backend: NERBackend):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Never emit request paths or payloads to stdout/stderr.
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ready": backend.ready,
                        "model_id": backend.model_id,
                        "backend": backend.backend_name,
                        "rss_mb": current_rss_mb(),
                        "detail": backend.detail,
                    },
                )
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path != "/v1/detect":
                self._send_json(404, {"error": "not_found"})
                return
            try:
                content_len = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "invalid_content_length"})
                return
            if content_len <= 0 or content_len > MAX_BODY_BYTES:
                self._send_json(413, {"error": "payload_too_large"})
                return
            raw = self.rfile.read(content_len)
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:  # noqa: BLE001
                self._send_json(400, {"error": "invalid_json"})
                return
            text = body.get("text")
            if not isinstance(text, str):
                self._send_json(400, {"error": "text_required"})
                return
            threshold = body.get("threshold", 0.45)
            if not isinstance(threshold, (int, float)) or not (0.0 <= float(threshold) <= 1.0):
                threshold = 0.45
            if not backend.ready:
                self._send_json(
                    503,
                    {
                        "error": "model_not_ready",
                        "detail": backend.detail,
                    },
                )
                return
            t0 = time.perf_counter()
            try:
                entities = backend.detect(text, float(threshold))
            except Exception as exc:  # noqa: BLE001
                self._send_json(500, {"error": "inference_failed", "detail": str(exc)})
                return
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self._send_json(
                200,
                {
                    "entities": entities,
                    "model_id": backend.model_id,
                    "backend": backend.backend_name,
                    "runtime_ms": elapsed_ms,
                },
            )

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser(
        description="LingerX local loopback ONNX PII/NER privacy sidecar"
    )
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Loopback port")
    parser.add_argument(
        "--backend",
        choices=["auto", "gliner", "piiranha", "heuristic"],
        default="auto",
        help="NER model backend",
    )
    parser.add_argument("--model", default=None, help="Override HuggingFace / ONNX model ID")
    parser.add_argument(
        "--endpoint-file",
        default=None,
        help="Optional private file to publish the bound loopback URL for local-daemon discovery",
    )
    args = parser.parse_args()

    if not is_loopback_host(args.host):
        sys.stderr.write("Refusing non-loopback bind host for privacy NER sidecar.\n")
        return 2

    backend = load_backend(args.backend, args.model)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(backend))
    bound_host, bound_port = server.server_address[:2]
    bound_url = f"http://{bound_host}:{bound_port}"

    if args.endpoint_file:
        ep = Path(args.endpoint_file)
        ep.parent.mkdir(parents=True, exist_ok=True)
        tmp = ep.with_suffix(".tmp")
        tmp.write_text(bound_url + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(ep)

    sys.stdout.write(
        json.dumps(
            {
                "event": "privacy_ner_sidecar.listening",
                "url": bound_url,
                "ready": backend.ready,
                "backend": backend.backend_name,
                "model_id": backend.model_id,
                "rss_mb": current_rss_mb(),
            }
        )
        + "\n"
    )
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
