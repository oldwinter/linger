import {
  findRuntimeModelMatch,
  managedPiModelSource,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type {
  RuntimeActivityPresentation,
  RuntimeActivityProgress,
} from "../../runtime-status/runtime-presentation-events";

/**
 * Silent wait threshold before surfacing beginner-friendly local reading
 * feedback. At or below 10 seconds the dock stays completely calm.
 */
export const LOCAL_PREFILL_SILENT_THRESHOLD_MS = 10_000;

/** 1-second update cadence for live tabular wait seconds. */
export const LOCAL_PREFILL_TICK_MS = 1_000;

/**
 * Guard against ancient hardcoded fixture timestamps when no explicit clock
 * override is supplied in unit tests.
 */
const MAX_TRUSTED_SERVER_AGE_MS = 24 * 60 * 60 * 1_000;

/**
 * Conservative characters-per-unit fallback used only when the engine reports
 * real `done`/`total` progress units and conversation input length is unknown.
 */
const FALLBACK_CHARS_PER_PROGRESS_UNIT = 3;

const EXPLICIT_LOCAL_PROVIDER_PREFIXES: readonly string[] = [
  "localmodels-library/",
  "localmodels-llm/",
  "localmodels/",
  "local/",
  "ollama/",
  "lmstudio/",
  "lm-studio/",
  "omlx/",
  "mlx/",
  "vllm/",
  "llamacpp/",
  "llama.cpp/",
];

const EXPLICIT_CLOUD_PROVIDER_PREFIXES: readonly string[] = [
  "openai/",
  "anthropic/",
  "google/",
  "gemini/",
  "openrouter/",
  "xai/",
  "groq/",
  "together/",
  "fireworks/",
  "mistral/",
  "cohere/",
  "bedrock/",
  "azure/",
  "vertex/",
  "subscription/",
  "deepseek-official/",
];

const NON_READING_STATUS_STAGES: ReadonlySet<string> = new Set([
  "loading_local_model",
  "queued",
  "recovering",
  "running_tool",
  "waiting_background",
  "waiting_for_decision",
  "yielded",
]);

const IPV4_LOOPBACK_OCTET_PATTERN = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const SCHEME_PREFIX_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const BARE_LOOPBACK_ENDPOINT_PATTERN =
  /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost)(?::\d{1,5})?(?:\/|$)/iu;

function isValidLoopbackIpv4(host: string): boolean {
  const match = IPV4_LOOPBACK_OCTET_PATTERN.exec(host);
  if (!match) return false;
  return (
    Number(match[1]) <= 255 &&
    Number(match[2]) <= 255 &&
    Number(match[3]) <= 255
  );
}

function isLoopbackHostname(rawHostname: string): boolean {
  const unbracketed =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
  const host = unbracketed.toLowerCase().replace(/\.$/u, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return isValidLoopbackIpv4(host);
}

/**
 * Recognizes explicit loopback local inference endpoints such as
 * `http://127.0.0.1:11434/v1`, `http://localhost:1234/v1`,
 * `http://[::1]:8080/v1`, or `http://omlx.localhost:8000/v1`, while rejecting
 * cloud URLs, userinfo tricks (`http://localhost@api.openai.com`), and cloud
 * model names containing the substring "local".
 */
export function isExplicitLoopbackInferenceEndpoint(
  value: string | null | undefined,
): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;

  let candidateUrl: string | undefined;
  if (SCHEME_PREFIX_PATTERN.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
      return false;
    }
    candidateUrl = trimmed;
  } else if (BARE_LOOPBACK_ENDPOINT_PATTERN.test(trimmed)) {
    candidateUrl = `http://${trimmed}`;
  } else {
    return false;
  }

  try {
    const parsed = new URL(candidateUrl);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

const BACKGROUND_VISIBILITY_KINDS: ReadonlySet<string> = new Set([
  "background_callback",
  "background_check",
  "background_proactive",
  "background_routine",
]);

const NON_SILENT_RUN_STATES: ReadonlySet<string> = new Set([
  "Canceled",
  "Completed",
  "Failed",
  "Needs attention",
  "Recovering",
  "Responding",
  "Stopped",
  "Waiting for background command",
  "Waiting for background work",
  "Waiting for your input",
]);

export interface LocalPrefillContextInput {
  /** Whether each Agent actor ID currently targets a local model runtime. */
  readonly isLocalModelByActorId?: Readonly<Record<string, boolean>>;
  /** Estimated character count of the latest user input in this room/thread. */
  readonly inputCharCount?: number;
  /** Optional override for the silent threshold (ms), defaulting to 10,000. */
  readonly thresholdMs?: number;
}

export interface LocalPrefillPendingMessageLike {
  readonly body: string;
  readonly createdAt: number | string;
}

export interface LocalPrefillComputerLike {
  readonly computer_id: string;
  readonly runtimes: readonly {
    readonly models?: readonly {
      readonly id: string;
      readonly is_default?: boolean;
    }[];
    readonly type: string;
  }[];
}

export interface LocalPrefillRunInput {
  readonly activities: readonly RuntimeActivityPresentation[];
  readonly outputsCount: number;
  readonly records?: readonly TeamHubRuntimePresentationEventRecord[];
  readonly runKey: string;
  readonly runStatus: TeamHubRunStatus;
  readonly state: string;
  readonly waitingForDecision?: boolean;
}

export interface LocalPrefillRealProgressSample {
  readonly activityId: string;
  readonly percent: number;
  readonly remainingChars?: number;
}

export interface SilentPrefillCandidate {
  readonly anchorKey: string;
  readonly hasActivePrefillPhase: boolean;
  readonly inputCharCount?: number;
  readonly realProgress?: LocalPrefillRealProgressSample;
  readonly runKey: string;
  readonly serverSinceMs?: number;
}

export interface LocalPrefillTrackedEntry {
  readonly activityId?: string;
  readonly anchorKey: string;
  readonly maxPercent?: number;
  readonly minRemainingChars?: number;
  readonly observedSinceMs: number;
}

export type LocalPrefillProgressView =
  | {
      readonly activityId: string;
      readonly kind: "real_progress";
      readonly percent: number;
      readonly remainingChars?: number;
      readonly runKey: string;
      readonly waitSeconds: number;
    }
  | {
      readonly inputChars?: number;
      readonly kind: "honest_wait";
      readonly runKey: string;
      readonly waitSeconds: number;
    };

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Classifies whether a registered Agent's runtime targets an on-device local
 * model (managed localmodels library, oMLX, MLX, llama.cpp, Ollama, LM Studio)
 * rather than a cloud, BYOK, or subscription endpoint.
 */
export function isAgentLocalModelRuntime(
  runtime: TeamHubTenantAgent["runtime"] | undefined,
  computers?: readonly LocalPrefillComputerLike[],
): boolean {
  const placement = runtime?.placement;
  if (placement?.type !== "local") return false;

  const rawModel =
    typeof runtime?.model === "string" ? runtime.model.trim() : "";
  if (!rawModel) return false;
  if (managedPiModelSource(rawModel) === "byok") return false;

  const runtimeType =
    typeof placement.runtime_type === "string"
      ? placement.runtime_type.trim().toLowerCase()
      : "";
  const matchedComputer =
    placement.computer_id && runtimeType && Array.isArray(computers)
      ? computers.find((item) => item?.computer_id === placement.computer_id)
      : undefined;
  const runtimeModels = Array.isArray(matchedComputer?.runtimes)
    ? matchedComputer.runtimes.find(
        (item: LocalPrefillComputerLike["runtimes"][number]) =>
          item?.type === runtimeType,
      )?.models
    : undefined;
  const matched =
    runtimeType && runtimeModels
      ? findRuntimeModelMatch(runtimeModels, runtimeType, rawModel)
      : undefined;
  const effectiveRaw = matched?.id ?? rawModel;
  const normalized = normalizeLocalPiModel(effectiveRaw) ?? "";
  if (!normalized) return false;

  const piSource = managedPiModelSource(normalized);
  if (piSource === "byok") return false;
  if (piSource === "local") return true;

  const lower = normalized.toLowerCase();
  if (lower.startsWith("localmodels-byok-")) {
    return false;
  }
  if (
    EXPLICIT_CLOUD_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return false;
  }
  if (
    EXPLICIT_LOCAL_PROVIDER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  ) {
    return true;
  }
  return isExplicitLoopbackInferenceEndpoint(normalized);
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
}

/**
 * Single-pass O(n) Unicode code-point counter for user input text.
 * Surrogate-pair safe, skips control characters and lone surrogates, and
 * trims outer whitespace so blank padding does not inflate character counts.
 */
export function countUserInputChars(text: string | null | undefined): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  let count = 0;
  for (let index = 0; index < trimmed.length; ) {
    const cp = trimmed.codePointAt(index);
    if (cp === undefined) break;
    index += cp > 0xffff ? 2 : 1;
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (isControlCodePoint(cp)) continue;
    count += 1;
  }
  return count;
}

/**
 * Estimates the character count of the latest human input sent in this Room
 * or Thread (including explicitly selected context messages when present).
 * Strictly inspects only the single latest human conversation message (or newer
 * pending outgoing message); if that latest turn has empty text (such as an
 * image-only or attachment-only message), returns 0 instead of reusing an
 * older turn's character count.
 */
export function estimateLatestUserInputChars(input: {
  readonly currentActorId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly outgoingMessages?: readonly LocalPrefillPendingMessageLike[];
}): number {
  let latestCommittedMessage: TeamHubMessage | undefined;

  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (!message || message.message_kind !== "conversation") continue;
    if (message.author.kind !== "human") continue;
    latestCommittedMessage = message;
    break;
  }

  const latestCommittedMs = parseTimestampMs(
    latestCommittedMessage?.created_at,
  );

  if (input.outgoingMessages && input.outgoingMessages.length > 0) {
    const latestPending =
      input.outgoingMessages[input.outgoingMessages.length - 1];
    if (latestPending) {
      const pendingMs =
        typeof latestPending.createdAt === "number"
          ? Number.isFinite(latestPending.createdAt)
            ? latestPending.createdAt
            : undefined
          : parseTimestampMs(latestPending.createdAt);
      if (
        latestCommittedMs === undefined ||
        pendingMs === undefined ||
        pendingMs >= latestCommittedMs
      ) {
        return countUserInputChars(latestPending.body);
      }
    }
  }

  if (!latestCommittedMessage) return 0;

  let totalChars = countUserInputChars(latestCommittedMessage.raw_message);
  if (Array.isArray(latestCommittedMessage.context_messages)) {
    for (const ctx of latestCommittedMessage.context_messages) {
      if (typeof ctx?.raw_message === "string") {
        totalChars += countUserInputChars(ctx.raw_message);
      }
    }
  }
  return totalChars;
}

/**
 * Builds the read-only local prefill context passed into RoomExecutionDock
 * from already-loaded Room messages and cached Agent/Computer metadata.
 * Issues zero network requests.
 */
export function buildLocalPrefillContext(input: {
  readonly agents?: readonly TeamHubTenantAgent[];
  readonly computers?: readonly LocalPrefillComputerLike[];
  readonly currentActorId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly outgoingMessages?: readonly LocalPrefillPendingMessageLike[];
}): LocalPrefillContextInput {
  const isLocalModelByActorId: Record<string, boolean> = {};
  if (Array.isArray(input.agents)) {
    for (const agent of input.agents) {
      if (!agent?.actor?.id) continue;
      isLocalModelByActorId[agent.actor.id] = isAgentLocalModelRuntime(
        agent.runtime,
        input.computers,
      );
    }
  }
  const inputCharCount = estimateLatestUserInputChars({
    currentActorId: input.currentActorId,
    messages: input.messages,
    outgoingMessages: input.outgoingMessages,
  });
  return {
    ...(inputCharCount > 0 ? { inputCharCount } : {}),
    isLocalModelByActorId,
  };
}

/**
 * Extracts real bounded percentage (0–99 while incomplete, 100 when complete)
 * and honest remaining character estimate from an active `prefilling_context`
 * progress payload. Returns `undefined` when the payload has no valid numeric
 * progress so callers honestly degrade to Branch B without faking a bar.
 */
export function extractRealPrefillProgress(
  activityId: string,
  progress: RuntimeActivityProgress | undefined,
  inputCharCount: number | undefined,
): LocalPrefillRealProgressSample | undefined {
  if (!progress) return undefined;

  const hasValidTotal =
    typeof progress.total === "number" &&
    Number.isFinite(progress.total) &&
    progress.total > 0;
  const hasValidDone =
    typeof progress.done === "number" &&
    Number.isFinite(progress.done) &&
    progress.done >= 0;
  const hasValidPercent =
    typeof progress.percent === "number" &&
    Number.isFinite(progress.percent) &&
    progress.percent >= 0;

  let rawPercent: number | undefined;
  if (hasValidPercent) {
    rawPercent = progress.percent;
  } else if (hasValidTotal && hasValidDone) {
    rawPercent = (progress.done! / progress.total!) * 100;
  }

  if (rawPercent === undefined || !Number.isFinite(rawPercent)) {
    return undefined;
  }

  let percent: number;
  if (hasValidTotal && hasValidDone) {
    if (progress.done! >= progress.total!) {
      percent = 100;
    } else {
      percent = Math.min(99, Math.max(0, Math.floor(rawPercent)));
    }
  } else {
    percent = Math.min(100, Math.max(0, Math.floor(rawPercent)));
  }

  let remainingChars: number | undefined;
  if (percent < 100) {
    if (
      typeof inputCharCount === "number" &&
      Number.isFinite(inputCharCount) &&
      inputCharCount > 0
    ) {
      const estimated = Math.round((inputCharCount * (100 - percent)) / 100);
      if (estimated > 0) {
        remainingChars = estimated;
      }
    } else if (
      hasValidTotal &&
      hasValidDone &&
      progress.done! < progress.total!
    ) {
      const remainingUnits = progress.total! - progress.done!;
      const estimated = Math.round(
        remainingUnits * FALLBACK_CHARS_PER_PROGRESS_UNIT,
      );
      if (estimated > 0) {
        remainingChars = estimated;
      }
    }
  }

  return {
    activityId,
    percent,
    ...(remainingChars !== undefined ? { remainingChars } : {}),
  };
}

interface ScannedSilentStretch {
  readonly activePrefillActivityId?: string;
  readonly activePrefillProgress?: RuntimeActivityProgress;
  readonly anchorKey: string;
  readonly inSilentStretch: boolean;
  readonly serverSinceMs?: number;
}

function scanSilentReadingStretch(
  runStatus: TeamHubRunStatus,
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
): ScannedSilentStretch {
  if (!records || records.length === 0) {
    if (
      runStatus.queued ||
      (runStatus.queue_ahead ?? 0) > 0 ||
      (runStatus.visibility_kind !== undefined &&
        BACKGROUND_VISIBILITY_KINDS.has(runStatus.visibility_kind))
    ) {
      return { anchorKey: "", inSilentStretch: false };
    }
    return {
      anchorKey: `run:${runStatus.id}`,
      inSilentStretch: true,
      serverSinceMs: parseTimestampMs(runStatus.created_at),
    };
  }

  let inSilentStretch = false;
  let anchorKey = "";
  let serverSinceMs: number | undefined;
  let activePrefillActivityId: string | undefined;
  let activePrefillProgress: RuntimeActivityProgress | undefined;
  let lastPrefillActivityId: string | undefined;
  const openNonSilentActivities = new Set<string>();

  for (const record of records) {
    const event = record.event;
    if (event.type === "usage.updated") continue;
    const recordMs = parseTimestampMs(record.created_at);

    if (event.type === "status.changed") {
      const eventStage =
        "stage" in event && typeof event.stage === "string"
          ? event.stage.trim().toLowerCase()
          : undefined;
      if (
        event.status === "stopped" ||
        event.status === "queued" ||
        event.status === "waiting_background" ||
        (eventStage !== undefined &&
          eventStage.length > 0 &&
          NON_READING_STATUS_STAGES.has(eventStage))
      ) {
        inSilentStretch = false;
        anchorKey = "";
        serverSinceMs = undefined;
        activePrefillActivityId = undefined;
        activePrefillProgress = undefined;
        continue;
      }
      if (openNonSilentActivities.size === 0 && !inSilentStretch) {
        inSilentStretch = true;
        anchorKey = `status:${record.event_ordinal}`;
        serverSinceMs = recordMs;
      }
      continue;
    }

    if (event.type === "activity.started") {
      if (
        event.kind === "response" &&
        (event.title === "awaiting_model" ||
          event.title === "prefilling_context")
      ) {
        const isSubsequentPrefillCycle =
          event.title === "prefilling_context" &&
          lastPrefillActivityId !== undefined &&
          (lastPrefillActivityId !== event.activity_id ||
            activePrefillActivityId === undefined);
        const isAwaitingAfterCompletedPrefill =
          event.title === "awaiting_model" &&
          activePrefillActivityId === undefined &&
          lastPrefillActivityId !== undefined;

        if (
          !inSilentStretch ||
          isSubsequentPrefillCycle ||
          isAwaitingAfterCompletedPrefill
        ) {
          inSilentStretch = true;
          anchorKey = `activity:${event.activity_id}:${record.event_ordinal}`;
          serverSinceMs = recordMs;
        }
        if (event.title === "prefilling_context") {
          activePrefillActivityId = event.activity_id;
          activePrefillProgress = event.progress;
          lastPrefillActivityId = event.activity_id;
        }
      } else {
        openNonSilentActivities.add(event.activity_id);
        inSilentStretch = false;
        anchorKey = "";
        serverSinceMs = undefined;
        if (event.kind === "response" && event.title === "responding") {
          activePrefillActivityId = undefined;
          activePrefillProgress = undefined;
        }
      }
      continue;
    }

    if (event.type === "activity.updated") {
      if (
        activePrefillActivityId !== undefined &&
        event.activity_id === activePrefillActivityId &&
        event.progress !== undefined
      ) {
        activePrefillProgress = event.progress;
      }
      continue;
    }

    if (event.type === "activity.finished") {
      openNonSilentActivities.delete(event.activity_id);
      if (event.activity_id === activePrefillActivityId) {
        activePrefillActivityId = undefined;
        activePrefillProgress = undefined;
      }
      continue;
    }

    if (event.type === "presentation.output_created") {
      inSilentStretch = false;
      anchorKey = "";
      serverSinceMs = undefined;
      activePrefillActivityId = undefined;
      activePrefillProgress = undefined;
    }
  }

  return {
    ...(activePrefillActivityId !== undefined
      ? { activePrefillActivityId }
      : {}),
    ...(activePrefillProgress !== undefined ? { activePrefillProgress } : {}),
    anchorKey,
    inSilentStretch: inSilentStretch && openNonSilentActivities.size === 0,
    ...(serverSinceMs !== undefined ? { serverSinceMs } : {}),
  };
}

/**
 * Inspects one active Dock run entry and returns a silent-reading candidate
 * only when:
 * 1. The run is live and currently in a pre-first-token silent waiting state
 *    (not responding/streaming, not running a tool, not queued/loading, not
 *    waiting for background work, decision, or recovery), AND
 * 2. Either the agent runs on a local model OR the runtime emitted a real
 *    `prefilling_context` reading phase.
 */
export function detectSilentPrefillCandidate(
  input: LocalPrefillRunInput,
  context: LocalPrefillContextInput | undefined,
): SilentPrefillCandidate | null {
  const { activities, outputsCount, records, runKey, runStatus, state } = input;
  if (input.waitingForDecision) return null;
  if (runStatus.status !== "active" || runStatus.replied) return null;
  if (NON_SILENT_RUN_STATES.has(state)) return null;

  const activePrefillFromSegment = activities.find(
    (activity) =>
      activity.outcome === undefined &&
      activity.kind === "response" &&
      activity.title === "prefilling_context",
  );
  const hasBlockingOpenActivity = activities.some(
    (activity) =>
      activity.outcome === undefined &&
      !(
        activity.kind === "response" &&
        (activity.title === "awaiting_model" ||
          activity.title === "prefilling_context")
      ),
  );
  if (hasBlockingOpenActivity) return null;
  if (outputsCount > 0 && !activePrefillFromSegment) return null;

  const scanned = scanSilentReadingStretch(runStatus, records);
  if (!scanned.inSilentStretch) return null;

  const prefillActivityId =
    scanned.activePrefillActivityId ?? activePrefillFromSegment?.activityId;
  const prefillProgress =
    scanned.activePrefillProgress ?? activePrefillFromSegment?.progress;
  const hasActivePrefillPhase = prefillActivityId !== undefined;

  const inputCharCount =
    typeof context?.inputCharCount === "number" &&
    Number.isFinite(context.inputCharCount) &&
    context.inputCharCount > 0
      ? Math.round(context.inputCharCount)
      : undefined;

  const realProgress =
    prefillActivityId !== undefined
      ? extractRealPrefillProgress(
          prefillActivityId,
          prefillProgress,
          inputCharCount,
        )
      : undefined;

  const isLocalModel = Boolean(
    context?.isLocalModelByActorId?.[runStatus.agent.id],
  );
  if (!isLocalModel && !hasActivePrefillPhase) {
    return null;
  }

  return {
    anchorKey: scanned.anchorKey || `run:${runStatus.id}`,
    hasActivePrefillPhase,
    ...(inputCharCount !== undefined ? { inputCharCount } : {}),
    ...(realProgress !== undefined ? { realProgress } : {}),
    runKey,
    ...(scanned.serverSinceMs !== undefined
      ? { serverSinceMs: scanned.serverSinceMs }
      : {}),
  };
}

function sameTrackedEntry(
  left: LocalPrefillTrackedEntry | undefined,
  right: LocalPrefillTrackedEntry,
): boolean {
  return (
    left !== undefined &&
    left.anchorKey === right.anchorKey &&
    left.observedSinceMs === right.observedSinceMs &&
    left.activityId === right.activityId &&
    left.maxPercent === right.maxPercent &&
    left.minRemainingChars === right.minRemainingChars
  );
}

/**
 * Purely reconciles per-run silent-entry timestamps and monotonic progress
 * high-water marks across renders. Drops ended runs and resets cleanly on room
 * switch (`scopeSignature` change).
 */
export function reconcileLocalPrefillTracking(
  previous: Readonly<Record<string, LocalPrefillTrackedEntry>>,
  previousScopeSignature: string,
  scopeSignature: string,
  candidates: readonly SilentPrefillCandidate[],
  nowMs: number,
): Readonly<Record<string, LocalPrefillTrackedEntry>> {
  const base = previousScopeSignature === scopeSignature ? previous : {};
  const next: Record<string, LocalPrefillTrackedEntry> = {};
  let changed = previousScopeSignature !== scopeSignature;

  for (const candidate of candidates) {
    const existing = base[candidate.runKey];
    const sameAnchor = existing?.anchorKey === candidate.anchorKey;
    const observedSinceMs = sameAnchor ? existing.observedSinceMs : nowMs;

    let activityId: string | undefined;
    let maxPercent: number | undefined;
    let minRemainingChars: number | undefined;

    if (candidate.realProgress) {
      const {
        activityId: progressActivityId,
        percent: samplePercent,
        remainingChars: sampleRemainingChars,
      } = candidate.realProgress;
      activityId = progressActivityId;
      const sameActivity = sameAnchor && existing?.activityId === activityId;
      maxPercent =
        sameActivity && existing?.maxPercent !== undefined
          ? Math.max(existing.maxPercent, samplePercent)
          : samplePercent;
      if (maxPercent >= 100) {
        minRemainingChars = undefined;
      } else if (sampleRemainingChars !== undefined) {
        minRemainingChars =
          sameActivity && existing?.minRemainingChars !== undefined
            ? Math.min(existing.minRemainingChars, sampleRemainingChars)
            : sampleRemainingChars;
      } else if (sameActivity) {
        minRemainingChars = existing?.minRemainingChars;
      }
    }

    const updated: LocalPrefillTrackedEntry = {
      anchorKey: candidate.anchorKey,
      observedSinceMs,
      ...(activityId !== undefined ? { activityId } : {}),
      ...(maxPercent !== undefined ? { maxPercent } : {}),
      ...(minRemainingChars !== undefined ? { minRemainingChars } : {}),
    };
    next[candidate.runKey] = updated;
    if (!sameTrackedEntry(existing, updated)) {
      changed = true;
    }
  }

  if (!changed && Object.keys(base).length === Object.keys(next).length) {
    return base;
  }
  return next;
}

export function resolveEffectiveSinceMs(
  candidate: SilentPrefillCandidate,
  tracked: LocalPrefillTrackedEntry | undefined,
  nowMs: number,
  hasExplicitClockOverride: boolean,
): number {
  const observed = tracked?.observedSinceMs ?? nowMs;
  const server = candidate.serverSinceMs;
  if (server === undefined) return observed;
  if (hasExplicitClockOverride) {
    return server;
  }
  const age = nowMs - server;
  if (age >= 0 && age < MAX_TRUSTED_SERVER_AGE_MS) {
    return server;
  }
  return observed;
}

/**
 * Resolves the final view model for a silent-reading candidate at `nowMs`.
 * Returns `null` while silent duration is at or below the 10-second threshold
 * (`elapsedMs <= thresholdMs`), then smoothly produces either Branch A
 * (`real_progress` with monotonic percent) or Branch B (`honest_wait` without
 * any progress bar).
 */
export function resolveLocalPrefillProgressView(input: {
  readonly candidate: SilentPrefillCandidate | null;
  readonly hasExplicitClockOverride: boolean;
  readonly nowMs: number;
  readonly thresholdMs?: number;
  readonly tracked?: LocalPrefillTrackedEntry;
}): LocalPrefillProgressView | null {
  const { candidate, hasExplicitClockOverride, nowMs, tracked } = input;
  if (!candidate) return null;

  const thresholdMs =
    typeof input.thresholdMs === "number" &&
    Number.isFinite(input.thresholdMs) &&
    input.thresholdMs >= 0
      ? input.thresholdMs
      : LOCAL_PREFILL_SILENT_THRESHOLD_MS;

  const sinceMs = resolveEffectiveSinceMs(
    candidate,
    tracked,
    nowMs,
    hasExplicitClockOverride,
  );
  const elapsedMs = Math.max(0, nowMs - sinceMs);
  if (elapsedMs <= thresholdMs) {
    return null;
  }
  const waitSeconds = Math.max(1, Math.floor(elapsedMs / 1_000));

  if (candidate.realProgress) {
    const percent =
      tracked?.activityId === candidate.realProgress.activityId &&
      tracked.maxPercent !== undefined
        ? Math.max(tracked.maxPercent, candidate.realProgress.percent)
        : candidate.realProgress.percent;
    const remainingChars =
      percent >= 100
        ? undefined
        : tracked?.activityId === candidate.realProgress.activityId &&
            tracked.minRemainingChars !== undefined
          ? candidate.realProgress.remainingChars !== undefined
            ? Math.min(
                tracked.minRemainingChars,
                candidate.realProgress.remainingChars,
              )
            : tracked.minRemainingChars
          : candidate.realProgress.remainingChars;

    return {
      activityId: candidate.realProgress.activityId,
      kind: "real_progress",
      percent,
      ...(remainingChars !== undefined ? { remainingChars } : {}),
      runKey: candidate.runKey,
      waitSeconds,
    };
  }

  return {
    ...(candidate.inputCharCount !== undefined
      ? { inputChars: candidate.inputCharCount }
      : {}),
    kind: "honest_wait",
    runKey: candidate.runKey,
    waitSeconds,
  };
}
