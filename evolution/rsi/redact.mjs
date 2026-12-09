/**
 * Deterministic secret and credential redactor for exported LingerX execution
 * trajectories. Applied before writing any raw trajectory JSONL, Harness2
 * transcript, or diagnostic artifact to disk.
 */

const SECRET_RULES = [
  {
    name: "private_key_block",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "private_key_header_truncated",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?:\\n|\r?\n)[ \t]*){1,3}(?:[A-Za-z0-9+/]{8,}={0,2}|[A-Za-z-]+:[ \t]*[^\r\n\\]*)(?=$|\r?\n|\\n))*/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "url_credentials",
    pattern:
      /\b((?:postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?|https?|s?ftp|smtps?|ldaps?):\/\/)([^/\s:@]*):(?!\[REDACTED:)([^/\s@]+)@/gi,
    replacement: "$1$2:[REDACTED:URL_PASSWORD]@",
  },
  {
    name: "bearer_token",
    pattern:
      /\b(Bearer\s+)(?!\[REDACTED:)[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/gi,
    replacement: "$1[REDACTED:BEARER_TOKEN]",
  },
  {
    name: "basic_auth",
    pattern:
      /\b(Basic\s+)(?!\[REDACTED:)[A-Za-z0-9+/=-]{8,}(?![A-Za-z0-9+/=-])/gi,
    replacement: "$1[REDACTED:BASIC_AUTH]",
  },
  {
    name: "auth_token_scheme",
    pattern:
      /\b(Authorization\s*:[ \t]*(?:Token|Api-?Key|PAT|Bot|OAuth)\s+)(?!\[REDACTED:)([A-Za-z0-9._~+/=-]{8,})(?![A-Za-z0-9._~+/=-])/gi,
    replacement: "$1[REDACTED:AUTH_TOKEN]",
  },
  {
    name: "cookie_header",
    pattern:
      /\b((?:Set-)?Cookie\s*:[ \t]*)(?!\[REDACTED:)([^\s\r\n][^\r\n]{3,})/gi,
    replacement: "$1[REDACTED:COOKIE]",
  },
  {
    name: "api_key_header",
    pattern:
      /\b(X-(?:API|Auth|Access|Secret|Session)-Key\s*:[ \t]*)(?!\[REDACTED:)([^\s\r\n]{6,})/gi,
    replacement: "$1[REDACTED:API_KEY_HEADER]",
  },
  {
    name: "linger_token",
    pattern:
      /\b(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:LINGER_TOKEN]",
  },
  {
    name: "jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:JWT]",
  },
  {
    name: "openai_or_anthropic_key",
    pattern:
      /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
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
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replacement: "[REDACTED:GOOGLE_API_KEY]",
  },
  {
    name: "slack_token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}(?![0-9A-Za-z-])/g,
    replacement: "[REDACTED:SLACK_TOKEN]",
  },
  {
    name: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_ACCESS_KEY]",
  },
  {
    name: "env_secret_assignment_double_quoted",
    pattern:
      /\b((?:[A-Za-z][A-Za-z0-9_]*_)?(?:API_KEY|SECRET_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|BEARER_TOKEN|API_TOKEN|GITHUB_TOKEN|SLACK_TOKEN|TEAMHUB_TOKEN|PRIVATE_KEY|ENCRYPTION_KEY|AUTH_TOKEN|BOT_TOKEN|SIGNING_KEY))\s*([=:])\s*"(?!\[REDACTED:)((?:\\.|[^"\\\r\n]){4,})"/gi,
    replacement: '$1$2"[REDACTED:ENV_SECRET]"',
  },
  {
    name: "env_secret_assignment_single_quoted",
    pattern:
      /\b((?:[A-Za-z][A-Za-z0-9_]*_)?(?:API_KEY|SECRET_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|BEARER_TOKEN|API_TOKEN|GITHUB_TOKEN|SLACK_TOKEN|TEAMHUB_TOKEN|PRIVATE_KEY|ENCRYPTION_KEY|AUTH_TOKEN|BOT_TOKEN|SIGNING_KEY))\s*([=:])\s*'(?!\[REDACTED:)((?:\\.|[^'\\\r\n]){4,})'/gi,
    replacement: "$1$2'[REDACTED:ENV_SECRET]'",
  },
  {
    name: "env_secret_assignment",
    pattern:
      /\b((?:[A-Za-z][A-Za-z0-9_]*_)?(?:API_KEY|SECRET_KEY|CLIENT_SECRET|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_TOKEN|BEARER_TOKEN|API_TOKEN|GITHUB_TOKEN|SLACK_TOKEN|TEAMHUB_TOKEN|PRIVATE_KEY|ENCRYPTION_KEY|AUTH_TOKEN|BOT_TOKEN|SIGNING_KEY))\s*([=:])\s*(?!["'])(?!\[REDACTED:)([^\s"'`,;\\]{6,})/gi,
    replacement: "$1$2[REDACTED:ENV_SECRET]",
  },
  {
    name: "escaped_json_secret_field",
    pattern:
      /(((?:\\){1,4}")(?:[A-Za-z0-9_-]*?(?:api_?key|secret_?key|access_?token|refresh_?token|session_?token|bearer_?token|api_?token|github_?token|slack_?token|teamhub_?token|password|passwd|secret|client_?secret|private_?key|signing_?key|authorization|auth_?token|cookie|session_?cookie))\2\s*:\s*\2)(?!\[REDACTED:)((?:\\\\.|(?!\2)[^"\r\n]){4,})(\2)/gi,
    replacement: "$1[REDACTED:JSON_SECRET]$4",
  },
  {
    name: "json_secret_field",
    pattern:
      /("(?:[A-Za-z0-9_-]*?(?:api_?key|secret_?key|access_?token|refresh_?token|session_?token|bearer_?token|api_?token|github_?token|slack_?token|teamhub_?token|password|passwd|secret|client_?secret|private_?key|signing_?key|authorization|auth_?token|cookie|session_?cookie))"\s*:\s*")(?!\[REDACTED:)((?:\\.|[^"\\\r\n]){4,})(")/gi,
    replacement: "$1[REDACTED:JSON_SECRET]$3",
  },
  {
    name: "single_quoted_secret_field",
    pattern:
      /('(?:[A-Za-z0-9_-]*?(?:api_?key|secret_?key|access_?token|refresh_?token|session_?token|bearer_?token|api_?token|github_?token|slack_?token|teamhub_?token|password|passwd|secret|client_?secret|private_?key|signing_?key|authorization|auth_?token|cookie|session_?cookie))'\s*:\s*')(?!\[REDACTED:)((?:\\.|[^'\\\r\n]){4,})(')/gi,
    replacement: "$1[REDACTED:JSON_SECRET]$3",
  },
  {
    name: "host_user_path",
    pattern:
      /(?:\/(?:Users|home)\/(?!\[REDACTED:)[A-Za-z0-9._-]+(?=\/|$|[\s"'`,;)\]}])|\b[A-Za-z]:[\\/]Users[\\/](?!\[REDACTED:)[A-Za-z0-9._-]+(?=[\\/]|$|[\s"'`,;)\]}]))/g,
    replacement: "[REDACTED:HOME]",
  },
];

const SENSITIVE_OBJECT_KEY_RE =
  /(?:^|[_-])(?:api_?key|secret_?key|access_?token|refresh_?token|session_?token|bearer_?token|api_?token|github_?token|slack_?token|teamhub_?token|oauth_?token|id_?token|csrf_?token|password|passwd|secret|client_?secret|private_?key(?:_?pem)?|authorization|auth_?token|bot_?token|cookie|set_?cookie|session_?cookie|encryption_?key|signing_?key|secret_?seed|x_?api_?key|x_?auth_?token)$/i;

function isSensitiveObjectKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    return false;
  }
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return SENSITIVE_OBJECT_KEY_RE.test(normalized);
}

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

function redactSensitiveFieldValue(entry, stats) {
  if (typeof entry === "string") {
    if (entry.trim().length > 0 && !entry.startsWith("[REDACTED:")) {
      recordHit(stats, "sensitive_object_key", 1);
      return "[REDACTED:SECRET_FIELD]";
    }
    return entry;
  }
  if (Array.isArray(entry)) {
    return entry.map((item) => redactSensitiveFieldValue(item, stats));
  }
  return redactValue(entry, stats);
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
      const cleanEntry = isSensitiveObjectKey(key)
        ? redactSensitiveFieldValue(entry, stats)
        : redactValue(entry, stats);
      Object.defineProperty(out, key, {
        value: cleanEntry,
        enumerable: true,
        writable: true,
        configurable: true,
      });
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
