import type {
  EntityCategory,
  GlossaryEntry,
  PrivacyPolicyMode,
} from "@/features/privacy-router/api";

const MAX_SCAN_CHARS = 32_000;

export type RedactionSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "masked";
      readonly category: EntityCategory;
      readonly placeholder: string;
      readonly raw: string;
      readonly blocked: boolean;
    };

export interface AirlockRedactionPreview {
  readonly policyMode: PrivacyPolicyMode;
  readonly segments: readonly RedactionSegment[];
  readonly redactedText: string;
  readonly totalMasked: number;
  readonly blockedCount: number;
  readonly entityCounts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly truncatedScan: boolean;
}

interface RawSpan {
  readonly start: number;
  readonly end: number;
  readonly category: EntityCategory;
  readonly priority: number;
}

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

const DEFAULT_STRICT_BLOCK = new Set<EntityCategory>([
  "PRIVATE_KEY",
  "API_KEY",
  "JWT",
  "BEARER_TOKEN",
  "CREDIT_CARD",
  "SSN",
  "SECRET",
]);

const DEFAULT_STANDARD_BLOCK = new Set<EntityCategory>(["PRIVATE_KEY"]);

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const EXISTING_PLACEHOLDER_PATTERN =
  /\{\{[A-Z][A-Z0-9_]{0,31}_[0-9]{1,8}\}\}/gu;
const CN_ID_WEIGHTS = [
  7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2,
] as const;
const CN_ID_CHECK_CHARS = "10X98765432";

const CREDENTIAL_FIELD_EXACT = new Set([
  "password",
  "passwd",
  "secret",
  "api_key",
  "apikey",
  "access_token",
  "auth_token",
  "refresh_token",
  "client_secret",
  "private_key",
  "database_url",
  "db_url",
  "redis_url",
]);

const CREDENTIAL_FIELD_SUFFIXES = [
  "_api_key",
  "_apikey",
  "_secret",
  "_secret_key",
  "_secret_access_key",
  "_access_key",
  "_access_token",
  "_auth_token",
  "_refresh_token",
  "_password",
  "_private_key",
] as const;

const BENIGN_ASSIGNMENT_WORDS = new Set([
  "true",
  "false",
  "null",
  "none",
  "undefined",
  "empty",
  "required",
  "optional",
]);

function isAsciiWordChar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isAsciiAlphaNum(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let allSame = true;
  for (let i = 1; i < digits.length; i += 1) {
    if (digits[i] !== digits[0]) {
      allSame = false;
      break;
    }
  }
  if (allSame) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function isValidCNResidentID(id: string): boolean {
  if (id.length !== 18) return false;
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const d = id.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    sum += d * CN_ID_WEIGHTS[i]!;
  }
  const year = Number.parseInt(id.slice(6, 10), 10);
  const month = Number.parseInt(id.slice(10, 12), 10);
  const day = Number.parseInt(id.slice(12, 14), 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return false;
  }
  const last = id[17]?.toUpperCase();
  return last === CN_ID_CHECK_CHARS[sum % 11];
}

function collectPlaceholderRanges(input: string): ByteRange[] {
  const ranges: ByteRange[] = [];
  EXISTING_PLACEHOLDER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = EXISTING_PLACEHOLDER_PATTERN.exec(input);
  while (match !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
    match = EXISTING_PLACEHOLDER_PATTERN.exec(input);
  }
  return ranges;
}

function overlapsExcluded(
  start: number,
  end: number,
  ranges: readonly ByteRange[],
): boolean {
  for (const r of ranges) {
    if (start < r.end && end > r.start) return true;
  }
  return false;
}

function scanPemPrivateKeys(input: string, out: RawSpan[]): void {
  let cursor = 0;
  while (cursor < input.length) {
    const start = input.indexOf(PEM_BEGIN, cursor);
    if (start === -1) break;
    const headerEnd = input.indexOf("-----", start + PEM_BEGIN.length);
    if (headerEnd === -1) break;
    const label = input.slice(start + PEM_BEGIN.length, headerEnd);
    if (!label.includes("PRIVATE KEY")) {
      cursor = headerEnd + 5;
      continue;
    }
    const endMarker = input.indexOf(PEM_END, headerEnd + 5);
    let end = input.length;
    if (endMarker !== -1) {
      const endClose = input.indexOf("-----", endMarker + PEM_END.length);
      if (endClose !== -1) {
        end = endClose + 5;
      }
    }
    out.push({ start, end, category: "PRIVATE_KEY", priority: 100 });
    cursor = end;
  }
}

function classifySecretAtom(atom: string): EntityCategory | null {
  const token = atom.replace(/\.+$/u, "");
  if (token.length < 15) return null;
  if (
    (token.startsWith("sk-") ||
      token.startsWith("pk-") ||
      token.startsWith("rk-")) &&
    token.length >= 19
  ) {
    return "API_KEY";
  }
  if (/^AKIA[A-Z0-9]{16}$/u.test(token)) {
    return "API_KEY";
  }
  if (/^LTAI[A-Za-z0-9]{12,24}$/u.test(token)) {
    return "API_KEY";
  }
  if (/^AKID[A-Za-z0-9]{32}$/u.test(token)) {
    return "API_KEY";
  }
  if (token.startsWith("AIza") && token.length === 39) {
    return "API_KEY";
  }
  if (token.startsWith("github_pat_") && token.length >= 24) {
    return "API_KEY";
  }
  if (/^gh[pousr]_[A-Za-z0-9_]{20,}$/u.test(token)) {
    return "API_KEY";
  }
  if (token.startsWith("glpat-") && token.length >= 26) {
    return "API_KEY";
  }
  if (/^xox[baprsaeo]-[A-Za-z0-9-]{10,}$/u.test(token) && token.length >= 15) {
    return "API_KEY";
  }
  if (
    (token.startsWith("sk_live_") || token.startsWith("rk_live_")) &&
    token.length >= 24
  ) {
    return "API_KEY";
  }
  const parts = token.split(".");
  if (
    parts.length === 3 &&
    (parts[0] ?? "").startsWith("ey") &&
    (parts[0] ?? "").length >= 12 &&
    (parts[1] ?? "").length >= 10 &&
    (parts[2] ?? "").length >= 10 &&
    /^[A-Za-z0-9_-]+$/u.test(parts[0]!) &&
    /^[A-Za-z0-9_-]+$/u.test(parts[1]!) &&
    /^[A-Za-z0-9_-]+$/u.test(parts[2]!)
  ) {
    return "JWT";
  }
  return null;
}

function isCredentialFieldName(name: string): boolean {
  const norm = name.toLowerCase().replace(/[-.]/gu, "_");
  if (CREDENTIAL_FIELD_EXACT.has(norm)) return true;
  const prefixed = `_${norm}`;
  return CREDENTIAL_FIELD_SUFFIXES.some((suffix) => prefixed.endsWith(suffix));
}

function scanRegex(
  input: string,
  pattern: RegExp,
  category: EntityCategory,
  priority: number,
  out: RawSpan[],
  predicate?: (match: RegExpExecArray) => { start: number; end: number } | null,
): void {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null = pattern.exec(input);
  while (match !== null) {
    if (predicate) {
      const range = predicate(match);
      if (range) {
        out.push({ start: range.start, end: range.end, category, priority });
      }
    } else {
      out.push({
        start: match.index,
        end: match.index + match[0].length,
        category,
        priority,
      });
    }
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
    }
    match = pattern.exec(input);
  }
}

function scanSecretAtoms(input: string, out: RawSpan[]): void {
  const tokenPattern = /[A-Za-z0-9._-]{15,256}/gu;
  let match: RegExpExecArray | null = tokenPattern.exec(input);
  while (match !== null) {
    const raw = match[0];
    const trimmed = raw.replace(/\.+$/u, "");
    const category = classifySecretAtom(trimmed);
    if (category) {
      out.push({
        start: match.index,
        end: match.index + trimmed.length,
        category,
        priority: category === "JWT" ? 88 : 92,
      });
    }
    match = tokenPattern.exec(input);
  }
}

function scanCredentialAssignments(input: string, out: RawSpan[]): void {
  const assignmentPattern =
    /(?:["'])?([A-Za-z_][A-Za-z0-9_.-]{2,48})(?:["'])?[ \t]*[:=][ \t]*(?:"([^"\r\n]{6,256})"|'([^'\r\n]{6,256})'|([^\s,;'"<>)}\]]{6,256}))/gu;
  let match: RegExpExecArray | null = assignmentPattern.exec(input);
  while (match !== null) {
    const key = match[1] ?? "";
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    if (
      isCredentialFieldName(key) &&
      val.length >= 6 &&
      !val.startsWith("{{") &&
      !val.startsWith("[REDACTED") &&
      !BENIGN_ASSIGNMENT_WORDS.has(val.toLowerCase())
    ) {
      const offset = match[0].lastIndexOf(val);
      if (offset >= 0) {
        out.push({
          start: match.index + offset,
          end: match.index + offset + val.length,
          category: "SECRET",
          priority: 85,
        });
      }
    }
    match = assignmentPattern.exec(input);
  }
}

function scanUrlUserinfoSecrets(input: string, out: RawSpan[]): void {
  const urlUserinfoPattern =
    /[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/([^\s/?#'"<>}]+:[^\s/?#'"<>}@]+)@[^\s/?#'"<>}]+/gu;
  let match: RegExpExecArray | null = urlUserinfoPattern.exec(input);
  while (match !== null) {
    const creds = match[1] ?? "";
    if (creds.length >= 3 && !creds.startsWith("{{")) {
      const offset = match[0].indexOf(creds);
      if (offset >= 0) {
        out.push({
          start: match.index + offset,
          end: match.index + offset + creds.length,
          category: "SECRET",
          priority: 89,
        });
      }
    }
    match = urlUserinfoPattern.exec(input);
  }
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  return false;
}

function scanGlossary(
  input: string,
  glossary: readonly GlossaryEntry[],
  out: RawSpan[],
): void {
  const lowerInput = input.toLowerCase();
  for (const entry of glossary) {
    const term = entry.term.trim();
    if (term.length < 2) continue;
    const haystack = entry.case_sensitive ? input : lowerInput;
    const needle = entry.case_sensitive ? term : term.toLowerCase();
    const wholeWord = entry.whole_word !== false;
    const asciiBounds =
      isAsciiWordChar(term[0] ?? "") &&
      isAsciiWordChar(term[term.length - 1] ?? "");

    let cursor = 0;
    while (cursor < haystack.length) {
      const idx = haystack.indexOf(needle, cursor);
      if (idx === -1) break;
      const end = idx + needle.length;
      if (wholeWord && asciiBounds) {
        const before = idx > 0 ? input[idx - 1]! : "";
        const after = end < input.length ? input[end]! : "";
        if (isAsciiWordChar(before) || isAsciiWordChar(after)) {
          cursor = idx + 1;
          continue;
        }
      }
      out.push({
        start: idx,
        end,
        category: entry.category,
        priority: 65,
      });
      cursor = end;
    }
  }
}

function isBlockedCategory(
  category: EntityCategory,
  mode: PrivacyPolicyMode,
  explicitBlocked?: readonly EntityCategory[],
  forceScan = false,
): boolean {
  if (mode === "off" || mode === "permissive") {
    if (!forceScan) return false;
    if (explicitBlocked && explicitBlocked.includes(category)) {
      return true;
    }
    return DEFAULT_STANDARD_BLOCK.has(category);
  }
  if (explicitBlocked && explicitBlocked.includes(category)) {
    return true;
  }
  if (mode === "strict") return DEFAULT_STRICT_BLOCK.has(category);
  if (mode === "standard") return DEFAULT_STANDARD_BLOCK.has(category);
  return false;
}

/**
 * Computes a local, zero-network Airlock redaction preview aligned with the
 * daemon's outbound detector rules (secrets, PII, Chinese mobile & resident ID,
 * internal IPs, and user glossary) and placeholder syntax (`{{CATEGORY_1}}`).
 * Results live solely in volatile memory and are never logged.
 */
export function previewAirlockRedaction(
  text: string,
  options: {
    readonly policyMode: PrivacyPolicyMode;
    readonly glossary?: readonly GlossaryEntry[];
    readonly blockCategories?: readonly EntityCategory[];
    /** When true, still scans text even if policyMode is "off" (e.g. direct pre-send guard). */
    readonly forceScan?: boolean;
  },
): AirlockRedactionPreview {
  const {
    blockCategories,
    forceScan = false,
    glossary = [],
    policyMode,
  } = options;
  if (!text || (policyMode === "off" && !forceScan)) {
    return {
      policyMode,
      segments: text ? [{ kind: "text", text }] : [],
      redactedText: text,
      totalMasked: 0,
      blockedCount: 0,
      entityCounts: {},
      truncatedScan: false,
    };
  }

  const truncatedScan = text.length > MAX_SCAN_CHARS;
  const scanned = truncatedScan ? text.slice(0, MAX_SCAN_CHARS) : text;
  const tail = truncatedScan ? text.slice(MAX_SCAN_CHARS) : "";
  const excludedRanges = collectPlaceholderRanges(scanned);

  const rawSpans: RawSpan[] = [];
  scanPemPrivateKeys(scanned, rawSpans);
  scanRegex(
    scanned,
    /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,256}=*)/giu,
    "BEARER_TOKEN",
    90,
    rawSpans,
    (match) => {
      const full = match[0];
      const token = match[1] ?? "";
      if (token.startsWith("{{")) return null;
      const offset = full.lastIndexOf(token);
      return offset >= 0
        ? {
            start: match.index + offset,
            end: match.index + offset + token.length,
          }
        : null;
    },
  );
  scanSecretAtoms(scanned, rawSpans);
  scanUrlUserinfoSecrets(scanned, rawSpans);
  scanCredentialAssignments(scanned, rawSpans);
  scanRegex(
    scanned,
    /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}\b/gu,
    "EMAIL",
    80,
    rawSpans,
  );
  scanRegex(scanned, /\b\d{3}-\d{2}-\d{4}\b/gu, "SSN", 78, rawSpans);
  scanRegex(
    scanned,
    /[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]/gu,
    "SSN",
    78,
    rawSpans,
    (match) => {
      const start = match.index;
      const end = start + match[0].length;
      if (
        start > 0 &&
        (isAsciiAlphaNum(scanned[start - 1]!) || scanned[start - 1] === "-")
      ) {
        return null;
      }
      if (
        end < scanned.length &&
        (isAsciiAlphaNum(scanned[end]!) || scanned[end] === "-")
      ) {
        return null;
      }
      return isValidCNResidentID(match[0]) ? { start, end } : null;
    },
  );
  scanRegex(
    scanned,
    /\b(?:\d[ -]?){13,19}\b/gu,
    "CREDIT_CARD",
    76,
    rawSpans,
    (match) => {
      const raw = match[0].trim();
      const digits = raw.replace(/[ -]/gu, "");
      if (!passesLuhn(digits)) return null;
      return { start: match.index, end: match.index + raw.length };
    },
  );
  scanRegex(
    scanned,
    /\b\d{1,3}(?:\.\d{1,3}){3}\b/gu,
    "INTERNAL_IP",
    72,
    rawSpans,
    (match) =>
      isPrivateIPv4(match[0])
        ? { start: match.index, end: match.index + match[0].length }
        : null,
  );
  scanRegex(
    scanned,
    /(?:\+?\d{1,3}[-.\s]?)?(?:\(\d{2,4}\)|\d{3})[-.\s]\d{3,4}[-.\s]\d{4}\b/gu,
    "PHONE",
    60,
    rawSpans,
    (match) => {
      const digits = match[0].replace(/\D/gu, "");
      if (digits.length < 10 || digits.length > 15) return null;
      return { start: match.index, end: match.index + match[0].length };
    },
  );
  // Mainland China 11-digit mobile numbers (with optional +86/86 prefix and separators).
  scanRegex(
    scanned,
    /(?:\+?86[\s.-]?)?1[3-9]\d[\s.-]?\d{4}[\s.-]?\d{4}/gu,
    "PHONE",
    60,
    rawSpans,
    (match) => {
      const start = match.index;
      const end = start + match[0].length;
      if (
        start > 0 &&
        (isAsciiAlphaNum(scanned[start - 1]!) || scanned[start - 1] === "-")
      ) {
        return null;
      }
      if (
        start >= 2 &&
        scanned[start - 1] === "." &&
        isAsciiAlphaNum(scanned[start - 2]!)
      ) {
        return null;
      }
      if (start > 0 && scanned[start - 1] === "+" && match[0][0] !== "+") {
        return null;
      }
      if (
        end < scanned.length &&
        (isAsciiAlphaNum(scanned[end]!) || scanned[end] === "-")
      ) {
        return null;
      }
      if (
        end + 1 < scanned.length &&
        scanned[end] === "." &&
        isAsciiAlphaNum(scanned[end + 1]!)
      ) {
        return null;
      }
      const digits = match[0].replace(/\D/gu, "");
      if (digits.length < 11 || digits.length > 13) return null;
      return { start, end };
    },
  );
  if (glossary.length > 0) {
    scanGlossary(scanned, glossary, rawSpans);
  }

  const nonPlaceholderSpans =
    excludedRanges.length > 0
      ? rawSpans.filter(
          (span) => !overlapsExcluded(span.start, span.end, excludedRanges),
        )
      : rawSpans;

  if (nonPlaceholderSpans.length === 0) {
    return {
      policyMode,
      segments: [{ kind: "text", text }],
      redactedText: text,
      totalMasked: 0,
      blockedCount: 0,
      entityCounts: {},
      truncatedScan,
    };
  }

  nonPlaceholderSpans.sort(
    (a, b) =>
      a.start - b.start ||
      b.priority - a.priority ||
      b.end - b.start - (a.end - a.start),
  );

  const selected: RawSpan[] = [];
  let lastEnd = 0;
  for (const span of nonPlaceholderSpans) {
    if (span.start < lastEnd || span.end <= span.start) continue;
    selected.push(span);
    lastEnd = span.end;
  }

  const placeholderByKey = new Map<string, string>();
  const counterByCategory: Partial<Record<EntityCategory, number>> = {};
  const entityCounts: Partial<Record<EntityCategory, number>> = {};
  const segments: RedactionSegment[] = [];
  let redacted = "";
  let cursor = 0;
  let blockedCount = 0;

  for (const span of selected) {
    if (span.start > cursor) {
      const chunk = scanned.slice(cursor, span.start);
      segments.push({ kind: "text", text: chunk });
      redacted += chunk;
    }
    const raw = scanned.slice(span.start, span.end);
    const key = `${span.category}\0${raw}`;
    let placeholder = placeholderByKey.get(key);
    if (!placeholder) {
      const nextIndex = (counterByCategory[span.category] ?? 0) + 1;
      counterByCategory[span.category] = nextIndex;
      placeholder = `{{${span.category}_${String(nextIndex)}}}`;
      placeholderByKey.set(key, placeholder);
    }
    entityCounts[span.category] = (entityCounts[span.category] ?? 0) + 1;
    const blocked = isBlockedCategory(
      span.category,
      policyMode,
      blockCategories,
      forceScan,
    );
    if (blocked) blockedCount += 1;
    segments.push({
      kind: "masked",
      category: span.category,
      placeholder,
      raw,
      blocked,
    });
    redacted += placeholder;
    cursor = span.end;
  }

  if (cursor < scanned.length) {
    const rest = scanned.slice(cursor);
    segments.push({ kind: "text", text: rest });
    redacted += rest;
  }
  if (tail) {
    segments.push({ kind: "text", text: tail });
    redacted += tail;
  }

  return {
    policyMode,
    segments,
    redactedText: redacted,
    totalMasked: selected.length,
    blockedCount,
    entityCounts,
    truncatedScan,
  };
}
