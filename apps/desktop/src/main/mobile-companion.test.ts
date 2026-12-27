import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import vm from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import { mobileCompanionMessages } from "../shell/mobile-companion.messages.js";
import { LanguageModule } from "./language.js";
import {
  MOBILE_COMPANION_IPC,
  type MobileCompanionState,
} from "../shared/mobile-companion.js";
import type {
  CompanionGateway,
  CompanionGatewayOptions,
} from "./companion/gateway.js";
import { MdnsResponder } from "./companion/mdns.js";
import { parseStandaloneArgs } from "./companion/standalone.js";
import { certificateCoversSans } from "./companion/tls.js";

const fake = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */
  interface MockEvent {
    readonly sender?: unknown;
    readonly senderFrame?: { readonly url: string } | null;
  }
  type Handler = (event: MockEvent, ...args: unknown[]) => unknown;

  const handlers = new Map<string, Handler>();
  const protocolHandlers = new Map<string, (req: Request) => Response>();
  const pages = {
    protocol: {
      handle: (scheme: string, fn: (req: Request) => Response) =>
        protocolHandlers.set(scheme, fn),
      unhandle: (scheme: string) => protocolHandlers.delete(scheme),
    },
  };
  const windows: FakeWindow[] = [];
  const clipboardWrites: string[] = [];
  const theme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
  });
  const localInstanceRef: {
    current: {
      origin: string;
      root: string;
      source: { ports: { teamhub: number; document: number } };
    } | null;
  } = { current: null };
  const localIdentityRef: {
    current: { instanceId: string; secret: string } | null;
  } = { current: null };

  class FakeWindow {
    readonly options: Record<string, unknown>;
    readonly sent: { channel: string; payload: unknown }[] = [];
    readonly webContents = {
      on: () => {},
      setWindowOpenHandler: () => {},
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        this.sent.push({ channel, payload });
      },
    };
    readonly events = new Map<string, () => void>();
    loadURL = vi.fn(async () => {});
    setTitle = vi.fn();
    setBackgroundColor = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    close = vi.fn(() => this.events.get("closed")?.());
    destroy = vi.fn();
    isDestroyed = vi.fn(() => false);

    constructor(options: Record<string, unknown>) {
      this.options = options;
      windows.push(this);
    }

    once(name: string, listener: () => void): void {
      this.events.set(name, listener);
    }

    on(name: string, listener: () => void): void {
      this.events.set(name, listener);
    }
  }

  return {
    handlers,
    protocolHandlers,
    pages,
    windows,
    clipboardWrites,
    theme,
    localInstanceRef,
    localIdentityRef,
    FakeWindow,
  };
});

vi.mock("@linger/local-installation/instance", () => ({
  loadInstance: async () => fake.localInstanceRef.current,
}));
vi.mock("@linger/local-installation/account", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@linger/local-installation/account")>();
  return {
    ...actual,
    readLocalIdentity: async () => {
      if (fake.localIdentityRef.current) return fake.localIdentityRef.current;
      throw new Error("no local identity");
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: fake.FakeWindow,
  clipboard: {
    writeText: (text: string) => fake.clipboardWrites.push(text),
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => fake.handlers.set(channel, handler),
    removeHandler: (channel: string) => fake.handlers.delete(channel),
  },
  nativeTheme: fake.theme,
  session: { fromPartition: () => fake.pages },
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>const t=(n)=>n;</script>",
}));
vi.mock("../shell/mobile-companion.html", () => ({
  default:
    '<!doctype html><html lang="en"><body><h1 data-t="title">Mobile Companion</h1><script>void 0;</script></body></html>',
}));

const { MOBILE_COMPANION_URL, MobileCompanionModule } =
  await import("./mobile-companion.js");
const { stubModule, tempDirectory, testHost } =
  await import("./test-support.js");

beforeEach(() => {
  fake.handlers.clear();
  fake.protocolHandlers.clear();
  fake.windows.length = 0;
  fake.clipboardWrites.length = 0;
  fake.theme.shouldUseDarkColors = false;
  fake.theme.removeAllListeners("updated");
  fake.localInstanceRef.current = null;
  fake.localIdentityRef.current = null;
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function allocateFreePort(): Promise<number> {
  const server = net.createServer();
  try {
    return await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Failed to allocate free port"));
          return;
        }
        resolve(address.port);
      });
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function enableGatewayOnFreePort(
  invokeRun: (command: unknown) => Promise<MobileCompanionState>,
  patch: {
    readonly tls: boolean;
    readonly advertiseMdns: boolean;
    readonly customHost?: string;
  },
): Promise<{ readonly port: number; readonly state: MobileCompanionState }> {
  let lastPort = 0;
  let lastState: MobileCompanionState | undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await allocateFreePort();
    const state = await invokeRun({
      op: "config.update",
      patch: { enabled: true, port, ...patch },
    });
    if (state.running) return { port, state };
    lastPort = port;
    lastState = state;
  }
  return { port: lastPort, state: lastState! };
}

async function createFixture(
  options: {
    readonly serverUrl?: string;
    readonly sessionCookie?: (serverUrl: string) => Promise<string | undefined>;
    readonly fetcher?: typeof fetch;
    readonly gatewayFactory?: (
      options: CompanionGatewayOptions,
    ) => CompanionGateway;
    readonly discoverAddresses?: () => {
      readonly lan: readonly string[];
      readonly tailscale: readonly string[];
      readonly allIps: readonly string[];
    };
    readonly bindHost?: string;
  } = {},
) {
  const userData = tempDirectory();
  const mdns = {
    active: vi.fn(() => false),
    start: vi.fn(async () => false),
    update: vi.fn(),
    stop: vi.fn(async () => {}),
  } as unknown as MdnsResponder;

  const module = new MobileCompanionModule({
    preload: "/preload/mobile-companion.cjs",
    userData,
    version: "0.16.20",
    defaultHostName: "Dev Mac",
    sessionCookie:
      options.sessionCookie ?? (async () => "teamhub_session=web_cookie_123"),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.gatewayFactory
      ? { gatewayFactory: options.gatewayFactory }
      : {}),
    ...(options.discoverAddresses
      ? { discoverAddresses: options.discoverAddresses }
      : {}),
    ...(options.bindHost ? { bindHost: options.bindHost } : {}),
    mdnsFactory: () => mdns,
  });

  const localServerStub = Object.assign(stubModule("LocalServer"), {
    status: () => ({
      phase: "idle",
      location: { path: tempDirectory(), custom: false },
    }),
    account: async () => ({
      email: "local@linger.test",
      password: "local-password-123",
    }),
  });
  const daemonStub = Object.assign(stubModule("ComputerDaemon"), {
    state: () => "ready",
    connection: () => "online",
    running: () => 1,
  });
  const powerStub = Object.assign(stubModule("PowerGuard"), {
    alwaysOn: () => false,
  });

  const language = new LanguageModule({ systemLanguages: () => ["en"] });
  const host = testHost(
    [
      stubModule("Config"),
      language,
      localServerStub,
      stubModule("Status"),
      daemonStub,
      powerStub,
      module,
    ],
    {
      serverUrl: options.serverUrl ?? "http://127.0.0.1:3000",
      tenantId: "tenant_1",
      computerId: "comp_1",
    },
  );
  await host.start();
  module.show();
  const window = fake.windows[fake.windows.length - 1]!;

  const invokeState = (sender: unknown = window.webContents) =>
    fake.handlers.get(MOBILE_COMPANION_IPC.state)!({
      sender,
      senderFrame: { url: MOBILE_COMPANION_URL },
    }) as MobileCompanionState;

  const invokeRun = (command: unknown, sender: unknown = window.webContents) =>
    fake.handlers.get(MOBILE_COMPANION_IPC.run)!(
      {
        sender,
        senderFrame: { url: MOBILE_COMPANION_URL },
      },
      command,
    ) as Promise<MobileCompanionState>;

  return { host, module, language, window, mdns, invokeState, invokeRun };
}

describe("MobileCompanionModule", () => {
  it("stays disabled by default, rejects untrusted IPC senders, and serves isolated HTML", async () => {
    const f = await createFixture();
    try {
      const initial = f.invokeState();
      expect(initial.running).toBe(false);
      expect(initial.config.enabled).toBe(false);
      expect(initial.config.port).toBe(48210);
      expect(initial.config.tls).toBe(true);
      expect(initial.config.advertiseMdns).toBe(true);
      expect(initial.devices).toEqual([]);

      expect(() => f.invokeState({})).toThrow("Not allowed");
      await expect(f.invokeRun({ op: "pairing.open" }, {})).rejects.toThrow(
        "Not allowed",
      );

      const appHandler = fake.protocolHandlers.get("app")!;
      const okRes = appHandler(new Request(MOBILE_COMPANION_URL));
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("Mobile Companion");
      expect(appHandler(new Request("app://other/")).status).toBe(404);

      // Switching Desktop language updates window title, reloads URL, and serves zh-CN catalog.
      f.window.loadURL.mockClear();
      f.window.setTitle.mockClear();
      f.language.choose("zh-CN");
      expect(f.window.setTitle).toHaveBeenCalledTimes(1);
      expect(f.window.setTitle.mock.calls[0]?.[0]).not.toBe("Mobile Companion");
      expect(f.window.loadURL).toHaveBeenCalledWith(MOBILE_COMPANION_URL);
      const zhRes = appHandler(new Request(MOBILE_COMPANION_URL));
      const zhHtml = await zhRes.text();
      expect(zhHtml).toContain('<html lang="zh-CN"');
      expect(zhHtml).toContain("linger-messages");
    } finally {
      await f.host.stop("quit");
    }
  });

  it("enables gateway, opens pairing with QR SVG + PIN, copies URI, and disables cleanly", async () => {
    const f = await createFixture();
    try {
      // Allocate an OS-assigned free port and enable gateway.
      const { port, state: enabled } = await enableGatewayOnFreePort(
        f.invokeRun,
        {
          tls: true,
          advertiseMdns: false,
          customHost: "mac.tailnet.ts.net",
        },
      );
      expect(enabled.error).toBeUndefined();
      expect(enabled.running).toBe(true);
      expect(enabled.listenPort).toBe(port);
      expect(enabled.config.customHost).toBe("mac.tailnet.ts.net");
      expect(enabled.tlsFingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(enabled.shortFingerprint).toMatch(
        /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/u,
      );

      // Open pairing window and verify QR SVG, PIN, and URI format.
      const opened = await f.invokeRun({ op: "pairing.open" });
      expect(opened.pairing).toBeDefined();
      expect(opened.pairing!.pin).toMatch(/^\d{6}$/u);
      expect(opened.pairing!.pairingUri).toContain(
        `lingerx://pair?v=1&host=mac.tailnet.ts.net&port=${port}&tls=1&fp=${opened.tlsFingerprint}`,
      );
      expect(opened.pairing!.qrSvg).toMatch(/^<svg /u);

      // Copy URI writes to clipboard from main process.
      await f.invokeRun({ op: "pairing.copyUri" });
      expect(fake.clipboardWrites).toEqual([opened.pairing!.pairingUri]);

      // Close pairing window.
      const closed = await f.invokeRun({ op: "pairing.close" });
      expect(closed.pairing).toBeUndefined();

      // Disable gateway cleanly.
      const disabled = await f.invokeRun({
        op: "config.update",
        patch: { enabled: false },
      });
      expect(disabled.running).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("parses standalone CLI flags cleanly", () => {
    const cfg = parseStandaloneArgs([
      "--teamhub-url",
      "http://127.0.0.1:8080",
      "--document-runtime-url",
      "http://127.0.0.1:4321",
      "--port",
      "48299",
      "--no-tls",
      "--no-mdns",
      "--open-pairing",
      "--json",
      "--custom-host",
      "box.ts.net",
    ]);
    expect(cfg).toMatchObject({
      teamhubUrl: "http://127.0.0.1:8080",
      documentRuntimeUrl: "http://127.0.0.1:4321",
      port: 48299,
      tls: false,
      mdns: false,
      openPairing: true,
      jsonOutput: true,
      customHost: "box.ts.net",
    });
  });

  it("fails closed without delegating desktop cookie when local server identity proof fails", async () => {
    fake.localInstanceRef.current = {
      origin: "http://127.0.0.1:3000",
      root: "/tmp/linger-local-test",
      source: { ports: { teamhub: 3001, document: 3002 } },
    };
    fake.localIdentityRef.current = {
      instanceId: "inst_1",
      secret: "secret_1",
    };

    const sessionCookieSpy = vi.fn(
      async () => "teamhub_session=desktop_web_cookie",
    );
    const failingFetcher = vi.fn(async () => {
      return new Response(JSON.stringify({ error: "mismatch" }), {
        status: 403,
      });
    }) as unknown as typeof fetch;

    const f = await createFixture({
      serverUrl: "http://127.0.0.1:3000",
      sessionCookie: sessionCookieSpy,
      fetcher: failingFetcher,
    });
    try {
      const { port, state: enabled } = await enableGatewayOnFreePort(
        f.invokeRun,
        {
          tls: false,
          advertiseMdns: false,
        },
      );
      expect(enabled.error).toBeUndefined();
      expect(enabled.running).toBe(true);
      const opened = await f.invokeRun({ op: "pairing.open" });
      expect(opened.pairing).toBeDefined();

      const pairRes = await fetch(
        `http://127.0.0.1:${port}/companion/v1/pair`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            pin: opened.pairing!.pin,
            device_name: "Phone",
            platform: "ios",
          }),
        },
      );
      expect(pairRes.status).toBe(503);
      expect(await pairRes.json()).toMatchObject({
        error: { code: "SESSION_UNAVAILABLE" },
      });
      expect(sessionCookieSpy).not.toHaveBeenCalled();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("wires shell-theme dark mode, live updates, and cleans up nativeTheme listeners on close and stop", async () => {
    fake.theme.shouldUseDarkColors = true;
    const fDark = await createFixture();
    try {
      expect(fDark.window.options.backgroundColor).toBe("#07080a");
      expect(fake.theme.listenerCount("updated")).toBe(1);

      // OS theme changes live-update the open window background color.
      fake.theme.shouldUseDarkColors = false;
      fake.theme.emit("updated");
      expect(fDark.window.setBackgroundColor).toHaveBeenLastCalledWith(
        "#f6f6f6",
      );

      fake.theme.shouldUseDarkColors = true;
      fake.theme.emit("updated");
      expect(fDark.window.setBackgroundColor).toHaveBeenLastCalledWith(
        "#07080a",
      );

      // Closing the window removes the nativeTheme listener cleanly.
      fDark.window.setBackgroundColor.mockClear();
      fDark.window.close();
      expect(fake.theme.listenerCount("updated")).toBe(0);
      fake.theme.shouldUseDarkColors = false;
      fake.theme.emit("updated");
      expect(fDark.window.setBackgroundColor).not.toHaveBeenCalled();

      // Reopening attaches one fresh listener, and module stop detaches it even if window never fired closed.
      fDark.module.show();
      const reopened = fake.windows[fake.windows.length - 1]!;
      expect(reopened.options.backgroundColor).toBe("#f6f6f6");
      expect(fake.theme.listenerCount("updated")).toBe(1);
    } finally {
      await fDark.host.stop("quit");
    }
    expect(fake.theme.listenerCount("updated")).toBe(0);
  });

  it("renders listen port without commas, maps sessionMode, localizes IPC errors, and matches shell-theme colors", async () => {
    fake.theme.shouldUseDarkColors = true;
    const fDark = await createFixture();
    try {
      expect(fDark.window.options.backgroundColor).toBe("#07080a");

      // IPC errors localize dynamically when Desktop language switches from en to zh-CN.
      await expect(fDark.invokeRun({ op: "pairing.open" })).rejects.toThrow(
        "Enable Mobile Companion before opening pairing.",
      );
      fDark.language.choose("zh-CN");
      await expect(fDark.invokeRun({ op: "pairing.open" })).rejects.toThrow(
        zhCN.mobileCompanion.errEnableBeforePairing,
      );

      const { state: enabled } = await enableGatewayOnFreePort(
        fDark.invokeRun,
        {
          tls: false,
          advertiseMdns: false,
        },
      );
      expect(enabled.error).toBeUndefined();
      expect(enabled.running).toBe(true);
      await expect(fDark.invokeRun({ op: "pairing.copyUri" })).rejects.toThrow(
        zhCN.mobileCompanion.errPairingNotOpen,
      );
      fDark.language.choose("en");
      await expect(fDark.invokeRun({ op: "pairing.copyUri" })).rejects.toThrow(
        "Pairing is not currently open.",
      );
    } finally {
      await fDark.host.stop("quit");
    }

    fake.theme.shouldUseDarkColors = false;
    const fLight = await createFixture();
    try {
      expect(fLight.window.options.backgroundColor).toBe("#f6f6f6");
    } finally {
      await fLight.host.stop("quit");
    }

    // Verify real HTML template passes String(state.listenPort), maps sessionMode, and formats :48210 cleanly.
    const rawHtml = readFileSync(
      new URL("../shell/mobile-companion.html", import.meta.url),
      "utf8",
    );
    const rawMessages = readFileSync(
      new URL("../shell/messages.html", import.meta.url),
      "utf8",
    );
    expect(rawHtml).toContain("port: String(state.listenPort)");
    expect(rawHtml).toContain('t("sessionDedicated")');
    expect(rawHtml).toContain('t("sessionDelegated")');

    for (const lang of ["en", "zh-CN"] as const) {
      const page = localizePage(
        rawHtml,
        rawMessages,
        mobileCompanionMessages,
        lang,
      );
      const jsonMatch =
        /<script type="application\/json" id="linger-messages">([\s\S]*?)<\/script>/u.exec(
          page,
        );
      const runtimeMatch = /<script>([\s\S]*?)<\/script>/u.exec(rawMessages);
      expect(jsonMatch).not.toBeNull();
      expect(runtimeMatch).not.toBeNull();
      const catalogJson = jsonMatch![1]!.replaceAll("\\u003c", "<");
      const sandbox: Record<string, unknown> = {
        document: {
          getElementById: (id: string) =>
            id === "linger-messages" ? { textContent: catalogJson } : null,
          querySelectorAll: () => [],
        },
        Intl,
      };
      vm.runInNewContext(`${runtimeMatch![1]!}\nthis.__t = t;`, sandbox);
      const tFn = sandbox.__t as (
        name: string,
        values?: Record<string, unknown>,
      ) => string;
      const statusText = tFn("statusRunning", {
        port: String(48210),
        proto: tFn("protoHttps"),
        mdns: "",
      });
      expect(statusText).toContain(":48210");
      expect(statusText).not.toContain("48,210");
      if (lang === "zh-CN") {
        expect(tFn("sessionDedicated")).toBe(
          zhCN.mobileCompanion.sessionDedicated,
        );
        expect(tFn("sessionDelegated")).toBe(
          zhCN.mobileCompanion.sessionDelegated,
        );
      }
    }
  });

  it("maps gateway EADDRINUSE startup errors to localized guidance that follows language switches", async () => {
    const f = await createFixture({
      gatewayFactory: () =>
        ({
          start: vi.fn(async () => {
            const err = Object.assign(
              new Error(
                "listen EADDRINUSE: address already in use 0.0.0.0:48210",
              ),
              { code: "EADDRINUSE" },
            );
            throw err;
          }),
          stop: vi.fn(async () => {}),
          running: () => false,
          port: () => undefined,
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
    });
    try {
      await f.invokeRun({
        op: "config.update",
        patch: { enabled: true, port: 48210, tls: false, advertiseMdns: false },
      });
      expect(f.module.state().error).toBe(
        "Port 48210 is already in use by another app. Change Listen Port in Gateway Settings below and click Save Settings.",
      );
      f.language.choose("zh-CN");
      expect(f.module.state().error).toBe(
        zhCN.mobileCompanion.errPortInUse.replace("{port}", "48210"),
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("blocks pairing with a localized error instead of encoding 127.0.0.1 when no LAN, Tailscale, or Custom Host address exists", async () => {
    const f = await createFixture({
      discoverAddresses: () => ({ lan: [], tailscale: [], allIps: [] }),
    });
    try {
      const { port, state: enabled } = await enableGatewayOnFreePort(
        f.invokeRun,
        {
          tls: true,
          advertiseMdns: false,
        },
      );
      expect(enabled.running).toBe(true);
      expect(enabled.reachableUrls).toEqual([]);

      await expect(f.invokeRun({ op: "pairing.open" })).rejects.toThrow(
        "No LAN or Tailscale address detected.",
      );
      expect(f.module.state().pairing).toBeUndefined();

      f.language.choose("zh-CN");
      await expect(f.invokeRun({ op: "pairing.open" })).rejects.toThrow(
        zhCN.mobileCompanion.errNoReachableAddress,
      );

      // Configuring Custom Host makes the gateway reachable and builds full https URL.
      const withHost = await f.invokeRun({
        op: "config.update",
        patch: { customHost: "studio.ts.net" },
      });
      expect(withHost.reachableUrls).toEqual([`https://studio.ts.net:${port}`]);
      const opened = await f.invokeRun({ op: "pairing.open" });
      expect(opened.pairing?.pairingUri).toContain("host=studio.ts.net");
      expect(opened.pairing?.pairingUri).not.toContain("127.0.0.1");
    } finally {
      await f.host.stop("quit");
    }
  });

  it("stops gateway even when mdns.stop() rejects, suppresses pairing side-effects during stop, and bounds hung teardown", async () => {
    const gatewayStop = vi.fn(async () => {});
    const mdnsStop = vi.fn(async () => {
      throw new Error("mdns socket error");
    });
    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      discoverAddresses: () => ({
        lan: ["192.168.1.50"],
        tailscale: [],
        allIps: ["192.168.1.50"],
      }),
      stopTimeoutMs: 50,
      gatewayFactory: () =>
        ({
          start: vi.fn(async () => 48210),
          stop: gatewayStop,
          running: () => true,
          port: () => 48210,
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => true),
          start: vi.fn(async () => true),
          update: vi.fn(),
          stop: mdnsStop,
        }) as unknown as MdnsResponder,
    });
    const host = testHost(
      [
        stubModule("Config"),
        language,
        Object.assign(stubModule("LocalServer"), {
          status: () => ({
            phase: "idle",
            location: { path: tempDirectory(), custom: false },
          }),
        }),
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: true,
          port: 48210,
          advertiseMdns: true,
          tls: false,
        },
      },
    );
    await host.start();
    module.show();
    await module.runCommand({ op: "pairing.open" });

    const emittedAfterStop: string[] = [];
    host.ctx.bus.on("mobile-companion.changed", () => {
      emittedAfterStop.push("changed");
    });

    await host.stop("quit");

    expect(mdnsStop).toHaveBeenCalledOnce();
    expect(gatewayStop).toHaveBeenCalledOnce();
    expect(emittedAfterStop).toEqual([]);
    expect(fake.theme.listenerCount("updated")).toBe(0);
    expect(fake.handlers.size).toBe(0);
    expect(fake.windows.at(-1)?.destroy).toHaveBeenCalledOnce();
  });

  it("bounds teardown when gateway.stop() hangs and still cleans up window and theme listeners", async () => {
    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      stopTimeoutMs: 25,
      gatewayFactory: () =>
        ({
          start: vi.fn(async () => 48211),
          stop: vi.fn(() => new Promise<void>(() => {})),
          running: () => true,
          port: () => 48211,
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => false),
          start: vi.fn(async () => false),
          update: vi.fn(),
          stop: vi.fn(async () => {}),
        }) as unknown as MdnsResponder,
    });
    const host = testHost(
      [
        stubModule("Config"),
        language,
        Object.assign(stubModule("LocalServer"), {
          status: () => ({
            phase: "idle",
            location: { path: tempDirectory(), custom: false },
          }),
        }),
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: true,
          port: 48211,
          advertiseMdns: false,
          tls: false,
        },
      },
    );
    await host.start();
    module.show();

    await host.stop("quit");

    expect(fake.theme.listenerCount("updated")).toBe(0);
    expect(fake.windows.at(-1)?.destroy).toHaveBeenCalledOnce();
  });

  it("completes start() without waiting for pending gateway/mDNS I/O, queues show() before start(), and pushes state once ready", async () => {
    let releaseGatewayStart!: (port: number) => void;
    let gatewayRunning = false;
    const gatewayStart = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          releaseGatewayStart = (port) => {
            gatewayRunning = true;
            resolve(port);
          };
        }),
    );
    const gatewayStop = vi.fn(async () => {
      gatewayRunning = false;
    });
    const mdnsStart = vi.fn(async () => true);
    const mdnsStop = vi.fn(async () => {});

    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      discoverAddresses: () => ({
        lan: ["192.168.1.50"],
        tailscale: [],
        allIps: ["192.168.1.50"],
      }),
      gatewayFactory: () =>
        ({
          start: gatewayStart,
          stop: gatewayStop,
          running: () => gatewayRunning,
          port: () => (gatewayRunning ? 48212 : undefined),
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => true),
          start: mdnsStart,
          update: vi.fn(),
          stop: mdnsStop,
        }) as unknown as MdnsResponder,
    });

    // Calling runCommand() before start() fails honestly instead of crashing,
    // and calling show() before start() queues the window until handlers exist.
    expect(module.state().running).toBe(false);
    await expect(module.runCommand({ op: "pairing.open" })).rejects.toThrow(
      /still starting/i,
    );
    module.show();
    expect(fake.windows).toHaveLength(0);

    const host = testHost(
      [
        stubModule("Config"),
        language,
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: true,
          port: 48212,
          advertiseMdns: true,
          tls: false,
        },
      },
    );

    const changedStates: boolean[] = [];
    host.ctx.bus.on("mobile-companion.changed", () => {
      changedStates.push(module.state().running);
    });

    // host.start() resolves immediately even though gateway.start() is still pending.
    await host.start();
    expect(fake.windows).toHaveLength(1);
    expect(module.state()).toMatchObject({
      running: false,
      config: { enabled: true, port: 48212 },
    });

    // Pairing command arriving while gateway is still binding waits cleanly for it.
    const opening = module.runCommand({ op: "pairing.open" });
    releaseGatewayStart(48212);
    const opened = await opening;
    expect(opened.running).toBe(true);
    expect(opened.listenPort).toBe(48212);
    expect(opened.pairing).toBeDefined();
    expect(changedStates).toContain(true);
    expect(mdnsStart).toHaveBeenCalledOnce();

    await host.stop("quit");
    expect(mdnsStop).toHaveBeenCalledOnce();
    expect(gatewayStop).toHaveBeenCalledOnce();
    expect(fake.theme.listenerCount("updated")).toBe(0);
    expect(fake.handlers.size).toBe(0);
  });

  it("handles stop() cleanly mid-startup while gateway.start() is pending or hung without leaking handles or timers", async () => {
    let releaseGatewayStart!: (port: number) => void;
    let gatewayStarted = false;
    const gatewayStart = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          gatewayStarted = true;
          releaseGatewayStart = resolve;
        }),
    );
    const gatewayStop = vi.fn(async () => {});
    const mdnsStart = vi.fn(async () => true);
    const mdnsStop = vi.fn(async () => {});

    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      stopTimeoutMs: 25,
      gatewayFactory: () =>
        ({
          start: gatewayStart,
          stop: gatewayStop,
          running: () => false,
          port: () => undefined,
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => false),
          start: mdnsStart,
          update: vi.fn(),
          stop: mdnsStop,
        }) as unknown as MdnsResponder,
    });

    const host = testHost(
      [
        stubModule("Config"),
        language,
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: true,
          port: 48213,
          advertiseMdns: true,
          tls: false,
        },
      },
    );

    await host.start();
    module.show();
    await vi.waitFor(() => expect(gatewayStarted).toBe(true));

    // A pairing command waiting on the pending gateway wakes up cleanly on stop.
    const pendingPairing = expect(
      module.runCommand({ op: "pairing.open" }),
    ).rejects.toThrow(/stopping/i);
    await host.stop("quit");
    await pendingPairing;

    expect(fake.theme.listenerCount("updated")).toBe(0);
    expect(fake.handlers.size).toBe(0);
    expect(fake.windows.at(-1)?.destroy).toHaveBeenCalledOnce();
    expect(mdnsStart).not.toHaveBeenCalled();

    // When the late gateway bind eventually resolves after stop(), it is
    // immediately torn down and never starts mDNS or emits state updates.
    const emittedAfterStop: string[] = [];
    host.ctx.bus.on("mobile-companion.changed", () => {
      emittedAfterStop.push("changed");
    });
    releaseGatewayStart(48213);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(gatewayStop).toHaveBeenCalled();
    expect(mdnsStart).not.toHaveBeenCalled();
    expect(emittedAfterStop).toEqual([]);
  });

  it("supports temporary pairing activation without persisting enabled until promoted", async () => {
    let running = false;
    let listenPort: number | undefined;
    const gatewayStart = vi.fn(async () => {
      running = true;
      listenPort = 48215;
      return 48215;
    });
    const gatewayStop = vi.fn(async () => {
      running = false;
      listenPort = undefined;
    });
    const mdnsStart = vi.fn(async () => true);
    const mdnsStop = vi.fn(async () => {});

    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      gatewayFactory: () =>
        ({
          start: gatewayStart,
          stop: gatewayStop,
          running: () => running,
          port: () => listenPort,
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as unknown as CompanionGateway,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => false),
          start: mdnsStart,
          update: vi.fn(),
          stop: mdnsStop,
        }) as unknown as MdnsResponder,
    });

    const host = testHost(
      [
        stubModule("Config"),
        language,
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: false,
          port: 48215,
          advertiseMdns: true,
          tls: false,
        },
      },
    );

    await host.start();
    expect(module.state().running).toBe(false);
    expect(host.ctx.config.get().mobileCompanion?.enabled).toBe(false);

    // Temporary enable starts gateway without persisting enabled: true to config.
    const activeState = await module.setTemporaryPairingEnabled(true);
    expect(activeState.running).toBe(true);
    expect(gatewayStart).toHaveBeenCalledTimes(1);
    expect(host.ctx.config.get().mobileCompanion?.enabled).toBe(false);

    // Stopping temporary pairing shuts down the listener cleanly.
    const stoppedState = await module.setTemporaryPairingEnabled(false);
    expect(stoppedState.running).toBe(false);
    expect(gatewayStop).toHaveBeenCalledTimes(1);
    expect(host.ctx.config.get().mobileCompanion?.enabled).toBe(false);

    // Re-activating temporarily and promoting persists enabled: true without restarting gateway.
    await module.setTemporaryPairingEnabled(true);
    expect(gatewayStart).toHaveBeenCalledTimes(2);
    const promoted = module.persistEnabledWithoutRestart();
    expect(promoted.running).toBe(true);
    expect(promoted.config.enabled).toBe(true);
    expect(host.ctx.config.get().mobileCompanion?.enabled).toBe(true);
    expect(gatewayStart).toHaveBeenCalledTimes(2);
    expect(gatewayStop).toHaveBeenCalledTimes(1);

    await host.stop("quit");
  });

  it("invokes onBeforeShow before revealing both a newly opened and already-open Mobile Companion window", async () => {
    const order: string[] = [];
    const onBeforeShow = vi.fn(() => {
      order.push("before-show");
    });
    const userData = tempDirectory();
    const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Dev Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      onBeforeShow,
    });
    const host = testHost(
      [
        stubModule("Config"),
        language,
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
      },
    );
    await host.start();

    module.show();
    const win = fake.windows.at(-1)!;
    win.show.mockImplementation(() => {
      order.push("window-show");
    });
    win.events.get("ready-to-show")?.();
    expect(order).toEqual(["before-show", "before-show", "window-show"]);

    order.length = 0;
    module.show();
    expect(order).toEqual(["before-show", "window-show"]);

    await host.stop("quit");
  });

  it("wires getAddresses/getManualVirtualNetHosts into CompanionGateway and refreshes TLS SANs without changing SPKI fingerprint", async () => {
    const userData = tempDirectory();
    const capturedOptions: CompanionGatewayOptions[] = [];
    const gatewayStarts: number[] = [];
    const gatewayStops: number[] = [];
    let running = false;

    const module = new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Studio Mac",
      sessionCookie: async () => "teamhub_session=web_cookie_123",
      discoverAddresses: () => ({
        lan: ["192.168.1.42"],
        lanCidrs: ["192.168.1.0/24"],
        tailscale: ["100.88.1.2"],
        autoTailscale: ["100.88.1.2"],
        vpn: ["10.126.126.2"],
        autoVpn: ["10.126.126.2"],
        vpnCidrs: ["10.126.126.2/24"],
        allIps: [
          "127.0.0.1",
          "::1",
          "192.168.1.42",
          "100.88.1.2",
          "10.126.126.2",
        ],
      }),
      gatewayFactory: (opts) => {
        capturedOptions.push(opts);
        return {
          start: async () => {
            running = true;
            gatewayStarts.push(capturedOptions.length);
            return opts.port;
          },
          stop: async () => {
            running = false;
            gatewayStops.push(capturedOptions.length);
          },
          running: () => running,
          port: () => (running ? opts.port : undefined),
          activeConnectionsForDevice: () => ({ total: 0, sse: 0, ws: 0 }),
          revokeDeviceConnections: () => undefined,
          invalidateAddressCache: () => undefined,
        } as unknown as CompanionGateway;
      },
    });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en-US"] }),
        stubModule("Status"),
        stubModule("ComputerDaemon"),
        stubModule("PowerGuard"),
        module,
      ],
      {
        serverUrl: "http://127.0.0.1:3000",
        mobileCompanion: {
          enabled: true,
          port: 48210,
          advertiseMdns: false,
          tls: true,
        },
      },
    );
    await host.start();
    try {
      await vi.waitFor(() => expect(capturedOptions.length).toBe(1));
      const initialOpts = capturedOptions[0]!;
      expect(initialOpts.getAddresses?.().vpn).toEqual(["10.126.126.2"]);
      expect(initialOpts.getManualVirtualNetHosts?.()).toEqual([]);
      const initialFingerprint = initialOpts.tlsMaterial!.fingerprint;
      const initialCert = new X509Certificate(initialOpts.tlsMaterial!.certPem);
      expect(
        certificateCoversSans(
          initialCert,
          ["studio.easytier.local"],
          ["10.126.126.9"],
        ),
      ).toBe(false);

      // Update manual virtual LAN hosts at runtime and refresh.
      host.ctx.config.update({
        companion: {
          manualVirtualNetHosts: ["10.126.126.9", "studio.easytier.local"],
        },
      });
      await module.refreshManualVirtualNetHosts();

      expect(capturedOptions.length).toBe(2);
      const refreshedOpts = capturedOptions[1]!;
      expect(refreshedOpts.getManualVirtualNetHosts?.()).toEqual([
        "10.126.126.9",
        "studio.easytier.local",
      ]);
      // P3-R3-3: #discoverAddresses() preserves autoTailscale, autoVpn, and lanCidrs
      // even when manualVirtualNetHosts are merged.
      const discoveredWithManual = refreshedOpts.getAddresses?.();
      expect(discoveredWithManual?.autoVpn).toEqual(["10.126.126.2"]);
      expect(discoveredWithManual?.autoTailscale).toEqual(["100.88.1.2"]);
      expect(discoveredWithManual?.lanCidrs).toEqual(["192.168.1.0/24"]);
      expect(discoveredWithManual?.vpn).toEqual([
        "10.126.126.9",
        "studio.easytier.local",
        "10.126.126.2",
      ]);
      // SPKI fingerprint MUST remain identical while new SANs are covered.
      expect(refreshedOpts.tlsMaterial!.fingerprint).toBe(initialFingerprint);
      const refreshedCert = new X509Certificate(
        refreshedOpts.tlsMaterial!.certPem,
      );
      expect(
        certificateCoversSans(
          refreshedCert,
          ["studio.easytier.local"],
          ["10.126.126.9"],
        ),
      ).toBe(true);

      // Removing manual virtual LAN hosts MUST re-sign (preserving SPKI fingerprint)
      // and revoke deleted hosts from the live certificate SANs.
      host.ctx.config.update({
        companion: {
          manualVirtualNetHosts: [],
        },
      });
      await module.refreshManualVirtualNetHosts();

      expect(capturedOptions.length).toBe(3);
      const clearedOpts = capturedOptions[2]!;
      expect(clearedOpts.getManualVirtualNetHosts?.()).toEqual([]);
      expect(clearedOpts.tlsMaterial!.fingerprint).toBe(initialFingerprint);
      expect(clearedOpts.tlsMaterial!.certPem).not.toBe(
        refreshedOpts.tlsMaterial!.certPem,
      );
      const clearedCert = new X509Certificate(clearedOpts.tlsMaterial!.certPem);
      expect(clearedCert.subjectAltName).not.toContain("studio.easytier.local");
      expect(clearedCert.subjectAltName).not.toContain("10.126.126.9");
    } finally {
      await host.stop("quit");
    }
  });

  it("aligns default dual-stack :: listener with IPv6-only Tailscale endpoints and filters IPv6 URLs on IPv4-only bind (#2525)", async () => {
    const ipv6Only = "fd7a:115c:a1e0::6330:f91d";
    const { host, invokeRun } = await createFixture({
      discoverAddresses: () => ({
        lan: [],
        tailscale: [ipv6Only],
        allIps: ["127.0.0.1", "::1", ipv6Only],
      }),
    });

    try {
      await host.start();
      const { port, state } = await enableGatewayOnFreePort(invokeRun, {
        tls: false,
        advertiseMdns: false,
      });
      expect(state.running).toBe(true);
      expect(state.reachableUrls).toEqual([`http://[${ipv6Only}]:${port}`]);

      // Verify actual dual-stack reachability on both IPv4 and IPv6 loopback.
      const [v4Res, v6Res] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/companion/v1/info`),
        fetch(`http://[::1]:${port}/companion/v1/info`),
      ]);
      expect(v4Res.status).toBe(200);
      expect(v6Res.status).toBe(200);
      await v4Res.body?.cancel();
      await v6Res.body?.cancel();
    } finally {
      await host.stop("quit");
    }

    // When bound strictly to IPv4 (0.0.0.0), IPv6-only addresses must not be advertised.
    const ipv4Fixture = await createFixture({
      bindHost: "0.0.0.0",
      discoverAddresses: () => ({
        lan: [],
        tailscale: [ipv6Only],
        allIps: ["127.0.0.1", ipv6Only],
      }),
    });
    try {
      await ipv4Fixture.host.start();
      const { state } = await enableGatewayOnFreePort(ipv4Fixture.invokeRun, {
        tls: false,
        advertiseMdns: false,
      });
      expect(state.running).toBe(true);
      expect(state.reachableUrls).toEqual([]);
    } finally {
      await ipv4Fixture.host.stop("quit");
    }
  });
});
