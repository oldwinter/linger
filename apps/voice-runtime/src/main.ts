import { fileURLToPath } from "node:url";

import { cli, ServerOptions, WorkerPermissions } from "@livekit/agents";

import {
  applyLiveKitProxyEnv,
  createJsonLogger,
  isDirectEntrypoint,
  type JsonLogger,
} from "@linger/service-kit/node";

import { connectLiveKitMedia } from "./bridge-livekit.js";
import { startBridgeServer } from "./bridge-server.js";
import {
  calculateWorkerLoad,
  loadBridgeConfig,
  loadCompanionConfig,
  loadConfig,
  maxSessions,
} from "./config.js";
import { HttpLoopbackLlmClient } from "./local-companion/briefing-podcast.js";
import {
  startCompanionHttpServer,
  VoiceCompanionService,
} from "./local-companion/companion-service.js";
import { HttpLoopbackTtsAdapter } from "./local-companion/voice-clone.js";

export interface WorkerMainOptions {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  logger?: JsonLogger;
  registerProcessHandlers?: boolean;
  runApp?: (options: ServerOptions) => void;
  startBridge?: (
    options: Parameters<typeof startBridgeServer>[0],
  ) => Promise<
    Pick<Awaited<ReturnType<typeof startBridgeServer>>, "port" | "close">
  >;
  startCompanion?: (
    service: VoiceCompanionService,
    options: { readonly port?: number },
  ) => Promise<
    Pick<Awaited<ReturnType<typeof startCompanionHttpServer>>, "port" | "close">
  >;
}

// Node Services supervises separate ASR, recorder, Live and Bridge worker
// processes.
export async function runWorkerMain(options: WorkerMainOptions = {}) {
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const registerProcessHandlers = options.registerProcessHandlers ?? true;
  const recorder = argv.includes("--recorder");
  const live = argv.includes("--live");
  const openaiLive = argv.includes("--openai-live");
  const bridge = argv.includes("--bridge");
  const companion = argv.includes("--companion");
  if (
    [recorder, live, openaiLive, bridge, companion].filter(Boolean).length > 1
  )
    throw new Error("Worker roles are exclusive");
  const production = env.NODE_ENV === "production";

  if (registerProcessHandlers && process.connected) {
    let shuttingDown = false;
    const requestGracefulShutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (process.platform === "win32") {
        // Windows lacks POSIX SIGTERM delivery to JS listeners; emit in-process
        // so the Bridge server and @livekit/agents drain before exiting.
        if (!process.emit("SIGTERM", "SIGTERM")) process.exit(143);
        return;
      }
      process.kill(process.pid, "SIGTERM");
    };
    // A supervisor crash closes IPC; flush active sessions before replacement starts.
    process.once("disconnect", requestGracefulShutdown);
    process.on("message", (message) => {
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "linger.drain"
      ) {
        requestGracefulShutdown();
      }
    });
  }

  if (bridge) {
    // The Bridge is no LiveKit agent: it joins Rooms with phones' grants.
    const bridgeConfig = loadBridgeConfig(env);
    applyLiveKitProxyEnv(env, bridgeConfig.livekitUrl);
    const logger =
      options.logger ?? createJsonLogger({ service: "voice-bridge" });
    const startBridge = options.startBridge ?? startBridgeServer;
    const server = await startBridge({
      ...bridgeConfig,
      port: bridgeConfig.healthPort,
      connect: connectLiveKitMedia,
      logger,
    });
    logger.log("info", "voice_bridge.listening", { port: server.port });
    if (registerProcessHandlers) {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        const forceExit = setTimeout(() => process.exit(1), 5_000);
        forceExit.unref?.();
        void server.close().finally(() => {
          clearTimeout(forceExit);
          process.exit(0);
        });
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    }
    return;
  }

  if (companion) {
    const companionConfig = loadCompanionConfig(env);
    const logger =
      options.logger ?? createJsonLogger({ service: "voice-companion" });
    const ttsAdapter = new HttpLoopbackTtsAdapter({
      endpointUrl: companionConfig.ttsEndpointUrl,
      ...(companionConfig.ttsAuthToken
        ? { authToken: companionConfig.ttsAuthToken }
        : {}),
      logger: logger.child({ module: "local-tts" }),
    });
    const llmClient = companionConfig.llmEndpointUrl
      ? new HttpLoopbackLlmClient({
          endpointUrl: companionConfig.llmEndpointUrl,
          model: companionConfig.llmModel,
          logger: logger.child({ module: "local-llm" }),
        })
      : undefined;
    const service = new VoiceCompanionService({
      storageDir: companionConfig.storageDir,
      asrEndpointUrl: companionConfig.asrEndpointUrl,
      ttsAdapter,
      ...(llmClient ? { llmClient } : {}),
      authToken: companionConfig.token,
      logger,
    });
    const startCompanion = options.startCompanion ?? startCompanionHttpServer;
    const server = await startCompanion(service, {
      port: companionConfig.healthPort,
    });
    logger.log("info", "voice_companion.listening", { port: server.port });
    if (registerProcessHandlers) {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        const forceExit = setTimeout(() => process.exit(1), 5_000);
        forceExit.unref?.();
        void server.close().finally(() => {
          clearTimeout(forceExit);
          process.exit(0);
        });
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    }
    return;
  }

  const config = loadConfig(env);
  applyLiveKitProxyEnv(env, config.livekitUrl);
  // The LiveKit CLI rejects options it does not define.
  if (!options.argv) {
    process.argv = process.argv.filter(
      (argument) =>
        argument !== "--recorder" &&
        argument !== "--live" &&
        argument !== "--openai-live",
    );
  }
  const agentFile = recorder
    ? "recorder-agent"
    : live || openaiLive
      ? "live-agent"
      : "agent";
  const agentModule = import.meta.url.endsWith(".ts")
    ? `./${agentFile}.ts`
    : `./${agentFile}.js`;
  const runApp = options.runApp ?? ((opts) => cli.runApp(opts));
  runApp(
    new ServerOptions({
      agent: fileURLToPath(new URL(agentModule, import.meta.url)),
      wsURL: config.livekitUrl,
      apiKey: config.livekitApiKey,
      apiSecret: config.livekitApiSecret,
      agentName: recorder
        ? "linger-voice-recorder"
        : openaiLive
          ? "linger-openai-live-runtime"
          : live
            ? "linger-live-runtime"
            : "linger-voice-runtime",
      loadFunc: async (worker) =>
        calculateWorkerLoad(worker.activeJobs.length, maxSessions),
      loadThreshold: 1,
      numIdleProcesses: 1,
      warmOnlyWhenIdle: config.warmOnlyWhenIdle,
      initializeProcessTimeout: config.initializeProcessTimeoutMs,
      // The image listens on every interface so its published port and
      // orchestrator probes reach the health endpoint.
      host: production ? "0.0.0.0" : "127.0.0.1",
      port: config.healthPort,
      // Live and dictation workers publish reply audio and status data; only
      // the Capture recorder remains subscription-only.
      permissions: new WorkerPermissions(
        !recorder,
        true,
        !recorder,
        true,
        [],
        false,
      ),
      production,
      // Room jobs are session-long, so rolling restarts must stop them instead
      // of waiting for natural completion. Keep enough time for ASR callback
      // flushing while remaining inside the container's 75 second stop grace.
      drainTimeout: 2_000,
      shutdownProcessTimeout: 68_000,
      // No logLevel: the CLI sets it from `--log-level` (info for `start`).
    }),
  );
}

const entry = isDirectEntrypoint(process.argv[1], import.meta.url);
if (entry) {
  await runWorkerMain();
}
