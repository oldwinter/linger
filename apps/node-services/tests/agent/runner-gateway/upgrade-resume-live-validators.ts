import path from "node:path";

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

export interface LiveRoomReplySnapshot {
  readonly id: string;
  readonly body: string;
}

export interface LiveRoomMessageSnapshot {
  readonly id: string;
  readonly author_actor_id: string;
  readonly body: string;
}

/**
 * Filters persisted TeamHub Room messages authored by the agent's `actorId`
 * (NOT `agentId` / `agent_management_id`, which differs from `author_actor_id`
 * in real TeamHub records).
 */
export const selectRoomRepliesByActor = (
  messages: readonly LiveRoomMessageSnapshot[],
  actorId: string,
  excludeIds?: ReadonlySet<string>,
): readonly LiveRoomReplySnapshot[] =>
  messages
    .filter(
      (m) =>
        m.author_actor_id === actorId && (!excludeIds || !excludeIds.has(m.id)),
    )
    .map((m) => ({ id: m.id, body: m.body }));

/**
 * Strictly validates that Phase 1 produced EXACTLY 1 persisted run reply and
 * EXACTLY 1 agent message in the Room, and that this single reply matches the
 * anchored single-line Phase 1 token template. Zero or >= 2 replies (even if
 * the first matches and a second appends ERROR/BAD or repeats) fail closed.
 */
export const validatePhase1LiveReplies = (input: {
  readonly runReplyIds: readonly string[];
  readonly runReplyBodies: readonly string[];
  readonly roomAgentReplies: readonly LiveRoomReplySnapshot[];
  readonly phase1Token: string;
}): Phase1ReplyValidationResult => {
  if (input.runReplyIds.length !== 1 || input.runReplyBodies.length !== 1) {
    return {
      ok: false,
      tokenVerified: false,
      reason: `expected exactly 1 Phase 1 run reply, received ${input.runReplyIds.length}`,
    };
  }
  if (input.roomAgentReplies.length !== 1) {
    return {
      ok: false,
      tokenVerified: false,
      reason: `expected exactly 1 Phase 1 room agent reply, received ${input.roomAgentReplies.length}`,
    };
  }
  const [runReplyId] = input.runReplyIds;
  const [runReplyBody] = input.runReplyBodies;
  const [roomReply] = input.roomAgentReplies;
  if (!runReplyId || runReplyBody === undefined || !roomReply) {
    return {
      ok: false,
      tokenVerified: false,
      reason: "Phase 1 reply payload missing",
    };
  }
  if (roomReply.id !== runReplyId) {
    return {
      ok: false,
      tokenVerified: false,
      reason: `Phase 1 room agent reply id (${roomReply.id}) did not match run reply id (${runReplyId})`,
    };
  }
  if (roomReply.body !== runReplyBody) {
    return {
      ok: false,
      tokenVerified: false,
      reason: "Phase 1 room reply body diverged from run reply body",
    };
  }
  return validatePhase1LiveReply(runReplyBody, {
    phase1Token: input.phase1Token,
  });
};

/**
 * Strictly validates that Phase 2 produced EXACTLY 1 persisted run reply and
 * EXACTLY 1 new agent message in the Room, and that this single reply matches
 * the anchored ordered Phase 2 token template. Zero or >= 2 replies fail ALL
 * verification flags closed.
 */
export const validatePhase2LiveReplies = (input: {
  readonly runReplyIds: readonly string[];
  readonly runReplyBodies: readonly string[];
  readonly roomAgentReplies: readonly LiveRoomReplySnapshot[];
  readonly phase2AckToken: string;
  readonly phase1Token: string;
  readonly legacyFileToken: string;
}): Phase2ReplyValidationResult => {
  const fail = (reason: string): Phase2ReplyValidationResult => ({
    ok: false,
    ackVerified: false,
    memoryVerified: false,
    legacyFileVerified: false,
    reason,
  });

  if (input.runReplyIds.length !== 1 || input.runReplyBodies.length !== 1) {
    return fail(
      `expected exactly 1 Phase 2 run reply, received ${input.runReplyIds.length}`,
    );
  }
  if (input.roomAgentReplies.length !== 1) {
    return fail(
      `expected exactly 1 Phase 2 room agent reply, received ${input.roomAgentReplies.length}`,
    );
  }
  const [runReplyId] = input.runReplyIds;
  const [runReplyBody] = input.runReplyBodies;
  const [roomReply] = input.roomAgentReplies;
  if (!runReplyId || runReplyBody === undefined || !roomReply) {
    return fail("Phase 2 reply payload missing");
  }
  if (roomReply.id !== runReplyId) {
    return fail(
      `Phase 2 room agent reply id (${roomReply.id}) did not match run reply id (${runReplyId})`,
    );
  }
  if (roomReply.body !== runReplyBody) {
    return fail("Phase 2 room reply body diverged from run reply body");
  }
  return validatePhase2LiveReply(runReplyBody, {
    phase2AckToken: input.phase2AckToken,
    phase1Token: input.phase1Token,
    legacyFileToken: input.legacyFileToken,
  });
};

export type LiveRuntimeType = "antigravity" | "codex";

/**
 * Builds the minimal per-runtime environment for a live daemon subprocess.
 * Strictly isolates API keys by runtime role (P1-5):
 *  - `codex` receives ONLY `OPENAI_API_KEY` (never `GEMINI_API_KEY`).
 *  - `antigravity` receives ONLY `GEMINI_API_KEY` + `AGY_CLI_DISABLE_AUTO_UPDATE`
 *    (never `OPENAI_API_KEY`).
 */
export const buildLiveDaemonEnv = (params: {
  readonly runtimeType: LiveRuntimeType;
  readonly executablePath: string;
  readonly isolatedHome: string;
  readonly runDir: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv => {
  const baseEnv = params.baseEnv ?? process.env;
  return {
    PATH: [
      path.dirname(params.executablePath),
      path.dirname(process.execPath),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].join(path.delimiter),
    HOME: params.isolatedHome,
    TMPDIR: params.runDir,
    ...(baseEnv.USER ? { USER: baseEnv.USER } : {}),
    ...(baseEnv.LOGNAME ? { LOGNAME: baseEnv.LOGNAME } : {}),
    LINGER_CLI_NODE_PATH: process.execPath,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    ...(baseEnv.HTTP_PROXY ? { HTTP_PROXY: baseEnv.HTTP_PROXY } : {}),
    ...(baseEnv.HTTPS_PROXY ? { HTTPS_PROXY: baseEnv.HTTPS_PROXY } : {}),
    ...(baseEnv.ALL_PROXY ? { ALL_PROXY: baseEnv.ALL_PROXY } : {}),
    ...(baseEnv.http_proxy ? { http_proxy: baseEnv.http_proxy } : {}),
    ...(baseEnv.https_proxy ? { https_proxy: baseEnv.https_proxy } : {}),
    ...(baseEnv.all_proxy ? { all_proxy: baseEnv.all_proxy } : {}),
    ...(params.runtimeType === "codex" && baseEnv.OPENAI_API_KEY
      ? { OPENAI_API_KEY: baseEnv.OPENAI_API_KEY }
      : {}),
    ...(params.runtimeType === "antigravity"
      ? {
          AGY_CLI_DISABLE_AUTO_UPDATE: "1",
          ...(baseEnv.GEMINI_API_KEY
            ? { GEMINI_API_KEY: baseEnv.GEMINI_API_KEY }
            : {}),
        }
      : {}),
  };
};
