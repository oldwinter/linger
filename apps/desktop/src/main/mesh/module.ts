import os from "node:os";
import path from "node:path";

import { z } from "zod";

import { readLocalIdentity } from "@linger/local-installation/account";
import { loadInstance } from "@linger/local-installation/instance";

import {
  DEFAULT_TAILSCALE_MESH_PORT,
  type TailscaleMeshConfigState,
  type TailscaleMeshMode,
  type TailscaleMeshState,
  type TailscaleStatusView,
} from "../../shared/tailscale-mesh.js";
import {
  discoverAddresses,
  hasHostControlChars,
  isMeshReachableHost,
  normalizeCustomHost,
  type DiscoveredAddresses,
} from "../companion/network.js";
import { loginForDedicatedSession } from "../companion/standalone.js";
import {
  LOCAL_INSTANCE,
  proveLocalServer,
  type LocalServerModule,
} from "../local-server.js";
import type { Module, ModuleContext } from "../modules.js";
import { sameOrigin } from "../navigation.js";
import type { WindowManagerModule } from "../window-manager.js";
import {
  TailscaleMeshGateway,
  type TailscaleMeshGatewayOptions,
} from "./gateway.js";
import { MeshInviteManager, parseMeshJoinTarget } from "./invite.js";
import {
  buildHubReachableEndpoints,
  formatMeshUrl,
  probeTailscaleStatus,
  type TailscaleProbeOptions,
} from "./tailscale-status.js";

const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_REDEEM_TIMEOUT_MS = 10_000;

export const DEFAULT_TAILSCALE_MESH_CONFIG: TailscaleMeshConfigState = {
  enabled: false,
  port: DEFAULT_TAILSCALE_MESH_PORT,
  allowLan: true,
};

const commandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("config.update"),
    patch: z.object({
      enabled: z.boolean().optional(),
      port: z.number().int().min(1024).max(65535).optional(),
      allowLan: z.boolean().optional(),
      customHost: z.string().max(255).nullable().optional(),
    }),
  }),
  z.object({
    op: z.literal("invite.create"),
    hubUrl: z.string().trim().min(1).max(2048).optional(),
  }),
  z.object({ op: z.literal("invite.revoke") }),
  z.object({ op: z.literal("refresh") }),
  z.object({
    op: z.literal("hub.join"),
    target: z.string().trim().min(1).max(2048),
  }),
  z.object({ op: z.literal("hub.leaveToLocal") }),
]);

interface ResolvedLocalEndpoints {
  readonly webOrigin: string;
  readonly teamhubUrl: string;
  readonly root: string;
}

export interface TailscaleMeshModuleOptions {
  readonly defaultHostName?: string;
  readonly localServer?: Pick<
    LocalServerModule,
    "home" | "hasLocalInstance" | "account" | "switchToLocalServer"
  >;
  readonly setSessionCookie?: (
    hubUrl: string,
    sessionCookie: string,
  ) => Promise<void>;
  readonly triggerEnroll?: () => void;
  /** Optional native confirmation prompt before repointing the Desktop window to a remote Hub. */
  readonly confirmJoin?: (
    hubUrl: string,
    hostName?: string,
  ) => Promise<boolean>;
  readonly fetcher?: typeof fetch;
  readonly gatewayFactory?: (
    options: TailscaleMeshGatewayOptions,
  ) => TailscaleMeshGateway;
  readonly discoverAddresses?: () => DiscoveredAddresses;
  readonly probeTailscale?: (
    options?: TailscaleProbeOptions,
  ) => Promise<TailscaleStatusView>;
  readonly resolveLocalEndpoints?: () => Promise<
    ResolvedLocalEndpoints | undefined
  >;
  readonly bindHost?: string;
  readonly allowLoopbackPeers?: boolean;
  /** Test-only escape hatch allowing loopback hub.join targets in integration tests. */
  readonly allowLoopbackJoin?: boolean;
  readonly inviteTtlMs?: number;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function normalizeUrlHost(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const bare = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, "")
      .replace(/\.$/u, "");
    return bare || undefined;
  } catch {
    return undefined;
  }
}

function createAbortSignal(
  timeoutMs: number,
  stopSignal: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const onStop = (): void => {
    controller.abort(stopSignal.reason);
  };
  if (stopSignal.aborted) {
    controller.abort(stopSignal.reason);
  } else {
    stopSignal.addEventListener("abort", onStop, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error("Request timed out"));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      stopSignal.removeEventListener("abort", onStop);
    },
  };
}

export class TailscaleMeshModule implements Module {
  readonly name = "TailscaleMesh";
  readonly dependsOn = ["Config", "WindowManager"];
  readonly stopDependsOn = ["LocalServer"];

  readonly #options: TailscaleMeshModuleOptions;
  readonly #fetcher: typeof fetch;
  readonly #invites: MeshInviteManager;
  readonly #listeners = new Set<(state: TailscaleMeshState) => void>();
  readonly #unsubscribe: (() => void)[] = [];
  #ctx: ModuleContext | undefined;
  #gateway: TailscaleMeshGateway | undefined;
  #gatewayConfig:
    | {
        readonly port: number;
        readonly allowLan: boolean;
      }
    | undefined;
  #localEndpoints: ResolvedLocalEndpoints | undefined;
  #hasLocalInstance = false;
  #lanAddresses: readonly string[];
  #tailscale: TailscaleStatusView;
  #hubError: string | undefined;
  #inviteTimer: NodeJS.Timeout | undefined;
  #reconcileChain: Promise<void> = Promise.resolve();
  #stopAbortController = new AbortController();
  #stopping = false;

  constructor(options: TailscaleMeshModuleOptions = {}) {
    this.#options = options;
    this.#fetcher = options.fetcher ?? fetch;
    const discovered = (options.discoverAddresses ?? discoverAddresses)();
    this.#lanAddresses = discovered.lan;
    const initialAddresses = discovered.tailscale;
    this.#tailscale = {
      cliAvailable: false,
      running: initialAddresses.length > 0,
      ...(initialAddresses[0] ? { selfIp: initialAddresses[0] } : {}),
      addresses: initialAddresses,
      peers: [],
    };
    this.#invites = new MeshInviteManager({
      ...(options.inviteTtlMs !== undefined
        ? { ttlMs: options.inviteTtlMs }
        : {}),
      onChanged: () => {
        if (this.#stopping) return;
        this.#syncInviteTimer();
        this.#notifyState();
      },
    });
  }

  subscribe(listener: (state: TailscaleMeshState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    this.#stopAbortController = new AbortController();

    const onServerChange = (): void => {
      void this.#enqueueReconcile(async () => {
        await this.#refreshLocalEndpoints();
        await this.#reconcileGateway();
        this.#notifyState();
      });
    };

    this.#unsubscribe.push(
      ctx.bus.on("local-server.changed", onServerChange),
      ctx.bus.on("server.changed", onServerChange),
      ctx.bus.on("computer.renamed", () => this.#notifyState()),
    );

    void this.#enqueueReconcile(async () => {
      await Promise.all([
        this.#refreshLocalEndpoints(),
        this.#refreshTailscale(),
      ]);
      await this.#reconcileGateway();
      this.#notifyState();
    });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#stopAbortController.abort(new Error("Tailscale Mesh stopping"));
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearInviteTimer();
    this.#invites.revoke();
    await this.#reconcileChain.catch(() => undefined);
    const gateway = this.#gateway;
    this.#gateway = undefined;
    this.#gatewayConfig = undefined;
    if (gateway) {
      await gateway.stop().catch(() => undefined);
    }
  }

  state(): TailscaleMeshState {
    const config = this.#config();
    const mode = this.#mode();
    const hubListenPort = this.#gateway?.port();
    const hubRunning = Boolean(this.#gateway && hubListenPort !== undefined);
    const portForUrls = hubListenPort ?? config.port;
    const hubEndpoints = buildHubReachableEndpoints({
      port: portForUrls,
      tailscale: this.#tailscale,
      lanAddresses: this.#lanAddresses,
      allowLan: config.allowLan,
      ...(config.customHost ? { customHost: config.customHost } : {}),
    });
    const hubUrls = hubEndpoints.map((endpoint) => endpoint.url);
    const invite = this.#invites.current();
    const serverUrl = this.#ctx?.config.get().serverUrl;

    return {
      mode,
      hubRunning,
      ...(hubListenPort !== undefined ? { hubListenPort } : {}),
      ...(this.#hubError ? { hubError: this.#hubError } : {}),
      hubUrls,
      hubEndpoints,
      lanAddresses: this.#lanAddresses,
      ...(serverUrl ? { currentServerUrl: serverUrl } : {}),
      hostName: this.#hostName(),
      hasLocalInstance: this.#hasLocalInstance,
      tailscale: this.#tailscale,
      config,
      ...(invite ? { invite } : {}),
      activeConnections: this.#gateway?.activeConnections() ?? 0,
    };
  }

  async runCommand(rawCommand: unknown): Promise<TailscaleMeshState> {
    const command = commandSchema.parse(rawCommand);
    switch (command.op) {
      case "config.update": {
        let customHostPatch:
          | { readonly kind: "keep" }
          | { readonly kind: "clear" }
          | { readonly kind: "set"; readonly value: string };
        if (command.patch.customHost === undefined) {
          customHostPatch = { kind: "keep" };
        } else if (command.patch.customHost === null) {
          customHostPatch = { kind: "clear" };
        } else {
          if (hasHostControlChars(command.patch.customHost)) {
            throw new Error("Custom host must not contain control characters.");
          }
          const trimmed = command.patch.customHost.trim();
          if (!trimmed) {
            customHostPatch = { kind: "clear" };
          } else {
            const normalized = normalizeCustomHost(trimmed);
            if (!normalized || !isMeshReachableHost(normalized)) {
              throw new Error(
                "Custom host must be a valid LAN (192.168.x.x, 10.x.x.x, 172.16-31.x.x, *.local) or Tailscale host (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net) without a URL scheme.",
              );
            }
            customHostPatch = { kind: "set", value: normalized };
          }
        }

        await this.#enqueueReconcile(async () => {
          if (this.#stopping) return;
          const current = this.#config();
          const nextPort = command.patch.port ?? current.port;
          const nextEnabled = command.patch.enabled ?? current.enabled;
          const nextAllowLan = command.patch.allowLan ?? current.allowLan;
          const nextCustomHost =
            customHostPatch.kind === "clear"
              ? undefined
              : customHostPatch.kind === "set"
                ? customHostPatch.value
                : current.customHost;

          const updated: TailscaleMeshConfigState = {
            enabled: nextEnabled,
            port: nextPort,
            allowLan: nextAllowLan,
            ...(nextCustomHost ? { customHost: nextCustomHost } : {}),
          };
          this.#ctx?.config.update({ tailscaleMesh: updated });
          if (!nextEnabled) {
            this.#invites.revoke();
          }
          await Promise.all([
            this.#refreshLocalEndpoints(),
            this.#refreshTailscale(),
          ]);
          await this.#reconcileGateway();
          const activeInvite = this.#invites.current();
          if (
            activeInvite &&
            !this.state().hubUrls.some((url) =>
              sameOrigin(url, activeInvite.hubUrl),
            )
          ) {
            this.#invites.revoke();
          }
          this.#notifyState();
        });
        return this.state();
      }

      case "invite.create": {
        await this.#enqueueReconcile(async () => {
          await Promise.all([
            this.#refreshLocalEndpoints(),
            this.#refreshTailscale(),
          ]);
          await this.#reconcileGateway();
          const current = this.state();
          if (current.mode !== "local_hub") {
            throw new Error(
              "Only a device hosting its own local LingerX Hub can create join invites.",
            );
          }
          if (!current.hubRunning) {
            throw new Error(
              "Enable Multi-Device Hub before creating a join invite.",
            );
          }
          let hubUrl: string | undefined;
          if (command.hubUrl) {
            hubUrl = current.hubUrls.find((candidate) =>
              sameOrigin(candidate, command.hubUrl!),
            );
            if (!hubUrl) {
              throw new Error(
                "The selected Hub address is not active on this device.",
              );
            }
          } else {
            hubUrl = current.hubUrls[0];
          }
          if (!hubUrl) {
            throw new Error(
              current.config.allowLan
                ? "No LAN or Tailscale address was detected on this device. Connect to a local network or set a custom host first."
                : "No Tailscale address was detected on this device. Enable LAN access, connect Tailscale, or set a custom host first.",
            );
          }
          this.#invites.create({
            hubUrl,
            hostName: this.#hostName(),
          });
        });
        return this.state();
      }

      case "invite.revoke": {
        this.#invites.revoke();
        return this.state();
      }

      case "refresh": {
        await this.#enqueueReconcile(async () => {
          await Promise.all([
            this.#refreshLocalEndpoints(),
            this.#refreshTailscale(),
          ]);
          await this.#reconcileGateway();
          this.#notifyState();
        });
        return this.state();
      }

      case "hub.join": {
        await this.#enqueueReconcile(() => this.#joinHub(command.target));
        return this.state();
      }

      case "hub.leaveToLocal": {
        await this.#enqueueReconcile(() => this.#leaveToLocal());
        return this.state();
      }
    }
  }

  #config(): TailscaleMeshConfigState {
    const stored = this.#ctx?.config.get().tailscaleMesh;
    const normalizedCustomHost = stored?.customHost
      ? normalizeCustomHost(stored.customHost)
      : undefined;
    const validCustomHost =
      normalizedCustomHost && isMeshReachableHost(normalizedCustomHost)
        ? normalizedCustomHost
        : undefined;
    return {
      enabled: stored?.enabled ?? DEFAULT_TAILSCALE_MESH_CONFIG.enabled,
      port: stored?.port ?? DEFAULT_TAILSCALE_MESH_CONFIG.port,
      allowLan: stored?.allowLan ?? DEFAULT_TAILSCALE_MESH_CONFIG.allowLan,
      ...(validCustomHost ? { customHost: validCustomHost } : {}),
    };
  }

  #hostName(): string {
    return (
      this.#ctx?.config.get().displayName?.trim() ||
      this.#options.defaultHostName?.trim() ||
      os.hostname()
    );
  }

  #usingLocalServer(): boolean {
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (!serverUrl) return false;
    if (
      this.#localEndpoints &&
      sameOrigin(this.#localEndpoints.webOrigin, serverUrl)
    ) {
      return true;
    }
    return (
      this.#ctx?.config.get().localServer === true || isLoopbackUrl(serverUrl)
    );
  }

  #mode(): TailscaleMeshMode {
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (!serverUrl) return "unconfigured";
    return this.#usingLocalServer() ? "local_hub" : "remote_spoke";
  }

  #enqueueReconcile(task: () => Promise<void>): Promise<void> {
    const next = this.#reconcileChain.then(
      () => task(),
      () => task(),
    );
    this.#reconcileChain = next.catch(() => undefined);
    return next;
  }

  async #refreshTailscale(): Promise<void> {
    const discover = this.#options.discoverAddresses ?? discoverAddresses;
    const discovered = discover();
    this.#lanAddresses = discovered.lan;
    const probe = this.#options.probeTailscale ?? probeTailscaleStatus;
    try {
      this.#tailscale = await probe({
        discover: () => discovered,
      });
    } catch {
      const addresses = discovered.tailscale;
      this.#tailscale = {
        cliAvailable: false,
        running: addresses.length > 0,
        ...(addresses[0] ? { selfIp: addresses[0] } : {}),
        addresses,
        peers: [],
      };
    }
  }

  async #refreshLocalEndpoints(): Promise<void> {
    if (this.#options.resolveLocalEndpoints) {
      this.#localEndpoints = await this.#options
        .resolveLocalEndpoints()
        .catch(() => undefined);
      this.#hasLocalInstance = Boolean(this.#localEndpoints);
      return;
    }

    const local = this.#options.localServer;
    if (!local) {
      this.#localEndpoints = undefined;
      this.#hasLocalInstance = false;
      return;
    }

    this.#hasLocalInstance = await local.hasLocalInstance().catch(() => false);
    const home = local.home;
    const instance = await loadInstance({ name: LOCAL_INSTANCE, home }).catch(
      () => undefined,
    );
    const ports = instance?.source?.ports;
    if (!instance || !ports) {
      this.#localEndpoints = undefined;
      return;
    }
    this.#localEndpoints = {
      webOrigin: `http://127.0.0.1:${ports.web}`,
      teamhubUrl: `http://127.0.0.1:${ports.teamhub}`,
      root: path.join(home, "instances", LOCAL_INSTANCE),
    };
  }

  async #reconcileGateway(): Promise<void> {
    if (this.#stopping) return;
    const config = this.#config();
    const shouldRun = config.enabled && this.#mode() === "local_hub";

    if (!shouldRun) {
      this.#hubError = undefined;
      if (this.#gateway) {
        const current = this.#gateway;
        this.#gateway = undefined;
        this.#gatewayConfig = undefined;
        await current.stop().catch(() => undefined);
      }
      return;
    }

    if (
      this.#gateway &&
      this.#gateway.port() === config.port &&
      this.#gatewayConfig?.allowLan === config.allowLan
    ) {
      return;
    }

    if (this.#gateway) {
      const old = this.#gateway;
      this.#gateway = undefined;
      this.#gatewayConfig = undefined;
      await old.stop().catch(() => undefined);
    }

    const gatewayOptions: TailscaleMeshGatewayOptions = {
      ...(this.#options.bindHost ? { bindHost: this.#options.bindHost } : {}),
      port: config.port,
      hostName: () => this.#hostName(),
      getCustomHost: () => this.#config().customHost,
      getUpstreamOrigin: () => this.#upstreamOrigin(),
      ...(this.#options.discoverAddresses
        ? { getAddresses: this.#options.discoverAddresses }
        : {}),
      getTailscaleDnsName: () => this.#tailscale.dnsName,
      invites: this.#invites,
      mintSession: () => this.#mintHubSession(),
      onConnectionsChanged: () => {
        if (!this.#stopping) this.#notifyState();
      },
      ...(this.#options.allowLoopbackPeers !== undefined
        ? { allowLoopbackPeers: this.#options.allowLoopbackPeers }
        : {}),
      allowLanPeers: config.allowLan,
      ...(this.#ctx?.log ? { log: this.#ctx.log } : {}),
    };

    const gateway = this.#options.gatewayFactory
      ? this.#options.gatewayFactory(gatewayOptions)
      : new TailscaleMeshGateway(gatewayOptions);

    try {
      await gateway.start();
      if (this.#stopping) {
        await gateway.stop().catch(() => undefined);
        return;
      }
      this.#gateway = gateway;
      this.#gatewayConfig = {
        port: config.port,
        allowLan: config.allowLan,
      };
      this.#hubError = undefined;
      this.#ctx?.log.info("tailscale_mesh.hub_started", {
        port: gateway.port(),
        allow_lan: config.allowLan,
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      this.#hubError =
        code === "EADDRINUSE"
          ? `Port ${config.port} is already in use. Choose another Hub port.`
          : error instanceof Error
            ? error.message
            : String(error);
      this.#ctx?.log.warn("tailscale_mesh.hub_start_failed", {
        port: config.port,
        error: this.#hubError,
      });
    }
  }

  #upstreamOrigin(): string | undefined {
    if (this.#localEndpoints?.webOrigin) {
      return this.#localEndpoints.webOrigin;
    }
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (serverUrl && isLoopbackUrl(serverUrl)) {
      return serverUrl;
    }
    return undefined;
  }

  async #mintHubSession(): Promise<string | undefined> {
    await this.#refreshLocalEndpoints();
    const local = this.#options.localServer;
    const endpoints = this.#localEndpoints;
    if (!local || !endpoints || !this.#usingLocalServer()) {
      return undefined;
    }
    try {
      const account = await local.account();
      const identity = await readLocalIdentity({ root: endpoints.root });
      await proveLocalServer(
        { origin: endpoints.webOrigin, ...identity },
        this.#fetcher,
      );
      const minted = await loginForDedicatedSession(
        endpoints.teamhubUrl,
        account.email,
        account.password,
        this.#fetcher,
      );
      return minted?.sessionCookie;
    } catch (error) {
      this.#ctx?.log.warn("tailscale_mesh.mint_session_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  #ownHubHosts(currentState: TailscaleMeshState): ReadonlySet<string> {
    const hosts = new Set<string>();
    const addUrl = (rawUrl: string): void => {
      const host = normalizeUrlHost(rawUrl);
      if (host) hosts.add(host);
    };
    const addHost = (rawHost: string | undefined): void => {
      if (!rawHost) return;
      addUrl(formatMeshUrl(rawHost.trim(), 80, "http"));
    };

    if (currentState.hubRunning) {
      for (const ownUrl of currentState.hubUrls) {
        addUrl(ownUrl);
      }
    }
    if (currentState.hubRunning || currentState.mode === "local_hub") {
      addHost(this.#tailscale.dnsName);
      for (const ip of this.#tailscale.addresses) {
        addHost(ip);
      }
      for (const ip of this.#lanAddresses) {
        addHost(ip);
      }
      addHost(currentState.config.customHost);
    }
    return hosts;
  }

  async #joinHub(rawTarget: string): Promise<void> {
    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }
    const parsed = parseMeshJoinTarget(rawTarget);
    if (!parsed) {
      throw new Error(
        "Enter a valid Hub invite token (linger-mesh-v1...) or a LAN / Tailscale URL.",
      );
    }

    const hubUrl =
      parsed.kind === "invite" ? parsed.invite.hubUrl : parsed.hubUrl;
    const targetHostname = new URL(hubUrl).hostname;
    const allowedTarget =
      isMeshReachableHost(targetHostname) ||
      (this.#options.allowLoopbackJoin === true && isLoopbackUrl(hubUrl));
    if (!allowedTarget) {
      throw new Error(
        "Multi-Device Mesh can only join LAN (192.168.x.x, 10.x.x.x, 172.16-31.x.x, *.local) or Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net).",
      );
    }
    const currentState = this.state();
    const targetHost = normalizeUrlHost(hubUrl);
    const ownHosts = this.#ownHubHosts(currentState);
    if (targetHost && ownHosts.has(targetHost)) {
      throw new Error("This address belongs to this device's own LingerX Hub.");
    }

    if (this.#options.confirmJoin) {
      const confirmed = await this.#options.confirmJoin(
        hubUrl,
        parsed.kind === "invite" ? parsed.invite.hostName : undefined,
      );
      if (this.#stopping) {
        throw new Error("Tailscale Mesh module is stopping.");
      }
      if (!confirmed) {
        return;
      }
    }

    // Verify reachability over Tailscale before switching the active server.
    let healthOk: boolean;
    const healthAbort = createAbortSignal(
      DEFAULT_HEALTH_TIMEOUT_MS,
      this.#stopAbortController.signal,
    );
    try {
      const response = await this.#fetcher(new URL("/healthz", hubUrl), {
        method: "GET",
        redirect: "error",
        signal: healthAbort.signal,
      });
      healthOk = response.ok;
      await response.body?.cancel();
    } catch {
      healthOk = false;
    } finally {
      healthAbort.cleanup();
    }
    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }
    if (!healthOk) {
      throw new Error(
        `Could not reach the LingerX Hub at ${hubUrl}. Make sure both devices are on the same LAN or Tailscale network and Hub sharing is enabled on the host.`,
      );
    }

    let mintedCookie: string | undefined;
    if (parsed.kind === "invite") {
      const redeemAbort = createAbortSignal(
        DEFAULT_REDEEM_TIMEOUT_MS,
        this.#stopAbortController.signal,
      );
      let redeemResponse: Response;
      try {
        redeemResponse = await this.#fetcher(
          new URL("/__mesh/redeem", hubUrl),
          {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ code: parsed.invite.code }),
            redirect: "error",
            signal: redeemAbort.signal,
          },
        );
      } finally {
        redeemAbort.cleanup();
      }
      if (this.#stopping) {
        await redeemResponse.body?.cancel();
        throw new Error("Tailscale Mesh module is stopping.");
      }
      if (!redeemResponse.ok) {
        await redeemResponse.body?.cancel();
        throw new Error(
          redeemResponse.status === 401
            ? "This join invite is invalid or has expired. Generate a fresh invite on the Hub device."
            : `The Hub rejected this join invite (HTTP ${redeemResponse.status}).`,
        );
      }
      const payload = (await redeemResponse.json()) as {
        readonly session_cookie?: unknown;
      };
      if (
        typeof payload.session_cookie !== "string" ||
        !payload.session_cookie.trim()
      ) {
        throw new Error(
          "The Hub did not return a valid session for this invite.",
        );
      }
      mintedCookie = payload.session_cookie.trim();
    }

    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }

    // Stop sharing this machine as a Hub while acting as a remote Spoke.
    const currentConfig = this.#config();
    if (currentConfig.enabled) {
      this.#ctx?.config.update({
        tailscaleMesh: { ...currentConfig, enabled: false },
      });
    }
    this.#invites.revoke();
    await this.#reconcileGateway();

    if (mintedCookie && this.#options.setSessionCookie) {
      await this.#options.setSessionCookie(hubUrl, mintedCookie);
    }
    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }

    const windows = this.#ctx?.get<WindowManagerModule>("WindowManager");
    if (!windows || !windows.setServer(hubUrl)) {
      throw new Error("Could not switch to the remote Hub address.");
    }

    if (mintedCookie) {
      this.#options.triggerEnroll?.();
    }

    await this.#refreshLocalEndpoints();
    this.#notifyState();
  }

  async #leaveToLocal(): Promise<void> {
    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }
    const local = this.#options.localServer;
    if (!local || !(await local.hasLocalInstance())) {
      throw new Error(
        "No local LingerX installation was found on this device.",
      );
    }
    if (this.#stopping) {
      throw new Error("Tailscale Mesh module is stopping.");
    }
    await local.switchToLocalServer();
    await this.#refreshLocalEndpoints();
    await this.#reconcileGateway();
    this.#notifyState();
  }

  #syncInviteTimer(): void {
    this.#clearInviteTimer();
    const active = this.#invites.current();
    if (!active) return;
    const waitMs = Math.max(50, active.expiresAt - Date.now() + 25);
    this.#inviteTimer = setTimeout(() => {
      this.#inviteTimer = undefined;
      // Trigger expiry check and push updated state.
      this.#invites.current();
    }, waitMs);
    this.#inviteTimer.unref?.();
  }

  #clearInviteTimer(): void {
    if (this.#inviteTimer) {
      clearTimeout(this.#inviteTimer);
      this.#inviteTimer = undefined;
    }
  }

  #notifyState(): void {
    this.#ctx?.bus.emit("tailscale-mesh.changed");
    const snapshot = this.state();
    for (const listener of [...this.#listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
}
