import {
  findRuntimeModelMatch,
  managedPiModelSource,
  normalizeLocalPiModel,
  resolveVerifiedLocalModelMatch,
  sameLocalPiModel,
  type VerifiedLocalModelCandidate,
} from "@linger/service-kit/local-pi-model";

import {
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
} from "@/features/local-models/local-gateway-queries";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { isRunWorking } from "@/features/teamhub/run-status";
import { formatTeamHubMentionToken } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  findWritableGrant,
  type LocalComputer,
  resolveReasoningEffort,
} from "../../members/agent-move-target";
import { formatRuntimeModel } from "../../members/runtime-model-label";
import { localPiBaseName } from "../../members/use-agent-model-selection";
import {
  runtimeStoppedEvent,
  type RuntimeExecutionFailure,
} from "../../runtime-status/runtime-presentation-events";
import { presentDirectRoomMessage } from "../direct-room-message";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";
import type { FrozenFailureOrigin } from "./model-recovery-turn-store";

export type ModelRecoveryReasonCategory =
  | "rate_limited"
  | "service_busy"
  | "auth_failed"
  | "model_unavailable"
  | "network_offline"
  | "airgap_blocked"
  | "local_engine_unavailable";

export interface ClassifiedModelRecoveryFailure {
  readonly category: ModelRecoveryReasonCategory;
  readonly code: RuntimeExecutionFailure["code"];
}

export interface RecoverableFailedTurn {
  readonly category: ModelRecoveryReasonCategory;
  readonly code: RuntimeExecutionFailure["code"];
  /** Stable per-turn identity (`id:run_id:created_at`) that survives retry/updated_at ticks. */
  readonly failureTurnId: string;
  /** Event-level failure key (`id:run_id:code:finished_at|updated_at`). */
  readonly failureKey: string;
  readonly runId: string;
  readonly runStatusId: string;
  readonly agentId: string;
  /** Exact user prompt text (de-duplicated of direct-room `@Agent` prefix) when attribution is certain. */
  readonly resendablePromptText?: string;
  readonly resendableMessageId?: string;
}

export interface RecoveryModelCandidate {
  /** Stable key for React list keys & selection state. */
  readonly key: string;
  readonly computerId: string;
  readonly workspaceGrantId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly modelId: string;
  readonly reasoningEffort?: TeamHubAgentReasoningEffort;
  readonly label: string;
  readonly isLocal: boolean;
  /** Short human provider name for cloud options (e.g., "Claude", "OpenAI", "DeepSeek"). */
  readonly providerShortName: string;
  /** True when the failing model was local and this candidate routes to a cloud service. */
  readonly requiresCloudDisclosure: boolean;
  /** For local models, whether weights are already warm in memory. */
  readonly localLoaded: boolean;
}

export type QueueBlockingRunState =
  | { readonly kind: "none" }
  | {
      readonly kind: "working";
      readonly revision: number;
      readonly runId: string;
      readonly runKey: string;
    }
  | {
      readonly finishedAtMs: number;
      readonly kind: "succeeded";
      readonly revision: number;
      readonly runId: string;
      readonly runKey: string;
    }
  | {
      readonly kind: "user_canceled";
      readonly revision: number;
      readonly runId: string;
      readonly runKey: string;
    }
  | {
      readonly kind: "failed_or_unconfirmed";
      readonly pauseReason: "reply_failed";
      readonly revision: number;
      readonly runId: string;
      readonly runKey: string;
    };

const MAX_RECOVERY_CHIPS = 3;
/** Maximum chronological gap between a human prompt and the foreground run it triggered. */
export const MAX_TRIGGER_MESSAGE_AGE_MS = 5 * 60 * 1_000;
const EXPLICIT_LOCAL_PREFIXES = ["ollama/", "lmstudio/"] as const;

const PROVIDER_SHORT_NAME_BY_SLUG: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  bedrock: "Bedrock",
  claude: "Claude",
  codex: "OpenAI",
  cohere: "Cohere",
  cursor: "Cursor",
  deepseek: "DeepSeek",
  dsh: "DeepSeek",
  gemini: "Gemini",
  google: "Google",
  groq: "Groq",
  hermes: "Hermes",
  meta: "Meta",
  "meta-llama": "Meta",
  minimax: "MiniMax",
  mistral: "Mistral",
  mistralai: "Mistral",
  moonshot: "Kimi",
  openai: "OpenAI",
  opencode: "OpenCode",
  openrouter: "OpenRouter",
  qwen: "Qwen",
  vertex: "Vertex",
  xai: "xAI",
  zhipu: "GLM",
};

const RUNTIME_PROVIDER_SHORT_NAME: Readonly<
  Record<TeamHubLocalRuntimeType, string>
> = {
  acp: "ACP",
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "OpenAI",
  cursor: "Cursor",
  dsh: "DeepSeek",
  gemini: "Gemini",
  hermes: "Hermes",
  opencode: "OpenCode",
  pi: "Cloud",
};

interface VerifiedLocalEntry extends VerifiedLocalModelCandidate {
  readonly model: LocalModel;
  readonly piModel: string;
  readonly state: "loaded" | "idle";
}

/**
 * Exhaustive structured classifier over all `AgentRuntimeExecutionFailure["code"]`
 * values. Returns a recovery category ONLY for failures solvable by switching
 * to another model or channel; strictly returns `null` for user stops,
 * permission/policy/execution errors, unknown side-effect outcomes, or
 * room/computer infrastructure failures.
 */
export function classifyModelRecoveryFailure(
  failure: RuntimeExecutionFailure | undefined,
): ClassifiedModelRecoveryFailure | null {
  if (!failure) return null;
  const code = failure.code;
  switch (code) {
    case "rate_limited":
      return { category: "rate_limited", code };
    case "model_service_error":
    case "timeout":
      return { category: "service_busy", code };
    case "authentication_required":
    case "byok_authentication_failed":
      return { category: "auth_failed", code };
    case "model_unavailable":
    case "model_not_offered":
      return { category: "model_unavailable", code };
    case "network_error":
      return { category: "network_offline", code };
    case "airgap_cloud_model_blocked":
      return { category: "airgap_blocked", code };
    case "local_model_unavailable":
    case "model_gateway_unavailable":
      return { category: "local_engine_unavailable", code };
    case "interrupted":
    case "execution_failed":
    case "execution_outcome_unknown":
    case "waiting_background_timeout":
    case "context_too_long":
    case "response_too_large":
    case "session_not_found":
    case "protocol_incompatible":
    case "reply_undelivered":
    case "reply_not_sent":
    case "computer_unavailable":
    case "cleanup_unconfirmed":
    case "unclassified":
      return null;
    default: {
      const _exhaustive: never = code;
      void _exhaustive;
      return null;
    }
  }
}

/**
 * Returns whether a Run is a foreground Room conversation turn (excludes
 * background callbacks, proactive checks, routines, and runs from other rooms).
 */
export function isForegroundRun(
  run: Pick<TeamHubRunStatus, "room_id" | "visibility_kind">,
  roomId?: string,
): boolean {
  if (roomId && run.room_id && run.room_id !== roomId) return false;
  if (run.visibility_kind?.startsWith("background_")) return false;
  return true;
}

/**
 * Reports whether an agent's configured runtime + model selector represents an
 * on-device local model (used for privacy/cloud-disclosure classification of a
 * failing origin). Unmanaged prefixes (`ollama/`, `lmstudio/`) require a
 * verified match in `localCatalog` (never blindly trusted against an empty
 * catalog); managed local Pi library selectors remain conservatively recognized
 * as local even when the local engine itself is down.
 */
export function isLocalModelTarget(
  runtimeType: TeamHubLocalRuntimeType | undefined,
  modelId: string | null | undefined,
  localCatalog: readonly VerifiedLocalModelCandidate[] = [],
  actorId = "",
): boolean {
  if (runtimeType !== "pi") return false;
  const trimmed = (modelId ?? "").trim();
  if (!trimmed) return false;
  if (isExternalGatewayPiModel(trimmed)) return false;

  const verified = resolveVerifiedLocalModelMatch({
    actorId,
    localModels: localCatalog,
    modelId: trimmed,
    runtimeType,
  });
  if (verified.isLocal) return true;
  return isLocalLibraryPiModel(trimmed);
}

function isLocalCandidateSelector(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
): boolean {
  if (runtimeType !== "pi") return false;
  const trimmed = modelId.trim();
  if (!trimmed || isExternalGatewayPiModel(trimmed)) return false;
  if (managedPiModelSource(trimmed) === "local") return true;
  if (isLocalLibraryPiModel(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return EXPLICIT_LOCAL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function extractReadyLocalEntries(
  localModelsView: LocalModelsView | undefined,
): readonly VerifiedLocalEntry[] {
  if (!localModelsView?.available || !Array.isArray(localModelsView.models)) {
    return [];
  }
  const entries: VerifiedLocalEntry[] = [];
  for (const item of localModelsView.models) {
    const lm = item?.model;
    if (!lm?.id || !lm.pi_model) continue;
    if (lm.state !== "loaded" && lm.state !== "idle") continue;
    const usedByAgentIds = Array.isArray(item.used_by)
      ? item.used_by
          .map((ref) =>
            typeof ref === "string"
              ? ref
              : typeof ref?.agent_id === "string"
                ? ref.agent_id
                : "",
          )
          .filter(Boolean)
      : [];
    entries.push({
      id: lm.id,
      model: lm,
      name: lm.name,
      piModel: lm.pi_model,
      state: lm.state,
      usedByAgentIds,
    });
  }
  return entries;
}

function extractAllCatalogEntries(
  localModelsView: LocalModelsView | undefined,
): readonly VerifiedLocalModelCandidate[] {
  if (!Array.isArray(localModelsView?.models)) return [];
  const entries: VerifiedLocalModelCandidate[] = [];
  for (const item of localModelsView.models) {
    const lm = item?.model;
    if (!lm?.id) continue;
    const usedByAgentIds = Array.isArray(item.used_by)
      ? item.used_by
          .map((ref) =>
            typeof ref === "string"
              ? ref
              : typeof ref?.agent_id === "string"
                ? ref.agent_id
                : "",
          )
          .filter(Boolean)
      : [];
    entries.push({
      id: lm.id,
      name: lm.name,
      usedByAgentIds,
    });
  }
  return entries;
}

function isOriginLocalEvidenceInconclusive(
  runtimeType: TeamHubLocalRuntimeType | undefined,
  modelId: string | null | undefined,
  localModelsView: LocalModelsView | undefined,
): boolean {
  if (localModelsView !== undefined || runtimeType !== "pi") return false;
  const trimmed = (modelId ?? "").trim();
  if (!trimmed) return false;
  if (
    isExternalGatewayPiModel(trimmed) ||
    managedPiModelSource(trimmed) === "byok"
  ) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (EXPLICIT_LOCAL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  return (
    lower === "pi-default" ||
    lower === "localmodels/localmodels-agent" ||
    !trimmed.includes("/")
  );
}

/**
 * Strict verified local candidate lookup backed by `resolveVerifiedLocalModelMatch`.
 * Requires a non-empty ready (`loaded` | `idle`) catalog entry AND exact
 * normalized selector equality against the verified entry's canonical `pi_model`
 * so stale/retired variants (`localmodels-lib-qwen/retired` when the catalog
 * serves `localmodels-lib-qwen/current`) can NEVER slip through prefix matching.
 */
function matchVerifiedReadyLocal(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
  registration: TeamHubTenantAgent,
  readyEntries: readonly VerifiedLocalEntry[],
): VerifiedLocalEntry | undefined {
  if (runtimeType !== "pi" || readyEntries.length === 0) return undefined;
  const trimmed = modelId.trim();
  if (!trimmed || isExternalGatewayPiModel(trimmed)) return undefined;

  const verified = resolveVerifiedLocalModelMatch({
    actorId: registration.actor.id,
    agentManagementId: registration.agent_management_id,
    localModels: readyEntries,
    modelId: trimmed,
    runtimeType,
  });
  if (verified.isLocal && verified.matchedLocal) {
    const matched = verified.matchedLocal;
    const normalizedInput = normalizeLocalPiModel(trimmed) ?? trimmed;
    const normalizedReady =
      normalizeLocalPiModel(matched.piModel) ?? matched.piModel;

    if (
      managedPiModelSource(trimmed) === "local" ||
      isLocalLibraryPiModel(trimmed)
    ) {
      return sameLocalPiModel(normalizedInput, normalizedReady)
        ? matched
        : undefined;
    }

    const inputLower = normalizedInput.toLowerCase();
    const readyLower = normalizedReady.toLowerCase();
    const idLower = matched.id.trim().toLowerCase();
    if (
      sameLocalPiModel(normalizedInput, normalizedReady) ||
      EXPLICIT_LOCAL_PREFIXES.some(
        (prefix) =>
          inputLower === `${prefix}${idLower}` &&
          (readyLower === inputLower || readyLower === idLower),
      )
    ) {
      return matched;
    }
    return undefined;
  }

  // Exact normalized pi_model match against verified ready library entries
  // (e.g., `localmodels-library/<id>` matching an active entry's exact `pi_model`).
  if (isLocalLibraryPiModel(trimmed)) {
    return readyEntries.find((entry) =>
      sameLocalPiModel(entry.piModel, trimmed),
    );
  }
  return undefined;
}

function isUserCanceledRun(
  run: TeamHubRunStatus,
  stoppedEvent: ReturnType<typeof runtimeStoppedEvent>,
): boolean {
  if (stoppedEvent?.outcome === "canceled") return true;
  const reason = run.stop_reason?.trim().toLowerCase();
  return (
    reason === "canceled" ||
    reason === "cancelled" ||
    reason === "aborted" ||
    reason === "user_canceled" ||
    reason === "user_cancelled"
  );
}

function readTriggerMessageId(run: TeamHubRunStatus): string | undefined {
  const candidate = (run as TeamHubRunStatus & { trigger_message_id?: unknown })
    .trigger_message_id;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim()
    : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stripLeadingDirectPeerMention(
  text: string,
  peer: TeamHubActorRef | undefined,
): string {
  const trimmed = text.trim();
  if (!trimmed || !peer) return trimmed;
  const tokens = new Set<string>([formatTeamHubMentionToken(peer)]);
  if (peer.display_name?.trim()) {
    tokens.add(`@${peer.display_name.trim()}`);
  }
  const peerHandle = (peer as TeamHubActorRef & { handle?: string }).handle;
  if (typeof peerHandle === "string" && peerHandle.trim()) {
    const cleanHandle = peerHandle.trim();
    tokens.add(cleanHandle.startsWith("@") ? cleanHandle : `@${cleanHandle}`);
  }
  for (const token of tokens) {
    if (!token) continue;
    const re = new RegExp(`^${escapeRegExp(token)}(?:\\s+|$)`, "iu");
    if (re.test(trimmed)) {
      const stripped = trimmed.replace(re, "").trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return trimmed;
}

function extractResendablePromptText(
  message: TeamHubMessage,
  room: Pick<TeamHubRoom, "direct_peer" | "kind">,
): string | undefined {
  const presented =
    room.kind === "direct"
      ? presentDirectRoomMessage(message, room.direct_peer)
      : message;
  const baseText = presented.raw_message.trim();
  if (!baseText) return undefined;
  const cleaned =
    room.kind === "direct"
      ? stripLeadingDirectPeerMention(baseText, room.direct_peer)
      : baseText;
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Decoupled fail-safe queue policy (independent of ModelRecoveryStrip):
 * classifies the latest FOREGROUND run so the local follow-up queue NEVER
 * advances past an unconfirmed, interrupted/resumable, detail-less failed, or
 * late-failing run. Only explicitly confirmed succeeded runs (or explicit user
 * Resume) release the queue.
 */
export function resolveQueueBlockingRunState(input: {
  readonly agentId?: string;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly roomId?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
}): QueueBlockingRunState {
  const { agentId, eventsByRunStatusId, roomId, runStatuses } = input;
  if (!Array.isArray(runStatuses) || runStatuses.length === 0) {
    return { kind: "none" };
  }
  let latest: TeamHubRunStatus | undefined;
  for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
    const candidate = runStatuses[i];
    if (!candidate) continue;
    if (!isForegroundRun(candidate, roomId)) continue;
    if (agentId && candidate.agent.id !== agentId) continue;
    latest = candidate;
    break;
  }
  if (!latest) return { kind: "none" };

  const runKey = `${latest.id}:${latest.run_id}:${latest.revision}:${latest.status}:${latest.finished_at ?? latest.updated_at}`;
  // Positive allowlist for queue safety: an active run is ALWAYS still working
  // (even after an intermediate `replied: true` message while tools continue).
  if (latest.status === "active") {
    return {
      kind: "working",
      revision: latest.revision,
      runId: latest.run_id,
      runKey,
    };
  }

  const stopped = runtimeStoppedEvent(eventsByRunStatusId?.[latest.id]);
  const failure = latest.failure ?? stopped?.failure;

  // Any structured failure, interrupted/resumable run, or failed outcome
  // without details MUST pause the queue immediately.
  if (
    failure ||
    latest.resume_available ||
    Boolean(latest.recovery_interrupted_cause) ||
    stopped?.outcome === "failed"
  ) {
    return {
      kind: "failed_or_unconfirmed",
      pauseReason: "reply_failed",
      revision: latest.revision,
      runId: latest.run_id,
      runKey: `${latest.id}:${latest.run_id}:${failure?.code ?? latest.recovery_interrupted_cause ?? stopped?.outcome ?? "failed"}:${latest.finished_at ?? latest.updated_at}`,
    };
  }

  if (isUserCanceledRun(latest, stopped)) {
    return {
      kind: "user_canceled",
      revision: latest.revision,
      runId: latest.run_id,
      runKey,
    };
  }

  // Strict positive allowlist: ONLY an explicitly completed run with a
  // confirmed reply releases the next queued follow-up. Aborted runs (even
  // with `replied: true`) and completed runs without a reply hold/pause.
  if (latest.status === "completed" && latest.replied === true) {
    const finishedAtMs = Date.parse(latest.finished_at ?? latest.updated_at);
    return {
      finishedAtMs: Number.isFinite(finishedAtMs) ? finishedAtMs : 0,
      kind: "succeeded",
      revision: latest.revision,
      runId: latest.run_id,
      runKey,
    };
  }

  return {
    kind: "failed_or_unconfirmed",
    pauseReason: "reply_failed",
    revision: latest.revision,
    runId: latest.run_id,
    runKey: `${latest.id}:${latest.run_id}:unconfirmed:${latest.status}:${latest.finished_at ?? latest.updated_at}`,
  };
}

/**
 * Legacy helper kept for convenience: returns a stable blocking failure key for
 * queue fail-safe pause, covering ALL non-succeeded foreground terminal states
 * (including interrupted/resumable and detail-less stopped/failed runs).
 */
export function resolveLatestTerminalFailureKey(input: {
  readonly agentId?: string;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly roomId?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
}): string | null {
  const state = resolveQueueBlockingRunState(input);
  return state.kind === "failed_or_unconfirmed" ? state.runKey : null;
}

/**
 * Determines whether the room is currently showing a recoverable latest-turn
 * foreground model/channel failure for an agent the current user owns.
 */
export function resolveLatestRecoverableFailedTurn(input: {
  readonly agentWorking: boolean;
  readonly currentActorId?: string;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly directPeerDeleted?: boolean;
  readonly directPeerUnavailable?: boolean;
  readonly dismissedFailureKey?: string | null;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly orderedMessages: readonly TeamHubMessage[];
  readonly room: Pick<
    TeamHubRoom,
    | "archived_at"
    | "channel"
    | "direct_peer"
    | "direct_peer_archived"
    | "kind"
    | "participation"
  > & { readonly id?: string };
  readonly runStatuses: readonly TeamHubRunStatus[];
}): RecoverableFailedTurn | null {
  const {
    agentWorking,
    currentActorId,
    directAgentRegistration,
    directPeerDeleted,
    directPeerUnavailable,
    dismissedFailureKey,
    eventsByRunStatusId,
    orderedMessages,
    room,
    runStatuses,
  } = input;

  if (
    agentWorking ||
    room.participation === "left" ||
    Boolean(room.channel) ||
    Boolean(room.archived_at) ||
    Boolean(room.direct_peer_archived) ||
    Boolean(directPeerDeleted) ||
    Boolean(directPeerUnavailable)
  ) {
    return null;
  }

  if (
    !currentActorId ||
    !directAgentRegistration ||
    directAgentRegistration.created_by?.id !== currentActorId
  ) {
    return null;
  }

  const targetAgentId = directAgentRegistration.actor.id;
  let latestRun: TeamHubRunStatus | undefined;
  for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
    const candidate = runStatuses[i];
    if (!candidate) continue;
    if (!isForegroundRun(candidate, room.id)) continue;
    if (candidate.agent.id === targetAgentId) {
      latestRun = candidate;
      break;
    }
  }
  if (!latestRun) return null;
  if (
    isRunWorking(latestRun) ||
    latestRun.replied ||
    latestRun.resume_available
  ) {
    return null;
  }

  const stoppedEvent = runtimeStoppedEvent(eventsByRunStatusId?.[latestRun.id]);
  if (isUserCanceledRun(latestRun, stoppedEvent)) {
    return null;
  }

  const failure = latestRun.failure ?? stoppedEvent?.failure;
  const classified = classifyModelRecoveryFailure(failure);
  if (!classified || !failure) {
    return null;
  }

  const runAnchorMs = Date.parse(latestRun.finished_at ?? latestRun.updated_at);
  const runCreatedMs = Date.parse(latestRun.created_at);

  // Strict zero-slack supersession check: ANY conversation message (human or
  // agent) strictly newer than this failed run supersedes it immediately.
  for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
    const msg = orderedMessages[i];
    if (!msg || msg.message_kind !== "conversation" || msg.card) continue;
    const msgMs = Date.parse(msg.created_at);
    if (
      Number.isFinite(msgMs) &&
      Number.isFinite(runAnchorMs) &&
      msgMs > runAnchorMs
    ) {
      return null;
    }
    break;
  }

  // Exact foreground prompt attribution: prefer explicit trigger_message_id,
  // otherwise strictly exclude any message created AFTER `run.created_at`
  // (0ms forward tolerance so a +500ms follow-up can never hijack the earlier
  // triggering prompt) and degrade safely to Switch-only on ambiguity.
  let triggeringHumanPrompt: TeamHubMessage | undefined;
  const explicitTriggerId = readTriggerMessageId(latestRun);
  if (explicitTriggerId) {
    const found = orderedMessages.find(
      (msg) =>
        msg.id === explicitTriggerId &&
        msg.message_kind === "conversation" &&
        !msg.card &&
        msg.author.id === currentActorId,
    );
    if (found) {
      triggeringHumanPrompt = found;
    }
  } else if (Number.isFinite(runCreatedMs)) {
    const preRunCandidates: Array<{
      readonly msg: TeamHubMessage;
      readonly msgMs: number;
    }> = [];
    for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
      const msg = orderedMessages[i];
      if (!msg || msg.message_kind !== "conversation" || msg.card) continue;
      const msgMs = Date.parse(msg.created_at);
      if (!Number.isFinite(msgMs)) {
        preRunCandidates.length = 0;
        break;
      }
      // Strict 0ms forward tolerance: any message created after the failed run
      // started is NEVER eligible as the triggering prompt.
      if (msgMs > runCreatedMs) continue;
      if (msg.author.id === targetAgentId) {
        // An agent reply sits after earlier human prompts — stop walking.
        break;
      }
      if (msg.author.id !== currentActorId) {
        // Another human spoke before this run — cannot attribute safely.
        break;
      }
      if (runCreatedMs - msgMs > MAX_TRIGGER_MESSAGE_AGE_MS) {
        break;
      }
      preRunCandidates.push({ msg, msgMs });
      if (preRunCandidates.length >= 2) break;
    }

    if (preRunCandidates.length === 1) {
      triggeringHumanPrompt = preRunCandidates[0]?.msg;
    } else if (preRunCandidates.length >= 2) {
      const newest = preRunCandidates[0]!;
      const prior = preRunCandidates[1]!;
      // Same-second concurrent human prompts have ambiguous ordering -> degrade to Switch-only.
      if (Math.abs(newest.msgMs - prior.msgMs) >= 1_000) {
        triggeringHumanPrompt = newest.msg;
      }
    }
  }

  const failureTurnId = `${latestRun.id}:${latestRun.run_id}:${latestRun.created_at}`;
  const failureKey = `${latestRun.id}:${latestRun.run_id}:${classified.code}:${latestRun.finished_at ?? latestRun.updated_at}`;
  if (dismissedFailureKey && dismissedFailureKey === failureKey) {
    return null;
  }

  const resendablePromptText = triggeringHumanPrompt
    ? extractResendablePromptText(triggeringHumanPrompt, room)
    : undefined;

  return {
    agentId: targetAgentId,
    category: classified.category,
    code: classified.code,
    failureKey,
    failureTurnId,
    ...(resendablePromptText
      ? {
          resendableMessageId: triggeringHumanPrompt?.id,
          resendablePromptText,
        }
      : {}),
    runId: latestRun.run_id,
    runStatusId: latestRun.id,
  };
}

/**
 * Resolves a concise, user-friendly provider name for a non-local model chip.
 */
export function resolveProviderShortName(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
  t: Translate,
): string {
  const trimmed = modelId.trim();
  if (runtimeType === "pi") {
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("localmodels-byok/")) {
      const rest = trimmed.slice("localmodels-byok/".length);
      const firstSegment = rest.split("/")[0]?.toLowerCase() ?? "";
      if (firstSegment && PROVIDER_SHORT_NAME_BY_SLUG[firstSegment]) {
        return PROVIDER_SHORT_NAME_BY_SLUG[firstSegment];
      }
      return t(m.providerShortLocalByok);
    }
    if (lower.startsWith("magpie/")) {
      return t(m.providerShortMagpie);
    }
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx > 0) {
      const slug = trimmed.slice(0, slashIdx).toLowerCase();
      if (PROVIDER_SHORT_NAME_BY_SLUG[slug]) {
        return PROVIDER_SHORT_NAME_BY_SLUG[slug];
      }
      return trimmed.slice(0, slashIdx);
    }
    return t(m.providerShortLocalByok);
  }
  return RUNTIME_PROVIDER_SHORT_NAME[runtimeType] ?? runtimeType;
}

function isRuntimeHealthyForRecovery(
  runtime: LocalComputer["runtimes"][number],
): boolean {
  if (runtime.status !== "ready") return false;
  const health = runtime.health;
  if (!health) return true;
  if (
    health.overall_state === "failed" ||
    health.execution?.state === "failed" ||
    health.communication?.state === "failed" ||
    health.model?.state === "failed"
  ) {
    return false;
  }
  return true;
}

function isSameConfiguredModel(
  runtime: LocalComputer["runtimes"][number],
  candidateModelId: string,
  currentRuntimeType: TeamHubLocalRuntimeType | undefined,
  currentModelId: string | null | undefined,
): boolean {
  if (!currentRuntimeType || runtime.type !== currentRuntimeType) return false;
  const currentTrimmed = (currentModelId ?? "").trim();
  const candidateTrimmed = candidateModelId.trim();
  if (!currentTrimmed || !candidateTrimmed) return false;
  if (currentTrimmed === candidateTrimmed) return true;
  if (
    runtime.type === "pi" &&
    sameLocalPiModel(currentTrimmed, candidateTrimmed)
  ) {
    return true;
  }
  const matchedCurrent = findRuntimeModelMatch(
    runtime.models,
    runtime.type,
    currentTrimmed,
  );
  if (matchedCurrent && matchedCurrent.id === candidateTrimmed) return true;
  return false;
}

interface CandidateDraft {
  readonly candidate: RecoveryModelCandidate;
  readonly isDefault: boolean;
  readonly sameRuntimeAsFailed: boolean;
}

/**
 * Ranks up to 3 backup model candidates purely from already-loaded computer
 * and local-model caches (0 extra polling).
 *
 * Hard invariants:
 * - Target computer MUST be online (`status === "online"`) and not upgrade-locked.
 * - Local candidates on BOTH paths (runtime catalog + library fallback) require
 *   strict verified `loaded`/`idle` match via `resolveVerifiedLocalModelMatch`
 *   (empty catalog, stale/expired library IDs, and unverified prefixes yield 0).
 * - When `strictLocalOnly` (Air-Gap or offline) is true, 0 cloud models are returned.
 * - When `frozenOrigin` is supplied, its `originIsLocal` disclosure and original
 *   failed model exclusion remain pinned for the entire failure turn.
 */
export function buildRecoveryModelCandidates(input: {
  readonly computers: readonly LocalComputer[] | undefined;
  readonly frozenOrigin?: FrozenFailureOrigin;
  readonly localModelsView: LocalModelsView | undefined;
  readonly maxCandidates?: number;
  readonly registration: TeamHubTenantAgent;
  readonly strictLocalOnly: boolean;
  readonly t: Translate;
}): {
  readonly candidates: readonly RecoveryModelCandidate[];
  readonly computedOrigin: FrozenFailureOrigin;
  readonly originIsLocal: boolean;
  readonly totalAvailableAlternatives: number;
} {
  const {
    computers,
    frozenOrigin,
    localModelsView,
    maxCandidates = MAX_RECOVERY_CHIPS,
    registration,
    strictLocalOnly,
    t,
  } = input;

  const placement = registration.runtime?.placement;
  const currentRuntimeType =
    placement?.type === "local" ? placement.runtime_type : undefined;
  const currentComputerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const currentModelId = registration.runtime?.model;

  const computer = currentComputerId
    ? computers?.find((item) => item.computer_id === currentComputerId)
    : undefined;
  const computerRuntimes: readonly LocalComputer["runtimes"][number][] =
    Array.isArray(computer?.runtimes) ? computer.runtimes : [];
  const currentRuntime = computerRuntimes.find(
    (item) => item.type === currentRuntimeType,
  );
  const resolvedCurrentModel =
    currentRuntime && currentRuntimeType
      ? (findRuntimeModelMatch(
          currentRuntime.models,
          currentRuntimeType,
          currentModelId,
        )?.id ?? currentModelId)
      : currentModelId;

  const allCatalogEntries = extractAllCatalogEntries(localModelsView);
  const originRuntimeTypeToEvaluate = frozenOrigin
    ? frozenOrigin.originRuntimeType
    : currentRuntimeType;
  const originModelIdToEvaluate = frozenOrigin
    ? frozenOrigin.originModelId
    : resolvedCurrentModel;
  const evaluatedOriginIsLocal = isLocalModelTarget(
    originRuntimeTypeToEvaluate,
    originModelIdToEvaluate,
    allCatalogEntries,
    registration.actor.id,
  );
  const evidenceFinal =
    evaluatedOriginIsLocal ||
    !isOriginLocalEvidenceInconclusive(
      originRuntimeTypeToEvaluate,
      originModelIdToEvaluate,
      localModelsView,
    );

  const computedOrigin: FrozenFailureOrigin = frozenOrigin
    ? frozenOrigin.originIsLocal
      ? frozenOrigin
      : frozenOrigin.originEvidenceFinal === false && evidenceFinal
        ? {
            originEvidenceFinal: true,
            originIsLocal: evaluatedOriginIsLocal,
            originModelId: frozenOrigin.originModelId,
            originRuntimeType: frozenOrigin.originRuntimeType,
          }
        : frozenOrigin
    : {
        originEvidenceFinal: evidenceFinal,
        originIsLocal: evaluatedOriginIsLocal,
        originModelId: resolvedCurrentModel,
        originRuntimeType: currentRuntimeType,
      };
  const effectiveOrigin = computedOrigin;
  const originIsLocal = effectiveOrigin.originIsLocal;

  // Hard online-computer gate: never recommend stale cached runtimes from an
  // offline or upgrade-blocked Computer.
  if (!computer || computer.status !== "online" || computer.upgrade_required) {
    return {
      candidates: [],
      computedOrigin,
      originIsLocal,
      totalAvailableAlternatives: 0,
    };
  }

  const grants: readonly LocalComputer["workspace_grants"][number][] =
    Array.isArray(computer.workspace_grants) ? computer.workspace_grants : [];
  const boundGrant = placement?.workspace_grant_id
    ? grants.find(
        (item) =>
          item.grant_id === placement.workspace_grant_id &&
          item.mode === "workspace-write",
      )
    : undefined;
  const grant = boundGrant ?? findWritableGrant(computer);
  if (!grant) {
    return {
      candidates: [],
      computedOrigin,
      originIsLocal,
      totalAvailableAlternatives: 0,
    };
  }

  const readyLocalEntries = extractReadyLocalEntries(localModelsView);
  const localDrafts: CandidateDraft[] = [];
  const cloudDrafts: CandidateDraft[] = [];
  const seenKeys = new Set<string>();

  const isExcludedModel = (
    runtime: LocalComputer["runtimes"][number],
    candidateModelId: string,
  ): boolean =>
    isSameConfiguredModel(
      runtime,
      candidateModelId,
      currentRuntimeType,
      currentModelId,
    ) ||
    isSameConfiguredModel(
      runtime,
      candidateModelId,
      effectiveOrigin.originRuntimeType,
      effectiveOrigin.originModelId,
    );

  // Path 1: Online computer's healthy runtimes & catalog models.
  for (const runtime of computerRuntimes) {
    if (!isRuntimeHealthyForRecovery(runtime)) continue;
    const models = Array.isArray(runtime.models) ? runtime.models : [];

    for (const model of models) {
      if (!model?.id) continue;
      if (isExcludedModel(runtime, model.id)) continue;

      const claimsLocal = isLocalCandidateSelector(runtime.type, model.id);
      if (claimsLocal) {
        // Strict verified ready local match: reject empty/missing catalog,
        // unverified ollama/lmstudio prefixes, and stale/expired library IDs.
        const verifiedLocal = matchVerifiedReadyLocal(
          runtime.type,
          model.id,
          registration,
          readyLocalEntries,
        );
        if (!verifiedLocal) continue;

        const dedupeKey = `pi:${normalizeLocalPiModel(verifiedLocal.piModel) ?? verifiedLocal.piModel}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const reasoningEffort = resolveReasoningEffort(
          model,
          runtime.type === currentRuntimeType
            ? registration.runtime.reasoning_effort
            : undefined,
        );

        localDrafts.push({
          candidate: {
            computerId: computer.computer_id,
            isLocal: true,
            key: dedupeKey,
            label: localPiBaseName(verifiedLocal.model),
            localLoaded: verifiedLocal.state === "loaded",
            modelId: verifiedLocal.piModel,
            providerShortName: t(m.localBadge),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            requiresCloudDisclosure: false,
            runtimeType: "pi",
            workspaceGrantId: grant.grant_id,
          },
          isDefault: Boolean(model.is_default),
          sameRuntimeAsFailed:
            runtime.type === effectiveOrigin.originRuntimeType,
        });
        continue;
      }

      if (strictLocalOnly) continue;

      const dedupeKey = `${runtime.type}:${model.id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const reasoningEffort = resolveReasoningEffort(
        model,
        runtime.type === currentRuntimeType
          ? registration.runtime.reasoning_effort
          : undefined,
      );

      cloudDrafts.push({
        candidate: {
          computerId: computer.computer_id,
          isLocal: false,
          key: dedupeKey,
          label: formatRuntimeModel(model, t).name,
          localLoaded: false,
          modelId: model.id,
          providerShortName: resolveProviderShortName(
            runtime.type,
            model.id,
            t,
          ),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          requiresCloudDisclosure: originIsLocal,
          runtimeType: runtime.type,
          workspaceGrantId: grant.grant_id,
        },
        isDefault: Boolean(model.is_default),
        sameRuntimeAsFailed: runtime.type === effectiveOrigin.originRuntimeType,
      });
    }
  }

  // Path 2: Verified ready local library fallback when the online Computer's
  // healthy Pi runtime hasn't yet refreshed its catalog list after a download.
  const readyPiRuntime = computerRuntimes.find(
    (runtime) => runtime.type === "pi" && isRuntimeHealthyForRecovery(runtime),
  );
  if (readyPiRuntime && readyLocalEntries.length > 0) {
    for (const entry of readyLocalEntries) {
      if (isExcludedModel(readyPiRuntime, entry.piModel)) continue;
      const verified = matchVerifiedReadyLocal(
        "pi",
        entry.piModel,
        registration,
        readyLocalEntries,
      );
      if (!verified) continue;
      const normalized =
        normalizeLocalPiModel(verified.piModel) ?? verified.piModel;
      const dedupeKey = `pi:${normalized}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      localDrafts.push({
        candidate: {
          computerId: computer.computer_id,
          isLocal: true,
          key: dedupeKey,
          label: localPiBaseName(verified.model),
          localLoaded: verified.state === "loaded",
          modelId: verified.piModel,
          providerShortName: t(m.localBadge),
          requiresCloudDisclosure: false,
          runtimeType: "pi",
          workspaceGrantId: grant.grant_id,
        },
        isDefault: false,
        sameRuntimeAsFailed: effectiveOrigin.originRuntimeType === "pi",
      });
    }
  }

  localDrafts.sort(
    (a, b) =>
      Number(b.candidate.localLoaded) - Number(a.candidate.localLoaded) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      a.candidate.label.localeCompare(b.candidate.label),
  );

  cloudDrafts.sort(
    (a, b) =>
      Number(a.sameRuntimeAsFailed) - Number(b.sameRuntimeAsFailed) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      a.candidate.providerShortName.localeCompare(
        b.candidate.providerShortName,
      ) ||
      a.candidate.label.localeCompare(b.candidate.label),
  );

  const selected: RecoveryModelCandidate[] = [];
  for (const draft of localDrafts) {
    if (selected.length >= maxCandidates) break;
    selected.push(draft.candidate);
  }

  if (!strictLocalOnly && selected.length < maxCandidates) {
    const usedProviders = new Set<string>();
    const deferredCloud: CandidateDraft[] = [];
    for (const draft of cloudDrafts) {
      if (selected.length >= maxCandidates) break;
      const providerKey = `${draft.candidate.runtimeType}:${draft.candidate.providerShortName}`;
      if (!usedProviders.has(providerKey)) {
        usedProviders.add(providerKey);
        selected.push(draft.candidate);
      } else {
        deferredCloud.push(draft);
      }
    }
    for (const draft of deferredCloud) {
      if (selected.length >= maxCandidates) break;
      selected.push(draft.candidate);
    }
  }

  return {
    candidates: selected,
    computedOrigin,
    originIsLocal,
    totalAvailableAlternatives:
      localDrafts.length + (strictLocalOnly ? 0 : cloudDrafts.length),
  };
}
