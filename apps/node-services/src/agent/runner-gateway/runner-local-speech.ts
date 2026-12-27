import type {
  CapabilityLocalAsrTranscribeFailed,
  CapabilityLocalAsrTranscribeSucceeded,
  CapabilityLocalSpeechActionAccepted,
  CapabilityLocalSpeechActionRefused,
  DaemonToAgentEnvelope,
  LocalAsrTranscribeSegment,
  LocalSpeechActionRefusal,
  LocalSpeechEffectiveDevice,
  LocalSpeechFallbackReason,
  LocalSpeechRequestedDevice,
  LocalSpeechSnapshot,
  RunnerLocalSpeech as RunnerLocalSpeechFrame,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  FIRST_ASR_PHASE_COMPUTER_VERSION,
  FIRST_LOCAL_VOICE_ASR_COMPUTER_VERSION,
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

export type LocalSpeechActionKind =
  | "download"
  | "cancel"
  | "remove"
  | "load"
  | "unload"
  | "configure"
  | "refresh";

/** One action on an owned Computer's local speech library or runtime. */
export interface LocalSpeechActionCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalSpeechActionKind;
  readonly modelId?: string;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly language?: string;
  readonly includeGpuEngine?: boolean;
  readonly expiresAt: string;
  readonly signal?: AbortSignal;
}

/** The Computer's immediate answer; progress arrives as snapshots. */
export type LocalSpeechActionAck =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "refused"; readonly refusal: LocalSpeechActionRefusal };

export type LocalSpeechVadDetector = "silero" | "rms_fallback" | "unknown";

/** One local ASR transcription request relayed to an owned Computer. */
export interface LocalAsrTranscribeCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly modelId?: string;
  readonly language?: string;
  readonly spokenLanguages?: readonly string[];
  readonly customVocabulary?: readonly string[];
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly vadDetector?: LocalSpeechVadDetector;
  readonly isFinal?: boolean;
  readonly audioWavBase64: string;
  readonly signal?: AbortSignal;
}

/** Transcription result returned from the Computer's local speech sidecar. */
export interface LocalAsrTranscribeResult {
  readonly loopDetected?: boolean;
  readonly text: string;
  readonly language?: string;
  readonly duration?: number;
  readonly model: string;
  readonly requestedDevice: LocalSpeechRequestedDevice;
  readonly effectiveDevice?: LocalSpeechEffectiveDevice;
  readonly fallbackReason?: LocalSpeechFallbackReason;
  readonly segments?: readonly LocalAsrTranscribeSegment[];
}

/** The Computer did not answer a local-speech action before it expired. */
export class LocalSpeechActionTimeoutError extends Error {
  constructor() {
    super("Local Computer did not answer the local-speech action");
    this.name = "LocalSpeechActionTimeoutError";
  }
}

/** The Computer did not answer a local ASR transcription request in time. */
export class LocalAsrTranscribeTimeoutError extends Error {
  constructor() {
    super("Local Computer did not finish local ASR transcription in time");
    this.name = "LocalAsrTranscribeTimeoutError";
  }
}

/** The Computer reported a local ASR transcription failure. */
export class LocalAsrTranscribeFailedError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalAsrTranscribeFailedError";
  }
}

type LocalSpeechActionOutcome =
  | CapabilityLocalSpeechActionAccepted
  | CapabilityLocalSpeechActionRefused;

type LocalAsrTranscribeOutcome =
  | CapabilityLocalAsrTranscribeSucceeded
  | CapabilityLocalAsrTranscribeFailed;

interface ActionWaiter {
  readonly connection: ConnectedRunner;
  readonly action: LocalSpeechActionKind;
  readonly modelId: string | undefined;
  readonly resolve: (outcome: LocalSpeechActionOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface TranscribeWaiter {
  readonly connection: ConnectedRunner;
  readonly resolve: (outcome: LocalAsrTranscribeOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const MAX_ACTION_ACK_WAIT_MS = 30_000;
const LOCAL_ASR_TRANSCRIBE_TIMEOUT_MS = 60_000;
const VOICE_VAD_OBSERVATION_TTL_MS = 5 * 60 * 1_000;

interface RawDaemonSpeechEntry {
  readonly connection: ConnectedRunner;
  readonly snapshot: LocalSpeechSnapshot;
}

interface VoiceVadObservation {
  readonly connection: ConnectedRunner;
  readonly detector: "silero" | "rms_fallback";
  readonly observedAtMs: number;
  readonly generation: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Relays a Computer's local speech snapshots to TeamHub, local speech library
 * actions to the Computer, and local ASR transcription requests over the
 * Runner Gateway WebSocket.
 */
export class RunnerLocalSpeech {
  readonly #actionWaiters = new Map<string, ActionWaiter>();

  readonly #transcribeWaiters = new Map<string, TranscribeWaiter>();

  // Keep raw daemon snapshots separate from transient voice-runtime VAD
  // observations so derived snapshots never overwrite raw daemon state and
  // explicit "unknown", unavailable/missing-runtime or stopped/error daemon
  // snapshots, disconnect, reconnect replacement, shutdown, or active TTL
  // expiry cleanly clear stale voice observations and republish raw state.
  readonly #rawDaemonSnapshots = new Map<string, RawDaemonSpeechEntry>();

  readonly #voiceVadObservations = new Map<string, VoiceVadObservation>();

  readonly #relayOwners = new Map<string, ConnectedRunner>();

  #nextVadGeneration = 0;

  readonly #snapshotRelay: RunnerSnapshotRelay<LocalSpeechSnapshot>;

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {
    this.#snapshotRelay = new RunnerSnapshotRelay(
      "runner.local_speech.record_failed",
      async (computerId, snapshot) => {
        await this.context.computerRegistry?.recordLocalSpeech?.(
          computerId,
          snapshot,
        );
      },
    );
  }

  receiveSnapshot(
    connection: ConnectedRunner,
    frame: RunnerLocalSpeechFrame,
  ): void {
    if (frame.revision <= connection.localSpeechRevision) {
      logAgentEvent("warn", "runner.local_speech.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.localSpeechRevision,
      });
      return;
    }
    const rawSnapshot = frame.local_speech;
    const existingObs = this.#voiceVadObservations.get(connection.runnerId);
    if (existingObs && existingObs.connection !== connection) {
      this.#clearVoiceVadObservation(connection.runnerId);
    }
    this.#rawDaemonSnapshots.set(connection.runnerId, {
      connection,
      snapshot: rawSnapshot,
    });
    const derived = this.#deriveSnapshot(
      connection.runnerId,
      connection,
      rawSnapshot,
      Date.now(),
    );
    connection.localSpeechRevision = frame.revision;
    connection.localSpeechSnapshot = derived;
    this.#enqueueSnapshot(connection, derived);
  }

  async act(command: LocalSpeechActionCommand): Promise<LocalSpeechActionAck> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    const commandId = this.context.createId();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_speech_action",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      action: command.action,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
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
    const outcome = new Promise<LocalSpeechActionOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ACTION_ACK_WAIT_MS,
        Math.max(0, Date.parse(command.expiresAt) - Date.now()),
      );
      timer = setTimeout(
        () => reject(new LocalSpeechActionTimeoutError()),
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
    let result: LocalSpeechActionOutcome;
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

  async transcribe(
    command: LocalAsrTranscribeCommand,
  ): Promise<LocalAsrTranscribeResult> {
    command.signal?.throwIfAborted();
    const connection = this.#requireCapableConnection(
      command.computerId,
      command.tenantId,
      command.ownerActorId,
    );
    if (command.vadDetector !== undefined) {
      const nowMs = Date.now();
      if (command.vadDetector === "unknown") {
        this.#clearVoiceVadObservation(connection.runnerId);
      } else {
        this.#setVoiceVadObservation(connection, command.vadDetector, nowMs);
      }
      const rawEntry = this.#rawDaemonSnapshots.get(connection.runnerId);
      if (rawEntry && rawEntry.connection === connection) {
        const derived = this.#deriveSnapshot(
          connection.runnerId,
          connection,
          rawEntry.snapshot,
          nowMs,
        );
        if (
          derived.runtime?.vad_detector !==
          connection.localSpeechSnapshot?.runtime?.vad_detector
        ) {
          connection.localSpeechSnapshot = derived;
          this.#enqueueSnapshot(connection, derived);
        }
      }
    }
    const commandId = this.context.createId();
    const expiresAt = new Date(
      Date.now() + LOCAL_ASR_TRANSCRIBE_TIMEOUT_MS,
    ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_asr_transcribe",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      ...(command.modelId === undefined ? {} : { model_id: command.modelId }),
      ...(command.language === undefined ? {} : { language: command.language }),
      ...(command.spokenLanguages?.length
        ? { spoken_languages: [...command.spokenLanguages] }
        : {}),
      ...(command.customVocabulary?.length
        ? { custom_vocabulary: [...command.customVocabulary] }
        : {}),
      ...(command.useGpu === undefined ? {} : { use_gpu: command.useGpu }),
      ...(command.keepLoadedSeconds === undefined
        ? {}
        : { keep_loaded_seconds: command.keepLoadedSeconds }),
      ...(command.isFinal !== undefined &&
      isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_ASR_PHASE_COMPUTER_VERSION,
      )
        ? { is_final: command.isFinal }
        : {}),
      audio_wav_base64: command.audioWavBase64,
    });
    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalAsrTranscribeOutcome>(
      (resolve, reject) => {
        timer = setTimeout(
          () => reject(new LocalAsrTranscribeTimeoutError()),
          LOCAL_ASR_TRANSCRIBE_TIMEOUT_MS,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#transcribeWaiters.set(commandId, {
          connection,
          resolve,
          reject,
        });
      },
    );
    let result: LocalAsrTranscribeOutcome;
    try {
      [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#transcribeWaiters.delete(commandId);
    }
    if (result.outcome === "failed") {
      throw new LocalAsrTranscribeFailedError(
        result.error_code,
        result.error_message || "Local ASR transcription failed",
        result.retryable === true,
      );
    }
    return {
      text: result.text,
      ...(result.loop_detected ? { loopDetected: true } : {}),
      ...(result.language === undefined ? {} : { language: result.language }),
      ...(result.duration === undefined ? {} : { duration: result.duration }),
      model: result.model,
      requestedDevice: result.requested_device,
      ...(result.effective_device === undefined
        ? {}
        : { effectiveDevice: result.effective_device }),
      ...(result.fallback_reason === undefined
        ? {}
        : { fallbackReason: result.fallback_reason }),
      ...(result.segments === undefined ? {} : { segments: result.segments }),
    };
  }

  receiveActionOutcome(
    connection: ConnectedRunner,
    envelope: LocalSpeechActionOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-speech outcome identity mismatch",
      );
    }
    const waiter = this.#actionWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_speech.late_outcome", {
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
        "Runner local-speech command identity mismatch",
      );
    }
    this.#actionWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveTranscribeOutcome(
    connection: ConnectedRunner,
    envelope: LocalAsrTranscribeOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-asr outcome identity mismatch",
      );
    }
    const waiter = this.#transcribeWaiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_asr.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-asr command identity mismatch",
      );
    }
    this.#transcribeWaiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: ConnectedRunner): void {
    if (
      this.#rawDaemonSnapshots.get(connection.runnerId)?.connection ===
      connection
    ) {
      this.#rawDaemonSnapshots.delete(connection.runnerId);
    }
    this.#clearVoiceVadObservation(connection.runnerId, connection);
    if (this.#relayOwners.get(connection.runnerId) === connection) {
      this.#relayOwners.delete(connection.runnerId);
      this.#snapshotRelay.cancel(connection.runnerId);
    }
    for (const [commandId, waiter] of this.#actionWaiters) {
      if (waiter.connection !== connection) continue;
      this.#actionWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
    for (const [commandId, waiter] of this.#transcribeWaiters) {
      if (waiter.connection !== connection) continue;
      this.#transcribeWaiters.delete(commandId);
      waiter.reject(new LocalComputerOfflineError());
    }
  }

  close(): void {
    for (const obs of this.#voiceVadObservations.values()) {
      clearTimeout(obs.timer);
    }
    this.#voiceVadObservations.clear();
    this.#rawDaemonSnapshots.clear();
    this.#relayOwners.clear();
    this.#snapshotRelay.close();
  }

  #enqueueSnapshot(
    connection: ConnectedRunner,
    snapshot: LocalSpeechSnapshot,
  ): void {
    const previousOwner = this.#relayOwners.get(connection.runnerId);
    if (previousOwner && previousOwner !== connection) {
      this.#snapshotRelay.cancel(connection.runnerId);
    }
    this.#relayOwners.set(connection.runnerId, connection);
    this.#snapshotRelay.enqueue(connection.runnerId, snapshot);
  }

  #setVoiceVadObservation(
    connection: ConnectedRunner,
    detector: "silero" | "rms_fallback",
    nowMs: number,
  ): void {
    const computerId = connection.runnerId;
    this.#clearVoiceVadObservation(computerId);
    const generation = ++this.#nextVadGeneration;
    const timer = setTimeout(() => {
      this.#onVoiceVadObservationExpired(computerId, connection, generation);
    }, VOICE_VAD_OBSERVATION_TTL_MS);
    timer.unref?.();
    this.#voiceVadObservations.set(computerId, {
      connection,
      detector,
      observedAtMs: nowMs,
      generation,
      timer,
    });
  }

  #clearVoiceVadObservation(
    computerId: string,
    expectedConnection?: ConnectedRunner,
  ): void {
    const existing = this.#voiceVadObservations.get(computerId);
    if (!existing) return;
    if (
      expectedConnection !== undefined &&
      existing.connection !== expectedConnection
    ) {
      return;
    }
    clearTimeout(existing.timer);
    this.#voiceVadObservations.delete(computerId);
  }

  #onVoiceVadObservationExpired(
    computerId: string,
    connection: ConnectedRunner,
    generation: number,
  ): void {
    try {
      const current = this.#voiceVadObservations.get(computerId);
      if (
        !current ||
        current.generation !== generation ||
        current.connection !== connection
      ) {
        return;
      }
      this.#voiceVadObservations.delete(computerId);

      const activeConnection = this.owners
        .connections()
        .getConnection(computerId);
      if (
        activeConnection !== connection ||
        !isServingConnection(activeConnection)
      ) {
        return;
      }

      const rawEntry = this.#rawDaemonSnapshots.get(computerId);
      if (!rawEntry || rawEntry.connection !== connection) {
        return;
      }

      const derived = this.#deriveSnapshot(
        computerId,
        connection,
        rawEntry.snapshot,
        Date.now(),
      );
      if (
        derived.runtime?.vad_detector !==
        connection.localSpeechSnapshot?.runtime?.vad_detector
      ) {
        connection.localSpeechSnapshot = derived;
        this.#enqueueSnapshot(connection, derived);
      }
    } catch (error) {
      logAgentEvent("warn", "runner.local_speech.vad_expiry_failed", {
        runnerId: computerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #deriveSnapshot(
    computerId: string,
    connection: ConnectedRunner,
    rawSnapshot: LocalSpeechSnapshot,
    nowMs: number,
  ): LocalSpeechSnapshot {
    const rt = rawSnapshot.runtime;
    if (rawSnapshot.available === false || !rt) {
      this.#clearVoiceVadObservation(computerId);
      return rawSnapshot;
    }
    const runtimeActive =
      rt.running === true && rt.state !== "stopped" && rt.state !== "error";
    if (!runtimeActive) {
      this.#clearVoiceVadObservation(computerId);
      return rawSnapshot;
    }
    // Explicit daemon-reported known detector always takes precedence.
    if (rt.vad_detector === "silero" || rt.vad_detector === "rms_fallback") {
      return rawSnapshot;
    }
    const obs = this.#voiceVadObservations.get(computerId);
    if (!obs) {
      return rawSnapshot;
    }
    if (
      obs.connection !== connection ||
      nowMs - obs.observedAtMs >= VOICE_VAD_OBSERVATION_TTL_MS
    ) {
      this.#clearVoiceVadObservation(computerId);
      return rawSnapshot;
    }
    return {
      ...rawSnapshot,
      runtime: {
        ...rt,
        vad_detector: obs.detector,
      },
    };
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
        FIRST_LOCAL_VOICE_ASR_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer does not support local speech",
      );
    }
    return connection;
  }
}

export function isLocalSpeechActionOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalSpeechActionOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "local_speech_action"
  );
}

export function isLocalAsrTranscribeOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalAsrTranscribeOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "local_asr_transcribe"
  );
}
