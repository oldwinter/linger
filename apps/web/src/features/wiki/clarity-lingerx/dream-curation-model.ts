import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { PersonalMomentsEdition } from "@/features/personal-pulse/queries";
import type {
  RecoverySnapshotListResponse,
  RecoverySnapshotSummary,
  RecoverySnapshotTrigger,
} from "@/features/teamhub/teamhub-vault-mirror-client";

type DreamingRule = components["schemas"]["PersonalMomentsDreamingRule"];

const VALID_RECOVERY_SNAPSHOT_TRIGGERS: ReadonlySet<RecoverySnapshotTrigger> =
  new Set<RecoverySnapshotTrigger>([
    "manual",
    "pre_soul_edit",
    "pre_memory_edit",
    "pre_profile_edit",
    "pre_style_edit",
    "pre_rules_edit",
    "pre_routines_edit",
    "pre_mcp_edit",
    "pre_look_around_edit",
    "pre_skill_change",
    "pre_agent_import",
    "pre_agent_archive",
    "pre_agent_delete",
    "pre_mirror_apply",
    "pre_rollback",
    "nightly_dreaming",
  ]);

const SECRET_TOKEN_PREFIXES = [
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "whsec_",
  "xoxb-",
  "xoxp-",
  "aiza",
] as const;

const REDACTED_MARKER = "[redacted]";

function isSkippedCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x2060 ||
    cp === 0xfeff
  );
}

function isWhitespaceCodePoint(ch: string, cp: number): boolean {
  return (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    (cp > 0x7f && cp !== 0xfeff && ch.trim() === "")
  );
}

function toAsciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function toAsciiUpperSingle(ch: string): string {
  const cp = ch.codePointAt(0);
  if (cp !== undefined && cp >= 0x61 && cp <= 0x7a) {
    return String.fromCodePoint(cp - 32);
  }
  return ch;
}

function stripLeadingPunctuation(token: string): string {
  let start = 0;
  while (start < token.length) {
    const code = token.charCodeAt(start);
    if (
      code === 0x22 || // "
      code === 0x27 || // '
      code === 0x28 || // (
      code === 0x5b || // [
      code === 0x7b || // {
      code === 0x60 // `
    ) {
      start += 1;
    } else {
      break;
    }
  }
  return start === 0 ? token : token.slice(start);
}

function looksLikeSecretPrefix(token: string): boolean {
  const cleaned = toAsciiLower(stripLeadingPunctuation(token));
  for (const prefix of SECRET_TOKEN_PREFIXES) {
    if (cleaned.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function isSecretToken(token: string, prevWasBearer: boolean): boolean {
  const cleaned = stripLeadingPunctuation(token);
  if (prevWasBearer && cleaned.length >= 8) {
    return true;
  }
  if (cleaned.length >= 12 && looksLikeSecretPrefix(cleaned)) {
    return true;
  }
  return false;
}

/**
 * Single-pass O(n) zero-regex excerpt sanitizer with strict UTF-16
 * surrogate-pair safety. Strips ASCII control characters, zero-width
 * characters, and lone surrogates; collapses whitespace; redacts obvious
 * accidental credential tokens; and truncates cleanly at `maxCodePoints`
 * code points with a Unicode ellipsis.
 */
export function sanitizeDreamExcerpt(raw: string, maxCodePoints = 96): string {
  if (typeof raw !== "string" || !raw || maxCodePoints <= 0) {
    return "";
  }

  let out = "";
  let outCount = 0;
  let token = "";
  let tokenCount = 0;
  let prevWasBearer = false;
  let truncated = false;
  let skippingLongSecret = false;

  const appendText = (text: string, textCount: number): boolean => {
    if (outCount > 0) {
      if (outCount + 1 >= maxCodePoints) {
        truncated = true;
        return false;
      }
      out += " ";
      outCount += 1;
    }

    if (outCount + textCount <= maxCodePoints) {
      out += text;
      outCount += textCount;
      return true;
    }

    for (const ch of text) {
      if (outCount >= maxCodePoints) {
        truncated = true;
        return false;
      }
      out += ch;
      outCount += 1;
    }
    truncated = true;
    return false;
  };

  const flushToken = (): boolean => {
    if (tokenCount === 0 && !skippingLongSecret) {
      return true;
    }
    const secret = skippingLongSecret || isSecretToken(token, prevWasBearer);
    const nextPrevWasBearer =
      !secret && toAsciiLower(stripLeadingPunctuation(token)) === "bearer";
    const emitted = secret ? REDACTED_MARKER : token;
    const emittedCount = secret ? REDACTED_MARKER.length : tokenCount;
    token = "";
    tokenCount = 0;
    skippingLongSecret = false;
    prevWasBearer = nextPrevWasBearer;
    return appendText(emitted, emittedCount);
  };

  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (isWhitespaceCodePoint(ch, cp)) {
      if (!flushToken()) {
        break;
      }
      continue;
    }
    if (isSkippedCodePoint(cp)) {
      continue;
    }

    if (skippingLongSecret) {
      continue;
    }

    token += ch;
    tokenCount += 1;

    // Detect oversized secret tokens early so we never buffer huge payloads.
    if (
      (prevWasBearer && tokenCount >= 8) ||
      (tokenCount >= 12 && looksLikeSecretPrefix(token))
    ) {
      skippingLongSecret = true;
      continue;
    }

    // Stop early once a non-secret token already exceeds remaining budget.
    const remaining = maxCodePoints - outCount - (outCount > 0 ? 1 : 0);
    if (tokenCount > remaining && tokenCount >= 12) {
      flushToken();
      truncated = true;
      break;
    }
  }

  if (!truncated) {
    flushToken();
  }

  return truncated ? `${out}\u2026` : out;
}

/**
 * Single-pass O(n) zero-regex Unicode-safe initials extractor. Preserves
 * non-BMP emoji code points without splitting UTF-16 surrogate pairs and
 * ignores control characters, zero-width characters, and lone surrogates.
 */
export function extractSafeUnicodeInitials(name: string): string {
  if (typeof name !== "string" || !name) {
    return "?";
  }

  let wordCount = 0;
  let inWord = false;
  let firstWordFirst = "";
  let firstWordSecond = "";
  let lastWordFirst = "";

  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (isWhitespaceCodePoint(ch, cp)) {
      inWord = false;
      continue;
    }
    if (isSkippedCodePoint(cp)) {
      continue;
    }

    if (!inWord) {
      wordCount += 1;
      inWord = true;
      if (wordCount === 1) {
        firstWordFirst = ch;
      }
      lastWordFirst = ch;
    } else if (wordCount === 1 && !firstWordSecond) {
      firstWordSecond = ch;
    }
  }

  if (wordCount === 0) {
    return "?";
  }
  if (wordCount > 1) {
    return `${toAsciiUpperSingle(firstWordFirst)}${toAsciiUpperSingle(lastWordFirst)}`;
  }
  return `${toAsciiUpperSingle(firstWordFirst)}${firstWordSecond ? toAsciiUpperSingle(firstWordSecond) : ""}`;
}

/**
 * Strictly validates a URL `?trigger=` query parameter against the generated
 * `RecoverySnapshotTrigger` enum allowlist.
 */
export function parseValidRecoveryTriggerParam(
  raw: string | null | undefined,
): RecoverySnapshotTrigger | "" {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  return VALID_RECOVERY_SNAPSHOT_TRIGGERS.has(
    trimmed as RecoverySnapshotTrigger,
  )
    ? (trimmed as RecoverySnapshotTrigger)
    : "";
}

export interface DreamCurationInput {
  readonly edition?: PersonalMomentsEdition | null;
  readonly editionError?: unknown;
  readonly editionPending?: boolean;
  readonly snapshots?: RecoverySnapshotListResponse | null;
  readonly snapshotsError?: unknown;
  readonly snapshotsPending?: boolean;
  readonly runtimeAvailable?: boolean;
}

interface DreamCurationMetrics {
  readonly activeRuleCount: number;
  readonly shadowRuleCount: number;
  readonly cluesCount: number;
  readonly nightlySnapshotCount: number;
  readonly latestSnapshotAt: string | null;
  readonly latestSnapshotAssetCount: number | null;
  readonly latestSnapshotNote: string;
  readonly partialSourceUnavailable: boolean;
  readonly editionAvailable: boolean;
  readonly snapshotsAvailable: boolean;
  readonly snapshotsUnavailable: boolean;
}

export type DreamCurationSummary =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | ({ readonly kind: "quiet_empty" } & DreamCurationMetrics)
  | ({ readonly kind: "active" } & DreamCurationMetrics);

function validSnapshots(
  response: RecoverySnapshotListResponse | null | undefined,
): RecoverySnapshotSummary[] {
  if (!response || !Array.isArray(response.items)) {
    return [];
  }
  return response.items.filter(
    (item): item is RecoverySnapshotSummary =>
      Boolean(item) && typeof item === "object" && typeof item.id === "string",
  );
}

function validDreamingRules(
  edition: PersonalMomentsEdition | null | undefined,
): DreamingRule[] {
  if (!edition || !Array.isArray(edition.dreaming_rules)) {
    return [];
  }
  return edition.dreaming_rules.filter(
    (rule): rule is DreamingRule =>
      Boolean(rule) && typeof rule === "object" && typeof rule.id === "string",
  );
}

/**
 * Pure projection from Personal Pulse Moments and Nightly Dreaming Recovery
 * Snapshots into a discriminated 4-state UI summary.
 */
export function deriveDreamCurationSummary(
  input: DreamCurationInput,
): DreamCurationSummary {
  if (input.runtimeAvailable === false) {
    return { kind: "unavailable" };
  }

  const editionOk = Boolean(input.edition) && !input.editionError;
  const snapshotsOk = Boolean(input.snapshots) && !input.snapshotsError;
  const editionFailed = Boolean(input.editionError);
  const snapshotsFailed = Boolean(input.snapshotsError);

  if (!editionOk && !snapshotsOk) {
    if (editionFailed && snapshotsFailed) {
      return { kind: "unavailable" };
    }
    if (
      input.editionPending === false &&
      input.snapshotsPending === false &&
      (editionFailed || snapshotsFailed)
    ) {
      return { kind: "unavailable" };
    }
    return { kind: "loading" };
  }

  const rules = editionOk ? validDreamingRules(input.edition) : [];
  let activeRuleCount = 0;
  let shadowRuleCount = 0;
  for (const rule of rules) {
    if (rule.status === "active") {
      activeRuleCount += 1;
    } else {
      shadowRuleCount += 1;
    }
  }

  const rawClues = editionOk ? input.edition?.clues_count : 0;
  const cluesCount =
    typeof rawClues === "number" && Number.isFinite(rawClues) && rawClues > 0
      ? Math.floor(rawClues)
      : 0;

  const snapshotItems = snapshotsOk ? validSnapshots(input.snapshots) : [];
  const totalFromServer =
    snapshotsOk &&
    typeof input.snapshots?.total_count === "number" &&
    Number.isFinite(input.snapshots.total_count) &&
    input.snapshots.total_count >= 0
      ? Math.floor(input.snapshots.total_count)
      : snapshotItems.length;
  const nightlySnapshotCount = Math.max(totalFromServer, snapshotItems.length);

  const latestSnapshot = snapshotItems[0];
  const latestSnapshotAt =
    typeof latestSnapshot?.created_at === "string" && latestSnapshot.created_at
      ? latestSnapshot.created_at
      : null;
  const latestSnapshotAssetCount =
    typeof latestSnapshot?.asset_count === "number" &&
    Number.isFinite(latestSnapshot.asset_count)
      ? Math.max(0, Math.floor(latestSnapshot.asset_count))
      : null;
  const latestSnapshotNote =
    typeof latestSnapshot?.note === "string"
      ? sanitizeDreamExcerpt(latestSnapshot.note, 96)
      : "";

  const partialSourceUnavailable =
    (editionOk && snapshotsFailed) || (snapshotsOk && editionFailed);

  const metrics: DreamCurationMetrics = {
    activeRuleCount,
    cluesCount,
    editionAvailable: editionOk,
    latestSnapshotAssetCount,
    latestSnapshotAt,
    latestSnapshotNote,
    nightlySnapshotCount,
    partialSourceUnavailable,
    shadowRuleCount,
    snapshotsAvailable: snapshotsOk,
    snapshotsUnavailable: snapshotsFailed,
  };

  const hasActivity =
    activeRuleCount > 0 ||
    shadowRuleCount > 0 ||
    cluesCount > 0 ||
    nightlySnapshotCount > 0;

  return {
    kind: hasActivity ? "active" : "quiet_empty",
    ...metrics,
  };
}
