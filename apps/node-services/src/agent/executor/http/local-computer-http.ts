import { type Context, Hono } from "hono";
import * as AgentManagementRoutes from "@linger/wire-contracts/node-services-internal/server";
import type {
  PluginEnvEntry,
  ByokConfigInput,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  isManagedSetupRuntime,
  isSupportedLocalRuntimeType,
  LocalAiControlError,
  projectPluginDiagnostic,
  LocalPluginError,
  LocalComputerBusyError,
  LocalComputerHasAgentsError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalBrowserConnectionError,
  LocalComputerPermissionError,
  LocalDownloadSourceError,
  LocalAntigravityVaultError,
  LocalGoogleDirectError,
  LocalModelSourceError,
  LocalRoutinePrecheckError,
  LocalRuntimeSetupError,
  LocalRuntimeUnavailableError,
  LocalSkillOperationError,
  LocalSystemTelemetryError,
  type LocalAiControlActionName,
  type LocalAntigravityVaultAction,
  type LocalBrowserConnectionCommand,
  type LocalComputerPermissionCommand,
  type LocalComputerManagement,
  type LocalGoogleDirectAction,
  type LocalModelSourceCommand,
  type LocalRuntimeSetupCommand,
  type ManagedSetupRuntime,
} from "../../runner-gateway/local-computer-management.js";
import {
  LocalModelsActionTimeoutError,
  type LocalModelActionCommand,
} from "../../runner-gateway/runner-local-models.js";
import { LocalModelsStaticMetricsError } from "../../runner-gateway/runner-local-models-static-metrics.js";
import {
  LocalModelsKitActionTimeoutError,
  type LocalModelsKitActionCommand,
} from "../../runner-gateway/runner-local-models-kit.js";

import {
  LocalAsrTranscribeFailedError,
  LocalAsrTranscribeTimeoutError,
  LocalSpeechActionTimeoutError,
  type LocalSpeechActionCommand,
} from "../../runner-gateway/runner-local-speech.js";
import {
  handleLocalComputerLookAroundProbe,
  handleLocalComputerLookAroundRun,
} from "./local-computer-look-around-http.js";
import {
  MAX_ROUTINE_PRECHECK_COMMAND_LENGTH,
  MAX_ROUTINE_PRECHECK_TIMEOUT_MS,
  MIN_ROUTINE_PRECHECK_TIMEOUT_MS,
} from "../../runner-gateway/runner-routine-precheck.js";
import {
  LocalTtsActionTimeoutError,
  LocalTtsSynthesizeFailedError,
  LocalTtsSynthesizeTimeoutError,
  type LocalTtsActionCommand,
  type LocalTtsStreamStart,
} from "../../runner-gateway/runner-local-tts.js";
import { isRecord } from "@linger/service-kit";
import {
  isByokProtocol,
  validByokPath,
} from "@linger/service-kit/byok-endpoint";
import { isLocalModelId } from "@linger/service-kit/local-model-id";

type LocalComputerHttpStatus =
  | 400
  | 403
  | 404
  | 405
  | 409
  | 410
  | 413
  | 429
  | 501
  | 502
  | 503
  | 504;
const LOCAL_ASR_MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOCAL_AI_CONTROL_MAX_BODY_BYTES = 4 * 1024 * 1024;

export class LocalComputerHttpError extends Error {
  constructor(
    readonly status: LocalComputerHttpStatus,
    readonly errorCode: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "LocalComputerHttpError";
  }
}

export interface LocalComputerRouteHandlers {
  removeLocalComputer(context: Context): Promise<Response> | Response;
  scanLocalComputerSkills(context: Context): Promise<Response> | Response;
  packageLocalComputerSkill(context: Context): Promise<Response> | Response;
  getLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  configureLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  disconnectLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  skipLocalComputerBrowserConnection(
    context: Context,
  ): Promise<Response> | Response;
  startLocalComputerBrowserPairing(
    context: Context,
  ): Promise<Response> | Response;
  cancelLocalComputerBrowserPairing(
    context: Context,
  ): Promise<Response> | Response;
  getLocalComputerPermissions(context: Context): Promise<Response> | Response;
  actOnLocalComputerPermission(context: Context): Promise<Response> | Response;
  getLocalComputerRuntimeSetup(context: Context): Promise<Response> | Response;
  actOnLocalComputerRuntimeSetup(
    context: Context,
  ): Promise<Response> | Response;
  actOnLocalComputerModels(context: Context): Promise<Response> | Response;
  actOnLocalComputerModelsKit(context: Context): Promise<Response> | Response;
  queryLocalComputerModelsStaticMetrics(
    context: Context,
  ): Promise<Response> | Response;
  queryLocalComputerModelRequestMetrics(
    context: Context,
  ): Promise<Response> | Response;
  actOnLocalComputerSpeech(context: Context): Promise<Response> | Response;
  transcribeLocalAsr(context: Context): Promise<Response> | Response;
  synthesizeLocalTts(context: Context): Promise<Response> | Response;
  streamLocalTts(context: Context): Promise<Response> | Response;
  actOnLocalComputerTts(context: Context): Promise<Response> | Response;
  synthesizeLocalComputerTts(context: Context): Promise<Response> | Response;
  getLocalComputerModelSource(context: Context): Promise<Response> | Response;
  applyLocalComputerModelSource(context: Context): Promise<Response> | Response;
  testLocalComputerByok(context: Context): Promise<Response> | Response;
  listLocalComputerByokModels(context: Context): Promise<Response> | Response;
  getLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
  setLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
  redetectLocalComputerDownloadSource(
    context: Context,
  ): Promise<Response> | Response;
  getLocalComputerSystemTelemetry(
    context: Context,
  ): Promise<Response> | Response;
  executeLocalComputerAiControl(context: Context): Promise<Response> | Response;
  executeLocalComputerAntigravityVault(
    context: Context,
  ): Promise<Response> | Response;
  executeLocalComputerGoogleDirect(
    context: Context,
  ): Promise<Response> | Response;
  executeLocalComputerRoutinePrecheck(
    context: Context,
  ): Promise<Response> | Response;
  probeLocalComputerLookAround(context: Context): Promise<Response> | Response;
  runLocalComputerLookAround(context: Context): Promise<Response> | Response;
  configureLocalComputerPlugin(context: Context): Promise<Response> | Response;
}

export const createLocalComputerRouteHandlers = (options: {
  readonly localComputerManagement: LocalComputerManagement | undefined;
  readonly pathId: (context: Context, name: string) => string;
  readonly readJsonBody: (
    context: Context,
    maxBodyBytes?: number,
  ) => Promise<unknown>;
  readonly readOptionalTextBody?: (
    context: Context,
    maxBodyBytes?: number,
  ) => Promise<string>;
}): LocalComputerRouteHandlers => ({
  removeLocalComputer: async (context) => {
    if (!options.localComputerManagement) {
      throw new LocalComputerHttpError(
        503,
        "local_computer_unavailable",
        "Local Computer management is unavailable",
      );
    }
    try {
      const computerId = options.pathId(context, "computerId");
      await options.localComputerManagement.runLocalComputerMutation(
        computerId,
        async () =>
          options.localComputerManagement?.removeLocalComputer({
            tenantId: options.pathId(context, "tenantId"),
            ownerActorId: options.pathId(context, "ownerActorId"),
            computerId,
          }),
      );
    } catch (error) {
      if (
        error instanceof LocalComputerHasAgentsError ||
        (isRecord(error) && error.code === "local_computer_has_agents")
      ) {
        throw new LocalComputerHttpError(
          409,
          "local_computer_has_agents",
          error instanceof Error
            ? error.message
            : "Local Computer still has assigned Agents",
        );
      }
      if (
        error instanceof LocalComputerBusyError ||
        (isRecord(error) && error.code === "local_computer_busy")
      ) {
        throw new LocalComputerHttpError(
          409,
          "local_computer_busy",
          error instanceof Error
            ? error.message
            : "Local Computer still has active Operations",
        );
      }
      if (error instanceof LocalComputerNotFoundError) {
        throw new LocalComputerHttpError(
          404,
          "local_computer_not_found",
          error.message,
        );
      }
      throw error;
    }
    context.header("cache-control", "no-store");
    return context.body(null, 204);
  },
  scanLocalComputerSkills: async (context) => {
    const management = requireLocalSkillManagement(
      options.localComputerManagement,
    );
    const body = parseLocalSkillScanRequest(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.scanLocalSkills({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        commandId: body.request_id,
        scanId: body.scan_id,
        runtimeType: body.runtime_type,
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        scan_id: result.scanId,
        computer_id: result.computerId,
        runtime_type: result.runtimeType,
        expires_at: result.expiresAt,
        items: result.items.map((item) => ({
          candidate_ref: item.candidateRef,
          ...(item.nativeSource
            ? {
                native_source: item.nativeSource,
                native_enabled: item.nativeEnabled,
              }
            : {}),
          name: item.name,
          description: item.description,
          package_sha256: item.packageSha256,
          file_count: item.fileCount,
          size_bytes: item.sizeBytes,
          normalizations: [...item.normalizations],
          risk_flags: [...item.riskFlags],
          importability: item.importability,
          ...(item.errorCode ? { error_code: item.errorCode } : {}),
          ...(item.errorDetail ? { error_detail: item.errorDetail } : {}),
          ...(item.manifestExcerpt
            ? { manifest_excerpt: item.manifestExcerpt }
            : {}),
        })),
      });
    } catch (error) {
      throw localSkillRequestError(error);
    }
  },
  packageLocalComputerSkill: async (context) => {
    const management = requireLocalSkillPackageManagement(
      options.localComputerManagement,
    );
    const body = parseLocalSkillPackageRequest(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.packageLocalSkill({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        commandId: body.request_id,
        runtimeType: body.runtime_type,
        skillName: body.skill_name,
        ...(body.expected_package_sha256
          ? { expectedPackageSha256: body.expected_package_sha256 }
          : {}),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        computer_id: result.computerId,
        runtime_type: result.runtimeType,
        skill_name: result.skillName,
        description: result.description,
        package_sha256: result.packageSha256,
        file_count: result.fileCount,
        size_bytes: result.sizeBytes,
        risk_flags: [...result.riskFlags],
        archive_zip_base64: result.archiveZipBase64,
      });
    } catch (error) {
      throw localSkillRequestError(error);
    }
  },
  getLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "status"),
  configureLocalComputerBrowserConnection: async (context) =>
    browserConnection(
      options,
      context,
      "configure",
      parseBrowserConnectionConfigureRequest(
        await options.readJsonBody(context),
      ),
    ),
  disconnectLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "disconnect"),
  skipLocalComputerBrowserConnection: (context) =>
    browserConnection(options, context, "skip"),
  startLocalComputerBrowserPairing: async (context) => {
    const raw = options.readOptionalTextBody
      ? await options.readOptionalTextBody(context)
      : await context.req.text();
    const body = raw.trim()
      ? parseBrowserPairingStartRequest(parseOptionalJson(raw))
      : undefined;
    return browserConnection(options, context, "start_pairing", body);
  },
  cancelLocalComputerBrowserPairing: (context) =>
    browserConnection(options, context, "cancel_pairing"),
  getLocalComputerPermissions: (context) =>
    computerPermissions(options, context, { action: "status" }),
  actOnLocalComputerPermission: async (context) =>
    computerPermissions(
      options,
      context,
      parseComputerPermissionAction(await options.readJsonBody(context)),
    ),
  getLocalComputerRuntimeSetup: (context) =>
    runtimeSetup(options, context, {
      runtime: parseManagedSetupRuntime(context.req.param("runtimeType")),
      action: "status",
    }),
  actOnLocalComputerRuntimeSetup: async (context) =>
    runtimeSetup(
      options,
      context,
      parseRuntimeSetupRequest(await options.readJsonBody(context)),
    ),
  actOnLocalComputerModels: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalModels) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_UNAVAILABLE",
        "Local models are unavailable",
      );
    }
    const body = parseLocalModelActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalModels({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.unload_first === undefined
          ? {}
          : { unloadFirst: body.unload_first }),
        ...(body.force ? { force: true } : {}),
        ...(body.defer_until_idle ? { deferUntilIdle: true } : {}),
        ...(body.force_terminate ? { forceTerminate: true } : {}),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localModelsRequestError(error);
    }
  },
  actOnLocalComputerModelsKit: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalModelsKit) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_KIT_UNAVAILABLE",
        "Local models kit updates are unavailable",
      );
    }
    const body = parseLocalModelsKitActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalModelsKit({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.force_retry === undefined
          ? {}
          : { forceRetry: body.force_retry }),
        ...(body.channel === undefined ? {} : { channel: body.channel }),
        ...(body.auto_update_enabled === undefined
          ? {}
          : { autoUpdateEnabled: body.auto_update_enabled }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localModelsKitRequestError(error);
    }
  },
  actOnLocalComputerSpeech: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalSpeech) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_SPEECH_UNAVAILABLE",
        "Local speech is unavailable",
      );
    }
    const body = parseLocalSpeechActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalSpeech({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.include_gpu_engine === undefined
          ? {}
          : { includeGpuEngine: body.include_gpu_engine }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localSpeechRequestError(error);
    }
  },
  transcribeLocalAsr: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.transcribeLocalAsr) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_SPEECH_UNAVAILABLE",
        "Local ASR transcription is unavailable",
      );
    }
    const body = parseLocalAsrTranscribeRequest(
      await options.readJsonBody(context, LOCAL_ASR_MAX_BODY_BYTES),
    );
    try {
      const phase = context.req.header("X-Linger-ASR-Final");
      const result = await management.transcribeLocalAsr({
        ...(phase === "0" || phase === "1" ? { isFinal: phase === "1" } : {}),
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.spoken_languages === undefined
          ? {}
          : { spokenLanguages: body.spoken_languages }),
        ...(body.custom_vocabulary === undefined
          ? {}
          : { customVocabulary: body.custom_vocabulary }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.vad_detector === undefined
          ? {}
          : { vadDetector: body.vad_detector }),
        audioWavBase64: body.audio_wav_base64,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        ...(phase === "0" && result.loopDetected
          ? { loop_detected: true }
          : {}),
        text: result.text,
        ...(result.language === undefined ? {} : { language: result.language }),
        ...(result.duration === undefined ? {} : { duration: result.duration }),
        model: result.model,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
        ...(result.segments === undefined ? {} : { segments: result.segments }),
      });
    } catch (error) {
      throw localAsrTranscribeRequestError(error);
    }
  },
  synthesizeLocalTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.synthesizeLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS synthesis is unavailable",
      );
    }
    const body = parseInternalLocalTtsSynthesizeRequest(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.synthesizeLocalTts({
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        ...(body.context_id === undefined
          ? {}
          : { contextId: body.context_id }),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        audio_wav_base64: result.audioWavBase64,
        content_type: result.contentType,
        sample_rate: result.sampleRate,
        duration_seconds: result.durationSeconds,
        model: result.model,
        voice: result.voice,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
      });
    } catch (error) {
      throw localTtsSynthesizeRequestError(error);
    }
  },
  streamLocalTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.streamLocalTts) {
      throw new LocalComputerHttpError(
        501,
        "LOCAL_TTS_STREAM_UNSUPPORTED",
        "Local TTS streaming is unavailable",
      );
    }
    const body = parseInternalLocalTtsSynthesizeRequest(
      await options.readJsonBody(context),
    );
    let started: LocalTtsStreamStart | undefined;
    try {
      started = await management.streamLocalTts({
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        computerId: body.computer_id,
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        ...(body.context_id === undefined
          ? {}
          : { contextId: body.context_id }),
        signal: context.req.raw.signal,
      });
      const headers = new Headers({
        "content-type": "audio/pcm",
        "cache-control": "no-store",
        "x-audio-sample-rate": String(started.sampleRate),
        "x-audio-channels": "1",
        "x-audio-bit-depth": "16",
      });
      if (started.model) {
        headers.set("x-tts-model", encodeAsciiHeaderValue(started.model));
      }
      if (started.voice) {
        headers.set("x-tts-voice", encodeAsciiHeaderValue(started.voice));
      }
      if (started.requestedDevice) {
        headers.set(
          "x-tts-requested-device",
          encodeAsciiHeaderValue(started.requestedDevice),
        );
      }
      if (started.effectiveDevice) {
        headers.set(
          "x-tts-effective-device",
          encodeAsciiHeaderValue(started.effectiveDevice),
        );
      }
      if (started.fallbackReason) {
        headers.set(
          "x-tts-fallback-reason",
          encodeAsciiHeaderValue(started.fallbackReason),
        );
      }
      return new Response(started.stream, { status: 200, headers });
    } catch (error) {
      try {
        started?.cancel();
      } catch {
        // Ignore stream cleanup failures while propagating the original error.
      }
      throw localTtsSynthesizeRequestError(error);
    }
  },
  actOnLocalComputerTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.actOnLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS is unavailable",
      );
    }
    const body = parseLocalTtsActionCommand(
      await options.readJsonBody(context),
    );
    try {
      const ack = await management.actOnLocalTts({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.language === undefined ? {} : { language: body.language }),
        ...(body.include_gpu_engine === undefined
          ? {}
          : { includeGpuEngine: body.include_gpu_engine }),
        expiresAt: body.expires_at,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        request_id: body.request_id,
        ...ack,
      });
    } catch (error) {
      throw localTtsRequestError(error);
    }
  },
  synthesizeLocalComputerTts: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.synthesizeLocalTts) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_TTS_UNAVAILABLE",
        "Local TTS synthesis is unavailable",
      );
    }
    const body = parseLocalTtsSynthesizeCommand(
      await options.readJsonBody(context),
    );
    try {
      const result = await management.synthesizeLocalTts({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        input: body.input,
        ...(body.model_id === undefined ? {} : { modelId: body.model_id }),
        ...(body.voice === undefined ? {} : { voice: body.voice }),
        ...(body.speed === undefined ? {} : { speed: body.speed }),
        ...(body.response_format === undefined
          ? {}
          : { responseFormat: body.response_format }),
        ...(body.use_gpu === undefined ? {} : { useGpu: body.use_gpu }),
        ...(body.keep_loaded_seconds === undefined
          ? {}
          : { keepLoadedSeconds: body.keep_loaded_seconds }),
        ...(body.instructions === undefined
          ? {}
          : { instructions: body.instructions }),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        audio_wav_base64: result.audioWavBase64,
        content_type: result.contentType,
        sample_rate: result.sampleRate,
        duration_seconds: result.durationSeconds,
        model: result.model,
        voice: result.voice,
        requested_device: result.requestedDevice,
        ...(result.effectiveDevice === undefined
          ? {}
          : { effective_device: result.effectiveDevice }),
        ...(result.fallbackReason === undefined
          ? {}
          : { fallback_reason: result.fallbackReason }),
      });
    } catch (error) {
      throw localTtsSynthesizeRequestError(error);
    }
  },
  getLocalComputerModelSource: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    try {
      const { status } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "status",
        signal: context.req.raw.signal,
      });
      if (!status) {
        throw new LocalComputerHttpError(
          502,
          "MODEL_SOURCE_EMPTY",
          "Local Computer returned no model source status",
        );
      }
      return writeJson(context, 200, status);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  applyLocalComputerModelSource: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const body = parseModelSourceApplyCommand(
      await options.readJsonBody(context),
    );
    try {
      const { status } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "apply",
        mode: body.mode,
        ...(body.runtime ? { runtime: body.runtime } : {}),
        ...(body.local_model_id ? { localModelId: body.local_model_id } : {}),
        ...(body.byok ? { byok: body.byok } : {}),
        ...(body.forget_self_hosted ? { forgetSelfHosted: true } : {}),
        ...(body.self_hosted ? { selfHosted: body.self_hosted } : {}),
        ...(body.kit_audio !== undefined ? { kitAudio: body.kit_audio } : {}),
        signal: context.req.raw.signal,
      });
      if (!status) {
        throw new LocalComputerHttpError(
          502,
          "MODEL_SOURCE_EMPTY",
          "Local Computer returned no model source status",
        );
      }
      return writeJson(context, 200, status);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  testLocalComputerByok: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const byok = parseByokTestRequest(await options.readJsonBody(context));
    try {
      const { testResult } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "test",
        byok,
        signal: context.req.raw.signal,
      });
      if (!testResult) {
        throw new LocalComputerHttpError(
          502,
          "BYOK_CHECK_EMPTY",
          "Local Computer returned no BYOK check result",
        );
      }
      return writeJson(context, 200, testResult);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  listLocalComputerByokModels: async (context) => {
    const management = requireModelSourceManagement(
      options.localComputerManagement,
    );
    const input = await options.readJsonBody(context);
    const byok = parseByokEndpointInput(input);
    try {
      const { modelList } = await management.modelSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: "models",
        ...(isRecord(input) && input.self_hosted === true
          ? { selfHosted: byok }
          : { byok }),
        signal: context.req.raw.signal,
      });
      if (!modelList) {
        throw new LocalComputerHttpError(
          502,
          "BYOK_MODELS_EMPTY",
          "Local Computer returned no BYOK model list",
        );
      }
      return writeJson(context, 200, modelList);
    } catch (error) {
      throw modelSourceRequestError(error);
    }
  },
  getLocalComputerDownloadSource: (context) =>
    readDownloadSource(options, context, "status"),
  setLocalComputerDownloadSource: async (context) => {
    const body = await options.readJsonBody(context);
    const preference =
      body &&
      typeof body === "object" &&
      "preference" in body &&
      (body.preference === "auto" ||
        body.preference === "cn" ||
        body.preference === "global")
        ? body.preference
        : undefined;
    if (!preference) {
      throw new LocalComputerHttpError(
        400,
        "invalid_download_source",
        "preference must be auto, cn, or global",
      );
    }
    return readDownloadSource(options, context, "set", preference);
  },
  redetectLocalComputerDownloadSource: (context) =>
    readDownloadSource(options, context, "redetect"),
  getLocalComputerSystemTelemetry: async (context) => {
    const available = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!available.systemTelemetry) {
      throw new LocalComputerHttpError(
        503,
        "SYSTEM_TELEMETRY_SERVICE_UNAVAILABLE",
        "System telemetry is unavailable",
      );
    }
    try {
      const snapshot = await available.systemTelemetry({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, snapshot);
    } catch (error) {
      throw systemTelemetryRequestError(error);
    }
  },
  executeLocalComputerAiControl: async (context) => {
    const available = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!available.localAiControl) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_AI_CONTROL_SERVICE_UNAVAILABLE",
        "Local AI control is unavailable",
      );
    }
    const rawBody = await options.readJsonBody(
      context,
      LOCAL_AI_CONTROL_MAX_BODY_BYTES,
    );
    if (!isRecord(rawBody) || !isLocalAiControlAction(rawBody.action)) {
      throw new LocalComputerHttpError(
        400,
        "LOCAL_AI_CONTROL_INVALID",
        "A valid local AI control action is required",
      );
    }
    const payload = isRecord(rawBody.payload) ? rawBody.payload : undefined;
    try {
      const result = await available.localAiControl({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: rawBody.action,
        ...(payload ? { payload } : {}),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, result);
    } catch (error) {
      throw localAiControlRequestError(error);
    }
  },
  executeLocalComputerAntigravityVault: async (context) => {
    const available = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!available.executeAntigravityVault) {
      throw new LocalComputerHttpError(
        503,
        "ANTIGRAVITY_VAULT_UNAVAILABLE",
        "Antigravity status inspection bridge is unavailable",
      );
    }
    const body = parseAntigravityVaultRequest(
      await options.readJsonBody(context),
    );
    try {
      const outcome = await available.executeAntigravityVault({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        action: outcome.action,
        snapshot: outcome.snapshot,
      });
    } catch (error) {
      if (error instanceof LocalAntigravityVaultError) {
        const status = antigravityVaultHttpStatus(error.code);
        context.header("cache-control", "no-store");
        context.status(status);
        return context.json({
          error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          },
        });
      }
      throw antigravityVaultRequestError(error);
    }
  },
  executeLocalComputerGoogleDirect: async (context) => {
    const available = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!available.executeGoogleDirect) {
      throw new LocalComputerHttpError(
        503,
        "GOOGLE_DIRECT_UNAVAILABLE",
        "Direct Google OAuth bridge is unavailable",
      );
    }
    const body = parseGoogleDirectRequest(await options.readJsonBody(context));
    try {
      const outcome = await available.executeGoogleDirect({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action: body.action,
        ...(body.arguments ? { arguments: body.arguments } : {}),
        ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, {
        action: outcome.action,
        result: outcome.result,
        token_health: outcome.tokenHealth,
      });
    } catch (error) {
      if (error instanceof LocalGoogleDirectError) {
        const status = googleDirectHttpStatus(error.code);
        context.header("cache-control", "no-store");
        context.status(status);
        return context.json({
          error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          },
          ...(error.tokenHealth ? { token_health: error.tokenHealth } : {}),
        });
      }
      throw googleDirectRequestError(error);
    }
  },
  executeLocalComputerRoutinePrecheck: async (context) => {
    const available = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!available.executeRoutinePrecheck) {
      throw new LocalComputerHttpError(
        503,
        "ROUTINE_PRECHECK_UNAVAILABLE",
        "Local Computer Routine precheck is unavailable",
      );
    }
    const body = parseRoutinePrecheckRequest(
      await options.readJsonBody(context),
    );
    try {
      const outcome = await available.executeRoutinePrecheck({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        workspaceGrantId: body.workspace_grant_id,
        command: body.command,
        ...(body.timeout_ms !== undefined
          ? { timeoutMs: body.timeout_ms }
          : {}),
        ...(body.expires_at ? { expiresAt: body.expires_at } : {}),
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, outcome);
    } catch (error) {
      if (error instanceof LocalRoutinePrecheckError) {
        const status = routinePrecheckHttpStatus(error.code);
        context.header("cache-control", "no-store");
        context.status(status);
        return context.json({
          error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          },
        });
      }
      throw routinePrecheckRequestError(error);
    }
  },
  probeLocalComputerLookAround: (context) =>
    handleLocalComputerLookAroundProbe(
      {
        localComputerManagement: options.localComputerManagement,
        readJsonBody: options.readJsonBody,
        pathId: options.pathId,
        createHttpError: (status, code, message) =>
          new LocalComputerHttpError(status, code, message),
        isHttpError: (error) => error instanceof LocalComputerHttpError,
        requireManagement: requireLocalComputerManagement,
        writeJson,
      },
      context,
    ),
  runLocalComputerLookAround: (context) =>
    handleLocalComputerLookAroundRun(
      {
        localComputerManagement: options.localComputerManagement,
        readJsonBody: options.readJsonBody,
        pathId: options.pathId,
        createHttpError: (status, code, message) =>
          new LocalComputerHttpError(status, code, message),
        isHttpError: (error) => error instanceof LocalComputerHttpError,
        requireManagement: requireLocalComputerManagement,
        writeJson,
      },
      context,
    ),
  queryLocalComputerModelsStaticMetrics: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.readLocalModelsStaticMetrics) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_STATIC_METRICS_UNAVAILABLE",
        "Local model static metrics are unavailable",
      );
    }
    const body = parseLocalModelsStaticMetricsBody(
      await options.readJsonBody(context),
    );
    try {
      const response = await management.readLocalModelsStaticMetrics({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        allowedAgentIds: body.allowedAgentIds,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, response);
    } catch (error) {
      throw localModelsStaticMetricsRequestError(error);
    }
  },
  queryLocalComputerModelRequestMetrics: async (context) => {
    const management = requireLocalComputerManagement(
      options.localComputerManagement,
    );
    if (!management.readLocalModelRequestMetrics) {
      throw new LocalComputerHttpError(
        503,
        "LOCAL_MODELS_STATIC_METRICS_UNAVAILABLE",
        "Local model request metrics are unavailable",
      );
    }
    const body = parseLocalModelRequestMetricsBody(
      await options.readJsonBody(context),
    );
    try {
      const response = await management.readLocalModelRequestMetrics({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        roomId: body.roomId,
        messageCreatedAtMs: body.messageCreatedAtMs,
        ...(body.agentId ? { agentId: body.agentId } : {}),
        ...(body.agentName ? { agentName: body.agentName } : {}),
        ...(body.modelLabel ? { modelLabel: body.modelLabel } : {}),
        allowedAgentIds: body.allowedAgentIds,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, response);
    } catch (error) {
      throw localModelsStaticMetricsRequestError(error);
    }
  },
  configureLocalComputerPlugin: async (context) => {
    const management = requirePluginManagement(options.localComputerManagement);
    const pluginId = options.pathId(context, "pluginId");
    if (!LOCAL_PLUGIN_ID_PATTERN.test(pluginId)) {
      throw new LocalComputerHttpError(
        400,
        "LOCAL_PLUGIN_INVALID_CONFIG",
        "local plugin id is invalid",
      );
    }
    const body = parsePluginConfigureBody(await options.readJsonBody(context));
    try {
      const plugin = await management.configurePlugin({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        pluginId,
        ...body,
        signal: context.req.raw.signal,
      });
      return writeJson(context, 200, projectPluginDiagnostic(plugin));
    } catch (error) {
      throw localPluginRequestError(error);
    }
  },
});

const MAX_ALLOWED_AGENT_IDS_BODY = 500;

const parseAllowedAgentIdsField = (raw: unknown): string[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
      "allowed_agent_ids must be an array of strings",
    );
  }
  if (raw.length > MAX_ALLOWED_AGENT_IDS_BODY) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
      `allowed_agent_ids accepts at most ${MAX_ALLOWED_AGENT_IDS_BODY} entries`,
    );
  }
  const seen = new Set<string>();
  const allowed: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        "allowed_agent_ids entries must be strings",
      );
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128) {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        "allowed_agent_ids entries must be 1..128 characters",
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      allowed.push(trimmed);
    }
  }
  return allowed;
};

const parseLocalModelsStaticMetricsBody = (
  value: unknown,
): { readonly allowedAgentIds: string[] } => {
  if (!isRecord(value)) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
      "Request body must be a JSON object",
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "allowed_agent_ids") {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        `Unknown field: ${key}`,
      );
    }
  }
  return {
    allowedAgentIds: parseAllowedAgentIdsField(value.allowed_agent_ids),
  };
};

const parseLocalModelRequestMetricsBody = (value: unknown) => {
  if (!isRecord(value)) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
      "Request body must be a JSON object",
    );
  }
  const allowedKeys = new Set([
    "room_id",
    "message_created_at_ms",
    "agent_id",
    "agent_name",
    "model_label",
    "allowed_agent_ids",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        `Unknown field: ${key}`,
      );
    }
  }
  const roomId = typeof value.room_id === "string" ? value.room_id.trim() : "";
  const messageCreatedAtMs = value.message_created_at_ms;
  if (
    !roomId ||
    roomId.length > 128 ||
    typeof messageCreatedAtMs !== "number" ||
    !Number.isSafeInteger(messageCreatedAtMs) ||
    messageCreatedAtMs <= 0
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
      "room_id and positive integer message_created_at_ms are required",
    );
  }
  const optionalBounded = (
    name: string,
    maxLen: number,
  ): string | undefined => {
    const raw = value[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string") {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        `Field ${name} must be a string`,
      );
    }
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > maxLen) {
      throw new LocalComputerHttpError(
        400,
        "INVALID_LOCAL_MODEL_REQUEST_METRICS_QUERY",
        `Field ${name} is too long`,
      );
    }
    return trimmed;
  };
  return {
    roomId,
    messageCreatedAtMs,
    agentId: optionalBounded("agent_id", 128),
    agentName: optionalBounded("agent_name", 200),
    modelLabel: optionalBounded("model_label", 200),
    allowedAgentIds: parseAllowedAgentIdsField(value.allowed_agent_ids),
  };
};

const localModelsStaticMetricsRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalModelsStaticMetricsError) {
    return new LocalComputerHttpError(
      error.retryable ? 503 : 502,
      error.code,
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local model static metrics request failed");
};

const LOCAL_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const LOCAL_PLUGIN_ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;

const requirePluginManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "configurePlugin">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.configurePlugin) {
    throw new LocalComputerHttpError(
      503,
      "LOCAL_PLUGIN_UNAVAILABLE",
      "External local plugin management is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "configurePlugin">>;
};

// Never echo or serialize the request body in an error; it carries secret keys.
const parsePluginConfigureBody = (
  value: unknown,
): {
  readonly fingerprint?: string;
  readonly enabled?: boolean;
  readonly allowUnverified?: boolean;
  readonly uninstall?: boolean;
  readonly envEntries?: readonly PluginEnvEntry[];
  readonly authorizeConnector?: string;
  readonly signIn?: boolean;
  readonly install?: boolean;
  readonly disconnectConnector?: string;
  readonly clearEnvKeys?: readonly string[];
} => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "enabled",
          "fingerprint",
          "allow_unverified",
          "uninstall",
          "env",
          "clear_env_keys",
          "authorize_connector",
          "disconnect_connector",
          "sign_in",
          "install",
        ].includes(key),
    ) ||
    [value.authorize_connector, value.disconnect_connector].some(
      (id) =>
        id !== undefined &&
        (typeof id !== "string" ||
          !LOCAL_PLUGIN_ID_PATTERN.test(id) ||
          !value.fingerprint ||
          Object.keys(value).length !== 2),
    ) ||
    (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
    (value.fingerprint !== undefined &&
      (typeof value.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/u.test(value.fingerprint))) ||
    (value.allow_unverified !== undefined &&
      typeof value.allow_unverified !== "boolean") ||
    (value.uninstall !== undefined && typeof value.uninstall !== "boolean") ||
    (value.sign_in !== undefined && typeof value.sign_in !== "boolean") ||
    (value.install !== undefined && typeof value.install !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "LOCAL_PLUGIN_INVALID_CONFIG",
      "local plugin configuration request is invalid",
    );
  }
  let envEntries: PluginEnvEntry[] | undefined;
  if (value.env !== undefined) {
    if (!isRecord(value.env) || Object.keys(value.env).length > 16) {
      throw new LocalComputerHttpError(
        400,
        "LOCAL_PLUGIN_INVALID_CONFIG",
        "local plugin env map is invalid",
      );
    }
    envEntries = [];
    for (const [key, rawVal] of Object.entries(value.env)) {
      if (
        !LOCAL_PLUGIN_ENV_KEY_PATTERN.test(key) ||
        typeof rawVal !== "string" ||
        rawVal.length > 4096
      ) {
        throw new LocalComputerHttpError(
          400,
          "LOCAL_PLUGIN_INVALID_CONFIG",
          "local plugin env entry is invalid",
        );
      }
      envEntries.push({ key, value: rawVal });
    }
  }
  let clearEnvKeys: string[] | undefined;
  if (value.clear_env_keys !== undefined) {
    if (
      !Array.isArray(value.clear_env_keys) ||
      value.clear_env_keys.length > 16 ||
      value.clear_env_keys.some(
        (key) =>
          typeof key !== "string" || !LOCAL_PLUGIN_ENV_KEY_PATTERN.test(key),
      )
    ) {
      throw new LocalComputerHttpError(
        400,
        "LOCAL_PLUGIN_INVALID_CONFIG",
        "local plugin clear_env_keys list is invalid",
      );
    }
    clearEnvKeys = [...value.clear_env_keys];
  }
  return {
    ...(value.fingerprint ? { fingerprint: value.fingerprint } : {}),
    ...(value.enabled !== undefined ? { enabled: value.enabled } : {}),
    ...(value.allow_unverified !== undefined
      ? { allowUnverified: value.allow_unverified }
      : {}),
    ...(value.uninstall ? { uninstall: true } : {}),
    ...(envEntries ? { envEntries } : {}),
    ...(typeof value.disconnect_connector === "string"
      ? { disconnectConnector: value.disconnect_connector }
      : {}),
    ...(typeof value.authorize_connector === "string"
      ? { authorizeConnector: value.authorize_connector }
      : {}),
    ...(typeof value.sign_in === "boolean" ? { signIn: value.sign_in } : {}),
    ...(typeof value.install === "boolean" ? { install: value.install } : {}),
    ...(clearEnvKeys ? { clearEnvKeys } : {}),
  };
};

const localPluginRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_PLUGIN_UNAVAILABLE",
      error.message,
    );
  }
  if (error instanceof LocalPluginError) {
    if (
      error.code === "LOCAL_PLUGIN_TIMEOUT" ||
      error.code === "LOCAL_PLUGIN_EXPIRED"
    ) {
      return new LocalComputerHttpError(503, error.code, error.message);
    }
    if (error.code === "LOCAL_PLUGIN_NOT_FOUND") {
      return new LocalComputerHttpError(404, error.code, error.message);
    }
    if (error.code === "LOCAL_PLUGIN_INVALID_CONFIG") {
      return new LocalComputerHttpError(400, error.code, error.message);
    }
    if (
      error.code === "LOCAL_PLUGIN_UNAVAILABLE" ||
      error.code === "RUNTIME_NOT_ENABLED"
    ) {
      return new LocalComputerHttpError(409, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("local plugin configuration failed");
};

const requireModelSourceManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "modelSource">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.modelSource) {
    throw new LocalComputerHttpError(
      503,
      "MODEL_SOURCE_UNAVAILABLE",
      "Model source management is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "modelSource">>;
};

const BYOK_MODEL_ID_PATTERN = /^[-a-zA-Z0-9_./:@]{1,256}$/u;

const isByokUrlPath = (value: unknown): value is string =>
  typeof value === "string" && validByokPath(value);

interface ByokAddress {
  readonly base_url: string;
  readonly path: string;
  readonly endpoint: string;
  readonly protocol: ByokConfigInput["protocol"];
}

const byokAddress = (value: Record<string, unknown>): ByokAddress | null =>
  typeof value.base_url === "string" &&
  value.base_url.trim().length > 0 &&
  value.base_url.length <= 2048 &&
  isByokUrlPath(value.path) &&
  isByokUrlPath(value.endpoint) &&
  isByokProtocol(value.protocol)
    ? {
        base_url: value.base_url.trim(),
        path: value.path,
        endpoint: value.endpoint,
        protocol: value.protocol,
      }
    : null;

const BYOK_ADDRESS_KEYS = ["base_url", "path", "endpoint", "protocol"];

// Never include the request body in the error; it carries the API key.
const parseByokInput = (value: unknown): ByokConfigInput => {
  const address = isRecord(value) ? byokAddress(value) : null;
  const rawDisplayName = isRecord(value) ? value.display_name : undefined;
  const trimmedDisplayName =
    typeof rawDisplayName === "string" ? rawDisplayName.trim() : undefined;
  const displayNameValid =
    rawDisplayName === undefined ||
    (typeof rawDisplayName === "string" &&
      !/[\r\n\0]/.test(rawDisplayName) &&
      Array.from(trimmedDisplayName ?? "").length <= 64);
  if (
    !isRecord(value) ||
    !address ||
    Object.keys(value).some(
      (key) =>
        ![
          ...BYOK_ADDRESS_KEYS,
          "api_key",
          "model_id",
          "display_name",
          "context_window",
          "reuse_saved_key",
        ].includes(key),
    ) ||
    typeof value.model_id !== "string" ||
    !BYOK_MODEL_ID_PATTERN.test(value.model_id.trim()) ||
    !displayNameValid ||
    (value.api_key !== undefined &&
      (typeof value.api_key !== "string" || value.api_key.length > 4096)) ||
    (value.context_window !== undefined &&
      (!Number.isSafeInteger(value.context_window) ||
        Number(value.context_window) < 1 ||
        Number(value.context_window) > 2_147_483_647)) ||
    (value.reuse_saved_key !== undefined &&
      typeof value.reuse_saved_key !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK configuration is invalid",
    );
  }
  return {
    ...address,
    ...(value.api_key !== undefined ? { api_key: value.api_key } : {}),
    model_id: value.model_id.trim(),
    ...(trimmedDisplayName !== undefined
      ? { display_name: trimmedDisplayName }
      : {}),
    ...(value.context_window !== undefined
      ? { context_window: Number(value.context_window) }
      : {}),
    ...(value.reuse_saved_key !== undefined
      ? { reuse_saved_key: value.reuse_saved_key }
      : {}),
  };
};

// Never include the request body in the error; it carries the API key.
const parseByokEndpointInput = (value: unknown): ByokConfigInput => {
  const address = isRecord(value) ? byokAddress(value) : null;
  if (
    !isRecord(value) ||
    !address ||
    Object.keys(value).some(
      (key) =>
        ![
          ...BYOK_ADDRESS_KEYS,
          "api_key",
          "reuse_saved_key",
          "self_hosted",
        ].includes(key),
    ) ||
    (value.self_hosted !== undefined &&
      typeof value.self_hosted !== "boolean") ||
    (value.api_key !== undefined &&
      (typeof value.api_key !== "string" || value.api_key.length > 4096)) ||
    (value.reuse_saved_key !== undefined &&
      typeof value.reuse_saved_key !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK endpoint is invalid",
    );
  }
  return {
    ...address,
    ...(value.api_key !== undefined ? { api_key: value.api_key } : {}),
    ...(value.reuse_saved_key !== undefined
      ? { reuse_saved_key: value.reuse_saved_key }
      : {}),
  };
};

const isModelSourceRuntime = (
  value: unknown,
): value is NonNullable<LocalModelSourceCommand["runtime"]> =>
  value === "claude" ||
  value === "codex" ||
  value === "pi" ||
  value === "antigravity" ||
  value === "gemini" ||
  value === "cursor" ||
  value === "opencode" ||
  value === "hermes" ||
  value === "dsh";

const parseByokTestRequest = (value: unknown): ByokConfigInput => {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "byok")) {
    throw new LocalComputerHttpError(
      400,
      "BYOK_INVALID_CONFIG",
      "BYOK configuration is invalid",
    );
  }
  return parseByokInput(value.byok);
};

interface ModelSourceApplyBody {
  readonly mode: NonNullable<LocalModelSourceCommand["mode"]>;
  readonly runtime?: LocalModelSourceCommand["runtime"];
  readonly local_model_id?: string;
  readonly byok?: ByokConfigInput;
  readonly self_hosted?: ByokConfigInput;
  readonly forget_self_hosted?: boolean;
  readonly kit_audio?: boolean;
}

const parseModelSourceApplyCommand = (value: unknown): ModelSourceApplyBody => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "mode",
          "runtime",
          "local_model_id",
          "byok",
          "self_hosted",
          "forget_self_hosted",
          "kit_audio",
        ].includes(key),
    ) ||
    (value.self_hosted !== undefined &&
      (value.byok !== undefined ||
        value.local_model_id !== undefined ||
        value.mode === "subscription" ||
        (value.runtime !== undefined && value.runtime !== "pi"))) ||
    (value.forget_self_hosted !== undefined &&
      (value.forget_self_hosted !== true ||
        value.mode !== "byok" ||
        value.byok !== undefined ||
        value.self_hosted !== undefined ||
        value.local_model_id !== undefined ||
        value.runtime !== undefined)) ||
    (value.kit_audio !== undefined &&
      (typeof value.kit_audio !== "boolean" ||
        value.self_hosted === undefined ||
        value.mode !== "local")) ||
    (value.mode !== "local" &&
      value.mode !== "subscription" &&
      value.mode !== "byok") ||
    (value.runtime !== undefined && !isModelSourceRuntime(value.runtime)) ||
    (value.local_model_id !== undefined &&
      !isLocalModelId(value.local_model_id))
  ) {
    throw new LocalComputerHttpError(
      400,
      "MODEL_SOURCE_INVALID",
      "Model source command is invalid",
    );
  }
  return {
    mode: value.mode,
    ...(value.runtime !== undefined ? { runtime: value.runtime } : {}),
    ...(value.local_model_id !== undefined
      ? { local_model_id: value.local_model_id }
      : {}),
    ...(value.byok !== undefined ? { byok: parseByokInput(value.byok) } : {}),
    ...(value.forget_self_hosted ? { forget_self_hosted: true } : {}),
    ...(value.self_hosted !== undefined
      ? { self_hosted: parseByokInput(value.self_hosted) }
      : {}),
    ...(value.kit_audio !== undefined ? { kit_audio: value.kit_audio } : {}),
  };
};

const modelSourceRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "MODEL_SOURCE_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelSourceError) {
    if (
      error.code === "MODEL_SOURCE_TIMEOUT" ||
      error.code === "BYOK_CHECK_TIMEOUT"
    ) {
      return new LocalComputerHttpError(503, error.code, error.message);
    }
    if (
      error.code === "BYOK_INVALID_CONFIG" ||
      error.code === "MODEL_SOURCE_INVALID" ||
      error.code === "MODEL_UNKNOWN"
    ) {
      return new LocalComputerHttpError(400, error.code, error.message);
    }
    if (
      error.code === "MODEL_SOURCE_UNSUPPORTED" ||
      error.code === "RUNTIME_NOT_ENABLED" ||
      error.code === "TOOL_NOT_INSTALLED"
    ) {
      return new LocalComputerHttpError(409, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Model source operation failed");
};

const downloadSourceRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      503,
      "download_source_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalDownloadSourceError) {
    const status = error.code === "ENV_FORCED" ? 409 : 502;
    return new LocalComputerHttpError(
      status,
      error.code.toLowerCase(),
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Download source operation failed");
};

const readDownloadSource = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  action: "status" | "set" | "redetect",
  preference?: "auto" | "cn" | "global",
) => {
  const management = options.localComputerManagement;
  if (!management?.downloadSource) {
    throw new LocalComputerHttpError(
      503,
      "download_source_unavailable",
      "Download source is unavailable",
    );
  }
  try {
    return writeJson(
      context,
      200,
      await management.downloadSource({
        tenantId: options.pathId(context, "tenantId"),
        ownerActorId: options.pathId(context, "ownerActorId"),
        computerId: options.pathId(context, "computerId"),
        action,
        ...(preference ? { preference } : {}),
        signal: context.req.raw.signal,
      }),
    );
  } catch (error) {
    throw downloadSourceRequestError(error);
  }
};

export function registerLocalComputerDownloadSourceRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "getLocalComputerDownloadSource"
    | "setLocalComputerDownloadSource"
    | "redetectLocalComputerDownloadSource"
  >,
): void {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/download-source";
  app.get(basePath, handlers.getLocalComputerDownloadSource);
  app.put(basePath, handlers.setLocalComputerDownloadSource);
  app.all(basePath, (context) => methodNotAllowed(context, "GET, PUT"));
  const redetectPath = `${basePath}/redetect`;
  app.post(redetectPath, handlers.redetectLocalComputerDownloadSource);
  app.all(redetectPath, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerStaticMetricsRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "queryLocalComputerModelsStaticMetrics"
    | "queryLocalComputerModelRequestMetrics"
  >,
): void {
  const staticPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-models/static-metrics";
  app.post(staticPath, handlers.queryLocalComputerModelsStaticMetrics);
  app.all(staticPath, (context) => methodNotAllowed(context, "POST"));
  const requestPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-models/request-metrics";
  app.post(requestPath, handlers.queryLocalComputerModelRequestMetrics);
  app.all(requestPath, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerModelSourceRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    | "getLocalComputerModelSource"
    | "applyLocalComputerModelSource"
    | "testLocalComputerByok"
    | "listLocalComputerByokModels"
  >,
): void {
  const basePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/model-source";
  const testPath = `${basePath}/test`;
  const modelsPath = `${basePath}/models`;
  app.get(basePath, handlers.getLocalComputerModelSource);
  app.post(basePath, handlers.applyLocalComputerModelSource);
  app.all(basePath, (context) => methodNotAllowed(context, "GET, POST"));
  app.post(testPath, handlers.testLocalComputerByok);
  app.all(testPath, (context) => methodNotAllowed(context, "POST"));
  app.post(modelsPath, handlers.listLocalComputerByokModels);
  app.all(modelsPath, (context) => methodNotAllowed(context, "POST"));
}

const systemTelemetryRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerHttpError) return error;
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "SYSTEM_TELEMETRY_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalSystemTelemetryError) {
    if (error.code === "SYSTEM_TELEMETRY_UNSUPPORTED") {
      return new LocalComputerHttpError(409, error.code, error.message);
    }
    if (
      error.code === "SYSTEM_TELEMETRY_TIMEOUT" ||
      error.code === "SYSTEM_TELEMETRY_EXPIRED"
    ) {
      return new LocalComputerHttpError(504, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("System telemetry probe failed");
};

export function registerLocalComputerSystemTelemetryRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "getLocalComputerSystemTelemetry">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/system-telemetry";
  app.get(path, handlers.getLocalComputerSystemTelemetry);
  app.all(path, (context) => methodNotAllowed(context, "GET"));
}

const LOCAL_AI_CONTROL_ACTION_REGISTRY = {
  mesh_status: true,
  set_game_mode: true,
  airlock_status: true,
  update_policy: true,
  update_glossary: true,
  purge_vault: true,
  submit_decision: true,
  privacy_compare: true,
  escalation_prepare: true,
  escalation_resolve: true,
  escalation_rehydrate: true,
  local_gateway_status: true,
  local_gateway_models: true,
  local_gateway_takeover: true,
  local_gateway_restore: true,
  local_media_status: true,
  local_media_models: true,
  local_media_manage: true,
  local_ocr: true,
  local_custom_models_list: true,
  local_custom_models_probe: true,
  local_custom_models_install: true,
  local_custom_models_remove: true,
  hardware_accel_get: true,
  hardware_accel_set: true,
  dsh_settings_get: true,
  dsh_settings_set: true,
  cli_tools_status: true,
  cli_tools_start_job: true,
  cli_tools_get_job: true,
  cli_tools_cancel_job: true,
  dsh_extensions_list: true,
  dsh_extensions_set_enabled: true,
  dsh_extensions_install: true,
  dsh_extensions_uninstall: true,
  dsh_extensions_probe: true,
  dsh_extensions_refresh_market: true,
  cua_blocked_apps_get: true,
  cua_blocked_apps_set: true,
  cua_blocked_apps_list_running: true,
  local_benchmark_start: true,
  local_benchmark_status: true,
  local_benchmark_cancel: true,
  local_models_hub_search: true,
  local_perf_rollup: true,
  local_health_summary: true,
  local_health_overview: true,
  local_health_run_checkup: true,
  local_health_prepare_apply: true,
  local_health_apply_daemon: true,
  pi_compaction_threshold: true,
  local_health_finalize_snapshot: true,
  local_health_rollback_daemon: true,
  local_health_dismiss: true,
  local_health_policy_update: true,
  local_vault_list: true,
  local_vault_status: true,
  local_vault_reindex: true,
  local_vault_search: true,
  local_vault_update_access: true,
  autoreview_status: true,
  autoreview_update_config: true,
  autoreview_upsert_rule: true,
  autoreview_delete_rule: true,
  autoreview_reset_breaker: true,
  autoreview_record_approval: true,
  autoreview_revoke_autonomy: true,
  autoreview_evaluate: true,
  update_org_policy: true,
  org_policy_status: true,
  flush_enterprise_audit: true,
  mcp_tools_baseline_list: true,
  mcp_tools_baseline_approve: true,
  mcp_tools_baseline_reject: true,
} as const satisfies Record<LocalAiControlActionName, true>;

export const VALID_LOCAL_AI_CONTROL_ACTIONS: ReadonlySet<LocalAiControlActionName> =
  new Set(
    Object.keys(LOCAL_AI_CONTROL_ACTION_REGISTRY) as LocalAiControlActionName[],
  );

function isLocalAiControlAction(
  value: unknown,
): value is LocalAiControlActionName {
  return (
    typeof value === "string" &&
    VALID_LOCAL_AI_CONTROL_ACTIONS.has(value as LocalAiControlActionName)
  );
}

const localAiControlRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerHttpError) return error;
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_AI_CONTROL_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalAiControlError) {
    return new LocalComputerHttpError(
      localAiControlErrorStatus(error.code),
      error.code,
      error.message,
      error.retryable,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local AI control command failed");
};

const LOCAL_AI_CONTROL_400_CODES = new Set(
  "LOCAL_AI_CONTROL_INVALID EXTGW_INVALID_REQUEST EXTGW_INVALID_PORT EXTGW_INVALID_RUNTIME INVALID_REQUEST INVALID_INPUT INVALID_TARGET ENGINE_UNKNOWN MODEL_UNKNOWN ACTION_UNSUPPORTED LOCAL_BENCHMARK_INVALID HUB_SEARCH_INVALID LOCAL_HEALTH_INVALID AUTOREVIEW_NON_LOOPBACK_ENDPOINT AUTOREVIEW_INVALID ORG_POLICY_INVALID INVALID_PACKAGE_SPEC INVALID_MARKET_INDEX MANIFEST_VERSION_INVALID INVALID_CUSTOM_MODEL_ID INVALID_REPO_ID INVALID_CATEGORY INVALID_SOURCE INVALID_LOCAL_PATH LOCAL_PATH_NOT_FOUND NO_WEIGHT_FILES SYMLINK_FORBIDDEN INVALID_ENDPOINT REDIRECT_BLOCKED".split(
    " ",
  ),
);
const LOCAL_AI_CONTROL_409_CODES = new Set(
  "CLI_TOOLS_UNSUPPORTED_DAEMON CLI_TOOL_JOB_CONFLICT LOCAL_AI_CONTROL_UNSUPPORTED EXTGW_UNSUPPORTED_PROTOCOL PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL EXTGW_HERMES_IGNORE_USER_CONFIG EXTGW_UPSTREAM_UNAVAILABLE EXTGW_AIRLOCK_PROXY_REQUIRED AIRGAP_BLOCKED JOB_RUNNING EXTERNAL_ENGINE_UNMANAGED EXTERNAL_MODEL_UNMANAGED PLATFORM_UNSUPPORTED DISK_INSUFFICIENT ENGINE_NOT_INSTALLED ONNX_ENGINE_NOT_INSTALLED OCR_UNAVAILABLE OCR_MODEL_NOT_INSTALLED MODEL_FILES_MISSING MANAGER_UNAVAILABLE PYTHON_NOT_FOUND LOCAL_BENCHMARK_ALREADY_RUNNING LOCAL_BENCHMARK_MODEL_NOT_LOADED LOCAL_BENCHMARK_MEMORY_PRESSURE LOCAL_BENCHMARK_NOT_RUNNING LOCAL_HEALTH_UNSUPPORTED APPLY_IN_PROGRESS CONFIG_DRIFTED MANUAL_DRIFT_DETECTED ROLLBACK_IN_PROGRESS HUB_SEARCH_AIRGAP_BLOCKED PACKAGE_MANAGER_MISSING CONFIRMATION_REQUIRED INCOMPATIBLE_RUNTIME UNSUPPORTED_PLATFORM DSH_NOT_INSTALLED PROTECTED_BUNDLE EXTENSION_NOT_INSTALLED BUILD_SCRIPTS_BLOCKED EXTENSION_UNINSTALL_FAILED EXTENSION_COMMIT_FAILED EXTENSION_STATE_CORRUPT BUILTIN_MODEL_PROTECTED CUSTOM_MODEL_EXISTS CUSTOM_REGISTRY_FULL CUSTOM_REGISTRY_TOO_LARGE CUSTOM_MODEL_CONFLICT MCP_BASELINE_DIGEST_MISMATCH".split(
    " ",
  ),
);
const localAiControlErrorStatus = (code: string): LocalComputerHttpStatus => {
  if (code === "PAYLOAD_TOO_LARGE") return 413;
  if (
    code === "LOCAL_AI_CONTROL_TIMEOUT" ||
    code === "LOCAL_AI_CONTROL_EXPIRED" ||
    code === "HUB_SEARCH_TIMEOUT" ||
    code === "LOCAL_MEDIA_TIMEOUT"
  )
    return 504;
  if (code === "POLICY_LOCKED" || code === "AUTOREVIEW_POLICY_LOCKED")
    return 403;
  if (code === "LOCAL_HEALTH_NOT_FOUND") return 404;
  if (
    code === "HUB_SEARCH_RATE_LIMITED" ||
    code === "IDEMPOTENCY_STORE_FULL" ||
    code === "LOCAL_MEDIA_NOT_INSTALLED" ||
    code === "AIRLOCK_PERSIST_FAILED" ||
    code === "MCP_BASELINE_STORE_CORRUPTED" ||
    code === "BASELINE_PERSIST_FAILED" ||
    code === "MCP_BASELINE_UNAVAILABLE"
  )
    return 503;
  if (code === "CLI_TOOL_JOB_NOT_FOUND") return 404;
  if (LOCAL_AI_CONTROL_400_CODES.has(code)) return 400;
  if (LOCAL_AI_CONTROL_409_CODES.has(code)) return 409;
  return 502;
};

export function registerLocalComputerAiControlRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "executeLocalComputerAiControl">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-ai-control";
  app.post(path, handlers.executeLocalComputerAiControl);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

const VALID_ANTIGRAVITY_VAULT_ACTIONS: ReadonlySet<LocalAntigravityVaultAction> =
  new Set(["list"]);

const isAntigravityVaultAction = (
  value: unknown,
): value is LocalAntigravityVaultAction =>
  typeof value === "string" &&
  VALID_ANTIGRAVITY_VAULT_ACTIONS.has(value as LocalAntigravityVaultAction);

const parseAntigravityVaultRequest = (value: unknown) => {
  const allowedKeys = new Set(["action", "expires_at"]);
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key)) ||
    !isAntigravityVaultAction(value.action) ||
    (value.expires_at !== undefined && !isTimestamp(value.expires_at))
  ) {
    throw new LocalComputerHttpError(
      400,
      "ANTIGRAVITY_VAULT_INVALID",
      "Antigravity status inspection request is invalid",
    );
  }
  return {
    action: value.action,
    ...(typeof value.expires_at === "string"
      ? { expires_at: value.expires_at }
      : {}),
  };
};

const antigravityVaultHttpStatus = (code: string): LocalComputerHttpStatus => {
  switch (code) {
    case "ANTIGRAVITY_VAULT_FORBIDDEN":
      return 403;
    case "ANTIGRAVITY_VAULT_INVALID":
      return 400;
    case "ANTIGRAVITY_VAULT_UNSUPPORTED":
      return 409;
    case "ANTIGRAVITY_VAULT_TIMEOUT":
    case "ANTIGRAVITY_VAULT_EXPIRED":
      return 504;
    default:
      return 502;
  }
};

const antigravityVaultRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerHttpError) return error;
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "ANTIGRAVITY_VAULT_UNSUPPORTED",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Native Antigravity Account Vault request failed");
};

export function registerLocalComputerAntigravityVaultRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "executeLocalComputerAntigravityVault"
  >,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/antigravity-vault:execute";
  app.post(path, handlers.executeLocalComputerAntigravityVault);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

const parseRoutinePrecheckRequest = (value: unknown) => {
  const allowedKeys = new Set([
    "workspace_grant_id",
    "command",
    "timeout_ms",
    "expires_at",
  ]);
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key)) ||
    typeof value.workspace_grant_id !== "string" ||
    value.workspace_grant_id.trim().length === 0 ||
    value.workspace_grant_id.length > 128 ||
    typeof value.command !== "string" ||
    value.command.trim().length === 0 ||
    value.command.length > MAX_ROUTINE_PRECHECK_COMMAND_LENGTH ||
    (value.timeout_ms !== undefined &&
      (!Number.isSafeInteger(value.timeout_ms) ||
        Number(value.timeout_ms) < MIN_ROUTINE_PRECHECK_TIMEOUT_MS ||
        Number(value.timeout_ms) > MAX_ROUTINE_PRECHECK_TIMEOUT_MS)) ||
    (value.expires_at !== undefined && !isTimestamp(value.expires_at))
  ) {
    throw new LocalComputerHttpError(
      400,
      "ROUTINE_PRECHECK_INVALID",
      "Routine precheck execution request is invalid",
    );
  }
  return {
    workspace_grant_id: value.workspace_grant_id.trim(),
    command: value.command,
    ...(typeof value.timeout_ms === "number"
      ? { timeout_ms: value.timeout_ms }
      : {}),
    ...(typeof value.expires_at === "string"
      ? { expires_at: value.expires_at }
      : {}),
  };
};

const routinePrecheckHttpStatus = (code: string): LocalComputerHttpStatus => {
  switch (code) {
    case "ROUTINE_PRECHECK_FORBIDDEN":
      return 403;
    case "ROUTINE_PRECHECK_INVALID":
      return 400;
    case "ROUTINE_PRECHECK_UNSUPPORTED":
    case "ROUTINE_PRECHECK_GRANT_UNAVAILABLE":
      return 409;
    case "ROUTINE_PRECHECK_TIMEOUT":
    case "ROUTINE_PRECHECK_EXPIRED":
      return 504;
    default:
      return 502;
  }
};

const routinePrecheckRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerHttpError) return error;
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "ROUTINE_PRECHECK_UNSUPPORTED",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local Computer Routine precheck request failed");
};

export function registerLocalComputerRoutinePrecheckRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "executeLocalComputerRoutinePrecheck"
  >,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/routine-precheck:execute";
  app.post(path, handlers.executeLocalComputerRoutinePrecheck);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

const VALID_GOOGLE_DIRECT_ACTIONS: ReadonlySet<LocalGoogleDirectAction> =
  new Set([
    "status",
    "gmail_profile",
    "gmail_list",
    "gmail_get",
    "gmail_get_draft",
    "gmail_create_draft",
    "gmail_update_draft",
    "gmail_send_draft",
    "gmail_send_email",
    "calendar_list_calendars",
    "calendar_list_events",
    "calendar_get_event",
    "calendar_create_event",
    "calendar_update_event",
    "calendar_delete_event",
    "drive_list_files",
    "drive_get_file",
  ]);

const isGoogleDirectAction = (
  value: unknown,
): value is LocalGoogleDirectAction =>
  typeof value === "string" &&
  VALID_GOOGLE_DIRECT_ACTIONS.has(value as LocalGoogleDirectAction);

const parseGoogleDirectRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "action" && key !== "arguments" && key !== "expires_at",
    ) ||
    !isGoogleDirectAction(value.action) ||
    (value.arguments !== undefined && !isRecord(value.arguments)) ||
    (value.expires_at !== undefined && !isTimestamp(value.expires_at))
  ) {
    throw new LocalComputerHttpError(
      400,
      "GOOGLE_DIRECT_INVALID",
      "Direct Google OAuth execution request is invalid",
    );
  }
  return {
    action: value.action,
    ...(isRecord(value.arguments) ? { arguments: value.arguments } : {}),
    ...(typeof value.expires_at === "string"
      ? { expires_at: value.expires_at }
      : {}),
  };
};

const googleDirectHttpStatus = (code: string): LocalComputerHttpStatus => {
  switch (code) {
    case "GOOGLE_DIRECT_FORBIDDEN":
      return 403;
    case "GOOGLE_DIRECT_INVALID":
      return 400;
    case "GOOGLE_DIRECT_UNSUPPORTED":
    case "GOOGLE_DIRECT_NOT_CONFIGURED":
    case "GOOGLE_DIRECT_NOT_CONNECTED":
    case "GOOGLE_DIRECT_TOKEN_REVOKED":
      return 409;
    case "GOOGLE_DIRECT_TIMEOUT":
    case "GOOGLE_DIRECT_EXPIRED":
      return 504;
    default:
      return 502;
  }
};

const googleDirectRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerHttpError) return error;
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      "Local Computer is offline",
    );
  }
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      "Local Computer was not found",
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "GOOGLE_DIRECT_UNSUPPORTED",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Direct Google OAuth execution failed");
};

export function registerLocalComputerGoogleDirectRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "executeLocalComputerGoogleDirect"
  >,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/google-direct:execute";
  app.post(path, handlers.executeLocalComputerGoogleDirect);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerLookAroundProbeRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "probeLocalComputerLookAround">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/look-around:probe";
  app.post(path, handlers.probeLocalComputerLookAround);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerLookAroundRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "runLocalComputerLookAround">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/look-around:run";
  app.post(path, handlers.runLocalComputerLookAround);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerPluginRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "configureLocalComputerPlugin">,
): void {
  const harnessPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-plugins/:pluginId";
  app.post(harnessPath, handlers.configureLocalComputerPlugin);
  app.all(harnessPath, (context) => methodNotAllowed(context, "POST"));
}
const computerPermissions = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  step: Pick<
    LocalComputerPermissionCommand,
    "action" | "subject" | "permission"
  >,
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.computerPermissions) {
    throw new LocalComputerHttpError(
      503,
      "computer_permissions_unavailable",
      "Computer permissions are unavailable",
    );
  }
  try {
    const status = await management.computerPermissions({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      ...step,
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw computerPermissionRequestError(error);
  }
};

/**
 * Mounts the browser connection skip route next to the generated Agent
 * management routes, which do not own this path yet.
 */
export const registerLocalComputerBrowserSkipRoute = (
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "skipLocalComputerBrowserConnection"
  >,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/browser-connection/skip";
  app.post(path, handlers.skipLocalComputerBrowserConnection);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

/**
 * Mounts the permission routes next to the generated Agent management routes,
 * which do not own this path yet.
 */
export const registerLocalComputerPermissionRoutes = (
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "getLocalComputerPermissions" | "actOnLocalComputerPermission"
  >,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/permissions";
  app.get(path, handlers.getLocalComputerPermissions);
  app.post(path, handlers.actOnLocalComputerPermission);
  app.all(path, (context) => methodNotAllowed(context, "GET, POST"));
};

const runtimeSetup = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  step: Pick<
    LocalRuntimeSetupCommand,
    "runtime" | "action" | "method" | "code"
  >,
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.runtimeSetup) {
    throw new LocalComputerHttpError(
      503,
      "runtime_setup_unavailable",
      "Runtime setup is unavailable",
    );
  }
  try {
    const status = await management.runtimeSetup({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      ...step,
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw runtimeSetupRequestError(error);
  }
};

export function registerLocalComputerRuntimeSetupRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "getLocalComputerRuntimeSetup" | "actOnLocalComputerRuntimeSetup"
  >,
): void {
  const postPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/runtime-setup";
  const getPath = `${postPath}/:runtimeType`;
  app.post(postPath, handlers.actOnLocalComputerRuntimeSetup);
  app.all(postPath, (context) => methodNotAllowed(context, "POST"));
  app.get(getPath, handlers.getLocalComputerRuntimeSetup);
  app.all(getPath, (context) => methodNotAllowed(context, "GET"));
}

const parseManagedSetupRuntime = (value: unknown): ManagedSetupRuntime => {
  if (isManagedSetupRuntime(value)) return value;
  throw new LocalComputerHttpError(
    400,
    "invalid_runtime_setup_request",
    "Runtime setup request specifies an unsupported runtime",
  );
};

const RUNTIME_SETUP_REQUEST_KEYS = ["runtime", "action", "method", "code"];

// Never include the request body in the error; submit_code carries an OAuth code.
const parseRuntimeSetupRequest = (
  value: unknown,
): Pick<LocalRuntimeSetupCommand, "runtime" | "action" | "method" | "code"> => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !RUNTIME_SETUP_REQUEST_KEYS.includes(key),
    ) ||
    !isManagedSetupRuntime(value.runtime) ||
    (value.action !== "install" &&
      value.action !== "update" &&
      value.action !== "login" &&
      value.action !== "submit_code" &&
      value.action !== "cancel") ||
    (value.method !== undefined &&
      value.method !== "browser" &&
      value.method !== "device") ||
    (value.code !== undefined &&
      (typeof value.code !== "string" || value.code.length > 4096))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Runtime setup request is invalid",
    );
  }
  const code = typeof value.code === "string" ? value.code.trim() : undefined;
  if (value.action === "submit_code" && !code) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Authorization code is required",
    );
  }
  if (value.action !== "submit_code" && value.code !== undefined) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Authorization code is only allowed for submit_code",
    );
  }
  if (value.action !== "login" && value.method !== undefined) {
    throw new LocalComputerHttpError(
      400,
      "invalid_runtime_setup_request",
      "Runtime login method is only allowed for login",
    );
  }
  const method =
    value.method === "browser" || value.method === "device"
      ? value.method
      : undefined;
  return {
    runtime: value.runtime,
    action: value.action,
    ...(method ? { method } : {}),
    ...(code ? { code } : {}),
  };
};

const runtimeSetupRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "runtime_setup_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalRuntimeSetupError) {
    return error.code === "RUNTIME_SETUP_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Runtime setup operation failed");
};

/**
 * Mounts the local-models action route next to the generated Agent
 * management routes, which do not own this path yet.
 */
export const registerLocalComputerModelRoutes = (
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "actOnLocalComputerModels">,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-model-actions";
  app.post(path, handlers.actOnLocalComputerModels);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

export function registerLocalComputerModelsKitRoutes(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "actOnLocalComputerModelsKit">,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-models-kit-actions";
  app.post(path, handlers.actOnLocalComputerModelsKit);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export const registerLocalComputerSpeechRoutes = (
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "actOnLocalComputerSpeech">,
): void => {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-speech-actions";
  app.post(path, handlers.actOnLocalComputerSpeech);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

export const registerLocalAsrTranscribeRoute = (
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "transcribeLocalAsr">,
): void => {
  const path = "/internal/v1/voice/local-asr/transcribe";
  app.post(path, handlers.transcribeLocalAsr);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
};

export function registerLocalTtsSynthesizeRoute(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "synthesizeLocalTts">,
): void {
  const path = "/internal/v1/voice/local-tts/synthesize";
  app.post(path, handlers.synthesizeLocalTts);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalTtsStreamRoute(
  app: Hono,
  handlers: Pick<LocalComputerRouteHandlers, "streamLocalTts">,
): void {
  const path = "/internal/v1/voice/local-tts/stream";
  app.post(path, handlers.streamLocalTts);
  app.all(path, (context) => methodNotAllowed(context, "POST"));
}

export function registerLocalComputerTtsRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "actOnLocalComputerTts" | "synthesizeLocalComputerTts"
  >,
): void {
  const actionsPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-tts-actions";
  const synthesizePath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/local-tts-synthesize";
  app.post(actionsPath, handlers.actOnLocalComputerTts);
  app.all(actionsPath, (context) => methodNotAllowed(context, "POST"));
  app.post(synthesizePath, handlers.synthesizeLocalComputerTts);
  app.all(synthesizePath, (context) => methodNotAllowed(context, "POST"));
}

const LOCAL_MODEL_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "load",
  "unload",
  "remove",
  "refresh",
  "upgrade_engine",
]);

const parseLocalModelActionCommand = (value: unknown) => {
  const unloadFirst = isRecord(value) ? value.unload_first : undefined;
  const force = isRecord(value) ? value.force : undefined;
  const deferUntilIdle = isRecord(value) ? value.defer_until_idle : undefined;
  const forceTerminate = isRecord(value) ? value.force_terminate : undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "unload_first",
          "force",
          "defer_until_idle",
          "force_terminate",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_MODEL_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    // refresh names no model; every other action names one.
    (value.action === "refresh") !== (value.model_id === undefined) ||
    (value.model_id !== undefined && !isLocalModelId(value.model_id)) ||
    (unloadFirst !== undefined &&
      (value.action !== "load" ||
        !Array.isArray(unloadFirst) ||
        unloadFirst.length > 64 ||
        !unloadFirst.every(isLocalModelId) ||
        new Set(unloadFirst).size !== unloadFirst.length)) ||
    (force !== undefined &&
      (value.action !== "load" || typeof force !== "boolean")) ||
    (deferUntilIdle !== undefined &&
      (value.action !== "upgrade_engine" ||
        typeof deferUntilIdle !== "boolean")) ||
    (forceTerminate !== undefined &&
      (value.action !== "upgrade_engine" ||
        typeof forceTerminate !== "boolean")) ||
    (deferUntilIdle === true && forceTerminate === true)
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODEL_ACTION",
      "Local model action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalModelActionCommand["action"];
    readonly model_id?: string;
    readonly unload_first?: readonly string[];
    readonly force?: boolean;
    readonly defer_until_idle?: boolean;
    readonly force_terminate?: boolean;
    readonly expires_at: string;
  };
};

const localModelsRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_MODELS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelsActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_MODELS_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local models action failed");
};

const LOCAL_MODELS_KIT_ACTIONS: ReadonlySet<unknown> = new Set([
  "check",
  "apply",
  "rollback",
  "dismiss",
  "set_auto_update",
]);
const LOCAL_MODELS_KIT_CHANNELS: ReadonlySet<unknown> = new Set([
  "stable",
  "next",
]);

function parseLocalModelsKitActionCommand(value: unknown) {
  const forceRetry = isRecord(value) ? value.force_retry : undefined;
  const channel = isRecord(value) ? value.channel : undefined;
  const autoUpdateEnabled = isRecord(value)
    ? value.auto_update_enabled
    : undefined;
  const allowsCheckApplyOptions =
    isRecord(value) && (value.action === "check" || value.action === "apply");
  const isSetAutoUpdate = isRecord(value) && value.action === "set_auto_update";
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "force_retry",
          "channel",
          "auto_update_enabled",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_MODELS_KIT_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (forceRetry !== undefined &&
      (!allowsCheckApplyOptions || typeof forceRetry !== "boolean")) ||
    (channel !== undefined &&
      (!allowsCheckApplyOptions || !LOCAL_MODELS_KIT_CHANNELS.has(channel))) ||
    (isSetAutoUpdate && typeof autoUpdateEnabled !== "boolean") ||
    (!isSetAutoUpdate && autoUpdateEnabled !== undefined)
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_MODELS_KIT_ACTION",
      "Local models kit action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalModelsKitActionCommand["action"];
    readonly force_retry?: boolean;
    readonly channel?: LocalModelsKitActionCommand["channel"];
    readonly auto_update_enabled?: boolean;
    readonly expires_at: string;
  };
}

function localModelsKitRequestError(error: unknown): Error {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_MODELS_KIT_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalModelsKitActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_MODELS_KIT_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local models kit action failed");
}

const LOCAL_SPEECH_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const LOCAL_SPEECH_LANGUAGE_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/u;
const LOCAL_SPEECH_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "remove",
  "load",
  "unload",
  "configure",
  "refresh",
]);
const LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS: ReadonlySet<unknown> = new Set([
  "download",
  "cancel",
  "remove",
  "load",
]);

const isLocalSpeechModelId = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_SPEECH_MODEL_ID_PATTERN.test(value);

const isLocalSpeechLanguage = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_SPEECH_LANGUAGE_PATTERN.test(value);

const isKeepLoadedSeconds = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= -1 &&
  value <= 86_400;

const parseLocalSpeechActionCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "use_gpu",
          "keep_loaded_seconds",
          "language",
          "include_gpu_engine",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_SPEECH_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS.has(value.action) &&
      !isLocalSpeechModelId(value.model_id)) ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.include_gpu_engine !== undefined &&
      typeof value.include_gpu_engine !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_SPEECH_ACTION",
      "Local speech action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalSpeechActionCommand["action"];
    readonly model_id?: string;
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly language?: string;
    readonly include_gpu_engine?: boolean;
    readonly expires_at: string;
  };
};

const LOCAL_SPEECH_VAD_DETECTORS: ReadonlySet<unknown> = new Set([
  "silero",
  "rms_fallback",
  "unknown",
]);

const LOCAL_SPOKEN_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u;
const LOCAL_VOCAB_CONTROL_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const isLocalSpeechSpokenLanguages = (value: unknown): value is string[] => {
  if (!Array.isArray(value) || value.length > 8) return false;
  return value.every(
    (item) =>
      typeof item === "string" &&
      item.length >= 2 &&
      item.length <= 32 &&
      item !== "auto" &&
      LOCAL_SPOKEN_LANGUAGE_PATTERN.test(item),
  );
};

const isLocalSpeechCustomVocabulary = (value: unknown): value is string[] => {
  if (!Array.isArray(value) || value.length > 200) return false;
  for (const item of value) {
    if (typeof item !== "string") return false;
    if (LOCAL_VOCAB_CONTROL_PATTERN.test(item)) return false;
    const trimmed = item.trim();
    if (!trimmed || [...trimmed].length > 64) return false;
  }
  return true;
};

const parseLocalAsrTranscribeRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "tenant_id",
          "owner_actor_id",
          "computer_id",
          "model_id",
          "language",
          "spoken_languages",
          "custom_vocabulary",
          "use_gpu",
          "keep_loaded_seconds",
          "vad_detector",
          "audio_wav_base64",
        ].includes(key),
    ) ||
    !isProtocolId(value.tenant_id) ||
    !isProtocolId(value.owner_actor_id) ||
    !isProtocolId(value.computer_id) ||
    typeof value.audio_wav_base64 !== "string" ||
    value.audio_wav_base64.length === 0 ||
    value.audio_wav_base64.length > LOCAL_ASR_MAX_BODY_BYTES ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.spoken_languages !== undefined &&
      !isLocalSpeechSpokenLanguages(value.spoken_languages)) ||
    (value.custom_vocabulary !== undefined &&
      !isLocalSpeechCustomVocabulary(value.custom_vocabulary)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.vad_detector !== undefined &&
      !LOCAL_SPEECH_VAD_DETECTORS.has(value.vad_detector))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_ASR_REQUEST",
      "Local ASR transcription request is invalid",
    );
  }
  return value as {
    readonly tenant_id: string;
    readonly owner_actor_id: string;
    readonly computer_id: string;
    readonly model_id?: string;
    readonly language?: string;
    readonly spoken_languages?: string[];
    readonly custom_vocabulary?: string[];
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly vad_detector?: "silero" | "rms_fallback" | "unknown";
    readonly audio_wav_base64: string;
  };
};

const localSpeechRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_SPEECH_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalSpeechActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_SPEECH_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local speech action failed");
};

const localAsrTranscribeRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_SPEECH_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalAsrTranscribeTimeoutError) {
    return new LocalComputerHttpError(504, "LOCAL_ASR_TIMEOUT", error.message);
  }
  if (error instanceof LocalAsrTranscribeFailedError) {
    return new LocalComputerHttpError(
      error.retryable ? 503 : 502,
      error.code,
      error.message,
    );
  }
  return error instanceof Error
    ? error
    : new Error("Local ASR transcription failed");
};

const LOCAL_TTS_VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const LOCAL_TTS_MAX_INPUT_CHARS = 4096;
const LOCAL_TTS_MAX_INSTRUCTIONS_CHARS = 1000;

const isLocalTtsVoiceId = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_TTS_VOICE_ID_PATTERN.test(value);

const isLocalTtsSpeed = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0.5 &&
  value <= 2.0;

const isLocalTtsResponseFormat = (value: unknown): value is "wav" | "pcm" =>
  value === "wav" || value === "pcm";

const parseLocalTtsActionCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "request_id",
          "action",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "language",
          "include_gpu_engine",
          "expires_at",
        ].includes(key),
    ) ||
    !isProtocolId(value.request_id) ||
    !LOCAL_SPEECH_ACTIONS.has(value.action) ||
    !isTimestamp(value.expires_at) ||
    (LOCAL_SPEECH_MODEL_REQUIRED_ACTIONS.has(value.action) &&
      !isLocalSpeechModelId(value.model_id)) ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.voice !== undefined && !isLocalTtsVoiceId(value.voice)) ||
    (value.speed !== undefined && !isLocalTtsSpeed(value.speed)) ||
    (value.response_format !== undefined &&
      !isLocalTtsResponseFormat(value.response_format)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.language !== undefined && !isLocalSpeechLanguage(value.language)) ||
    (value.include_gpu_engine !== undefined &&
      typeof value.include_gpu_engine !== "boolean")
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_ACTION",
      "Local TTS action is invalid",
    );
  }
  return value as {
    readonly request_id: string;
    readonly action: LocalTtsActionCommand["action"];
    readonly model_id?: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly response_format?: "wav" | "pcm";
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly language?: string;
    readonly include_gpu_engine?: boolean;
    readonly expires_at: string;
  };
};

// Never include input or instructions in the error; they carry user speech text.
const parseLocalTtsSynthesizeCommand = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "input",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "instructions",
        ].includes(key),
    ) ||
    typeof value.input !== "string" ||
    value.input.trim().length === 0 ||
    Array.from(value.input).length > LOCAL_TTS_MAX_INPUT_CHARS ||
    (value.model_id !== undefined && !isLocalSpeechModelId(value.model_id)) ||
    (value.voice !== undefined && !isLocalTtsVoiceId(value.voice)) ||
    (value.speed !== undefined && !isLocalTtsSpeed(value.speed)) ||
    (value.response_format !== undefined &&
      !isLocalTtsResponseFormat(value.response_format)) ||
    (value.use_gpu !== undefined && typeof value.use_gpu !== "boolean") ||
    (value.keep_loaded_seconds !== undefined &&
      !isKeepLoadedSeconds(value.keep_loaded_seconds)) ||
    (value.instructions !== undefined &&
      (typeof value.instructions !== "string" ||
        Array.from(value.instructions).length >
          LOCAL_TTS_MAX_INSTRUCTIONS_CHARS))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_REQUEST",
      "Local TTS synthesis request is invalid",
    );
  }
  return value as {
    readonly input: string;
    readonly model_id?: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly response_format?: "wav" | "pcm";
    readonly use_gpu?: boolean;
    readonly keep_loaded_seconds?: number;
    readonly instructions?: string;
  };
};

// Never include input or instructions in the error; they carry user speech text.
const parseInternalLocalTtsSynthesizeRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "tenant_id",
          "owner_actor_id",
          "computer_id",
          "input",
          "model_id",
          "voice",
          "speed",
          "response_format",
          "use_gpu",
          "keep_loaded_seconds",
          "instructions",
          "context_id",
        ].includes(key),
    ) ||
    !isProtocolId(value.tenant_id) ||
    !isProtocolId(value.owner_actor_id) ||
    !isProtocolId(value.computer_id) ||
    (value.context_id !== undefined &&
      (typeof value.context_id !== "string" ||
        value.context_id.trim().length === 0 ||
        value.context_id.length > 128))
  ) {
    throw new LocalComputerHttpError(
      400,
      "INVALID_LOCAL_TTS_REQUEST",
      "Local TTS synthesis request is invalid",
    );
  }
  const { tenant_id, owner_actor_id, computer_id, context_id, ...command } =
    value;
  const parsedCommand = parseLocalTtsSynthesizeCommand(command);
  const trimmedContextId =
    typeof context_id === "string" ? context_id.trim() : undefined;
  return {
    tenant_id,
    owner_actor_id,
    computer_id,
    ...(trimmedContextId ? { context_id: trimmedContextId } : {}),
    ...parsedCommand,
  };
};

const localTtsRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_TTS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalTtsActionTimeoutError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_TTS_ACTION_TIMEOUT",
      error.message,
    );
  }
  return error instanceof Error ? error : new Error("Local TTS action failed");
};

const localTtsSynthesizeRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "LOCAL_COMPUTER_NOT_FOUND",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "LOCAL_COMPUTER_OFFLINE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_TTS_UNSUPPORTED",
      error.message,
    );
  }
  if (error instanceof LocalTtsSynthesizeTimeoutError) {
    return new LocalComputerHttpError(
      504,
      "LOCAL_TTS_SYNTHESIZE_TIMEOUT",
      error.message,
    );
  }
  if (error instanceof LocalTtsSynthesizeFailedError) {
    if (error.code === "LOCAL_TTS_STREAM_UNSUPPORTED") {
      return new LocalComputerHttpError(501, error.code, error.message);
    }
    return new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local TTS synthesis failed");
};

const browserConnection = async (
  options: {
    readonly localComputerManagement: LocalComputerManagement | undefined;
    readonly pathId: (context: Context, name: string) => string;
  },
  context: Context,
  action: LocalBrowserConnectionCommand["action"],
  body?: { readonly extension_token?: string; readonly profile?: string },
): Promise<Response> => {
  const management = requireLocalComputerManagement(
    options.localComputerManagement,
  );
  if (!management.connectLocalBrowser) {
    throw new LocalComputerHttpError(
      503,
      "browser_connection_unavailable",
      "Browser connection is unavailable",
    );
  }
  try {
    const status = await management.connectLocalBrowser({
      tenantId: options.pathId(context, "tenantId"),
      ownerActorId: options.pathId(context, "ownerActorId"),
      computerId: options.pathId(context, "computerId"),
      action,
      ...(body?.profile ? { profile: body.profile } : {}),
      ...(body?.extension_token !== undefined
        ? { extensionToken: body.extension_token }
        : {}),
      signal: context.req.raw.signal,
    });
    return writeJson(context, 200, status);
  } catch (error) {
    throw browserConnectionRequestError(error);
  }
};

export function registerLocalComputerBrowserPairingRoutes(
  app: Hono,
  handlers: Pick<
    LocalComputerRouteHandlers,
    "startLocalComputerBrowserPairing" | "cancelLocalComputerBrowserPairing"
  >,
): void {
  const path =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers/:computerId/browser-connection/pairing";
  app.post(path, handlers.startLocalComputerBrowserPairing);
  app.delete(path, handlers.cancelLocalComputerBrowserPairing);
  app.all(path, (context) => methodNotAllowed(context, "POST, DELETE"));
}

export const registerLocalComputerCompatibilityRoutes = (
  app: Hono,
  handlers: LocalComputerRouteHandlers,
): void => {
  const generatedCapabilities =
    AgentManagementRoutes as typeof AgentManagementRoutes & {
      readonly AGENT_MANAGEMENT_ROUTE_CAPABILITIES?: {
        readonly localComputers?: boolean;
      };
    };
  if (
    generatedCapabilities.AGENT_MANAGEMENT_ROUTE_CAPABILITIES?.localComputers
  ) {
    return;
  }
  const inventoryPath =
    "/v1/tenants/:tenantId/owners/:ownerActorId/local-computers";
  app.delete(`${inventoryPath}/:computerId`, handlers.removeLocalComputer);
  app.post(
    `${inventoryPath}/:computerId/skill-scans`,
    handlers.scanLocalComputerSkills,
  );
  app.post(
    `${inventoryPath}/:computerId/skill-packages`,
    handlers.packageLocalComputerSkill,
  );
  app.all(`${inventoryPath}/:computerId`, (context) =>
    methodNotAllowed(context, "DELETE"),
  );
  app.all(`${inventoryPath}/:computerId/skill-scans`, (context) =>
    methodNotAllowed(context, "POST"),
  );
  app.all(`${inventoryPath}/:computerId/skill-packages`, (context) =>
    methodNotAllowed(context, "POST"),
  );
};

const requireLocalComputerManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement => {
  if (!management) {
    throw new LocalComputerHttpError(
      503,
      "local_computer_unavailable",
      "Local Computer management is unavailable",
    );
  }
  return management;
};

const requireLocalSkillManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "scanLocalSkills">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.scanLocalSkills) {
    throw new LocalComputerHttpError(
      503,
      "local_skill_catalog_unavailable",
      "Local Skill catalog is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "scanLocalSkills">>;
};

const requireLocalSkillPackageManagement = (
  management: LocalComputerManagement | undefined,
): LocalComputerManagement &
  Required<Pick<LocalComputerManagement, "packageLocalSkill">> => {
  const available = requireLocalComputerManagement(management);
  if (!available.packageLocalSkill) {
    throw new LocalComputerHttpError(
      503,
      "local_skill_catalog_unavailable",
      "Local Skill catalog is unavailable",
    );
  }
  return available as LocalComputerManagement &
    Required<Pick<LocalComputerManagement, "packageLocalSkill">>;
};

const LOCAL_SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const LOCAL_SKILL_SHA256_PATTERN = /^[a-f0-9]{64}$/;

const parseLocalSkillPackageRequest = (value: unknown) => {
  if (!isRecord(value)) {
    throw new LocalComputerHttpError(
      400,
      "invalid_local_skill_package",
      "Local Skill package request is invalid",
    );
  }
  for (const key of Object.keys(value)) {
    if (
      key !== "request_id" &&
      key !== "runtime_type" &&
      key !== "skill_name" &&
      key !== "expected_package_sha256" &&
      key !== "expires_at"
    ) {
      throw new LocalComputerHttpError(
        400,
        "invalid_local_skill_package",
        "Local Skill package request is invalid",
      );
    }
  }
  const expectedSha = value.expected_package_sha256;
  if (
    !isProtocolId(value.request_id) ||
    !isSupportedLocalRuntimeType(value.runtime_type) ||
    typeof value.skill_name !== "string" ||
    value.skill_name.length > 64 ||
    value.skill_name.includes("--") ||
    !LOCAL_SKILL_NAME_PATTERN.test(value.skill_name) ||
    !isTimestamp(value.expires_at) ||
    (expectedSha !== undefined &&
      (typeof expectedSha !== "string" ||
        !LOCAL_SKILL_SHA256_PATTERN.test(expectedSha)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_local_skill_package",
      "Local Skill package request is invalid",
    );
  }
  return {
    request_id: value.request_id,
    runtime_type: value.runtime_type,
    skill_name: value.skill_name,
    ...(expectedSha ? { expected_package_sha256: expectedSha } : {}),
    expires_at: value.expires_at,
  };
};

const parseLocalSkillScanRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "expires_at",
      "request_id",
      "runtime_type",
      "scan_id",
    ]) ||
    !isProtocolId(value.request_id) ||
    !isProtocolId(value.scan_id) ||
    !isSupportedLocalRuntimeType(value.runtime_type) ||
    !isTimestamp(value.expires_at)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_local_skill_scan",
      "Local Skill scan request is invalid",
    );
  }
  return {
    request_id: value.request_id,
    scan_id: value.scan_id,
    runtime_type: value.runtime_type,
    expires_at: value.expires_at,
  };
};

const BROWSER_PROFILE_PATTERN =
  /^(?:Default|Profile [1-9][0-9]{0,3}|Guest Profile)$/u;
const BROWSER_EXTENSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,256}$/u;

const parseOptionalJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser pairing request is invalid",
    );
  }
};

const parseBrowserPairingStartRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== "profile") ||
    (value.profile !== undefined &&
      (typeof value.profile !== "string" ||
        !BROWSER_PROFILE_PATTERN.test(value.profile)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser pairing request is invalid",
    );
  }
  return value as { readonly profile?: string };
};

// Never include the request body in the error; it carries the token.
const parseBrowserConnectionConfigureRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "extension_token" && key !== "profile",
    ) ||
    typeof value.extension_token !== "string" ||
    !BROWSER_EXTENSION_TOKEN_PATTERN.test(value.extension_token) ||
    (value.profile !== undefined &&
      (typeof value.profile !== "string" ||
        !BROWSER_PROFILE_PATTERN.test(value.profile)))
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_browser_connection",
      "Browser connection request is invalid",
    );
  }
  return value as {
    readonly extension_token: string;
    readonly profile?: string;
  };
};

const parseComputerPermissionAction = (
  value: unknown,
): Pick<
  LocalComputerPermissionCommand,
  "action" | "subject" | "permission"
> => {
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => key !== "action" && key !== "subject" && key !== "permission",
    ) ||
    (value.action !== "prompt" &&
      value.action !== "open_settings" &&
      value.action !== "relaunch") ||
    (value.subject !== "linger" && value.subject !== "computer_use") ||
    (value.permission !== undefined &&
      value.permission !== "screen_recording" &&
      value.permission !== "accessibility") ||
    (value.action === "relaunch") !== (value.permission === undefined)
  ) {
    throw new LocalComputerHttpError(
      400,
      "invalid_computer_permission_action",
      "Computer permission action is invalid",
    );
  }
  return {
    action: value.action,
    subject: value.subject,
    ...(value.permission === undefined ? {} : { permission: value.permission }),
  };
};

const computerPermissionRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "computer_permission_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalComputerPermissionError) {
    return error.code === "COMPUTER_PERMISSION_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Computer permission operation failed");
};

const browserConnectionRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "browser_connection_capability_unavailable",
      error.message,
    );
  }
  if (error instanceof LocalBrowserConnectionError) {
    return error.code === "BROWSER_CONNECTION_TIMEOUT"
      ? new LocalComputerHttpError(503, error.code, error.message)
      : new LocalComputerHttpError(502, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Browser connection operation failed");
};

const localSkillRequestError = (error: unknown): Error => {
  if (error instanceof LocalComputerNotFoundError) {
    return new LocalComputerHttpError(
      404,
      "local_computer_not_found",
      error.message,
    );
  }
  if (error instanceof LocalComputerOfflineError) {
    return new LocalComputerHttpError(
      503,
      "local_computer_offline",
      error.message,
    );
  }
  if (error instanceof LocalRuntimeUnavailableError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_RUNTIME_UNAVAILABLE",
      error.message,
    );
  }
  if (error instanceof LocalComputerCapabilityError) {
    return new LocalComputerHttpError(
      409,
      "LOCAL_SKILL_CAPABILITY_UNAVAILABLE",
      error.message,
    );
  }
  if (error instanceof LocalSkillOperationError) {
    let status: LocalComputerHttpStatus = 409;
    if (error.code.includes("UPLOAD")) {
      status = 502;
    } else if (error.code === "LOCAL_SKILL_NOT_FOUND") {
      status = 404;
    } else if (error.code === "LOCAL_SKILL_LIMIT_EXCEEDED") {
      status = 413;
    } else if (
      error.code === "LOCAL_SKILL_PATH_UNSAFE" ||
      error.code === "LOCAL_SKILL_COMMAND_INVALID" ||
      error.code === "LOCAL_SKILL_MANIFEST_INVALID"
    ) {
      status = 400;
    }
    return new LocalComputerHttpError(status, error.code, error.message);
  }
  return error instanceof Error
    ? error
    : new Error("Local Skill operation failed");
};

const methodNotAllowed = (context: Context, allow: string): never => {
  context.header("allow", allow);
  throw new LocalComputerHttpError(
    405,
    "method_not_allowed",
    "Method not allowed",
  );
};

const hasExactKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const isProtocolId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= 64 &&
  /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value);

const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));

/** Percent-encodes non-printable-ASCII bytes so Fetch Headers never throws ByteString TypeError. */
function encodeAsciiHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7e]+/gu, (segment) => {
    try {
      return encodeURIComponent(segment);
    } catch {
      return Array.from(
        segment,
        (ch) =>
          `%u${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`,
      ).join("");
    }
  });
}

const writeJson = (
  context: Context,
  status: 200 | 201,
  value: unknown,
): Response => {
  context.header("cache-control", "no-store");
  context.status(status);
  return context.json(value);
};
