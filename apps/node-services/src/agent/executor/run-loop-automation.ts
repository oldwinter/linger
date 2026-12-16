import { randomUUID } from "node:crypto";
import {
  RuntimeExecutionError,
  type AgentInput,
  type PreviousRuntimeSession,
  type RuntimeSession,
} from "./provider.js";
import type { SessionRecoveryReason } from "./context-runtime-state.js";
import type { NonEmptyReadonlyArray } from "./types.js";

export type AutomationResultsToMode =
  | "room"
  | "thread"
  | "none"
  | "external_channel"
  | "linear_issue"
  | undefined;

export interface AutomationSessionState {
  readonly freshSession: boolean;
  readonly ephemeralSession?: RuntimeSession;
  readonly resultsToMode: AutomationResultsToMode;
}

export function buildFreshEphemeralSession(
  baseSession: RuntimeSession,
): RuntimeSession {
  if (typeof baseSession === "object" && baseSession !== null) {
    const candidate = baseSession as {
      readonly provider?: unknown;
      readonly sessionId?: unknown;
      readonly threadId?: unknown;
    };
    if (
      typeof candidate.provider === "string" &&
      candidate.provider.trim().length > 0 &&
      typeof candidate.sessionId === "string"
    ) {
      return {
        provider: candidate.provider,
        sessionId: randomUUID(),
        lingerMaterialized: false,
      };
    }
    if (typeof candidate.threadId === "string") {
      return { threadId: "" };
    }
  }
  return { threadId: "" };
}

export function resolveAutomationSessionState<TRecent>(params: {
  readonly baseSession: RuntimeSession;
  readonly awaitsFirstRun: boolean;
  readonly firstSessionRun: boolean;
  readonly continuesContext: boolean | undefined;
  readonly recentMessages: TRecent | undefined;
  readonly partialWorkInterrupted: boolean;
  readonly freshSession: boolean | undefined;
  readonly resultsToMode: AutomationResultsToMode;
}): AutomationSessionState & {
  readonly initializesRuntimeSession: boolean;
  readonly continuesContext: boolean | undefined;
  readonly recentMessages: TRecent | undefined;
  readonly startedFreshSession: boolean;
  readonly priorAttemptInterrupted: boolean;
} {
  const isFresh = params.freshSession === true;
  return {
    freshSession: isFresh,
    ephemeralSession: isFresh
      ? buildFreshEphemeralSession(params.baseSession)
      : undefined,
    resultsToMode: params.resultsToMode,
    initializesRuntimeSession: !isFresh && params.awaitsFirstRun,
    continuesContext: isFresh ? false : params.continuesContext,
    recentMessages: isFresh ? undefined : params.recentMessages,
    startedFreshSession: isFresh || params.firstSessionRun,
    priorAttemptInterrupted:
      !isFresh && params.firstSessionRun && params.partialWorkInterrupted,
  };
}

export function shouldPersistSessionReplacement(
  freshSession: boolean,
  sessionBeforeStart: string,
  currentIdentity: string,
): boolean {
  return (
    !freshSession &&
    sessionBeforeStart !== "" &&
    currentIdentity !== sessionBeforeStart
  );
}

export function shouldPersistRuntimeSession(
  freshSession: boolean,
  initializesRuntimeSession: boolean,
  sessionReplaced: boolean,
): boolean {
  return !freshSession && (initializesRuntimeSession || sessionReplaced);
}

export function activeRunSession(
  execution: AutomationSessionState,
  persistentSession: RuntimeSession,
): RuntimeSession {
  return execution.freshSession
    ? execution.ephemeralSession
    : persistentSession;
}

export function sessionToPersistOnFinish(
  execution: AutomationSessionState,
  persistentSession: RuntimeSession,
  awaitsFirstRun: boolean,
): RuntimeSession {
  if (execution.freshSession || awaitsFirstRun) return undefined;
  return persistentSession;
}

export function automationStartSpecOverrides(
  execution: AutomationSessionState,
  firstSessionRun: boolean,
  previousSession: PreviousRuntimeSession | undefined,
): {
  readonly previousSession?: PreviousRuntimeSession;
  readonly freshSession?: true;
} {
  if (execution.freshSession) return { freshSession: true };
  if (firstSessionRun && previousSession) return { previousSession };
  return {};
}

export function isSilentResultsMode(
  resultsToMode: AutomationResultsToMode,
): boolean {
  return (
    resultsToMode === "none" ||
    resultsToMode === "external_channel" ||
    resultsToMode === "linear_issue"
  );
}

export const runtimeSessionIdentity = (session: RuntimeSession): string => {
  if (typeof session !== "object" || session === null) return "";
  const candidate = session as {
    readonly threadId?: unknown;
    readonly sessionId?: unknown;
  };
  if (typeof candidate.threadId === "string" && candidate.threadId.trim()) {
    return `thread:${candidate.threadId.trim()}`;
  }
  if (typeof candidate.sessionId === "string" && candidate.sessionId.trim()) {
    return `session:${candidate.sessionId.trim()}`;
  }
  return "";
};

export const isRecoverableSessionFailure = (
  error: unknown,
): error is RuntimeExecutionError & {
  readonly failure: { readonly code: SessionRecoveryReason };
} =>
  error instanceof RuntimeExecutionError &&
  (error.failure.code === "session_not_found" ||
    error.failure.code === "context_too_long");

export const isRetryableLoopFailure = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "retryable" in error &&
  (error as { readonly retryable?: unknown }).retryable === true;

export const cloneInputs = (
  values: readonly AgentInput[],
): NonEmptyReadonlyArray<AgentInput> => {
  const first = values[0];
  if (!first) throw new Error("Active execution must contain an input");
  return Object.freeze([
    Object.freeze({ ...first }),
    ...values.slice(1).map((value) => Object.freeze({ ...value })),
  ]);
};

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

export const deferred = <T>(): Deferred<T> => {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
};
