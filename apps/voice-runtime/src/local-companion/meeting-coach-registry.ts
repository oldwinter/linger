import { z } from "zod";

import { hasAsciiControlChars, VoiceCompanionError } from "./loopback.js";
import {
  type CoachCard,
  type CoachCardCategory,
  type CoachChunkResult,
  type MeetingCoachEngine,
  type MeetingCoachStateSnapshot,
  type TranscriptChunkInput,
} from "./meeting-coach.js";

export const DEFAULT_MEETING_COACH_SCOPE_KEY = "default";
export const DEFAULT_MAX_MEETING_COACH_SCOPES = 32;

const SAFE_SCOPE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/u;
const FORBIDDEN_SCOPE_IDENTIFIERS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const optionalScopeFieldSchema = z.string().trim().min(1).max(128).optional();

export const meetingCoachChunkBodySchema = z.object({
  id: z.string().max(80).optional(),
  speaker: z.string().trim().min(1).max(80),
  text: z.string().trim().min(1).max(2_000),
  timestampMs: z.number().finite().nonnegative(),
  isFinal: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
  scopeKey: optionalScopeFieldSchema,
  ownerAccountId: optionalScopeFieldSchema,
  sessionId: optionalScopeFieldSchema,
});

export const meetingCoachModeBodySchema = z.object({
  quietMode: z.boolean(),
  scopeKey: optionalScopeFieldSchema,
  ownerAccountId: optionalScopeFieldSchema,
  sessionId: optionalScopeFieldSchema,
});

export const meetingCoachPinCardBodySchema = z.object({
  pinned: z.boolean(),
  scopeKey: optionalScopeFieldSchema,
  ownerAccountId: optionalScopeFieldSchema,
  sessionId: optionalScopeFieldSchema,
});

export const meetingCoachResetBodySchema = z.object({
  scopeKey: optionalScopeFieldSchema,
  ownerAccountId: optionalScopeFieldSchema,
  sessionId: optionalScopeFieldSchema,
  claimSession: z.boolean().optional(),
  releaseSession: z.boolean().optional(),
});

export interface MeetingCoachScopeContext {
  readonly scopeKey?: string;
  readonly ownerAccountId?: string;
  readonly sessionId?: string;
}

export interface MeetingCoachResetRequest extends MeetingCoachScopeContext {
  readonly claimSession?: boolean;
  readonly releaseSession?: boolean;
}

export interface MeetingCoachRegistryOptions {
  readonly defaultEngine: MeetingCoachEngine;
  readonly createEngine: (scopeKey: string) => MeetingCoachEngine;
  readonly maxScopes?: number;
  readonly hostOwnerAccountId?: string;
}

interface MeetingCoachPartition {
  readonly scopeKey: string;
  readonly engine: MeetingCoachEngine;
  ownerAccountId: string | null;
  activeSessionId: string | null;
}

export function validateMeetingCoachIdentifier(
  raw: string | undefined,
  label: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    hasAsciiControlChars(trimmed) ||
    !SAFE_SCOPE_IDENTIFIER_PATTERN.test(trimmed) ||
    FORBIDDEN_SCOPE_IDENTIFIERS.has(trimmed.toLowerCase())
  ) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: `Invalid meeting coach ${label}.`,
    });
  }
  return trimmed;
}

export function resolveMeetingCoachContext(
  query: Readonly<Record<string, string | undefined>> | undefined,
  body?: MeetingCoachScopeContext,
): {
  readonly scopeKey: string;
  readonly ownerAccountId?: string;
  readonly sessionId?: string;
} {
  const mergeField = (
    queryValue: string | undefined,
    bodyValue: string | undefined,
    label: string,
  ): string | undefined => {
    const fromQuery = validateMeetingCoachIdentifier(queryValue, label);
    const fromBody = validateMeetingCoachIdentifier(bodyValue, label);
    if (
      fromQuery !== undefined &&
      fromBody !== undefined &&
      fromQuery !== fromBody
    ) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: `Conflicting meeting coach ${label} between query and body.`,
      });
    }
    return fromBody ?? fromQuery;
  };

  return {
    scopeKey:
      mergeField(query?.scopeKey, body?.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY,
    ownerAccountId: mergeField(
      query?.ownerAccountId,
      body?.ownerAccountId,
      "ownerAccountId",
    ),
    sessionId: mergeField(query?.sessionId, body?.sessionId, "sessionId"),
  };
}

/**
 * Isolates live Meeting Coach engines across scopes (`scopeKey`) and active
 * voice sessions (`sessionId`) with a bounded LRU partition map while keeping
 * the host's default single-user read path backward compatible.
 */
export class MeetingCoachRegistry {
  readonly #defaultPartition: MeetingCoachPartition;
  readonly #createEngine: (scopeKey: string) => MeetingCoachEngine;
  readonly #maxScopes: number;
  readonly #scopedPartitions = new Map<string, MeetingCoachPartition>();

  constructor(options: MeetingCoachRegistryOptions) {
    const hostOwnerAccountId = validateMeetingCoachIdentifier(
      options.hostOwnerAccountId,
      "hostOwnerAccountId",
    );
    this.#defaultPartition = {
      scopeKey: DEFAULT_MEETING_COACH_SCOPE_KEY,
      engine: options.defaultEngine,
      ownerAccountId: hostOwnerAccountId ?? null,
      activeSessionId: null,
    };
    this.#createEngine = options.createEngine;
    this.#maxScopes = Math.max(
      1,
      Math.floor(options.maxScopes ?? DEFAULT_MAX_MEETING_COACH_SCOPES),
    );
  }

  getScopeCount(): number {
    return this.#scopedPartitions.size;
  }

  getEngineForScope(scopeKey?: string): MeetingCoachEngine | undefined {
    const resolved =
      validateMeetingCoachIdentifier(scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    return this.#peekExisting(resolved)?.engine;
  }

  getState(
    context: MeetingCoachScopeContext & {
      readonly category?: CoachCardCategory;
    } = {},
  ): MeetingCoachStateSnapshot {
    const scopeKey =
      validateMeetingCoachIdentifier(context.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    const isNonDefaultScope = scopeKey !== DEFAULT_MEETING_COACH_SCOPE_KEY;
    const ownerAccountId = validateMeetingCoachIdentifier(
      context.ownerAccountId,
      "ownerAccountId",
    );
    const sessionId = validateMeetingCoachIdentifier(
      context.sessionId,
      "sessionId",
    );
    const partition = this.#peekExisting(scopeKey);
    if (!partition) {
      return this.#emptySnapshot();
    }
    this.#assertOwner(partition, ownerAccountId, isNonDefaultScope);
    if (
      (sessionId !== undefined && partition.activeSessionId !== sessionId) ||
      (isNonDefaultScope &&
        partition.activeSessionId !== null &&
        sessionId !== partition.activeSessionId)
    ) {
      return this.#emptySnapshot();
    }
    this.#touchScope(partition);
    const snapshot = partition.engine.getState();
    if (context.category) {
      return {
        ...snapshot,
        cards: partition.engine.getCards(context.category),
      };
    }
    return snapshot;
  }

  async ingestChunk(
    chunk: TranscriptChunkInput,
    context: MeetingCoachScopeContext = {},
  ): Promise<CoachChunkResult> {
    const scopeKey =
      validateMeetingCoachIdentifier(context.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    const ownerAccountId = validateMeetingCoachIdentifier(
      context.ownerAccountId,
      "ownerAccountId",
    );
    const sessionId = validateMeetingCoachIdentifier(
      context.sessionId,
      "sessionId",
    );
    const existing = this.#peekExisting(scopeKey);
    if (existing) {
      this.#assertOwner(existing, ownerAccountId, true);
      if (existing.activeSessionId !== null) {
        if (sessionId === undefined || sessionId !== existing.activeSessionId) {
          throw new VoiceCompanionError({
            code: "conflict",
            message:
              "Meeting coach sessionId does not match the active session for this scope.",
          });
        }
      } else if (sessionId !== undefined) {
        existing.activeSessionId = sessionId;
      }
      if (existing.ownerAccountId === null && ownerAccountId !== undefined) {
        existing.ownerAccountId = ownerAccountId;
      }
      this.#touchScope(existing);
      return existing.engine.ingestChunk(chunk);
    }

    const created = this.#createPartition(
      scopeKey,
      ownerAccountId ?? null,
      sessionId ?? null,
    );
    try {
      return await created.engine.ingestChunk(chunk);
    } catch (error) {
      if (this.#scopedPartitions.get(scopeKey) === created) {
        created.engine.dispose();
        this.#scopedPartitions.delete(scopeKey);
      }
      throw error;
    }
  }

  setQuietMode(
    quietMode: boolean,
    context: MeetingCoachScopeContext = {},
  ): boolean {
    const scopeKey =
      validateMeetingCoachIdentifier(context.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    const isNonDefaultScope = scopeKey !== DEFAULT_MEETING_COACH_SCOPE_KEY;
    const ownerAccountId = validateMeetingCoachIdentifier(
      context.ownerAccountId,
      "ownerAccountId",
    );
    const sessionId = validateMeetingCoachIdentifier(
      context.sessionId,
      "sessionId",
    );
    let partition = this.#peekExisting(scopeKey);
    if (!partition) {
      if (isNonDefaultScope && ownerAccountId === undefined) {
        throw new VoiceCompanionError({
          code: "forbidden",
          message: "Meeting coach scope requires matching ownerAccountId.",
        });
      }
      partition = this.#createPartition(scopeKey, ownerAccountId ?? null, null);
    } else {
      this.#assertOwner(partition, ownerAccountId, isNonDefaultScope);
      if (isNonDefaultScope) {
        this.#assertActiveSessionMatch(partition, sessionId);
      } else {
        this.#assertSessionMatchIfPresent(partition, sessionId);
      }
      if (partition.ownerAccountId === null && ownerAccountId !== undefined) {
        partition.ownerAccountId = ownerAccountId;
      }
      this.#touchScope(partition);
    }
    return partition.engine.setQuietMode(quietMode);
  }

  setCardPinned(
    cardId: string,
    pinned: boolean,
    context: MeetingCoachScopeContext = {},
  ): CoachCard {
    const scopeKey =
      validateMeetingCoachIdentifier(context.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    const isNonDefaultScope = scopeKey !== DEFAULT_MEETING_COACH_SCOPE_KEY;
    const ownerAccountId = validateMeetingCoachIdentifier(
      context.ownerAccountId,
      "ownerAccountId",
    );
    const sessionId = validateMeetingCoachIdentifier(
      context.sessionId,
      "sessionId",
    );
    const partition = this.#peekExisting(scopeKey);
    if (!partition) {
      throw new VoiceCompanionError({
        code: "not_found",
        message: `Coach card "${cardId}" was not found.`,
        details: { card_id: cardId },
      });
    }
    this.#assertOwner(partition, ownerAccountId, isNonDefaultScope);
    if (isNonDefaultScope) {
      this.#assertActiveSessionMatch(partition, sessionId);
    } else {
      this.#assertSessionMatchIfPresent(partition, sessionId);
    }
    this.#touchScope(partition);
    return partition.engine.setCardPinned(cardId, pinned);
  }

  reset(request: MeetingCoachResetRequest = {}): MeetingCoachStateSnapshot {
    const scopeKey =
      validateMeetingCoachIdentifier(request.scopeKey, "scopeKey") ??
      DEFAULT_MEETING_COACH_SCOPE_KEY;
    const ownerAccountId = validateMeetingCoachIdentifier(
      request.ownerAccountId,
      "ownerAccountId",
    );
    const sessionId = validateMeetingCoachIdentifier(
      request.sessionId,
      "sessionId",
    );
    const claimSession = request.claimSession === true;
    const releaseSession = request.releaseSession === true;

    if (claimSession && releaseSession) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "claimSession and releaseSession cannot both be true.",
      });
    }
    if ((claimSession || releaseSession) && sessionId === undefined) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message:
          "sessionId is required when claimSession or releaseSession is true.",
      });
    }

    if (releaseSession) {
      const partition = this.#peekExisting(scopeKey);
      if (!partition) {
        throw new VoiceCompanionError({
          code: "conflict",
          message:
            "Meeting coach scope has no active session matching sessionId.",
        });
      }
      this.#assertOwner(partition, ownerAccountId, true);
      if (partition.activeSessionId !== sessionId) {
        throw new VoiceCompanionError({
          code: "conflict",
          message:
            "Meeting coach sessionId does not match the active session for this scope.",
        });
      }
      partition.engine.reset();
      partition.activeSessionId = null;
      this.#touchScope(partition);
      return partition.engine.getState();
    }

    if (claimSession) {
      const existing = this.#peekExisting(scopeKey);
      if (existing) {
        this.#assertOwner(existing, ownerAccountId, true);
        const sameVerifiedOwner =
          existing.ownerAccountId !== null &&
          ownerAccountId === existing.ownerAccountId;
        if (
          existing.activeSessionId !== null &&
          existing.activeSessionId !== sessionId &&
          !sameVerifiedOwner
        ) {
          throw new VoiceCompanionError({
            code: "conflict",
            message:
              "Meeting coach scope is currently owned by another active session.",
          });
        }
        if (existing.ownerAccountId === null && ownerAccountId !== undefined) {
          existing.ownerAccountId = ownerAccountId;
        }
        existing.activeSessionId = sessionId!;
        existing.engine.reset();
        this.#touchScope(existing);
        return existing.engine.getState();
      }
      const created = this.#createPartition(
        scopeKey,
        ownerAccountId ?? null,
        sessionId!,
      );
      created.engine.reset();
      return created.engine.getState();
    }

    if (sessionId !== undefined) {
      const existing = this.#peekExisting(scopeKey);
      if (existing) {
        this.#assertOwner(existing, ownerAccountId, true);
        if (
          existing.activeSessionId !== null &&
          existing.activeSessionId !== sessionId
        ) {
          throw new VoiceCompanionError({
            code: "conflict",
            message:
              "Meeting coach sessionId does not match the active session for this scope.",
          });
        }
        if (existing.ownerAccountId === null && ownerAccountId !== undefined) {
          existing.ownerAccountId = ownerAccountId;
        }
        if (existing.activeSessionId === null) {
          existing.activeSessionId = sessionId;
        }
        existing.engine.reset();
        this.#touchScope(existing);
        return existing.engine.getState();
      }
      const created = this.#createPartition(
        scopeKey,
        ownerAccountId ?? null,
        sessionId,
      );
      created.engine.reset();
      return created.engine.getState();
    }

    // Sessionless manual reset (e.g. authenticated host Web UI button).
    const partition = this.#peekExisting(scopeKey);
    if (!partition) {
      return this.#emptySnapshot();
    }
    const isNonDefaultScope = scopeKey !== DEFAULT_MEETING_COACH_SCOPE_KEY;
    this.#assertOwner(partition, ownerAccountId, isNonDefaultScope);
    if (isNonDefaultScope && partition.activeSessionId !== null) {
      throw new VoiceCompanionError({
        code: "conflict",
        message:
          "Meeting coach scope requires matching sessionId while a session is active.",
      });
    }
    partition.engine.reset();
    this.#touchScope(partition);
    return partition.engine.getState();
  }

  disposeAll(): void {
    this.#defaultPartition.engine.dispose();
    for (const partition of this.#scopedPartitions.values()) {
      partition.engine.dispose();
    }
    this.#scopedPartitions.clear();
  }

  #emptySnapshot(): MeetingCoachStateSnapshot {
    return {
      privacy: this.#defaultPartition.engine.getPrivacyStatus(),
      quietMode: false,
      cards: [],
      pinnedCardIds: [],
      windowChunkCount: 0,
    };
  }

  #peekExisting(scopeKey: string): MeetingCoachPartition | undefined {
    if (scopeKey === DEFAULT_MEETING_COACH_SCOPE_KEY) {
      return this.#defaultPartition;
    }
    return this.#scopedPartitions.get(scopeKey);
  }

  #touchScope(partition: MeetingCoachPartition): void {
    if (partition.scopeKey === DEFAULT_MEETING_COACH_SCOPE_KEY) {
      return;
    }
    if (this.#scopedPartitions.get(partition.scopeKey) === partition) {
      this.#scopedPartitions.delete(partition.scopeKey);
      this.#scopedPartitions.set(partition.scopeKey, partition);
    }
  }

  #evictIdleScopeIfAtCapacity(): void {
    while (this.#scopedPartitions.size >= this.#maxScopes) {
      let evictKey: string | undefined;
      for (const [candidateKey, candidate] of this.#scopedPartitions) {
        if (candidate.activeSessionId === null) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) {
        throw new VoiceCompanionError({
          code: "resource_exhausted",
          message:
            "Meeting coach active scope capacity reached; release an active session before allocating a new scope.",
          details: { max_scopes: this.#maxScopes },
        });
      }
      const evicted = this.#scopedPartitions.get(evictKey);
      evicted?.engine.dispose();
      this.#scopedPartitions.delete(evictKey);
    }
  }

  #createPartition(
    scopeKey: string,
    initialOwnerAccountId: string | null,
    initialSessionId: string | null,
  ): MeetingCoachPartition {
    this.#evictIdleScopeIfAtCapacity();
    const created: MeetingCoachPartition = {
      scopeKey,
      engine: this.#createEngine(scopeKey),
      ownerAccountId: initialOwnerAccountId,
      activeSessionId: initialSessionId,
    };
    this.#scopedPartitions.set(scopeKey, created);
    return created;
  }

  #assertOwner(
    partition: MeetingCoachPartition,
    ownerAccountId: string | undefined,
    requireWhenBound: boolean,
  ): void {
    if (partition.ownerAccountId === null) return;
    if (ownerAccountId !== undefined) {
      if (ownerAccountId !== partition.ownerAccountId) {
        throw new VoiceCompanionError({
          code: "forbidden",
          message: "Meeting coach scope belongs to a different account.",
        });
      }
      return;
    }
    if (requireWhenBound) {
      throw new VoiceCompanionError({
        code: "forbidden",
        message: "Meeting coach scope requires matching ownerAccountId.",
      });
    }
  }

  #assertActiveSessionMatch(
    partition: MeetingCoachPartition,
    sessionId: string | undefined,
  ): void {
    if (partition.activeSessionId === null) return;
    if (sessionId === undefined) {
      throw new VoiceCompanionError({
        code: "conflict",
        message:
          "Meeting coach scope requires matching sessionId while a session is active.",
      });
    }
    if (partition.activeSessionId !== sessionId) {
      throw new VoiceCompanionError({
        code: "conflict",
        message:
          "Meeting coach sessionId does not match the active session for this scope.",
      });
    }
  }

  #assertSessionMatchIfPresent(
    partition: MeetingCoachPartition,
    sessionId: string | undefined,
  ): void {
    if (
      sessionId !== undefined &&
      partition.activeSessionId !== null &&
      partition.activeSessionId !== sessionId
    ) {
      throw new VoiceCompanionError({
        code: "conflict",
        message:
          "Meeting coach sessionId does not match the active session for this scope.",
      });
    }
  }
}

export interface MeetingCoachHttpRouteDispatch<TResponse> {
  readonly method: string;
  readonly normalizedPath: string;
  readonly basePath: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  readonly registry: MeetingCoachRegistry;
  readonly parseOrThrow: <T>(schema: z.ZodType<T>, input: unknown) => T;
  readonly safeDecodePathSegment: (raw: string, maxLength?: number) => string;
  readonly jsonResponse: (status: number, body: unknown) => TResponse;
}

export async function handleMeetingCoachHttpRoute<TResponse>(
  input: MeetingCoachHttpRouteDispatch<TResponse>,
): Promise<TResponse | undefined> {
  const { method, normalizedPath, basePath, query, body, registry } = input;

  if (
    method === "GET" &&
    normalizedPath === `${basePath}/meeting-coach/state`
  ) {
    const ctx = resolveMeetingCoachContext(query);
    const rawCategory = query?.category;
    const category: CoachCardCategory | undefined =
      rawCategory === "jargon_gloss" ||
      rawCategory === "key_figure" ||
      rawCategory === "commitment_or_risk"
        ? rawCategory
        : undefined;
    return input.jsonResponse(
      200,
      registry.getState({
        ...ctx,
        ...(category ? { category } : {}),
      }),
    );
  }

  if (
    method === "POST" &&
    normalizedPath === `${basePath}/meeting-coach/chunks`
  ) {
    const parsed = input.parseOrThrow(meetingCoachChunkBodySchema, body);
    const ctx = resolveMeetingCoachContext(query, parsed);
    return input.jsonResponse(200, await registry.ingestChunk(parsed, ctx));
  }

  if (
    method === "POST" &&
    normalizedPath === `${basePath}/meeting-coach/mode`
  ) {
    const parsed = input.parseOrThrow(meetingCoachModeBodySchema, body);
    const ctx = resolveMeetingCoachContext(query, parsed);
    const quietMode = registry.setQuietMode(parsed.quietMode, ctx);
    return input.jsonResponse(200, { quietMode });
  }

  const pinMatch = new RegExp(
    `^${basePath}/meeting-coach/cards/([^/]+)/pin$`,
    "u",
  ).exec(normalizedPath);
  if (method === "POST" && pinMatch?.[1]) {
    const cardId = input.safeDecodePathSegment(pinMatch[1], 128);
    const parsed = input.parseOrThrow(meetingCoachPinCardBodySchema, body);
    const ctx = resolveMeetingCoachContext(query, parsed);
    const card = registry.setCardPinned(cardId, parsed.pinned, ctx);
    return input.jsonResponse(200, { card });
  }

  if (
    method === "POST" &&
    normalizedPath === `${basePath}/meeting-coach/reset`
  ) {
    const parsed =
      body === undefined
        ? {}
        : input.parseOrThrow(meetingCoachResetBodySchema, body);
    const ctx = resolveMeetingCoachContext(query, parsed);
    return input.jsonResponse(
      200,
      registry.reset({
        ...ctx,
        claimSession: parsed.claimSession,
        releaseSession: parsed.releaseSession,
      }),
    );
  }

  return undefined;
}
