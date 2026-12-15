import { invalidFlag } from "./input-issues.js";

const SECURE_FORM_FIELD_TYPES = new Set([
  "username",
  "password",
  "totp",
  "email",
  "phone",
  "text",
  "secret",
]);
const SECURE_FORM_FIELD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SECURE_FORM_VAULT_FIELD_RE = /^[a-z0-9_]{1,48}$/;
const SECURE_FORM_ARIA_REF_RE = /^e\d+$/;
const ALLOWED_JSON_KEYS = new Set([
  "id",
  "label",
  "field_type",
  "type",
  "required",
  "browser_ref",
  "vault_field",
  "placeholder",
]);

export interface SecureFormFieldInput {
  id: string;
  label: string;
  field_type: string;
  required: boolean;
  browser_ref?: string;
  vault_field?: string;
  placeholder?: string;
}

function splitEscapedColons(spec: string): string[] {
  const parts: string[] = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i]!;
    if (escaped) {
      if (ch === ":" || ch === "\\") {
        current += ch;
      } else {
        current += `\\${ch}`;
      }
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === ":") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (escaped) {
    current += "\\";
  }
  parts.push(current);
  return parts;
}

function validateAndBuildField(
  spec: string,
  raw: {
    id: string;
    field_type: string;
    label: string;
    required?: boolean;
    browser_ref?: string;
    vault_field?: string;
    placeholder?: string;
  },
  strictPositionalSlots: boolean,
): SecureFormFieldInput {
  const id = raw.id.trim();
  const field_type = raw.field_type.trim().toLowerCase();
  const label = raw.label.trim();
  const rawBrowserRef = raw.browser_ref;
  const rawVaultField = raw.vault_field;
  const rawPlaceholder = raw.placeholder;

  if (
    id.includes("\0") ||
    field_type.includes("\0") ||
    label.includes("\0") ||
    (rawBrowserRef && rawBrowserRef.includes("\0")) ||
    (rawVaultField && rawVaultField.includes("\0")) ||
    (rawPlaceholder && rawPlaceholder.includes("\0"))
  ) {
    throw invalidFlag(
      "--field",
      "invalid_format",
      `Invalid --field spec "${spec}": NUL bytes are not allowed.`,
    );
  }
  if (!SECURE_FORM_FIELD_ID_RE.test(id)) {
    throw invalidFlag(
      "--field",
      "invalid_format",
      `Invalid --field spec "${spec}": field id "${id}" is invalid.`,
    );
  }
  if (!SECURE_FORM_FIELD_TYPES.has(field_type)) {
    throw invalidFlag(
      "--field",
      "invalid_format",
      `Invalid --field spec "${spec}": unsupported field type "${field_type}".`,
    );
  }
  if (!label || label.length > 120) {
    throw invalidFlag(
      "--field",
      "invalid_format",
      `Invalid --field spec "${spec}": label must be 1 to 120 characters.`,
    );
  }

  let browser_ref: string | undefined;
  if (rawBrowserRef !== undefined && rawBrowserRef !== "") {
    if (strictPositionalSlots && rawBrowserRef !== rawBrowserRef.trim()) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": browser_ref has unexpected whitespace (escape colons in label with "\\:" or pass a JSON object).`,
      );
    }
    const trimmedRef = rawBrowserRef.trim();
    if (trimmedRef.length > 128) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": browser_ref exceeds 128 characters.`,
      );
    }
    if (strictPositionalSlots && /\s/.test(trimmedRef)) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": browser_ref must not contain whitespace (escape colons in label with "\\:" or pass a JSON object).`,
      );
    }
    if (trimmedRef) {
      browser_ref = trimmedRef;
    }
  }

  let vault_field: string | undefined;
  if (rawVaultField !== undefined && rawVaultField !== "") {
    if (strictPositionalSlots && rawVaultField !== rawVaultField.trim()) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": vault_field has unexpected whitespace (escape colons in label with "\\:" or pass a JSON object).`,
      );
    }
    const normalizedVault = rawVaultField.trim().toLowerCase();
    if (
      !SECURE_FORM_VAULT_FIELD_RE.test(normalizedVault) ||
      (strictPositionalSlots && SECURE_FORM_ARIA_REF_RE.test(normalizedVault))
    ) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": invalid vault_field "${rawVaultField}" (escape colons in label with "\\:" or pass a JSON object).`,
      );
    }
    vault_field = normalizedVault;
  }

  let placeholder: string | undefined;
  if (rawPlaceholder !== undefined && rawPlaceholder !== "") {
    const trimmedPlaceholder = rawPlaceholder.trim();
    if (trimmedPlaceholder.length > 160) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field spec "${spec}": placeholder exceeds 160 characters.`,
      );
    }
    if (trimmedPlaceholder) {
      placeholder = trimmedPlaceholder;
    }
  }

  return {
    id,
    label,
    field_type,
    required: raw.required ?? true,
    ...(browser_ref ? { browser_ref } : {}),
    ...(vault_field ? { vault_field } : {}),
    ...(placeholder ? { placeholder } : {}),
  };
}

export function parseSecureFormFieldSpec(spec: string): SecureFormFieldInput {
  const trimmed = spec.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field JSON spec "${spec}".`,
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field JSON spec "${spec}": expected a JSON object.`,
      );
    }
    const obj = parsed as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_JSON_KEYS.has(key)) {
        throw invalidFlag(
          "--field",
          "invalid_format",
          `Invalid --field JSON spec "${spec}": unknown property "${key}".`,
        );
      }
    }
    const id = typeof obj["id"] === "string" ? obj["id"] : "";
    const label = typeof obj["label"] === "string" ? obj["label"] : "";
    const rawType = obj["field_type"] ?? obj["type"];
    const field_type = typeof rawType === "string" ? rawType : "";
    if (obj["required"] !== undefined && typeof obj["required"] !== "boolean") {
      throw invalidFlag(
        "--field",
        "invalid_format",
        `Invalid --field JSON spec "${spec}": required must be a boolean.`,
      );
    }
    for (const key of ["browser_ref", "vault_field", "placeholder"] as const) {
      if (obj[key] !== undefined && typeof obj[key] !== "string") {
        throw invalidFlag(
          "--field",
          "invalid_format",
          `Invalid --field JSON spec "${spec}": ${key} must be a string.`,
        );
      }
    }
    return validateAndBuildField(
      spec,
      {
        id,
        field_type,
        label,
        required: obj["required"],
        browser_ref: obj["browser_ref"] as string | undefined,
        vault_field: obj["vault_field"] as string | undefined,
        placeholder: obj["placeholder"] as string | undefined,
      },
      false,
    );
  }

  const parts = splitEscapedColons(spec);
  if (parts.length < 3 || parts.length > 5) {
    throw invalidFlag(
      "--field",
      "invalid_format",
      `Invalid --field spec "${spec}". Expected id:type:label[:browser_ref[:vault_field]] (escape colons in label with "\\:" or pass a JSON object).`,
    );
  }
  return validateAndBuildField(
    spec,
    {
      id: parts[0]!,
      field_type: parts[1]!,
      label: parts[2]!,
      browser_ref: parts[3],
      vault_field: parts[4],
    },
    true,
  );
}
