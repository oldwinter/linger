import os from "node:os";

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
  isLoopbackHost,
  isMeshReachableHost,
  mergeManualVirtualNetHosts,
  normalizeCustomHost,
  resolveListenerAddressFamily,
  type DiscoveredAddresses,
} from "../companion/network.js";
import { isDesktopAirgapEnabled } from "../airgap-guard.js";
import { loginForDedicatedSession } from "../companion/standalone.js";
import {
  LOCAL_INSTANCE,
  LocalServerUnverifiedError,
  SignInRejectedError,
  mintLocalIdentitySessionCookie,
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
      customHost: z.string().trim().max(255).nullable().optional(),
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
  readonly origin: string;
  readonly webOrigin: string;
  readonly root: string;
}

export interface TailscaleMeshModuleOptions {
  readonly defaultHostName?: string;
  readonly localServer?: Pick<
    LocalServerModule,
    "home" | "hasLocalInstance" | "account" | "switchToLocalServer"
  > &
    Partial<Pick<LocalServerModule, "activeHome">>;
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
  readonly allowVpnPeers?: boolean;
  /** Test-only escape hatch allowing loopback hub.join targets in integration tests. */
  readonly allowLoopbackJoin?: boolean;
  readonly inviteTtlMs?: number;
}

function normalizeHostForCompare(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  return trimmed || undefined;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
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
        readonly allowVpn: boolean;
        readonly customHost?: string;
      }
    | undefined;
  #localEndpoints: ResolvedLocalEndpoints | undefined;
  #hasLocalInstance = false;
  #lanAddresses: readonly string[];
  #vpnAddresses: readonly string[];
  #tailscale: TailscaleStatusView;
  #hubError: string | undefined;
  #inviteTimer: NodeJS.Timeout | undefined;
  #reconcileChain: Promise<void> = Promise.resolve();
  #transitionChain: Promise<void> = Promise.resolve();
  #transitionEpoch = 0;
  #transitionAbort: AbortController | undefined;
  #stopping = false;
  #airgapSuspended = false;
  #moduleSuspended = false;

  constructor(options: TailscaleMeshModuleOptions = {}) {
    this.#options = options;
    this.#fetcher = options.fetcher ?? fetch;
    const discovered = (options.discoverAddresses ?? discoverAddresses)();
    this.#lanAddresses = discovered.lan;
    this.#vpnAddresses = discovered.vpn ?? [];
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
    this.#airgapSuspended = isDesktopAirgapEnabled();
    this.#moduleSuspended =
      ctx.config.get().appMode === "gateway" ||
      Boolean(
        ctx.config.get().coreModules?.disabledIds?.includes("companion-mesh"),
      );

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
    this.#transitionEpoch += 1;
    this.#transitionAbort?.abort();
    this.#transitionAbort = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearInviteTimer();
    this.#invites.revoke();
    await this.#transitionChain.catch(() => undefined);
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
    const listenerFamily =
      this.#gateway?.listenFamily?.() ??
      resolveListenerAddressFamily(this.#options.bindHost);
    const hubEndpoints = buildHubReachableEndpoints({
      port: portForUrls,
      tailscale: this.#tailscale,
      vpnAddresses: this.#vpnAddresses,
      lanAddresses: this.#lanAddresses,
      allowLan: config.allowLan,
      listenerFamily,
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
      ...(this.#vpnAddresses.length > 0
        ? { vpnAddresses: this.#vpnAddresses }
        : {}),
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
        const current = this.#config();
        const nextPort = command.patch.port ?? current.port;
        const nextEnabled = command.patch.enabled ?? current.enabled;
        const nextAllowLan = command.patch.allowLan ?? current.allowLan;
        let nextCustomHost: string | undefined;
        if (command.patch.customHost === undefined) {
          nextCustomHost = current.customHost;
        } else if (
          command.patch.customHost === null ||
          command.patch.customHost === ""
        ) {
          nextCustomHost = undefined;
        } else {
          const normalized = normalizeCustomHost(command.patch.customHost);
          if (!normalized || !isMeshReachableHost(normalized)) {
            throw new Error(
              "Custom host must be a valid LAN (192.168.x.x, 10.x.x.x, 172.16-31.x.x, *.local) or Tailscale hostname/IP (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net) without scheme or path.",
            );
          }
          nextCustomHost = normalized;
        }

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
        await this.#enqueueReconcile(async () => {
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
        });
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
        await this.#joinHub(command.target);
        return this.state();
      }

      case "hub.leaveToLocal": {
        await this.#leaveToLocal();
        return this.state();
      }
    }
  }

  #config(): TailscaleMeshConfigState {
    const stored = this.#ctx?.config.get().tailscaleMesh;
    const sanitizedCustomHost = stored?.customHost
      ? normalizeCustomHost(stored.customHost)
      : undefined;
    const validCustomHost =
      sanitizedCustomHost && isMeshReachableHost(sanitizedCustomHost)
        ? sanitizedCustomHost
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
      (sameOrigin(this.#localEndpoints.origin, serverUrl) ||
        sameOrigin(this.#localEndpoints.webOrigin, serverUrl))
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

  #enqueueTransition(
    task: (epoch: number, signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const epoch = ++this.#transitionEpoch;
    this.#transitionAbort?.abort();
    const controller = new AbortController();
    this.#transitionAbort = controller;
    const run = async (): Promise<void> => {
      if (epoch !== this.#transitionEpoch || this.#stopping) return;
      try {
        await task(epoch, controller.signal);
      } finally {
        if (this.#transitionAbort === controller) {
          this.#transitionAbort = undefined;
        }
      }
    };
    const next = this.#transitionChain.then(run, run);
    this.#transitionChain = next.catch(() => undefined);
    return next;
  }

  #isOwnHubTarget(hubUrl: string, currentState: TailscaleMeshState): boolean {
    if (
      currentState.hubRunning &&
      currentState.hubUrls.some((ownUrl) => sameOrigin(ownUrl, hubUrl))
    ) {
      return true;
    }
    if (
      this.#localEndpoints &&
      (sameOrigin(this.#localEndpoints.origin, hubUrl) ||
        sameOrigin(this.#localEndpoints.webOrigin, hubUrl))
    ) {
      return true;
    }
    let targetHost: string | undefined;
    try {
      targetHost = normalizeHostForCompare(new URL(hubUrl).hostname);
    } catch {
      return false;
    }
    if (!targetHost || isLoopbackHost(targetHost)) {
      return false;
    }
    const ownHosts = new Set<string>();
    const addOwnHost = (raw: string | undefined): void => {
      const normalized = normalizeHostForCompare(raw);
      if (normalized && !isLoopbackHost(normalized)) {
        ownHosts.add(normalized);
      }
    };
    addOwnHost(this.#tailscale.dnsName);
    addOwnHost(this.#tailscale.selfIp);
    for (const addr of this.#tailscale.addresses) {
      addOwnHost(addr);
    }
    for (const addr of this.#lanAddresses) {
      addOwnHost(addr);
    }
    for (const addr of this.#vpnAddresses) {
      addOwnHost(addr);
    }
    addOwnHost(this.#config().customHost);
    for (const ownUrl of currentState.hubUrls) {
      try {
        addOwnHost(new URL(ownUrl).hostname);
      } catch {
        // Ignore malformed URL.
      }
    }
    return ownHosts.has(targetHost);
  }

  async #refreshTailscale(): Promise<void> {
    const discover = this.#options.discoverAddresses ?? discoverAddresses;
    const rawDiscovered = discover();
    const manualHosts =
      this.#ctx?.config.get().companion?.manualVirtualNetHosts ?? [];
    const merged = mergeManualVirtualNetHosts(
      {
        lan: rawDiscovered.lan,
        tailscale: rawDiscovered.tailscale,
        vpn: rawDiscovered.vpn ?? [],
      },
      manualHosts,
    );
    const discovered: DiscoveredAddresses = {
      ...rawDiscovered,
      lan: merged.lan,
      tailscale: merged.tailscale,
      vpn: merged.vpn,
    };
    this.#lanAddresses = merged.lan;
    this.#vpnAddresses = merged.vpn;
    const probe = this.#options.probeTailscale ?? probeTailscaleStatus;
    try {
      this.#tailscale = await probe({
        discover: () => discovered,
      });
    } catch {
      const addresses = merged.tailscale;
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
    const home =
      (await local.activeHome?.().catch(() => undefined)) ?? local.home;
    const instance = await loadInstance({ name: LOCAL_INSTANCE, home }).catch(
      () => undefined,
    );
    const ports = instance?.source?.ports;
    if (!instance || !ports) {
      this.#localEndpoints = undefined;
      return;
    }
    this.#localEndpoints = {
      origin: instance.origin,
      webOrigin: `http://127.0.0.1:${ports.web}`,
      root: instance.root,
    };
  }

  setAirgapSuspended(suspended: boolean): Promise<void> {
    if (this.#airgapSuspended === suspended) return Promise.resolve();
    this.#airgapSuspended = suspended;
    return this.#reconcileGateway().finally(() => {
      this.#ctx?.bus.emit("tailscale-mesh.changed");
    });
  }

  setModuleSuspended(suspended: boolean): Promise<void> {
    if (this.#moduleSuspended === suspended) return Promise.resolve();
    const previous = this.#moduleSuspended;
    this.#moduleSuspended = suspended;
    return this.#reconcileGateway()
      .catch((error) => {
        this.#moduleSuspended = previous;
        throw error;
      })
      .finally(() => {
        this.#ctx?.bus.emit("tailscale-mesh.changed");
      });
  }

  isRunning(): boolean {
    return this.#gateway !== undefined;
  }

  async refreshManualVirtualNetHosts(): Promise<TailscaleMeshState> {
    if (this.#stopping) return this.state();
    await this.#enqueueReconcile(async () => {
      await this.#refreshTailscale();
      this.#gateway?.invalidateAddressCache();
      await this.#reconcileGateway();
      this.#notifyState();
    });
    return this.state();
  }

  #effectiveAllowVpnPeers(): boolean {
    if (this.#options.allowVpnPeers !== undefined) {
      return this.#options.allowVpnPeers;
    }
    return this.#vpnAddresses.length > 0;
  }

  async #reconcileGateway(): Promise<void> {
    if (this.#stopping) return;
    const config = this.#config();
    const shouldRun =
      !this.#airgapSuspended &&
      !this.#moduleSuspended &&
      config.enabled &&
      this.#mode() === "local_hub";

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

    const allowVpn = this.#effectiveAllowVpnPeers();
    if (
      this.#gateway &&
      this.#gateway.port() === config.port &&
      this.#gatewayConfig?.allowLan === config.allowLan &&
      this.#gatewayConfig?.allowVpn === allowVpn &&
      this.#gatewayConfig?.customHost === config.customHost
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
      ...(config.customHost ? { customHost: config.customHost } : {}),
      getCustomHost: () => this.#config().customHost,
      getUpstreamOrigin: () => this.#upstreamOrigin(),
      ...(this.#options.discoverAddresses
        ? { getAddresses: this.#options.discoverAddresses }
        : {}),
      getTailscaleDnsName: () => this.#tailscale.dnsName,
      getManualVirtualNetHosts: () =>
        this.#ctx?.config.get().companion?.manualVirtualNetHosts ?? [],
      invites: this.#invites,
      mintSession: () => this.#mintHubSession(),
      onConnectionsChanged: () => {
        if (!this.#stopping) this.#notifyState();
      },
      ...(this.#options.allowLoopbackPeers !== undefined
        ? { allowLoopbackPeers: this.#options.allowLoopbackPeers }
        : {}),
      allowLanPeers: config.allowLan,
      allowVpnPeers: allowVpn,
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
        allowVpn,
        ...(config.customHost ? { customHost: config.customHost } : {}),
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
      const identity = await readLocalIdentity({ root: endpoints.root });
      const serverIdentity = { origin: endpoints.origin, ...identity };
      try {
        const cookie = await mintLocalIdentitySessionCookie(
          serverIdentity,
          this.#fetcher,
        );
        if (!cookie) {
          throw new Error(
            "Local TeamHub did not return a session cookie for /v0/local/session.",
          );
        }
        return cookie;
      } catch (error) {
        if (!(error instanceof SignInRejectedError && error.status === 404)) {
          throw error;
        }
      }
      // Fall back to local-account.json password login only for older TeamHub
      // builds that do not expose POST /v0/local/session (404). Server identity
      // was already verified by proveLocalServer inside mintLocalIdentitySessionCookie.
      const account = await local.account();
      const minted = await loginForDedicatedSession(
        identity.teamhub,
        account.email,
        account.password,
        this.#fetcher,
      );
      return minted?.sessionCookie;
    } catch (error) {
      this.#ctx?.log.warn("tailscale_mesh.mint_session_failed", {
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof LocalServerUnverifiedError
          ? { reason: error.reason }
          : error instanceof SignInRejectedError
            ? { status: error.status }
            : {}),
      });
      return undefined;
    }
  }

  async #joinHub(rawTarget: string): Promise<void> {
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
    if (this.#isOwnHubTarget(hubUrl, currentState)) {
      throw new Error("This address belongs to this device's own LingerX Hub.");
    }

    await this.#enqueueTransition(async (epoch, transitionSignal) => {
      const isSuperseded = (): boolean =>
        epoch !== this.#transitionEpoch || this.#stopping;

      if (this.#options.confirmJoin) {
        const confirmed = await this.#options.confirmJoin(
          hubUrl,
          parsed.kind === "invite" ? parsed.invite.hostName : undefined,
        );
        if (!confirmed || isSuperseded()) {
          return;
        }
      }

      // Verify reachability over Tailscale before switching the active server.
      let healthOk: boolean;
      try {
        const response = await this.#fetcher(new URL("/healthz", hubUrl), {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.any([
            transitionSignal,
            AbortSignal.timeout(DEFAULT_HEALTH_TIMEOUT_MS),
          ]),
        });
        healthOk = response.ok;
        await response.body?.cancel();
      } catch {
        if (isSuperseded()) return;
        healthOk = false;
      }
      if (isSuperseded()) return;
      if (!healthOk) {
        throw new Error(
          `Could not reach the LingerX Hub at ${hubUrl}. Make sure both devices are on the same LAN or Tailscale network and Hub sharing is enabled on the host.`,
        );
      }

      let mintedCookie: string | undefined;
      if (parsed.kind === "invite") {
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
              signal: AbortSignal.any([
                transitionSignal,
                AbortSignal.timeout(DEFAULT_REDEEM_TIMEOUT_MS),
              ]),
            },
          );
        } catch (error) {
          if (isSuperseded()) return;
          throw error;
        }
        if (isSuperseded()) {
          await redeemResponse.body?.cancel().catch(() => undefined);
          return;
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
        if (isSuperseded()) return;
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

      if (isSuperseded()) return;

      // Stop sharing this machine as a Hub while acting as a remote Spoke.
      const currentConfig = this.#config();
      if (currentConfig.enabled) {
        this.#ctx?.config.update({
          tailscaleMesh: { ...currentConfig, enabled: false },
        });
      }
      this.#invites.revoke();
      await this.#enqueueReconcile(async () => {
        await this.#reconcileGateway();
      });
      if (isSuperseded()) return;

      if (mintedCookie && this.#options.setSessionCookie) {
        await this.#options.setSessionCookie(hubUrl, mintedCookie);
      }
      if (isSuperseded()) return;

      const windows = this.#ctx?.get<WindowManagerModule>("WindowManager");
      if (!windows || !windows.setServer(hubUrl)) {
        throw new Error("Could not switch to the remote Hub address.");
      }

      if (mintedCookie) {
        this.#options.triggerEnroll?.();
      }

      await this.#enqueueReconcile(async () => {
        await this.#refreshLocalEndpoints();
        this.#notifyState();
      });
    });
  }

  async #leaveToLocal(): Promise<void> {
    const local = this.#options.localServer;
    if (!local || !(await local.hasLocalInstance())) {
      throw new Error(
        "No local LingerX installation was found on this device.",
      );
    }
    await this.#enqueueTransition(async (epoch) => {
      if (epoch !== this.#transitionEpoch || this.#stopping) return;
      await local.switchToLocalServer();
      await this.#enqueueReconcile(async () => {
        await this.#refreshLocalEndpoints();
        await this.#reconcileGateway();
        this.#notifyState();
      });
    });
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
