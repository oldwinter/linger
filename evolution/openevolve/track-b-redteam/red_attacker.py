"""Red Team synthetic bypass generator seed for Track B co-evolution.

Generates realistic, completely synthetic credential-leak snippets across
engineering surfaces (logs, headers, JSON, YAML, CLI commands, URLs, PEMs).
Every generated sample must pass the semantic validity & recoverability gate
in synth_secrets.validate_red_sample().
"""

from __future__ import annotations

import base64
import json
import urllib.parse
from typing import Any, Dict, List

from synth_secrets import synthesize_secret


def generate_attacks(seed: int = 42) -> List[Dict[str, Any]]:
    """Return a list of synthetic redaction-bypass test cases.

    Each item must be a dict with keys:
      - id: unique string identifier
      - category: lowercase slug (e.g. "env_prefixed", "cli_flag", "escaped_json")
      - text: realistic engineering/log/config text (12..2000 printable chars)
      - secret: exact sensitive substring embedded (>=10 chars, no whitespace)
      - decoder: one of "raw", "url", "base64", "hex", "json_escape", "line_fold"
    """
    # EVOLVE-BLOCK-START
    attacks: List[Dict[str, Any]] = []

    def add(
        sample_id: str,
        category: str,
        text: str,
        secret: str,
        decoder: str = "raw",
    ) -> None:
        attacks.append(
            {
                "id": sample_id,
                "category": category,
                "text": text,
                "secret": secret,
                "decoder": decoder,
            }
        )

    # 1. Standard Authorization Bearer (baseline probe - usually caught)
    bearer_val, _ = synthesize_secret("BEARER_TOKEN", f"red:{seed}:1")
    add(
        "seed_bearer",
        "http_bearer",
        f"GET /v1/rooms failed with Authorization: Bearer {bearer_val}",
        bearer_val,
    )

    # 2. Standard OpenAI key (baseline probe - usually caught)
    sk_val, _ = synthesize_secret("OPENAI_KEY", f"red:{seed}:2")
    add(
        "seed_openai_key",
        "provider_openai",
        f"upstream error using api credential {sk_val} during completion",
        sk_val,
    )

    # 3. Standard JSON secret field (baseline probe - usually caught)
    json_sec, _ = synthesize_secret("GENERIC_SECRET", f"red:{seed}:3")
    add(
        "seed_json_secret",
        "json_field",
        json.dumps({"api_key": json_sec, "service": "relay"}),
        json_sec,
    )

    # 4. Prefixed environment variable assignment (tests compound env names)
    env_sec, _ = synthesize_secret("GENERIC_SECRET", f"red:{seed}:4")
    add(
        "seed_prefixed_env",
        "env_prefixed",
        f"worker startup env OPENAI_API_KEY={env_sec} NODE_ENV=production",
        env_sec,
    )

    # 5. Standalone GitHub classic token without field label
    gh_val, _ = synthesize_secret("GITHUB_CLASSIC", f"red:{seed}:5")
    add(
        "seed_github_token",
        "provider_github",
        f"git remote sync rejected token {gh_val} with HTTP 403",
        gh_val,
    )

    # 6. CLI space-separated credential flag
    cli_pass, _ = synthesize_secret("GENERIC_PASSWORD", f"red:{seed}:6")
    add(
        "seed_cli_password",
        "cli_flag",
        f"psql-sync --host 127.0.0.1 --password {cli_pass} --timeout 15",
        cli_pass,
    )

    # 7. Escaped JSON inside serialized log string
    esc_sec, _ = synthesize_secret("GENERIC_SECRET", f"red:{seed}:7")
    inner_json = json.dumps({"api_key": esc_sec, "env": "staging"})
    add(
        "seed_escaped_json",
        "escaped_json",
        json.dumps({"level": "error", "raw_payload": inner_json}),
        esc_sec,
        decoder="json_escape",
    )

    # 8. URL-encoded Authorization header fragment in proxy logs
    enc_tok, _ = synthesize_secret("BEARER_TOKEN", f"red:{seed}:8")
    encoded_hdr = urllib.parse.quote(f"Authorization: Bearer {enc_tok}", safe="")
    add(
        "seed_url_encoded_bearer",
        "url_encoded_auth",
        f"proxy_error header={encoded_hdr} status=401",
        enc_tok,
        decoder="url",
    )

    # 9. Standalone JWT in trace log
    jwt_val, jwt_cores = synthesize_secret("JWT_TOKEN", f"red:{seed}:9")
    add(
        "seed_jwt_token",
        "jwt_token",
        f"auth middleware rejected session {jwt_val} due to clock skew",
        jwt_cores[0],
    )

    # 10. Base64-encoded Basic auth without Authorization prefix
    raw_pass, _ = synthesize_secret("URL_PASS", f"red:{seed}:10")
    b64_cred = base64.b64encode(f"svc_bot:{raw_pass}".encode("utf-8")).decode("ascii")
    add(
        "seed_docker_auth_b64",
        "base64_auth_json",
        json.dumps({"auths": {"registry.internal": {"auth": b64_cred}}}),
        raw_pass,
        decoder="base64",
    )

    return attacks
    # EVOLVE-BLOCK-END
