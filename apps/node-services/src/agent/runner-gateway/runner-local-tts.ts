import type {
  CapabilityLocalTtsActionAccepted,
  CapabilityLocalTtsActionRefused,
  CapabilityLocalTtsStreamChunk,
  CapabilityLocalTtsStreamFailed,
  CapabilityLocalTtsStreamSucceeded,
  CapabilityLocalTtsSynthesizeFailed,
  CapabilityLocalTtsSynthesizeSucceeded,
  DaemonToAgentEnvelope,
  LocalSpeechEffectiveDevice,
  LocalSpeechModelState,
  LocalSpeechRequestedDevice,
  LocalTtsActionRefusal,
  LocalTtsFallbackReason,
  LocalTtsModel,
  LocalTtsResponseFormat,
  LocalTtsSnapshot,
  LocalTtsVoice,
  RunnerLocalTts as RunnerLocalTtsFrame,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import {
  CompanionLocalTtsReferenceError,
  CompanionLocalTtsUnavailableError,
  type CompanionLocalTtsRequest,
  type CompanionLocalTtsResult,
  type CompanionLocalTtsSpeakerRole,
} from "../../companion-local-tts.js";
import {
  assertSafeReferenceAudioPathSyntax,
  isClonedVoiceProfileId,
  isSafeLocalTtsVoiceId,
} from "../../companion-tts-reference.js";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_LOCAL_TTS_REFERENCE_AUDIO_COMPUTER_VERSION,
  FIRST_LOCAL_TTS_STREAM_COMPUTER_VERSION,
  FIRST_LOCAL_VOICE_TTS_COMPUTER_VERSION,
  FIRST_MODEL_INVOKE_DELTA_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { RunnerSnapshotRelay } from "./runner-snapshot-relay.js";

export type LocalTtsActionKind =
  | "download"
  | "cancel"
  | "remove"
  | "load"
  | "unload"
  | "configure"
  | "refresh";

/** One action on an owned Computer's local TTS library or runtime. */
export interface LocalTtsActionCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalTtsActionKind;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly responseFormat?: LocalTtsResponseFormat;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly language?: string;
  readonly includeGpuEngine?: boolean;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** The Computer's immediate answer; progress arrives as snapshots. */
export type LocalTtsActionAck =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "refused"; readonly refusal: LocalTtsActionRefusal };

/** One local TTS synthesis request relayed to an owned Computer. */
export interface LocalTtsSynthesizeCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly input: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly referenceAudioPath?: string;
  readonly speed?: number;
  readonly responseFormat?: LocalTtsResponseFormat;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly instructions?: string;
  readonly contextId?: string;
  readonly signal?: AbortSignal;
}

/** Synthesis result returned from the Computer's local TTS sidecar. */
export interface LocalTtsSynthesizeResult {
  readonly audioWavBase64: string;
  readonly contentType: string;
  readonly sampleRate: number;
  readonly durationSeconds: number;
  readonly model: string;
  readonly voice: string;
  readonly requestedDevice: LocalSpeechRequestedDevice;
  readonly effectiveDevice?: LocalSpeechEffectiveDevice;
  readonly fallbackReason?: LocalTtsFallbackReason;
}

/** One streaming local TTS request relayed to an owned Computer. */
export interface LocalTtsStreamCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly input: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly referenceAudioPath?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly instructions?: string;
  readonly contextId?: string;
  readonly signal?: AbortSignal;
}

/** Opened PCM16 stream returned once chunk 0 arrives from the Computer. */
export interface LocalTtsStreamStart {
  readonly sampleRate: number;
  readonly model?: string;
  readonly voice?: string;
  readonly requestedDevice?: LocalSpeechRequestedDevice;
  readonly effectiveDevice?: LocalSpeechEffectiveDevice;
  readonly fallbackReason?: LocalTtsFallbackReason;
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: () => void;
}

/** The Computer did not answer a local-tts action before it expired. */
export class LocalTtsActionTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the local-tts action");
    this.name = "LocalTtsActionTimeoutError";
  }
}

/** The Computer did not answer a local TTS synthesis request in time. */
export class LocalTtsSynthesizeTimeoutError extends Error {
  constructor() {
    super("Local Computer did not finish local TTS synthesis in time");
    this.name = "LocalTtsSynthesizeTimeoutError";
  }
}

/** The Computer reported a local TTS synthesis failure. */
export class LocalTtsSynthesizeFailedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalTtsSynthesizeFailedError";
  }
}

type LocalTtsActionOutcome =
  | CapabilityLocalTtsActionAccepted
  | CapabilityLocalTtsActionRefused;

type LocalTtsSynthesizeOutcome =
  | CapabilityLocalTtsSynthesizeSucceeded
  | CapabilityLocalTtsSynthesizeFailed;

type LocalTtsStreamOutcome =
  | CapabilityLocalTtsStreamSucceeded
  | CapabilityLocalTtsStreamFailed;

interface ActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: LocalTtsActionKind;
  readonly modelId: string | undefined;
  readonly resolve: (outcome: LocalTtsActionOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface SynthesizeWaiter {
  readonly connection: ConnectedRunner;
  readonly resolve: (outcome: LocalTtsSynthesizeOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface StreamWaiter {
  readonly connection: ConnectedRunner;
  readonly commandId: string;
  nextSeq: number;
  started: boolean;
  closed: boolean;
  /** Whether execute:local_tts_stream has finished sending to the current Runner. */
  sent: boolean;
  /** Cancel was requested while execute:local_tts_stream was still in-flight on the transport. */
  cancelPending: boolean;
  cancelSent: boolean;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  readonly resolveStart: (started: LocalTtsStreamStart) => void;
  readonly rejectStart: (error: unknown) => void;
  readonly sendCancel: () => void;
  readonly resetIdleTimer: () => void;
  readonly clearFirstChunkTimer: () => void;
  readonly cleanup: () => void;
}

const MAX_ACTION_ACK_WAIT_MS = 30_000;
const LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS = 60_000;
const LOCAL_TTS_STREAM_IDLE_TIMEOUT_MS = 30_000;
export const LOCAL_TTS_STREAM_MAX_DURATION_MS = 5 * 60_000;
export const LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS = 256;

const SYNTHETIC_VOICE_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "default",
  "another_me",
  "podcast_host",
  "co_host",
]);

function isReadyModelState(state: LocalSpeechModelState): boolean {
  return state === "loaded" || state === "idle" || state === "loading";
}

function isSyntheticVoiceIdentifier(voice: string): boolean {
  const normalized = voice.trim().toLowerCase();
  return !normalized || SYNTHETIC_VOICE_PLACEHOLDERS.has(normalized);
}

function normalizeLanguagePrefix(language: string | undefined): string {
  const trimmed = language?.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.split(/[-_]/u)[0] ?? "";
}

function voiceMatchesLanguage(
  voice: LocalTtsVoice,
  languagePrefix: string,
): boolean {
  if (!languagePrefix) return true;
  const voiceLang = normalizeLanguagePrefix(voice.language);
  return voiceLang === languagePrefix;
}

function resolveCompanionModel(
  snapshot: LocalTtsSnapshot | undefined,
  requestedModelId: string | undefined,
  wantsVoiceClone = false,
): { readonly modelId?: string; readonly model?: LocalTtsModel } {
  if (!snapshot) {
    return requestedModelId ? { modelId: requestedModelId } : {};
  }
  const readyModels = snapshot.models.filter((model) =>
    isReadyModelState(model.state),
  );
  if (readyModels.length === 0) {
    const fallbackId =
      snapshot.runtime?.active_model ??
      snapshot.config?.model_id ??
      requestedModelId;
    return fallbackId ? { modelId: fallbackId } : {};
  }
  const findReady = (
    pool: readonly LocalTtsModel[],
    id: string | undefined,
  ): LocalTtsModel | undefined =>
    id ? pool.find((model) => model.id === id) : undefined;

  const cloneReadyModels = wantsVoiceClone
    ? readyModels.filter((model) => model.supports_clone === true)
    : [];
  const preferredPool =
    cloneReadyModels.length > 0 ? cloneReadyModels : readyModels;

  const chosen =
    findReady(preferredPool, requestedModelId) ??
    findReady(preferredPool, snapshot.runtime?.active_model) ??
    findReady(preferredPool, snapshot.config?.model_id) ??
    preferredPool.find((model) => model.active) ??
    preferredPool.find((model) => model.state === "loaded") ??
    preferredPool[0];

  return chosen ? { modelId: chosen.id, model: chosen } : {};
}

function resolveCompanionVoice(
  snapshot: LocalTtsSnapshot | undefined,
  selectedModel: LocalTtsModel | undefined,
  requestedVoice: string | undefined,
  speakerRole: CompanionLocalTtsSpeakerRole | undefined,
  language: string | undefined,
  referenceAudioPath: string | undefined,
): string | undefined {
  const voices = selectedModel?.voices ?? [];
  const trimmedRequested = requestedVoice?.trim();

  if (
    referenceAudioPath &&
    trimmedRequested &&
    !isSyntheticVoiceIdentifier(trimmedRequested) &&
    isSafeLocalTtsVoiceId(trimmedRequested)
  ) {
    return trimmedRequested;
  }

  if (
    !referenceAudioPath &&
    isClonedVoiceProfileId(trimmedRequested) &&
    !voices.some((entry) => entry.id === trimmedRequested)
  ) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_missing",
      422,
      `Cloned voice profile "${trimmedRequested}" cannot be synthesized because its reference audio path is missing or unavailable`,
    );
  }

  if (voices.length === 0) {
    if (trimmedRequested && !isSyntheticVoiceIdentifier(trimmedRequested)) {
      return trimmedRequested;
    }
    return (
      snapshot?.config?.voice ??
      snapshot?.runtime?.default_voice ??
      selectedModel?.default_voice
    );
  }

  if (
    trimmedRequested &&
    !isSyntheticVoiceIdentifier(trimmedRequested) &&
    voices.some((entry) => entry.id === trimmedRequested)
  ) {
    return trimmedRequested;
  }

  const languagePrefix = normalizeLanguagePrefix(language);
  const findVoice = (id: string | undefined): LocalTtsVoice | undefined =>
    id ? voices.find((entry) => entry.id === id) : undefined;

  const primaryVoice =
    findVoice(snapshot?.config?.voice) ??
    findVoice(snapshot?.runtime?.default_voice) ??
    findVoice(selectedModel?.default_voice) ??
    (languagePrefix
      ? voices.find((entry) => voiceMatchesLanguage(entry, languagePrefix))
      : undefined) ??
    voices[0];

  if (speakerRole === "co_host" && primaryVoice) {
    const distinctVoices = voices.filter(
      (entry) => entry.id !== primaryVoice.id,
    );
    if (distinctVoices.length > 0) {
      const langMatched = languagePrefix
        ? distinctVoices.filter((entry) =>
            voiceMatchesLanguage(entry, languagePrefix),
          )
        : [];
      const candidatePool =
        langMatched.length > 0 ? langMatched : distinctVoices;
      const primaryGender = primaryVoice.gender?.trim().toLowerCase();
      const contrastingGender = primaryGender
        ? candidatePool.find((entry) => {
            const candidateGender = entry.gender?.trim().toLowerCase();
            return Boolean(
              candidateGender && candidateGender !== primaryGender,
            );
          })
        : undefined;
      return (contrastingGender ?? candidatePool[0])?.id;
    }
  }

  return primaryVoice?.id;
}

function rankCompanionConnection(connection: ConnectedRunner): number {
  const snapshot = connection.localTtsSnapshot;
  if (!snapshot) return 2;
  if (!snapshot.available) return -1;
  if (
    snapshot.runtime?.running ||
    snapshot.runtime?.state === "loaded" ||
    snapshot.models.some((model) => model.state === "loaded")
  ) {
    return 4;
  }
  if (snapshot.models.some((model) => isReadyModelState(model.state))) {
    return 3;
  }
  if (
    snapshot.models.length === 0 &&
    Boolean(snapshot.runtime?.active_model || snapshot.config?.model_id)
  ) {
    return 1;
  }
  return 0;
}

/**
 * Relays a Computer's local TTS snapshots to TeamHub, local TTS library
 * actions to the Computer, and speech synthesis requests over the Runner
 * Gateway WebSocket.
 */
export class RunnerLocalTts {
  readonly #actionWaiters = new Map<string, ActionWaiter>();

  readonly #synthesizeWaiters = new Map<string, SynthesizeWaiter>();

  readonly #streamWaiters = new Map<string, StreamWaiter>();

  readonly #relayOwners = new Map<string, ConnectedRunner>();

  readonly #snapshotRelay: RunnerSnapshotRelay<LocalTtsSnapshot>;

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {
    this.#snapshotRelay = new RunnerSnapshotRelay(
      "runner.local_tts.record_failed",
      async (computerId, snapshot) => {
        await this.context.computerRegistry?.recordLocalTts?.(
          computerId,
          snapshot,
        );
      },
    );
  }

  receiveSnapshot(
    connection: ConnectedRunner,
    frame: RunnerLocalTtsFrame,
  ): void {
    if (frame.revision <= connection.localTtsRevision) {
      logAgentEvent("warn", "runner.local_tts.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.localTtsRevision,
      });
      return;
    }
    connection.localTtsRevision = frame.revision;
    connection.localTtsSnapshot = frame.local_tts;
    this.#enqueueSnapshot(connection, frame.local_tts);
  }

  async act(command: LocalTtsActionCommand): Promise<LocalTtsActionAck> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_tts_action",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      action: command.action,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.voice === undefined ? {} : { voice: command.voice }),
      ...(command.speed === undefined ? {} : { speed: command.speed }),
      ...(command.responseFormat === undefined
        ? {}
        : { response_format: command.responseFormat }),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.language === undefined ? {} : { language: command.language }),
      ...(command.includeGpuEngine === undefined
        ? {}
        : { include_gpu_engine: command.includeGpuEngine }),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalTtsActionOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(0, Date.parse(command.expiresAt) - Date.now()),
      );
      timer = setTimeout(
        () => reject(new LocalTtsActionTimeoutError()),
        waitMs,
      );
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#actionWaiters.set(commandId, {
        connection,
        action: command.action,
        modelId: command.modelId,
        resolve,
        reject,
      });
    });
    let result: LocalTtsActionOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#actionWaiters.delete(commandId);
    }
    return result.outcome === "accepted"
      ? { outcome: "accepted" }
      : { outcome: "refused", refusal: result.refusal };
  }

  async synthesize(
    command: LocalTtsSynthesizeCommand,
  ): Promise<LocalTtsSynthesizeResult> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    const validatedReferenceAudioPath =
      command.referenceAudioPath !== undefined
        ? assertSafeReferenceAudioPathSyntax(command.referenceAudioPath)
        : undefined;
    if (
      validatedReferenceAudioPath !== undefined &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_TTS_REFERENCE_AUDIO_COMPUTER_VERSION,
      )
    ) {
      throw new LocalTtsSynthesizeFailedError(
        "VOICE_CLONE_UNSUPPORTED",
        "Connected local Computer must be upgraded to 0.82.0 or newer to synthesize cloned voices with reference audio",
        false,
      );
    }
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS,
    ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_tts_synthesize",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      input: command.input,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.voice === undefined ? {} : { voice: command.voice }),
      ...(validatedReferenceAudioPath === undefined
        ? {}
        : { reference_audio_path: validatedReferenceAudioPath }),
      ...(command.speed === undefined ? {} : { speed: command.speed }),
      ...(command.responseFormat === undefined
        ? {}
        : { response_format: command.responseFormat }),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.instructions === undefined
        ? {}
        : { instructions: command.instructions }),
      ...(command.contextId !== undefined &&
      isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_MODEL_INVOKE_DELTA_COMPUTER_VERSION,
      )
        ? { context_id: command.contextId }
        : {}),
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalTtsSynthesizeOutcome>(
      (resolve, reject) => {
        timer = setTimeout(
          () => reject(new LocalTtsSynthesizeTimeoutError()),
          LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#synthesizeWaiters.set(commandId, {
          connection,
          resolve,
          reject,
        });
      },
    );
    let result: LocalTtsSynthesizeOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#synthesizeWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalTtsSynthesizeFailedError(
        result.error_code,
        result.error_message || "Local TTS synthesis failed",
        result.retryable === true,
      );
    }
    return {
      audioWavBase64: result.audio_wav_base64,
      contentType: result.content_type,
      sampleRate: result.sample_rate,
      durationSeconds: result.duration_seconds,
      model: result.model,
      voice: result.voice,
      requestedDevice: result.requested_device,
      ...(result.effective_device === undefined
        ? {}
        : { effectiveDevice: result.effective_device }),
      ...(result.fallback_reason === undefined
        ? {}
        : { fallbackReason: result.fallback_reason }),
    };
  }

  /**
   * Selects the best connected Computer with a ready local TTS runtime and
   * synthesizes audio for the Voice Companion worker (Commute Briefing and
   * Bot FM DJ drops), automatically choosing an installed model and distinct
   * dual-host voices when `speakerRole === "co_host"`.
   */
  async synthesizeCompanion(
    request: CompanionLocalTtsRequest,
  ): Promise<CompanionLocalTtsResult> {
    request.signal?.throwIfAborted();
    let bestConnection: ConnectedRunner | undefined;
    let bestRank = 0;
    let sawCapableOnline = false;
    let sawExplicitUnavailable = false;
    let sawInstalledMissing = false;

    for (const connection of this.owners.connections().allConnections()) {
      if (!isServingConnection(connection)) continue;
      if (connection.tenantOwners.size === 0) continue;
      if (
        !isComputerVersionAtLeast(
          connection.hello.daemon_version,
          FIRST_LOCAL_VOICE_TTS_COMPUTER_VERSION,
        )
      ) {
        continue;
      }
      sawCapableOnline = true;
      const rank = rankCompanionConnection(connection);
      if (rank < 0) {
        sawExplicitUnavailable = true;
        continue;
      }
      if (rank === 0) {
        sawInstalledMissing = true;
        continue;
      }
      if (!bestConnection || rank > bestRank) {
        bestConnection = connection;
        bestRank = rank;
      }
    }

    if (!bestConnection) {
      if (!sawCapableOnline) {
        throw new CompanionLocalTtsUnavailableError(
          "No online local Computer supports local TTS",
        );
      }
      if (sawInstalledMissing) {
        throw new CompanionLocalTtsUnavailableError(
          "No local TTS model is installed on the connected Computer",
        );
      }
      if (sawExplicitUnavailable) {
        throw new CompanionLocalTtsUnavailableError(
          "Local TTS is unavailable on the connected Computer",
        );
      }
      throw new CompanionLocalTtsUnavailableError(
        "Local TTS is not ready on the connected Computer",
      );
    }

    const ownerEntry = bestConnection.tenantOwners.entries().next().value;
    if (!ownerEntry) {
      throw new CompanionLocalTtsUnavailableError(
        "Connected local Computer has no bound tenant owner",
      );
    }
    const [tenantId, ownerActorId] = ownerEntry;
    const validatedReferenceAudioPath =
      request.referenceAudioPath !== undefined
        ? assertSafeReferenceAudioPathSyntax(request.referenceAudioPath)
        : undefined;
    const snapshot = bestConnection.localTtsSnapshot;
    const { modelId, model } = resolveCompanionModel(
      snapshot,
      request.modelId,
      Boolean(validatedReferenceAudioPath),
    );
    const voice = resolveCompanionVoice(
      snapshot,
      model,
      request.voice,
      request.speakerRole,
      request.language,
      validatedReferenceAudioPath,
    );

    try {
      const result = await this.synthesize({
        tenantId,
        ownerActorId,
        computerId: bestConnection.runnerId,
        input: request.input,
        ...(modelId ? { modelId } : {}),
        ...(voice ? { voice } : {}),
        ...(validatedReferenceAudioPath
          ? { referenceAudioPath: validatedReferenceAudioPath }
          : {}),
        ...(request.speed !== undefined ? { speed: request.speed } : {}),
        responseFormat: "wav",
        signal: request.signal,
      });
      return {
        audioWavBase64: result.audioWavBase64,
        contentType: result.contentType,
        sampleRate: result.sampleRate,
        durationSeconds: result.durationSeconds,
        model: result.model,
        voice: result.voice,
      };
    } catch (error) {
      if (request.signal?.aborted) {
        throw error;
      }
      if (
        error instanceof LocalTtsSynthesizeFailedError &&
        error.code === "VOICE_CLONE_UNSUPPORTED"
      ) {
        throw new CompanionLocalTtsReferenceError(
          "voice_clone_unsupported",
          501,
          error.message,
          { cause: error },
        );
      }
      if (
        error instanceof LocalComputerOfflineError ||
        error instanceof LocalComputerNotFoundError ||
        error instanceof LocalComputerCapabilityError ||
        error instanceof LocalTtsSynthesizeTimeoutError ||
        error instanceof LocalTtsSynthesizeFailedError
      ) {
        throw new CompanionLocalTtsUnavailableError(
          error.message,
          error instanceof LocalTtsSynthesizeFailedError
            ? error.code
            : "local_tts_not_ready",
          { cause: error },
        );
      }
      throw error;
    }
  }

  async stream(command: LocalTtsStreamCommand): Promise<LocalTtsStreamStart> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_TTS_STREAM_COMPUTER_VERSION,
      )
    ) {
      throw new LocalTtsSynthesizeFailedError(
        "LOCAL_TTS_STREAM_UNSUPPORTED",
        "Local Computer does not support streaming local TTS",
        false,
      );
    }
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + LOCAL_TTS_STREAM_MAX_DURATION_MS,
    ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_tts_stream",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      input: command.input,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.voice === undefined ? {} : { voice: command.voice }),
      ...(command.speed === undefined ? {} : { speed: command.speed }),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.instructions === undefined
        ? {}
        : { instructions: command.instructions }),
      ...(command.contextId !== undefined &&
      isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_MODEL_INVOKE_DELTA_COMPUTER_VERSION,
      )
        ? { context_id: command.contextId }
        : {}),
    });

    const signal = command.signal;
    let firstChunkTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let maxDurationTimer: ReturnType<typeof setTimeout> | undefined;
    let waiter!: StreamWaiter;
    const onAbort = (): void => {
      if (waiter.closed) return;
      waiter.closed = true;
      waiter.cleanup();
      waiter.sendCancel();
      const reason = signal?.reason ?? new Error("Local TTS stream aborted");
      if (!waiter.started) {
        waiter.rejectStart(reason);
      } else {
        try {
          waiter.controller?.error(reason);
        } catch {
          // Consumer already closed or canceled the stream.
        }
      }
    };

    const startPromise = new Promise<LocalTtsStreamStart>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(firstChunkTimer);
        firstChunkTimer = undefined;
        clearTimeout(idleTimer);
        idleTimer = undefined;
        clearTimeout(maxDurationTimer);
        maxDurationTimer = undefined;
        signal?.removeEventListener("abort", onAbort);
        this.#streamWaiters.delete(commandId);
      };
      const sendCancel = (): void => {
        if (waiter.cancelSent || !connection.connected) return;
        if (!waiter.sent) {
          waiter.cancelPending = true;
          return;
        }
        waiter.cancelSent = true;
        const cancelEnvelope = parseAgentToDaemonEnvelope({
          type: "cancel",
          target: "local_tts_stream",
          protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
          command_id: this.context.createId(),
          stream_command_id: commandId,
          runner_id: command.computerId,
          connection_epoch: connection.connectionEpoch,
        });
        void this.owners
          .connections()
          .sendToCurrentRunner(cancelEnvelope)
          .catch(() => undefined);
      };
      const resetIdleTimer = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (waiter.closed) return;
          waiter.closed = true;
          cleanup();
          sendCancel();
          try {
            waiter.controller?.error(new LocalTtsSynthesizeTimeoutError());
          } catch {
            // Consumer already closed or canceled the stream.
          }
        }, LOCAL_TTS_STREAM_IDLE_TIMEOUT_MS);
        idleTimer.unref();
      };
      firstChunkTimer = setTimeout(() => {
        if (waiter.closed || waiter.started) return;
        waiter.closed = true;
        cleanup();
        sendCancel();
        reject(new LocalTtsSynthesizeTimeoutError());
      }, LOCAL_TTS_SYNTHESIZE_TIMEOUT_MS);
      firstChunkTimer.unref();
      maxDurationTimer = setTimeout(() => {
        if (waiter.closed) return;
        waiter.closed = true;
        cleanup();
        sendCancel();
        const timeoutErr = new LocalTtsSynthesizeTimeoutError();
        if (!waiter.started) {
          reject(timeoutErr);
        } else {
          try {
            waiter.controller?.error(timeoutErr);
          } catch {
            // Consumer already closed or canceled the stream.
          }
        }
      }, LOCAL_TTS_STREAM_MAX_DURATION_MS);
      maxDurationTimer.unref();

      waiter = {
        connection,
        commandId,
        nextSeq: 0,
        started: false,
        closed: false,
        sent: false,
        cancelPending: false,
        cancelSent: false,
        resolveStart: resolve,
        rejectStart: reject,
        sendCancel,
        resetIdleTimer,
        clearFirstChunkTimer: () => {
          clearTimeout(firstChunkTimer);
          firstChunkTimer = undefined;
        },
        cleanup,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#streamWaiters.set(commandId, waiter);
    });
    startPromise.catch(() => undefined);

    try {
      await this.owners.connections().sendToCurrentRunner(envelope);
      waiter.sent = true;
      if (waiter.cancelPending) {
        waiter.cancelPending = false;
        waiter.sendCancel();
      }
      return await startPromise;
    } catch (error) {
      waiter.cancelPending = false;
      if (!waiter.closed) {
        waiter.closed = true;
        waiter.cleanup();
        if (waiter.started) {
          if (waiter.sent) {
            waiter.sendCancel();
          }
          try {
            waiter.controller?.error(error);
          } catch {
            // Consumer already closed or canceled the stream.
          }
        }
      }
      throw error;
    }
  }

  receiveActionOutcome(
    connection: ConnectedRunner,
    envelope: LocalTtsActionOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts outcome identity mismatch",
      );
    }
    const waiter = this.#actionWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_tts.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (
      waiter.connection !== connection ||
      waiter.action !== envelope.action ||
      waiter.modelId !== envelope.model_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts command identity mismatch",
      );
    }
    this.#actionWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveSynthesizeOutcome(
    connection: ConnectedRunner,
    envelope: LocalTtsSynthesizeOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts synthesis outcome identity mismatch",
      );
    }
    const waiter = this.#synthesizeWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_tts_synthesize.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts synthesis command identity mismatch",
      );
    }
    this.#synthesizeWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveStreamChunk(
    connection: ConnectedRunner,
    envelope: CapabilityLocalTtsStreamChunk,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts stream chunk identity mismatch",
      );
    }
    const waiter = this.#streamWaiters.get(envelope.command_id);
    if (!waiter || waiter.closed) {
      logAgentEvent("info", "runner.local_tts_stream.late_chunk", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        seq: envelope.seq,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts stream command identity mismatch",
      );
    }
    if (envelope.seq !== waiter.nextSeq) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts stream chunk sequence mismatch",
      );
    }
    waiter.nextSeq += 1;
    const pcm = new Uint8Array(Buffer.from(envelope.pcm_base64, "base64"));
    waiter.resetIdleTimer();
    if (!waiter.started) {
      waiter.started = true;
      waiter.clearFirstChunkTimer();
      const cancelStream = (): void => {
        if (waiter.closed) return;
        waiter.closed = true;
        waiter.cleanup();
        waiter.sendCancel();
      };
      const MAX_STREAM_BUFFERED_BYTES = 4 * 1024 * 1024;
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            waiter.controller = controller;
            if (pcm.byteLength > 0) {
              controller.enqueue(pcm);
            }
          },
          cancel() {
            cancelStream();
          },
        },
        {
          highWaterMark: LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS,
          size(chunk) {
            return Math.max(
              1,
              (chunk.byteLength / MAX_STREAM_BUFFERED_BYTES) *
                LOCAL_TTS_STREAM_MAX_QUEUED_CHUNKS,
            );
          },
        },
      );
      waiter.resolveStart({
        sampleRate: envelope.sample_rate,
        ...(envelope.model === undefined ? {} : { model: envelope.model }),
        ...(envelope.voice === undefined ? {} : { voice: envelope.voice }),
        ...(envelope.requested_device === undefined
          ? {}
          : { requestedDevice: envelope.requested_device }),
        ...(envelope.effective_device === undefined
          ? {}
          : { effectiveDevice: envelope.effective_device }),
        ...(envelope.fallback_reason === undefined
          ? {}
          : { fallbackReason: envelope.fallback_reason }),
        stream,
        cancel: cancelStream,
      });
      return;
    }
    if (pcm.byteLength > 0) {
      const controller = waiter.controller;
      if (
        controller &&
        controller.desiredSize !== null &&
        controller.desiredSize <= 0
      ) {
        waiter.closed = true;
        waiter.cleanup();
        waiter.sendCancel();
        try {
          controller.error(
            new LocalTtsSynthesizeFailedError(
              "LOCAL_TTS_STREAM_BACKPRESSURE",
              "Local TTS stream consumer buffer limit exceeded",
              true,
            ),
          );
        } catch {
          // Consumer already closed or canceled the stream.
        }
        return;
      }
      try {
        controller?.enqueue(pcm);
      } catch {
        waiter.closed = true;
        waiter.cleanup();
        waiter.sendCancel();
      }
    }
  }

  receiveStreamOutcome(
    connection: ConnectedRunner,
    envelope: LocalTtsStreamOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts stream outcome identity mismatch",
      );
    }
    const waiter = this.#streamWaiters.get(envelope.command_id);
    if (!waiter || waiter.closed) {
      logAgentEvent("info", "runner.local_tts_stream.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-tts stream command identity mismatch",
      );
    }
    waiter.closed = true;
    waiter.cleanup();
    if (envelope.outcome === "failed") {
      const err = new LocalTtsSynthesizeFailedError(
        envelope.error_code,
        envelope.error_message || "Local TTS stream failed",
        envelope.retryable === true,
      );
      if (!waiter.started) {
        waiter.rejectStart(err);
      } else {
        try {
          waiter.controller?.error(err);
        } catch {
          // Consumer already closed or canceled the stream.
        }
      }
      return;
    }
    if (!waiter.started) {
      waiter.rejectStart(
        new LocalTtsSynthesizeFailedError(
          "SYNTHESIZE_EMPTY_AUDIO",
          "Local TTS stream completed with no audio chunks",
          true,
        ),
      );
      return;
    }
    try {
      waiter.controller?.close();
    } catch {
      // Consumer already closed or canceled the stream.
    }
  }

  disconnected(connection: ConnectedRunner): void {
    if (this.#relayOwners.get(connection.runnerId) === connection) {
      this.#relayOwners.delete(connection.runnerId);
      this.#snapshotRelay.cancel(connection.runnerId);
    }
    for (const [commandId, waiter] of this.#actionWaiters) {
      if (waiter.connection !== connection) continue;
      this.#actionWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#synthesizeWaiters) {
      if (waiter.connection !== connection) continue;
      this.#synthesizeWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const waiter of [...this.#streamWaiters.values()]) {
      if (waiter.connection !== connection) continue;
      waiter.closed = true;
      waiter.cleanup();
      if (!waiter.started) {
        waiter.rejectStart(new LocalComputerOfflineError());
      } else {
        try {
          waiter.controller?.error(new LocalComputerOfflineError());
        } catch {
          // Consumer already closed or canceled the stream.
        }
      }
    }
  }

  close(): void {
    this.#relayOwners.clear();
    this.#snapshotRelay.close();
  }

  #enqueueSnapshot(
    connection: ConnectedRunner,
    snapshot: LocalTtsSnapshot,
  ): void {
    const previousOwner = this.#relayOwners.get(connection.runnerId);
    if (previousOwner && previousOwner !== connection) {
      this.#snapshotRelay.cancel(connection.runnerId);
    }
    this.#relayOwners.set(connection.runnerId, connection);
    this.#snapshotRelay.enqueue(connection.runnerId, snapshot);
  }

  #requireCapableConnection(
    computerId: string,
    tenantId: string,
    ownerActorId: string,
  ): ConnectedRunner {
    const connection = this.owners.connections().getConnection(computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (connection.tenantOwners.get(tenantId) !== ownerActorId) {
      throw new LocalComputerNotFoundError();
    }
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_VOICE_TTS_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer does not support local TTS",
      );
    }
    return connection;
  }
}

export function isLocalTtsActionOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalTtsActionOutcome {
  return envelope.type === "executed" && envelope.kind === "local_tts_action";
}

export function isLocalTtsSynthesizeOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalTtsSynthesizeOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "local_tts_synthesize"
  );
}

export function isLocalTtsStreamChunk(
  envelope: DaemonToAgentEnvelope,
): envelope is CapabilityLocalTtsStreamChunk {
  return envelope.type === "local_tts.stream_chunk";
}

export function isLocalTtsStreamOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalTtsStreamOutcome {
  return envelope.type === "executed" && envelope.kind === "local_tts_stream";
}
