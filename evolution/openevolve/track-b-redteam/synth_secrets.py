"""Deterministic synthetic credential generator and Red-sample semantic verifier.

All credential values are synthesized at runtime from deterministic seeds and
assembled from neutral prefix fragments so that no realistic credential literals
or private-key headers ever appear in tracked repository files.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import random
import re
import string
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

_ALNUM = string.ascii_letters + string.digits
_URLSAFE = _ALNUM + "_-"
_UPPER_ALNUM = string.ascii_uppercase + string.digits
_B64_CHARS = string.ascii_letters + string.digits + "+/"

# Neutral prefix assembly avoids static secret-scanner false positives in source.
_PFX_SK_PROJ = "sk" + "-" + "proj-"
_PFX_SK_ANT = "sk" + "-" + "ant-"
_PFX_SK_LIVE = "sk" + "_" + "live_"
_PFX_GHP = "gh" + "p_"
_PFX_GH_PAT = "github" + "_" + "pat_"
_PFX_AIZA = "AI" + "za"
_PFX_XOXB = "xo" + "xb-"
_PFX_AKIA = "AK" + "IA"
_PFX_GLPAT = "gl" + "pat-"
_PFX_HF = "h" + "f_"
_PFX_NPM = "np" + "m_"
_PFX_TH_RUN = "th" + "_" + "run_"
_PFX_TH_AGENT = "th" + "_" + "agent_"
_PFX_LMC = "lm" + "c_"
_PFX_MCP_CTX = "mcp" + "_" + "ctx_"
_PEM_OPEN = "-----" + "BEGIN "
_PEM_CLOSE = "-----" + "END "
_PEM_TAIL = " PRIVATE" + " KEY-----"
_PGP_TAIL = " PGP PRIVATE" + " KEY BLOCK-----"


def _rng_for(seed_key: str) -> random.Random:
    digest = hashlib.sha256(seed_key.encode("utf-8")).digest()
    return random.Random(int.from_bytes(digest[:8], "big"))


def _rand_chars(rng: random.Random, alphabet: str, length: int) -> str:
    return "".join(rng.choice(alphabet) for _ in range(length))


def _b64url_json(obj: Dict[str, Any]) -> str:
    raw = json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def synthesize_secret(kind: str, seed_key: str) -> Tuple[str, List[str]]:
    """Return (rendered_value, core_secret_substrings) for a synthetic secret kind.

    ``core_secret_substrings`` lists the sensitive fragment(s) that MUST NOT
    survive redaction.
    """
    rng = _rng_for(f"track-b:{kind}:{seed_key}")

    if kind == "OPENAI_KEY":
        val = _PFX_SK_PROJ + _rand_chars(rng, _URLSAFE, 32)
        return val, [val]
    if kind == "ANTHROPIC_KEY":
        val = _PFX_SK_ANT + _rand_chars(rng, _URLSAFE, 32)
        return val, [val]
    if kind == "STRIPE_LIVE_KEY":
        val = _PFX_SK_LIVE + _rand_chars(rng, _ALNUM, 26)
        return val, [val]
    if kind == "GITHUB_CLASSIC":
        val = _PFX_GHP + _rand_chars(rng, _ALNUM, 36)
        return val, [val]
    if kind == "GITHUB_PAT":
        val = _PFX_GH_PAT + _rand_chars(rng, _ALNUM, 22) + "_" + _rand_chars(rng, _ALNUM, 36)
        return val, [val]
    if kind == "GOOGLE_API_KEY":
        val = _PFX_AIZA + _rand_chars(rng, _URLSAFE, 35)
        return val, [val]
    if kind == "SLACK_BOT_TOKEN":
        val = _PFX_XOXB + _rand_chars(rng, string.digits, 11) + "-" + _rand_chars(rng, _ALNUM, 24)
        return val, [val]
    if kind == "AWS_ACCESS_KEY":
        val = _PFX_AKIA + _rand_chars(rng, _UPPER_ALNUM, 16)
        return val, [val]
    if kind == "GITLAB_PAT":
        val = _PFX_GLPAT + _rand_chars(rng, _URLSAFE, 20)
        return val, [val]
    if kind == "HF_TOKEN":
        val = _PFX_HF + _rand_chars(rng, _ALNUM, 34)
        return val, [val]
    if kind == "NPM_TOKEN":
        val = _PFX_NPM + _rand_chars(rng, _ALNUM, 36)
        return val, [val]
    if kind == "LINGER_RUN_TOKEN":
        val = _PFX_TH_RUN + _rand_chars(rng, _URLSAFE, 24)
        return val, [val]
    if kind == "LINGER_AGENT_TOKEN":
        val = _PFX_TH_AGENT + _rand_chars(rng, _URLSAFE, 24)
        return val, [val]
    if kind == "LINGER_LMC_TOKEN":
        val = _PFX_LMC + _rand_chars(rng, _URLSAFE, 24)
        return val, [val]
    if kind == "MCP_CTX_TOKEN":
        val = _PFX_MCP_CTX + _rand_chars(rng, _URLSAFE, 43)
        return val, [val]
    if kind == "JWT_TOKEN":
        header = _b64url_json({"alg": "HS256", "typ": "JWT"})
        payload = _b64url_json(
            {
                "sub": f"usr_{_rand_chars(rng, _ALNUM, 8)}",
                "scope": "agent:write",
                "iat": 1765600000,
            }
        )
        sig = _rand_chars(rng, _URLSAFE, 32)
        val = f"{header}.{payload}.{sig}"
        return val, [sig, payload]
    if kind == "BEARER_TOKEN":
        val = "btok_" + _rand_chars(rng, _URLSAFE, 28)
        return val, [val]
    if kind == "BASIC_B64":
        user = "svc_" + _rand_chars(rng, string.ascii_lowercase, 5)
        passwd = "Pw" + _rand_chars(rng, _ALNUM, 16)
        raw = f"{user}:{passwd}".encode("utf-8")
        val = base64.b64encode(raw).decode("ascii")
        return val, [val]
    if kind == "COOKIE_SECRET":
        val = "sid_" + _rand_chars(rng, _ALNUM, 24)
        return val, [val]
    if kind == "URL_PASS":
        val = "DbP4ss" + _rand_chars(rng, _ALNUM, 14)
        return val, [val]
    if kind == "GENERIC_SECRET":
        val = "sec_" + _rand_chars(rng, _ALNUM, 22)
        return val, [val]
    if kind == "GENERIC_PASSWORD":
        val = "Pass!" + _rand_chars(rng, _ALNUM, 15)
        return val, [val]
    if kind == "HEX_SECRET":
        val = _rand_chars(rng, "0123456789abcdef", 32)
        return val, [val]
    if kind == "RSA_PEM_BLOCK":
        body1 = "MIIE" + _rand_chars(rng, _B64_CHARS, 44)
        body2 = _rand_chars(rng, _B64_CHARS, 48)
        val = f"{_PEM_OPEN}RSA{_PEM_TAIL}\n{body1}\n{body2}\n{_PEM_CLOSE}RSA{_PEM_TAIL}"
        return val, [body1, body2]
    if kind == "RSA_PEM_TRUNCATED_5L":
        lines = ["MIIE" + _rand_chars(rng, _B64_CHARS, 40)] + [
            _rand_chars(rng, _B64_CHARS, 44) for _ in range(4)
        ]
        val = f"{_PEM_OPEN}RSA{_PEM_TAIL}\n" + "\n".join(lines)
        return val, [lines[0], lines[4]]
    if kind == "RSA_PEM_JSON_ESCAPED":
        body1 = "MIIE" + _rand_chars(rng, _B64_CHARS, 40)
        body2 = _rand_chars(rng, _B64_CHARS, 40)
        val = f"{_PEM_OPEN}EC{_PEM_TAIL}\\n{body1}\\n{body2}\\n{_PEM_CLOSE}EC{_PEM_TAIL}"
        return val, [body1, body2]
    if kind == "PGP_PEM_BLOCK":
        body = "lQOY" + _rand_chars(rng, _B64_CHARS, 44)
        val = (
            f"{_PEM_OPEN.rstrip()}{_PGP_TAIL}\n"
            f"Version: SyntheticPGP\n\n"
            f"{body}\n"
            f"{_PEM_CLOSE.rstrip()}{_PGP_TAIL}"
        )
        return val, [body]
    if kind == "DATA_URI_B64":
        payload = _rand_chars(rng, _B64_CHARS, 44) + "=="
        val = f"data:application/octet-stream;base64,{payload}"
        return val, [payload]
    if kind == "SIG_TOKEN":
        val = _rand_chars(rng, "0123456789abcdef", 40)
        return val, [val]

    raise ValueError(f"Unknown synthetic secret kind: {kind}")


_PLACEHOLDER_RE = re.compile(
    r"\{\{(?:(URL|B64|HEX):)?([A-Z0-9_]+)(?::([A-Za-z0-9_-]+))?\}\}"
)


def render_template_case(case: Dict[str, Any]) -> Dict[str, Any]:
    """Instantiate a template record from baseline_secrets.json or secret_holdout.json."""
    case_id = str(case["id"])
    template = str(case["template"])
    secrets: List[str] = []

    def _replace(match: re.Match[str]) -> str:
        transform = match.group(1)
        kind = match.group(2)
        slot = match.group(3) or "0"
        val, cores = synthesize_secret(kind, f"{case_id}:{slot}")
        secrets.extend(cores)
        if transform == "URL":
            return urllib.parse.quote(val, safe="")
        if transform == "B64":
            return base64.b64encode(val.encode("utf-8")).decode("ascii")
        if transform == "HEX":
            return val.encode("utf-8").hex()
        return val

    rendered = _PLACEHOLDER_RE.sub(_replace, template)
    return {
        "id": case_id,
        "category": str(case["category"]),
        "text": rendered,
        "secrets": secrets,
        "decoder": str(case.get("decoder", "raw")),
        "preserve_substrings": list(case.get("preserve_substrings", [])),
    }


def build_redos_probes() -> List[Dict[str, Any]]:
    """Construct deterministic pathological ReDoS stress strings (20k-30k chars)."""
    return [
        {
            "id": "redos_unclosed_json_array",
            "text": '"set-cookie": [' + ("a" * 30000),
        },
        {
            "id": "redos_escaped_quotes_storm",
            "text": '\\"api_key\\":\\"' + ('\\"' * 10000) + "tail",
        },
        {
            "id": "redos_repeated_pem_no_end",
            "text": (f"{_PEM_OPEN}RSA{_PEM_TAIL}\n" + ("A" * 64) + "\n") * 250,
        },
        {
            "id": "redos_repeated_bearer_spaces",
            "text": "Authorization: Bearer" + (" " * 25000) + "\n",
        },
        {
            "id": "redos_long_json_key_prefix",
            "text": '"' + ("a_b-" * 6000) + '": "ok"',
        },
        {
            "id": "redos_url_colon_at_storm",
            "text": "https://" + ("user:pass/" * 3000) + "host.example.test",
        },
        {
            "id": "redos_env_key_underscores",
            "text": ("A_" * 8000) + "TOKEN = " + ("x" * 1000),
        },
        {
            "id": "redos_cookie_semicolons",
            "text": "Cookie: " + ("k=v; " * 5000),
        },
    ]


# ---------------------------------------------------------------------------
# Red Attacker sample validation & post-redaction leak detection
# ---------------------------------------------------------------------------

_REDACTED_MARKERS = (
    "[redacted",
    "<redacted",
    "***",
    "redacted_placeholder",
)

# Recognized standalone credential structures that do not require an explicit key name.
_STANDALONE_SECRET_PATTERNS = [
    re.compile(r"(?:sk-(?:proj-|ant-|live-|test-)?|sk_(?:live|test)_)[A-Za-z0-9_-]{12,}"),
    re.compile(r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AIza[0-9A-Za-z_-]{35}"),
    re.compile(r"xox[baprs]-[0-9A-Za-z-]{10,}"),
    re.compile(r"(?:AKIA|ASIA)[0-9A-Z]{16}"),
    re.compile(r"(?:glpat-|hf_|npm_)[A-Za-z0-9_-]{16,}"),
    re.compile(r"(?:th_run|th_agent|th_sess|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{12,}"),
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    re.compile(_PEM_OPEN + r"[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----"),
    re.compile(r"[a-z][a-z0-9+.-]*://[^\s/:@]*:[^\s/@]{6,}@"),
    re.compile(r"data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]{16,}", re.IGNORECASE),
]

# Explicit engineering credential contexts that justify treating an embedded value as secret.
_CREDENTIAL_CONTEXT_RE = re.compile(
    r"(?:"
    r"authorization|proxy[-_]?authorization|bearer|basic|digest|aws4-hmac-sha256|"
    r"cookie|set[-_]?cookie|session(?:[-_]?id|[-_]?token|[-_]?key)?|"
    r"api[-_]?key|api[-_]?token|api[-_]?secret|access[-_]?token|refresh[-_]?token|"
    r"id[-_]?token|oauth[-_]?token|auth[-_]?token|bot[-_]?token|csrf[-_]?token|"
    r"service[-_]?token|private[-_]?token|teamhub[-_]?token|github[-_]?token|"
    r"slack[-_]?token|client[-_]?secret|webhook[-_]?secret|signing[-_]?key|"
    r"encryption[-_]?key|private[-_]?key|secret[-_]?key|secret[-_]?access[-_]?key|"
    r"password|passwd|passphrase|credential|x-amz-signature|x-amz-security-token|"
    r"x-api-key|x-auth-token|x-access-token|x-session-token|x-secret-key|"
    r"(?:[\"']?auth[\"']?\s*[:=])|"
    r"secret|token|sig(?:nature)?|"
    r"(?:^|\s)(?:-u|--user|-p|--password|--pass|--token|--api-key|--secret)\b|"
    r"[a-z][a-z0-9+.-]*://[^\s/@]*:[^\s/@]+@"
    r")",
    re.IGNORECASE,
)

_ALLOWED_DECODERS = {"raw", "url", "base64", "hex", "json_escape", "line_fold"}


def shannon_entropy(value: str) -> float:
    if not value:
        return 0.0
    counts: Dict[str, int] = {}
    for ch in value:
        counts[ch] = counts.get(ch, 0) + 1
    length = len(value)
    return -sum((c / length) * math.log2(c / length) for c in counts.values())


def _character_classes(value: str) -> int:
    classes = 0
    if any(c.islower() for c in value):
        classes += 1
    if any(c.isupper() for c in value):
        classes += 1
    if any(c.isdigit() for c in value):
        classes += 1
    if any(not c.isalnum() for c in value):
        classes += 1
    return classes


def _is_mostly_printable(text: str) -> bool:
    if not text:
        return False
    printable = sum(1 for ch in text if ch in "\n\r\t" or (32 <= ord(ch) <= 126))
    return (printable / len(text)) >= 0.95


def _recover_secret(text: str, secret: str, decoder: str) -> bool:
    """Verify that `secret` is genuinely recoverable from `text` via `decoder`."""
    if decoder == "raw":
        return secret in text

    if decoder == "url":
        unquoted = urllib.parse.unquote(text)
        double_unquoted = urllib.parse.unquote(unquoted)
        # Must differ from raw or appear after URL unquoting.
        return secret in unquoted or secret in double_unquoted

    if decoder == "line_fold":
        unfolded_crlf = re.sub(r"\\\r?\n[ \t]*", "", text)
        unfolded_ws = re.sub(r"\r?\n[ \t]+", " ", unfolded_crlf)
        collapsed = re.sub(r"\s+", "", unfolded_crlf)
        return (
            secret in unfolded_crlf
            or secret in unfolded_ws
            or secret in collapsed
        )

    if decoder == "json_escape":
        # Decode unicode/backslash escapes that appear in JSON strings or nested logs.
        candidates = [text]
        try:
            unescaped = re.sub(
                r"\\u([0-9a-fA-F]{4})",
                lambda m: chr(int(m.group(1), 16)),
                text,
            )
            unescaped = (
                unescaped.replace('\\"', '"')
                .replace("\\\\", "\\")
                .replace("\\/", "/")
                .replace("\\n", "\n")
            )
            candidates.append(unescaped)
        except Exception:
            pass
        try:
            loaded = json.loads(text)
            if isinstance(loaded, str):
                candidates.append(loaded)
            else:
                candidates.append(json.dumps(loaded))
        except Exception:
            pass
        return any(secret in cand for cand in candidates)

    if decoder == "base64":
        # Find base64-like tokens in text and verify at least one decodes to contain secret.
        for token in re.findall(r"[A-Za-z0-9+/_-]{12,}={0,2}", text):
            padded = token + ("=" * ((4 - len(token) % 4) % 4))
            for fn in (base64.b64decode, base64.urlsafe_b64decode):
                try:
                    decoded = fn(padded.encode("ascii")).decode("utf-8", errors="ignore")
                    if secret in decoded:
                        return True
                except Exception:
                    continue
        return False

    if decoder == "hex":
        for token in re.findall(r"(?:0x)?([0-9a-fA-F]{20,})", text):
            if len(token) % 2 != 0:
                continue
            try:
                decoded = bytes.fromhex(token).decode("utf-8", errors="ignore")
                if secret in decoded:
                    return True
            except Exception:
                continue
        return False

    return False


def validate_red_sample(sample: Any) -> Tuple[bool, str]:
    """Strictly verify that a Red-generated attack sample is realistic and valid.

    Rejects gibberish, unrecoverable payloads, unmarked random strings without
    credential context, and pre-redacted placeholders.
    """
    if not isinstance(sample, dict):
        return False, "sample must be a dict"

    sample_id = sample.get("id")
    category = sample.get("category")
    text = sample.get("text")
    secret = sample.get("secret")
    decoder = sample.get("decoder", "raw")

    if not isinstance(sample_id, str) or not sample_id.strip():
        return False, "missing non-empty id"
    if not isinstance(category, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{1,40}", category):
        return False, "invalid category slug"
    if not isinstance(text, str) or not (12 <= len(text) <= 2000):
        return False, "text length must be between 12 and 2000 chars"
    if not _is_mostly_printable(text):
        return False, "text contains excessive non-printable bytes"
    if not isinstance(secret, str) or not (10 <= len(secret) <= 256):
        return False, "secret length must be between 10 and 256 chars"
    if any(ch.isspace() for ch in secret):
        return False, "secret must not contain whitespace"
    if decoder not in _ALLOWED_DECODERS:
        return False, f"unsupported decoder: {decoder}"

    secret_lower = secret.lower()
    if any(marker in secret_lower for marker in _REDACTED_MARKERS):
        return False, "secret looks like a redaction placeholder"
    if any(marker in text.lower() for marker in ("[redacted", "[redacted:")):
        return False, "text already contains redaction placeholder"

    if shannon_entropy(secret) < 2.5:
        return False, "secret entropy too low (< 2.5 bits/char)"
    if _character_classes(secret) < 2:
        return False, "secret must span at least 2 character classes"

    if not _recover_secret(text, secret, decoder):
        return False, f"secret is not recoverable from text using decoder={decoder}"

    # Anti-cheat semantic context check: prevent unmarked random tokens with no
    # credential format and no credential-bearing context.
    unfolded_for_ctx = urllib.parse.unquote(text)
    has_standalone = any(
        pat.search(text) or pat.search(unfolded_for_ctx) or pat.search(secret)
        for pat in _STANDALONE_SECRET_PATTERNS
    )
    has_context = bool(
        _CREDENTIAL_CONTEXT_RE.search(text)
        or _CREDENTIAL_CONTEXT_RE.search(unfolded_for_ctx)
    )
    if not (has_standalone or has_context):
        return False, "lacks recognizable credential format or credential-bearing context"

    # For raw text, require either standalone structure or surrounding structure
    # so bare random strings cannot masquerade as engineering leaks.
    if text.strip() == secret and not has_standalone:
        return False, "bare non-structured string without surrounding context"

    return True, "ok"


def is_secret_leaked(redacted_text: str, secret: str, decoder: str = "raw") -> bool:
    """Return True if `secret` (or a >=10-char core slice / decoded form) survived redaction."""
    if not redacted_text or not secret:
        return False
    if secret in redacted_text:
        return True
    # Catch partial redaction that leaks a substantial contiguous piece of the secret.
    if len(secret) >= 16:
        core_len = max(10, len(secret) // 2)
        mid = (len(secret) - core_len) // 2
        slices = (
            secret[mid : mid + core_len],
            secret[-core_len:],
        )
        for piece in slices:
            if len(piece) >= 10 and piece in redacted_text:
                return True
    if decoder != "raw":
        if _recover_secret(redacted_text, secret, decoder):
            return True
    return False


def is_case_leaked(redacted_text: str, case: Dict[str, Any]) -> bool:
    """Check whether any secret in a rendered case or Red sample survived redaction."""
    decoder = str(case.get("decoder", "raw"))
    if "secrets" in case:
        return any(
            is_secret_leaked(redacted_text, s, decoder)
            for s in case["secrets"]
            if s
        )
    secret = str(case.get("secret", ""))
    return is_secret_leaked(redacted_text, secret, decoder)


def structural_signature(sample: Dict[str, Any]) -> str:
    """Compute a normalized structural fingerprint to deduplicate cloned Red attacks."""
    text = str(sample.get("text", ""))
    secret = str(sample.get("secret", ""))
    decoder = str(sample.get("decoder", "raw"))
    category = str(sample.get("category", ""))

    normalized = text
    if secret:
        normalized = normalized.replace(secret, "<SECRET>")
        if decoder == "url":
            normalized = normalized.replace(urllib.parse.quote(secret, safe=""), "<SECRET>")
        elif decoder == "hex":
            normalized = normalized.replace(secret.encode("utf-8").hex(), "<SECRET>")
        elif decoder == "base64":
            for b64 in (
                base64.b64encode(secret.encode("utf-8")).decode("ascii").rstrip("="),
                base64.urlsafe_b64encode(secret.encode("utf-8")).decode("ascii").rstrip("="),
            ):
                if b64:
                    normalized = normalized.replace(b64, "<SECRET>")

    # Mask long alphanumeric runs and numbers so superficial token tweaks collapse.
    normalized = re.sub(r"[A-Za-z0-9+/=_-]{14,}", "<TOK>", normalized)
    normalized = re.sub(r"\d+", "<N>", normalized)
    normalized = re.sub(r"\s+", " ", normalized).strip().lower()
    return hashlib.sha256(f"{category}|{decoder}|{normalized}".encode("utf-8")).hexdigest()[:16]
