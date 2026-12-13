/**
 * Deterministic secret and credential redactor for exported LingerX execution
 * trajectories. Applied before writing any raw trajectory JSONL, Harness2
 * transcript, or diagnostic artifact to disk.
 */

const SENSITIVE_KEY_SUFFIX =
  "(?:api[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|private[_-]?key(?:[_-]?pem)?|encryption[_-]?key|signing[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|api[_-]?token|auth[_-]?token|bot[_-]?token|service[_-]?token|private[_-]?token|oauth[_-]?token|id[_-]?token|csrf[_-]?token|github[_-]?token|gitlab[_-]?token|slack[_-]?token|teamhub[_-]?token|hf[_-]?token|npm[_-]?token|extension[_-]?token|context[_-]?token|password|passwd|secret|token)";

const JSON_SENSITIVE_KEY_SUFFIX =
  "(?:api[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|client[_-]?secret|webhook[_-]?secret|private[_-]?key(?:[_-]?pem)?|encryption[_-]?key|signing[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|api[_-]?token|auth[_-]?token|bot[_-]?token|service[_-]?token|private[_-]?token|oauth[_-]?token|id[_-]?token|csrf[_-]?token|github[_-]?token|gitlab[_-]?token|slack[_-]?token|teamhub[_-]?token|hf[_-]?token|npm[_-]?token|extension[_-]?token|context[_-]?token|(?:proxy[_-])?authorization|(?:set[_-])?cookie|session[_-]?cookie|password|passwd|secret|token)";

const ENV_KEY_PATTERN = `(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{0,64}${SENSITIVE_KEY_SUFFIX}(?:[_-](?:hex|b64|base64))?`;

const BENIGN_UNQUOTED_VALUE_LOOKAHEAD =
  "(?!(?:true|false|null|undefined|string|number|boolean|unknown|any|never|void)(?=$|[\\s,;&#})\\].]))";

const SECRET_RULES = [
  {
    name: "private_key_block",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "private_key_header_truncated",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?:\\n|\r?\n)[ \t]*){1,3}(?:[A-Za-z0-9+/]{8,}={0,2}|[A-Za-z-]+:[ \t]*[^\r\n\\]*)(?=$|\r?\n|\\n|"|'))*/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "data_uri_base64",
    pattern: /\bdata:[^\s,;:"']{1,120};base64,[A-Za-z0-9+/=_-]{8,}/gi,
    replacement: "[REDACTED:BINARY_DATA]",
  },
  {
    name: "url_credentials",
    pattern:
      /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^/\s:@]*):(?!\[REDACTED:)([^/\s@]+)@/gi,
    replacement: "$1$2:[REDACTED:URL_PASSWORD]@",
  },
  {
    name: "url_encoded_auth",
    pattern:
      /\b((?:Proxy-)?Authorization(?:%3A|:)(?:%20|\+|[ \t])*(?:Bearer|Basic|Token|Api-?Key|PAT|Bot|OAuth|Digest|AWS4-HMAC-SHA256)(?:%20|\+)+)(?!%20|\+|\[REDACTED:)[^\s,;"'&]+/gi,
    replacement: "$1[REDACTED:AUTH_TOKEN]",
  },
  {
    name: "bearer_token",
    pattern:
      /\b(Bearer(?:[ \t]+|\r?\n[ \t]+|%20))(?!\[REDACTED:)([^\s,;"'&\]})<>]{8,})/gi,
    replacement: "$1[REDACTED:BEARER_TOKEN]",
  },
  {
    name: "basic_auth",
    pattern:
      /\b((?:Proxy-)?Authorization[ \t]*[:=](?:[ \t]*|\r?\n[ \t]+)Basic(?:[ \t]+|\r?\n[ \t]+))(?!\[REDACTED:)([^\s,;"'&\]})<>]{6,})/gi,
    replacement: "$1[REDACTED:BASIC_AUTH]",
  },
  {
    name: "auth_token_scheme",
    pattern:
      /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*(?:Token|Api-?Key|PAT|Bot|OAuth)(?:[ \t]+|\r?\n[ \t]+))(?!\[REDACTED:)([^\s,;"'&\]})<>]{6,})/gi,
    replacement: "$1[REDACTED:AUTH_TOKEN]",
  },
  {
    name: "authorization_header",
    pattern:
      /\b((?:Proxy-)?Authorization[ \t]*[:=][ \t]*)(?!(?:Bearer|Basic|Token|Api-?Key|PAT|Bot|OAuth)(?:[ \t]+|\r?\n[ \t]+|(?:%20|\+)+)\[REDACTED:[A-Z0-9_]+\](?=$|[\s,;"'}\])<>]))(?!["'[\r\n])(?!\[REDACTED:)(?!(?:true|false|null)(?=$|[\s,;&#]))[^\s\r\n][^\r\n]*/gi,
    replacement: "$1[REDACTED:AUTH_HEADER]",
  },
  {
    name: "cookie_header",
    pattern:
      /\b((?:Set-)?Cookie[ \t]*[:=][ \t]*)(?!["'[\r\n])(?!\[REDACTED:)(?!(?:true|false|null)(?=$|[\s,;&#]))([^\s\r\n][^\r\n]{2,})/gi,
    replacement: "$1[REDACTED:COOKIE]",
  },
  {
    name: "api_key_header",
    pattern:
      /\b((?:X-(?:(?:API|Auth|Access|Secret|Session|Refresh|CSRF|Service|Private)-(?:Key|Token)|Amz-Security-Token)|Private-Token)[ \t]*:[ \t]*)(?!\[REDACTED:)([^\s\r\n"',;]{6,})/gi,
    replacement: "$1[REDACTED:API_KEY_HEADER]",
  },
  {
    name: "cli_user_credentials",
    pattern:
      /((?:^|[\s;|&])(?:-u|--user)(?:[ \t]+|=)(?:["'])?)([^\s,;"':]*):(?!\[REDACTED:)([^\s,;"']+)/gi,
    replacement: "$1$2:[REDACTED:CLI_SECRET]",
  },
  {
    name: "cli_secret_flag",
    pattern:
      /((?:^|[\s;|&])--(?:password|passwd|api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|signing[_-]?key|secret[_-]?key|secret)(?:[ \t]+|[ \t]*=[ \t]*))(?!\[REDACTED:)(?!["']\[REDACTED:)(?!(?:true|false|null)(?=$|[\s,;&#]))(?!-[A-Za-z-])(?:"(?:\\.|[^"\\\r\n])+"|'(?:\\.|[^'\\\r\n])+'|[^\s,;"'#]{4,})/gi,
    replacement: "$1[REDACTED:CLI_SECRET]",
  },
  {
    name: "linger_token",
    pattern:
      /\b(?:th_run|th_agent|th_sess|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g,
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
    name: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:STRIPE_KEY]",
  },
  {
    name: "github_token",
    pattern:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])|\bgithub_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g,
    replacement: "[REDACTED:GITHUB_TOKEN]",
  },
  {
    name: "gitlab_token",
    pattern: /\bglpat-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    replacement: "[REDACTED:GITLAB_TOKEN]",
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
    name: "hf_token",
    pattern: /\bhf_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:HF_TOKEN]",
  },
  {
    name: "npm_token",
    pattern: /\bnpm_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:NPM_TOKEN]",
  },
  {
    name: "url_query_secret",
    pattern:
      /([?&#](?:access[_-]?token|api[_-]?key|client[_-]?secret|refresh[_-]?token|id[_-]?token|auth[_-]?token|private[_-]?token|session[_-]?token|x-amz-signature|x-amz-security-token|password|passwd|secret|token|key)=)(?!\[REDACTED:)[^&#\s"'`,;)\]}]+/gi,
    replacement: "$1[REDACTED:URL_SECRET]",
  },
  {
    name: "env_secret_assignment_double_quoted",
    pattern: new RegExp(
      `(${ENV_KEY_PATTERN}[ \\t]*[=:][ \\t]*)"(?!\\[REDACTED:)((?:\\\\.|[^"\\\\\\r\\n]){4,})"`,
      "gi",
    ),
    replacement: '$1"[REDACTED:ENV_SECRET]"',
  },
  {
    name: "env_secret_assignment_single_quoted",
    pattern: new RegExp(
      `(${ENV_KEY_PATTERN}[ \\t]*[=:][ \\t]*)'(?!\\[REDACTED:)((?:\\\\.|[^'\\\\\\r\\n]){4,})'`,
      "gi",
    ),
    replacement: "$1'[REDACTED:ENV_SECRET]'",
  },
  {
    name: "env_secret_assignment",
    pattern: new RegExp(
      `(${ENV_KEY_PATTERN}[ \\t]*[=:][ \\t]*)(?!["'])(?!\\[REDACTED:)${BENIGN_UNQUOTED_VALUE_LOOKAHEAD}([^\\s"'\`,;\\\\&#}\\]]{6,})`,
      "gi",
    ),
    replacement: "$1[REDACTED:ENV_SECRET]",
  },
  {
    name: "docker_auth_base64",
    pattern:
      /("auth"[ \t]*:[ \t]*")(?!\[REDACTED:)[A-Za-z0-9+/]{16,}={0,2}(")/g,
    replacement: "$1[REDACTED:BASIC_AUTH]$2",
  },
  {
    name: "escaped_json_secret_field",
    pattern: new RegExp(
      `(((?:\\\\){1,4}")(?:[A-Za-z0-9_-]{0,64}${JSON_SENSITIVE_KEY_SUFFIX}(?:[_-](?:hex|b64|base64))?)\\2[ \\t]*:[ \\t]*\\2)(?!\\[REDACTED:)((?:(?!\\2)[^"\\r\\n]){4,})(\\2)`,
      "gi",
    ),
    replacement: "$1[REDACTED:JSON_SECRET]$4",
  },
  {
    name: "json_secret_array_field",
    pattern: new RegExp(
      `((?:"|')(?:[A-Za-z0-9_-]{0,64}${JSON_SENSITIVE_KEY_SUFFIX}(?:[_-](?:hex|b64|base64))?)(?:"|')[ \\t]*:[ \\t]*)\\[(?!\\s*\\])(?!\\s*"\\[REDACTED:)(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*'|[^"'[\\]\\r\\n])+\\]`,
      "gi",
    ),
    replacement: '$1["[REDACTED:JSON_SECRET]"]',
  },
  {
    name: "json_secret_field",
    pattern: new RegExp(
      `("(?:[A-Za-z0-9_-]{0,64}${JSON_SENSITIVE_KEY_SUFFIX}(?:[_-](?:hex|b64|base64))?)"[ \\t]*:[ \\t]*")(?!\\[REDACTED:)((?:\\\\.|[^"\\\\\\r\\n]){4,})(")`,
      "gi",
    ),
    replacement: "$1[REDACTED:JSON_SECRET]$3",
  },
  {
    name: "single_quoted_secret_field",
    pattern: new RegExp(
      `('(?:[A-Za-z0-9_-]{0,64}${JSON_SENSITIVE_KEY_SUFFIX}(?:[_-](?:hex|b64|base64))?)'[ \\t]*:[ \\t]*')(?!\\[REDACTED:)((?:\\\\.|[^'\\\\\\r\\n]){4,})(')`,
      "gi",
    ),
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
  /(?:^|_)(?:api_?key|secret_?access_?key|secret_?key|access_?token|refresh_?token|session_?token|bearer_?token|api_?token|github_?token|gitlab_?token|slack_?token|teamhub_?token|hf_?token|npm_?token|oauth_?token|id_?token|csrf_?token|service_?token|private_?token|extension_?token|context_?token|password|passwd|secret|client_?secret|webhook_?secret|private_?key(?:_?pem)?|(?:proxy_?)?authorization|auth_?token|bot_?token|cookie|set_?cookie|session_?cookie|encryption_?key|signing_?key|secret_?seed|x_?api_?key|x_?auth_?token|x_?amz_?security_?token|x_?amz_?signature)(?:_(?:hex|b64|base64))?$/i;

function isSensitiveObjectKey(key) {
  if (typeof key !== "string" || key.length === 0) {
    return false;
  }
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll("-", "_");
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
