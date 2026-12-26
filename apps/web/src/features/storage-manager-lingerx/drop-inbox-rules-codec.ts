import { isMap, isScalar, parseDocument } from "yaml";

export type DropInboxAutoOcrMode = "local" | "off";
export type DropInboxOutputFormat = "markdown" | "json" | "text";

export interface DropInboxRules {
  readonly enabled: boolean;
  readonly debounce_sec: number;
  readonly airgap_only: boolean;
  readonly auto_ocr: DropInboxAutoOcrMode;
  readonly output_format: DropInboxOutputFormat;
  readonly max_budget_usd: number;
  readonly move_to_processed: boolean;
  readonly instructions: string;
}

export const DEFAULT_DROP_INBOX_DEBOUNCE_SEC = 3;
export const MIN_DROP_INBOX_DEBOUNCE_SEC = 1;
export const MAX_DROP_INBOX_DEBOUNCE_SEC = 300;
export const MAX_DROP_INBOX_BUDGET_USD = 100;
export const MAX_DROP_INBOX_RULES_BYTES = 128 * 1024;

export const DEFAULT_DROP_INBOX_RULES: DropInboxRules = {
  airgap_only: false,
  auto_ocr: "local",
  debounce_sec: DEFAULT_DROP_INBOX_DEBOUNCE_SEC,
  enabled: false,
  instructions:
    "Summarize and process dropped files, then write the final deliverable into Outbox/.",
  max_budget_usd: 1,
  move_to_processed: true,
  output_format: "markdown",
};

/**
 * Clamps and validates Living Drop-Folder rules fail-closed, mirroring
 * `storagemanager.DropRules.Normalize()` on the local Computer daemon.
 */
export function normalizeDropInboxRules(
  input: Partial<DropInboxRules> | null | undefined,
): DropInboxRules {
  const raw = input ?? {};
  const rawDebounce =
    typeof raw.debounce_sec === "number" && Number.isFinite(raw.debounce_sec)
      ? Math.trunc(raw.debounce_sec)
      : DEFAULT_DROP_INBOX_DEBOUNCE_SEC;
  const debounce_sec =
    rawDebounce < MIN_DROP_INBOX_DEBOUNCE_SEC
      ? DEFAULT_DROP_INBOX_DEBOUNCE_SEC
      : Math.min(rawDebounce, MAX_DROP_INBOX_DEBOUNCE_SEC);

  const rawOcr = String(raw.auto_ocr ?? "local")
    .trim()
    .toLowerCase();
  const auto_ocr: DropInboxAutoOcrMode =
    rawOcr === "off" || rawOcr === "none" ? "off" : "local";

  const rawFormat = String(raw.output_format ?? "markdown")
    .trim()
    .toLowerCase();
  const output_format: DropInboxOutputFormat =
    rawFormat === "json" ? "json" : rawFormat === "text" ? "text" : "markdown";

  const rawBudget =
    typeof raw.max_budget_usd === "number" &&
    Number.isFinite(raw.max_budget_usd)
      ? raw.max_budget_usd
      : DEFAULT_DROP_INBOX_RULES.max_budget_usd;
  const max_budget_usd = Math.max(
    0,
    Math.min(MAX_DROP_INBOX_BUDGET_USD, rawBudget),
  );

  const instructions =
    typeof raw.instructions === "string"
      ? raw.instructions.trim()
      : DEFAULT_DROP_INBOX_RULES.instructions;

  return {
    airgap_only: raw.airgap_only === true,
    auto_ocr,
    debounce_sec,
    enabled: raw.enabled === true,
    instructions,
    max_budget_usd,
    move_to_processed:
      raw.move_to_processed === undefined
        ? DEFAULT_DROP_INBOX_RULES.move_to_processed
        : raw.move_to_processed === true,
    output_format,
  };
}

/**
 * Renders `_RULES.md` with standard YAML frontmatter directly compatible with
 * `#2000` MarkdownPreviewEditor's visual property table and the daemon parser.
 */
export function renderDropInboxRulesMarkdown(
  input: Partial<DropInboxRules> | null | undefined,
): string {
  const norm = normalizeDropInboxRules(input);
  const body = norm.instructions || DEFAULT_DROP_INBOX_RULES.instructions;
  return [
    "---",
    `enabled: ${norm.enabled}`,
    `debounce_sec: ${norm.debounce_sec}`,
    `airgap_only: ${norm.airgap_only}`,
    `auto_ocr: ${norm.auto_ocr}`,
    `output_format: ${norm.output_format}`,
    `max_budget_usd: ${norm.max_budget_usd.toFixed(2)}`,
    `move_to_processed: ${norm.move_to_processed}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

// The shared editor treats numeric properties as text and quotes edited
// decimals. Only unquote these two fields in the YAML block before saving.
export function prepareDropInboxEditorMarkdown(markdown: string): string {
  const text = markdown.replace(/\r\n/gu, "\n");
  if (!text.startsWith("---\n")) return markdown;
  const end = text.indexOf("\n---\n", 4);
  const boundary =
    end >= 0 ? end : text.endsWith("\n---") ? text.length - 4 : -1;
  if (boundary < 0) return markdown;
  const header = text.slice(0, boundary);
  const typed = header.replace(
    /^([ \t]*(?:debounce_sec|max_budget_usd):[ \t]*)"(-?(?:0|[1-9]\d*)(?:\.\d+)?)"(?=[ \t]*(?:#.*)?$)/gmu,
    "$1$2",
  );
  return typed === header ? markdown : typed + text.slice(boundary);
}

/**
 * Parses YAML frontmatter and Markdown instruction body from `Inbox/_RULES.md`.
 * Missing frontmatter keeps `enabled: false` fail-closed.
 */
export function parseDropInboxRulesMarkdown(markdown: string): {
  readonly ok: boolean;
  readonly rules: DropInboxRules;
  readonly error?:
    | "too_large"
    | "unterminated_frontmatter"
    | "invalid_frontmatter"
    | "unknown_frontmatter_key";
  readonly unknownKey?: string;
} {
  if (
    new TextEncoder().encode(markdown).byteLength > MAX_DROP_INBOX_RULES_BYTES
  ) {
    return {
      error: "too_large",
      ok: false,
      rules: DEFAULT_DROP_INBOX_RULES,
    };
  }
  const normalizedText = markdown.replace(/\r\n/gu, "\n");
  if (!normalizedText.startsWith("---\n")) {
    return {
      ok: true,
      rules: normalizeDropInboxRules({
        ...DEFAULT_DROP_INBOX_RULES,
        enabled: false,
        instructions: normalizedText.trim(),
      }),
    };
  }

  const rest = normalizedText.slice("---\n".length);
  const closeIdx = rest.indexOf("\n---\n");
  let frontmatter: string;
  let body = "";
  if (closeIdx >= 0) {
    frontmatter = rest.slice(0, closeIdx);
    body = rest.slice(closeIdx + "\n---\n".length);
  } else if (rest.endsWith("\n---")) {
    frontmatter = rest.slice(0, -"\n---".length);
  } else {
    return {
      error: "unterminated_frontmatter",
      ok: false,
      rules: DEFAULT_DROP_INBOX_RULES,
    };
  }

  const invalid = {
    error: "invalid_frontmatter",
    ok: false,
    rules: DEFAULT_DROP_INBOX_RULES,
  } as const;
  const doc = parseDocument(frontmatter);
  if (doc.errors.length || doc.warnings.length) return invalid;
  const draft = { ...DEFAULT_DROP_INBOX_RULES, instructions: body.trim() };
  if (doc.contents === null) return { ok: true, rules: draft };
  if (!isMap(doc.contents)) return invalid;
  for (const { key: field, value: scalar } of doc.contents.items) {
    if (!isScalar(field) || typeof field.value !== "string") return invalid;
    const key = field.value;
    if (!Object.hasOwn(draft, key) || key === "instructions") {
      return { ...invalid, error: "unknown_frontmatter_key", unknownKey: key };
    }
    if (!isScalar(scalar)) return invalid;
    const value = scalar.value;
    if (value === null) continue;
    const label = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (key) {
      case "enabled":
      case "airgap_only":
      case "move_to_processed":
        // Go yaml.v3 also accepts legacy boolean spellings for typed fields.
        if (typeof value === "boolean") draft[key] = value;
        else if (
          typeof value === "string" &&
          /^(?:y|Y|yes|Yes|YES|on|On|ON)$/u.test(value)
        )
          draft[key] = true;
        else if (
          typeof value === "string" &&
          /^(?:n|N|no|No|NO|off|Off|OFF)$/u.test(value)
        )
          draft[key] = false;
        else return invalid;
        break;
      case "debounce_sec":
      case "max_budget_usd":
        if (typeof value !== "number" || !Number.isFinite(value))
          return invalid;
        draft[key] = value;
        break;
      case "auto_ocr":
        draft.auto_ocr = label === "off" || label === "none" ? "off" : "local";
        break;
      case "output_format":
        draft.output_format =
          label === "json" || label === "text" ? label : "markdown";
        break;
    }
  }
  return { ok: true, rules: normalizeDropInboxRules(draft) };
}
