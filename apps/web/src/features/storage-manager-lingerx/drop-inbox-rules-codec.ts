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
      ? Math.round(raw.debounce_sec)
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
    Math.min(MAX_DROP_INBOX_BUDGET_USD, Math.round(rawBudget * 100) / 100),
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

function parseYamlBoolean(value: string, fallback: boolean): boolean {
  const lower = value.trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return fallback;
}

function parseYamlNumber(value: string, fallback: number): number {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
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

  const draft: {
    enabled: boolean;
    debounce_sec: number;
    airgap_only: boolean;
    auto_ocr: DropInboxAutoOcrMode;
    output_format: DropInboxOutputFormat;
    max_budget_usd: number;
    move_to_processed: boolean;
    instructions: string;
  } = {
    ...DEFAULT_DROP_INBOX_RULES,
    instructions: body.trim(),
  };

  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const key = line.slice(0, colonIndex).trim().toLowerCase();
    const rawVal = stripQuotes(line.slice(colonIndex + 1));
    switch (key) {
      case "enabled":
        draft.enabled = parseYamlBoolean(rawVal, false);
        break;
      case "debounce_sec":
        draft.debounce_sec = parseYamlNumber(
          rawVal,
          DEFAULT_DROP_INBOX_DEBOUNCE_SEC,
        );
        break;
      case "airgap_only":
        draft.airgap_only = parseYamlBoolean(rawVal, false);
        break;
      case "auto_ocr":
        draft.auto_ocr =
          rawVal.toLowerCase() === "off" || rawVal.toLowerCase() === "none"
            ? "off"
            : "local";
        break;
      case "output_format":
        draft.output_format =
          rawVal.toLowerCase() === "json"
            ? "json"
            : rawVal.toLowerCase() === "text"
              ? "text"
              : "markdown";
        break;
      case "max_budget_usd":
        draft.max_budget_usd = parseYamlNumber(
          rawVal,
          DEFAULT_DROP_INBOX_RULES.max_budget_usd,
        );
        break;
      case "move_to_processed":
        draft.move_to_processed = parseYamlBoolean(
          rawVal,
          DEFAULT_DROP_INBOX_RULES.move_to_processed,
        );
        break;
      default:
        return {
          error: "unknown_frontmatter_key",
          ok: false,
          rules: DEFAULT_DROP_INBOX_RULES,
          unknownKey: key,
        };
    }
  }

  return {
    ok: true,
    rules: normalizeDropInboxRules(draft),
  };
}
