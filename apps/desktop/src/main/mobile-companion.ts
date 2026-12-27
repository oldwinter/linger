import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  BrowserWindow,
  clipboard,
  ipcMain,
  session,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import { z } from "zod";

import { readLocalIdentity } from "@linger/local-installation/account";
import { loadInstance } from "@linger/local-installation/instance";

import { localizePage } from "../i18n/page.js";
import messagesHtml from "../shell/messages.html";
import mobileCompanionHtml from "../shell/mobile-companion.html";
import { mobileCompanionMessages } from "../shell/mobile-companion.messages.js";
import {
  attachAirgapSessionGuard,
  isDesktopAirgapEnabled,
} from "./airgap-guard.js";
import type { LanguageModule } from "./language.js";
import {
  MOBILE_COMPANION_IPC,
  type MobileCompanionCommand,
  type MobileCompanionConfigState,
  type MobileCompanionState,
} from "../shared/mobile-companion.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import {
  CompanionGateway,
  type CompanionGatewayOptions,
  type CompanionRuntimeStatusSnapshot,
} from "./companion/gateway.js";
import { MdnsResponder } from "./companion/mdns.js";
import {
  discoverAddresses,
  isHostCompatibleWithListenerFamily,
  mergeManualVirtualNetHosts,
  normalizeCustomHost,
  resolveListenerAddressFamily,
  type DiscoveredAddresses,
  type ListenerAddressFamily,
} from "./companion/network.js";
import {
  PairingManager,
  buildPairingUri,
  ensureHostId,
  extractSessionFromCookieHeader,
  type MintedDeviceSession,
} from "./companion/pairing.js";
import { renderQrSvg } from "./companion/qr.js";
import {
  loginForDedicatedSession,
  logoutDedicatedSession,
} from "./companion/standalone.js";
import { ensureTlsMaterial, type TlsMaterial } from "./companion/tls.js";
import { probeTailscaleStatus } from "./mesh/tailscale-status.js";
import type { MobileCompanionConfig } from "./config.js";
import type { HerdrCoreBridgeModule } from "./herdr-core/module.js";
import {
  LOCAL_INSTANCE,
  proveLocalServer,
  type LocalServerModule,
} from "./local-server.js";
import type { Logger } from "./log.js";
import type { Module, ModuleContext } from "./modules.js";
import { sameOrigin } from "./navigation.js";
import type { PowerGuardModule } from "./power-guard.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";
import type { StatusModule } from "./status.js";

export const MOBILE_COMPANION_URL = "app://mobile-companion/";
const PARTITION = "linger-mobile-companion";

export const DEFAULT_COMPANION_CONFIG: MobileCompanionConfigState = {
  enabled: false,
  port: 48210,
  advertiseMdns: true,
  tls: true,
};

export interface MobileCompanionOptions {
  readonly preload: string;
  readonly userData: string;
  readonly version: string;
  readonly defaultHostName?: string;
  readonly localServer?: LocalServerModule;
  readonly status?: StatusModule;
  readonly daemon?: ComputerDaemonModule;
  readonly power?: PowerGuardModule;
  readonly herdrCoreBridge?: HerdrCoreBridgeModule;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly fetcher?: typeof fetch;
  readonly gatewayFactory?: (
    options: CompanionGatewayOptions,
  ) => CompanionGateway;
  readonly mdnsFactory?: (log?: Logger) => MdnsResponder;
  readonly onBeforeShow?: () => void;
  readonly discoverAddresses?: () => DiscoveredAddresses;
  readonly bindHost?: string;
  readonly stopTimeoutMs?: number;
}

const DEFAULT_STOP_TIMEOUT_MS = 3_000;

const commandSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("config.update"),
    patch: z.object({
      enabled: z.boolean().optional(),
      port: z.number().int().min(1024).max(65535).optional(),
      advertiseMdns: z.boolean().optional(),
      tls: z.boolean().optional(),
      customHost: z.string().trim().max(255).nullable().optional(),
    }),
  }),
  z.object({ op: z.literal("pairing.open") }),
  z.object({ op: z.literal("pairing.close") }),
  z.object({ op: z.literal("pairing.copyUri") }),
  z.object({
    op: z.literal("device.revoke"),
    deviceId: z.string().min(1).max(128),
  }),
  z.object({ op: z.literal("device.revokeAll") }),
]);

interface ResolvedLocalEndpoints {
  readonly origin: string;
  readonly root: string;
  readonly teamhubUrl: string;
  readonly documentRuntimeUrl: string;
}

function isLoopbackUrl(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export class MobileCompanionModule implements Module {
  readonly name = "MobileCompanion";
  readonly dependsOn = [
    "Config",
    "Language",
    "Status",
    "ComputerDaemon",
    "PowerGuard",
  ];
  readonly stopDependsOn = ["LocalServer"];

  readonly #options: MobileCompanionOptions;
  readonly #companionDir: string;
  readonly #fetcher: typeof fetch;
  #ctx: ModuleContext | undefined;
  #window: BrowserWindow | undefined;
  #hostId = "";
  #tlsMaterial: TlsMaterial | undefined;
  #pairing: PairingManager | undefined;
  #gateway: CompanionGateway | undefined;
  #pendingGateway: CompanionGateway | undefined;
  #mdns: MdnsResponder | undefined;
  #tailscaleDnsNames: string[] = [];
  #localEndpoints: ResolvedLocalEndpoints | undefined;
  #lastError: string | undefined;
  #lastErrorCode: "EADDRINUSE" | undefined;
  #lastErrorPort: number | undefined;
  #pairingExpiryTimer: NodeJS.Timeout | undefined;
  #cleanupWindowTheme: (() => void) | undefined;
  #started = false;
  #pendingShow = false;
  #temporaryEnabled = false;
  #stopping = false;
  #airgapSuspended = false;
  #moduleSuspended = false;
  #stopAbort = new AbortController();
  #reconciling = false;
  #reconcileChain: Promise<void> = Promise.resolve();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: MobileCompanionOptions) {
    this.#options = options;
    this.#companionDir = path.join(options.userData, "companion");
    this.#fetcher = options.fetcher ?? fetch;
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
    this.#stopAbort = new AbortController();
    this.#hostId = ensureHostId(this.#companionDir);

    this.#pairing = new PairingManager({
      directory: this.#companionDir,
      hostId: this.#hostId,
      getHostName: () => this.#hostName(),
      getTlsFingerprint: () => this.#tlsMaterial?.fingerprint ?? "",
      getTenantId: () => this.#ctx?.config.get().tenantId,
      mintDeviceSession: () => this.#mintDeviceSession(),
      logoutDedicatedSession: async (cookie) => {
        const teamhubUrl = this.#teamHubBaseUrl();
        if (!teamhubUrl) return;
        await logoutDedicatedSession(teamhubUrl, cookie, this.#fetcher);
      },
      onDeviceRevoked: (deviceId) => {
        this.#gateway?.revokeDeviceConnections(deviceId);
      },
      onChanged: () => {
        if (this.#stopping) return;
        this.#syncPairingTimer();
        this.#updateMdnsAnnouncement();
        this.#pushState();
      },
      log: ctx.log,
    });

    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));

    const fromCompanion = (event: IpcMainInvokeEvent): void => {
      if (
        event.sender !== this.#window?.webContents ||
        !event.senderFrame?.url.startsWith(MOBILE_COMPANION_URL)
      ) {
        throw new Error("Not allowed");
      }
    };

    ipcMain.handle(MOBILE_COMPANION_IPC.state, (event) => {
      fromCompanion(event);
      return this.state();
    });

    ipcMain.handle(
      MOBILE_COMPANION_IPC.run,
      async (event, rawCommand: unknown) => {
        fromCompanion(event);
        return this.runCommand(rawCommand);
      },
    );

    const onLocalChanged = (): void => {
      void this.#refreshLocalEndpoints().then(() => {
        if (!this.#stopping) this.#pushState();
      });
    };

    this.#unsubscribe.push(
      () => ipcMain.removeHandler(MOBILE_COMPANION_IPC.state),
      () => ipcMain.removeHandler(MOBILE_COMPANION_IPC.run),
      () => pages.protocol.unhandle("app"),
      ctx.bus.on("local-server.changed", onLocalChanged),
      ctx.bus.on("server.changed", onLocalChanged),
      ctx.bus.on("computer.renamed", () => {
        this.#updateMdnsAnnouncement();
        this.#pushState();
      }),
      ctx.bus.on("language.changed", () => {
        const win = this.#window;
        if (!win || win.isDestroyed()) return;
        const lang = ctx.get<LanguageModule>("Language");
        win.setTitle(lang.t(mobileCompanionMessages.title));
        void win.loadURL(MOBILE_COMPANION_URL).catch(() => undefined);
      }),
    );

    if (ctx.signal) {
      const onHostAbort = (): void => {
        this.#stopping = true;
        this.#stopAbort.abort();
      };
      if (ctx.signal.aborted) {
        onHostAbort();
      } else {
        ctx.signal.addEventListener("abort", onHostAbort, { once: true });
        this.#unsubscribe.push(() =>
          ctx.signal?.removeEventListener("abort", onHostAbort),
        );
      }
    }

    this.#started = true;
    if (this.#pendingShow && !this.#stopping) {
      this.#pendingShow = false;
      this.show();
    }

    // Move local-instance discovery, TLS setup, TCP gateway binding, and UDP
    // mDNS startup off the synchronous `start()` critical path so DesktopIpc,
    // Tray, and WindowManager start immediately without waiting on LAN I/O.
    // Skip entirely while suspended (e.g. cold boot in Gateway Mode).
    if (!this.#stopping && !this.#moduleSuspended) {
      void this.#enqueueReconcile(async () => {
        await this.#bootstrapInBackground();
      });
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#started = false;
    this.#pendingShow = false;
    this.#temporaryEnabled = false;
    this.#stopAbort.abort();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#clearPairingTimer();
    this.#pairing?.closePairingWindow();
    try {
      const timeoutMs = this.#options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      if (this.#reconciling) {
        await this.#awaitBounded(
          this.#reconcileChain.catch(() => undefined),
          timeoutMs,
        );
      }
      const remainingMs = Math.max(0, deadline - Date.now());
      await this.#stopGateway(
        remainingMs > 0 ? remainingMs : Math.min(timeoutMs, 100),
      );
    } finally {
      this.#clearPairingTimer();
      this.#pairing?.flush();
      this.#localEndpoints = undefined;
      this.#cleanupWindowTheme?.();
      this.#cleanupWindowTheme = undefined;
      this.#window?.destroy();
      this.#window = undefined;
    }
  }

  show(): void {
    if (this.#stopping) return;
    if (!this.#started) {
      this.#pendingShow = true;
      return;
    }
    this.#options.onBeforeShow?.();
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.show();
      this.#window.focus();
      return;
    }
    this.#cleanupWindowTheme?.();
    this.#cleanupWindowTheme = undefined;

    const title =
      this.#ctx
        ?.get<LanguageModule>("Language")
        .t(mobileCompanionMessages.title) ?? "Mobile Companion";
    const window = new BrowserWindow({
      width: 560,
      height: 740,
      minWidth: 460,
      minHeight: 540,
      show: false,
      title,
      backgroundColor: currentShellColors().canvas,
      ...(process.platform === "darwin" ? {} : { autoHideMenuBar: true }),
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const offTheme = onShellThemeChange((colors) => {
      if (!window.isDestroyed()) {
        window.setBackgroundColor(colors.canvas);
      }
    });
    let themeDetached = false;
    const detachTheme = (): void => {
      if (themeDetached) return;
      themeDetached = true;
      offTheme();
    };
    const contents = window.webContents;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    window.once("ready-to-show", () => {
      this.#options.onBeforeShow?.();
      window.show();
      window.focus();
    });
    window.on("closed", () => {
      detachTheme();
      if (this.#window === window) {
        this.#window = undefined;
        this.#cleanupWindowTheme = undefined;
      }
    });
    this.#cleanupWindowTheme = detachTheme;
    this.#window = window;
    void window.loadURL(MOBILE_COMPANION_URL).catch(() => undefined);
  }

  async runCommand(rawCommand: unknown): Promise<MobileCompanionState> {
    const parsed = commandSchema.parse(rawCommand) as MobileCompanionCommand;
    if (this.#stopping) {
      throw new Error("Mobile Companion is stopping.");
    }
    if (!this.#started) {
      throw new Error(
        "Mobile Companion is still starting. Try again in a moment.",
      );
    }
    await this.#runCommand(parsed);
    return this.state();
  }

  /**
   * Thin on-demand pairing seam for unified onboarding: activates or releases
   * the local companion gateway strictly in memory without writing `enabled` to
   * config.json so an unpaired close, timeout, or crash never leaves a listener.
   */
  async setTemporaryPairingEnabled(
    enabled: boolean,
  ): Promise<MobileCompanionState> {
    if (this.#stopping || !this.#started) return this.state();
    const prevEffective = this.#effectivelyEnabled();
    this.#temporaryEnabled = enabled;
    const nextEffective = this.#effectivelyEnabled();
    if (
      nextEffective !== prevEffective ||
      (enabled && !this.#gateway?.running())
    ) {
      void this.#reconcileGateway();
      await this.#waitForReconcileOrStop();
    }
    if (!this.#stopping) this.#pushState();
    return this.state();
  }

  /**
   * Smoothly promotes a live temporary pairing channel into persistent enabled
   * config after a phone pairs, without restarting the active gateway.
   */
  persistEnabledWithoutRestart(): MobileCompanionState {
    if (this.#stopping || !this.#started) return this.state();
    const current = this.#config();
    this.#temporaryEnabled = false;
    if (!current.enabled) {
      this.#ctx?.config.update({
        mobileCompanion: { ...current, enabled: true },
      });
    }
    this.#pushState();
    return this.state();
  }

  state(): MobileCompanionState {
    const cfg = this.#config();
    const addresses = this.#discoverAddresses();
    const listenPort = this.#gateway?.port();
    const activePairing = this.#pairing?.getActivePairing();
    const reachableHost = this.#reachableHost(cfg, addresses);
    const reachableUrls = this.#reachableUrls(cfg, addresses, listenPort);

    let pairingState: MobileCompanionState["pairing"];
    if (activePairing && listenPort !== undefined && reachableHost) {
      const pairingUri = this.#buildPairingUri(
        activePairing.pair_secret,
        listenPort,
        cfg,
        addresses,
        reachableHost,
      );
      pairingState = {
        pairId: activePairing.pair_id,
        pin: activePairing.pin,
        pairingUri,
        qrSvg: renderQrSvg(pairingUri),
        expiresAt: activePairing.expires_at,
      };
    }

    const devices = (this.#pairing?.listDevices() ?? []).map((device) => {
      const live = this.#gateway?.activeConnectionsForDevice(device.device_id);
      return {
        deviceId: device.device_id,
        deviceName: device.device_name,
        platform: device.platform,
        ...(device.app_version ? { appVersion: device.app_version } : {}),
        createdAt: device.created_at,
        lastSeenAt: device.last_seen_at,
        sessionMode: device.session_mode,
        activeSse: (live?.sse ?? 0) > 0,
        activeConnections: live?.total ?? 0,
      };
    });

    const error =
      this.#lastErrorCode === "EADDRINUSE"
        ? (this.#ctx
            ?.get<LanguageModule>("Language")
            .t(mobileCompanionMessages.errPortInUse, {
              port: String(this.#lastErrorPort ?? cfg.port),
            }) ??
          `Port ${this.#lastErrorPort ?? cfg.port} is already in use by another app. Change Listen Port in Gateway Settings below and click Save Settings.`)
        : this.#lastError;

    const pairingInProgress = this.#pairing?.isPairingCompleting() ?? false;
    const lastPairingOutcome = this.#pairing?.lastPairingOutcome();

    return {
      running: this.#gateway?.running() ?? false,
      ...(error ? { error } : {}),
      hostId: this.#hostId,
      hostName: this.#hostName(),
      desktopVersion: this.#options.version,
      tlsFingerprint: this.#tlsMaterial?.fingerprint ?? "",
      shortFingerprint: this.#tlsMaterial?.shortFingerprint ?? "",
      addresses: {
        lan: addresses.lan,
        tailscale: addresses.tailscale,
        vpn: addresses.vpn ?? [],
      },
      reachableUrls,
      ...(listenPort !== undefined ? { listenPort } : {}),
      mdnsActive: this.#mdns?.active() ?? false,
      config: cfg,
      ...(pairingState ? { pairing: pairingState } : {}),
      ...(pairingInProgress ? { pairingInProgress: true } : {}),
      ...(lastPairingOutcome ? { lastPairingOutcome } : {}),
      devices,
    };
  }

  async #runCommand(command: MobileCompanionCommand): Promise<void> {
    switch (command.op) {
      case "config.update": {
        const current = this.#config();
        const customHost =
          command.patch.customHost === undefined
            ? current.customHost
            : command.patch.customHost === null ||
                command.patch.customHost.trim() === ""
              ? undefined
              : normalizeCustomHost(command.patch.customHost);
        const next: MobileCompanionConfig = {
          enabled: command.patch.enabled ?? current.enabled,
          port: command.patch.port ?? current.port,
          advertiseMdns: command.patch.advertiseMdns ?? current.advertiseMdns,
          tls: command.patch.tls ?? current.tls,
          ...(customHost ? { customHost } : {}),
        };
        if (command.patch.enabled !== undefined) {
          this.#temporaryEnabled = false;
        }
        this.#ctx?.config.update({ mobileCompanion: next });
        void this.#reconcileGateway();
        await this.#waitForReconcileOrStop();
        if (this.#stopping) {
          throw new Error("Mobile Companion is stopping.");
        }
        this.#pushState();
        return;
      }
      case "pairing.open": {
        if (
          this.#reconciling &&
          this.#effectivelyEnabled() &&
          !this.#gateway?.running()
        ) {
          await this.#waitForReconcileOrStop();
        }
        if (this.#stopping) {
          throw new Error("Mobile Companion is stopping.");
        }
        if (!this.#gateway?.running()) {
          throw new Error(
            this.#ctx
              ?.get<LanguageModule>("Language")
              .t(mobileCompanionMessages.errEnableBeforePairing) ??
              "Enable Mobile Companion before opening pairing.",
          );
        }
        const reachableHost = this.#reachableHost(
          this.#config(),
          this.#discoverAddresses(),
        );
        if (!reachableHost) {
          throw new Error(
            this.#ctx
              ?.get<LanguageModule>("Language")
              .t(mobileCompanionMessages.errNoReachableAddress) ??
              "No LAN or Tailscale address detected. Connect to Wi-Fi, enable Tailscale, or set a Custom Host before opening pairing.",
          );
        }
        this.#pairing?.openPairingWindow();
        return;
      }
      case "pairing.close": {
        this.#pairing?.closePairingWindow();
        return;
      }
      case "pairing.copyUri": {
        const current = this.state();
        if (!current.pairing?.pairingUri) {
          throw new Error(
            this.#ctx
              ?.get<LanguageModule>("Language")
              .t(mobileCompanionMessages.errPairingNotOpen) ??
              "Pairing is not currently open.",
          );
        }
        await clipboard.writeText(current.pairing.pairingUri);
        return;
      }
      case "device.revoke": {
        this.#pairing?.revokeDevice(command.deviceId);
        return;
      }
      case "device.revokeAll": {
        this.#pairing?.revokeAllDevices();
        return;
      }
    }
  }

  #enqueueReconcile(task: () => Promise<void>): Promise<void> {
    this.#reconciling = true;
    const run = this.#reconcileChain
      .catch(() => undefined)
      .then(async () => {
        if (this.#stopping) return;
        await task();
      })
      .finally(() => {
        if (this.#reconcileChain === run) {
          this.#reconciling = false;
        }
      });
    this.#reconcileChain = run;
    return run;
  }

  async #bootstrapInBackground(): Promise<void> {
    if (this.#stopping) return;
    await this.#refreshLocalEndpoints();
    if (this.#stopping) return;
    if (!this.#effectivelyEnabled()) return;
    await this.#startGateway();
    if (!this.#stopping) {
      this.#pushState();
    }
  }

  async #waitForReconcileOrStop(): Promise<void> {
    if (this.#stopping) return;
    const signal = this.#stopAbort.signal;
    if (signal.aborted) return;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        this.#reconcileChain.catch(() => undefined),
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async #awaitBounded(task: Promise<void>, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        task.then(() => "done" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (outcome === "timeout") {
        this.#ctx?.log.warn("companion.stop_timeout", {
          timeout_ms: timeoutMs,
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #effectivelyEnabled(): boolean {
    return (
      (this.#config().enabled || this.#temporaryEnabled) &&
      !this.#airgapSuspended &&
      !this.#moduleSuspended
    );
  }

  setAirgapSuspended(suspended: boolean): Promise<void> {
    if (this.#airgapSuspended === suspended) return Promise.resolve();
    this.#airgapSuspended = suspended;
    return this.#reconcileGateway().finally(() => {
      this.#pushState();
    });
  }

  setModuleSuspended(suspended: boolean): Promise<void> {
    if (this.#moduleSuspended === suspended) return Promise.resolve();
    const previous = this.#moduleSuspended;
    this.#moduleSuspended = suspended;
    const run = !suspended
      ? this.#enqueueReconcile(async () => {
          await this.#bootstrapInBackground();
        })
      : this.#reconcileGateway();
    return run
      .catch((error) => {
        this.#moduleSuspended = previous;
        throw error;
      })
      .finally(() => {
        this.#pushState();
      });
  }

  isRunning(): boolean {
    return this.#gateway !== undefined;
  }

  async refreshManualVirtualNetHosts(): Promise<void> {
    if (this.#stopping || !this.#started) return;
    await this.#enqueueReconcile(async () => {
      if (this.#stopping) return;
      this.#gateway?.invalidateAddressCache();
      const cfg = this.#config();
      if (
        cfg.tls &&
        (this.#tlsMaterial !== undefined || this.#effectivelyEnabled())
      ) {
        const manualHosts = this.#manualVirtualNetHosts();
        const extraIpAddresses = manualHosts.filter(
          (host) => net.isIP(host) > 0,
        );
        const extraDnsNames = [
          ...this.#tailscaleDnsNames,
          ...manualHosts.filter((host) => net.isIP(host) === 0),
        ];
        const prevCertPem = this.#tlsMaterial?.certPem;
        try {
          const updated = ensureTlsMaterial(this.#companionDir, {
            hostname: os.hostname(),
            ...(cfg.customHost ? { customHost: cfg.customHost } : {}),
            ...(extraDnsNames.length > 0 ? { extraDnsNames } : {}),
            ...(extraIpAddresses.length > 0 ? { extraIpAddresses } : {}),
          });
          this.#tlsMaterial = updated;
          if (
            this.#effectivelyEnabled() &&
            (updated.certPem !== prevCertPem || !this.#gateway?.running())
          ) {
            await this.#stopGateway();
            if (!this.#stopping) {
              await this.#startGateway();
            }
          }
        } catch (error) {
          this.#ctx?.log.warn("companion.tls_refresh_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!this.#stopping) {
        this.#updateMdnsAnnouncement();
        this.#pushState();
      }
    });
  }

  #reconcileGateway(): Promise<void> {
    return this.#enqueueReconcile(async () => {
      if (!this.#effectivelyEnabled()) {
        this.#pairing?.closePairingWindow();
        await this.#stopGateway();
        this.#lastError = undefined;
        this.#lastErrorCode = undefined;
        this.#lastErrorPort = undefined;
        return;
      }
      await this.#stopGateway();
      if (this.#stopping) return;
      await this.#startGateway();
    });
  }

  async #startGateway(): Promise<void> {
    if (this.#stopping) return;
    const cfg = this.#config();
    this.#lastError = undefined;
    this.#lastErrorCode = undefined;
    this.#lastErrorPort = undefined;
    if (this.#discoverAddresses().tailscale.length > 0) {
      void probeTailscaleStatus({
        discover: () => this.#discoverAddresses(),
      })
        .then((status) => {
          if (this.#stopping) return;
          const dns = status.dnsName?.trim().toLowerCase().replace(/\.$/u, "");
          if (dns && !this.#tailscaleDnsNames.includes(dns)) {
            this.#tailscaleDnsNames = [dns];
          }
        })
        .catch(() => undefined);
    }

    if (cfg.tls) {
      const manualHosts = this.#manualVirtualNetHosts();
      const extraIpAddresses = manualHosts.filter((host) => net.isIP(host) > 0);
      const extraDnsNames = [
        ...this.#tailscaleDnsNames,
        ...manualHosts.filter((host) => net.isIP(host) === 0),
      ];
      try {
        this.#tlsMaterial = ensureTlsMaterial(this.#companionDir, {
          hostname: os.hostname(),
          ...(cfg.customHost ? { customHost: cfg.customHost } : {}),
          ...(extraDnsNames.length > 0 ? { extraDnsNames } : {}),
          ...(extraIpAddresses.length > 0 ? { extraIpAddresses } : {}),
        });
      } catch (error) {
        this.#lastError =
          error instanceof Error ? error.message : String(error);
        this.#ctx?.log.warn("companion.start_failed", {
          port: cfg.port,
          error: this.#lastError,
        });
        return;
      }
    }

    const gatewayOptions: CompanionGatewayOptions = {
      ...(this.#options.bindHost ? { bindHost: this.#options.bindHost } : {}),
      port: cfg.port,
      tls: cfg.tls,
      ...(this.#tlsMaterial && cfg.tls
        ? { tlsMaterial: this.#tlsMaterial }
        : {}),
      pairing: this.#pairing!,
      hostId: this.#hostId,
      getHostName: () => this.#hostName(),
      desktopVersion: this.#options.version,
      ...(cfg.customHost ? { customHost: cfg.customHost } : {}),
      getAddresses: () => this.#discoverAddresses(),
      getTailscaleDnsNames: () => this.#tailscaleDnsNames,
      getManualVirtualNetHosts: () => this.#manualVirtualNetHosts(),
      getTeamHubBaseUrl: () => this.#teamHubBaseUrl(),
      getDocumentRuntimeUrl: () => this.#documentRuntimeUrl(),
      getStatusSnapshot: () => this.#runtimeStatusSnapshot(),
      ...(this.#options.herdrCoreBridge
        ? {
            getHerdrCoreBridge: () => {
              try {
                return this.#options.herdrCoreBridge?.bridge();
              } catch {
                return undefined;
              }
            },
          }
        : {}),
      onConnectionsChanged: () => this.#pushState(),
      log: this.#ctx?.log,
    };

    const gateway = this.#options.gatewayFactory
      ? this.#options.gatewayFactory(gatewayOptions)
      : new CompanionGateway(gatewayOptions);

    this.#pendingGateway = gateway;
    try {
      await gateway.start();
      if (this.#pendingGateway === gateway) this.#pendingGateway = undefined;
      if (this.#stopping) {
        await gateway.stop().catch(() => undefined);
        return;
      }
      this.#gateway = gateway;
    } catch (error) {
      if (this.#pendingGateway === gateway) this.#pendingGateway = undefined;
      if (this.#stopping) return;
      this.#lastError = error instanceof Error ? error.message : String(error);
      const errno =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (errno === "EADDRINUSE") {
        this.#lastErrorCode = "EADDRINUSE";
        this.#lastErrorPort = cfg.port;
      }
      this.#ctx?.log.warn("companion.start_failed", {
        port: cfg.port,
        ...(errno === "EADDRINUSE" ? { code: "EADDRINUSE" } : {}),
        error: this.#lastError,
      });
      return;
    }

    if (cfg.advertiseMdns && !this.#stopping) {
      const mdns = this.#options.mdnsFactory
        ? this.#options.mdnsFactory(this.#ctx?.log)
        : new MdnsResponder({ log: this.#ctx?.log });
      this.#mdns = mdns;
      const announcement = this.#buildMdnsAnnouncement();
      if (announcement) {
        try {
          await mdns.start(announcement);
          if (this.#stopping) {
            if (this.#mdns === mdns) this.#mdns = undefined;
            await mdns.stop().catch(() => undefined);
          }
        } catch (error) {
          if (this.#mdns === mdns) this.#mdns = undefined;
          if (!this.#stopping) {
            this.#ctx?.log.warn("companion.mdns_start_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
  }

  async #stopGateway(
    timeoutMs: number = this.#options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
  ): Promise<void> {
    const mdns = this.#mdns;
    this.#mdns = undefined;
    const gw = this.#gateway;
    this.#gateway = undefined;
    const pendingGw = this.#pendingGateway;
    this.#pendingGateway = undefined;
    const gateways = new Set<CompanionGateway>();
    if (gw) gateways.add(gw);
    if (pendingGw) gateways.add(pendingGw);
    const tasks: Promise<void>[] = [];
    if (mdns) {
      tasks.push(
        Promise.resolve()
          .then(() => mdns.stop())
          .catch((error: unknown) => {
            this.#ctx?.log.warn("companion.mdns_stop_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }),
      );
    }
    for (const activeGateway of gateways) {
      tasks.push(
        Promise.resolve()
          .then(() => activeGateway.stop())
          .catch((error: unknown) => {
            this.#ctx?.log.warn("companion.gateway_stop_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }),
      );
    }
    if (tasks.length === 0) return;
    await this.#awaitBounded(
      Promise.all(tasks).then(() => undefined),
      timeoutMs,
    );
  }

  #manualVirtualNetHosts(): readonly string[] {
    return this.#ctx?.config.get().companion?.manualVirtualNetHosts ?? [];
  }

  #discoverAddresses(): DiscoveredAddresses {
    const base = this.#options.discoverAddresses
      ? this.#options.discoverAddresses()
      : discoverAddresses();
    const manualHosts = this.#manualVirtualNetHosts();
    if (manualHosts.length === 0) {
      return {
        ...base,
        vpn: base.vpn ?? [],
      };
    }
    const merged = mergeManualVirtualNetHosts(
      {
        lan: base.lan,
        tailscale: base.tailscale,
        vpn: base.vpn ?? [],
      },
      manualHosts,
    );
    const mergedIps = [...merged.tailscale, ...merged.vpn].filter(
      (host) => net.isIP(host) > 0,
    );
    return {
      lan: merged.lan,
      ...(base.lanCidrs ? { lanCidrs: base.lanCidrs } : {}),
      tailscale: merged.tailscale,
      autoTailscale: base.autoTailscale ?? base.tailscale,
      vpn: merged.vpn,
      autoVpn: base.autoVpn ?? base.vpn ?? [],
      ...(base.vpnCidrs ? { vpnCidrs: base.vpnCidrs } : {}),
      allIps: Array.from(new Set([...base.allIps, ...mergedIps])),
    };
  }

  #listenerFamily(): ListenerAddressFamily {
    return (
      this.#gateway?.listenFamily?.() ??
      resolveListenerAddressFamily(this.#options.bindHost)
    );
  }

  #reachableHost(
    cfg: MobileCompanionConfigState,
    addresses: DiscoveredAddresses,
  ): string | undefined {
    const listenerFamily = this.#listenerFamily();
    const candidates = [
      ...(cfg.customHost ? [cfg.customHost] : []),
      ...addresses.lan,
      ...addresses.tailscale,
      ...(addresses.vpn ?? []),
    ];
    return candidates.find(
      (host) =>
        Boolean(host) &&
        isHostCompatibleWithListenerFamily(host, listenerFamily),
    );
  }

  #reachableUrls(
    cfg: MobileCompanionConfigState,
    addresses: DiscoveredAddresses,
    listenPort: number | undefined,
  ): readonly string[] {
    const port = listenPort ?? cfg.port;
    const scheme = cfg.tls ? "https" : "http";
    const listenerFamily = this.#listenerFamily();
    const hosts = [
      ...(cfg.customHost ? [cfg.customHost] : []),
      ...addresses.lan,
      ...addresses.tailscale,
      ...(addresses.vpn ?? []),
    ];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const host of hosts) {
      if (
        !host ||
        seen.has(host) ||
        !isHostCompatibleWithListenerFamily(host, listenerFamily)
      ) {
        continue;
      }
      seen.add(host);
      urls.push(`${scheme}://${formatHostForUrl(host)}:${port}`);
    }
    return urls;
  }

  #buildMdnsAnnouncement() {
    const port = this.#gateway?.port();
    if (port === undefined) return undefined;
    const cfg = this.#config();
    const addresses = this.#discoverAddresses();
    return {
      hostId: this.#hostId,
      hostName: this.#hostName(),
      port,
      tls: cfg.tls,
      tlsFingerprint: cfg.tls ? (this.#tlsMaterial?.fingerprint ?? "") : "",
      pairingOpen: this.#pairing?.isPairingOpen() ?? false,
      addresses: addresses.lan.length > 0 ? addresses.lan : ["127.0.0.1"],
    };
  }

  #updateMdnsAnnouncement(): void {
    const announcement = this.#buildMdnsAnnouncement();
    if (announcement && this.#mdns?.active()) {
      this.#mdns.update(announcement);
    }
  }

  #buildPairingUri(
    code: string,
    port: number,
    cfg: MobileCompanionConfigState,
    addresses: DiscoveredAddresses,
    host: string,
  ): string {
    const listenerFamily = this.#listenerFamily();
    const tailscale = addresses.tailscale.find(
      (candidate) =>
        candidate !== host &&
        isHostCompatibleWithListenerFamily(candidate, listenerFamily),
    );
    return buildPairingUri({
      host,
      port,
      tls: cfg.tls,
      fingerprint: cfg.tls ? (this.#tlsMaterial?.fingerprint ?? "") : "",
      code,
      name: this.#hostName(),
      ...(tailscale ? { tailscale } : {}),
    });
  }

  #config(): MobileCompanionConfigState {
    const stored = this.#ctx?.config.get().mobileCompanion;
    return {
      enabled: stored?.enabled ?? DEFAULT_COMPANION_CONFIG.enabled,
      port: stored?.port ?? DEFAULT_COMPANION_CONFIG.port,
      advertiseMdns:
        stored?.advertiseMdns ?? DEFAULT_COMPANION_CONFIG.advertiseMdns,
      tls: stored?.tls ?? DEFAULT_COMPANION_CONFIG.tls,
      ...(stored?.customHost ? { customHost: stored.customHost } : {}),
    };
  }

  #hostName(): string {
    return (
      this.#ctx?.config.get().displayName ||
      this.#options.defaultHostName ||
      os.hostname()
    );
  }

  #localServer(): LocalServerModule | undefined {
    if (this.#options.localServer) return this.#options.localServer;
    try {
      return this.#ctx?.get<LocalServerModule>("LocalServer");
    } catch {
      return undefined;
    }
  }

  #daemon(): ComputerDaemonModule | undefined {
    if (this.#options.daemon) return this.#options.daemon;
    try {
      return this.#ctx?.get<ComputerDaemonModule>("ComputerDaemon");
    } catch {
      return undefined;
    }
  }

  #power(): PowerGuardModule | undefined {
    if (this.#options.power) return this.#options.power;
    try {
      return this.#ctx?.get<PowerGuardModule>("PowerGuard");
    } catch {
      return undefined;
    }
  }

  async #refreshLocalEndpoints(): Promise<void> {
    const local = this.#localServer();
    if (!local) {
      this.#localEndpoints = undefined;
      return;
    }
    try {
      const home = local.status().location.path;
      const instance = await loadInstance({ name: LOCAL_INSTANCE, home });
      if (this.#stopping) return;
      const ports = instance?.source?.ports;
      if (instance && ports) {
        this.#localEndpoints = {
          origin: instance.origin,
          root: instance.root,
          teamhubUrl: `http://127.0.0.1:${ports.teamhub}`,
          documentRuntimeUrl: `http://127.0.0.1:${ports.document}`,
        };
      } else {
        this.#localEndpoints = undefined;
      }
    } catch {
      this.#localEndpoints = undefined;
    }
  }

  #usingLocalServer(): boolean {
    const endpoints = this.#localEndpoints;
    if (!endpoints) return false;
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (!serverUrl) return true;
    return sameOrigin(endpoints.origin, serverUrl);
  }

  #teamHubBaseUrl(): string | undefined {
    if (this.#usingLocalServer() && this.#localEndpoints) {
      return this.#localEndpoints.teamhubUrl;
    }
    return this.#ctx?.config.get().serverUrl;
  }

  #documentRuntimeUrl(): string | undefined {
    if (this.#usingLocalServer() && this.#localEndpoints) {
      return this.#localEndpoints.documentRuntimeUrl;
    }
    return this.#ctx?.config.get().serverUrl;
  }

  async #mintDeviceSession(): Promise<MintedDeviceSession | undefined> {
    await this.#refreshLocalEndpoints();
    const local = this.#localServer();
    const endpoints = this.#localEndpoints;

    if (local && endpoints && this.#usingLocalServer()) {
      try {
        const account = await local.account();
        const identity = await readLocalIdentity({ root: endpoints.root });
        await proveLocalServer(
          { origin: endpoints.origin, ...identity },
          this.#fetcher,
        );
        const dedicated = await loginForDedicatedSession(
          endpoints.teamhubUrl,
          account.email,
          account.password,
          this.#fetcher,
        );
        if (dedicated) return dedicated;
        this.#ctx?.log.warn("companion.local_dedicated_login_failed", {
          reason: "missing_session_cookie",
        });
      } catch (error) {
        this.#ctx?.log.warn("companion.local_identity_or_login_failed", {
          error: String(error),
        });
      }
      // Fail closed in local-server mode: never delegate the Desktop web
      // session cookie when local identity proof or dedicated login fails.
      return undefined;
    }

    // Delegated session fallback is reserved strictly for explicit remote-server mode.
    const serverUrl = this.#ctx?.config.get().serverUrl;
    if (!serverUrl) return undefined;
    const cookieHeader = await this.#options.sessionCookie(serverUrl);
    const value = extractSessionFromCookieHeader(cookieHeader);
    if (!value) return undefined;
    return {
      sessionCookie: value,
      sessionMode: "delegated",
      ...(this.#ctx?.config.get().tenantId
        ? { tenantId: this.#ctx.config.get().tenantId }
        : {}),
    };
  }

  #runtimeStatusSnapshot(): CompanionRuntimeStatusSnapshot {
    const config = this.#ctx?.config.get();
    const daemon = this.#daemon();
    const power = this.#power();
    const local = this.#localServer()?.status();
    const serverUrl = config?.serverUrl;
    const serverUrlMode = !serverUrl
      ? "unconfigured"
      : this.#usingLocalServer() || isLoopbackUrl(serverUrl)
        ? "local"
        : "remote";

    return {
      computer_id: config?.computerId ?? null,
      daemon_connection: daemon?.connection() ?? "disconnected",
      runtime_state: daemon?.state() ?? "stopped",
      active_operations: daemon?.running() ?? 0,
      prevent_sleep: power?.alwaysOn() ?? config?.preventSleep ?? false,
      local_server_phase: local?.phase ?? "idle",
      local_models_degraded: Boolean(local?.localModelsDegraded),
      server_url_mode: serverUrlMode,
    };
  }

  #syncPairingTimer(): void {
    this.#clearPairingTimer();
    const active = this.#pairing?.getActivePairing();
    if (!active) return;
    const delay = Math.max(50, active.expires_at - Date.now() + 25);
    this.#pairingExpiryTimer = setTimeout(() => {
      this.#pairingExpiryTimer = undefined;
      // Calling getActivePairing() triggers expiry cleanup & notifications.
      this.#pairing?.getActivePairing();
      this.#updateMdnsAnnouncement();
      this.#pushState();
    }, delay);
    this.#pairingExpiryTimer.unref();
  }

  #clearPairingTimer(): void {
    if (this.#pairingExpiryTimer) {
      clearTimeout(this.#pairingExpiryTimer);
      this.#pairingExpiryTimer = undefined;
    }
  }

  #pushState(): void {
    const contents = this.#window?.webContents;
    if (contents && !contents.isDestroyed()) {
      contents.send(MOBILE_COMPANION_IPC.stateEvent, this.state());
    }
    this.#ctx?.bus.emit("mobile-companion.changed");
  }

  #session(): Session {
    return attachAirgapSessionGuard(session.fromPartition(PARTITION));
  }

  #serve(request: Request): Response {
    if (new URL(request.url).host !== "mobile-companion") {
      return new Response(null, { status: 404 });
    }
    const language =
      this.#ctx?.get<LanguageModule>("Language").current() ?? "en";
    const page = localizePage(
      mobileCompanionHtml,
      messagesHtml,
      mobileCompanionMessages,
      language,
    );
    return new Response(page, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}
