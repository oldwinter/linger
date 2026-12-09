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
  isTailscaleHost,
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
  buildHubReachableUrls,
  probeTailscaleStatus,
  type TailscaleProbeOptions,
} from "./tailscale-status.js";

const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_REDEEM_TIMEOUT_MS = 10_000;

export const DEFAULT_TAILSCALE_MESH_CONFIG: TailscaleMeshConfigState = {
  enabled: false,
  port: DEFAULT_TAILSCALE_MESH_PORT,
};

const commandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("config.update"),
    patch: z.object({
      enabled: z.boolean().optional(),
      port: z.number().int().min(1024).max(65535).optional(),
      customHost: z.string().trim().max(255).nullable().optional(),
    }),
  }),
  z.object({ op: z.literal("invite.create") }),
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
  #localEndpoints: ResolvedLocalEndpoints | undefined;
  #hasLocalInstance = false;
  #tailscale: TailscaleStatusView;
  #hubError: string | undefined;
  #inviteTimer: NodeJS.Timeout | undefined;
  #reconcileChain: Promise<void> = Promise.resolve();
  #stopping = false;

  constructor(options: TailscaleMeshModuleOptions = {}) {
    this.#options = options;
    this.#fetcher = options.fetcher ?? fetch;
    const initialAddresses = (options.discoverAddresses ?? discoverAddresses)()
      .tailscale;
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
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearInviteTimer();
    this.#invites.revoke();
    await this.#reconcileChain.catch(() => undefined);
    const gateway = this.#gateway;
    this.#gateway = undefined;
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
    const hubUrls = buildHubReachableUrls({
      port: portForUrls,
      tailscale: this.#tailscale,
      ...(config.customHost ? { customHost: config.customHost } : {}),
    });
    const invite = this.#invites.current();
    const serverUrl = this.#ctx?.config.get().serverUrl;

    return {
      mode,
      hubRunning,
      ...(hubListenPort !== undefined ? { hubListenPort } : {}),
      ...(this.#hubError ? { hubError: this.#hubError } : {}),
      hubUrls,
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
        const nextCustomHost =
          command.patch.customHost === null
            ? undefined
            : command.patch.customHost !== undefined
              ? normalizeCustomHost(command.patch.customHost)
              : current.customHost;

        const updated: TailscaleMeshConfigState = {
          enabled: nextEnabled,
          port: nextPort,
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
            "Enable Tailscale Mesh Hub before creating a join invite.",
          );
        }
        const hubUrl = current.hubUrls[0];
        if (!hubUrl) {
          throw new Error(
            "No Tailscale address was detected on this device. Connect Tailscale or set a custom host first.",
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
    return {
      enabled: stored?.enabled ?? DEFAULT_TAILSCALE_MESH_CONFIG.enabled,
      port: stored?.port ?? DEFAULT_TAILSCALE_MESH_CONFIG.port,
      ...(stored?.customHost ? { customHost: stored.customHost } : {}),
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
    const probe = this.#options.probeTailscale ?? probeTailscaleStatus;
    try {
      this.#tailscale = await probe({
        ...(this.#options.discoverAddresses
          ? { discover: this.#options.discoverAddresses }
          : {}),
      });
    } catch {
      const addresses = (this.#options.discoverAddresses ?? discoverAddresses)()
        .tailscale;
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
        await current.stop().catch(() => undefined);
      }
      return;
    }

    if (this.#gateway && this.#gateway.port() === config.port) {
      return;
    }

    if (this.#gateway) {
      const old = this.#gateway;
      this.#gateway = undefined;
      await old.stop().catch(() => undefined);
    }

    const gatewayOptions: TailscaleMeshGatewayOptions = {
      ...(this.#options.bindHost ? { bindHost: this.#options.bindHost } : {}),
      port: config.port,
      hostName: () => this.#hostName(),
      ...(config.customHost ? { customHost: config.customHost } : {}),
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
      this.#hubError = undefined;
      this.#ctx?.log.info("tailscale_mesh.hub_started", {
        port: gateway.port(),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      this.#hubError =
        code === "EADDRINUSE"
          ? `Port ${config.port} is already in use. Choose another Tailscale Mesh port.`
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

  async #joinHub(rawTarget: string): Promise<void> {
    const parsed = parseMeshJoinTarget(rawTarget);
    if (!parsed) {
      throw new Error(
        "Enter a valid Tailscale Hub invite token (linger-mesh-v1...) or Tailscale/HTTPS URL.",
      );
    }

    const hubUrl =
      parsed.kind === "invite" ? parsed.invite.hubUrl : parsed.hubUrl;
    const targetHostname = new URL(hubUrl).hostname;
    const allowedTarget =
      isTailscaleHost(targetHostname) ||
      (this.#options.allowLoopbackJoin === true && isLoopbackUrl(hubUrl));
    if (!allowedTarget) {
      throw new Error(
        "Tailscale Mesh can only join Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net).",
      );
    }
    const currentState = this.state();
    if (
      currentState.hubRunning &&
      currentState.hubUrls.some((ownUrl) => sameOrigin(ownUrl, hubUrl))
    ) {
      throw new Error(
        "This address belongs to this device's own Tailscale Hub.",
      );
    }

    if (this.#options.confirmJoin) {
      const confirmed = await this.#options.confirmJoin(
        hubUrl,
        parsed.kind === "invite" ? parsed.invite.hostName : undefined,
      );
      if (!confirmed) {
        return;
      }
    }

    // Verify reachability over Tailscale before switching the active server.
    let healthOk: boolean;
    try {
      const response = await this.#fetcher(new URL("/healthz", hubUrl), {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(DEFAULT_HEALTH_TIMEOUT_MS),
      });
      healthOk = response.ok;
      await response.body?.cancel();
    } catch {
      healthOk = false;
    }
    if (!healthOk) {
      throw new Error(
        `Could not reach the LingerX Hub at ${hubUrl}. Make sure Tailscale is connected on both devices and Tailscale Hub is enabled on the host.`,
      );
    }

    let mintedCookie: string | undefined;
    if (parsed.kind === "invite") {
      const redeemResponse = await this.#fetcher(
        new URL("/__mesh/redeem", hubUrl),
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: parsed.invite.code }),
          redirect: "error",
          signal: AbortSignal.timeout(DEFAULT_REDEEM_TIMEOUT_MS),
        },
      );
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

    if (mintedCookie && this.#options.setSessionCookie) {
      await this.#options.setSessionCookie(hubUrl, mintedCookie);
    }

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
  }

  async #leaveToLocal(): Promise<void> {
    const local = this.#options.localServer;
    if (!local || !(await local.hasLocalInstance())) {
      throw new Error(
        "No local LingerX installation was found on this device.",
      );
    }
    await local.switchToLocalServer();
    await this.#enqueueReconcile(async () => {
      await this.#refreshLocalEndpoints();
      await this.#reconcileGateway();
      this.#notifyState();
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
