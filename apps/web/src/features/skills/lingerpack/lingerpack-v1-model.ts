import {
  type CustomFillInTemplate,
  type CustomTemplateIconKey,
  CUSTOM_TEMPLATE_ICONS,
  MAX_CUSTOM_FILL_IN_TEMPLATES,
  validateCustomFillInTemplate,
} from "@/features/rooms/chat/fill-in-templates-lingerx/custom-templates-store";

export const LINGERPACK_SCHEMA_VERSION = "lingerpack/v1" as const;
export const LINGERPACK_MAX_BYTES = 256 * 1024; // 256 KiB
export const LINGERPACK_MAX_SYSTEM_PROMPT_BYTES = 64 * 1024; // 64 KiB
export const LINGERPACK_MAX_SKILL_REFS = 20;
export const LINGERPACK_MAX_SAMPLE_CHECKS = 10;

const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const AVATAR_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER_RANGE_RE = /^[0-9A-Za-z.^~>=< -]{1,32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const RFC3339_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const FORBIDDEN_EXECUTABLE_KEYS = new Set<string>([
  "auto_send",
  "autosend",
  "binary_url",
  "cmd",
  "code",
  "command",
  "commands",
  "download_url",
  "eval",
  "exec",
  "hook",
  "hooks",
  "install_command",
  "install_script",
  "post_install_script",
  "pre_install_script",
  "run_command",
  "script",
  "scripts",
  "shell",
  "shell_command",
  "webhook_url",
]);

const ROOT_ALLOWED_KEYS = new Set<string>([
  "schema_version",
  "pack_id",
  "name",
  "description",
  "author_label",
  "exported_at",
  "verification_seal",
  "persona",
  "fill_in_templates",
  "skill_refs",
  "rules_template",
  "sample_checks",
]);

const SEAL_ALLOWED_KEYS = new Set<string>([
  "passed",
  "total",
  "redacted_fields_count",
  "zero_secrets_verified",
]);

const PERSONA_ALLOWED_KEYS = new Set<string>([
  "display_name",
  "role_summary",
  "system_prompt",
  "avatar_key",
  "model_hint",
]);

const TEMPLATE_ALLOWED_KEYS = new Set<string>(["id", "title", "icon", "body"]);

const SKILL_REF_ALLOWED_KEYS = new Set<string>([
  "skill_slug",
  "semver_range",
  "sha256",
  "required",
]);

const RULES_ALLOWED_KEYS = new Set<string>([
  "enabled",
  "debounce_sec",
  "move_to_processed",
  "airgap_only",
  "instructions",
]);

const CHECK_ALLOWED_KEYS = new Set<string>([
  "name",
  "input",
  "expected_contains",
  "forbidden_contains",
]);

export interface LingerPackVerificationSeal {
  readonly passed: number;
  readonly total: number;
  readonly redacted_fields_count: number;
  readonly zero_secrets_verified: boolean;
}

export interface LingerPackPersona {
  readonly display_name: string;
  readonly role_summary: string;
  readonly system_prompt: string;
  readonly avatar_key?: string;
  readonly model_hint?: string;
}

export interface LingerPackFillInTemplate {
  readonly id: string;
  readonly title: string;
  readonly icon?: CustomTemplateIconKey;
  readonly body: string;
}

export interface LingerPackSkillRef {
  readonly skill_slug: string;
  readonly semver_range?: string;
  readonly sha256?: string;
  readonly required: boolean;
}

export interface LingerPackRulesTemplate {
  readonly enabled: false;
  readonly debounce_sec?: number;
  readonly move_to_processed?: boolean;
  readonly airgap_only?: boolean;
  readonly instructions: string;
}

export interface LingerPackSampleCheck {
  readonly name: string;
  readonly input: string;
  readonly expected_contains: readonly string[];
  readonly forbidden_contains?: readonly string[];
}

export interface LingerPackV1 {
  readonly schema_version: typeof LINGERPACK_SCHEMA_VERSION;
  readonly pack_id: string;
  readonly name: string;
  readonly description: string;
  readonly author_label: string;
  readonly exported_at: string;
  readonly verification_seal: LingerPackVerificationSeal;
  readonly persona: LingerPackPersona;
  readonly fill_in_templates: readonly LingerPackFillInTemplate[];
  readonly skill_refs: readonly LingerPackSkillRef[];
  readonly rules_template?: LingerPackRulesTemplate;
  readonly sample_checks: readonly LingerPackSampleCheck[];
}

export interface LingerPackSecretFinding {
  readonly category: string;
  readonly field: string;
}

export interface LingerPackRedactionSummary {
  readonly redactedFieldsCount: number;
  readonly totalRedactions: number;
  readonly categories: readonly string[];
}

export interface LingerPackInspectionReport {
  readonly ok: boolean;
  readonly declarativeOnly: boolean;
  readonly executableScripts: 0;
  readonly fillInTemplatesAutoSend: false;
  readonly residualFindings: readonly LingerPackSecretFinding[];
  readonly safeToImport: boolean;
  readonly errors: readonly string[];
  readonly pack?: LingerPackV1;
}

interface RedactionRule {
  readonly category: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

const SECRET_AND_PII_RULES: readonly RedactionRule[] = [
  {
    category: "pem_private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    category: "openai_key",
    pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "anthropic_key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "github_token",
    pattern:
      /\b(?:github_pat_[A-Za-z0-9_]{16,}|gh[pousr]_[A-Za-z0-9]{16,})\b/gu,
    replacement: "[REDACTED_GIT_TOKEN]",
  },
  {
    category: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "slack_token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    category: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/giu,
    replacement: "[REDACTED_BEARER_TOKEN]",
  },
  {
    category: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
    replacement: "[REDACTED_JWT]",
  },
  {
    category: "linger_internal_token",
    pattern:
      /\b(?:th_agent_|th_run_|mcp_ctx_|cli_ctx_|lmc_|lx_gitcap_|lx_rcomm_)[A-Za-z0-9_-]{8,}\b/gu,
    replacement: "[REDACTED_INTERNAL_TOKEN]",
  },
  {
    category: "credentialed_url",
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|https?):\/\/[^\s/@:]+:[^\s/@]+@[^\s"'`]+/giu,
    replacement: "[REDACTED_URL]",
  },
  {
    category: "home_dot_path",
    pattern:
      /~\/\.(?:ssh|aws|gnupg|orca|lingerx|config|kube|docker)(?:\/[^\s"'`,;)}\]]*)?/giu,
    replacement: "<WORKSPACE_PATH>",
  },
  {
    category: "host_path_unix",
    pattern: /(?:\/Users\/|\/home\/)[^\s"'`,;)}\]]+/gu,
    replacement: "<WORKSPACE_PATH>",
  },
  {
    category: "host_path_windows",
    pattern: /[A-Za-z]:\\Users\\[^\s"'`,;)}\]]+/giu,
    replacement: "<WORKSPACE_PATH>",
  },
  {
    category: "email_address",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu,
    replacement: "<REDACTED_EMAIL>",
  },
  {
    category: "private_domain",
    pattern:
      /\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:internal|corp|lan|local)\b/giu,
    replacement: "<INTERNAL_HOST>",
  },
  {
    category: "private_ip",
    pattern:
      /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/gu,
    replacement: "<PRIVATE_IP>",
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function collectForbiddenKeys(
  node: unknown,
  path: string,
  out: string[],
): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectForbiddenKeys(node[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_EXECUTABLE_KEYS.has(key.toLowerCase())) {
      out.push(nextPath);
    }
    collectForbiddenKeys(value, nextPath, out);
  }
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(
        `Unknown field "${path ? `${path}.${key}` : key}" is not allowed.`,
      );
    }
  }
}

function scanTextForSecrets(
  text: string,
  field: string,
  findings: LingerPackSecretFinding[],
): void {
  for (const rule of SECRET_AND_PII_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      findings.push({ category: rule.category, field });
    }
  }
}

/**
 * Dual-layer secret/PII scanner inspecting BOTH decoded Pack fields (catching
 * JSON unicode and backslash escape bypasses) and raw JSON text.
 */
export function scanLingerPackSecrets(
  pack: LingerPackV1,
  rawJson?: string,
): readonly LingerPackSecretFinding[] {
  const findings: LingerPackSecretFinding[] = [];
  const dedupe = new Set<string>();
  const add = (text: string | undefined, field: string) => {
    if (!text) return;
    const local: LingerPackSecretFinding[] = [];
    scanTextForSecrets(text, field, local);
    for (const f of local) {
      const k = `${f.category}:${f.field}`;
      if (!dedupe.has(k)) {
        dedupe.add(k);
        findings.push(f);
      }
    }
  };

  add(pack.name, "name");
  add(pack.description, "description");
  add(pack.author_label, "author_label");
  add(pack.persona.display_name, "persona.display_name");
  add(pack.persona.role_summary, "persona.role_summary");
  add(pack.persona.system_prompt, "persona.system_prompt");
  add(pack.persona.model_hint, "persona.model_hint");
  for (let i = 0; i < pack.fill_in_templates.length; i += 1) {
    const tpl = pack.fill_in_templates[i]!;
    add(tpl.title, `fill_in_templates[${i}].title`);
    add(tpl.body, `fill_in_templates[${i}].body`);
  }
  if (pack.rules_template) {
    add(pack.rules_template.instructions, "rules_template.instructions");
  }
  for (let i = 0; i < pack.sample_checks.length; i += 1) {
    const chk = pack.sample_checks[i]!;
    add(chk.name, `sample_checks[${i}].name`);
    add(chk.input, `sample_checks[${i}].input`);
    for (const expected of chk.expected_contains) {
      add(expected, `sample_checks[${i}].expected_contains`);
    }
    for (const forbidden of chk.forbidden_contains ?? []) {
      add(forbidden, `sample_checks[${i}].forbidden_contains`);
    }
  }
  if (rawJson) {
    add(rawJson, "raw_json");
  }
  return findings;
}

function redactText(
  input: string,
  categoriesHit: Set<string>,
): { readonly value: string; readonly count: number } {
  let value = input;
  let count = 0;
  for (const rule of SECRET_AND_PII_RULES) {
    rule.pattern.lastIndex = 0;
    const matches = value.match(rule.pattern);
    if (matches && matches.length > 0) {
      count += matches.length;
      categoriesHit.add(rule.category);
      rule.pattern.lastIndex = 0;
      value = value.replace(rule.pattern, rule.replacement);
    }
  }
  return { count, value };
}

/**
 * Strictly parses, validates, and audits a `.lingerpack.json` blueprint against
 * `contracts/lingerpack/v1.schema.json` (fail-closed on any unknown/executable
 * field, size bomb, path traversal, enabled rules_template, or secret leak).
 */
export function inspectLingerPackJson(
  rawJson: string,
): LingerPackInspectionReport {
  const errors: string[] = [];
  if (!rawJson.trim()) {
    return {
      declarativeOnly: false,
      errors: ["Blueprint JSON is empty."],
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }
  if (utf8ByteLength(rawJson) > LINGERPACK_MAX_BYTES) {
    return {
      declarativeOnly: false,
      errors: ["Blueprint exceeds the 256 KiB size limit."],
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      declarativeOnly: false,
      errors: ["Blueprint is not valid JSON."],
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      declarativeOnly: false,
      errors: ["Blueprint root must be a JSON object."],
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }

  const forbiddenHits: string[] = [];
  collectForbiddenKeys(parsed, "", forbiddenHits);
  if (forbiddenHits.length > 0) {
    return {
      declarativeOnly: false,
      errors: forbiddenHits.map(
        (key) => `Forbidden executable or auto-send field rejected: "${key}".`,
      ),
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }

  checkAllowedKeys(parsed, ROOT_ALLOWED_KEYS, "", errors);

  if (parsed.schema_version !== LINGERPACK_SCHEMA_VERSION) {
    errors.push(`schema_version must be "${LINGERPACK_SCHEMA_VERSION}".`);
  }
  if (typeof parsed.pack_id !== "string" || !PACK_ID_RE.test(parsed.pack_id)) {
    errors.push("pack_id must be a lowercase slug (2-64 chars).");
  }
  if (
    typeof parsed.name !== "string" ||
    parsed.name.trim().length === 0 ||
    parsed.name.length > 120
  ) {
    errors.push("name must be a non-empty string (<= 120 chars).");
  }
  if (
    typeof parsed.description !== "string" ||
    parsed.description.length > 1000
  ) {
    errors.push("description must be a string (<= 1000 chars).");
  }
  if (
    typeof parsed.author_label !== "string" ||
    parsed.author_label.length > 80
  ) {
    errors.push("author_label must be a string (<= 80 chars).");
  }
  if (
    typeof parsed.exported_at !== "string" ||
    !RFC3339_RE.test(parsed.exported_at)
  ) {
    errors.push("exported_at must be an RFC 3339 timestamp.");
  }

  // verification_seal
  if (!isPlainObject(parsed.verification_seal)) {
    errors.push("verification_seal is required.");
  } else {
    const seal = parsed.verification_seal;
    checkAllowedKeys(seal, SEAL_ALLOWED_KEYS, "verification_seal", errors);
    if (
      typeof seal.passed !== "number" ||
      !Number.isInteger(seal.passed) ||
      seal.passed < 0 ||
      seal.passed > LINGERPACK_MAX_SAMPLE_CHECKS
    ) {
      errors.push("verification_seal.passed must be an integer 0..10.");
    }
    if (
      typeof seal.total !== "number" ||
      !Number.isInteger(seal.total) ||
      seal.total < 0 ||
      seal.total > LINGERPACK_MAX_SAMPLE_CHECKS
    ) {
      errors.push("verification_seal.total must be an integer 0..10.");
    }
    if (
      typeof seal.redacted_fields_count !== "number" ||
      !Number.isInteger(seal.redacted_fields_count) ||
      seal.redacted_fields_count < 0
    ) {
      errors.push("verification_seal.redacted_fields_count must be >= 0.");
    }
    if (typeof seal.zero_secrets_verified !== "boolean") {
      errors.push("verification_seal.zero_secrets_verified must be a boolean.");
    }
  }

  // persona
  if (!isPlainObject(parsed.persona)) {
    errors.push("persona is required.");
  } else {
    const persona = parsed.persona;
    checkAllowedKeys(persona, PERSONA_ALLOWED_KEYS, "persona", errors);
    if (
      typeof persona.display_name !== "string" ||
      persona.display_name.trim().length === 0 ||
      persona.display_name.length > 120
    ) {
      errors.push("persona.display_name must be 1..120 chars.");
    }
    if (
      typeof persona.role_summary !== "string" ||
      persona.role_summary.length > 500
    ) {
      errors.push("persona.role_summary must be <= 500 chars.");
    }
    if (
      typeof persona.system_prompt !== "string" ||
      persona.system_prompt.trim().length === 0
    ) {
      errors.push("persona.system_prompt is required.");
    } else if (
      utf8ByteLength(persona.system_prompt) > LINGERPACK_MAX_SYSTEM_PROMPT_BYTES
    ) {
      errors.push("persona.system_prompt exceeds the 64 KiB limit.");
    }
    if (
      persona.avatar_key !== undefined &&
      (typeof persona.avatar_key !== "string" ||
        !AVATAR_KEY_RE.test(persona.avatar_key))
    ) {
      errors.push("persona.avatar_key is invalid.");
    }
    if (
      persona.model_hint !== undefined &&
      (typeof persona.model_hint !== "string" ||
        persona.model_hint.length > 120)
    ) {
      errors.push("persona.model_hint must be <= 120 chars.");
    }
  }

  // fill_in_templates
  if (!Array.isArray(parsed.fill_in_templates)) {
    errors.push("fill_in_templates must be an array.");
  } else if (parsed.fill_in_templates.length > MAX_CUSTOM_FILL_IN_TEMPLATES) {
    errors.push(
      `fill_in_templates exceeds the ${MAX_CUSTOM_FILL_IN_TEMPLATES}-item limit.`,
    );
  } else {
    const iconSet = new Set<string>(CUSTOM_TEMPLATE_ICONS);
    for (let i = 0; i < parsed.fill_in_templates.length; i += 1) {
      const item: unknown = parsed.fill_in_templates[i];
      if (!isPlainObject(item)) {
        errors.push(`fill_in_templates[${i}] must be an object.`);
        continue;
      }
      checkAllowedKeys(
        item,
        TEMPLATE_ALLOWED_KEYS,
        `fill_in_templates[${i}]`,
        errors,
      );
      if (
        item.icon !== undefined &&
        (typeof item.icon !== "string" || !iconSet.has(item.icon))
      ) {
        errors.push(`fill_in_templates[${i}].icon is not supported.`);
        continue;
      }
      const checked = validateCustomFillInTemplate({
        body: typeof item.body === "string" ? item.body : "",
        icon: typeof item.icon === "string" ? item.icon : "doc",
        id: typeof item.id === "string" ? item.id : "",
        title: typeof item.title === "string" ? item.title : "",
      });
      if (!checked.ok) {
        errors.push(
          `fill_in_templates[${i}] failed validation (${checked.reason}).`,
        );
      }
    }
  }

  // skill_refs
  if (!Array.isArray(parsed.skill_refs)) {
    errors.push("skill_refs must be an array.");
  } else if (parsed.skill_refs.length > LINGERPACK_MAX_SKILL_REFS) {
    errors.push(
      `skill_refs exceeds the ${LINGERPACK_MAX_SKILL_REFS}-item limit.`,
    );
  } else {
    for (let i = 0; i < parsed.skill_refs.length; i += 1) {
      const item: unknown = parsed.skill_refs[i];
      if (!isPlainObject(item)) {
        errors.push(`skill_refs[${i}] must be an object.`);
        continue;
      }
      checkAllowedKeys(
        item,
        SKILL_REF_ALLOWED_KEYS,
        `skill_refs[${i}]`,
        errors,
      );
      if (
        typeof item.skill_slug !== "string" ||
        !SKILL_SLUG_RE.test(item.skill_slug)
      ) {
        errors.push(
          `skill_refs[${i}].skill_slug must match safe slug pattern.`,
        );
      }
      if (typeof item.required !== "boolean") {
        errors.push(`skill_refs[${i}].required must be a boolean.`);
      }
      if (
        item.semver_range !== undefined &&
        (typeof item.semver_range !== "string" ||
          !SEMVER_RANGE_RE.test(item.semver_range))
      ) {
        errors.push(`skill_refs[${i}].semver_range is invalid.`);
      }
      if (
        item.sha256 !== undefined &&
        (typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256))
      ) {
        errors.push(`skill_refs[${i}].sha256 must be 64 lowercase hex chars.`);
      }
    }
  }

  // optional rules_template
  if (parsed.rules_template !== undefined) {
    if (!isPlainObject(parsed.rules_template)) {
      errors.push("rules_template must be an object.");
    } else {
      const rules = parsed.rules_template;
      checkAllowedKeys(rules, RULES_ALLOWED_KEYS, "rules_template", errors);
      if (rules.enabled !== false) {
        errors.push("rules_template.enabled must be false on import.");
      }
      if (
        typeof rules.instructions !== "string" ||
        rules.instructions.trim().length === 0 ||
        rules.instructions.length > 16384
      ) {
        errors.push("rules_template.instructions must be 1..16384 chars.");
      }
      if (
        rules.debounce_sec !== undefined &&
        (typeof rules.debounce_sec !== "number" ||
          !Number.isInteger(rules.debounce_sec) ||
          rules.debounce_sec < 1 ||
          rules.debounce_sec > 300)
      ) {
        errors.push("rules_template.debounce_sec must be integer 1..300.");
      }
      if (
        rules.move_to_processed !== undefined &&
        typeof rules.move_to_processed !== "boolean"
      ) {
        errors.push("rules_template.move_to_processed must be a boolean.");
      }
      if (
        rules.airgap_only !== undefined &&
        typeof rules.airgap_only !== "boolean"
      ) {
        errors.push("rules_template.airgap_only must be a boolean.");
      }
    }
  }

  // sample_checks
  if (!Array.isArray(parsed.sample_checks)) {
    errors.push("sample_checks must be an array.");
  } else if (parsed.sample_checks.length > LINGERPACK_MAX_SAMPLE_CHECKS) {
    errors.push(
      `sample_checks exceeds the ${LINGERPACK_MAX_SAMPLE_CHECKS}-item limit.`,
    );
  } else {
    for (let i = 0; i < parsed.sample_checks.length; i += 1) {
      const item: unknown = parsed.sample_checks[i];
      if (!isPlainObject(item)) {
        errors.push(`sample_checks[${i}] must be an object.`);
        continue;
      }
      checkAllowedKeys(item, CHECK_ALLOWED_KEYS, `sample_checks[${i}]`, errors);
      if (
        typeof item.name !== "string" ||
        item.name.trim().length === 0 ||
        item.name.length > 80
      ) {
        errors.push(`sample_checks[${i}].name must be 1..80 chars.`);
      }
      if (
        typeof item.input !== "string" ||
        item.input.trim().length === 0 ||
        item.input.length > 2048
      ) {
        errors.push(`sample_checks[${i}].input must be 1..2048 chars.`);
      }
      if (
        !Array.isArray(item.expected_contains) ||
        item.expected_contains.length > 8 ||
        item.expected_contains.some(
          (v) => typeof v !== "string" || v.length === 0 || v.length > 200,
        )
      ) {
        errors.push(
          `sample_checks[${i}].expected_contains must be <= 8 non-empty strings.`,
        );
      }
      if (
        item.forbidden_contains !== undefined &&
        (!Array.isArray(item.forbidden_contains) ||
          item.forbidden_contains.length > 8 ||
          item.forbidden_contains.some(
            (v) => typeof v !== "string" || v.length === 0 || v.length > 200,
          ))
      ) {
        errors.push(
          `sample_checks[${i}].forbidden_contains must be <= 8 non-empty strings.`,
        );
      }
    }
  }

  if (
    isPlainObject(parsed.verification_seal) &&
    Array.isArray(parsed.sample_checks)
  ) {
    const sealPassed = parsed.verification_seal.passed;
    const sealTotal = parsed.verification_seal.total;
    if (
      typeof sealPassed === "number" &&
      typeof sealTotal === "number" &&
      sealPassed > sealTotal
    ) {
      errors.push(
        "verification_seal.passed cannot exceed verification_seal.total.",
      );
    }
    if (
      typeof sealTotal === "number" &&
      sealTotal > parsed.sample_checks.length
    ) {
      errors.push(
        "verification_seal.total cannot exceed sample_checks.length.",
      );
    }
  }

  if (errors.length > 0) {
    return {
      declarativeOnly: false,
      errors,
      executableScripts: 0,
      fillInTemplatesAutoSend: false,
      ok: false,
      residualFindings: [],
      safeToImport: false,
    };
  }

  const pack = parsed as unknown as LingerPackV1;
  const residualFindings = scanLingerPackSecrets(pack, rawJson);
  const safeToImport = residualFindings.length === 0;
  return {
    declarativeOnly: true,
    errors: safeToImport
      ? []
      : [
          `Detected ${residualFindings.length} unredacted secret or host path finding(s). Import blocked.`,
        ],
    executableScripts: 0,
    fillInTemplatesAutoSend: false,
    ok: true,
    pack,
    residualFindings,
    safeToImport,
  };
}

export interface ExportLingerPackInput {
  readonly packId: string;
  readonly name: string;
  readonly description: string;
  readonly authorLabel: string;
  readonly displayName: string;
  readonly roleSummary: string;
  readonly systemPrompt: string;
  readonly modelHint?: string;
  readonly fillInTemplates: readonly CustomFillInTemplate[];
  readonly skillRefs: readonly LingerPackSkillRef[];
  readonly rulesInstructions?: string;
  readonly rulesAirgapOnly?: boolean;
  readonly sampleChecks?: readonly LingerPackSampleCheck[];
  readonly nowIso?: string;
}

export interface ExportLingerPackResult {
  readonly ok: boolean;
  readonly pack: LingerPackV1;
  readonly jsonText: string;
  readonly redactionSummary: LingerPackRedactionSummary;
  readonly residualFindings: readonly LingerPackSecretFinding[];
}

function normalizePackId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return cleaned.length >= 2 ? cleaned : "linger-blueprint";
}

/**
 * Produces a strictly sanitized, zero-secret `.lingerpack.json` blueprint from
 * an Agent's configuration, custom `/` fill-in templates, skill references,
 * and optional Inbox rules template (always forcing `enabled: false`).
 */
export function exportSanitizedLingerPack(
  input: ExportLingerPackInput,
): ExportLingerPackResult {
  const categoriesHit = new Set<string>();
  let redactedFieldsCount = 0;
  let totalRedactions = 0;

  const clean = (raw: string): string => {
    const res = redactText(raw, categoriesHit);
    if (res.count > 0) {
      redactedFieldsCount += 1;
      totalRedactions += res.count;
    }
    return res.value;
  };

  const sanitizedTemplates: LingerPackFillInTemplate[] = [];
  for (const tpl of input.fillInTemplates.slice(
    0,
    MAX_CUSTOM_FILL_IN_TEMPLATES,
  )) {
    const checked = validateCustomFillInTemplate({
      body: clean(tpl.body),
      icon: tpl.icon,
      id: tpl.id,
      title: clean(tpl.title),
    });
    if (checked.ok) {
      sanitizedTemplates.push({
        body: checked.template.body,
        icon: checked.template.icon,
        id: checked.template.id,
        title: checked.template.title,
      });
    }
  }

  const sanitizedSkills: LingerPackSkillRef[] = [];
  const seenSlugs = new Set<string>();
  for (const ref of input.skillRefs.slice(0, LINGERPACK_MAX_SKILL_REFS)) {
    const slug = ref.skill_slug.trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug) || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    sanitizedSkills.push({
      required: ref.required === true,
      ...(ref.semver_range && SEMVER_RANGE_RE.test(ref.semver_range)
        ? { semver_range: ref.semver_range }
        : {}),
      ...(ref.sha256 && SHA256_RE.test(ref.sha256)
        ? { sha256: ref.sha256 }
        : {}),
      skill_slug: slug,
    });
  }

  const sanitizedChecks: LingerPackSampleCheck[] = (input.sampleChecks ?? [])
    .slice(0, LINGERPACK_MAX_SAMPLE_CHECKS)
    .map((chk) => ({
      expected_contains: chk.expected_contains
        .slice(0, 8)
        .map((item) => clean(item).slice(0, 200))
        .filter((item) => item.length > 0),
      ...(chk.forbidden_contains?.length
        ? {
            forbidden_contains: chk.forbidden_contains
              .slice(0, 8)
              .map((item) => clean(item).slice(0, 200))
              .filter((item) => item.length > 0),
          }
        : {}),
      input: clean(chk.input).slice(0, 2048),
      name: clean(chk.name).slice(0, 80) || "check",
    }))
    .filter((chk) => chk.input.length > 0);

  const trimmedRules = input.rulesInstructions?.trim();
  const rulesTemplate: LingerPackRulesTemplate | undefined = trimmedRules
    ? {
        airgap_only: input.rulesAirgapOnly === true,
        debounce_sec: 3,
        enabled: false,
        instructions: clean(trimmedRules).slice(0, 16384),
        move_to_processed: true,
      }
    : undefined;

  const cleanPrompt =
    clean(input.systemPrompt).trim() || "Follow user instructions carefully.";
  const cleanModelHint = input.modelHint?.trim()
    ? clean(input.modelHint.trim()).slice(0, 120)
    : undefined;

  const draftPack: LingerPackV1 = {
    author_label: clean(input.authorLabel).slice(0, 80) || "workspace-author",
    description: clean(input.description).slice(0, 1000),
    exported_at: input.nowIso ?? new Date().toISOString(),
    fill_in_templates: sanitizedTemplates,
    name: clean(input.name).slice(0, 120) || "Playbook Blueprint",
    pack_id: normalizePackId(input.packId || input.name),
    persona: {
      display_name:
        clean(input.displayName).slice(0, 120) || "Specialist Agent",
      ...(cleanModelHint ? { model_hint: cleanModelHint } : {}),
      role_summary: clean(input.roleSummary).slice(0, 500),
      system_prompt: cleanPrompt,
    },
    ...(rulesTemplate ? { rules_template: rulesTemplate } : {}),
    sample_checks: sanitizedChecks,
    schema_version: LINGERPACK_SCHEMA_VERSION,
    skill_refs: sanitizedSkills,
    verification_seal: {
      // Offline export never executes sample checks; keep passed strictly 0
      // so exported packs never claim an unverified rehearsal seal.
      passed: 0,
      redacted_fields_count: redactedFieldsCount,
      total: sanitizedChecks.length,
      zero_secrets_verified: false,
    },
  };

  const preJson = JSON.stringify(draftPack, null, 2);
  const residualFindings = scanLingerPackSecrets(draftPack, preJson);
  const zeroSecretsVerified = residualFindings.length === 0;
  const finalPack: LingerPackV1 = {
    ...draftPack,
    verification_seal: {
      ...draftPack.verification_seal,
      zero_secrets_verified: zeroSecretsVerified,
    },
  };
  const jsonText = JSON.stringify(finalPack, null, 2);
  const finalCheck = inspectLingerPackJson(jsonText);

  return {
    jsonText,
    ok: zeroSecretsVerified && finalCheck.ok && finalCheck.safeToImport,
    pack: finalPack,
    redactionSummary: {
      categories: Array.from(categoriesHit).sort(),
      redactedFieldsCount,
      totalRedactions,
    },
    residualFindings,
  };
}
