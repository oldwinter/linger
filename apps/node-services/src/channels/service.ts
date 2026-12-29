import type { ChannelExchange } from "./local-channel.js";
import { randomBytes } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import { AirgapBlockedError } from "@linger/service-kit/airgap";
import type { JsonLogger } from "@linger/service-kit/node";

import { readBodyWithLimit, type HttpHost } from "../http-host.js";
import {
  getNodeAirgapLocalEpoch,
  getNodeAirgapSnapshot,
  isNodeAirgapBlockingOutbound,
  isNodeAirgapSyncReady,
  isNodeModuleDisabled,
  onNodeAirgapChange,
  onNodeModulesChange,
  recordNodeAirgapBlocked,
  setNodeAirgapSyncState,
  syncNodeAirgapState,
} from "../airgap-runtime.js";
import { hasBearerToken } from "@linger/service-kit/node";
import {
  InvalidPairingInput,
  type ChannelPairingProvider,
  type PairingPollResult,
} from "./adapter.js";
import { readChannelsConfig, type ChannelsConfig } from "./config.js";
import { channelPlugins, type ChannelPlugin } from "./plugins.js";
import {
  createDefaultChannelProviderRegistry,
  type ChannelProviderRegistry,
} from "./providers/registry.js";
import { closeSelfHostedDispatchers } from "./providers/selfhosted-url.js";
import { ChannelSupervisor, type AdapterFactory } from "./supervisor.js";
import {
  HttpChannelsTeamHubClient,
  type ChannelsTeamHubClient,
} from "./teamhub-client.js";

const CHANNELS_PREFIX = "/v1/channels";
const RECONCILE_PATH = "/v1/channels:reconcile";
const WAKE_PATH = "/v1/channels:wake";
const REVOKE_PATH = "/v1/channels:revoke";
const PAIRINGS_PATH = "/v1/channels/pairings";
const TEST_PATH = "/v1/channels/test";
const MAX_JSON_BODY_BYTES = 64 * 1024;
const textDecoder = new TextDecoder();

export interface ChannelsServiceOptions {
  readonly http: HttpHost;
  readonly logger: JsonLogger;
  readonly config?: ChannelsConfig;
  readonly teamHub?: ChannelsTeamHubClient;
  readonly registry?: ChannelProviderRegistry;
  readonly pairingProviders?: readonly ChannelPairingProvider[];
  readonly plugins?: readonly ChannelPlugin[];
  readonly createAdapter?: AdapterFactory;
  readonly exchangeChannel?: ChannelExchange;
  readonly fetchImpl?: typeof fetch;
  /**
   * When true, external IM outbound stays fail-closed until TeamHub's
   * authoritative Air-Gapped Mode state has been confirmed via sync or PUT.
   * Defaults to true whenever the TeamHub client supports `fetchAirgapState`.
   */
  readonly requireAirgapSync?: boolean;
  readonly airgapSyncRetryMs?: number;
  readonly intentLedgerPath?: string;
}

export interface ChannelsServiceHandle {
  started(): void;
  stopping(): void;
  stop(): Promise<void>;
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    { status },
  );
}

function decodePathSegment(segment: string): string | undefined {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  const bytes = await readBodyWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!bytes) {
    return {
      ok: false,
      response: errorResponse(
        413,
        "PAYLOAD_TOO_LARGE",
        "Request body too large",
      ),
    };
  }
  try {
    return { ok: true, value: JSON.parse(textDecoder.decode(bytes)) };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_REQUEST", "Invalid JSON body"),
    };
  }
}

function formatPairingResponse(
  result: PairingPollResult,
): Record<string, unknown> {
  const challenge =
    result.challenge ??
    (result.status === "need_verify_code"
      ? { type: "code" }
      : result.qrCodeUrl
        ? { type: "qr", value: result.qrCodeUrl }
        : undefined);
  return {
    pairing_id: result.pairingId,
    provider: result.provider,
    status: result.status,
    ...(challenge ? { challenge } : {}),
    ...(result.qrCodeUrl ? { qr_code_url: result.qrCodeUrl } : {}),
    ...(result.errorCode ? { error_code: result.errorCode } : {}),
    ...(result.credentials ? { credentials: result.credentials } : {}),
    ...(result.config ? { config: result.config } : {}),
  };
}

/** Starts the network IM channels supervision role on the shared HTTP listener. */
export async function startChannelsService(
  options: ChannelsServiceOptions,
): Promise<ChannelsServiceHandle> {
  const config = options.config ?? readChannelsConfig(process.env);
  const registry = options.registry ?? createDefaultChannelProviderRegistry();
  const providerDeps = {
    logger: options.logger,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };
  const plugins =
    options.plugins ??
    (await channelPlugins(
      options.logger,
      options.fetchImpl ?? fetch,
      options.exchangeChannel,
    ));
  const pluginFor = (id: string) =>
    plugins.find((plugin) => plugin.matches(id));
  const pairingProviders = new Map<string, ChannelPairingProvider>();
  const customPairingProviders =
    options.pairingProviders ??
    registry
      .list()
      .filter((plugin) => !pluginFor(plugin.provider))
      .map((plugin) => plugin.createPairingProvider?.(providerDeps))
      .filter((p): p is ChannelPairingProvider => Boolean(p));
  for (const provider of customPairingProviders) {
    pairingProviders.set(provider.provider, provider);
  }

  const teamHub =
    options.teamHub ??
    (config.teamHubCredential
      ? new HttpChannelsTeamHubClient({
          baseUrl: config.teamHubBaseUrl,
          credential: config.teamHubCredential,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
      : undefined);

  const intentLedgerPath = options.intentLedgerPath ?? config.intentLedgerPath;
  const supervisor = teamHub
    ? new ChannelSupervisor({
        teamHub,
        logger: options.logger,
        registry,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        cleanup: async (binding) =>
          pluginFor(binding.provider)?.cleanup?.(binding) ?? false,
        createAdapter:
          options.createAdapter ??
          (options.registry && !options.plugins
            ? (binding) =>
                registry.createAdapter(binding, providerDeps) ??
                pluginFor(binding.provider)?.createAdapter(binding)
            : (binding) =>
                pluginFor(binding.provider)?.createAdapter(binding) ??
                registry.createAdapter(binding, providerDeps)),
        ...(intentLedgerPath ? { intentLedgerPath } : {}),
      })
    : undefined;

  const requireAirgapSync =
    options.requireAirgapSync ?? Boolean(teamHub?.fetchAirgapState);
  const airgapSyncRetryMs = options.airgapSyncRetryMs ?? 5_000;
  let airgapSyncTimer: ReturnType<typeof setInterval> | undefined;
  let airgapSyncInFlight: Promise<void> | undefined;
  let serviceStarted = false;
  let serviceStopped = false;
  const shutdownController = new AbortController();

  if (requireAirgapSync && getNodeAirgapSnapshot().source === "default") {
    setNodeAirgapSyncState("pending");
  }

  const ensureAirgapSyncTimer = (): void => {
    if (
      !requireAirgapSync ||
      !serviceStarted ||
      serviceStopped ||
      isNodeAirgapSyncReady() ||
      airgapSyncTimer
    ) {
      return;
    }
    airgapSyncTimer = setInterval(() => {
      if (isNodeAirgapSyncReady() || serviceStopped) {
        if (airgapSyncTimer) {
          clearInterval(airgapSyncTimer);
          airgapSyncTimer = undefined;
        }
        return;
      }
      void syncAirgapFromTeamHub();
    }, airgapSyncRetryMs);
    airgapSyncTimer.unref?.();
  };

  const syncAirgapFromTeamHub = async (): Promise<void> => {
    if (!requireAirgapSync || isNodeAirgapSyncReady()) return;
    if (airgapSyncInFlight) {
      await airgapSyncInFlight;
      return;
    }
    const run = (async () => {
      if (!teamHub?.fetchAirgapState) {
        setNodeAirgapSyncState("failed");
        return;
      }
      const syncStartEpoch = getNodeAirgapLocalEpoch();
      try {
        const enabled = await teamHub.fetchAirgapState();
        if (typeof enabled === "boolean") {
          if (!isNodeAirgapSyncReady()) {
            syncNodeAirgapState({
              enabled,
              source: "teamhub-sync",
              requestStartEpoch: syncStartEpoch,
            });
          }
          if (isNodeAirgapSyncReady() && airgapSyncTimer) {
            clearInterval(airgapSyncTimer);
            airgapSyncTimer = undefined;
          }
          return;
        }
      } catch (err) {
        options.logger.log("warn", "channels.airgap_sync_failed", {
          error: String(err),
        });
      }
      if (!isNodeAirgapSyncReady()) {
        setNodeAirgapSyncState("failed");
        ensureAirgapSyncTimer();
      }
    })().finally(() => {
      airgapSyncInFlight = undefined;
    });
    airgapSyncInFlight = run;
    await run;
  };

  const channelExternalUnavailableResponse = async (
    targetHost = "ilinkai.weixin.qq.com",
    kind = "sync",
  ): Promise<Response | undefined> => {
    if (requireAirgapSync && !isNodeAirgapSyncReady()) {
      await syncAirgapFromTeamHub();
    }
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", kind, targetHost);
      return errorResponse(
        403,
        "AIRGAP_BLOCKED",
        "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
      );
    }
    if (isNodeModuleDisabled("external-connectors")) {
      return errorResponse(
        503,
        "MODULE_DISABLED",
        "External Connectors module is disabled in Settings > Modules.",
      );
    }
    return undefined;
  };

  const handleRequest = async (request: Request): Promise<Response> => {
    if (
      !config.managementCredential ||
      !hasBearerToken(
        request.headers.get("authorization") ?? undefined,
        config.managementCredential,
      )
    ) {
      return errorResponse(401, "UNAUTHENTICATED", "Unauthorized");
    }
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === CHANNELS_PREFIX + "/plugins" && request.method === "GET")
      return Response.json(
        plugins.flatMap((p) => (p.manifest ? [p.manifest] : [])),
      );

    if (pathname === RECONCILE_PATH && request.method === "POST") {
      const activeBindings = supervisor ? await supervisor.reconcile() : 0;
      return Response.json({ active_bindings: activeBindings });
    }

    if (pathname === WAKE_PATH && request.method === "POST") {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;
      if (
        !isRecord(body) ||
        typeof body.room_id !== "string" ||
        !body.room_id
      ) {
        return errorResponse(400, "INVALID_REQUEST", "room_id is required");
      }
      supervisor?.wakeRoom(body.room_id);
      return new Response(null, { status: 204 });
    }

    if (pathname === REVOKE_PATH && request.method === "POST") {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;
      if (
        !isRecord(body) ||
        typeof body.binding_id !== "string" ||
        !body.binding_id.trim()
      ) {
        return errorResponse(400, "INVALID_REQUEST", "binding_id is required");
      }
      const bindingId = body.binding_id.trim();
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : undefined;
      const result = supervisor
        ? await supervisor.revokeBinding(bindingId, reason)
        : { revoked: true, stoppedRunner: false };
      return Response.json({
        revoked: result.revoked,
        binding_id: bindingId,
        stopped_runner: result.stoppedRunner,
      });
    }

    if (pathname === TEST_PATH && request.method === "POST") {
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;
      if (
        !isRecord(body) ||
        typeof body.provider !== "string" ||
        !isRecord(body.credentials)
      ) {
        return errorResponse(
          400,
          "INVALID_REQUEST",
          "provider and credentials are required",
        );
      }
      const plugin = registry.get(body.provider);
      if (!plugin || !plugin.testConnection) {
        return errorResponse(
          400,
          "CHANNEL_PROVIDER_UNSUPPORTED",
          "Unsupported IM channel provider",
        );
      }
      const cfg = isRecord(body.config) ? body.config : undefined;
      const blocked = await channelExternalUnavailableResponse(
        body.provider === "feishu" && cfg?.region === "lark"
          ? "open.larksuite.com"
          : plugin.airgapTargetHost,
        "auth",
      );
      if (blocked) return blocked;
      if (serviceStopped || shutdownController.signal.aborted) {
        return errorResponse(
          503,
          "CHANNEL_TEST_UNAVAILABLE",
          "Channels service is stopping",
        );
      }
      const testSignal = request.signal
        ? AbortSignal.any([shutdownController.signal, request.signal])
        : shutdownController.signal;
      try {
        const result = await plugin.testConnection(body.credentials, cfg, {
          ...providerDeps,
          signal: testSignal,
        });
        return Response.json({
          ok: result.ok,
          ...(result.botId ? { bot_id: result.botId } : {}),
          ...(result.botUsername ? { bot_username: result.botUsername } : {}),
          ...(result.displayLabel
            ? { display_label: result.displayLabel }
            : {}),
          ...(result.errorCode ? { error_code: result.errorCode } : {}),
          ...(result.message ? { message: result.message } : {}),
        });
      } catch (err) {
        if (err instanceof AirgapBlockedError) {
          return errorResponse(
            403,
            "AIRGAP_BLOCKED",
            "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
          );
        }
        options.logger.log("warn", "channels.provider_test_failed", {
          provider: body.provider,
          error: String(err),
        });
        return errorResponse(
          503,
          "CHANNEL_TEST_UNAVAILABLE",
          "Could not test IM channel connection",
        );
      }
    }

    if (pathname === PAIRINGS_PATH && request.method === "POST") {
      const blocked = await channelExternalUnavailableResponse();
      if (blocked) return blocked;
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;
      const providerId =
        isRecord(body) && typeof body.provider === "string"
          ? body.provider
          : undefined;
      const pairingProvider = providerId
        ? pairingProviders.get(providerId)
        : undefined;
      const plugin = providerId ? pluginFor(providerId) : undefined;
      if (!isRecord(body) || !providerId || (!pairingProvider && !plugin)) {
        return errorResponse(
          400,
          "CHANNEL_PROVIDER_UNSUPPORTED",
          "Unsupported IM channel provider",
        );
      }
      try {
        const started = pairingProvider
          ? await pairingProvider.startPairing()
          : await plugin!.start(providerId, body.target);
        if (!started)
          return errorResponse(
            503,
            "CHANNEL_UNAVAILABLE",
            "Pairing provider is unavailable",
          );
        return Response.json(formatPairingResponse(started), { status: 201 });
      } catch (err) {
        if (err instanceof AirgapBlockedError) {
          return errorResponse(
            403,
            "AIRGAP_BLOCKED",
            "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
          );
        }
        options.logger.log("warn", "channels.pairing_start_failed", {
          provider: providerId,
          error: String(err),
        });
        return errorResponse(
          503,
          "CHANNEL_PAIRING_UNAVAILABLE",
          "Could not start IM channel pairing",
        );
      }
    }

    const verifyMatch = /^\/v1\/channels\/pairings\/([^/]+)\/verify-code$/.exec(
      pathname,
    );
    if (verifyMatch && request.method === "POST") {
      const blocked = await channelExternalUnavailableResponse();
      if (blocked) return blocked;
      const pairingId = decodePathSegment(verifyMatch[1]!);
      if (!pairingId) {
        return errorResponse(400, "INVALID_REQUEST", "Invalid pairing_id");
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return parsed.response;
      const body = parsed.value;
      if (
        !isRecord(body) ||
        typeof body.verify_code !== "string" ||
        !body.verify_code.trim()
      ) {
        return errorResponse(400, "INVALID_REQUEST", "verify_code is required");
      }
      for (const provider of pairingProviders.values()) {
        if (!provider.submitVerifyCode) continue;
        try {
          const result = await provider.submitVerifyCode(
            pairingId,
            body.verify_code,
          );
          if (result) return Response.json(formatPairingResponse(result));
        } catch (err) {
          if (err instanceof AirgapBlockedError) {
            return errorResponse(
              403,
              "AIRGAP_BLOCKED",
              "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
            );
          }
          if (err instanceof InvalidPairingInput) {
            return errorResponse(
              400,
              "INVALID_REQUEST",
              "Invalid or stale pairing input",
            );
          }
          throw err;
        }
      }
      for (const provider of plugins) {
        if (!provider.submitVerifyCode) continue;
        try {
          const result = await provider.submitVerifyCode(
            pairingId,
            body.verify_code,
          );
          if (result) return Response.json(formatPairingResponse(result));
        } catch (err) {
          if (err instanceof AirgapBlockedError) {
            return errorResponse(
              403,
              "AIRGAP_BLOCKED",
              "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
            );
          }
          if (err instanceof InvalidPairingInput) {
            return errorResponse(
              400,
              "INVALID_REQUEST",
              "Invalid or stale pairing input",
            );
          }
          throw err;
        }
      }
      return errorResponse(
        404,
        "CHANNEL_PAIRING_NOT_FOUND",
        "Pairing session was not found",
      );
    }

    const pollMatch = /^\/v1\/channels\/pairings\/([^/]+)$/.exec(pathname);
    if (pollMatch && request.method === "GET") {
      const blocked = await channelExternalUnavailableResponse();
      if (blocked) return blocked;
      const pairingId = decodePathSegment(pollMatch[1]!);
      if (!pairingId) {
        return errorResponse(400, "INVALID_REQUEST", "Invalid pairing_id");
      }
      for (const provider of pairingProviders.values()) {
        try {
          const result = await provider.pollPairing(pairingId);
          if (result) {
            return Response.json(formatPairingResponse(result));
          }
        } catch (err) {
          if (err instanceof AirgapBlockedError) {
            return errorResponse(
              403,
              "AIRGAP_BLOCKED",
              "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
            );
          }
          throw err;
        }
      }
      for (const provider of plugins) {
        try {
          const result = await provider.poll(pairingId);
          if (result) {
            return Response.json(formatPairingResponse(result));
          }
        } catch (err) {
          if (err instanceof AirgapBlockedError) {
            return errorResponse(
              403,
              "AIRGAP_BLOCKED",
              "Air-Gapped Mode is active or not yet synchronized: external IM channel access is blocked.",
            );
          }
          throw err;
        }
      }
      return errorResponse(
        404,
        "CHANNEL_PAIRING_NOT_FOUND",
        "Pairing session was not found",
      );
    }

    return errorResponse(404, "NOT_FOUND", "Channel route not found");
  };

  const syncSupervisorPause = (): void => {
    supervisor?.setPaused(
      isNodeAirgapBlockingOutbound() ||
        isNodeModuleDisabled("external-connectors"),
    );
    if (isNodeAirgapSyncReady() && airgapSyncTimer) {
      clearInterval(airgapSyncTimer);
      airgapSyncTimer = undefined;
    } else if (!isNodeAirgapSyncReady()) {
      ensureAirgapSyncTimer();
    }
  };
  syncSupervisorPause();
  const offAirgap = onNodeAirgapChange(syncSupervisorPause);
  const offModules = onNodeModulesChange(syncSupervisorPause);

  const unmount = options.http.mount({
    prefixes: [CHANNELS_PREFIX, RECONCILE_PATH, WAKE_PATH, REVOKE_PATH],
    fetch: handleRequest,
  });

  return {
    started() {
      serviceStarted = true;
      syncSupervisorPause();
      supervisor?.startBackgroundLoops();
      if (requireAirgapSync && !isNodeAirgapSyncReady()) {
        void syncAirgapFromTeamHub();
        ensureAirgapSyncTimer();
      }
    },
    stopping() {
      serviceStopped = true;
      if (!shutdownController.signal.aborted) {
        shutdownController.abort(
          new DOMException("Channels service stopping.", "AbortError"),
        );
      }
      if (airgapSyncTimer) {
        clearInterval(airgapSyncTimer);
        airgapSyncTimer = undefined;
      }
      void supervisor?.stop().catch(() => undefined);
    },
    async stop() {
      serviceStopped = true;
      if (!shutdownController.signal.aborted) {
        shutdownController.abort(
          new DOMException("Channels service stopped.", "AbortError"),
        );
      }
      if (airgapSyncTimer) {
        clearInterval(airgapSyncTimer);
        airgapSyncTimer = undefined;
      }
      offAirgap();
      offModules();
      unmount();
      try {
        await supervisor?.stop();
      } finally {
        await closeSelfHostedDispatchers();
      }
    },
  };
}
