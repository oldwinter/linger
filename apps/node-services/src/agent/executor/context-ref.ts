import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import type { AgentId } from "./types.js";

export type TaskId = string;
export type DocumentId = string;
export type TaskSkill = Readonly<
  components["schemas"]["AgentRuntimeTaskSkill"]
>;
export type TaskThinkingEffort =
  components["schemas"]["TaskSkillThinkingEffort"];

export interface MetaExecutionContextRef {
  readonly kind: "meta";
  readonly agentId: AgentId;
  readonly roomId: string;
}

export interface AlterEgoExecutionContextRef {
  readonly kind: "alter_ego";
  readonly agentId: AgentId;
  readonly taskId: TaskId;
}

export interface DocumentExecutionContextRef {
  readonly kind: "document";
  readonly agentId: AgentId;
  readonly documentId: DocumentId;
}

export type ExecutionContextRef =
  | MetaExecutionContextRef
  | AlterEgoExecutionContextRef
  | DocumentExecutionContextRef;

declare const executionContextKeyBrand: unique symbol;

export type ExecutionContextKey = string & {
  readonly [executionContextKeyBrand]: true;
};

export function assertExecutionContextRef(
  value: unknown,
): asserts value is ExecutionContextRef {
  if (!isPlainRecord(value)) {
    throw new TypeError("ExecutionContextRef must be an object");
  }
  if (value.kind === "meta") {
    assertExactKeys(
      value,
      ["kind", "agentId", "roomId"],
      "meta ExecutionContextRef",
    );
    assertNonEmptyId(value.agentId, "ExecutionContextRef.agentId");
    assertNonEmptyId(value.roomId, "ExecutionContextRef.roomId");
    return;
  }
  if (value.kind === "alter_ego") {
    assertExactKeys(
      value,
      ["kind", "agentId", "taskId"],
      "alter_ego ExecutionContextRef",
    );
    assertNonEmptyId(value.agentId, "ExecutionContextRef.agentId");
    assertNonEmptyId(value.taskId, "ExecutionContextRef.taskId");
    return;
  }
  if (value.kind === "document") {
    assertExactKeys(
      value,
      ["kind", "agentId", "documentId"],
      "document ExecutionContextRef",
    );
    assertNonEmptyId(value.agentId, "ExecutionContextRef.agentId");
    assertNonEmptyId(value.documentId, "ExecutionContextRef.documentId");
    return;
  }
  throw new TypeError(
    'ExecutionContextRef.kind must be "meta", "alter_ego", or "document"',
  );
}

export const encodeExecutionContextRef = (
  ref: ExecutionContextRef,
): ExecutionContextKey => {
  assertExecutionContextRef(ref);
  return JSON.stringify(
    ref.kind === "meta"
      ? ["meta", ref.agentId, "room", ref.roomId]
      : ref.kind === "alter_ego"
        ? ["alter_ego", ref.agentId, ref.taskId]
        : ["document", ref.agentId, ref.documentId],
  ) as ExecutionContextKey;
};

export const decodeExecutionContextKey = (
  key: string,
): Readonly<ExecutionContextRef> => {
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError("ExecutionContextKey must be a non-empty string");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(key) as unknown;
  } catch (error) {
    throw new TypeError("ExecutionContextKey must be valid JSON", {
      cause: error,
    });
  }

  let ref: ExecutionContextRef;
  if (
    Array.isArray(decoded) &&
    decoded.length === 4 &&
    decoded[0] === "meta" &&
    decoded[2] === "room"
  ) {
    assertNonEmptyId(decoded[1], "ExecutionContextKey agentId");
    assertNonEmptyId(decoded[3], "ExecutionContextKey roomId");
    ref = { kind: "meta", agentId: decoded[1], roomId: decoded[3] };
  } else if (
    Array.isArray(decoded) &&
    decoded.length === 3 &&
    decoded[0] === "alter_ego"
  ) {
    assertNonEmptyId(decoded[1], "ExecutionContextKey agentId");
    assertNonEmptyId(decoded[2], "ExecutionContextKey taskId");
    ref = {
      kind: "alter_ego",
      agentId: decoded[1],
      taskId: decoded[2],
    };
  } else if (
    Array.isArray(decoded) &&
    decoded.length === 3 &&
    decoded[0] === "document"
  ) {
    assertNonEmptyId(decoded[1], "ExecutionContextKey agentId");
    assertNonEmptyId(decoded[2], "ExecutionContextKey documentId");
    ref = {
      kind: "document",
      agentId: decoded[1],
      documentId: decoded[2],
    };
  } else {
    throw new TypeError("ExecutionContextKey has an unsupported shape");
  }

  if (encodeExecutionContextRef(ref) !== key) {
    throw new TypeError("ExecutionContextKey is not canonical");
  }
  return Object.freeze(ref);
};

function assertNonEmptyId(
  value: unknown,
  field: string,
): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
}

const assertExactKeys = (
  value: Record<string, unknown>,
  expected: readonly string[],
  field: string,
): void => {
  const allowed = new Set(expected);
  const unknownKey = Object.keys(value).find((key) => !allowed.has(key));
  if (unknownKey !== undefined) {
    throw new TypeError(`${field}.${unknownKey} is not supported`);
  }
  const missingKey = expected.find((key) => !Object.hasOwn(value, key));
  if (missingKey !== undefined) {
    throw new TypeError(`${field}.${missingKey} is required`);
  }
};

// A plain object only: unlike service-kit isRecord, class instances are refused.
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
};

export type ContextTargetResidency = "active" | "suspended";
export type MetaRoomKind = "direct" | "collaboration";
export type MetaRoomChannel =
  | "imessage"
  | "wechat"
  | "telegram"
  | "discord"
  | "slack"
  | "dingtalk"
  | "matrix"
  | "mattermost";

export const META_ROOM_CHANNELS: ReadonlySet<MetaRoomChannel> = new Set([
  "imessage",
  "wechat",
  "telegram",
  "discord",
  "slack",
  "dingtalk",

  "matrix",
  "mattermost",
]);

export function isMetaRoomChannel(value: unknown): value is MetaRoomChannel {
  return (
    typeof value === "string" &&
    META_ROOM_CHANNELS.has(value as MetaRoomChannel)
  );
}

/**
 * TeamHub-trusted identity of the shared Task directory a Context reads
 * (Room Meta) or writes (alter_ego of a Meta-coordinated Task).
 */
export type SharedTaskScope =
  | {
      readonly version: 1;
      readonly tenantId: string;
      readonly agentId: string;
      readonly originRoomId: string;
      readonly role: "meta";
    }
  | {
      readonly version: 1;
      readonly tenantId: string;
      readonly agentId: string;
      readonly originRoomId: string;
      readonly role: "alter_ego";
      readonly taskId: string;
    };

export interface ContextCompactionState {
  readonly succeededRuns: number;
  readonly periodStartedAtMs?: number;
  readonly lastRunAtMs?: number;
  readonly noticePending: boolean;
  readonly noticeMessageId?: string;
}

export interface TaskWorktreeSpec {
  readonly enabled: boolean;
  readonly baseBranch?: string;
}

export interface ExecutionContextRecord {
  readonly ref: ExecutionContextRef;
  readonly roomKind?: MetaRoomKind;
  readonly sideChatOfRoomId?: string;
  readonly forkedFromMessageId?: string;
  readonly roomChannel?: MetaRoomChannel;
  readonly taskSkills?: readonly TaskSkill[];
  readonly taskThinkingEffort?: TaskThinkingEffort;
  readonly taskWorktree?: TaskWorktreeSpec;
  readonly reasoningEffortOverride?: string;
  readonly sharedTaskScope?: SharedTaskScope;
  readonly targetResidency: ContextTargetResidency;
  readonly terminalReason?: "room_deleted" | "context_deleted";
  readonly compactionState?: ContextCompactionState;
}

export interface EnsureExecutionContextResult {
  readonly created: boolean;
  readonly record: ExecutionContextRecord;
}

export interface SetTargetResidencyOptions {
  /**
   * Aborts the residency write before sending the remote CAS mutation when
   * foreground input arrives during the async read/write window.
   */
  readonly shouldAbort?: () => boolean;
  /**
   * Pins the CAS `expected_revision` to a previously observed state_revision
   * (e.g. from background preparation), returning `"aborted"` on 409 conflict
   * instead of re-reading and overwriting concurrent foreground input.
   */
  readonly expectedRevision?: string;
  /**
   * Invoked synchronously with the exact `state_revision` returned by the
   * store's CAS write receipt when this caller genuinely owned the mutation
   * (no concurrent input advanced `next_input_sequence` and no conflict-reread
   * adopted an already-active row).
   */
  readonly onUpdatedRevision?: (revision: string) => void;
  /**
   * Invoked when an `"active"` residency update succeeded via TeamHub's
   * idempotent `rev+1` path after a concurrent input advanced
   * `next_input_sequence`, or via 409 conflict-reread adopting an existing
   * `"active"` row. Callers (such as background preparation) must treat the
   * row as owned by concurrent input and must not roll it back to `suspended`.
   */
  readonly onOwnershipNotAcquired?: () => void;
  /**
   * Authoritative TeamHub `next_input_sequence` upper bound for conditional
   * `"suspended"` transitions (e.g. retry-exhaustion suspend). After the
   * pre-write `get(ref)` read completes and before sending `setContextResidency`,
   * if the server's `next_input_sequence` exceeds this bound (or CAS returns
   * 409), return `"aborted"` so a stale suspend never overwrites newer input.
   */
  readonly maxInputSequence?: string;
  /**
   * Optional async pre-write barrier invoked AFTER the pre-write `get(ref)`
   * read completes and strictly BEFORE sending `setContextResidency`. Return
   * `false` to abort the mutation (e.g. when `getWorkState` observes newly
   * arrived ordinary Inbox work that does not advance `next_input_sequence`).
   */
  readonly beforeWrite?: (signal?: AbortSignal) => Promise<boolean>;
  /**
   * Invoked synchronously as soon as the remote residency CAS mutation returns
   * `"updated"`, even if a concurrent wake makes `shouldAbort()` true while
   * the HTTP write was in flight (so callers know TeamHub committed the write
   * and must compensate instead of assuming a pre-write abort).
   */
  readonly onPersisted?: () => void;
  /** Cancels in-flight residency reads/writes (e.g. on registry close). */
  readonly signal?: AbortSignal;
}

export interface ExecutionContextStore {
  ensure(
    ref: ExecutionContextRef,
    initialTargetResidency?: ContextTargetResidency,
  ): Promise<EnsureExecutionContextResult>;
  get(
    ref: ExecutionContextRef,
    signal?: AbortSignal,
  ): Promise<ExecutionContextRecord | null>;
  list(): Promise<readonly ExecutionContextRecord[]>;
  listByAgent(agentId: string): Promise<readonly ExecutionContextRecord[]>;
  setTargetResidency(
    ref: ExecutionContextRef,
    targetResidency: ContextTargetResidency,
  ): Promise<"updated" | "not_found">;
  setTargetResidency(
    ref: ExecutionContextRef,
    targetResidency: ContextTargetResidency,
    options?: SetTargetResidencyOptions,
  ): Promise<"updated" | "not_found" | "aborted">;
  /**
   * Last authoritative TeamHub `next_input_sequence` observed for `ref`
   * alongside the store's monotonic observation counter.
   */
  observedInputSequence?(ref: ExecutionContextRef):
    | {
        readonly nextInputSequence: string;
        readonly observationSeq: number;
      }
    | undefined;
  remove(ref: ExecutionContextRef): Promise<"removed" | "not_found">;
  removeByAgent(agentId: string): Promise<number>;
  evictByAgent?(agentId: string): Promise<number>;
  subscribe?(
    listener: (record: Readonly<ExecutionContextRecord>) => void,
  ): () => void;
  /**
   * The record this store last observed, without a read. A store that
   * publishes through subscribe() keeps it current with every notification.
   */
  cached?(ref: ExecutionContextRef): Readonly<ExecutionContextRecord> | null;
  /**
   * Notifies lifecycle owners when this process stops holding a Context or
   * TeamHub rebinds it to a new Room membership; what was prepared for it
   * must stop.
   */
  subscribeUnbind?(
    listener: (ref: Readonly<ExecutionContextRef>) => void,
  ): () => void;
  /** Re-binds an existing Context to this process without creating it. */
  bind?(ref: ExecutionContextRef): Promise<ExecutionContextRecord | null>;
  /** Stops holding a suspended Context; queued work binds it again. */
  releaseIfIdle?(ref: ExecutionContextRef): Promise<boolean>;
  /**
   * Binds a lifecycle abort signal (e.g. ExecutorRegistry's closeAbort) so
   * residency reads and writes cancel promptly on shutdown without changing
   * per-call options passed to test doubles.
   */
  bindAbortSignal?(signal: AbortSignal): void;
  close(): Promise<void>;
}

export interface TaskExecutionOverrides {
  readonly taskThinkingEffort?: TaskThinkingEffort;
  readonly taskWorktree?: TaskWorktreeSpec;
}

export const optionalTaskExecutionFields = (
  source: TaskExecutionOverrides,
): TaskExecutionOverrides => ({
  ...(source.taskThinkingEffort === undefined
    ? {}
    : { taskThinkingEffort: source.taskThinkingEffort }),
  ...(source.taskWorktree === undefined
    ? {}
    : { taskWorktree: source.taskWorktree }),
});

export const optionalActivationTaskFields = (source: {
  readonly taskThinkingEffort?: TaskThinkingEffort;
  readonly taskWorktree?: TaskWorktreeSpec;
  readonly sharedTaskScope?: SharedTaskScope;
}): TaskExecutionOverrides & {
  readonly sharedTaskScope?: SharedTaskScope;
} => ({
  ...optionalTaskExecutionFields(source),
  ...(source.sharedTaskScope
    ? { sharedTaskScope: source.sharedTaskScope }
    : {}),
});

export const freezeOptionalWorktreeSummary = <T extends object>(
  summary: T | undefined,
): { readonly worktreeSummary?: Readonly<T> } =>
  summary === undefined
    ? {}
    : { worktreeSummary: Object.freeze({ ...summary }) };
