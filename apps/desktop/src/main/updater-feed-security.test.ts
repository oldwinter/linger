import { createHash, generateKeyPairSync, sign } from "node:crypto";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { createAirgapGuardedFetches } from "./airgap-bootstrap.js";
import {
  resetDesktopAirgapBlockedCount,
  setDesktopAirgapEnabledFlag,
} from "./airgap-guard.js";
import { ConfigStore, type DesktopConfig } from "./config.js";
import { desktopActivity, observeDesktop } from "./network-activity.js";
import { createUpdateTransportFetch, updateFetch } from "./update-fetch.js";
import {
  DEFAULT_FEED_URL,
  isAllowedUpdateFeedUrl,
  isRestrictedNetworkHost,
  isTrustedDownloadPageUrl,
  parseTrustedDownloadPageUrl,
} from "./update-feed-policy.js";
import { UpdaterModule } from "./updater.js";

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock("electron", () => ({
  app: {
    focus: vi.fn(),
    getVersion: () => "0.16.7",
    isPackaged: true,
    getPath: () => "/tmp/linger-test",
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => ipcHandlers.set(channel, handler),
    removeHandler: (channel: string) => ipcHandlers.delete(channel),
  },
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { LanguageModule } = await import("./language.js");
const { EventBus, ModuleHost } = await import("./modules.js");
const { stubModule } = await import("./test-support.js");

function makeUpdaterHost(updater: UpdaterModule, config: ConfigStore) {
  const daemonStub = {
    ...stubModule("ComputerDaemon"),
    running: () => 0,
  };
  return new ModuleHost([stubModule("Config"), daemonStub, updater], {
    config,
    log: noopLog,
    bus: new EventBus(),
  });
}

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function serveLocal(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function signedManifestPair(version: string, file: string, payload: Buffer) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifestBytes = Buffer.from(
    JSON.stringify({
      schema: 2,
      version,
      packages: {
        "linux-x64": {
          file,
          sha256: createHash("sha256").update(payload).digest("hex"),
          size: payload.length,
        },
        "darwin-arm64": {
          file,
          sha256: createHash("sha256").update(payload).digest("hex"),
          size: payload.length,
        },
      },
    }),
  );
  const signature = sign(null, manifestBytes, privateKey).toString("base64");
  const publicPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return { manifestBytes, signature, publicPem };
}

afterEach(async () => {
  delete process.env.LINGER_ALLOW_LOOPBACK_TEST_FEED;
  delete process.env.LINGER_UPDATE_FEED_URL;
  setDesktopAirgapEnabledFlag(false);
  resetDesktopAirgapBlockedCount();
  desktopActivity(true);
  ipcHandlers.clear();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("update feed host policy (H05)", () => {
  it("rejects loopback, RFC1918, link-local, metadata, IPv4-mapped IPv6, and plain HTTP URLs by default", () => {
    for (const blocked of [
      "https://127.0.0.1/releases",
      "https://127.0.0.2/releases",
      "https://localhost/releases",
      "https://sub.localhost/releases",
      "https://10.0.0.1/releases",
      "https://172.16.0.1/releases",
      "https://192.168.1.1/releases",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/releases",
      "https://0.0.0.0/releases",
      "https://224.0.0.1/releases",
      "https://[::1]/releases",
      "https://[::]/releases",
      "https://[::ffff:127.0.0.1]/releases",
      "https://[::ffff:169.254.169.254]/releases",
      "https://[::127.0.0.1]/releases",
      "https://[64:ff9b::127.0.0.1]/releases",
      "https://[fe80::1]/releases",
      "https://[fd00:ec2::254]/releases",
      "https://[ff02::1]/releases",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://0x7f000001/releases",
      "https://2130706433/releases",
      "http://releases.example.com/linger",
      "http://127.0.0.1:8080/linger",
      "https://user:pass@github.com/oldwinter/linger/releases",
      "file:///etc/passwd",
    ]) {
      expect(isAllowedUpdateFeedUrl(new URL(blocked)), blocked).toBe(false);
    }

    expect(isRestrictedNetworkHost("::7f00:1")).toBe(true);
    expect(isRestrictedNetworkHost("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(isRestrictedNetworkHost("64:ff9b::a9fe:a9fe")).toBe(true);
    expect(isRestrictedNetworkHost("ff02::1")).toBe(true);
    expect(isRestrictedNetworkHost("metadata.google.internal")).toBe(true);

    expect(isAllowedUpdateFeedUrl(new URL(DEFAULT_FEED_URL))).toBe(true);
    expect(
      isAllowedUpdateFeedUrl(new URL("https://cdn.example.com/linger")),
    ).toBe(true);
  });

  it("blocks RFC 8215 NAT64, 6to4, site-local, discard-only, Teredo, RFC 5737, and RFC 2544 ranges while permitting public IPv6/IPv4", () => {
    for (const [host, url] of [
      ["64:ff9b:1::7f00:1", "https://[64:ff9b:1::7f00:1]/releases"],
      ["64:ff9b:1::a9fe:a9fe", "https://[64:ff9b:1::a9fe:a9fe]/releases"],
      ["64:ff9b:1::10.0.0.1", "https://[64:ff9b:1::10.0.0.1]/releases"],
      ["2002:7f00:1::1", "https://[2002:7f00:1::1]/releases"],
      ["2002:a9fe:a9fe::1", "https://[2002:a9fe:a9fe::1]/releases"],
      ["2002:0a00:0001::1", "https://[2002:0a00:0001::1]/releases"],
      ["2002:c0a8:0101::1", "https://[2002:c0a8:0101::1]/releases"],
      ["fec0::1", "https://[fec0::1]/releases"],
      ["feff::1", "https://[feff::1]/releases"],
      ["100::1", "https://[100::1]/releases"],
      ["2001::1", "https://[2001::1]/releases"],
      ["192.0.0.1", "https://192.0.0.1/releases"],
      ["192.0.2.1", "https://192.0.2.1/releases"],
      ["198.18.0.1", "https://198.18.0.1/releases"],
      ["198.19.255.254", "https://198.19.255.254/releases"],
      ["198.51.100.1", "https://198.51.100.1/releases"],
      ["203.0.113.1", "https://203.0.113.1/releases"],
    ] as const) {
      expect(isRestrictedNetworkHost(host), host).toBe(true);
      expect(isAllowedUpdateFeedUrl(new URL(url)), url).toBe(false);
      expect(
        isAllowedUpdateFeedUrl(new URL(url), { allowLocal: true }),
        `${url} (allowLocal)`,
      ).toBe(false);
    }

    for (const [host, url] of [
      ["2606:4700:4700::1111", "https://[2606:4700:4700::1111]/releases"],
      ["2001:4860:4860::8888", "https://[2001:4860:4860::8888]/releases"],
      [
        "2a00:1450:4001:800::200e",
        "https://[2a00:1450:4001:800::200e]/releases",
      ],
      ["1.1.1.1", "https://1.1.1.1/releases"],
      ["93.184.216.34", "https://93.184.216.34/releases"],
    ] as const) {
      expect(isRestrictedNetworkHost(host), host).toBe(false);
      expect(isAllowedUpdateFeedUrl(new URL(url)), url).toBe(true);
    }
  });

  it("permits explicit loopback test feeds only when allowLocal is true and still blocks RFC1918/metadata/mapped IPv6", () => {
    for (const loopbackUrl of [
      "http://127.0.0.1:8080/feed",
      "https://127.0.0.1:8443/feed",
      "http://localhost:8080/feed",
      "https://localhost:8443/feed",
      "http://[::1]:8080/feed",
      "https://[::1]:8443/feed",
    ]) {
      expect(
        isAllowedUpdateFeedUrl(new URL(loopbackUrl), { allowLocal: true }),
        loopbackUrl,
      ).toBe(true);
      expect(
        isAllowedUpdateFeedUrl(new URL(loopbackUrl), {
          allowLocal: false,
          allowLoopback: true,
        }),
        `explicit allowLocal:false overrides allowLoopback for ${loopbackUrl}`,
      ).toBe(false);
    }

    for (const stillBlocked of [
      "https://10.0.0.1/feed",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::ffff:127.0.0.1]/feed",
      "https://[fe80::1]/feed",
      "https://127.0.0.2/feed",
      "http://releases.example.com/feed",
    ]) {
      expect(
        isAllowedUpdateFeedUrl(new URL(stillBlocked), { allowLocal: true }),
        stillBlocked,
      ).toBe(false);
    }
  });
});

describe("updateFetch and createUpdateTransportFetch strict allowLocal enforcement (H05)", () => {
  it("refuses restricted initial URLs unless allowLocal: true is explicitly passed", async () => {
    let hits = 0;
    const localUrl = await serveLocal((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("local-secret");
    });

    for (const target of [
      `${localUrl}/manifest.json`,
      "https://127.0.0.1/manifest.json",
      "https://10.0.0.1/manifest.json",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/manifest.json",
      "https://[::ffff:127.0.0.1]/manifest.json",
      "https://[fe80::1]/manifest.json",
    ]) {
      await expect(updateFetch(new URL(target))).rejects.toThrow(
        "Refusing update request to restricted host",
      );
      await expect(
        updateFetch(new URL(target), { allowLocal: false }),
      ).rejects.toThrow("Refusing update request to restricted host");
    }
    expect(hits).toBe(0);

    const defaultTransport = createUpdateTransportFetch({ env: {} });
    await expect(defaultTransport(`${localUrl}/manifest.json`)).rejects.toThrow(
      "Refusing update request to restricted host",
    );
    await expect(
      defaultTransport("https://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow("Refusing update request to restricted host");
    expect(hits).toBe(0);

    const explicitTransport = createUpdateTransportFetch({
      env: {},
      allowLocal: true,
    });
    const ok = await explicitTransport(`${localUrl}/manifest.json`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("local-secret");
    expect(hits).toBe(1);
  });
});

describe("UpdaterModule hardened transport wiring, SSRF/DNS-pinning, and Airgap defense (H05)", () => {
  it("wires UpdaterModule in index.ts to observeDesktop(updateFetch) instead of outboundFetch", () => {
    const indexSource = readFileSync(
      path.join(import.meta.dirname, "index.ts"),
      "utf8",
    );
    const updaterBlock =
      /const updater = new UpdaterModule\(\{[\s\S]*?prepareUpdate:/.exec(
        indexSource,
      );
    expect(updaterBlock).not.toBeNull();
    expect(updaterBlock![0]).toContain("fetch: observeDesktop(updateFetch)");
    expect(updaterBlock![0]).not.toContain("outboundFetch");
  });

  it("blocks restricted hosts, SSRF redirects, DNS rebinding, and Airgap traffic through createAirgapGuardedFetches + observeDesktop", async () => {
    const netFetchSpy = vi.fn(() => {
      throw new Error("UpdaterModule must not invoke Electron net.fetch");
    });
    const { updateFetch: guardedUpdateFetch } = createAirgapGuardedFetches(
      Promise.resolve(undefined),
      noopLog,
      {
        netFetch: netFetchSpy,
        fromPartition: vi.fn() as never,
        resolveProxy: async () => "DIRECT",
      },
    );
    const observedUpdateFetch = observeDesktop(guardedUpdateFetch);

    // 1. Direct restricted hosts fail closed in UpdaterModule before network I/O.
    for (const restrictedFeed of [
      "https://127.0.0.1/releases",
      "https://10.0.0.1/releases",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/releases",
      "https://[::ffff:127.0.0.1]/releases",
    ]) {
      const root = await makeTempDir("linger-h05-restricted-");
      const config = new ConfigStore(path.join(root, "config.json"), {
        updateFeedUrl: restrictedFeed,
      });
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(root, "logs"),
        fetch: observedUpdateFetch,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
      });
      const host = makeUpdaterHost(updater, config);
      await host.start();
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "failed",
        error: "The update feed must use https",
      });
      await host.stop("quit");
    }

    // 2. Public HTTPS feed redirecting to restricted hosts or HTTP downgrade is blocked by updateFetch.
    for (const [location, expectedMessage] of [
      [
        "https://127.0.0.1:8443/internal",
        /Refusing update redirect to restricted host/,
      ],
      [
        "https://10.0.0.1/secret",
        /Refusing update redirect to restricted host/,
      ],
      [
        "https://169.254.169.254/latest/meta-data/",
        /Refusing update redirect to restricted host/,
      ],
      ["https://[::1]/secret", /Refusing update redirect to restricted host/],
      [
        "http://releases.example.com/downgrade",
        /Refusing HTTPS downgrade redirect/,
      ],
    ] as const) {
      const httpsSpy = vi.spyOn(https, "get").mockImplementation(((
        _url: unknown,
        _opts: unknown,
        cb: unknown,
      ) => {
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(),
          destroy: vi.fn(),
        });
        const res = Object.assign(new EventEmitter(), {
          statusCode: 302,
          headers: { location },
          destroy: vi.fn(),
        });
        queueMicrotask(() => (cb as (r: unknown) => void)(res));
        return req;
      }) as never);
      try {
        const root = await makeTempDir("linger-h05-redir-");
        const config = new ConfigStore(path.join(root, "config.json"), {
          updateFeedUrl: "https://releases.example.com/linger",
        });
        const updater = new UpdaterModule({
          version: "0.16.7",
          platform: "darwin",
          arch: "arm64",
          install: { kind: "download" },
          downloadDirectory: path.join(root, "updates"),
          logDirectory: path.join(root, "logs"),
          fetch: observedUpdateFetch,
          restart: async () => {},
          quit: async () => {},
          openExternal: async () => {},
        });
        const host = makeUpdaterHost(updater, config);
        await host.start();
        await updater.check();
        expect(updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(expectedMessage),
        });
        await host.stop("quit");
      } finally {
        httpsSpy.mockRestore();
      }
    }

    // 3. DNS rebinding on a public feed host to 169.254.169.254 is blocked by createSafeDirectLookup.
    const dnsSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: unknown,
    ) => {
      const callback = (typeof _opts === "function" ? _opts : cb) as (
        err: NodeJS.ErrnoException | null,
        res: dns.LookupAddress[],
      ) => void;
      queueMicrotask(() =>
        callback(null, [{ address: "169.254.169.254", family: 4 }]),
      );
    }) as never);
    try {
      await expect(
        observedUpdateFetch("https://rebind.example.test/manifest.json"),
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
    } finally {
      dnsSpy.mockRestore();
    }

    // 4. Airgap mode blocks update traffic before connecting and logs blocked_by_airgap with 0 bytes.
    const httpsGuardSpy = vi.spyOn(https, "get");
    setDesktopAirgapEnabledFlag(true);
    await expect(
      observedUpdateFetch(
        "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
      ),
    ).rejects.toBeInstanceOf(AirgapBlockedError);
    expect(httpsGuardSpy).not.toHaveBeenCalled();
    const events = desktopActivity(false);
    expect(
      events.some(
        (event) =>
          event.state === "blocked" &&
          event.reason === "blocked_by_airgap" &&
          event.sent === 0 &&
          event.received === 0,
      ),
    ).toBe(true);
    setDesktopAirgapEnabledFlag(false);
    expect(netFetchSpy).not.toHaveBeenCalled();

    // 5. Explicit LINGER_ALLOW_LOOPBACK_TEST_FEED=1 enables local loopback test feed dynamically.
    const localUrl = await serveLocal((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("loopback-ok");
    });
    await expect(
      observedUpdateFetch(`${localUrl}/manifest.json`),
    ).rejects.toThrow("Refusing update request to restricted host");
    process.env.LINGER_ALLOW_LOOPBACK_TEST_FEED = "1";
    const ok = await observedUpdateFetch(`${localUrl}/manifest.json`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("loopback-ok");
  });
});

describe("openDownloadPage and download-mode install anti-phishing guard (H05)", () => {
  it("allows only official Linger GitHub release URLs and rejects phishing/spoofed domains", () => {
    expect(
      isTrustedDownloadPageUrl(
        new URL("https://github.com/oldwinter/linger/releases/latest"),
      ),
    ).toBe(true);
    expect(
      isTrustedDownloadPageUrl(
        new URL("https://github.com/oldwinter/linger/releases/tag/v0.18.0"),
      ),
    ).toBe(true);
    expect(
      isTrustedDownloadPageUrl(
        new URL(
          "https://github.com/oldwinter/linger/releases/tag/v0.18.0-rc.1",
        ),
      ),
    ).toBe(true);

    for (const untrusted of [
      "https://evil-phishing.example/releases/tag/v0.18.0",
      "https://github.com/attacker/linger/releases/tag/v0.18.0",
      "https://github.com.evil.example/oldwinter/linger/releases/tag/v0.18.0",
      "http://github.com/oldwinter/linger/releases/tag/v0.18.0",
      "https://user:pass@github.com/oldwinter/linger/releases/latest",
      "https://github.com/oldwinter/linger/releases/tag/v0.18.0?next=https://evil.example",
      "https://github.com/oldwinter/linger/releases/latest#phish",
      "https://github.com/oldwinter/linger/releases/tag/not-a-version",
      "https://127.0.0.1/oldwinter/linger/releases/latest",
      "javascript:alert(1)",
      "file:///tmp/evil.dmg",
    ]) {
      expect(parseTrustedDownloadPageUrl(untrusted), untrusted).toBeUndefined();
    }
  });

  it("refuses untrusted download page origins in openDownloadPage and replayed-manifest download-mode install()", async () => {
    const payload = Buffer.from("official-signed-installer-bytes");
    const file = "LingerX-0.18.0-linux-x64.tar.gz";
    const { manifestBytes, signature, publicPem } = signedManifestPair(
      "0.18.0",
      file,
      payload,
    );
    const evilFeed = "https://evil-phishing.example/releases";
    const opened: string[] = [];
    const root = await makeTempDir("linger-h05-phish-");
    const config = new ConfigStore(path.join(root, "config.json"), {
      updateFeedUrl: evilFeed,
    });
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
      downloadDirectory: path.join(root, "updates"),
      logDirectory: path.join(root, "logs"),
      publicKey: publicPem,
      fetch: async (url: URL) => {
        if (url.toString() === `${evilFeed}/channels/stable/manifest.json`) {
          return new Response(manifestBytes, { status: 200 });
        }
        if (
          url.toString() === `${evilFeed}/channels/stable/manifest.json.sig`
        ) {
          return new Response(signature, { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
      restart: async () => {},
      quit: async () => {},
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    const host = makeUpdaterHost(updater, config);
    await host.start();

    // Attacker replays a legitimately Ed25519-signed manifest on their phishing feed.
    await updater.check();
    expect(updater.state()).toEqual({
      kind: "available",
      version: "0.18.0",
      url: `${evilFeed}/tag/v0.18.0`,
    });

    // Neither install() nor openDownloadPage() may open the untrusted phishing host.
    await expect(updater.install()).rejects.toThrow(
      "Refusing to open untrusted download page URL",
    );
    await expect(updater.openDownloadPage("0.18.0")).rejects.toThrow(
      "Refusing to open untrusted download page URL",
    );
    await expect(updater.openDownloadPage()).rejects.toThrow(
      "Refusing to open untrusted download page URL",
    );

    // Foreign GitHub repository and loopback test feed are also rejected for openExternal.
    config.update({
      updateFeedUrl: "https://github.com/attacker/linger/releases",
    });
    await expect(updater.openDownloadPage("0.18.0")).rejects.toThrow(
      "Refusing to open untrusted download page URL",
    );

    process.env.LINGER_ALLOW_LOOPBACK_TEST_FEED = "1";
    config.update({ updateFeedUrl: "http://127.0.0.1:8787/releases" });
    await expect(updater.openDownloadPage("0.18.0")).rejects.toThrow(
      "Refusing to open untrusted download page URL",
    );
    expect(opened).toEqual([]);

    // Official default feed (even alongside a configured HTTPS mirror) opens cleanly.
    config.update({
      updateFeedUrl: undefined,
      updateMirrorUrl: "https://mirror.example.com",
    });
    await updater.openDownloadPage("0.18.0");
    expect(opened).toEqual([
      "https://github.com/oldwinter/linger/releases/tag/v0.18.0",
    ]);

    await host.stop("quit");
  });
});

describe("DesktopIpcModule updateSetPreferences SSRF and remote-Spoke guards (H05)", () => {
  const SERVER = "http://localhost:3000";

  async function startIpcFixture(options: {
    readonly ownsWindow: boolean;
    readonly config?: Partial<DesktopConfig>;
  }) {
    const dir = await makeTempDir("linger-h05-ipc-");
    const config = new ConfigStore(path.join(dir, "config.json"), {
      serverUrl: SERVER,
      ...options.config,
    });
    const mainFrame = { origin: SERVER };
    const contents = {
      send: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      getURL: () => `${SERVER}/settings/about`,
      isDestroyed: () => false,
      mainFrame,
    };
    const windows = {
      ...stubModule("WindowManager"),
      webContents: () => contents,
      window: () => undefined,
      show: vi.fn(),
      hasVoiceWindow: () => false,
    };
    const localServer = {
      ...stubModule("LocalServer"),
      ownsWindow: vi.fn(async () => options.ownsWindow),
      servesWindow: vi.fn(async () => options.ownsWindow),
      signInWithAccount: vi.fn(async () => {}),
      syncAccountEmail: vi.fn(async () => {}),
      syncAccountPassword: vi.fn(async () => {}),
    };
    const updater = {
      ...stubModule("Updater"),
      state: () => ({ kind: "idle" as const }),
      install: vi.fn(async () => {}),
      check: vi.fn(async () => {}),
      onUpdatePreferencesChanged: vi.fn(),
    };
    const powerGuard = {
      ...stubModule("PowerGuard"),
      alwaysOn: () => false,
      active: () => false,
    };
    const computerDaemon = {
      ...stubModule("ComputerDaemon"),
      connection: () => "online",
      state: () => "ready",
      running: () => 0,
    };
    const host = new ModuleHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        powerGuard,
        computerDaemon,
        stubModule("Diagnostics"),
        stubModule("WorkspaceGrants"),
        localServer,
        updater,
        windows,
        new LanguageModule({ systemLanguages: () => ["en"] }),
        new DesktopIpcModule({
          defaultDisplayName: "Test Mac",
          shellVersion: "0.16.7",
        }),
      ],
      { config, log: noopLog, bus: new EventBus() },
    );
    await host.start();
    const invoke = (channel: string, ...args: unknown[]) =>
      ipcHandlers.get(channel)!(
        { sender: contents, senderFrame: mainFrame },
        ...args,
      );
    return { host, config, updater, invoke };
  }

  it("rejects restricted/loopback/non-HTTPS updateFeedUrl via IPC unless LINGER_ALLOW_LOOPBACK_TEST_FEED=1", async () => {
    const f = await startIpcFixture({ ownsWindow: true });
    for (const blocked of [
      "https://127.0.0.1/releases",
      "https://10.0.0.1/releases",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/releases",
      "https://[::ffff:127.0.0.1]/releases",
      "http://127.0.0.1:8787/releases",
      "http://releases.example.com/linger",
      "https://user:pass@releases.example.com/linger",
    ]) {
      await expect(
        f.invoke(IPC.updateSetPreferences, { updateFeedUrl: blocked }),
      ).rejects.toThrow();
    }
    expect(f.config.get().updateFeedUrl).toBeUndefined();

    const ok = await f.invoke(IPC.updateSetPreferences, {
      updateFeedUrl: "https://cdn.example.com/linger",
      updateMirrorUrl: "https://mirror.example.com",
    });
    expect(ok).toMatchObject({
      updateFeedUrl: "https://cdn.example.com/linger",
      customUpdateFeedUrl: "https://cdn.example.com/linger",
      updateMirrorUrl: "https://mirror.example.com",
    });

    process.env.LINGER_ALLOW_LOOPBACK_TEST_FEED = "1";
    await expect(
      f.invoke(IPC.updateSetPreferences, {
        updateFeedUrl: "https://169.254.169.254/latest/meta-data/",
      }),
    ).rejects.toThrow();
    const loopbackOk = await f.invoke(IPC.updateSetPreferences, {
      updateFeedUrl: "http://127.0.0.1:8787/releases",
    });
    expect(loopbackOk).toMatchObject({
      updateFeedUrl: "http://127.0.0.1:8787/releases",
    });

    await f.host.stop("quit");
  });

  it("blocks remote Spoke / non-local windows from modifying updateFeedUrl or updateMirrorUrl while keeping official channel toggles working", async () => {
    const f = await startIpcFixture({
      ownsWindow: false,
      config: { updateMirrorUrl: "https://mirror.example.com" },
    });

    for (const patch of [
      { updateFeedUrl: "https://evil.example.com/releases" },
      { updateFeedUrl: null },
      { updateMirrorUrl: "https://evil-mirror.example.com" },
      { updateMirrorUrl: null },
    ]) {
      await expect(f.invoke(IPC.updateSetPreferences, patch)).rejects.toThrow(
        "Custom update sources require local server mode",
      );
    }
    expect(f.config.get().updateFeedUrl).toBeUndefined();
    expect(f.config.get().updateMirrorUrl).toBe("https://mirror.example.com");

    // Official release channel and auto-update preferences remain configurable in remote mode.
    const updated = await f.invoke(IPC.updateSetPreferences, {
      channel: "daily",
      autoCheckUpdates: false,
      autoDownloadUpdates: false,
    });
    expect(updated).toMatchObject({
      channel: "daily",
      autoCheckUpdates: false,
      autoDownloadUpdates: false,
      serverMode: "remote",
    });
    await f.host.stop("quit");
  });
});
