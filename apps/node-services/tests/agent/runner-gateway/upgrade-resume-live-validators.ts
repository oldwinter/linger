const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const countLiteralOccurrences = (haystack: string, needle: string): number => {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = haystack.indexOf(needle, offset);
    if (idx < 0) break;
    count += 1;
    offset = idx + needle.length;
  }
  return count;
};

/**
 * Detects explicit Linger runtime failure codes, refusal language, or `BAD`
 * error markers that must never slip past live reply verification.
 */
export const hasLiveReplyDisqualifyingMarker = (text: string): boolean =>
  /\b(?:BAD|ERROR|FAILED|REFUSED)\b/u.test(text) ||
  /\b(?:CONTEXT_VIEW_FAILED|context_conflict|reply_undelivered|execution_failed)\b/iu.test(
    text,
  ) ||
  /\b(?:cannot\s+access|unable\s+to\s+(?:read|access|recall)|don't\s+have\s+access|do\s+not\s+have\s+access)\b/iu.test(
    text,
  );

export interface Phase1ReplyValidationResult {
  readonly ok: boolean;
  readonly tokenVerified: boolean;
  readonly reason?: string;
}

/**
 * Strictly validates the Phase 1 live reply against the exact anchored
 * single-line template:
 *   `^PHASE1_OK <phase1Token>$`
 */
export const validatePhase1LiveReply = (
  body: string,
  expected: { readonly phase1Token: string },
): Phase1ReplyValidationResult => {
  const trimmed = body.trim();
  if (!trimmed) {
    return { ok: false, tokenVerified: false, reason: "empty reply" };
  }
  if (/[\r\n]/u.test(trimmed)) {
    return {
      ok: false,
      tokenVerified: false,
      reason: "multiline reply rejected (expected single anchored line)",
    };
  }
  if (hasLiveReplyDisqualifyingMarker(trimmed)) {
    return {
      ok: false,
      tokenVerified: false,
      reason: "reply contains disqualifying BAD/error/refusal marker",
    };
  }
  const exactPattern = new RegExp(
    `^PHASE1_OK[ \\t]+${escapeRegExp(expected.phase1Token)}$`,
    "u",
  );
  if (!exactPattern.test(trimmed)) {
    return {
      ok: false,
      tokenVerified: false,
      reason: `reply did not match exact single-line template "PHASE1_OK ${expected.phase1Token}"`,
    };
  }
  if (countLiteralOccurrences(trimmed, expected.phase1Token) !== 1) {
    return {
      ok: false,
      tokenVerified: false,
      reason: "phase1Token appeared multiple times",
    };
  }
  return { ok: true, tokenVerified: true };
};

export interface Phase2ReplyValidationResult {
  readonly ok: boolean;
  readonly ackVerified: boolean;
  readonly memoryVerified: boolean;
  readonly legacyFileVerified: boolean;
  readonly reason?: string;
}

/**
 * Strictly validates the Phase 2 live reply against the exact anchored
 * single-line template and strict token order:
 *   `^PHASE2_OK <phase2AckToken> <phase1Token> <legacyFileToken>$`
 *
 * Out-of-order tokens, extra `BAD`/error/refusal text, freeform prose,
 * duplicates, or multiline output fail ALL verification flags closed.
 */
export const validatePhase2LiveReply = (
  body: string,
  expected: {
    readonly phase2AckToken: string;
    readonly phase1Token: string;
    readonly legacyFileToken: string;
  },
): Phase2ReplyValidationResult => {
  const fail = (reason: string): Phase2ReplyValidationResult => ({
    ok: false,
    ackVerified: false,
    memoryVerified: false,
    legacyFileVerified: false,
    reason,
  });

  const trimmed = body.trim();
  if (!trimmed) {
    return fail("empty reply");
  }
  if (/[\r\n]/u.test(trimmed)) {
    return fail("multiline reply rejected (expected single anchored line)");
  }
  if (hasLiveReplyDisqualifyingMarker(trimmed)) {
    return fail("reply contains disqualifying BAD/error/refusal marker");
  }

  const exactPattern = new RegExp(
    `^PHASE2_OK[ \\t]+${escapeRegExp(expected.phase2AckToken)}[ \\t]+${escapeRegExp(expected.phase1Token)}[ \\t]+${escapeRegExp(expected.legacyFileToken)}$`,
    "u",
  );
  if (!exactPattern.test(trimmed)) {
    return fail(
      `reply did not match exact single-line ordered template "PHASE2_OK ${expected.phase2AckToken} ${expected.phase1Token} ${expected.legacyFileToken}"`,
    );
  }

  const ackCount = countLiteralOccurrences(trimmed, expected.phase2AckToken);
  const memCount = countLiteralOccurrences(trimmed, expected.phase1Token);
  const legacyCount = countLiteralOccurrences(
    trimmed,
    expected.legacyFileToken,
  );
  if (ackCount !== 1 || memCount !== 1 || legacyCount !== 1) {
    return fail("expected each verification token exactly once");
  }

  const ackIdx = trimmed.indexOf(expected.phase2AckToken);
  const memIdx = trimmed.indexOf(expected.phase1Token);
  const legacyIdx = trimmed.indexOf(expected.legacyFileToken);
  if (!(ackIdx > 0 && ackIdx < memIdx && memIdx < legacyIdx)) {
    return fail("verification tokens appeared out of order");
  }

  return {
    ok: true,
    ackVerified: true,
    memoryVerified: true,
    legacyFileVerified: true,
  };
};
