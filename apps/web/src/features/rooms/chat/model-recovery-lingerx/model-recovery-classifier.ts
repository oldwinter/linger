import {
  findRuntimeModelMatch,
  managedPiModelSource,
  normalizeLocalPiModel,
  sameLocalPiModel,
} from "@linger/service-kit/local-pi-model";

import {
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  stripExternalGatewayPiPrefix,
} from "@/features/local-models/local-gateway-queries";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { isRunWorking } from "@/features/teamhub/run-status";
import type {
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
  type RuntimeExecutionFailure,
  runtimeStoppedEvent,
} from "../../runtime-status/runtime-presentation-events";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";

export type ModelRecoveryReasonCategory =
  | "rate_limited"
  | "service_busy"
  | "auth_failed"
  | "model_unavailable"
  | "network_offline"
  | "airgap_blocked"
  | "local_engine_unavailable";

export interface ClassifiedModelRecoveryFailure {
  readonly code: RuntimeExecutionFailure["code"];
  readonly category: ModelRecoveryReasonCategory;
}

export interface RecoverableFailedTurn {
  readonly failedRun: TeamHubRunStatus;
  readonly failure: RuntimeExecutionFailure;
  readonly category: ModelRecoveryReasonCategory;
  /** Stable identifier for this specific failure instance (used for dismissal). */
  readonly failureKey: string;
  /** Latest human conversation prompt text to resend on one-click recovery, if resendable. */
  readonly resendablePromptText: string | null;
  readonly resendableMessageId: string | null;
}

export interface RecoveryModelCandidate {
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

const MAX_RECOVERY_CHIPS = 3;
const TURN_CLOCK_SKEW_TOLERANCE_MS = 5_000;
const EXPLICIT_LOCAL_PREFIXES = [
  "localmodels-lib/",
  "localmodels-llm/",
  "ollama/",
  "lmstudio/",
  "omlx/",
] as const;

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
 * Returns whether an agent runtime + model selector is strictly a local
 * on-device model (never routes prompts to an external cloud endpoint).
 */
export function isLocalModelTarget(
  runtimeType: TeamHubLocalRuntimeType | undefined,
  modelId: string | null | undefined,
): boolean {
  if (runtimeType !== "pi") return false;
  const trimmed = (modelId ?? "").trim();
  if (!trimmed) return false;
  if (isExternalGatewayPiModel(trimmed)) return false;
  if (
    isLocalLibraryPiModel(trimmed) ||
    managedPiModelSource(trimmed) === "local"
  )
    return true;
  const lower = trimmed.toLowerCase();
  return EXPLICIT_LOCAL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isUserCanceledRun(
  run: TeamHubRunStatus,
  stoppedEvent: ReturnType<typeof runtimeStoppedEvent>,
): boolean {
  if (stoppedEvent?.outcome === "canceled") return true;
  const reason = run.stop_reason?.trim().toLowerCase();
  if (
    reason === "canceled" ||
    reason === "cancelled" ||
    reason === "aborted" ||
    reason === "user_canceled" ||
    reason === "user_cancelled"
  ) {
    return true;
  }
  return false;
}

/**
 * Extracts any terminal failure attached to the latest Run (either directly on
 * the Run status or on its stopped runtime presentation event), returning a
 * stable key for failure-triggered queue pause. Covers ALL terminal failures
 * (including non-model execution failures), excluding manual cancellations and
 * already-replied runs.
 */
export function resolveLatestTerminalFailureKey(input: {
  readonly agentId?: string;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly runStatuses: readonly TeamHubRunStatus[];
}): string | null {
  const { agentId, eventsByRunStatusId, runStatuses } = input;
  if (!Array.isArray(runStatuses) || runStatuses.length === 0) return null;
  let latest: TeamHubRunStatus | undefined;
  for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
    const candidate = runStatuses[i];
    if (!candidate) continue;
    if (agentId && candidate.agent.id !== agentId) continue;
    latest = candidate;
    break;
  }
  if (!latest || isRunWorking(latest) || latest.replied) return null;
  const stopped = runtimeStoppedEvent(eventsByRunStatusId?.[latest.id]);
  if (isUserCanceledRun(latest, stopped)) return null;
  const failure = latest.failure ?? stopped?.failure;
  if (!failure || failure.code === "interrupted") return null;
  return `${latest.id}:${latest.run_id}:${failure.code}:${latest.finished_at ?? latest.updated_at}`;
}

/**
 * Determines whether the room is currently showing a recoverable latest-turn
 * model/channel failure for an agent the current user has permission to switch.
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
  >;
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

  // Hard room & permission guards: never show on archived, read-only, left,
  // channel, deleted-peer, active-working, or non-switchable agent chats.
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
    if (candidate && candidate.agent.id === targetAgentId) {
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

  // Ensure the latest turn has not already been superseded by a newer agent
  // reply or a newer human prompt sent after this failed run finished.
  const runUpdatedMs = Date.parse(
    latestRun.finished_at ?? latestRun.updated_at,
  );
  const runCreatedMs = Date.parse(latestRun.created_at);
  let latestHumanPrompt: TeamHubMessage | undefined;

  for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
    const msg = orderedMessages[i];
    if (!msg || msg.message_kind !== "conversation" || msg.card) continue;
    const msgMs = Date.parse(msg.created_at);
    if (msg.author.id === targetAgentId) {
      if (
        Number.isFinite(msgMs) &&
        Number.isFinite(runUpdatedMs) &&
        msgMs > runUpdatedMs + TURN_CLOCK_SKEW_TOLERANCE_MS
      ) {
        return null;
      }
      // Reached an earlier agent reply before any human prompt for this failed turn.
      if (!latestHumanPrompt) break;
    }
    if (msg.author.id === currentActorId && !latestHumanPrompt) {
      // If a newer human message was sent well after the failed run finished,
      // wait for its own run rather than surfacing an older turn's failure.
      if (
        Number.isFinite(msgMs) &&
        Number.isFinite(runUpdatedMs) &&
        msgMs > runUpdatedMs + TURN_CLOCK_SKEW_TOLERANCE_MS
      ) {
        return null;
      }
      if (
        !Number.isFinite(msgMs) ||
        !Number.isFinite(runCreatedMs) ||
        runCreatedMs >= msgMs - TURN_CLOCK_SKEW_TOLERANCE_MS ||
        runUpdatedMs >= msgMs - TURN_CLOCK_SKEW_TOLERANCE_MS
      ) {
        latestHumanPrompt = msg;
      }
      break;
    }
  }

  const failureKey = `${latestRun.id}:${latestRun.run_id}:${classified.code}:${latestRun.finished_at ?? latestRun.updated_at}`;
  if (dismissedFailureKey && dismissedFailureKey === failureKey) {
    return null;
  }

  const trimmedPrompt =
    typeof latestHumanPrompt?.raw_message === "string"
      ? latestHumanPrompt.raw_message.trim()
      : "";
  const hasAttachments =
    Array.isArray(latestHumanPrompt?.attachments) &&
    latestHumanPrompt.attachments.length > 0;
  const resendablePromptText =
    trimmedPrompt.length > 0 && !hasAttachments ? trimmedPrompt : null;

  return {
    category: classified.category,
    failedRun: latestRun,
    failure,
    failureKey,
    resendableMessageId: resendablePromptText
      ? (latestHumanPrompt?.id ?? null)
      : null,
    resendablePromptText,
  };
}

export function resolveProviderShortName(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
  t: Translate,
): string {
  if (runtimeType !== "pi") {
    return RUNTIME_PROVIDER_SHORT_NAME[runtimeType];
  }
  const trimmed = modelId.trim();
  if (isExternalGatewayPiModel(trimmed)) {
    const inner = stripExternalGatewayPiPrefix(trimmed);
    const slash = inner.indexOf("/");
    if (slash > 0) {
      const slug = inner.slice(0, slash).toLowerCase();
      if (Object.hasOwn(PROVIDER_SHORT_NAME_BY_SLUG, slug)) {
        return PROVIDER_SHORT_NAME_BY_SLUG[slug]!;
      }
    }
    return t(m.providerShortMagpie);
  }
  const withoutByok = trimmed.replace(/^localmodels-byok\//i, "");
  const slash = withoutByok.indexOf("/");
  if (slash > 0) {
    const slug = withoutByok.slice(0, slash).toLowerCase();
    if (Object.hasOwn(PROVIDER_SHORT_NAME_BY_SLUG, slug)) {
      return PROVIDER_SHORT_NAME_BY_SLUG[slug]!;
    }
    return slug.charAt(0).toUpperCase() + slug.slice(1);
  }
  return t(m.providerShortLocalByok);
}

function isSameConfiguredModel(
  runtime: LocalComputer["runtimes"][number],
  candidateModelId: string,
  currentRuntimeType: TeamHubLocalRuntimeType | undefined,
  currentModelId: string,
): boolean {
  if (runtime.type !== currentRuntimeType) return false;
  if (candidateModelId === currentModelId) return true;
  if (
    runtime.type === "pi" &&
    sameLocalPiModel(candidateModelId, currentModelId)
  ) {
    return true;
  }
  const matchedCurrent = findRuntimeModelMatch(
    runtime.models,
    runtime.type,
    currentModelId,
  );
  return matchedCurrent?.id === candidateModelId;
}

function isRuntimeHealthyForRecovery(
  runtime: LocalComputer["runtimes"][number],
): boolean {
  if (runtime.status !== "ready") return false;
  if (runtime.health?.overall_state === "failed") return false;
  if (runtime.health?.model?.state === "failed") return false;
  return true;
}

interface CandidateDraft {
  readonly candidate: RecoveryModelCandidate;
  readonly isDefault: boolean;
  readonly sameRuntimeAsFailed: boolean;
}

/**
 * Builds up to 3 ranked alternative model chips purely from already-loaded
 * local computer & local models caches (zero extra network requests or polling).
 *
 * Ranking rules:
 * 1. Ready on-device local models first (`loaded` before `idle`).
 * 2. Configured & healthy cloud models next (cross-runtime providers first,
 *    diverse across runtimes), STRICTLY OMITTED when `strictLocalOnly` is true.
 * 3. When the failing model was local (`originIsLocal`), every cloud candidate
 *    carries `requiresCloudDisclosure: true` so the UI labels it explicitly
 *    ("Cloud · <Provider>") and never switches silently.
 */
export function buildRecoveryModelCandidates(input: {
  readonly computers: readonly LocalComputer[] | undefined;
  readonly localModelsView?: LocalModelsView;
  readonly maxCandidates?: number;
  readonly registration: TeamHubTenantAgent;
  readonly strictLocalOnly: boolean;
  readonly t: Translate;
}): {
  readonly candidates: readonly RecoveryModelCandidate[];
  readonly originIsLocal: boolean;
  readonly totalAvailableAlternatives: number;
} {
  const {
    computers,
    localModelsView,
    maxCandidates = MAX_RECOVERY_CHIPS,
    registration,
    strictLocalOnly,
    t,
  } = input;

  const placement = registration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const currentRuntimeType =
    placement?.type === "local" ? placement.runtime_type : undefined;
  const currentModelId = registration.runtime?.model ?? "";

  const computer: LocalComputer | undefined = Array.isArray(computers)
    ? computers.find((item: LocalComputer) => item.computer_id === computerId)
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
  const originIsLocal = isLocalModelTarget(
    currentRuntimeType,
    resolvedCurrentModel,
  );

  if (!computer || computer.upgrade_required) {
    return {
      candidates: [],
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
      originIsLocal,
      totalAvailableAlternatives: 0,
    };
  }

  const localLibraryByNormalizedPi = new Map<string, LocalModel>();
  if (localModelsView?.available && Array.isArray(localModelsView.models)) {
    for (const entry of localModelsView.models) {
      const piModel = entry?.model?.pi_model;
      if (!piModel) continue;
      const normalized = normalizeLocalPiModel(piModel);
      if (normalized) {
        localLibraryByNormalizedPi.set(normalized, entry.model);
      }
    }
  }

  const localDrafts: CandidateDraft[] = [];
  const cloudDrafts: CandidateDraft[] = [];
  const seenKeys = new Set<string>();

  const runtimes = computerRuntimes;
  for (const runtime of runtimes) {
    if (!isRuntimeHealthyForRecovery(runtime)) continue;
    const models = Array.isArray(runtime.models) ? runtime.models : [];

    for (const model of models) {
      if (!model?.id) continue;
      if (
        isSameConfiguredModel(
          runtime,
          model.id,
          currentRuntimeType,
          currentModelId,
        )
      ) {
        continue;
      }

      const isLocal = isLocalModelTarget(runtime.type, model.id);
      if (strictLocalOnly && !isLocal) continue;

      let localLoaded = false;
      let displayLabel = formatRuntimeModel(model, t).name;

      if (isLocal) {
        const normalized = normalizeLocalPiModel(model.id);
        const libraryModel = normalized
          ? localLibraryByNormalizedPi.get(normalized)
          : undefined;
        if (localModelsView) {
          if (!localModelsView.available) continue;
          if (libraryModel) {
            if (
              libraryModel.state !== "loaded" &&
              libraryModel.state !== "idle"
            ) {
              continue;
            }
            localLoaded = libraryModel.state === "loaded";
            displayLabel = localPiBaseName(libraryModel);
          }
        }
      }

      const dedupeKey = isLocal
        ? `pi:${normalizeLocalPiModel(model.id) ?? model.id}`
        : `${runtime.type}:${model.id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const reasoningEffort = resolveReasoningEffort(
        model,
        runtime.type === currentRuntimeType
          ? registration.runtime.reasoning_effort
          : undefined,
      );

      const candidate: RecoveryModelCandidate = {
        computerId: computer.computer_id,
        isLocal,
        key: dedupeKey,
        label: displayLabel,
        localLoaded,
        modelId: model.id,
        providerShortName: isLocal
          ? t(m.localBadge)
          : resolveProviderShortName(runtime.type, model.id, t),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        requiresCloudDisclosure: originIsLocal && !isLocal,
        runtimeType: runtime.type,
        workspaceGrantId: grant.grant_id,
      };

      const draft: CandidateDraft = {
        candidate,
        isDefault: Boolean(model.is_default),
        sameRuntimeAsFailed: runtime.type === currentRuntimeType,
      };
      if (isLocal) {
        localDrafts.push(draft);
      } else {
        cloudDrafts.push(draft);
      }
    }
  }

  // Also include ready local library models if the Pi runtime is ready even
  // when its catalog list has not yet reflected the newly downloaded model.
  const readyPiRuntime = runtimes.find(
    (runtime) => runtime.type === "pi" && isRuntimeHealthyForRecovery(runtime),
  );
  if (
    readyPiRuntime &&
    localModelsView?.available &&
    Array.isArray(localModelsView.models)
  ) {
    for (const entry of localModelsView.models) {
      const lm = entry?.model;
      if (!lm?.pi_model) continue;
      if (lm.state !== "loaded" && lm.state !== "idle") continue;
      if (
        isSameConfiguredModel(
          readyPiRuntime,
          lm.pi_model,
          currentRuntimeType,
          currentModelId,
        )
      ) {
        continue;
      }
      const normalized = normalizeLocalPiModel(lm.pi_model) ?? lm.pi_model;
      const dedupeKey = `pi:${normalized}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      localDrafts.push({
        candidate: {
          computerId: computer.computer_id,
          isLocal: true,
          key: dedupeKey,
          label: localPiBaseName(lm),
          localLoaded: lm.state === "loaded",
          modelId: lm.pi_model,
          providerShortName: t(m.localBadge),
          requiresCloudDisclosure: false,
          runtimeType: "pi",
          workspaceGrantId: grant.grant_id,
        },
        isDefault: false,
        sameRuntimeAsFailed: currentRuntimeType === "pi",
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

  // Pick diverse providers among cloud candidates first (1 per runtime/provider
  // pass) so 2-3 chips cover distinct fallbacks rather than duplicating one vendor.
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
    originIsLocal,
    totalAvailableAlternatives:
      localDrafts.length + (strictLocalOnly ? 0 : cloudDrafts.length),
  };
}
