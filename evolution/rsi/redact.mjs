/**
 * Deterministic secret and credential redactor for exported LingerX execution
 * trajectories. Applied before writing any raw trajectory JSONL, Harness2
 * transcript, or diagnostic artifact to disk.
 */

const SECRET_RULES = [
  {
    name: "private_key_block",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "private_key_header_truncated",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\\n|\r?\n)[A-Za-z0-9+/]{16,}={0,2}(?=$|\r?\n|\\n))*/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "url_credentials",
    pattern:
      /\b((?:postgres|postgresql|mysql|redis|mongodb|amqp|https?):\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: "$1$2:[REDACTED:URL_PASSWORD]@",
  },
  {
    name: "bearer_token",
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: "$1[REDACTED:BEARER_TOKEN]",
  },
  {
    name: "jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED:JWT]",
  },
  {
    name: "openai_or_anthropic_key",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:API_KEY]",
  },
  {
    name: "github_token",
    pattern:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
  },
  {
    name: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: "[REDACTED:GOOGLE_API_KEY]",
  },
  {
    name: "slack_token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: "[REDACTED:SLACK_TOKEN]",
  },
  {
    name: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_ACCESS_KEY]",
  },
  {
    name: "env_secret_assignment",
    pattern:
      /\b([A-Z][A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|ENCRYPTION_KEY|AUTH_TOKEN|BOT_TOKEN|SIGNING_KEY))\s*([=:])\s*(["']?)([^\s"'`,;]{8,})\3/g,
    replacement: "$1$2$3[REDACTED:ENV_SECRET]$3",
  },
  {
    name: "json_secret_field",
    pattern:
      /("(?:api_?key|access_?token|refresh_?token|password|passwd|secret|client_?secret|private_?key|authorization|auth_?token|cookie|session_?token)"\s*:\s*")([^"\n]{8,})(")/gi,
    replacement: "$1[REDACTED:JSON_SECRET]$3",
  },
];

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:api_?key|access_?token|refresh_?token|password|passwd|secret|client_?secret|private_?key|authorization|auth_?token|cookie|session_?token|encryption_?key|secret_?seed)$/i;

export function createRedactionStats() {
  return {
    total_redactions: 0,
    by_rule: Object.create(null),
  };
}

function recordHit(stats, ruleName, count = 1) {
  if (!stats || count <= 0) {
    return;
  }
  stats.total_redactions += count;
  stats.by_rule[ruleName] = (stats.by_rule[ruleName] ?? 0) + count;
}

export function redactString(input, stats = null) {
  if (typeof input !== "string" || input.length === 0) {
    return input;
  }
  let output = input;
  for (const rule of SECRET_RULES) {
    let hits = 0;
    output = output.replace(rule.pattern, (...args) => {
      hits += 1;
      const match = args[0];
      const groups = args.slice(1, -2);
      return rule.replacement.replace(/\$(\d)/g, (_, idx) => {
        const groupIndex = Number(idx) - 1;
        return groups[groupIndex] ?? match;
      });
    });
    if (hits > 0) {
      recordHit(stats, rule.name, hits);
    }
  }
  return output;
}

export function redactValue(value, stats = null) {
  if (typeof value === "string") {
    return redactString(value, stats);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, stats));
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (
        SENSITIVE_OBJECT_KEY_RE.test(key) &&
        typeof entry === "string" &&
        entry.trim().length > 0 &&
        !entry.startsWith("[REDACTED:")
      ) {
        recordHit(stats, "sensitive_object_key", 1);
        out[key] = "[REDACTED:SECRET_FIELD]";
      } else {
        out[key] = redactValue(entry, stats);
      }
    }
    return out;
  }
  return value;
}

export function finalizeRedactionStats(stats) {
  const byRule = {};
  for (const key of Object.keys(stats?.by_rule ?? {}).sort()) {
    byRule[key] = stats.by_rule[key];
  }
  return {
    total_redactions: stats?.total_redactions ?? 0,
    by_rule: byRule,
  };
}
