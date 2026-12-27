import type {
  AgentToDaemonEnvelope,
  CapabilityLocalAsrTranscribeExecute,
  CapabilityLocalSpeechActionExecute,
  LocalSpeechSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  LocalAsrTranscribeFailedError,
  LocalAsrTranscribeTimeoutError,
  LocalSpeechActionTimeoutError,
} from "../../../src/agent/runner-gateway/runner-local-speech.js";
import {
  createTestLocalComputerRegistry,
  type TestLocalComputerRegistry,
} from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-speech",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const speechSnapshot = (revisionTag: string): LocalSpeechSnapshot => ({
  available: true,
  observed_at: new Date().toISOString(),
  tool_version: revisionTag,
  config: {
    use_gpu: true,
    keep_loaded_seconds: 900,
    language: "auto",
  },
  runtime: {
    running: true,
    state: "loaded",
    active_model: "sensevoice-small",
    engine: "sherpa-onnx",
    requested_device: "gpu",
    effective_device: "cpu",
    fallback_reason: "cpu_optimal_for_int8",
    vram_used_bytes: 0,
    ram_used_bytes: 450_000_000,
    keep_loaded_seconds: 900,
    active_sessions: 0,
  },
  models: [
    {
      id: "sensevoice-small",
      name: "SenseVoice Small",
      engine: "sherpa-onnx",
      languages: ["zh", "en"],
      language_count: 5,
      quality_rating: "fast-cjk",
      license: "MIT",
      license_url: "https://opensource.org/licenses/MIT",
      disk_size_bytes: 230_000_000,
      vram_estimate_bytes: 0,
      ram_estimate_bytes: 450_000_000,
      gpu_supported: false,
      state: "loaded",
      active: true,
    },
  ],
});

const connect = async (
  registry?: TestLocalComputerRegistry,
  daemonVersion = "0.68.0",
  localSpeech = true,
) => {
  const computerRegistry = registry ?? createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
    localSpeech,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const close = vi.fn();
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "linux",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Studio",
      connection_nonce: "nonce-speech",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close,
    },
  );
  connections.push(connection);

  const report = (revision: number, tag = `v${revision}`) =>
    connection.receive({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision,
      local_speech: speechSnapshot(tag),
    });

  const nextActionCommand =
    async (): Promise<CapabilityLocalSpeechActionExecute> => {
      await vi.waitFor(() =>
        expect(sent.some(isLocalSpeechActionCommand)).toBe(true),
      );
      const value = [...sent].reverse().find(isLocalSpeechActionCommand);
      if (!value) throw new Error("Missing local_speech_action command");
      sent.splice(sent.indexOf(value), 1);
      return value;
    };

  const nextTranscribeCommand =
    async (): Promise<CapabilityLocalAsrTranscribeExecute> => {
      await vi.waitFor(() =>
        expect(sent.some(isLocalAsrTranscribeCommand)).toBe(true),
      );
      const value = [...sent].reverse().find(isLocalAsrTranscribeCommand);
      if (!value) throw new Error("Missing local_asr_transcribe command");
      sent.splice(sent.indexOf(value), 1);
      return value;
    };

  return {
    gateway,
    connection,
    computerRegistry,
    report,
    nextActionCommand,
    nextTranscribeCommand,
    close,
    sent,
  };
};

const isLocalSpeechActionCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalSpeechActionExecute =>
  frame.type === "execute" && frame.kind === "local_speech_action";

const isLocalAsrTranscribeCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLocalAsrTranscribeExecute =>
  frame.type === "execute" && frame.kind === "local_asr_transcribe";

const identityOf = (
  request:
    | CapabilityLocalSpeechActionExecute
    | CapabilityLocalAsrTranscribeExecute,
) => ({
  protocol_version: request.protocol_version,
  command_id: request.command_id,
  runner_id: request.runner_id,
  tenant_id: request.tenant_id,
  owner_actor_id: request.owner_actor_id,
  connection_epoch: request.connection_epoch,
  expires_at: request.expires_at,
});

const inSeconds = (seconds: number) =>
  new Date(Date.now() + seconds * 1_000).toISOString();

const sendLocalSpeech = (
  connection: RunnerGatewayConnection,
  revision: number,
  snapshot: LocalSpeechSnapshot,
) =>
  connection.receive({
    type: "runner.local_speech",
    protocol_version: "2",
    runner_id: target.computerId,
    sent_at: new Date().toISOString(),
    revision,
    local_speech: snapshot,
  });
const acceptExtraConnection = async (
  gateway: ReturnType<typeof createTestRunnerGateway>,
  nonce: string,
  sent: AgentToDaemonEnvelope[],
) => {
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "linux",
      protocol_version: "2",
      daemon_version: "0.68.0",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Studio",
      connection_nonce: nonce,
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
      }),
      close: vi.fn(),
    },
  );
  connections.push(connection);
  return connection;
};
/** Registry whose TeamHub writes stay pending until released, tracking write concurrency and commit order. */
const deferredWriteRegistry = () => {
  const writes: { detector: string | undefined; release: () => void }[] = [];
  const delivered: (string | undefined)[] = [];
  let inFlight = 0;
  let peak = 0;
  const registry = createTestLocalComputerRegistry();
  registry.recordLocalSpeech = vi.fn(
    (_id: string, snapshot: LocalSpeechSnapshot) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<void>((resolve) => {
        writes.push({
          detector: snapshot.runtime?.vad_detector,
          release: () => {
            inFlight -= 1;
            delivered.push(snapshot.runtime?.vad_detector);
            resolve();
          },
        });
      });
    },
  );
  return { registry, writes, delivered, peak: () => peak };
};

const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};
/** Reports unknown, then leaves a voice-runtime silero write in flight. */
const primeSileroWrite = async (
  gateway: ReturnType<typeof createTestRunnerGateway>,
  connection: RunnerGatewayConnection,
  sent: AgentToDaemonEnvelope[],
  writes: { detector: string | undefined; release: () => void }[],
) => {
  const base = speechSnapshot("v1");
  base.runtime!.vad_detector = "unknown";
  await sendLocalSpeech(connection, 1, base);
  await settle();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.detector).toBe("unknown");
  writes[0]!.release();
  await settle();
  const pending = gateway.transcribeLocalAsr({
    ...target,
    audioWavBase64: "UklGRg==",
    vadDetector: "silero",
  });
  await settle();
  expect(writes).toHaveLength(2);
  expect(writes[1]!.detector).toBe("silero");
  const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
  if (!req) throw new Error("Missing local_asr_transcribe command");
  sent.splice(sent.indexOf(req), 1);
  await connection.receive({
    type: "executed",
    kind: "local_asr_transcribe",
    outcome: "succeeded",
    ...identityOf(req),
    text: "ok",
    model: "sensevoice-small",
    requested_device: "cpu",
  });
  await pending;
  await settle();
};

describe("Runner Gateway local speech", () => {
  it("records runner.local_speech snapshots in TeamHub and drops stale revisions", async () => {
    const { computerRegistry, report } = await connect();
    await report(1, "v1");
    await vi.waitFor(() =>
      expect(
        computerRegistry
          .localSpeech(target.computerId)
          .map((s) => s.tool_version),
      ).toEqual(["v1"]),
    );
    await report(1, "replayed");
    await report(2, "v2");
    await vi.waitFor(() =>
      expect(
        computerRegistry
          .localSpeech(target.computerId)
          .map((s) => s.tool_version),
      ).toEqual(["v1", "v2"]),
    );
  });

  it("enforces owner match, online state, and daemon version gate", async () => {
    const { gateway: oldGateway } = await connect(undefined, "0.67.0");
    await expect(
      oldGateway.actOnLocalSpeech({
        ...target,
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    await expect(
      oldGateway.transcribeLocalAsr({
        ...target,
        audioWavBase64: "UklGRg==",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);

    const { gateway, connection } = await connect(undefined, "0.68.0");
    await expect(
      gateway.actOnLocalSpeech({
        ...target,
        ownerActorId: "actor-other",
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);
    await expect(
      gateway.transcribeLocalAsr({
        ...target,
        ownerActorId: "actor-other",
        audioWavBase64: "UklGRg==",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    connection.disconnect();
    await expect(
      gateway.actOnLocalSpeech({
        ...target,
        action: "refresh",
        expiresAt: inSeconds(10),
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
    await expect(
      gateway.transcribeLocalAsr({
        ...target,
        audioWavBase64: "UklGRg==",
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("relays local_speech_action accept and refusal outcomes", async () => {
    const { gateway, connection, nextActionCommand } = await connect();
    const download = gateway.actOnLocalSpeech({
      ...target,
      action: "download",
      modelId: "sensevoice-small",
      includeGpuEngine: true,
      expiresAt: inSeconds(10),
    });
    const req1 = await nextActionCommand();
    expect(req1).toMatchObject({
      action: "download",
      model_id: "sensevoice-small",
      include_gpu_engine: true,
    });
    await connection.receive({
      type: "executed",
      kind: "local_speech_action",
      outcome: "accepted",
      ...identityOf(req1),
      action: "download",
      model_id: "sensevoice-small",
    });
    await expect(download).resolves.toEqual({ outcome: "accepted" });

    const load = gateway.actOnLocalSpeech({
      ...target,
      action: "load",
      modelId: "whisper-large-v3-turbo",
      useGpu: true,
      keepLoadedSeconds: 900,
      expiresAt: inSeconds(10),
    });
    const req2 = await nextActionCommand();
    await connection.receive({
      type: "executed",
      kind: "local_speech_action",
      outcome: "refused",
      ...identityOf(req2),
      action: "load",
      model_id: "whisper-large-v3-turbo",
      refusal: {
        code: "MODEL_FILES_MISSING",
        detail: "model not downloaded",
      },
    });
    await expect(load).resolves.toEqual({
      outcome: "refused",
      refusal: {
        code: "MODEL_FILES_MISSING",
        detail: "model not downloaded",
      },
    });
  });

  it("times out an unanswered local_speech_action cleanly", async () => {
    const { gateway, nextActionCommand } = await connect();
    const pending = gateway.actOnLocalSpeech({
      ...target,
      action: "refresh",
      expiresAt: new Date(Date.now() + 40).toISOString(),
    });
    await nextActionCommand();
    await expect(pending).rejects.toBeInstanceOf(LocalSpeechActionTimeoutError);
  });

  it.each([
    ["0.81.0", true, undefined],
    ["0.82.0", false, false],
    ["0.82.0", true, true],
    ["dev", undefined, undefined],
  ] as const)(
    "negotiates ASR phase with Computer %s for isFinal=%s",
    async (version, isFinal, expected) => {
      const { gateway, connection, nextTranscribeCommand } = await connect(
        undefined,
        version,
      );
      const result = gateway.transcribeLocalAsr({
        ...target,
        audioWavBase64: "UklGRg==",
        modelId: "qwen3-asr-0.6b",
        ...(isFinal === undefined ? {} : { isFinal }),
      });
      const command = await nextTranscribeCommand();
      expect(command.is_final).toBe(expected);
      await connection.receive({
        type: "executed",
        kind: "local_asr_transcribe",
        outcome: "succeeded",
        ...identityOf(command),
        text: "speech",
        model: "qwen3-asr-0.6b",
        requested_device: "cpu",
        ...(expected === false ? { loop_detected: true } : {}),
      });
      expect((await result).loopDetected).toBe(
        expected === false ? true : undefined,
      );
    },
  );

  it("relays local_asr_transcribe success and structured failure", async () => {
    const { gateway, connection, nextTranscribeCommand } = await connect();
    const okPromise = gateway.transcribeLocalAsr({
      ...target,
      modelId: "sensevoice-small",
      language: "zh",
      useGpu: false,
      keepLoadedSeconds: 900,
      audioWavBase64: "UklGRg==",
    });
    const req1 = await nextTranscribeCommand();
    expect(req1).toMatchObject({
      model_id: "sensevoice-small",
      language: "zh",
      use_gpu: false,
      keep_loaded_seconds: 900,
      audio_wav_base64: "UklGRg==",
    });
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      ...identityOf(req1),
      text: "\u4f60\u597d",
      language: "zh",
      duration: 1.25,
      model: "sensevoice-small",
      requested_device: "cpu",
      effective_device: "cpu",
      segments: [{ start: 0, end: 1.25, text: "\u4f60\u597d" }],
    });
    await expect(okPromise).resolves.toEqual({
      text: "\u4f60\u597d",
      language: "zh",
      duration: 1.25,
      model: "sensevoice-small",
      requestedDevice: "cpu",
      effectiveDevice: "cpu",
      segments: [{ start: 0, end: 1.25, text: "\u4f60\u597d" }],
    });

    const failPromise = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
    });
    const req2 = await nextTranscribeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "failed",
      ...identityOf(req2),
      error_code: "ENGINE_START_FAILED",
      error_message: "sidecar crashed",
      retryable: true,
    });
    await expect(failPromise).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof LocalAsrTranscribeFailedError &&
        error.code === "ENGINE_START_FAILED" &&
        error.retryable === true,
    );
  });

  it("rejects in-flight local_asr_transcribe when the Computer disconnects", async () => {
    const { gateway, connection, nextTranscribeCommand } = await connect();
    const pending = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
    });
    await nextTranscribeCommand();
    connection.disconnect();
    await expect(pending).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("exports LocalAsrTranscribeTimeoutError", () => {
    expect(new LocalAsrTranscribeTimeoutError()).toBeInstanceOf(Error);
  });

  it("propagates voice-runtime vad_detector (silero/rms_fallback) into local_speech snapshots and preserves explicit daemon detectors", async () => {
    const recorded: LocalSpeechSnapshot[] = [];
    const registry = createTestLocalComputerRegistry();
    registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
      recorded.push(snap);
    });
    const { gateway, connection, nextTranscribeCommand } =
      await connect(registry);

    // 1. Daemon sends initial local_speech snapshot with unknown vad_detector.
    const baseSnap = speechSnapshot("v1");
    baseSnap.runtime!.vad_detector = "unknown";
    await connection.receive({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision: 1,
      local_speech: baseSnap,
    });
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(1);
    });
    expect(recorded[0]!.runtime?.vad_detector).toBe("unknown");

    // 2. Voice Runtime relays transcribeLocalAsr with vadDetector="silero" -> immediately updates & relays snapshot!
    const p1 = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
      vadDetector: "silero",
    });
    const req1 = await nextTranscribeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      ...identityOf(req1),
      text: "ok",
      model: "sensevoice-small",
      requested_device: "cpu",
    });
    await p1;
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(2);
    });
    expect(recorded[1]!.runtime?.vad_detector).toBe("silero");

    // 3. Subsequent daemon snapshot reporting "unknown" keeps the live voice-runtime "silero" detector.
    const nextSnap = speechSnapshot("v2");
    nextSnap.runtime!.vad_detector = "unknown";
    await connection.receive({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision: 2,
      local_speech: nextSnap,
    });
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(3);
    });
    expect(recorded[2]!.runtime?.vad_detector).toBe("silero");

    // 4. Voice Runtime transition to "rms_fallback" updates the snapshot immediately.
    const p2 = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
      vadDetector: "rms_fallback",
    });
    const req2 = await nextTranscribeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      ...identityOf(req2),
      text: "fallback",
      model: "sensevoice-small",
      requested_device: "cpu",
    });
    await p2;
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(4);
    });
    expect(recorded[3]!.runtime?.vad_detector).toBe("rms_fallback");

    // 5. Explicit voice-runtime "unknown" (e.g. external-VAD session) MUST clear stale cached detector -> emits "unknown"!
    const p3 = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
      vadDetector: "unknown",
    });
    const req3 = await nextTranscribeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      ...identityOf(req3),
      text: "external",
      model: "sensevoice-small",
      requested_device: "cpu",
    });
    await p3;
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(5);
    });
    expect(recorded[4]!.runtime?.vad_detector).toBe("unknown");

    // 6. Re-assert silero, then receive stopped / running=false Daemon snapshot -> MUST clear cached silero and emit stopped/unknown!
    const p4 = gateway.transcribeLocalAsr({
      ...target,
      audioWavBase64: "UklGRg==",
      vadDetector: "silero",
    });
    const req4 = await nextTranscribeCommand();
    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      ...identityOf(req4),
      text: "silero-again",
      model: "sensevoice-small",
      requested_device: "cpu",
    });
    await p4;
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(6);
    });
    expect(recorded[5]!.runtime?.vad_detector).toBe("silero");

    const stoppedSnap = speechSnapshot("v3");
    stoppedSnap.runtime!.running = false;
    stoppedSnap.runtime!.state = "stopped";
    stoppedSnap.runtime!.vad_detector = "unknown";
    await connection.receive({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision: 3,
      local_speech: stoppedSnap,
    });
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(7);
    });
    expect(recorded[6]!.runtime?.state).toBe("stopped");
    expect(recorded[6]!.runtime?.running).toBe(false);
    expect(recorded[6]!.runtime?.vad_detector).toBe("unknown");

    // 7. Daemon explicit known detector takes precedence, and voice observation expires after 5m TTL.
    const daemonExplicit = speechSnapshot("v4");
    daemonExplicit.runtime!.vad_detector = "rms_fallback";
    await connection.receive({
      type: "runner.local_speech",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: new Date().toISOString(),
      revision: 4,
      local_speech: daemonExplicit,
    });
    await vi.waitFor(() => {
      expect(recorded).toHaveLength(8);
    });
    expect(recorded[7]!.runtime?.vad_detector).toBe("rms_fallback");

    // Reset daemon to unknown, record silero, then advance Date.now past 5m TTL -> next daemon unknown snapshot MUST stay unknown!
    const nowSpy = vi.spyOn(Date, "now");
    const t0 = 1_800_000_000_000;
    try {
      nowSpy.mockReturnValue(t0);
      const loadedAgain = speechSnapshot("v5");
      loadedAgain.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date(t0).toISOString(),
        revision: 5,
        local_speech: loadedAgain,
      });
      await vi.waitFor(() => {
        expect(recorded).toHaveLength(9);
      });
      expect(recorded[8]!.runtime?.vad_detector).toBe("unknown");

      const p5 = gateway.transcribeLocalAsr({
        ...target,
        audioWavBase64: "UklGRg==",
        vadDetector: "silero",
      });
      const req5 = await nextTranscribeCommand();
      await connection.receive({
        type: "executed",
        kind: "local_asr_transcribe",
        outcome: "succeeded",
        ...identityOf(req5),
        text: "ttl-check",
        model: "sensevoice-small",
        requested_device: "cpu",
      });
      await p5;
      await vi.waitFor(() => {
        expect(recorded).toHaveLength(10);
      });
      expect(recorded[9]!.runtime?.vad_detector).toBe("silero");

      // Advance clock 6 minutes (past 5-minute TTL) -> stale silero observation expires!
      nowSpy.mockReturnValue(t0 + 6 * 60 * 1_000);
      const afterTtl = speechSnapshot("v6");
      afterTtl.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date(t0 + 6 * 60 * 1_000).toISOString(),
        revision: 6,
        local_speech: afterTtl,
      });
      await vi.waitFor(() => {
        expect(recorded).toHaveLength(11);
      });
      expect(recorded[10]!.runtime?.vad_detector).toBe("unknown");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("actively withdraws stale silero observation after 5m TTL with only heartbeats and ignores stale timers after disconnect/reconnect/close", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T00:00:00.000Z"));
      const recorded: LocalSpeechSnapshot[] = [];
      const registry = createTestLocalComputerRegistry();
      registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
        recorded.push(snap);
      });
      const { gateway, connection, sent } = await connect(registry);

      const completeTranscribe = async (
        vadDetector: "silero" | "rms_fallback" | "unknown",
      ) => {
        const pending = gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector,
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing local_asr_transcribe command");
        sent.splice(sent.indexOf(req), 1);
        await connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await pending;
      };

      const sendHeartbeat = async (conn: RunnerGatewayConnection) => {
        await conn.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          active_operation_ids: [],
        });
      };

      // 1. Daemon sends initial loaded/running=true/unknown snapshot.
      const baseSnap = speechSnapshot("v1");
      baseSnap.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        local_speech: baseSnap,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual(["unknown"]);

      // 2. Voice runtime reports silero -> immediately relayed to TeamHub.
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
      ]);

      // 3. Send 10 consecutive 30s heartbeats with NO new runner.local_speech frames.
      // Through 270s (9 heartbeats) silero remains valid; at 300s-301s expiry actively republishes raw "unknown".
      for (let i = 1; i <= 9; i += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
        await sendHeartbeat(connection);
        expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
          "unknown",
          "silero",
        ]);
      }
      await vi.advanceTimersByTimeAsync(30_000);
      await sendHeartbeat(connection);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
        "unknown",
      ]);

      // 4. Re-report silero, then disconnect & reconnect a fresh connection before TTL expires:
      // the cancelled timer from the old connection must never fire or interfere with the new connection.
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
        "unknown",
        "silero",
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      connection.disconnect();

      const sent2: AgentToDaemonEnvelope[] = [];
      const connection2 = await gateway.acceptConnection(
        {
          runnerId: target.computerId,
          credentialGeneration: 0,
          tenantOwners: [
            { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
          ],
        },
        {
          type: "runner.hello",
          platform: "linux",
          protocol_version: "2",
          daemon_version: "0.68.0",
          ...currentRunnerIdentity(),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
          runner_id: target.computerId,
          display_name: "Studio",
          connection_nonce: "nonce-speech-reconnect",
          sent_at: new Date().toISOString(),
          runtimes: ["codex"],
          runtime_diagnostics: runtimeDiagnostics(),
          workspace_grants: [],
          agent_runners: [],
          active_operations: [],
        },
        {
          send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
            sent2.push(envelope);
          }),
          close: vi.fn(),
        },
      );
      connections.push(connection2);

      const reconnectSnap = speechSnapshot("v1-reconnected");
      reconnectSnap.runtime!.vad_detector = "unknown";
      await connection2.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        local_speech: reconnectSnap,
      });
      await vi.advanceTimersByTimeAsync(0);
      const countAfterReconnect = recorded.length;
      expect(recorded.at(-1)!.runtime?.vad_detector).toBe("unknown");

      // Advance past old connection's original expiry with heartbeats on connection2 -> no stale publish!
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
        await sendHeartbeat(connection2);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(recorded).toHaveLength(countAfterReconnect);

      // 5. Reporting silero on connection2 then calling gateway.close() cancels the timer cleanly.
      const pClose = gateway.transcribeLocalAsr({
        ...target,
        audioWavBase64: "UklGRg==",
        vadDetector: "silero",
      });
      await Promise.resolve();
      await Promise.resolve();
      const reqClose = [...sent2].reverse().find(isLocalAsrTranscribeCommand);
      if (!reqClose) throw new Error("Missing reconnect transcribe command");
      await connection2.receive({
        type: "executed",
        kind: "local_asr_transcribe",
        outcome: "succeeded",
        ...identityOf(reqClose),
        text: "before-close",
        model: "sensevoice-small",
        requested_device: "cpu",
      });
      await pClose;
      await vi.advanceTimersByTimeAsync(0);
      const countBeforeClose = recorded.length;
      expect(recorded.at(-1)!.runtime?.vad_detector).toBe("silero");

      gateway.close();
      await vi.advanceTimersByTimeAsync(310_000);
      expect(recorded).toHaveLength(countBeforeClose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends voice vad_detector TTL on renewal before expiry and withdraws after renewed TTL elapses", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T01:00:00.000Z"));
      const recorded: LocalSpeechSnapshot[] = [];
      const registry = createTestLocalComputerRegistry();
      registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
        recorded.push(snap);
      });
      const { gateway, connection, sent } = await connect(registry);

      const completeTranscribe = async (
        vadDetector: "silero" | "rms_fallback" | "unknown",
      ) => {
        const pending = gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector,
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing local_asr_transcribe command");
        sent.splice(sent.indexOf(req), 1);
        await connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await pending;
      };

      const advanceWithHeartbeats = async (totalMs: number) => {
        let remaining = totalMs;
        while (remaining > 0) {
          const step = Math.min(30_000, remaining);
          await vi.advanceTimersByTimeAsync(step);
          remaining -= step;
          await connection.receive({
            type: "runner.heartbeat",
            protocol_version: "2",
            runner_id: target.computerId,
            sent_at: new Date().toISOString(),
            active_operation_ids: [],
          });
        }
      };

      // t=0: Daemon reports loaded/unknown, voice reports silero.
      const baseSnap = speechSnapshot("v1");
      baseSnap.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        local_speech: baseSnap,
      });
      await vi.advanceTimersByTimeAsync(0);
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
      ]);

      // t=200s: Renew silero before the 300s TTL expires.
      await advanceWithHeartbeats(200_000);
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
      ]);

      // t=350s: Past the original 300s window, must STILL hold silero (not withdrawn).
      await advanceWithHeartbeats(150_000);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
      ]);

      // t=501s (301s after t=200s renewal): No further renewals -> actively withdraws back to unknown.
      await advanceWithHeartbeats(151_000);
      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
        "unknown",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears cached vad_detector and expiry timer when daemon reports unavailable or missing runtime, never reinjecting stale silero on recovery", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T02:00:00.000Z"));
      const recorded: LocalSpeechSnapshot[] = [];
      const registry = createTestLocalComputerRegistry();
      registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
        recorded.push(snap);
      });
      const { gateway, connection, sent } = await connect(registry);

      const completeTranscribe = async (
        vadDetector: "silero" | "rms_fallback" | "unknown",
      ) => {
        const pending = gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector,
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing local_asr_transcribe command");
        sent.splice(sent.indexOf(req), 1);
        await connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await pending;
      };

      // 1. loaded/unknown
      const snap1 = speechSnapshot("v1");
      snap1.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        local_speech: snap1,
      });
      await vi.advanceTimersByTimeAsync(0);

      // 2. voice silero
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);

      // 3. Daemon reports available=false, TOOL_NOT_INSTALLED (no runtime) -> MUST clear silero & timer.
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 2,
        local_speech: {
          available: false,
          reason: {
            code: "TOOL_NOT_INSTALLED",
            detail: "speech tool not installed",
          },
          observed_at: new Date().toISOString(),
          models: [],
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      // 4. Daemon recovers with loaded/unknown (no new voice report) -> MUST stay unknown, never reinject silero!
      const snap3 = speechSnapshot("v3");
      snap3.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 3,
        local_speech: snap3,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(recorded.map((s) => s.runtime?.vad_detector)).toEqual([
        "unknown",
        "silero",
        undefined,
        "unknown",
      ]);

      // 5. Variant: available=true with missing runtime also clears cached silero.
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded.at(-1)!.runtime?.vad_detector).toBe("silero");

      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 4,
        local_speech: {
          available: true,
          observed_at: new Date().toISOString(),
          models: [],
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      const snap5 = speechSnapshot("v5");
      snap5.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 5,
        local_speech: snap5,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(recorded.slice(4).map((s) => s.runtime?.vad_detector)).toEqual([
        "silero",
        undefined,
        "unknown",
      ]);

      // Advance past 5m TTL to verify no stale expiry fires after clearing.
      const countBeforeAdvance = recorded.length;
      for (let i = 0; i < 11; i += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
        await connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          active_operation_ids: [],
        });
      }
      expect(recorded).toHaveLength(countBeforeAdvance);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels active 503 backoff retry immediately on gateway.close() with 0 lingering timers and 0 extra writes over 72s", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T03:00:00.000Z"));
      let attempts = 0;
      const delivered: (string | undefined)[] = [];
      const registry = createTestLocalComputerRegistry();
      registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
        attempts += 1;
        if (attempts >= 3) {
          throw new TeamHubRuntimeStateError(503, "TeamHub unavailable");
        }
        delivered.push(snap.runtime?.vad_detector);
      });
      const { gateway, connection, sent } = await connect(registry);

      const completeTranscribe = async (
        vadDetector: "silero" | "rms_fallback" | "unknown",
      ) => {
        const pending = gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector,
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing local_asr_transcribe command");
        sent.splice(sent.indexOf(req), 1);
        await connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await pending;
      };

      const baseSnap = speechSnapshot("v1");
      baseSnap.runtime!.vad_detector = "unknown";
      await connection.receive({
        type: "runner.local_speech",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        local_speech: baseSnap,
      });
      await vi.advanceTimersByTimeAsync(0);
      await completeTranscribe("silero");
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toEqual(["unknown", "silero"]);
      expect(attempts).toBe(2);

      // Advance 300s with 10x 30s heartbeats so expiry withdrawal triggers attempt #3 and fails with 503.
      for (let i = 0; i < 10; i += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
        await connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          active_operation_ids: [],
        });
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(attempts).toBe(3);

      // Close gateway while retry backoff timer is pending -> immediately 0 timers left.
      gateway.close();
      expect(vi.getTimerCount()).toBe(0);

      // Advance 72s while TeamHub keeps returning 503 -> attempts must stay at 3 (never 9) and 0 timers remain.
      await vi.advanceTimersByTimeAsync(72_000);
      expect(attempts).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule retries or emit unhandledRejections when an in-flight write fails with 503 after gateway.close()", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      vi.setSystemTime(new Date("2026-12-22T04:00:00.000Z"));

      for (const trigger of ["voice_write", "expiry_withdrawal"] as const) {
        let attempts = 0;
        let rejectInFlight: ((error: Error) => void) | undefined;
        const targetAttempt = trigger === "voice_write" ? 2 : 3;
        const registry = createTestLocalComputerRegistry();
        registry.recordLocalSpeech = vi.fn(async () => {
          attempts += 1;
          if (attempts === targetAttempt) {
            await new Promise<void>((_resolve, reject) => {
              rejectInFlight = reject;
            });
          }
          if (attempts > targetAttempt) {
            throw new TeamHubRuntimeStateError(503, "Unexpected retry");
          }
        });
        const { gateway, connection, sent } = await connect(registry);

        const completeTranscribe = async (
          vadDetector: "silero" | "rms_fallback" | "unknown",
        ) => {
          const pending = gateway.transcribeLocalAsr({
            ...target,
            audioWavBase64: "UklGRg==",
            vadDetector,
          });
          await Promise.resolve();
          await Promise.resolve();
          const req = [...sent].reverse().find(isLocalAsrTranscribeCommand);
          if (!req) throw new Error("Missing local_asr_transcribe command");
          sent.splice(sent.indexOf(req), 1);
          await connection.receive({
            type: "executed",
            kind: "local_asr_transcribe",
            outcome: "succeeded",
            ...identityOf(req),
            text: "ok",
            model: "sensevoice-small",
            requested_device: "cpu",
          });
          await pending;
        };

        const baseSnap = speechSnapshot("v1");
        baseSnap.runtime!.vad_detector = "unknown";
        await connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: baseSnap,
        });
        await vi.advanceTimersByTimeAsync(0);
        await completeTranscribe("silero");
        await Promise.resolve();
        await Promise.resolve();

        if (trigger === "expiry_withdrawal") {
          for (let i = 0; i < 10; i += 1) {
            await vi.advanceTimersByTimeAsync(30_000);
            await connection.receive({
              type: "runner.heartbeat",
              protocol_version: "2",
              runner_id: target.computerId,
              sent_at: new Date().toISOString(),
              active_operation_ids: [],
            });
          }
          await Promise.resolve();
          await Promise.resolve();
        }

        expect(attempts).toBe(targetAttempt);
        expect(rejectInFlight).toBeDefined();

        // Close gateway BEFORE the in-flight request resolves/rejects.
        gateway.close();
        expect(vi.getTimerCount()).toBe(0);

        // Now fail the in-flight request with retryable 503.
        rejectInFlight!(
          new TeamHubRuntimeStateError(503, "TeamHub unavailable"),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Must NOT create any new retry timer or perform any additional write.
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(attempts).toBe(targetAttempt);
        expect(vi.getTimerCount()).toBe(0);
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  });

  it("prevents a closed old gateway from overwriting a newer gateway's rms_fallback after 503 while preserving normal unclosed 503 retries and same-gateway disconnect cleanup", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T05:00:00.000Z"));

      // Case A: Withdrawal write 503 -> old gateway closes -> new gateway reports rms_fallback at +150ms.
      {
        const delivered: (string | undefined)[] = [];
        let failOnce = true;
        const sharedRegistry = createTestLocalComputerRegistry();
        sharedRegistry.recordLocalSpeech = vi.fn(async (_id, snap) => {
          if (delivered.length === 2 && failOnce) {
            failOnce = false;
            throw new TeamHubRuntimeStateError(503, "Transient withdrawal 503");
          }
          delivered.push(snap.runtime?.vad_detector);
        });

        const oldGw = await connect(sharedRegistry);
        const snap1 = speechSnapshot("v1");
        snap1.runtime!.vad_detector = "unknown";
        await oldGw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: snap1,
        });
        await vi.advanceTimersByTimeAsync(0);

        const p = oldGw.gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector: "silero",
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...oldGw.sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing transcribe command");
        await oldGw.connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await p;
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered).toEqual(["unknown", "silero"]);

        for (let i = 0; i < 10; i += 1) {
          await vi.advanceTimersByTimeAsync(30_000);
          await oldGw.connection.receive({
            type: "runner.heartbeat",
            protocol_version: "2",
            runner_id: target.computerId,
            sent_at: new Date().toISOString(),
            active_operation_ids: [],
          });
        }
        await Promise.resolve();
        await Promise.resolve();

        // Close old gateway immediately after the withdrawal 503.
        oldGw.gateway.close();

        // 150ms later, new gateway reports rms_fallback for the same Computer.
        await vi.advanceTimersByTimeAsync(150);
        const newGw = await connect(sharedRegistry);
        const newSnap = speechSnapshot("v1-new");
        newSnap.runtime!.vad_detector = "rms_fallback";
        await newGw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: newSnap,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);

        // Advance past the old gateway's 1s backoff -> old unknown MUST NOT overwrite rms_fallback!
        await vi.advanceTimersByTimeAsync(5_000);
        expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);
        newGw.gateway.close();
      }

      // Case B: Voice write 503 -> old gateway closes -> new gateway reports rms_fallback at +150ms.
      {
        const delivered: (string | undefined)[] = [];
        let failOnce = true;
        const sharedRegistry = createTestLocalComputerRegistry();
        sharedRegistry.recordLocalSpeech = vi.fn(async (_id, snap) => {
          if (delivered.length === 1 && failOnce) {
            failOnce = false;
            throw new TeamHubRuntimeStateError(503, "Transient voice 503");
          }
          delivered.push(snap.runtime?.vad_detector);
        });

        const oldGw = await connect(sharedRegistry);
        const snap1 = speechSnapshot("v1");
        snap1.runtime!.vad_detector = "unknown";
        await oldGw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: snap1,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered).toEqual(["unknown"]);

        const p = oldGw.gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector: "silero",
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...oldGw.sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing transcribe command");
        await oldGw.connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await p;
        await Promise.resolve();
        await Promise.resolve();

        // Voice write hit 503; close old gateway now.
        oldGw.gateway.close();

        // 150ms later, new gateway reports rms_fallback for the same Computer.
        await vi.advanceTimersByTimeAsync(150);
        const newGw = await connect(sharedRegistry);
        const newSnap = speechSnapshot("v1-new");
        newSnap.runtime!.vad_detector = "rms_fallback";
        await newGw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: newSnap,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(delivered).toEqual(["unknown", "rms_fallback"]);

        // Advance past the old gateway's 1s backoff -> stale silero MUST NOT overwrite rms_fallback!
        await vi.advanceTimersByTimeAsync(5_000);
        expect(delivered).toEqual(["unknown", "rms_fallback"]);
        newGw.gateway.close();
      }

      // Case C: Normal unclosed gateway still retries a transient 503 and succeeds, and disconnect cancels stale backoff on same gateway.
      {
        const delivered: (string | undefined)[] = [];
        let attempts = 0;
        let failOnce = true;
        const registry = createTestLocalComputerRegistry();
        registry.recordLocalSpeech = vi.fn(async (_id, snap) => {
          attempts += 1;
          if (delivered.length === 1 && failOnce) {
            failOnce = false;
            throw new TeamHubRuntimeStateError(503, "Transient 503");
          }
          delivered.push(snap.runtime?.vad_detector);
        });

        const gw = await connect(registry);
        const snap1 = speechSnapshot("v1");
        snap1.runtime!.vad_detector = "unknown";
        await gw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: snap1,
        });
        await vi.advanceTimersByTimeAsync(0);

        const p = gw.gateway.transcribeLocalAsr({
          ...target,
          audioWavBase64: "UklGRg==",
          vadDetector: "silero",
        });
        await Promise.resolve();
        await Promise.resolve();
        const req = [...gw.sent].reverse().find(isLocalAsrTranscribeCommand);
        if (!req) throw new Error("Missing transcribe command");
        await gw.connection.receive({
          type: "executed",
          kind: "local_asr_transcribe",
          outcome: "succeeded",
          ...identityOf(req),
          text: "ok",
          model: "sensevoice-small",
          requested_device: "cpu",
        });
        await p;
        await Promise.resolve();
        await Promise.resolve();
        expect(delivered).toEqual(["unknown"]);
        expect(attempts).toBe(2);

        // After 1s retry delay, unclosed gateway retries and delivers silero.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(delivered).toEqual(["unknown", "silero"]);
        expect(attempts).toBe(3);

        // Now fail next write and disconnect -> backoff cancelled immediately without blocking reconnect.
        failOnce = true;
        const failOnNext = vi.fn(
          async (_id: string, snap: LocalSpeechSnapshot) => {
            attempts += 1;
            if (failOnce) {
              failOnce = false;
              throw new TeamHubRuntimeStateError(503, "Pre-disconnect 503");
            }
            delivered.push(snap.runtime?.vad_detector);
          },
        );
        registry.recordLocalSpeech = failOnNext;
        const snap2 = speechSnapshot("v2");
        snap2.runtime!.vad_detector = "unknown";
        await gw.connection.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 2,
          local_speech: snap2,
        });
        await Promise.resolve();
        await Promise.resolve();
        gw.connection.disconnect();
        expect(vi.getTimerCount()).toBe(0);

        // Reconnect on the SAME gateway and report rms_fallback -> succeeds cleanly, old backoff never fires.
        const conn2 = await gw.gateway.acceptConnection(
          {
            runnerId: target.computerId,
            credentialGeneration: 0,
            tenantOwners: [
              { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
            ],
          },
          {
            type: "runner.hello",
            platform: "linux",
            protocol_version: "2",
            daemon_version: "0.68.0",
            ...currentRunnerIdentity(),
            capabilities: [...CURRENT_RUNNER_CAPABILITIES],
            runner_id: target.computerId,
            display_name: "Studio",
            connection_nonce: "nonce-speech-reconnect-retry",
            sent_at: new Date().toISOString(),
            runtimes: ["codex"],
            runtime_diagnostics: runtimeDiagnostics(),
            workspace_grants: [],
            agent_runners: [],
            active_operations: [],
          },
          { send: vi.fn(async () => {}), close: vi.fn() },
        );
        connections.push(conn2);
        const snapReconnected = speechSnapshot("v1-reconnected");
        snapReconnected.runtime!.vad_detector = "rms_fallback";
        await conn2.receive({
          type: "runner.local_speech",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: 1,
          local_speech: snapReconnected,
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);
        gw.gateway.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the in-flight write of a disconnected connection before writing the reconnected snapshot", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T06:00:00.000Z"));
      const { registry, writes, delivered, peak } = deferredWriteRegistry();
      const { gateway, connection, sent } = await connect(registry);
      await primeSileroWrite(gateway, connection, sent, writes);

      connection.disconnect();
      const sent2: AgentToDaemonEnvelope[] = [];
      const connection2 = await acceptExtraConnection(
        gateway,
        "nonce-r6-disconnect",
        sent2,
      );
      const snap = speechSnapshot("v1-reconnected");
      snap.runtime!.vad_detector = "rms_fallback";
      await sendLocalSpeech(connection2, 1, snap);
      // The old silero write is still in flight 150ms later: no second write starts.
      await settle(150);
      expect(writes).toHaveLength(2);
      expect(peak()).toBe(1);

      writes[1]!.release();
      await settle();
      expect(writes).toHaveLength(3);
      expect(writes[2]!.detector).toBe("rms_fallback");
      expect(peak()).toBe(1);
      writes[2]!.release();
      await settle();
      expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);
      expect(peak()).toBe(1);

      gateway.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("waits for the in-flight write of a replaced online connection before writing the new snapshot", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T07:00:00.000Z"));
      const { registry, writes, delivered, peak } = deferredWriteRegistry();
      const { gateway, connection, sent } = await connect(registry);
      await primeSileroWrite(gateway, connection, sent, writes);

      const sent2: AgentToDaemonEnvelope[] = [];
      const connection2 = await acceptExtraConnection(
        gateway,
        "nonce-r6-replace",
        sent2,
      );
      const snap = speechSnapshot("v1-replaced");
      snap.runtime!.vad_detector = "rms_fallback";
      await sendLocalSpeech(connection2, 1, snap);
      await settle(150);
      expect(writes).toHaveLength(2);
      expect(peak()).toBe(1);

      writes[1]!.release();
      await settle();
      expect(writes).toHaveLength(3);
      expect(writes[2]!.detector).toBe("rms_fallback");
      writes[2]!.release();
      await settle();
      expect(delivered).toEqual(["unknown", "silero", "rms_fallback"]);
      expect(peak()).toBe(1);

      gateway.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps one write in flight across rapid reconnects and dispatches nothing after close() while waiting", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T08:00:00.000Z"));
      const { registry, writes, delivered, peak } = deferredWriteRegistry();
      const { gateway, connection } = await connect(registry);

      const snap1 = speechSnapshot("v1");
      snap1.runtime!.vad_detector = "silero";
      await sendLocalSpeech(connection, 1, snap1);
      await settle();
      expect(writes).toHaveLength(1);
      expect(writes[0]!.detector).toBe("silero");

      connection.disconnect();
      const conn2 = await acceptExtraConnection(gateway, "nonce-r6-c2", []);
      const snap2 = speechSnapshot("v2");
      snap2.runtime!.vad_detector = "rms_fallback";
      await sendLocalSpeech(conn2, 1, snap2);
      await settle();
      expect(writes).toHaveLength(1);

      conn2.disconnect();
      const conn3 = await acceptExtraConnection(gateway, "nonce-r6-c3", []);
      const snap3 = speechSnapshot("v3");
      snap3.runtime!.vad_detector = "rms_fallback";
      await sendLocalSpeech(conn3, 1, snap3);
      await settle();
      expect(writes).toHaveLength(1);
      expect(peak()).toBe(1);

      gateway.close();
      expect(vi.getTimerCount()).toBe(0);

      // The in-flight write settles after close: nothing further is dispatched.
      writes[0]!.release();
      await settle(5_000);
      expect(writes).toHaveLength(1);
      expect(delivered).toEqual(["silero"]);
      expect(peak()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates spoken_languages and custom_vocabulary on local_asr_transcribe envelopes", async () => {
    const { gateway, connection, sent } = await connect();
    const pending = gateway.transcribeLocalAsr({
      ...target,
      modelId: "whisper-large-v3-turbo",
      language: "auto",
      spokenLanguages: ["zh", "en"],
      customVocabulary: ["oMLX", "LingerX", "Noise_XK"],
      audioWavBase64: Buffer.from("RIFF\x24\x00\x00\x00WAVE").toString(
        "base64",
      ),
    });

    await vi.waitFor(() => {
      expect(sent.length).toBeGreaterThan(0);
    });
    const cmd = sent.find(
      (msg): msg is CapabilityLocalAsrTranscribeExecute =>
        msg.type === "execute" && msg.kind === "local_asr_transcribe",
    );
    expect(cmd).toBeDefined();
    expect(cmd?.spoken_languages).toEqual(["zh", "en"]);
    expect(cmd?.custom_vocabulary).toEqual(["oMLX", "LingerX", "Noise_XK"]);

    await connection.receive({
      type: "executed",
      kind: "local_asr_transcribe",
      outcome: "succeeded",
      protocol_version: cmd!.protocol_version,
      command_id: cmd!.command_id,
      runner_id: cmd!.runner_id,
      tenant_id: cmd!.tenant_id,
      owner_actor_id: cmd!.owner_actor_id,
      connection_epoch: cmd!.connection_epoch,
      expires_at: cmd!.expires_at,
      text: "oMLX and LingerX",
      language: "zh",
      model: "whisper-large-v3-turbo",
      requested_device: "gpu",
    });

    const result = await pending;
    expect(result.text).toBe("oMLX and LingerX");
    gateway.close();
  });
});
