import { Buffer } from "node:buffer";

import type { ModelCallError } from "../runtime-model-call.js";
import type { WikiPageAuthoringReasonCode } from "./wiki-page-template.js";

/** Floor per entity page: preserves tight runaway protection on tiny new pages. */
export const BASE_BATCH_PAGE_OUTPUT_CAP_CHARS = 36_000;
/** Envelope, JSON keys, citations, reasons, and escaping margin per entity page. */
const BATCH_PAGE_JSON_OVERHEAD_CHARS = 16_000;
/** Structured JSON expansion factor relative to an existing page's effective size. */
const BATCH_EXISTING_PAGE_EXPANSION = 2.5;
/** Maximum evidence contribution per page so huge context cannot saturate small pages. */
const BATCH_EVIDENCE_CONTRIBUTION_CAP_CHARS = 48_000;
/** Additional room for candidate-correction passes resending full fixed payloads. */
const BATCH_FIX_HEADROOM_CHARS = 16_000;
/** Normal per-page cap ceiling before single-page compact escalation. */
export const MAX_BATCH_PAGE_OUTPUT_CAP_CHARS = 96_000;
/** Single adaptive cap increase applied on non-blank single-page output_limited recovery. */
const OUTPUT_LIMIT_ESCALATION_STEP_CHARS = 24_000;
/** Hard anti-runaway ceiling for a single-page write or fix step, even after escalation. */
export const HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS = 128_000;
/** Hard anti-runaway ceiling for any multi-page batch step. Stays safely below the
 * Daemon's 1 MiB stream buffer even for 3-byte UTF-8 text. */
export const HARD_BATCH_STEP_OUTPUT_CAP_CHARS = 180_000;

/** Floor and anti-runaway ceilings for meeting Session steps. */
export const BASE_MEETING_OUTPUT_CAP_CHARS = 96_000;
const MAX_MEETING_OUTPUT_CAP_CHARS = 144_000;
export const HARD_MEETING_OUTPUT_CAP_CHARS = 160_000;

/** Minimum trailing Unicode whitespace run (code points) indicating a blank-stream runaway. */
const BLANK_RUNAWAY_MIN_TRAILING_WHITESPACE = 128;
/** Consecutive Unicode whitespace run (code points) matching Daemon's modelSessionBlankRun. */
const BLANK_RUNAWAY_MIN_INTERIOR_WHITESPACE = 2048;

export const COMPACT_RECOVERY_INSTRUCTIONS = `

# Output size limit recovery

The previous attempt for this page exceeded the structured output character limit. Complete this update with minimal JSON output size:
- Emit compact JSON without extra indentation or formatting whitespace.
- On an existing page, use \`{"keep": true}\` for every summary, profile, narrative, or directions section unaffected by the new evidence or reported issues, and omit every unchanged entry in \`items\` sections.
- For sections or items you must rewrite, keep only high-signal durable facts and required citations concisely without repetition.`;

export interface BatchPageSizeInput {
  readonly currentText: string;
  readonly issueText: string;
}

export interface BatchOutputCapInput {
  readonly pages: readonly BatchPageSizeInput[];
  readonly evidenceText: string;
  readonly minOutputCapChars?: number;
}

export type WikiSkipDisposition = "deferred" | "unsettled";

export type WikiProposalRejectionCode =
  | WikiPageAuthoringReasonCode
  | "missing_pinned_fact"
  | "unexpected_target"
  | "unexpected_object_type"
  | "stage_error";

export interface PageRejectionRecord {
  readonly page: string;
  readonly codes: readonly WikiProposalRejectionCode[];
}

export interface BatchRecoveryOptions {
  readonly compactRecovery?: boolean;
  readonly minOutputCapChars?: number;
  readonly isolatedRetry?: boolean;
  readonly evidenceTokensCap?: number;
}

export interface PageSkipDiagnostic {
  readonly reason: string;
  readonly reasonCode: string;
  readonly errorKind?: ModelCallError["kind"];
  readonly disposition: WikiSkipDisposition;
  readonly outputCapChars: number;
  readonly pageChars: number;
  readonly blankRunaway?: boolean;
}

/**
 * Language-agnostic size metric: UTF-16 length floored by 0.75x UTF-8 bytes.
 * ASCII stays 1:1 while multi-byte scripts reflect higher per-character density
 * and structured JSON citation/key expansion.
 */
export function effectiveTextLength(text: string): number {
  if (!text) return 0;
  return Math.max(
    text.length,
    Math.ceil(Buffer.byteLength(text, "utf8") * 0.75),
  );
}

function normalizeOptionalMinCap(
  minOutputCapChars: number | undefined,
  bounded: number,
  hardCeiling: number,
): number {
  if (
    minOutputCapChars === undefined ||
    !Number.isFinite(minOutputCapChars) ||
    minOutputCapChars <= 0
  ) {
    return bounded;
  }
  return Math.min(hardCeiling, Math.max(bounded, Math.ceil(minOutputCapChars)));
}

function normalizeHardCeiling(
  hardCeiling: number,
  fallback: number = HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS,
): number {
  if (!Number.isFinite(hardCeiling) || hardCeiling <= 0) {
    return fallback;
  }
  return Math.max(
    1,
    Math.min(HARD_BATCH_STEP_OUTPUT_CAP_CHARS, Math.floor(hardCeiling)),
  );
}

/**
 * Computes a dynamic structured-output character cap for a Wiki batch or fix
 * step from existing page sizes, routed evidence, and reported issues, clamped
 * by strict per-page and step-wide anti-runaway ceilings.
 */
export function computeBatchOutputCapChars(input: BatchOutputCapInput): number {
  const pageCount = Math.max(1, input.pages.length);
  const evidenceShare = Math.min(
    BATCH_EVIDENCE_CONTRIBUTION_CAP_CHARS,
    Math.ceil(effectiveTextLength(input.evidenceText) / pageCount),
  );
  let total = 0;
  for (const page of input.pages) {
    const currentEffective = effectiveTextLength(page.currentText);
    const issueEffective = effectiveTextLength(page.issueText);
    const estimated =
      BATCH_PAGE_JSON_OVERHEAD_CHARS +
      Math.ceil(currentEffective * BATCH_EXISTING_PAGE_EXPANSION) +
      evidenceShare +
      (issueEffective > 0 ? BATCH_FIX_HEADROOM_CHARS + issueEffective : 0);
    total += Math.min(
      MAX_BATCH_PAGE_OUTPUT_CAP_CHARS,
      Math.max(BASE_BATCH_PAGE_OUTPUT_CAP_CHARS, estimated),
    );
  }
  const hardCeiling =
    pageCount === 1
      ? HARD_SINGLE_PAGE_OUTPUT_CAP_CHARS
      : HARD_BATCH_STEP_OUTPUT_CAP_CHARS;
  const bounded = Math.min(
    HARD_BATCH_STEP_OUTPUT_CAP_CHARS,
    Math.max(BASE_BATCH_PAGE_OUTPUT_CAP_CHARS, total),
  );
  return normalizeOptionalMinCap(input.minOutputCapChars, bounded, hardCeiling);
}

export function computeMeetingOutputCapChars(
  currentText: string,
  issueText: string,
  minOutputCapChars?: number,
): number {
  const currentEffective = effectiveTextLength(currentText);
  const issueEffective = effectiveTextLength(issueText);
  const estimated =
    BATCH_PAGE_JSON_OVERHEAD_CHARS +
    Math.ceil(currentEffective * BATCH_EXISTING_PAGE_EXPANSION) +
    (issueEffective > 0 ? BATCH_FIX_HEADROOM_CHARS + issueEffective : 0);
  const bounded = Math.min(
    MAX_MEETING_OUTPUT_CAP_CHARS,
    Math.max(BASE_MEETING_OUTPUT_CAP_CHARS, estimated),
  );
  return normalizeOptionalMinCap(
    minOutputCapChars,
    bounded,
    HARD_MEETING_OUTPUT_CAP_CHARS,
  );
}

/** One bounded adaptive cap bump for single-page compact recovery; blank runaways keep the prior cap. */
export function escalatedOutputCapChars(
  currentCap: number,
  hardCeiling: number,
  blankRunaway: boolean,
): number {
  const safeCeiling = normalizeHardCeiling(hardCeiling);
  const fallbackCap = Math.min(BASE_BATCH_PAGE_OUTPUT_CAP_CHARS, safeCeiling);
  const safeCurrent =
    Number.isFinite(currentCap) && currentCap > 0
      ? Math.min(safeCeiling, Math.ceil(currentCap))
      : fallbackCap;
  if (blankRunaway) return safeCurrent;
  return Math.min(
    safeCeiling,
    Math.max(
      safeCurrent + OUTPUT_LIMIT_ESCALATION_STEP_CHARS,
      Math.ceil(safeCurrent * 1.5),
    ),
  );
}

/**
 * Exact parity with Go's `unicode.IsSpace` / Unicode `White_Space` (25 BMP code
 * points): U+0009..U+000D, U+0020, U+0085, U+00A0, U+1680, U+2000..U+200A,
 * U+2028, U+2029, U+202F, U+205F, U+3000.
 */
export function isUnicodeSpaceCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x0020 ||
    (codePoint >= 0x0009 && codePoint <= 0x000d) ||
    codePoint === 0x0085 ||
    codePoint === 0x00a0 ||
    codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    codePoint === 0x202f ||
    codePoint === 0x205f ||
    codePoint === 0x3000
  );
}

export function isBlankRunawayOutput(output: string | undefined): boolean {
  if (!output || output.length < BLANK_RUNAWAY_MIN_TRAILING_WHITESPACE) {
    return false;
  }
  let currentRun = 0;
  for (let index = 0; index < output.length; ) {
    const codePoint = output.codePointAt(index)!;
    index += codePoint > 0xffff ? 2 : 1;
    if (isUnicodeSpaceCodePoint(codePoint)) {
      currentRun += 1;
      if (currentRun >= BLANK_RUNAWAY_MIN_INTERIOR_WHITESPACE) return true;
    } else {
      currentRun = 0;
    }
  }
  return currentRun >= BLANK_RUNAWAY_MIN_TRAILING_WHITESPACE;
}

export function summarizeRejections(
  rejections: readonly PageRejectionRecord[],
): {
  readonly rejectedReasons: readonly WikiProposalRejectionCode[];
  readonly rejectedPages: readonly string[];
  readonly rejectionCounts: Readonly<Record<string, number>>;
} {
  const counts: Record<string, number> = {};
  const pages = new Set<string>();
  for (const record of rejections) {
    if (record.page) pages.add(record.page);
    for (const code of record.codes) {
      counts[code] = (counts[code] ?? 0) + 1;
    }
  }
  const compare = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0;
  return {
    rejectedReasons: Object.keys(counts).sort(
      compare,
    ) as WikiProposalRejectionCode[],
    rejectedPages: [...pages].sort(compare),
    rejectionCounts: counts,
  };
}

export function skipReasonCodeForErrorKind(
  kind: ModelCallError["kind"],
): string {
  switch (kind) {
    case "output_limited":
      return "output_limited";
    case "timed_out":
      return "model_timed_out";
    case "invalid_output":
      return "model_invalid_output";
    case "invalid_request":
      return "prompt_too_large";
    default:
      return kind;
  }
}
