import type {
  AgentToDaemonEnvelope,
  CapabilityLocalAsrTranscribeExecute,
  CapabilityLocalSpeechActionExecute,
  LocalSpeechSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
