import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { translator } from "../i18n/language.js";
import {
  createAirgapDisableConfirmer,
  resolveTeamHubLocalControlToken,
} from "./airgap-bootstrap.js";
import { AirgapController } from "./airgap-controller.js";
import {
  applyAirgapChildEnv,
  attachAirgapSessionGuard,
  checkDesktopSessionUrl,
  guardDesktopFetch,
  isDesktopAirgapEnabled,
  resetDesktopAirgapBlockedCount,
  resolveInitialDesktopAirgapState,
  setDesktopAirgapEnabledFlag,
} from "./airgap-guard.js";
import { ConfigStore } from "./config.js";
import { CoreModulesController } from "./core-modules-controller.js";
import { uploadDiagnostics } from "./diagnostics-upload.js";
import type { Logger } from "./log.js";
import { EventBus, type ModuleContext } from "./modules.js";
import { desktopActivity, observeDesktop } from "./network-activity.js";
import { NETWORK_ACTIVITY_NAVIGATE_PATH, trayMenu } from "./tray-menu.js";

const silentLog: Logger = {
  info() {},
  warn() {},
  error() {},
};

function makeContext(tmpDir: string): ModuleContext {
  const config = new ConfigStore(path.join(tmpDir, "config.json"));
  const bus = new EventBus();
  return {
    config,
    bus,
    log: silentLog,
    get() {
      throw new Error("Module not registered in isolated test context");
    },
  };
}

describe("Desktop AirgapController & CoreModulesController", () => {
  afterEach(() => {
    setDesktopAirgapEnabledFlag(false);
    resetDesktopAirgapBlockedCount();
    desktopActivity(true);
  });

  it("enforces zero-byte session/fetch blocking, fans out to services, reports unreachable honestly, and protects deep-link disarm", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-desktop-ag-"));
    try {
      const ctx = makeContext(tmpDir);
      let mobileSuspended = false;
      let meshSuspended = false;
      let daemonAck = true;
      const navigated: string[] = [];
      let shown = 0;
      let confirmAnswer = false;

      const fetchStub = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              enabled: true,
              blocked_count: 1,
              enforcement: { teamhub: "active", node_services: "active" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );

      const controller = new AirgapController({
        homeDir: tmpDir,
        env: {},
        fetchImpl: fetchStub,
        confirmDisable: async () => confirmAnswer,
        resolveServerUrl: () => "http://127.0.0.1:4318",
        resolveDaemon: () => ({
          async setAirgap() {
            return { acked: daemonAck, blockedCount: daemonAck ? 2 : 0 };
          },
        }),
        resolveMobileCompanion: () => ({
          async setAirgapSuspended(s) {
            mobileSuspended = s;
          },
        }),
        resolveTailscaleMesh: () => ({
          async setAirgapSuspended(s) {
            meshSuspended = s;
          },
        }),
        resolveWindow: () => ({
          show() {
            shown += 1;
          },
          navigate(targetPath) {
            navigated.push(targetPath);
          },
        }),
      });

      await controller.start(ctx);
      expect(controller.isEnabled()).toBe(false);

      // 1. Enable Air-Gapped Mode -> persists state file, suspends LAN gateways, fans out.
      const onState = await controller.setEnabled(true, "renderer");
      expect(onState.enabled).toBe(true);
      expect(mobileSuspended).toBe(true);
      expect(meshSuspended).toBe(true);
      expect(onState.enforcement).toEqual({
        desktop: "active",
        daemon: "active",
        teamhub: "active",
        nodeServices: "active",
      });
      expect(
        JSON.parse(
          fs.readFileSync(path.join(tmpDir, "airgap-state.json"), "utf8"),
        ),
      ).toMatchObject({ version: 1, enabled: true, source: "renderer" });

      // 2. Session & fetch guards block external URLs with 0 bytes and record blocked_by_airgap.
      expect(checkDesktopSessionUrl("https://api.github.com/releases")).toBe(
        false,
      );
      expect(checkDesktopSessionUrl("app://shell/index.html")).toBe(true);
      expect(checkDesktopSessionUrl("http://127.0.0.1:4318/v0/health")).toBe(
        true,
      );

      let underlyingCalls = 0;
      const guardedFetch = observeDesktop(
        guardDesktopFetch(async () => {
          underlyingCalls += 1;
          return new Response("should not happen");
        }, "update"),
        "update",
      );
      await expect(
        guardedFetch("https://releases.heylinger.com/latest.json"),
      ).rejects.toThrow(/Air-Gapped Mode/i);
      expect(underlyingCalls).toBe(0);

      const events = desktopActivity(false);
      expect(
        events.some(
          (ev) =>
            ev.reason === "blocked_by_airgap" &&
            ev.sent === 0 &&
            ev.received === 0,
        ),
      ).toBe(true);

      // 3. Child env sanitizer strips ambient proxies and injects LINGER_AIRGAP_MODE=1.
      const sanitized = applyAirgapChildEnv(
        {
          HTTPS_PROXY: "http://127.0.0.1:7890",
          HTTP_PROXY: "http://127.0.0.1:7890",
          LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
          PATH: "/usr/bin",
        },
        true,
      );
      expect(sanitized.HTTPS_PROXY).toBeUndefined();
      expect(sanitized.HTTP_PROXY).toBeUndefined();
      expect(sanitized.LINGER_SYSTEM_HTTPS_PROXY).toBeUndefined();
      expect(sanitized.LINGER_AIRGAP_MODE).toBe("1");
      expect(sanitized.NO_PROXY).toBe("*");

      // 4. Deep link `status` opens Network Activity; `off` refuses silent disarm!
      const statusLink = await controller.handleAirgapDeepLink("status");
      expect(statusLink).toEqual({ ok: true, enabled: true });
      expect(navigated).toContain(NETWORK_ACTIVITY_NAVIGATE_PATH);

      confirmAnswer = false;
      const declinedOff = await controller.handleAirgapDeepLink("off");
      expect(declinedOff).toEqual({
        ok: true,
        enabled: true,
        confirmed: false,
      });
      expect(controller.isEnabled()).toBe(true);
      expect(shown).toBeGreaterThanOrEqual(2);

      // 5. Honest `unreachable` reporting when Daemon fails to ACK.
      daemonAck = false;
      confirmAnswer = true;
      const offAfterConfirm = await controller.handleAirgapDeepLink("off");
      expect(offAfterConfirm).toEqual({
        ok: true,
        enabled: false,
        confirmed: true,
      });
      expect(controller.getState().enforcement.daemon).toBe("unreachable");
      expect(mobileSuspended).toBe(false);
      expect(meshSuspended).toBe(false);

      await controller.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loads fail-closed initial enabled state from <LINGER_HOME>/airgap-state.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-desktop-fc-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, "airgap-state.json"),
        JSON.stringify({ version: 1, enabled: true, source: "cli" }),
      );
      const ctx = makeContext(tmpDir);
      const controller = new AirgapController({
        homeDir: tmpDir,
        env: {},
      });
      await controller.start(ctx);
      expect(controller.isEnabled()).toBe(true);
      expect(isDesktopAirgapEnabled()).toBe(true);
      await controller.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not crash when the Airgap state watcher emits an OS error", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-desktop-watch-"),
    );
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      unref: vi.fn(),
    }) as unknown as fs.FSWatcher;
    const watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher);
    try {
      const controller = new AirgapController({ homeDir: tmpDir, env: {} });
      await controller.start(makeContext(tmpDir));

      expect(() =>
        fakeWatcher.emit("error", new Error("EMFILE")),
      ).not.toThrow();
      expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
      await controller.stop();
    } finally {
      watchSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tears down and restores Core Modules lifecycles, exposes item:112 bundle hook, and filters tray items", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-desktop-cm-"));
    try {
      const ctx = makeContext(tmpDir);
      let hudSuspended = false;
      let shortcutsSuspended = false;
      let quickNoteSuspended = false;
      let herdrSuspended = false;
      let mobileSuspended = false;
      let meshSuspended = false;
      let imessageSuspended = false;
      let voiceClosed = 0;
      const daemonModules: Array<{ id: string; enabled: boolean }> = [];
      const syncedDisabled: string[][] = [];

      const controller = new CoreModulesController({
        resolveServerUrl: () => "http://127.0.0.1:4318",
        fetchImpl: async (_url, init) => {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const body = JSON.parse(rawBody) as {
            disabled_ids?: string[];
          };
          syncedDisabled.push(body.disabled_ids ?? []);
          return new Response(JSON.stringify({ disabled_ids: [] }), {
            status: 200,
          });
        },
        resolveTargets: () => ({
          hudIsland: {
            setModuleSuspended(s) {
              hudSuspended = s;
            },
            isEnabled: () => !hudSuspended,
          },
          globalShortcut: {
            setModuleSuspended(s) {
              shortcutsSuspended = s;
            },
            isModuleSuspended: () => shortcutsSuspended,
          },
          quickNote: {
            setModuleSuspended(s) {
              quickNoteSuspended = s;
            },
          },
          herdrCore: {
            async setModuleSuspended(s) {
              herdrSuspended = s;
            },
            isRunning: () => !herdrSuspended,
          },
          mobileCompanion: {
            async setModuleSuspended(s) {
              mobileSuspended = s;
            },
            isRunning: () => !mobileSuspended,
          },
          tailscaleMesh: {
            async setModuleSuspended(s) {
              meshSuspended = s;
            },
            isRunning: () => !meshSuspended,
          },
          imessage: {
            setModuleSuspended(s) {
              imessageSuspended = s;
            },
            isRunning: () => !imessageSuspended,
          },
          daemon: {
            async setRuntimeModule(id, enabled) {
              daemonModules.push({ id, enabled });
              return true;
            },
          },
          windowManager: {
            closeFloatingVoiceWindow() {
              voiceClosed += 1;
            },
            hasVoiceWindow: () => false,
          },
        }),
      });

      await controller.start(ctx);

      // Register reserved item:112 bundle provider hook.
      const unregister = controller.registerAvailabilityProvider(
        "voice-pack",
        () => "not_installed",
      );
      expect(controller.getState().statuses["voice-transcription"]).toBe(
        "not_installed",
      );
      unregister();

      // Disable real desktop/runtime modules and verify real teardown.
      await controller.setEnabled("hud-island", false);
      await controller.setEnabled("quick-capture", false);
      await controller.setEnabled("terminal-workspace", false);
      await controller.setEnabled("computer-automation", false);
      await controller.setEnabled("companion-mesh", false);
      await controller.setEnabled("external-connectors", false);
      await controller.setEnabled("voice-transcription", false);

      expect(hudSuspended).toBe(true);
      expect(shortcutsSuspended).toBe(true);
      expect(quickNoteSuspended).toBe(true);
      expect(herdrSuspended).toBe(true);
      expect(mobileSuspended).toBe(true);
      expect(meshSuspended).toBe(true);
      expect(imessageSuspended).toBe(true);
      expect(voiceClosed).toBe(1);
      expect(daemonModules).toContainEqual({
        id: "computer-automation",
        enabled: false,
      });
      expect(syncedDisabled.at(-1)).toContain("external-connectors");

      // Tray menu reflects Air-Gapped Mode + hides disabled Core Modules cleanly.
      const t = translator("en");
      const items = trayMenu(
        {
          status: { tone: "online", label: "Online · Idle", running: 0 },
          preventSleep: false,
          enrolled: true,
          platform: "darwin",
          airgapEnabled: true,
          airgapBlockedCount: 3,
          disabledCoreModules: controller.getDisabledIds(),
        },
        t,
      );
      const flattenTray = (
        list: ReturnType<typeof trayMenu>,
      ): ReturnType<typeof trayMenu> =>
        list.flatMap((entry) =>
          entry.kind === "submenu"
            ? [
                entry,
                ...flattenTray(entry.items as ReturnType<typeof trayMenu>),
              ]
            : [entry],
        );
      const allItems = flattenTray(items);
      const labels = allItems
        .filter((i) => i.kind !== "separator")
        .map((i) => i.label);
      expect(labels).not.toContain("Quick Ask");
      expect(labels).not.toContain("New Note");
      expect(labels).not.toContain("Dynamic Island HUD");
      expect(labels).not.toContain("Terminal Workspace");
      const safetySub = items.find(
        (i) => i.kind === "submenu" && i.label === "Safety & Modes",
      );
      expect(safetySub).toMatchObject({
        icon: "airgap",
        sublabel: "Hard-locked · 3 outbound attempts blocked",
      });
      const airgapItem = allItems.find(
        (i) => i.kind === "action" && i.action === "toggle-airgap",
      );
      expect(airgapItem).toMatchObject({
        checked: true,
        sublabel: "Hard-locked · 3 outbound attempts blocked",
      });

      // Reset to defaults restores every runtime module.
      const resetState = await controller.resetDefaults();
      expect(resetState.disabledIds).toEqual([]);
      expect(hudSuspended).toBe(false);
      expect(shortcutsSuspended).toBe(false);
      expect(quickNoteSuspended).toBe(false);
      expect(herdrSuspended).toBe(false);
      expect(mobileSuspended).toBe(false);
      expect(meshSuspended).toBe(false);
      expect(imessageSuspended).toBe(false);

      await controller.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("sends derived Bearer auth to TeamHub, reports unreachable honestly, suspends iMessage, and respects CLI unlock / corrupt fail-closed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-desktop-p0-"));
    try {
      const secretsDir = path.join(tmpDir, "instances", "local");
      fs.mkdirSync(secretsDir, { recursive: true });
      fs.writeFileSync(
        path.join(secretsDir, "secrets.env"),
        'LINGER_SECRET_SEED="0123456789abcdef0123456789abcdef0123456789abcdef"\n',
      );
      const token = resolveTeamHubLocalControlToken(tmpDir, {});
      expect(token).toBeTruthy();

      // P1-1: Explicit CLI unlock (enabled: false) in airgap-state.json wins over stale config.json.
      const stateFile = path.join(tmpDir, "airgap-state.json");
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: false, source: "cli" }),
      );
      const cliUnlocked = resolveInitialDesktopAirgapState(
        tmpDir,
        {},
        { enabled: true, source: "desktop" },
      );
      expect(cliUnlocked.enabled).toBe(false);

      // P1-1: Corrupt airgap-state.json fails CLOSED (enabled: true).
      fs.writeFileSync(stateFile, "{truncated-json");
      const corrupt = resolveInitialDesktopAirgapState(
        tmpDir,
        {},
        { enabled: false, source: "default" },
      );
      expect(corrupt.enabled).toBe(true);

      // P0-1 + P0-8 + P1-3: Startup fan-out attaches Bearer token, suspends iMessage,
      // and honestly marks missing Daemon as "unreachable" instead of "active".
      const ctx = makeContext(tmpDir);
      let imessageSuspended = false;
      const authHeaders: string[] = [];
      const controller = new AirgapController({
        homeDir: tmpDir,
        env: {},
        resolveServerUrl: () => "http://127.0.0.1:4318",
        resolveAuthToken: () => token,
        resolveDaemon: () => undefined,
        resolveIMessage: () => ({
          setAirgapSuspended(s) {
            imessageSuspended = s;
          },
        }),
        fetchImpl: async (_url, init) => {
          const headers = init?.headers as Record<string, string> | undefined;
          if (headers?.Authorization) {
            authHeaders.push(headers.Authorization);
          }
          return new Response(
            JSON.stringify({
              enabled: true,
              blocked_count: 0,
              enforcement: { teamhub: "active", node_services: "active" },
            }),
            { status: 200 },
          );
        },
      });
      await controller.start(ctx);
      expect(imessageSuspended).toBe(true);
      expect(authHeaders).toContain(`Bearer ${token}`);
      expect(controller.getState().enforcement.daemon).toBe("unreachable");
      expect(controller.getState().enforcement.teamhub).toBe("active");

      // P0-3: Session guard blocks off-device URLs idempotently; diagnostics upload fails closed.
      let listener:
        | ((d: { url: string }, cb: (r: { cancel?: boolean }) => void) => void)
        | undefined;
      const fakeSession = {
        webRequest: {
          onBeforeRequest: vi.fn((fn) => {
            listener = fn ?? undefined;
          }),
        },
      };
      attachAirgapSessionGuard(fakeSession);
      attachAirgapSessionGuard(fakeSession);
      expect(fakeSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
      let cancelled = false;
      listener?.({ url: "https://example.com/leak" }, (r) => {
        cancelled = r.cancel === true;
      });
      expect(cancelled).toBe(true);

      await expect(
        uploadDiagnostics({
          endpoint: "https://diagnostics.example.com/upload",
          file: stateFile,
          bytes: 16,
          client: { version: "1.0.0", platform: "darwin" },
        }),
      ).rejects.toThrow(/Air-Gapped Mode/i);

      // P0-1: CoreModulesController surfaces TeamHub HTTP error honestly.
      const cm = new CoreModulesController({
        resolveServerUrl: () => "http://127.0.0.1:4318",
        resolveAuthToken: () => token,
        fetchImpl: async () => new Response("unauthorized", { status: 401 }),
        resolveTargets: () => ({}),
      });
      await cm.start(ctx);
      const cmState = await cm.setEnabled("room-deck", false);
      expect(cmState.syncError).toBe("teamhub_http_401");

      // P2-2: Disable confirmer uses Desktop translator for localized labels.
      const enTitle = translator("en");
      const zhTitle = translator("zh-CN");
      let shownTitleEn = "";
      let shownTitleZh = "";
      await createAirgapDisableConfirmer(
        {
          showMessageBox: async (opts) => {
            shownTitleEn = opts.title ?? "";
            return { response: 0, checkboxChecked: false };
          },
        },
        () => enTitle,
      )();
      await createAirgapDisableConfirmer(
        {
          showMessageBox: async (opts) => {
            shownTitleZh = opts.title ?? "";
            return { response: 0, checkboxChecked: false };
          },
        },
        () => zhTitle,
      )();
      expect(shownTitleEn).toBeTruthy();
      expect(shownTitleZh).toBeTruthy();
      expect(shownTitleZh).not.toBe(shownTitleEn);

      await cm.stop();
      await controller.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports external-connectors as running when WeChat/IM channels or external connections are active without iMessage (#1389)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-desktop-im-"));
    try {
      const ctx = makeContext(tmpDir);
      let bindings: Array<{ enabled: boolean; runtime_status: string }> = [
        { enabled: true, runtime_status: "connected" },
      ];
      let connections: Array<{ status: string }> = [];

      const controller = new CoreModulesController({
        resolveServerUrl: () => "http://127.0.0.1:4318",
        resolveSessionCookie: async () => "session=test_cookie",
        resolveTargets: () => ({
          imessage: {
            setModuleSuspended() {},
            isRunning: () => false,
          },
        }),
        fetchImpl: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.endsWith("/v0/channels")) {
            return new Response(JSON.stringify({ available: true, bindings }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (url.endsWith("/v0/external-connections")) {
            return new Response(JSON.stringify({ connections }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ disabled_ids: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      await controller.start(ctx);
      await controller.refreshExternalConnectorsStatus();
      expect(controller.getState().statuses["external-connectors"]).toBe(
        "running",
      );

      // Disconnected IM channel + active third-party connector still shows running.
      bindings = [{ enabled: true, runtime_status: "disconnected" }];
      connections = [{ status: "active" }];
      await controller.refreshExternalConnectorsStatus();
      expect(controller.getState().statuses["external-connectors"]).toBe(
        "running",
      );

      // Neither iMessage, active IM channel, nor active external connection -> standby.
      connections = [{ status: "expired" }];
      await controller.refreshExternalConnectorsStatus();
      expect(controller.getState().statuses["external-connectors"]).toBe(
        "standby",
      );

      // Reconnected WeChat -> running; Air-Gap -> paused_by_airgap; disabled -> off.
      bindings = [{ enabled: true, runtime_status: "connected" }];
      await controller.refreshExternalConnectorsStatus();
      expect(controller.getState().statuses["external-connectors"]).toBe(
        "running",
      );

      setDesktopAirgapEnabledFlag(true);
      expect(controller.getState().statuses["external-connectors"]).toBe(
        "paused_by_airgap",
      );
      setDesktopAirgapEnabledFlag(false);

      await controller.setEnabled("external-connectors", false);
      expect(controller.getState().statuses["external-connectors"]).toBe("off");

      await controller.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("synchronously retires HTML artifact preview sessions when enabling Air-Gapped Mode (Finding 7)", async () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-desktop-airgap-preview-"),
    );
    try {
      const ctx = makeContext(tmpDir);
      const events: string[] = [];
      let releaseDaemon!: () => void;
      const controller = new AirgapController({
        homeDir: tmpDir,
        env: {},
        resolveServerUrl: () => undefined,
        resolveDaemon: () => ({
          setAirgap: async () => {
            events.push("daemon_start");
            await new Promise<void>((resolve) => {
              releaseDaemon = resolve;
            });
            events.push("daemon_done");
            return { acked: true, blockedCount: 0 };
          },
        }),
        resolveArtifactPreviews: () => ({
          setAirgapSuspended: (suspended: boolean) => {
            events.push(`preview_suspended:${suspended}`);
          },
        }),
      });
      await controller.start(ctx);
      const togglePromise = controller.setEnabled(true, "user");
      // Before the async daemon RPC even settles, artifact preview retirement
      // MUST have already run synchronously!
      expect(events).toContain("preview_suspended:true");
      await vi.waitFor(() => expect(releaseDaemon).toBeTypeOf("function"));
      releaseDaemon();
      await togglePromise;
      await controller.stop();
    } finally {
      setDesktopAirgapEnabledFlag(false);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
