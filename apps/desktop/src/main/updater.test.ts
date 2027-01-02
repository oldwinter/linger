import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";

import {
  writeJsonAtomic,
  type LocalReleaseDescriptor,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";
import { BundleStoreModule } from "./bundle-store.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import { ConfigStore, type DesktopConfig } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import { createProxiedFetch } from "./system-proxy.js";
import {
  buildTestZip,
  stubModule,
  tempDirectory,
  testHost,
} from "./test-support.js";
import { updateFetch } from "./update-fetch.js";
import { createDeferred } from "./release-orchestrator-intent.js";
import {
  type SpawnSetup,
  STAGED_METADATA_FILE,
  type UpdateState,
  type UpdaterOptions,
  UpdaterModule,
  appBundleOf,
  parseCodesignDetails,
  updateInstallFor,
  validateTarListing,
  inspectMacAppSigning,
  verifyMacAppBundleSignature,
} from "./updater.js";

const RELEASES = "https://github.com/oldwinter/linger/releases";
const PACKAGE = Buffer.from("new app archive");

function writeValidMacApp(
  appDir: string,
  versionContent: string | Buffer,
): void {
  mkdirSync(path.join(appDir, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    path.join(appDir, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>LingerX</string>
</dict>
</plist>
`,
  );
  const bin = path.join(appDir, "Contents", "MacOS", "LingerX");
  writeFileSync(bin, "#!/bin/sh\necho lingerx\n", { mode: 0o755 });
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  writeFileSync(path.join(appDir, "version"), versionContent);
}

vi.mock("node:fs/promises", { spy: true });
vi.mock("./update-fetch.js", { spy: true });
const { updateFetch: realUpdateFetch } =
  await vi.importActual<typeof import("./update-fetch.js")>(
    "./update-fetch.js",
  );

// Capture unfaked setTimeout so deferred-cleanup helpers wait real wall-clock
// time while tests fake setTimeout and clearTimeout.
const realSetTimeout = globalThis.setTimeout;

const release = (
  version: string,
  {
    body = PACKAGE,
    manifestBody = PACKAGE,
    target = "darwin-arm64",
    file = `LingerX-${version}-macos-arm64.app.tar.gz`,
    feed = RELEASES,
    channel = "stable",
  }: {
    body?: Buffer;
    manifestBody?: Buffer;
    target?: string;
    file?: string;
    feed?: string;
    channel?: "stable" | "daily" | "latest";
  } = {},
) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 2,
      version,
      packages: {
        [target]: {
          file,
          sha256: createHash("sha256").update(manifestBody).digest("hex"),
          size: manifestBody.length,
        },
      },
    }),
  );
  const isGithub = /^https:\/\/github\.com\/.*\/releases\/?$/i.test(feed);
  const manifestDir =
    channel === "latest"
      ? `${feed}/latest/download`
      : isGithub
        ? `${feed}/download/desktop-channel-${channel}`
        : `${feed}/channels/${channel}`;
  const files: Record<string, Buffer> = {
    [`${manifestDir}/manifest.json`]: manifest,
    [`${manifestDir}/manifest.json.sig`]: Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    ),
    [`${feed}/download/v${version}/${file}`]: body,
  };
  const requested: string[] = [];
  const fetch = (async (url: URL) => {
    requested.push(url.toString());
    const content = files[url.toString()];
    return content
      ? new Response(new Uint8Array(content))
      : new Response("missing", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    files,
    requested,
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
};

const setup = async (
  feed: ReturnType<typeof release>,
  options: Partial<UpdaterOptions> = {},
  config: Partial<DesktopConfig> = {},
) => {
  const root = tempDirectory();
  const applications = path.join(root, "Applications");
  const bundle = path.join(applications, "LingerX.app");
  mkdirSync(bundle, { recursive: true });
  writeFileSync(path.join(bundle, "version"), "0.16.7");
  const downloads = path.join(root, "updates");
  const logs = path.join(root, "logs");
  let running = 0;
  let modelInvokes = 0;
  let restarts = 0;
  let quits = 0;
  const opened: string[] = [];
  const announced: UpdateState[] = [];
  const runtime = {
    ...stubModule("ComputerDaemon"),
    running: () => running,
    modelInvokes: () => modelInvokes,
  } as unknown as ComputerDaemonModule;
  const updater = new UpdaterModule({
    version: "0.16.7",
    platform: "darwin",
    arch: "arm64",
    install: { kind: "app-bundle", appBundle: bundle },
    downloadDirectory: downloads,
    logDirectory: logs,
    restart: async () => {
      restarts += 1;
    },
    quit: async () => {
      quits += 1;
    },
    openExternal: async (url) => {
      opened.push(url);
    },
    announce: (state) => announced.push(state),
    fetch: feed.fetch,
    publicKey: feed.publicKey,
    checkDelayMs: 60 * 60_000,
    idleDebounceMs: 0,
    downloadRetryDelayMs: 0,
    // The test archive holds the new version marker, not a real tarball.
    extract: async (archive, directory) => {
      const app = path.join(directory, "LingerX.app");
      writeValidMacApp(app, readFileSync(archive));
    },
    verifyMacAppSignature: async () => {},
    verifyWindowsAppSignature: async () => {},
    ...options,
  });
  const host = testHost([stubModule("Config"), runtime, updater], {
    autoInstallUpdatesWhenIdle: false,
    ...config,
  });
  await host.start();
  const setRunning = (n: number) => {
    running = n;
    host.ctx.bus.emit("runtime.activity", n);
  };
  const setModelInvokes = (n: number) => {
    modelInvokes = n;
    host.ctx.bus.emit("runtime.model_activity", n);
  };
  return {
    host,
    updater,
    bundle,
    applications,
    downloads,
    logs,
    setRunning,
    setModelInvokes,
    opened,
    announced,
    restarts: () => restarts,
    quits: () => quits,
  };
};

describe("UpdaterModule", () => {
  it("installs a verified update from the latest release once running tasks finish", async () => {
    const feed = release("0.17.0");
    const {
      updater,
      bundle,
      applications,
      downloads,
      setRunning,
      restarts,
      host,
      announced,
    } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
      // From the release the signed manifest names, not whatever is latest
      // by the time of the download.
      `${RELEASES}/download/v0.17.0/LingerX-0.17.0-macos-arm64.app.tar.gz`,
    ]);
    expect(announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe("0.16.7");
    expect(readdirSync(applications)).toEqual(["LingerX.app"]);
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.17.0",
      STAGED_METADATA_FILE,
    ]);

    setRunning(1);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(restarts()).toBe(0);

    setRunning(0);
    await waitFor(() => restarts() === 1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    // Both staging and the replaced bundle stay in downloadDirectory, leaving
    // /Applications untouched until the next launch cleans downloadDirectory.
    expect(readdirSync(applications)).toEqual(["LingerX.app"]);
    expect(readdirSync(downloads)).toEqual([
      expect.stringMatching(/^\.LingerX-old-/),
    ]);
    await host.stop("update");
    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(() => readdirSync(downloads).length === 0);
    expect(readdirSync(downloads)).toEqual([]);
    expect(readdirSync(applications)).toEqual(["LingerX.app"]);
    await nextHost.stop("quit");
  });

  it("cancels waiting back to ready and stops running tasks immediately when forced", async () => {
    const feed = release("0.17.0");
    const stopTasksBeforeUpdate = vi.fn(async () => {});
    const { updater, host, setRunning, restarts } = await setup(feed, {
      stopTasksBeforeUpdate,
    });
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

      setRunning(2);
      await updater.install();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });

      // Cancel waiting: returns to ready and detaches the idle trigger.
      updater.cancelWait();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      setRunning(0);
      await Promise.resolve();
      expect(restarts()).toBe(0);
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

      // Enter waiting again while tasks are busy, then force-install immediately.
      setRunning(3);
      await updater.install();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });

      await updater.install({ force: true });
      expect(stopTasksBeforeUpdate).toHaveBeenCalledOnce();
      expect(restarts()).toBe(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("refuses a manifest signed by another key", async () => {
    const feed = {
      ...release("0.17.0"),
      publicKey: release("0.17.0").publicKey,
    };
    const { updater } = await setup(feed);
    await updater.check();
    expectFail(updater, "Update signature does not match", "check");
    expect(feed.requested).toHaveLength(2);
  });

  it("refuses a package that does not match its checksum", async () => {
    const feed = release("0.17.0", { body: Buffer.from("new app archivX") });
    const { updater, downloads, applications } = await setup(feed);
    await updater.check();
    expectFail(
      updater,
      "Update package does not match its checksum",
      "download",
    );
    expect(readdirSync(downloads)).toEqual([]);
    expect(readdirSync(applications)).toEqual(["LingerX.app"]);
    await updater.install();
    expect(updater.state().kind).toBe("failed");
  });

  it("retries a dropped download soon instead of waiting a full interval", async () => {
    const feed = release("0.17.0");
    let drops = 1;
    const flaky = (async (url: URL) => {
      if (url.pathname.endsWith(".tar.gz") && drops-- > 0)
        throw new TypeError("terminated");
      return feed.fetch(url);
    }) as unknown as typeof globalThis.fetch;
    const { updater, host } = await setup(feed, {
      fetch: flaky,
      checkDelayMs: 1,
      retryDelayMs: 1,
      checkIntervalMs: 60 * 60_000,
    });
    await waitFor(() => updater.state().kind === "ready");
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("downloads through Node's HTTP client and fails cleanly when the connection drops mid-package", async () => {
    const feed = release("0.17.0");
    let drops = 1;
    const server = http.createServer((request, response) => {
      const body = feed.files[`https://github.com${request.url}`];
      if (!body) {
        response.writeHead(404, { connection: "close" });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-length": body.length,
        connection: "close",
      });
      if (request.url!.endsWith(".tar.gz") && drops-- > 0)
        response.write(body.subarray(0, 4), () => response.socket?.destroy());
      else response.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The feed stays https; only the host is swapped for the local server.
    vi.mocked(updateFetch).mockImplementation((url, options) =>
      realUpdateFetch(new URL(url.pathname, base), {
        ...options,
        allowLocal: true,
      }),
    );
    vi.stubGlobal("fetch", () => {
      throw new Error("The updater must not use the global fetch");
    });
    try {
      const { updater, downloads } = await setup(feed, {
        fetch: undefined,
        downloadMaxAttempts: 1,
      });
      await updater.check();
      expect(updater.state().kind).toBe("failed");
      // Transient mid-body drop retains the deterministic .part file for resume.
      const entries = readdirSync(downloads);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatch(/\.tar\.gz\.[0-9a-f]{16}\.part$/);
      expect(
        statSync(path.join(downloads, entries[0]!)).size,
      ).toBeLessThanOrEqual(4);
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(
        readdirSync(downloads).filter((name) => name.endsWith(".part")),
      ).toEqual([]);
      expect(readdirSync(downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);
      expect(vi.mocked(updateFetch)).toHaveBeenCalledTimes(6);
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(updateFetch).mockReset();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("applies exponential backoff capped at checkIntervalMs and deduplicates repeated update.check_failed warnings", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      let mode: "offline" | "timeout" | "ok" = "offline";
      const attempts: number[] = [];
      const failingFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) attempts.push(Date.now());
        if (mode === "offline") throw new TypeError("fetch failed");
        if (mode === "timeout") throw new Error("timed out");
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const warnings: Array<{
        event: string;
        fields?: Record<string, unknown>;
      }> = [];
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: failingFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 60_000,
        retryDelayMs: 5 * 60_000,
        checkIntervalMs: 60 * 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const warnSpy = vi
        .spyOn(host.ctx.log, "warn")
        .mockImplementation((event, fields) => {
          warnings.push({ event, fields });
        });
      await host.start();

      // 1st failure at +1m -> next retry in 5m.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toEqual({
        event: "update.check_failed",
        fields: {
          error: "TypeError: fetch failed",
          error_category: "network",
          error_kind: "network",
          background: true,
          url: "https://github.com/oldwinter/linger/releases/download/desktop-channel-stable/manifest.json",
          host: "github.com",
          consecutive_failures: 1,
          retry_ms: 5 * 60_000,
        },
      });

      // 2nd failure at +5m -> next retry in 10m; identical error is deduplicated.
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(attempts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(2);
      expect(warnings).toHaveLength(1);

      // 3rd failure at +10m -> next retry in 20m; still deduplicated.
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(attempts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(3);
      expect(warnings).toHaveLength(1);

      // 4th failure at +20m with a different error -> logs again with suppressed count; next retry 40m.
      mode = "timeout";
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(attempts).toHaveLength(4);
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toEqual({
        event: "update.check_failed",
        fields: {
          error: "Error: timed out",
          error_category: "timeout",
          error_kind: "network",
          background: true,
          url: "https://github.com/oldwinter/linger/releases/download/desktop-channel-stable/manifest.json",
          host: "github.com",
          consecutive_failures: 4,
          retry_ms: 40 * 60_000,
          suppressed_failures: 2,
        },
      });

      // 5th failure at +40m -> capped at checkIntervalMs (60m).
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      expect(attempts).toHaveLength(5);
      expect(warnings).toHaveLength(2);

      // 6th check at +60m succeeds -> resets backoff and failure dedup state.
      mode = "ok";
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
      expect(attempts).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(6);
      expect(updater.state()).toEqual({ kind: "idle" });

      // Next scheduled check after recovery runs at checkIntervalMs (60m);
      // if it fails again, it logs and resets backoff to 5m.
      mode = "offline";
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(attempts).toHaveLength(7);
      expect(warnings).toHaveLength(3);
      expect(warnings[2]).toEqual({
        event: "update.check_failed",
        fields: {
          error: "TypeError: fetch failed",
          error_category: "network",
          error_kind: "network",
          background: true,
          url: "https://github.com/oldwinter/linger/releases/download/desktop-channel-stable/manifest.json",
          host: "github.com",
          consecutive_failures: 1,
          retry_ms: 5 * 60_000,
        },
      });

      warnSpy.mockRestore();
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reschedule or duplicate timers when stop() or stop()/start() races an in-flight check()", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      const gates: Array<() => void> = [];
      let manifestCalls = 0;
      const gatedFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          manifestCalls += 1;
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
          throw new TypeError("fetch failed");
        }
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: gatedFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 1_000,
        retryDelayMs: 5_000,
        checkIntervalMs: 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      await host.start();

      // Trigger first scheduled check and leave it in flight.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manifestCalls).toBe(1);
      expect(gates).toHaveLength(1);

      // Stop while check() is in flight, then settle the check; no retry timer should fire.
      await updater.stop();
      gates.shift()!();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(manifestCalls).toBe(1);

      // Restart, kick off another in-flight check, then stop() + start() before it settles.
      await updater.start(host.ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manifestCalls).toBe(2);
      expect(gates).toHaveLength(1);

      await updater.stop();
      await updater.start(host.ctx);
      // Settle the stale check from the previous generation: it must not schedule a duplicate timer.
      gates.shift()!();
      await vi.advanceTimersByTimeAsync(999);
      expect(manifestCalls).toBe(2);

      // Only the new generation's single timer fires at +1000ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(manifestCalls).toBe(3);
      gates.shift()!();
      await updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards backoff against zero retryDelayMs and large consecutive failure counts", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.16.7");
      const warnings: Array<Record<string, unknown> | undefined> = [];
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(tempDirectory(), "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: async () => {
          throw new TypeError("offline");
        },
        publicKey: feed.publicKey,
        checkDelayMs: 60_000,
        retryDelayMs: 0,
        checkIntervalMs: 60_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const warnSpy = vi
        .spyOn(host.ctx.log, "warn")
        .mockImplementation((_event, fields) => {
          warnings.push(fields);
        });
      await host.start();
      await updater.check();
      expect(warnings[0]?.retry_ms).toBe(0);
      expect(Number.isFinite(warnings[0]?.retry_ms)).toBe(true);
      warnSpy.mockRestore();
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays idle when the latest release is not newer", async () => {
    const feed = release("0.16.7");
    const { updater } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(feed.requested).toHaveLength(2);
  });

  it("updates a prerelease to its release", async () => {
    const feed = release("0.16.7");
    const { updater } = await setup(feed, { version: "0.16.7-rc.2" });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.16.7" });
  });

  it("stays idle when the latest release has no manifest", async () => {
    const feed = release("0.17.0");
    delete feed.files[
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`
    ];
    const { updater, announced } = await setup(feed);
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(announced).toEqual([]);
  });

  it("reads the feed the config names and refuses one without https", async () => {
    const own = "https://releases.example.com/linger";
    const feed = release("0.17.0", { feed: own });
    const { updater } = await setup(feed, {}, { updateFeedUrl: own });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested[0]).toBe(`${own}/channels/stable/manifest.json`);

    const plain = await setup(
      release("0.17.0"),
      {},
      { updateFeedUrl: "http://releases.example.com/linger" },
    );
    await plain.updater.check();
    expectFail(plain.updater, "The update feed must use https", "check");
  });

  it("runs prepareUpdate on the staged app bundle before announcing ready", async () => {
    const feed = release("0.17.0");
    const order: string[] = [];
    const prepared: string[] = [];
    const { updater, applications, downloads, announced } = await setup(feed, {
      announce: (state) => {
        order.push(`announce:${state.kind}`);
      },
      prepareUpdate: async (stagedPath, signal) => {
        expect(signal.aborted).toBe(false);
        expect(updater.state()).toMatchObject({
          kind: "downloading",
          version: "0.17.0",
          progress: {
            bytesDownloaded: 15,
            bytesTotal: 15,
          },
        });
        expect(announced).toEqual([]);
        prepared.push(stagedPath);
        order.push("prepare");
      },
    });
    await updater.check();
    expect(prepared).toEqual([
      path.join(downloads, ".LingerX-update-0.17.0", "LingerX.app"),
    ]);
    expect(readdirSync(applications)).toEqual(["LingerX.app"]);
    expect(order).toEqual(["prepare", "announce:ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
  });

  it("does not announce an update that would strand a local model installation", async () => {
    const { RequiredKitUpdateError } = await import("./update-download.js");
    const { updater, announced } = await setup(release("0.17.0"), {
      prepareUpdate: async () => {
        throw new RequiredKitUpdateError("missing verified Kit");
      },
    });
    await updater.check();
    expect(updater.state().kind).not.toBe("ready");
    expect(announced).not.toContainEqual({ kind: "ready", version: "0.17.0" });
  });

  it("still announces ready when prepareUpdate fails", async () => {
    const feed = release("0.17.0");
    const warnings: Array<{ event: string; fields?: unknown }> = [];
    const { updater, host, announced } = await setup(feed, {
      prepareUpdate: async () => {
        throw new Error("mirror down");
      },
    });
    const spy = vi
      .spyOn(host.ctx.log, "warn")
      .mockImplementation((event, fields) => {
        warnings.push({ event, fields });
      });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    expect(warnings).toEqual([
      {
        event: "update.prepare_failed",
        fields: { version: "0.17.0", error: "Error: mirror down" },
      },
    ]);
    spy.mockRestore();
  });

  it("aborts an active prepareUpdate on stop() without announcing ready", async () => {
    const feed = release("0.17.0");
    let releasePrepare!: () => void;
    let preparedSignal: AbortSignal | undefined;
    const { updater, announced } = await setup(feed, {
      prepareUpdate: async (_stagedPath, signal) => {
        preparedSignal = signal;
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
      },
    });
    const checking = updater.check();
    await waitFor(() => preparedSignal !== undefined);
    await updater.stop();
    expect(preparedSignal!.aborted).toBe(true);
    releasePrepare();
    await checking;
    expect(announced).toEqual([]);
    expect(updater.state()).toMatchObject({
      kind: "downloading",
      version: "0.17.0",
      progress: {
        bytesDownloaded: 15,
        bytesTotal: 15,
      },
    });
  });

  it("stages and swaps macOS updates inside downloadDirectory with zero temporary entries in /Applications", async () => {
    const snapshots: string[][] = [];
    const feed = release("0.17.0");
    let applicationsDir = "";
    const {
      updater,
      bundle,
      applications,
      downloads,
      setRunning,
      restarts,
      host,
    } = await setup(feed, {
      extract: async (archive, directory) => {
        snapshots.push(readdirSync(applicationsDir));
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, readFileSync(archive));
      },
      prepareUpdate: async () => {
        snapshots.push(readdirSync(applicationsDir));
      },
    });
    applicationsDir = applications;

    await updater.check();
    snapshots.push(readdirSync(applications));
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.17.0",
      STAGED_METADATA_FILE,
    ]);

    setRunning(1);
    await updater.install();
    snapshots.push(readdirSync(applications));

    setRunning(0);
    await waitFor(() => restarts() === 1);
    snapshots.push(readdirSync(applications));

    for (const entries of snapshots) {
      expect(entries).toEqual(["LingerX.app"]);
    }
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    expect(readdirSync(downloads)).toEqual([
      expect.stringMatching(/^\.LingerX-old-/),
    ]);
    await host.stop("update");

    // A malformed archive without LingerX.app cleans both archive and stage in downloadDirectory.
    const bad = await setup(release("0.17.0"), {
      extract: async () => {},
    });
    await bad.updater.check();
    expectFail(bad.updater, "Update package has no app", "install");
    expect(readdirSync(bad.downloads)).toEqual([]);
    expect(readdirSync(bad.applications)).toEqual(["LingerX.app"]);
    await bad.host.stop("quit");
  });

  it("falls back to staging and swapping in /Applications across volumes and restores LingerX.app if the second rename fails", async () => {
    const { stat: realStat, rename: realRename } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );

    // 1. Mismatched stat.dev at #extract time stages and swaps inside /Applications without EXDEV.
    const devRun = await setup(release("0.17.0"));
    const statSpy = vi
      .spyOn(fsPromises, "stat")
      .mockImplementation(async (target, options) => {
        const stats = await realStat(target, options as never);
        const resolved = path.resolve(String(target));
        const dev = resolved.startsWith(path.resolve(devRun.applications))
          ? 77
          : 11;
        return Object.assign(
          Object.create(Object.getPrototypeOf(stats)),
          stats,
          {
            dev,
          },
        );
      });
    const strictRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const fromInApps = path
          .resolve(String(oldPath))
          .startsWith(path.resolve(devRun.applications));
        const toInApps = path
          .resolve(String(newPath))
          .startsWith(path.resolve(devRun.applications));
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await devRun.updater.check();
      expect(devRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      expect(readdirSync(devRun.downloads)).toEqual([STAGED_METADATA_FILE]);
      expect(readdirSync(devRun.applications).sort()).toEqual([
        ".LingerX-update-0.17.0",
        "LingerX.app",
      ]);
      await devRun.updater.install();
      expect(devRun.restarts()).toBe(1);
      expect(readFileSync(path.join(devRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(readdirSync(devRun.applications).sort()).toEqual([
        expect.stringMatching(/^\.LingerX-old-/),
        "LingerX.app",
      ]);
    } finally {
      strictRenameSpy.mockRestore();
      statSpy.mockRestore();
      await devRun.host.stop("update");
    }

    // 2. Runtime EXDEV during #swap when staged in downloadDirectory copies preserving symlinks and swaps cleanly.
    const exdevRun = await setup(release("0.17.0"), {
      extract: async (archive, directory) => {
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, readFileSync(archive));
        symlinkSync("version", path.join(app, "Current"));
      },
    });
    await exdevRun.updater.check();
    expect(readdirSync(exdevRun.downloads).sort()).toEqual([
      ".LingerX-update-0.17.0",
      STAGED_METADATA_FILE,
    ]);
    const exdevRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const fromInApps = path
          .resolve(String(oldPath))
          .startsWith(path.resolve(exdevRun.applications));
        const toInApps = path
          .resolve(String(newPath))
          .startsWith(path.resolve(exdevRun.applications));
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await exdevRun.updater.install();
      expect(exdevRun.restarts()).toBe(1);
      expect(readFileSync(path.join(exdevRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(
        lstatSync(path.join(exdevRun.bundle, "Current")).isSymbolicLink(),
      ).toBe(true);
      expect(readdirSync(exdevRun.downloads)).toEqual([]);
      expect(readdirSync(exdevRun.applications).sort()).toEqual([
        expect.stringMatching(/^\.LingerX-old-/),
        "LingerX.app",
      ]);
    } finally {
      exdevRenameSpy.mockRestore();
      await exdevRun.host.stop("update");
    }

    // 3. Same-volume failed second rename restores /Applications/LingerX.app from downloadDirectory backup.
    const rollbackRun = await setup(release("0.17.0"));
    await rollbackRun.updater.check();
    const stagedBundlePath = path.join(
      rollbackRun.downloads,
      ".LingerX-update-0.17.0",
      "LingerX.app",
    );
    const rollbackRenameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        if (
          path.resolve(String(oldPath)) === path.resolve(stagedBundlePath) &&
          path.resolve(String(newPath)) === path.resolve(rollbackRun.bundle)
        ) {
          throw Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await rollbackRun.updater.install();
      expectFail(
        rollbackRun.updater,
        "Error: EACCES: permission denied",
        "install",
      );
      expect(rollbackRun.restarts()).toBe(0);
      expect(existsSync(rollbackRun.bundle)).toBe(true);
      expect(
        readFileSync(path.join(rollbackRun.bundle, "version"), "utf8"),
      ).toBe("0.16.7");
      expect(readdirSync(rollbackRun.applications)).toEqual(["LingerX.app"]);
    } finally {
      rollbackRenameSpy.mockRestore();
      await rollbackRun.host.stop("quit");
    }

    // 4. Cross-volume fallback failed second rename also restores /Applications/LingerX.app and cleans temporary stage.
    const crossRollback = await setup(release("0.17.0"));
    await crossRollback.updater.check();
    const crossRollbackSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        const resolvedOld = path.resolve(String(oldPath));
        const resolvedNew = path.resolve(String(newPath));
        const fromInApps = resolvedOld.startsWith(
          path.resolve(crossRollback.applications),
        );
        const toInApps = resolvedNew.startsWith(
          path.resolve(crossRollback.applications),
        );
        if (fromInApps !== toInApps) {
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        }
        if (
          resolvedNew === path.resolve(crossRollback.bundle) &&
          path
            .basename(path.dirname(resolvedOld))
            .startsWith(".LingerX-update-")
        ) {
          throw Object.assign(new Error("EACCES: fallback promotion denied"), {
            code: "EACCES",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      await crossRollback.updater.install();
      expectFail(
        crossRollback.updater,
        "Error: EACCES: fallback promotion denied",
        "install",
      );
      expect(crossRollback.restarts()).toBe(0);
      expect(existsSync(crossRollback.bundle)).toBe(true);
      expect(
        readFileSync(path.join(crossRollback.bundle, "version"), "utf8"),
      ).toBe("0.16.7");
      expect(readdirSync(crossRollback.applications)).toEqual(["LingerX.app"]);
    } finally {
      crossRollbackSpy.mockRestore();
      await crossRollback.host.stop("quit");
    }
  });

  it("never renames LingerX.app when the staged macOS bundle was deleted or replaced before install()", async () => {
    const run = await setup(release("0.17.0"));
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    // Simulate a cache cleaner removing .LingerX-update-0.17.0 in downloadDirectory while waiting to restart.
    rmSync(path.join(run.downloads, ".LingerX-update-0.17.0"), {
      recursive: true,
      force: true,
    });
    const renameSpy = vi.spyOn(fsPromises, "rename");
    renameSpy.mockClear();
    try {
      await run.updater.install();
      expectFail(
        run.updater,
        "Staged update is missing; check for updates again.",
        "install",
      );
      expect(renameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(existsSync(run.bundle)).toBe(true);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
      expect(readdirSync(run.applications)).toEqual(["LingerX.app"]);
    } finally {
      renameSpy.mockRestore();
    }

    // Because #staged was cleared and state moved to failed, check() can stage cleanly again.
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    // Replacing staged LingerX.app with a symlink is also rejected without touching /Applications/LingerX.app.
    const stagedApp = path.join(
      run.downloads,
      ".LingerX-update-0.17.0",
      "LingerX.app",
    );
    const Decoy = path.join(tempDirectory(), "Decoy.app");
    mkdirSync(Decoy, { recursive: true });
    rmSync(stagedApp, { recursive: true, force: true });
    symlinkSync(Decoy, stagedApp, "dir");

    const symlinkRenameSpy = vi.spyOn(fsPromises, "rename");
    symlinkRenameSpy.mockClear();
    try {
      await run.updater.install();
      expectFail(
        run.updater,
        "Staged update is missing; check for updates again.",
        "install",
      );
      expect(symlinkRenameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
    } finally {
      symlinkRenameSpy.mockRestore();
    }

    // Replacing the .LingerX-update-0.17.0 wrapper itself with a symlink to a directory containing a real LingerX.app is also rejected.
    await run.updater.check();
    expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    const stagedWrapper = path.join(run.downloads, ".LingerX-update-0.17.0");
    const externalWrapper = path.join(tempDirectory(), "external-stage");
    mkdirSync(path.join(externalWrapper, "LingerX.app"), { recursive: true });
    rmSync(stagedWrapper, { recursive: true, force: true });
    symlinkSync(externalWrapper, stagedWrapper, "dir");

    const wrapperRenameSpy = vi.spyOn(fsPromises, "rename");
    wrapperRenameSpy.mockClear();
    try {
      await run.updater.install();
      expectFail(
        run.updater,
        "Staged update is missing; check for updates again.",
        "install",
      );
      expect(wrapperRenameSpy).not.toHaveBeenCalled();
      expect(run.restarts()).toBe(0);
      expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
    } finally {
      wrapperRenameSpy.mockRestore();
      await run.host.stop("quit");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "falls back to a same-directory backup when a 0o555 LingerX.app sits inside a writable /Applications directory",
    async () => {
      const feed = release("0.17.0");
      const run = await setup(feed);
      chmodSync(run.bundle, 0o555);
      try {
        await run.updater.check();
        expect(run.updater.state()).toEqual({
          kind: "ready",
          version: "0.17.0",
        });
        expect(readdirSync(run.downloads).sort()).toEqual([
          ".LingerX-update-0.17.0",
          STAGED_METADATA_FILE,
        ]);
        expect(readdirSync(run.applications)).toEqual(["LingerX.app"]);

        await run.updater.install();
        expect(run.restarts()).toBe(1);
        expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
          PACKAGE.toString(),
        );
        expect(readdirSync(run.downloads)).toEqual([]);
        expect(readdirSync(run.applications).sort()).toEqual([
          expect.stringMatching(/^\.LingerX-old-/),
          "LingerX.app",
        ]);
      } finally {
        for (const entry of readdirSync(run.applications)) {
          chmodSync(path.join(run.applications, entry), 0o755);
        }
        await run.host.stop("update");
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails early in check() without downloading or announcing ready when /Applications is not writable",
    async () => {
      const feed = release("0.17.0");
      const prepareUpdate = vi.fn(async () => {});
      const run = await setup(feed, { prepareUpdate });
      chmodSync(run.applications, 0o555);
      try {
        await run.updater.check();
        expect(run.updater.state().kind).toBe("failed");
        expect(feed.requested).toEqual([
          `${RELEASES}/download/desktop-channel-stable/manifest.json`,
          `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
        ]);
        expect(prepareUpdate).not.toHaveBeenCalled();
        expect(run.announced).toEqual([]);
        expect(existsSync(run.downloads)).toBe(false);
      } finally {
        chmodSync(run.applications, 0o755);
        await run.host.stop("quit");
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "copies via /usr/bin/ditto on cross-volume EXDEV when using real macOS archive extraction",
    async () => {
      const { rename: realRename } =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      const archiveRoot = tempDirectory();
      const sourceBundle = path.join(archiveRoot, "LingerX.app");
      writeValidMacApp(sourceBundle, "0.17.0-ditto");
      symlinkSync("version", path.join(sourceBundle, "Current"));
      const tarPath = path.join(archiveRoot, "app.tar.gz");
      execFileSync("/usr/bin/tar", [
        "-czf",
        tarPath,
        "-C",
        archiveRoot,
        "LingerX.app",
      ]);
      const tarBytes = readFileSync(tarPath);

      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const file = "LingerX-0.17.0-macos-arm64.app.tar.gz";
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: "0.17.0",
          packages: {
            "darwin-arm64": {
              file,
              sha256: createHash("sha256").update(tarBytes).digest("hex"),
              size: tarBytes.length,
            },
          },
        }),
      );
      const files: Record<string, Buffer> = {
        [`${RELEASES}/download/desktop-channel-stable/manifest.json`]: manifest,
        [`${RELEASES}/download/desktop-channel-stable/manifest.json.sig`]:
          Buffer.from(sign(null, manifest, privateKey).toString("base64")),
        [`${RELEASES}/download/v0.17.0/${file}`]: tarBytes,
      };
      const darwinFeed = {
        fetch: (async (url: URL) => {
          const content = files[url.toString()];
          return content
            ? new Response(new Uint8Array(content))
            : new Response("missing", { status: 404 });
        }) as unknown as typeof globalThis.fetch,
        files,
        requested: [] as string[],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      };

      const run = await setup(darwinFeed, { extract: undefined });
      await run.updater.check();
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

      const renameSpy = vi
        .spyOn(fsPromises, "rename")
        .mockImplementation(async (oldPath, newPath) => {
          const fromInApps = path
            .resolve(String(oldPath))
            .startsWith(path.resolve(run.applications));
          const toInApps = path
            .resolve(String(newPath))
            .startsWith(path.resolve(run.applications));
          if (fromInApps !== toInApps) {
            throw Object.assign(new Error("EXDEV: cross-device link"), {
              code: "EXDEV",
            });
          }
          return realRename(oldPath, newPath);
        });
      try {
        await run.updater.install();
        expect(run.restarts()).toBe(1);
        expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
          "0.17.0-ditto",
        );
        expect(
          lstatSync(path.join(run.bundle, "Current")).isSymbolicLink(),
        ).toBe(true);
        expect(readdirSync(run.downloads)).toEqual([]);
      } finally {
        renameSpy.mockRestore();
        await run.host.stop("update");
      }
    },
  );
});

describe("UpdaterModule with the Windows setup program", () => {
  const SETUP = "LingerX-0.17.0-windows-x64-setup.exe";
  const windows = async (spawn: SpawnSetup) => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    return {
      feed,
      ...(await setup(feed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
      })),
    };
  };
  const recorder = () => {
    const calls: { file: string; args: readonly string[]; options: object }[] =
      [];
    const spawn: SpawnSetup = (file, args, options) => {
      calls.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    return { calls, spawn };
  };

  it("runs the verified setup program silently once tasks finish, then quits", async () => {
    const { calls, spawn } = recorder();
    const { updater, downloads, feed, setRunning, quits, restarts } =
      await windows(spawn);
    await updater.check();
    expect(feed.requested.at(-1)).toBe(`${RELEASES}/download/v0.17.0/${SETUP}`);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      SETUP,
      STAGED_METADATA_FILE,
    ]);

    setRunning(2);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(calls).toEqual([]);

    setRunning(0);
    await waitFor(() => quits() === 1);
    expect(calls).toEqual([
      {
        file: path.join(downloads, SETUP),
        args: ["/update", "/relaunch"],
        options: { detached: true, stdio: "ignore" },
      },
    ]);
    expect(restarts()).toBe(0);
  });

  it("isolates Windows setup launch through the bundled daemon helper when available", async () => {
    const { calls, spawn } = recorder();
    const daemon =
      "C:\\Linger\\resources\\computer\\linger-computer-daemon.exe";
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    const { updater, downloads, quits } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      daemonExecutable: daemon,
      daemonExists: (file) => file === daemon,
      spawn,
    });
    await updater.check();
    await updater.install();
    await waitFor(() => quits() === 1);
    expect(calls).toEqual([
      {
        file: daemon,
        args: [
          "exec-isolated",
          "--detached",
          "--windowed",
          "--no-stdio",
          "--",
          path.join(downloads, SETUP),
          "/update",
          "/relaunch",
        ],
        options: { detached: true, stdio: "ignore", windowsHide: true },
      },
    ]);
  });

  it("does not run a setup program that changed after its download", async () => {
    const { calls, spawn } = recorder();
    const { updater, downloads, quits } = await windows(spawn);
    await updater.check();
    writeFileSync(path.join(downloads, SETUP), "something else");
    await updater.install();
    expectFail(
      updater,
      "Update package does not match its checksum",
      "install",
    );
    expect(calls).toEqual([]);
    expect(quits()).toBe(0);
  });

  it("stays when the setup program cannot start", async () => {
    const spawn: SpawnSetup = () => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("error", new Error("spawn EACCES")));
      return child;
    };
    const { updater, quits } = await windows(spawn);
    await updater.check();
    await updater.install();
    expectFail(updater, "Error: spawn EACCES", "install");
    expect(quits()).toBe(0);
  });

  it("does not invoke prepareUpdate for windows-setup updates", async () => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    const prepareUpdate = vi.fn(async () => {});
    const { updater } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: recorder().spawn,
      prepareUpdate,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(prepareUpdate).not.toHaveBeenCalled();
  });

  it("protects a staged Windows setup EXE during pruneStaleUpdateDownloads while pruning expired downloads (P1-1)", async () => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    const { updater, downloads } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: recorder().spawn,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const stagedExe = path.join(downloads, SETUP);
    const expiredExe = path.join(
      downloads,
      "LingerX-0.14.0-windows-x64-setup.exe",
    );
    await fsPromises.writeFile(expiredExe, Buffer.alloc(4_096, 0x42));

    const inspected = await updater.inspectStaleUpdateDownloads();
    expect(inspected.reclaimableBytes).toBe(4_096);
    expect(inspected.cleanableItems).toBe(1);
    expect(inspected.protectedItems).toBeGreaterThanOrEqual(1);

    const pruned = await updater.pruneStaleUpdateDownloads();
    expect(pruned.freedBytes).toBe(4_096);
    expect(pruned.cleanedItems).toBe(1);
    expect(pruned.skippedActiveItems).toBeGreaterThanOrEqual(1);
    expect(pruned.errors).toEqual([]);

    // Staged Windows setup EXE MUST survive untouched while expired installer is removed.
    await expect(fsPromises.access(stagedExe)).resolves.toBeUndefined();
    await expect(fsPromises.access(expiredExe)).rejects.toThrow();
  });

  it("keeps staged Windows setup EXE protected after install() spawns proxy and clears #staged, re-checks canCleanupReplacedBundles, and honors shared scan budget (P1-2, P2-1)", async () => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    let allowReplaced = true;
    let canCleanupCalls = 0;
    const rec = recorder();
    const { updater, downloads } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      daemonExecutable:
        "C:\\Program Files\\LingerX\\linger-computer-daemon.exe",
      daemonExists: () => true,
      spawn: rec.spawn,
      quit: async () => {},
      canCleanupReplacedBundles: () => {
        canCleanupCalls += 1;
        return allowReplaced;
      },
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const stagedExe = path.join(downloads, SETUP);
    const oldBundle = path.join(downloads, ".LingerX-old-0.16.0");
    await fsPromises.mkdir(oldBundle, { recursive: true });
    await fsPromises.writeFile(
      path.join(oldBundle, "marker.bin"),
      Buffer.alloc(1_024, 0x55),
    );
    const staleA = path.join(downloads, "stale-a.bin");
    const staleB = path.join(downloads, "stale-b.bin");
    await fsPromises.writeFile(staleA, Buffer.alloc(512, 0x31));
    await fsPromises.writeFile(staleB, Buffer.alloc(512, 0x32));

    // 1. Shared budget truncation (P2-1): budget of 1 entry must stop early and report truncated=true.
    const tightBudget = {
      remainingEntries: 1,
      deadlineMs: Date.now() + 10_000,
      truncated: false,
    };
    const truncatedInspect =
      await updater.inspectStaleUpdateDownloads(tightBudget);
    expect(truncatedInspect.truncated).toBe(true);
    expect(tightBudget.truncated).toBe(true);

    // 2. install() spawns the isolated daemon proxy and clears this.#staged,
    //    but stagedExe MUST remain pinned in #activePaths so prune cannot delete it!
    await updater.install();
    expect(rec.calls).toHaveLength(1);

    // Flip canCleanupReplacedBundles to false BEFORE pruning -> .LingerX-old-* must be preserved!
    allowReplaced = false;
    const callsBeforePrune = canCleanupCalls;
    const pruned = await updater.pruneStaleUpdateDownloads();
    expect(canCleanupCalls).toBeGreaterThan(callsBeforePrune);
    expect(pruned.freedBytes).toBe(1_024); // only staleA + staleB
    expect(pruned.cleanedItems).toBe(2);

    // Both the launched staged Windows setup EXE AND deferred .LingerX-old-* MUST survive!
    await expect(fsPromises.access(stagedExe)).resolves.toBeUndefined();
    await expect(
      fsPromises.access(path.join(oldBundle, "marker.bin")),
    ).resolves.toBeUndefined();
    await expect(fsPromises.access(staleA)).rejects.toThrow();
    await expect(fsPromises.access(staleB)).rejects.toThrow();
  });

  it("re-verifies canCleanupReplacedBundles mid-tree and before onCleanupReplacedBundlesAllowed, enforces deadline in per-item loop, and never counts ENOENT as removed (P1-3, P2-1, P2-3)", async () => {
    const feed = release("0.17.0", { target: "win32-x64", file: SETUP });
    let allowCalls = 0;
    let flipAfterN = 2;
    const onAllowed = vi.fn();
    const nowMs = 1_000;
    const { updater, downloads } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: recorder().spawn,
      now: () => nowMs,
      canCleanupReplacedBundles: () => {
        allowCalls += 1;
        return allowCalls <= flipAfterN;
      },
      onCleanupReplacedBundlesAllowed: onAllowed,
    });

    // 1. P1-3: Replaced bundle with multiple files; permission flips false mid-delete!
    const oldBundle = path.join(downloads, ".LingerX-old-0.15.0");
    await fsPromises.mkdir(oldBundle, { recursive: true });
    await fsPromises.writeFile(
      path.join(oldBundle, "a.bin"),
      Buffer.alloc(256, 0x61),
    );
    await fsPromises.writeFile(
      path.join(oldBundle, "b.bin"),
      Buffer.alloc(256, 0x62),
    );
    await fsPromises.writeFile(
      path.join(oldBundle, "c.bin"),
      Buffer.alloc(256, 0x63),
    );

    // During pruneStaleUpdateDownloads: allowCalls=1 (collect plan -> true),
    // allowCalls=2 (pre-delete check -> true), allowCalls=3 (mid-tree shouldContinue -> false -> abort!).
    flipAfterN = 2;
    const pruneRes = await updater.pruneStaleUpdateDownloads();
    expect(pruneRes.cleanedItems).toBe(0);
    expect(pruneRes.skippedActiveItems).toBeGreaterThanOrEqual(1);
    // Bundle directory and at least one file MUST still exist because mid-tree guard aborted!
    const remaining = await fsPromises.readdir(oldBundle);
    expect(remaining.length).toBeGreaterThanOrEqual(2);

    // 2. P1-3: Automatic cleanup (via requestDeferredCleanup) MUST re-check
    //    canCleanupReplacedBundles before deleting and before invoking onCleanupReplacedBundlesAllowed!
    allowCalls = 0;
    // Allow initial requestDeferredCleanup() entry guard + directory enumeration check,
    // then flip false right before deleting leftover and before onAllowed callback!
    flipAfterN = 2;
    updater.requestDeferredCleanup();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onAllowed).not.toHaveBeenCalled();
    await expect(fsPromises.access(oldBundle)).resolves.toBeUndefined();

    // 3. P2-3: Per-item inspection loop MUST honor budget.deadlineMs after directory enumeration.
    await fsPromises.writeFile(
      path.join(downloads, "expired-1.bin"),
      Buffer.alloc(128, 0x70),
    );
    await fsPromises.writeFile(
      path.join(downloads, "expired-2.bin"),
      Buffer.alloc(128, 0x71),
    );
    const expiredDeadlineBudget = {
      remainingEntries: 100,
      deadlineMs: nowMs - 1, // already past deadline!
      truncated: false,
    };
    const deadlineInspect = await updater.inspectStaleUpdateDownloads(
      expiredDeadlineBudget,
    );
    expect(deadlineInspect.truncated).toBe(true);
    expect(expiredDeadlineBudget.truncated).toBe(true);

    // 4. P2-1: Concurrent ENOENT during pruneStaleUpdateDownloads never counts as removed.
    const racingFile = path.join(downloads, "vanish-race.bin");
    await fsPromises.writeFile(racingFile, Buffer.alloc(512, 0x72));
    await fsPromises.rm(oldBundle, { recursive: true, force: true });
    await fsPromises.rm(path.join(downloads, "expired-1.bin"), { force: true });
    await fsPromises.rm(path.join(downloads, "expired-2.bin"), { force: true });
    await fsPromises.unlink(racingFile);
    const emptyPrune = await updater.pruneStaleUpdateDownloads();
    expect(emptyPrune.cleanedItems).toBe(0);
    expect(emptyPrune.freedBytes).toBe(0);
  });

  it("removes replaced macOS app bundles containing internal framework symlinks without following targets (P2-3)", async () => {
    if (process.platform === "win32") return;
    const feed = release("0.17.0");
    const { updater, downloads } = await setup(feed, {
      platform: "darwin",
      arch: "arm64",
      canCleanupReplacedBundles: () => true,
    });

    const outsideDir = tempDirectory();
    const outsideSecret = path.join(outsideDir, "precious.txt");
    await fsPromises.writeFile(outsideSecret, "do-not-touch");

    const oldMacBundle = path.join(
      downloads,
      ".LingerX-old-0.15.0",
      "LingerX.app",
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
    );
    await fsPromises.mkdir(path.join(oldMacBundle, "Versions", "A"), {
      recursive: true,
    });
    await fsPromises.writeFile(
      path.join(oldMacBundle, "Versions", "A", "Electron"),
      Buffer.alloc(1_024, 0x45),
    );
    // Legitimate macOS framework internal symlink + external symlink (must unlink link only, NEVER follow!).
    await fsPromises.symlink(
      "A",
      path.join(oldMacBundle, "Versions", "Current"),
    );
    await fsPromises.symlink(
      outsideDir,
      path.join(oldMacBundle, "ExternalTargetLink"),
    );

    const pruned = await updater.pruneStaleUpdateDownloads();
    expect(pruned.cleanedItems).toBe(1);
    expect(pruned.freedBytes).toBe(1_024);
    expect(pruned.errors).toEqual([]);

    // Entire .LingerX-old-0.15.0 bundle is gone while outsideSecret is 100% untouched!
    await expect(
      fsPromises.access(path.join(downloads, ".LingerX-old-0.15.0")),
    ).rejects.toThrow();
    await expect(fsPromises.readFile(outsideSecret, "utf8")).resolves.toBe(
      "do-not-touch",
    );
  });
});

describe("UpdaterModule with Windows archive self-update", () => {
  const SETUP = "Linger-0.17.0-windows-x64-setup.exe";
  const ARCHIVE = "Linger-0.17.0-windows-x64-portable.zip";
  const SETUP_BODY = Buffer.from("windows setup exe");
  const HELPER_BODY = Buffer.from("MZ-fake-daemon-helper");
  const ARCHIVE_BODY = buildTestZip([
    { name: "Linger/LingerX.exe", data: "MZ-new-linger" },
    { name: "Linger/resources/launcher/LingerX.exe", data: "MZ-new-launcher" },
    { name: "Linger/resources/app.asar", data: "ASAR-new-linger" },
    {
      name: "Linger/resources/computer/linger-computer-daemon.exe",
      data: HELPER_BODY,
    },
  ]);

  const windowsRelease = (
    version: string,
    {
      includeArchive = true,
      archiveBody = ARCHIVE_BODY,
      setupBody = SETUP_BODY,
      feed = RELEASES,
    } = {},
  ) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const packages: Record<
      string,
      { file: string; sha256: string; size: number }
    > = {
      "win32-x64": {
        file: `Linger-${version}-windows-x64-setup.exe`,
        sha256: createHash("sha256").update(setupBody).digest("hex"),
        size: setupBody.length,
      },
    };
    const files: Record<string, Buffer> = {
      [`${feed}/download/v${version}/Linger-${version}-windows-x64-setup.exe`]:
        setupBody,
    };
    if (includeArchive) {
      const archiveFile = `Linger-${version}-windows-x64-portable.zip`;
      packages["win32-x64-archive"] = {
        file: archiveFile,
        sha256: createHash("sha256").update(archiveBody).digest("hex"),
        size: archiveBody.length,
      };
      files[`${feed}/download/v${version}/${archiveFile}`] = archiveBody;
    }
    const manifest = Buffer.from(
      JSON.stringify({ schema: 2, version, packages }),
    );
    files[`${feed}/download/desktop-channel-stable/manifest.json`] = manifest;
    files[`${feed}/download/desktop-channel-stable/manifest.json.sig`] =
      Buffer.from(sign(null, manifest, privateKey).toString("base64"));
    const requested: string[] = [];
    const fetch = (async (url: URL) => {
      requested.push(url.toString());
      const content = files[url.toString()];
      return content
        ? new Response(new Uint8Array(content))
        : new Response("missing", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      files,
      requested,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  };

  const validWinExtract = async (_archive: string, app: string) => {
    const computer = path.join(app, "resources", "computer");
    const launcher = path.join(app, "resources", "launcher");
    mkdirSync(computer, { recursive: true });
    mkdirSync(launcher, { recursive: true });
    writeFileSync(path.join(app, "LingerX.exe"), "MZ-new-linger");
    writeFileSync(path.join(launcher, "LingerX.exe"), "MZ-new-launcher");
    writeFileSync(path.join(app, "resources", "app.asar"), "ASAR-new-linger");
    writeFileSync(
      path.join(computer, "linger-computer-daemon.exe"),
      HELPER_BODY,
    );
  };

  const recorder = () => {
    const calls: {
      file: string;
      args: readonly string[];
      options: Parameters<SpawnSetup>[2];
    }[] = [];
    const spawn: SpawnSetup = (file, args, options) => {
      calls.push({ file, args, options });
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    return { calls, spawn };
  };

  const setupWin = async (
    feed: ReturnType<typeof windowsRelease>,
    options: Partial<UpdaterOptions> = {},
  ) => {
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "Linger");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, "LingerX.exe"), "MZ-old-linger");
    writeFileSync(
      path.join(installDir, "Uninstall LingerX.exe"),
      "MZ-uninstaller",
    );
    const result = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      extract: validWinExtract,
      ...options,
    });
    return { ...result, programs, installDir };
  };

  it("downloads, extracts, pre-stages via prepareUpdate, and spawns a detached external helper before quitting", async () => {
    const feed = windowsRelease("0.17.0");
    const { calls, spawn } = recorder();
    const order: string[] = [];
    const preparedPaths: string[] = [];
    const {
      updater,
      programs,
      installDir,
      downloads,
      logs,
      setRunning,
      quits,
      restarts,
      host,
    } = await setupWin(feed, {
      spawn,
      announce: (state) => {
        order.push(`announce:${state.kind}`);
      },
      prepareUpdate: async (stagedPath, signal) => {
        expect(signal.aborted).toBe(false);
        expect(updater.state()).toMatchObject({
          kind: "downloading",
          version: "0.17.0",
        });
        preparedPaths.push(stagedPath);
        order.push("prepare");
      },
    });

    await updater.check();
    const expectedStaged = path.join(
      programs,
      ".LingerX-update-0.17.0",
      "Linger",
    );
    expect(feed.requested).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
      `${RELEASES}/download/v0.17.0/${ARCHIVE}`,
    ]);
    expect(preparedPaths).toEqual([expectedStaged]);
    expect(order).toEqual(["prepare", "announce:ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    // Downloaded zip was moved into the staged wrapper directory (archive.zip)
    // for 1:1 bijection and 0-byte retry; staged-update.json persists until apply.
    expect(readdirSync(downloads)).toEqual([STAGED_METADATA_FILE]);

    setRunning(1);
    await updater.install();
    expect(updater.state()).toEqual({ kind: "waiting", version: "0.17.0" });
    expect(calls).toEqual([]);

    setRunning(0);
    await waitFor(() => quits() === 1);
    expect(restarts()).toBe(0);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    // Helper binary is copied into downloadDirectory, outside both installDir and stagedDir.
    expect(path.dirname(call.file)).toBe(downloads);
    expect(path.basename(call.file)).toMatch(/^update-helper-.*\.exe$/);
    expect(readFileSync(call.file)).toEqual(HELPER_BODY);
    expect(call.args[0]).toBe("apply-windows-update");
    const configPath = call.args[1]!;
    expect(path.dirname(configPath)).toBe(downloads);
    expect(path.basename(configPath)).toMatch(/^update-apply-.*\.json$/);
    expect(call.options).toEqual({
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: downloads,
    });
    // Windows cannot rename a directory that is the helper's cwd.
    const fromInstall = path.relative(installDir, call.options.cwd!);
    expect(fromInstall.startsWith("..") || path.isAbsolute(fromInstall)).toBe(
      true,
    );
    const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(config).toEqual({
      parentPid: process.pid,
      installDir,
      stagedDir: expectedStaged,
      archivePath: path.join(programs, ".LingerX-update-0.17.0", "archive.zip"),
      version: "0.17.0",
      logPath: path.join(logs, "update-apply-0.17.0.log"),
      resultPath: path.join(downloads, "update-apply-result.json"),
      stagedSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      stagedTreeSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    await host.stop("update");
  });

  it("falls back to setup.exe when win32-x64-archive is absent from the manifest", async () => {
    const feed = windowsRelease("0.17.0", { includeArchive: false });
    const { calls, spawn } = recorder();
    const prepareUpdate = vi.fn(async () => {});
    const { updater, downloads, quits, host } = await setupWin(feed, {
      spawn,
      prepareUpdate,
    });

    await updater.check();
    expect(feed.requested.at(-1)).toBe(`${RELEASES}/download/v0.17.0/${SETUP}`);
    expect(prepareUpdate).not.toHaveBeenCalled();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    await updater.install();
    expect(quits()).toBe(1);
    expect(calls).toEqual([
      {
        file: path.join(downloads, SETUP),
        args: ["/update", "/relaunch"],
        options: { detached: true, stdio: "ignore" },
      },
    ]);
    await host.stop("update");
  });

  it("falls back to setup.exe when installDir is omitted even if win32-x64-archive exists", async () => {
    const feed = windowsRelease("0.17.0", { includeArchive: true });
    const { calls, spawn } = recorder();
    const prepareUpdate = vi.fn(async () => {});
    const { updater, downloads, quits, host } = await setup(feed, {
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn,
      prepareUpdate,
    });

    await updater.check();
    expect(feed.requested.at(-1)).toBe(`${RELEASES}/download/v0.17.0/${SETUP}`);
    expect(prepareUpdate).not.toHaveBeenCalled();
    await updater.install();
    expect(quits()).toBe(1);
    expect(calls[0]?.file).toBe(path.join(downloads, SETUP));
    await host.stop("update");
  });

  it.each([
    [
      "missing LingerX.exe",
      async (_archive: string, app: string) => {
        const computer = path.join(app, "resources", "computer");
        mkdirSync(computer, { recursive: true });
        writeFileSync(
          path.join(computer, "linger-computer-daemon.exe"),
          HELPER_BODY,
        );
      },
      "Update package has no LingerX.exe",
    ],
    [
      "missing linger-computer-daemon.exe",
      async (_archive: string, app: string) => {
        mkdirSync(path.join(app, "resources", "computer"), { recursive: true });
        writeFileSync(path.join(app, "LingerX.exe"), "MZ-new");
      },
      "Update package has no update helper",
    ],
    [
      "missing helper directory",
      async (_archive: string, app: string) => {
        mkdirSync(app, { recursive: true });
        writeFileSync(path.join(app, "LingerX.exe"), "MZ-new");
      },
      "Update package has an invalid helper directory",
    ],
  ])(
    "fails and cleans staged folder and zip when extracted archive has %s",
    async (_label, extract, expectedError) => {
      const feed = windowsRelease("0.17.0");
      const prepareUpdate = vi.fn(async () => {});
      const { updater, programs, downloads, host } = await setupWin(feed, {
        extract,
        prepareUpdate,
      });

      await updater.check();
      expectFail(updater, expectedError, "install");
      expect(prepareUpdate).not.toHaveBeenCalled();
      expect(readdirSync(programs)).toEqual(["Linger"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    },
  );

  it("cleans .LingerX-old-* and .LingerX-update-* case-insensitively beside installDir on Windows", async () => {
    const feed = windowsRelease("0.16.7");
    const { host, programs, downloads } = await setupWin(feed, {
      cleanupDelayMs: 0,
    });
    await host.stop("quit");

    mkdirSync(path.join(programs, ".lingerx-old-1111"), { recursive: true });
    mkdirSync(path.join(programs, ".LINGERX-UPDATE-0.16.6"), {
      recursive: true,
    });
    mkdirSync(downloads, { recursive: true });
    writeFileSync(path.join(downloads, "update-helper-old.exe"), "old");
    writeFileSync(path.join(downloads, "update-apply-old.json"), "{}");

    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "win32",
      arch: "x64",
      install: {
        kind: "windows-setup",
        installDir: path.join(programs, "Linger"),
      },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(
      () =>
        readdirSync(programs).length === 1 &&
        readdirSync(downloads).length === 0,
    );
    expect(readdirSync(programs)).toEqual(["Linger"]);
    await nextHost.stop("quit");
  });

  it("writes Windows apply helper log into logDirectory so diagnostics retain it across cleanup", async () => {
    const feed = windowsRelease("0.17.0");
    const logDir = path.join(tempDirectory(), "logs");
    const { calls, spawn } = recorder();
    const { updater, downloads, quits, host } = await setupWin(feed, {
      logDirectory: logDir,
      spawn,
    });
    await updater.check();
    await updater.install();
    expect(quits()).toBe(1);
    const configPath = calls[0]!.args[1]!;
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      logPath: string;
    };
    expect(config.logPath).toBe(path.join(logDir, "update-apply-0.17.0.log"));
    expect(existsSync(logDir)).toBe(true);
    await host.stop("update");

    // Simulate helper writing log, then verify next-launch cleanup removes
    // downloadDirectory leftovers while keeping logDirectory untouched.
    writeFileSync(config.logPath, "apply failed\n");
    const next = new UpdaterModule({
      version: "0.17.0",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      downloadDirectory: downloads,
      logDirectory: logDir,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const nextHost = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      next,
    ]);
    await nextHost.start();
    await waitFor(() => readdirSync(downloads).length === 0);
    expect(readFileSync(config.logPath, "utf8")).toBe("apply failed\n");
    await nextHost.stop("quit");
  });

  it("retries spawning the copied Windows update helper on transient Defender EBUSY locks and fails cleanly after exhausting retries", async () => {
    const feed = windowsRelease("0.17.0");
    let attempts = 0;
    const flakySpawn: SpawnSetup = () => {
      attempts += 1;
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => {
        if (attempts <= 2) {
          child.emit(
            "error",
            Object.assign(new Error("spawn EBUSY"), { code: "EBUSY" }),
          );
        } else {
          child.emit("spawn");
        }
      });
      return child;
    };
    const okRun = await setupWin(feed, {
      spawn: flakySpawn,
      spawnRetryDelayMs: 5,
    });
    await okRun.updater.check();
    await okRun.updater.install();
    expect(attempts).toBe(3);
    expect(okRun.quits()).toBe(1);
    await okRun.host.stop("update");

    let exhaustedAttempts = 0;
    const failingSpawn: SpawnSetup = () => {
      exhaustedAttempts += 1;
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() =>
        child.emit(
          "error",
          Object.assign(new Error("spawn EPERM"), { code: "EPERM" }),
        ),
      );
      return child;
    };
    const failRun = await setupWin(windowsRelease("0.17.0"), {
      spawn: failingSpawn,
      spawnRetryDelayMs: 5,
    });
    await failRun.updater.check();
    await failRun.updater.install();
    expect(exhaustedAttempts).toBe(10);
    expect(failRun.quits()).toBe(0);
    expectFail(failRun.updater, "Error: spawn EPERM", "install");
    expect(readdirSync(failRun.downloads)).toEqual([STAGED_METADATA_FILE]);
    await failRun.host.stop("quit");
  });

  it("refuses install without spawning or quitting when staged files or helper directory vanish or become a link before install()", async () => {
    // 1. Staged LingerX.exe deleted between check() and install().
    const { calls: calls1, spawn: spawn1 } = recorder();
    const run1 = await setupWin(windowsRelease("0.17.0"), { spawn: spawn1 });
    await run1.updater.check();
    const stagedApp1 = path.join(
      run1.programs,
      ".LingerX-update-0.17.0",
      "Linger",
    );
    rmSync(path.join(stagedApp1, "LingerX.exe"));
    await run1.updater.install();
    expectFail(run1.updater, "Update package has no LingerX.exe", "install");
    expect(calls1).toEqual([]);
    expect(run1.quits()).toBe(0);
    await run1.host.stop("quit");

    // 2. resources/computer replaced by a directory junction/symlink before install().
    const { calls: calls2, spawn: spawn2 } = recorder();
    const run2 = await setupWin(windowsRelease("0.17.0"), { spawn: spawn2 });
    await run2.updater.check();
    const computerDir = path.join(
      run2.programs,
      ".LingerX-update-0.17.0",
      "Linger",
      "resources",
      "computer",
    );
    const outsideDir = path.join(tempDirectory(), "outside-computer");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      path.join(outsideDir, "linger-computer-daemon.exe"),
      HELPER_BODY,
    );
    rmSync(computerDir, { recursive: true, force: true });
    if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/c", "mklink", "/J", computerDir, outsideDir], {
        windowsHide: true,
      });
    } else {
      symlinkSync(outsideDir, computerDir, "dir");
    }
    await run2.updater.install();
    expectFail(
      run2.updater,
      "Update package has an invalid helper directory",
      "install",
    );
    expect(calls2).toEqual([]);
    expect(run2.quits()).toBe(0);
    await run2.host.stop("quit");
  });

  it("aborts Windows archive prepareUpdate on stop() without announcing ready, and ignores prepareUpdate errors", async () => {
    const feed = windowsRelease("0.17.0");
    let releasePrepare!: () => void;
    let capturedSignal: AbortSignal | undefined;
    const { updater, announced, host } = await setupWin(feed, {
      prepareUpdate: async (_stagedPath, signal) => {
        capturedSignal = signal;
        await new Promise<void>((resolve) => {
          releasePrepare = resolve;
        });
      },
    });
    const checking = updater.check();
    await waitFor(() => capturedSignal !== undefined);
    await updater.stop();
    expect(capturedSignal!.aborted).toBe(true);
    releasePrepare();
    await checking;
    expect(announced).toEqual([]);
    await host.stop("quit");

    const resilient = await setupWin(windowsRelease("0.17.0"), {
      prepareUpdate: async () => {
        throw new Error("offline cache miss");
      },
    });
    await resilient.updater.check();
    expect(resilient.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    expect(resilient.announced).toEqual([{ kind: "ready", version: "0.17.0" }]);
    await resilient.host.stop("quit");
  });

  it("cleans up copied helper and config without quitting if spawning the Windows update helper fails", async () => {
    const feed = windowsRelease("0.17.0");
    const spawn: SpawnSetup = () => {
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("error", new Error("spawn EPERM")));
      return child;
    };
    const { updater, downloads, quits, host } = await setupWin(feed, { spawn });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    await updater.install();
    expectFail(updater, "Error: spawn EPERM", "install");
    expect(quits()).toBe(0);
    expect(readdirSync(downloads).sort()).toEqual([STAGED_METADATA_FILE]);
    await host.stop("quit");
  });

  it("rejects a Windows archive missing resources/launcher/LingerX.exe before staging", async () => {
    const feed = windowsRelease("0.17.0");
    const { updater, downloads, host } = await setupWin(feed, {
      extract: async (_archive, app) => {
        const computer = path.join(app, "resources", "computer");
        mkdirSync(computer, { recursive: true });
        writeFileSync(path.join(app, "LingerX.exe"), "MZ-new-linger");
        writeFileSync(
          path.join(app, "resources", "app.asar"),
          "ASAR-new-linger",
        );
        writeFileSync(
          path.join(computer, "linger-computer-daemon.exe"),
          HELPER_BODY,
        );
      },
    });
    await updater.check();
    expect(updater.state()).toMatchObject({
      kind: "failed",
      error: "Update package has no LingerX launcher",
      phase: "install",
      errorCode: "unknown",
      failedVersion: "0.17.0",
    });
    expect(existsSync(path.join(downloads, STAGED_METADATA_FILE))).toBe(false);
    await host.stop("quit");
  });

  it("does not run versioned Windows GC on a flat install even if a stale current.json exists", async () => {
    const feed = windowsRelease("0.16.7");
    const { updater, installDir, host } = await setupWin(feed, {
      version: "0.16.7",
      cleanupDelayMs: 0,
      install: { kind: "windows-setup", layout: "flat" },
    });
    const staleVersionDir = path.join(installDir, "app-0.17.0");
    mkdirSync(path.join(staleVersionDir, "resources", "launcher"), {
      recursive: true,
    });
    writeFileSync(path.join(staleVersionDir, "LingerX.exe"), "broken-new");
    writeFileSync(
      path.join(staleVersionDir, "resources", "launcher", "LingerX.exe"),
      "thin-launcher",
    );
    writeFileSync(
      path.join(installDir, "current.json"),
      JSON.stringify({ schema: 1, version: "0.17.0", dir: "app-0.17.0" }),
    );
    writeFileSync(path.join(installDir, "ffmpeg.dll"), "flat-dll");

    // Start host (triggers #cleanup() at delay 0) and give microtasks time to settle.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(readFileSync(path.join(installDir, "LingerX.exe"), "utf8")).toBe(
      "MZ-old-linger",
    );
    expect(existsSync(path.join(installDir, "ffmpeg.dll"))).toBe(true);
    expect(updater.state()).toEqual({ kind: "idle" });
    await host.stop("quit");
  });

  it("stages a portable zip's top-level Linger folder as the app folder", async () => {
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from("MZ-zip-linger"), "Linger/LingerX.exe");
    zip.addBuffer(Buffer.from("ASAR-zip-linger"), "Linger/resources/app.asar");
    zip.addBuffer(
      HELPER_BODY,
      "Linger/resources/computer/linger-computer-daemon.exe",
    );
    zip.addBuffer(
      Buffer.from("MZ-thin-launcher"),
      "Linger/resources/launcher/LingerX.exe",
    );
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const feed = windowsRelease("0.17.0", {
      archiveBody: Buffer.concat(chunks),
    });
    // The updater unpacks for win32: System32\\tar.exe on Windows, and on
    // any other host its absence (ENOENT) selects the built-in extractor,
    // so the host's own tar never sees the zip.
    const { updater, programs, host } = await setupWin(feed, {
      extract: undefined,
    });

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    const staged = path.join(programs, ".LingerX-update-0.17.0");
    expect(readdirSync(staged).sort()).toEqual(["Linger", "archive.zip"]);
    expect(
      readFileSync(path.join(staged, "Linger", "LingerX.exe"), "utf8"),
    ).toBe("MZ-zip-linger");
    await host.stop("quit");
  });

  it.skipIf(process.platform !== "win32")(
    "extracts a real Windows portable zip using native System32\\tar.exe",
    async () => {
      const sourceRoot = tempDirectory();
      const zipStage = path.join(sourceRoot, "Linger");
      mkdirSync(path.join(zipStage, "resources", "computer"), {
        recursive: true,
      });
      mkdirSync(path.join(zipStage, "resources", "launcher"), {
        recursive: true,
      });
      writeFileSync(path.join(zipStage, "LingerX.exe"), "MZ-real-zip-linger");
      writeFileSync(
        path.join(zipStage, "resources", "launcher", "LingerX.exe"),
        "MZ-real-zip-launcher",
      );
      writeFileSync(
        path.join(zipStage, "resources", "app.asar"),
        "ASAR-real-zip-linger",
      );
      writeFileSync(
        path.join(
          zipStage,
          "resources",
          "computer",
          "linger-computer-daemon.exe",
        ),
        HELPER_BODY,
      );
      const zipFile = path.join(sourceRoot, "portable.zip");
      const systemRoot =
        process.env.SystemRoot?.trim() ||
        process.env.windir?.trim() ||
        "C:\\Windows";
      execFileSync(
        path.win32.join(systemRoot, "System32", "tar.exe"),
        ["-a", "-cf", zipFile, "-C", sourceRoot, "Linger"],
        { windowsHide: true },
      );
      const zipBytes = readFileSync(zipFile);

      const feed = windowsRelease("0.17.0", { archiveBody: zipBytes });
      const { calls, spawn } = recorder();
      const { updater, programs, downloads, quits, host } = await setupWin(
        feed,
        {
          extract: undefined,
          spawn,
        },
      );

      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      const stagedExe = path.join(
        programs,
        ".LingerX-update-0.17.0",
        "Linger",
        "LingerX.exe",
      );
      expect(existsSync(stagedExe)).toBe(true);
      expect(readFileSync(stagedExe, "utf8")).toBe("MZ-real-zip-linger");
      expect(readdirSync(downloads)).toEqual([STAGED_METADATA_FILE]);

      await updater.install();
      expect(quits()).toBe(1);
      expect(calls).toHaveLength(1);
      await host.stop("update");

      // A non-ASCII download folder skips tar.exe for the built-in extractor.
      const nonAsciiDownloads = path.join(
        tempDirectory(),
        "caf\u00e9-downloads",
      );
      const nonAsciiRun = await setupWin(
        windowsRelease("0.17.0", { archiveBody: zipBytes }),
        {
          downloadDirectory: nonAsciiDownloads,
          extract: undefined,
          spawn,
        },
      );
      await nonAsciiRun.updater.check();
      expect(nonAsciiRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      expect(
        readFileSync(
          path.join(
            nonAsciiRun.programs,
            ".LingerX-update-0.17.0",
            "Linger",
            "LingerX.exe",
          ),
          "utf8",
        ),
      ).toBe("MZ-real-zip-linger");
      await nonAsciiRun.host.stop("quit");
    },
  );

  it("persists two-layer staged digests and rejects tampered critical files before spawning the Windows apply helper", async () => {
    const feed = windowsRelease("0.17.0");
    const { calls, spawn } = recorder();
    const { updater, programs, downloads, host } = await setupWin(feed, {
      spawn,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const persisted = JSON.parse(
      readFileSync(path.join(downloads, STAGED_METADATA_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(persisted.treeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.criticalSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.helperSha256).toMatch(/^[0-9a-f]{64}$/);

    // Tamper with staged LingerX.exe after staging.
    const stagedApp = path.join(programs, ".LingerX-update-0.17.0", "Linger");
    writeFileSync(path.join(stagedApp, "LingerX.exe"), "tampered-exe");

    await updater.install();
    expect(calls).toHaveLength(0);
    expect(updater.state()).toMatchObject({
      kind: "failed",
      phase: "install",
    });
    expect(existsSync(stagedApp)).toBe(false);
    await host.stop("quit");
  });

  it("authenticates the copied Windows helper binary SHA-256 right before spawning", async () => {
    const feed = windowsRelease("0.17.0");
    const { calls, spawn } = recorder();
    const { updater, downloads, host } = await setupWin(feed, { spawn });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const { copyFile: realCopyFile } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const copySpy = vi
      .spyOn(fsPromises, "copyFile")
      .mockImplementation(async (src, dest) => {
        await realCopyFile(src, dest);
        if (String(dest).startsWith(path.join(downloads, "update-helper-"))) {
          writeFileSync(String(dest), "tampered-helper-copy");
        }
      });
    try {
      await updater.install();
      expect(calls).toHaveLength(0);
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "install",
      });
    } finally {
      copySpy.mockRestore();
      await host.stop("quit");
    }
  });

  it("retries transient EBUSY locks when hashing the copied helper and preserves staged artifacts if locks persist", async () => {
    const feed = windowsRelease("0.17.0");
    const { calls, spawn } = recorder();
    const { updater, programs, downloads, host } = await setupWin(feed, {
      spawn,
      spawnRetryDelayMs: 1,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const { open: realOpen } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    // 1. Transient Defender lock on the copied helper recovers on retry.
    let helperOpenFailures = 2;
    const openSpy = vi
      .spyOn(fsPromises, "open")
      .mockImplementation(async (target, flags, mode) => {
        if (
          String(target).startsWith(path.join(downloads, "update-helper-")) &&
          helperOpenFailures > 0
        ) {
          helperOpenFailures -= 1;
          throw Object.assign(new Error("EBUSY: resource busy or locked"), {
            code: "EBUSY",
          });
        }
        return realOpen(target, flags, mode);
      });
    try {
      await updater.install();
      expect(calls).toHaveLength(1);
      expect(helperOpenFailures).toBe(0);
    } finally {
      openSpy.mockRestore();
      await host.stop("quit");
    }

    // 2. Persistent EBUSY lock exhausts retries without deleting stagedDir or metadata.
    const stagedApp = path.join(programs, ".LingerX-update-0.17.0", "Linger");
    const run2 = await setupWin(feed, {
      spawn: recorder().spawn,
      spawnRetryDelayMs: 1,
    });
    await run2.updater.check();
    const stagedApp2 = path.join(
      run2.programs,
      ".LingerX-update-0.17.0",
      "Linger",
    );
    const persistSpy = vi
      .spyOn(fsPromises, "open")
      .mockImplementation(async (target, flags, mode) => {
        if (
          String(target).startsWith(path.join(run2.downloads, "update-helper-"))
        ) {
          throw Object.assign(new Error("EBUSY: scanner lock"), {
            code: "EBUSY",
          });
        }
        return realOpen(target, flags, mode);
      });
    try {
      await run2.updater.install();
      expect(run2.updater.state()).toMatchObject({
        kind: "failed",
        phase: "install",
      });
      expect(existsSync(stagedApp2)).toBe(true);
      expect(existsSync(path.join(run2.downloads, STAGED_METADATA_FILE))).toBe(
        true,
      );
    } finally {
      persistSpy.mockRestore();
      await run2.host.stop("quit");
    }
    expect(existsSync(stagedApp)).toBe(true);
  });

  it("authenticates the copied helper even when restoring a legacy treeSha256-only staged-update.json", async () => {
    const feed = windowsRelease("0.17.0");
    const run1 = await setupWin(feed, { spawn: recorder().spawn });
    await run1.updater.check();
    expect(run1.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await run1.host.stop("quit");

    // Strip criticalSha256 to simulate a legacy treeSha256-only persisted record
    // while retaining required #3222 helperSha256 / signedManifest metadata.
    const metaPath = path.join(run1.downloads, STAGED_METADATA_FILE);
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<
      string,
      unknown
    >;
    delete meta.criticalSha256;
    writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    const { calls, spawn } = recorder();
    const run2 = await setup(feed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: run1.downloads,
      logDirectory: run1.logs,
      install: { kind: "windows-setup", installDir: run1.installDir },
      extract: validWinExtract,
      spawn,
    });
    expect(run2.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });

    const { copyFile: realCopyFile } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const copySpy = vi
      .spyOn(fsPromises, "copyFile")
      .mockImplementation(async (src, dest) => {
        await realCopyFile(src, dest);
        if (
          String(dest).startsWith(path.join(run1.downloads, "update-helper-"))
        ) {
          writeFileSync(String(dest), "tampered-legacy-helper-copy");
        }
      });
    try {
      await run2.updater.install();
      expect(calls).toHaveLength(0);
      expect(run2.updater.state()).toMatchObject({
        kind: "failed",
        phase: "install",
      });
    } finally {
      copySpy.mockRestore();
      await run2.host.stop("quit");
    }
  });

  it("consumes update-apply-result.json on start and reuses the retained signed archive with 0 bytes downloaded on retry", async () => {
    const feed = windowsRelease("0.17.0");
    const archiveSha = createHash("sha256").update(ARCHIVE_BODY).digest("hex");
    const { updater, programs, downloads, host } = await setupWin(feed, {
      cleanupDelayMs: 60_000,
    });
    await updater.stop();
    mkdirSync(downloads, { recursive: true });
    const retainedArchive = path.join(downloads, ARCHIVE);
    writeFileSync(retainedArchive, ARCHIVE_BODY);
    writeFileSync(
      path.join(downloads, "update-apply-result.json"),
      JSON.stringify({
        schema: 1,
        version: "0.17.0",
        stage: "promote_staged",
        errorCode: "locked",
        error: "rename failed: Access is denied.",
        lockingProcesses: [{ pid: 4242, appName: "Google Chrome" }],
        archivePath: retainedArchive,
        stagedSha256: archiveSha,
      }),
    );

    await updater.start(host.ctx);
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Windows update 0.17.0 failed (locked)",
      phase: "install",
      errorCode: "locked",
      lockingApps: ["Google Chrome"],
      failedVersion: "0.17.0",
    });

    // Background polls for the same failed version must keep the recovered
    // failure banner and retained archive intact until manual retry or a newer
    // version arrives.
    await updater.applyVerifiedShell(
      {
        version: "0.17.0",
        packages: {
          "win32-x64-archive": {
            file: ARCHIVE,
            sha256: archiveSha,
            size: ARCHIVE_BODY.length,
            url: `${RELEASES}/download/desktop-v0.17.0/${ARCHIVE}`,
          },
        },
      },
      { background: true },
    );
    expect(updater.state()).toEqual({
      kind: "failed",
      error: "Windows update 0.17.0 failed (locked)",
      phase: "install",
      errorCode: "locked",
      lockingApps: ["Google Chrome"],
      failedVersion: "0.17.0",
    });
    expect(existsSync(retainedArchive)).toBe(true);

    // Clicking Try Again fetches only manifest + sig, verifies retained archive,
    // and extracts through the single unified tail with 0 package downloads.
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
    ]);
    expect(
      existsSync(
        path.join(programs, ".LingerX-update-0.17.0", "Linger", "LingerX.exe"),
      ),
    ).toBe(true);
    await host.stop("quit");
  });

  it("classifies extraction failures during 0-byte retained-archive retry as phase:install with failedVersion", async () => {
    const feed = windowsRelease("0.17.0");
    const archiveSha = createHash("sha256").update(ARCHIVE_BODY).digest("hex");
    let failExtract = true;
    const { updater, downloads, host } = await setupWin(feed, {
      cleanupDelayMs: 60_000,
      extract: async (archive, app) => {
        if (failExtract) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          });
        }
        await validWinExtract(archive, app);
      },
    });
    await updater.stop();
    mkdirSync(downloads, { recursive: true });
    const retainedArchive = path.join(downloads, ARCHIVE);
    writeFileSync(retainedArchive, ARCHIVE_BODY);
    writeFileSync(
      path.join(downloads, "update-apply-result.json"),
      JSON.stringify({
        schema: 1,
        version: "0.17.0",
        stage: "promote_staged",
        errorCode: "disk_full",
        error: "There is not enough space on the disk.",
        archivePath: retainedArchive,
        stagedSha256: archiveSha,
      }),
    );

    await updater.start(host.ctx);
    expect(updater.state()).toMatchObject({
      kind: "failed",
      phase: "install",
      errorCode: "disk_full",
      failedVersion: "0.17.0",
    });

    // Retry reuses retained archive without transitioning to downloading; an
    // extraction error must stay phase:"install" (not "check") and preserve the
    // retained archive for a subsequent retry once disk space is freed.
    await updater.check();
    expect(updater.state()).toMatchObject({
      kind: "failed",
      phase: "install",
      errorCode: "disk_full",
      failedVersion: "0.17.0",
    });
    expect(existsSync(retainedArchive)).toBe(true);

    failExtract = false;
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("allows background polls to auto-recover transient network download failures for the same version", async () => {
    const baseFeed = windowsRelease("0.17.0");
    const archiveSha = createHash("sha256").update(ARCHIVE_BODY).digest("hex");
    let dropPackage = true;
    const flakyFeed: ReturnType<typeof windowsRelease> = {
      ...baseFeed,
      fetch: (async (url: URL, init?: RequestInit) => {
        if (dropPackage && url.pathname.endsWith(`/${ARCHIVE}`)) {
          throw new TypeError("fetch failed");
        }
        return baseFeed.fetch(url, init);
      }) as unknown as typeof globalThis.fetch,
    };
    const { updater, host } = await setupWin(flakyFeed, {
      downloadMaxAttempts: 1,
      downloadRetryDelayMs: 1,
    });

    await updater.check();
    expect(updater.state()).toMatchObject({
      kind: "failed",
      phase: "download",
      errorCode: "network",
      version: "0.17.0",
    });

    // Once connectivity returns, a background poll for the same 0.17.0 release
    // must recover cleanly to ready instead of getting stuck in failed.
    dropPackage = false;
    const rawManifest =
      baseFeed.files[
        `${RELEASES}/download/desktop-channel-stable/manifest.json`
      ]!;
    const rawSig =
      baseFeed.files[
        `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`
      ]!.toString("utf8");
    await updater.applyVerifiedShell(
      {
        version: "0.17.0",
        packages: {
          "win32-x64-archive": {
            file: ARCHIVE,
            sha256: archiveSha,
            size: ARCHIVE_BODY.length,
            url: `${RELEASES}/download/v0.17.0/${ARCHIVE}`,
          },
        },
      },
      {
        background: true,
        signedManifest: {
          manifestBase64: rawManifest.toString("base64"),
          signature: rawSig,
        },
      },
    );
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("falls back to re-downloading when a retained signed archive is tampered before retry", async () => {
    const feed = windowsRelease("0.17.0");
    const archiveSha = createHash("sha256").update(ARCHIVE_BODY).digest("hex");
    const { updater, downloads, host } = await setupWin(feed, {
      cleanupDelayMs: 60_000,
    });
    await updater.stop();
    mkdirSync(downloads, { recursive: true });
    const retainedArchive = path.join(downloads, ARCHIVE);
    writeFileSync(retainedArchive, "tampered-zip-bytes");
    writeFileSync(
      path.join(downloads, "update-apply-result.json"),
      JSON.stringify({
        schema: 1,
        version: "0.17.0",
        stage: "promote_staged",
        errorCode: "locked",
        error: "Access is denied.",
        archivePath: retainedArchive,
        stagedSha256: archiveSha,
      }),
    );

    await updater.start(host.ctx);
    expect(updater.state().kind).toBe("failed");

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(feed.requested).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
      `${RELEASES}/download/v0.17.0/${ARCHIVE}`,
    ]);
    await host.stop("quit");
  });
});

describe("UpdaterModule for a download", () => {
  it("links a newer release without downloading it", async () => {
    const feed = release("0.17.0", {
      target: "linux-x64",
      file: "LingerX-0.17.0-linux-x64.tar.gz",
    });
    const { updater, opened, announced, downloads } = await setup(feed, {
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
    });
    await updater.check();
    const available = {
      kind: "available",
      version: "0.17.0",
      url: `${RELEASES}/tag/v0.17.0`,
    };
    expect(updater.state()).toEqual(available);
    expect(feed.requested).toHaveLength(2);
    expect(() => readdirSync(downloads)).toThrow();

    await updater.check();
    expect(announced).toEqual([available]);
    await updater.install();
    expect(opened).toEqual([available.url]);
    expect(updater.state()).toEqual(available);
  });

  it("stays idle when the release has nothing for this platform", async () => {
    const feed = release("0.17.0");
    const { updater } = await setup(feed, {
      platform: "linux",
      arch: "x64",
      install: { kind: "download" },
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "idle" });
  });
});

describe("UpdaterModule deferred startup cleanup", () => {
  const flushIo = async (): Promise<void> => {
    for (let i = 0; i < 6; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
  };

  const waitForIo = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for deferred cleanup");
      }
      await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
    }
  };

  const seedLeftovers = (applications: string, downloads: string) => {
    const oldBundle = path.join(applications, ".LingerX-old-12345");
    const staleStage = path.join(applications, ".LingerX-update-0.16.0");
    mkdirSync(oldBundle, { recursive: true });
    writeFileSync(path.join(oldBundle, "marker"), "old");
    mkdirSync(staleStage, { recursive: true });
    writeFileSync(path.join(staleStage, "marker"), "stale");
    mkdirSync(downloads, { recursive: true });
    writeFileSync(path.join(downloads, "LingerX-0.16.0-stale.tar.gz"), "stale");
  };

  const createDeferred = (
    feed: ReturnType<typeof release>,
    options: Partial<UpdaterOptions> = {},
  ) => {
    const root = tempDirectory();
    const applications = path.join(root, "Applications");
    const bundle = path.join(applications, "LingerX.app");
    mkdirSync(bundle, { recursive: true });
    writeFileSync(path.join(bundle, "version"), "0.16.7");
    const downloads = path.join(root, "updates");
    let restarts = 0;
    let quits = 0;
    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {
        quits += 1;
      },
      openExternal: async () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      extract: async (archive, directory) => {
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, readFileSync(archive));
      },
      verifyMacAppSignature: async () => {},
      verifyWindowsAppSignature: async () => {},
      ...options,
    });
    const host = testHost([stubModule("Config"), runtime, updater], {
      autoInstallUpdatesWhenIdle: false,
    });
    return {
      host,
      updater,
      bundle,
      applications,
      downloads,
      restarts: () => restarts,
      quits: () => quits,
    };
  };

  it("defers startup cleanup until the default 60s fallback when no local-server.busy event arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".LingerX-old-12345",
        ".LingerX-update-0.16.0",
        "LingerX.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["LingerX-0.16.0-stale.tar.gz"]);

      await vi.advanceTimersByTimeAsync(59_999);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".LingerX-old-12345",
        ".LingerX-update-0.16.0",
        "LingerX.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["LingerX-0.16.0-stale.tar.gz"]);

      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses cleanup while local-server.busy is true and runs after the 5s post-busy settle delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      host.ctx.bus.emit("local-server.busy", true);

      // Even well past the 60s fallback, cleanup stays paused while busy.
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".LingerX-old-12345",
        ".LingerX-update-0.16.0",
        "LingerX.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["LingerX-0.16.0-stale.tar.gz"]);

      // Transition to idle arms the 5s settle timer; another busy(true) pauses it again.
      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(4_999);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      host.ctx.bus.emit("local-server.busy", true);
      await vi.advanceTimersByTimeAsync(10_000);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(downloads)).toEqual([]);
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles local-server.busy(false) without a preceding true and caps settle delay at cleanupDelayMs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await vi.advanceTimersByTimeAsync(2_000);
      host.ctx.bus.emit("local-server.busy", false);

      await vi.advanceTimersByTimeAsync(4_999);
      await flushIo();
      expect(readdirSync(applications)).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(
        () =>
          readdirSync(applications).length === 1 &&
          readdirSync(downloads).length === 0,
      );
      expect(readdirSync(applications)).toEqual(["LingerX.app"]);
      await host.stop("quit");

      // When cleanupDelayMs < 5_000, the post-busy settle delay is capped at cleanupDelayMs.
      const short = createDeferred(feed, { cleanupDelayMs: 1_000 });
      seedLeftovers(short.applications, short.downloads);
      await short.host.start();
      short.host.ctx.bus.emit("local-server.busy", true);
      await vi.advanceTimersByTimeAsync(5_000);
      short.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(999);
      await flushIo();
      expect(readdirSync(short.applications)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      await waitForIo(() => readdirSync(short.applications).length === 1);
      expect(readdirSync(short.applications)).toEqual(["LingerX.app"]);
      await short.host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending cleanup and unsubscribes local-server.busy on stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = release("0.16.7");
      const { host, applications, downloads } = createDeferred(feed);
      seedLeftovers(applications, downloads);

      await host.start();
      await host.stop("quit");
      host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(applications).sort()).toEqual([
        ".LingerX-old-12345",
        ".LingerX-update-0.16.0",
        "LingerX.app",
      ]);
      expect(readdirSync(downloads)).toEqual(["LingerX-0.16.0-stale.tar.gz"]);

      // Even with cleanupDelayMs: 0, synchronous stop() cancels before cleanup runs.
      const zero = createDeferred(feed, { cleanupDelayMs: 0 });
      seedLeftovers(zero.applications, zero.downloads);
      await zero.host.start();
      await zero.host.stop("quit");
      await vi.advanceTimersByTimeAsync(1_000);
      await flushIo();
      expect(readdirSync(zero.applications)).toHaveLength(3);
      expect(readdirSync(zero.downloads)).toEqual([
        "LingerX-0.16.0-stale.tar.gz",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes cleanup before downloading in check() and preserves newly staged macOS and Windows updates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // macOS app-bundle path
      const macFeed = release("0.17.0");
      let macCleanedBeforeDownload = false;
      const mac = createDeferred(macFeed, {
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".tar.gz")) {
            macCleanedBeforeDownload =
              readdirSync(mac.applications).length === 1 &&
              readdirSync(mac.downloads).length === 0;
          }
          return macFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      seedLeftovers(mac.applications, mac.downloads);

      await mac.host.start();
      await mac.updater.check();
      expect(macCleanedBeforeDownload).toBe(true);
      expect(mac.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(mac.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(mac.downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);

      // Neither local-server.busy(false) nor fallback timer deletes the active staged bundle.
      mac.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(mac.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(mac.downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);
      await mac.updater.install();
      expect(mac.restarts()).toBe(1);
      expect(readdirSync(mac.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(mac.downloads)).toEqual([
        expect.stringMatching(/^\.LingerX-old-/),
      ]);
      await mac.host.stop("quit");

      // Windows setup path
      const setupExe = "LingerX-0.17.0-windows-x64-setup.exe";
      const winFeed = release("0.17.0", {
        target: "win32-x64",
        file: setupExe,
      });
      const spawned: string[] = [];
      const spawn: SpawnSetup = (file) => {
        spawned.push(file);
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      };
      let winCleanedBeforeDownload = false;
      const win = createDeferred(winFeed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".exe")) {
            winCleanedBeforeDownload = readdirSync(win.downloads).length === 0;
          }
          return winFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      mkdirSync(win.downloads, { recursive: true });
      writeFileSync(
        path.join(win.downloads, "LingerX-0.16.0-windows-x64-setup.exe"),
        "stale setup",
      );

      await win.host.start();
      await win.updater.check();
      expect(winCleanedBeforeDownload).toBe(true);
      expect(win.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(win.downloads).sort()).toEqual([
        setupExe,
        STAGED_METADATA_FILE,
      ]);

      win.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(120_000);
      await flushIo();
      expect(readdirSync(win.downloads).sort()).toEqual([
        setupExe,
        STAGED_METADATA_FILE,
      ]);
      await win.updater.install();
      expect(spawned).toEqual([path.join(win.downloads, setupExe)]);
      expect(win.quits()).toBe(1);
      await win.host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a concurrent check() onto an in-flight timer cleanup before downloading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { unlink: realUnlink } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let releaseCleanup: (() => void) | undefined;
    let staleRmCalls = 0;
    let rmSpy: { mockRestore(): void } | undefined;
    try {
      const setupExe = "LingerX-0.17.0-windows-x64-setup.exe";
      const winFeed = release("0.17.0", {
        target: "win32-x64",
        file: setupExe,
      });
      const spawned: string[] = [];
      const spawn: SpawnSetup = (file) => {
        spawned.push(file);
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      };
      let downloadStarted = false;
      let cleanedBeforeDownload = false;
      const win = createDeferred(winFeed, {
        platform: "win32",
        arch: "x64",
        install: { kind: "windows-setup" },
        spawn,
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".exe")) {
            downloadStarted = true;
            cleanedBeforeDownload = readdirSync(win.downloads).length === 0;
          }
          return winFeed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      mkdirSync(win.downloads, { recursive: true });
      const staleFile = path.join(
        win.downloads,
        "LingerX-0.16.0-windows-x64-setup.exe",
      );
      writeFileSync(staleFile, "stale setup");

      rmSpy = vi
        .spyOn(fsPromises, "unlink")
        .mockImplementation(async (target) => {
          const targetStr = String(target);
          if (
            targetStr === staleFile ||
            path.basename(targetStr) === path.basename(staleFile)
          ) {
            staleRmCalls += 1;
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
          }
          return realUnlink(target);
        });

      await win.host.start();
      // Fire the fallback cleanup timer and pause inside #cleanup's rm().
      await vi.advanceTimersByTimeAsync(60_000);
      await waitForIo(() => releaseCleanup !== undefined);
      expect(staleRmCalls).toBe(1);

      // Start check() while #cleanup is in flight: it must coalesce onto the
      // existing cleanup task and wait before downloading.
      const checking = win.updater.check();
      await flushIo();
      expect(win.updater.state()).toEqual({
        kind: "downloading",
        version: "0.17.0",
        progress: {
          bytesDownloaded: 0,
          bytesTotal: PACKAGE.length,
        },
      });
      expect(downloadStarted).toBe(false);
      expect(staleRmCalls).toBe(1);

      releaseCleanup!();
      await checking;
      expect(downloadStarted).toBe(true);
      expect(cleanedBeforeDownload).toBe(true);
      expect(staleRmCalls).toBe(1);
      expect(win.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(win.downloads).sort()).toEqual([
        setupExe,
        STAGED_METADATA_FILE,
      ]);

      await win.updater.install();
      expect(spawned).toEqual([path.join(win.downloads, setupExe)]);
      expect(win.quits()).toBe(1);
      await win.host.stop("quit");
    } finally {
      releaseCleanup?.();
      rmSpy?.mockRestore();
      vi.useRealTimers();
    }
  });

  it("exits check() without emitting downloading if stop() races manifest fetch", async () => {
    const feed = release("0.17.0");
    let releaseManifest: (() => void) | undefined;
    let downloadRequested = false;
    const { host, updater, applications, downloads } = createDeferred(feed, {
      fetch: (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          await new Promise<void>((resolve) => {
            releaseManifest = resolve;
          });
        }
        if (url.pathname.endsWith(".tar.gz")) downloadRequested = true;
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch,
    });
    seedLeftovers(applications, downloads);
    const states: string[] = [];
    host.ctx.bus.on("update.changed", (state) => states.push(state));

    await host.start();
    const checking = updater.check();
    await waitFor(() => releaseManifest !== undefined);
    expect(states).toEqual(["checking"]);

    await updater.stop();
    releaseManifest!();
    await checking;

    expect(states).toEqual(["checking"]);
    expect(updater.state()).toEqual({ kind: "checking" });
    expect(downloadRequested).toBe(false);
    expect(readdirSync(applications).sort()).toEqual([
      ".LingerX-old-12345",
      ".LingerX-update-0.16.0",
      "LingerX.app",
    ]);
    expect(readdirSync(downloads)).toEqual(["LingerX-0.16.0-stale.tar.gz"]);
  });

  it("keeps available steady during periodic background polls without transient checking or concurrent checks", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.17.0");
      let manifestCalls = 0;
      let releaseSecondPoll: (() => void) | undefined;
      const gatedFetch = (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          manifestCalls += 1;
          if (manifestCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondPoll = resolve;
            });
          }
        }
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: gatedFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 1_000,
        retryDelayMs: 5_000,
        checkIntervalMs: 10_000,
      });
      const host = testHost([
        stubModule("Config"),
        stubModule("ComputerDaemon"),
        updater,
      ]);
      const transitions: string[] = [];
      host.ctx.bus.on("update.changed", (state) => transitions.push(state));
      await host.start();

      // First poll transitions idle -> checking -> available.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(updater.state().kind).toBe("available");
      expect(transitions).toEqual(["checking", "available"]);

      // Second (periodic) poll keeps state on `available` and coalesces overlapping check().
      await vi.advanceTimersByTimeAsync(10_000);
      expect(manifestCalls).toBe(2);
      expect(updater.state().kind).toBe("available");
      expect(transitions).toEqual(["checking", "available"]);
      const overlapped = updater.check();
      expect(manifestCalls).toBe(2);
      releaseSecondPoll!();
      await overlapped;
      expect(transitions).toEqual(["checking", "available"]);

      // Manual check after completion still surfaces checking feedback.
      await updater.check();
      expect(transitions).toEqual([
        "checking",
        "available",
        "checking",
        "available",
      ]);
      await updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exits check() without downloading if stop() races in-flight cleanup", async () => {
    const { unlink: realUnlink } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let releaseCleanup: (() => void) | undefined;
    let downloadRequested = false;
    let rmSpy: { mockRestore(): void } | undefined;
    try {
      const feed = release("0.17.0");
      const { host, updater, applications, downloads } = createDeferred(feed, {
        fetch: (async (url: URL) => {
          if (url.pathname.endsWith(".tar.gz")) downloadRequested = true;
          return feed.fetch(url);
        }) as unknown as typeof globalThis.fetch,
      });
      seedLeftovers(applications, downloads);
      const staleDownload = path.join(downloads, "LingerX-0.16.0-stale.tar.gz");
      rmSpy = vi
        .spyOn(fsPromises, "unlink")
        .mockImplementation(async (target) => {
          const targetStr = String(target);
          if (
            targetStr === staleDownload ||
            path.basename(targetStr) === path.basename(staleDownload)
          ) {
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
          }
          return realUnlink(target);
        });

      await host.start();
      const checking = updater.check();
      await waitFor(() => releaseCleanup !== undefined);

      await updater.stop();
      releaseCleanup!();
      await checking;

      expect(downloadRequested).toBe(false);
      expect(updater.state()).toEqual({
        kind: "downloading",
        version: "0.17.0",
        progress: {
          bytesDownloaded: 0,
          bytesTotal: PACKAGE.length,
        },
      });
    } finally {
      releaseCleanup?.();
      rmSpy?.mockRestore();
    }
  });

  it("preserves active unpacking, preparing, and ready stages in downloadDirectory when cleanup runs while sweeping legacy /Applications leftovers", async () => {
    // 1. Cleanup running concurrently with an active download/extract in downloadDirectory.
    let releaseExtract!: () => void;
    let extractArchivePath = "";
    let extractStageDir = "";
    const extractFeed = release("0.17.0");
    const activeExtract = createDeferred(extractFeed, {
      cleanupDelayMs: 0,
      extract: async (archive, directory) => {
        extractArchivePath = archive;
        extractStageDir = directory;
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, readFileSync(archive));
        await new Promise<void>((resolve) => {
          releaseExtract = resolve;
        });
      },
    });
    await activeExtract.host.start();
    const inFlightCheck = activeExtract.updater.check();
    await waitForIo(() => extractStageDir !== "");

    // Seed stale entries in both /Applications and downloadDirectory while extract holds archive + stage open.
    seedLeftovers(activeExtract.applications, activeExtract.downloads);
    mkdirSync(path.join(activeExtract.downloads, ".LingerX-old-88888"), {
      recursive: true,
    });

    // Restarting schedules a fresh cleanup pass while the active archive and stage are still tracked.
    await activeExtract.updater.stop();
    await activeExtract.updater.start(activeExtract.host.ctx);
    await waitForIo(
      () =>
        readdirSync(activeExtract.applications).length === 1 &&
        !existsSync(
          path.join(activeExtract.downloads, "LingerX-0.16.0-stale.tar.gz"),
        ) &&
        !existsSync(path.join(activeExtract.downloads, ".LingerX-old-88888")),
    );
    expect(readdirSync(activeExtract.applications)).toEqual(["LingerX.app"]);
    expect(existsSync(extractArchivePath)).toBe(true);
    expect(existsSync(path.join(extractStageDir, "LingerX.app"))).toBe(true);
    releaseExtract();
    await inFlightCheck;
    await activeExtract.host.stop("quit");

    // 2. Cleanup timers during prepareUpdate ("downloading") and live cleanup pass while "ready" in downloadDirectory.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let releasePrepare!: () => void;
      let inPrepare = false;
      const readyFeed = release("0.17.0");
      const readyRun = createDeferred(readyFeed, {
        prepareUpdate: async () => {
          inPrepare = true;
          await new Promise<void>((resolve) => {
            releasePrepare = resolve;
          });
        },
      });
      seedLeftovers(readyRun.applications, readyRun.downloads);
      await readyRun.host.start();

      const checking = readyRun.updater.check();
      await waitForIo(() => inPrepare);
      expect(readyRun.updater.state()).toMatchObject({
        kind: "downloading",
        version: "0.17.0",
        progress: {
          bytesDownloaded: 15,
          bytesTotal: 15,
        },
      });
      expect(readdirSync(readyRun.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(readyRun.downloads)).toEqual([
        ".LingerX-update-0.17.0",
      ]);

      // Fire both post-busy (5s) and fallback (60s) delays while prepareUpdate is running.
      readyRun.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(65_000);
      await flushIo();
      expect(readdirSync(readyRun.downloads)).toEqual([
        ".LingerX-update-0.17.0",
      ]);

      releasePrepare();
      await checking;
      expect(readyRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });

      // Seed fresh legacy leftovers in /Applications and stale entries in downloadDirectory,
      // then run a live post-busy cleanup pass while the 0.17.0 stage sits ready in downloadDirectory.
      seedLeftovers(readyRun.applications, readyRun.downloads);
      mkdirSync(path.join(readyRun.downloads, ".LingerX-old-99999"), {
        recursive: true,
      });
      mkdirSync(path.join(readyRun.downloads, ".LingerX-update-0.16.0"), {
        recursive: true,
      });
      await readyRun.updater.stop();
      await readyRun.updater.start(readyRun.host.ctx);
      readyRun.host.ctx.bus.emit("local-server.busy", false);
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForIo(
        () =>
          readdirSync(readyRun.applications).length === 1 &&
          readdirSync(readyRun.downloads).length === 2,
      );
      expect(readdirSync(readyRun.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(readyRun.downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);

      await readyRun.updater.install();
      expect(readyRun.restarts()).toBe(1);
      expect(readFileSync(path.join(readyRun.bundle, "version"), "utf8")).toBe(
        PACKAGE.toString(),
      );
      expect(readdirSync(readyRun.applications)).toEqual(["LingerX.app"]);
      await readyRun.host.stop("update");
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks and downloads updates through createProxiedFetch for login-shell and system proxies", async () => {
    const feed = release("0.17.0");
    const requestedViaProxy: string[] = [];
    const setProxy = vi.fn(async () => undefined);
    const defaultFetch = vi.fn(async () => {
      throw new Error("should not bypass login-shell proxy");
    });
    const proxiedFetch = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({
        HTTPS_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "corp.example",
      }),
      defaultFetch,
      createProxySession: () => ({
        setProxy,
        fetch: async (input, init) => {
          expect(typeof input).toBe("string");
          // Electron's net.fetch / session.fetch rejects 3xx under redirect:"manual".
          if (init?.redirect === "manual")
            throw new Error("Redirect was cancelled");
          const target = typeof input === "string" ? input : input.url;
          requestedViaProxy.push(target);
          return feed.fetch(new URL(target));
        },
      }),
    });

    const { updater, host } = await setup(feed, { fetch: proxiedFetch });
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(defaultFetch).not.toHaveBeenCalled();
      expect(setProxy).toHaveBeenCalledTimes(1);
      expect(setProxy).toHaveBeenCalledWith({
        mode: "fixed_servers",
        proxyRules: "https=http://127.0.0.1:7890",
        proxyBypassRules: "corp.example,localhost,127.0.0.1,[::1],<local>",
      });
      expect(requestedViaProxy).toEqual([
        `${RELEASES}/download/desktop-channel-stable/manifest.json`,
        `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
        `${RELEASES}/download/v0.17.0/LingerX-0.17.0-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      await host.stop("quit");
    }

    const directFeed = release("0.17.1");
    const requestedViaSystem: string[] = [];
    const createProxySession = vi.fn();
    const systemProxiedFetch = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({}),
      defaultFetch: async (input, init) => {
        expect(typeof input).toBe("string");
        if (init?.redirect === "manual")
          throw new Error("Redirect was cancelled");
        const target = typeof input === "string" ? input : input.url;
        requestedViaSystem.push(target);
        return directFeed.fetch(new URL(target));
      },
      createProxySession,
    });
    const second = await setup(directFeed, { fetch: systemProxiedFetch });
    try {
      await second.updater.check();
      expect(second.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.1",
      });
      expect(createProxySession).not.toHaveBeenCalled();
      expect(requestedViaSystem).toEqual([
        `${RELEASES}/download/desktop-channel-stable/manifest.json`,
        `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
        `${RELEASES}/download/v0.17.1/LingerX-0.17.1-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      await second.host.stop("quit");
    }
  });
});

describe("UpdaterModule ready-state re-check", () => {
  const createMutableFeed = (defaultTarget = "darwin-arm64") => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const files: Record<string, Buffer> = {};
    const requested: string[] = [];
    let failMode: "none" | "network" | "no-manifest" | "bad-checksum" = "none";
    const publish = (
      version: string,
      options: {
        body?: Buffer;
        file?: string;
        target?: string;
        packages?: Record<string, { file: string; body: Buffer }>;
      } = {},
    ) => {
      const target = options.target ?? defaultTarget;
      const entries = options.packages ?? {
        [target]: {
          file:
            options.file ??
            (target.startsWith("win32")
              ? `Linger-${version}-windows-x64-setup.exe`
              : `Linger-${version}-macos-arm64.app.tar.gz`),
          body: options.body ?? Buffer.from(`payload-${version}`),
        },
      };
      const manifestPackages: Record<
        string,
        { file: string; sha256: string; size: number }
      > = {};
      for (const [key, pkg] of Object.entries(entries)) {
        manifestPackages[key] = {
          file: pkg.file,
          sha256: createHash("sha256").update(pkg.body).digest("hex"),
          size: pkg.body.length,
        };
        files[`${RELEASES}/download/v${version}/${pkg.file}`] = pkg.body;
      }
      const manifest = Buffer.from(
        JSON.stringify({ schema: 2, version, packages: manifestPackages }),
      );
      files[`${RELEASES}/download/desktop-channel-stable/manifest.json`] =
        manifest;
      files[`${RELEASES}/download/desktop-channel-stable/manifest.json.sig`] =
        Buffer.from(sign(null, manifest, privateKey).toString("base64"));
    };
    const fetch = (async (url: URL) => {
      const href = url.toString();
      requested.push(href);
      if (failMode === "network") {
        throw new Error("network unreachable");
      }
      if (
        failMode === "no-manifest" &&
        (href.endsWith("/manifest.json") || href.endsWith("/manifest.json.sig"))
      ) {
        return new Response("missing", { status: 404 });
      }
      const content = files[href];
      if (!content) return new Response("missing", { status: 404 });
      if (failMode === "bad-checksum" && href.includes("/download/v")) {
        return new Response(new Uint8Array(Buffer.from("corrupted")));
      }
      return new Response(new Uint8Array(content));
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      files,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      publish,
      requested,
      setFailMode: (next: typeof failMode) => {
        failMode = next;
      },
    };
  };

  it("re-checks from ready, skips re-download on same version, upgrades directly to a newer version, and removes the old stage", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    const prepared: string[] = [];
    const { updater, bundle, downloads, host, announced, restarts } =
      await setup(feed, {
        version: "0.1.14",
        prepareUpdate: async (stagedPath) => {
          prepared.push(path.basename(path.dirname(stagedPath)));
        },
      });
    const emitted: string[] = [];
    host.ctx.bus.on("update.changed", (kind) => emitted.push(kind));

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);
    expect(prepared).toEqual([".LingerX-update-0.2.0"]);

    // Same version re-check reads manifest only, emits no state flicker, and skips download.
    emitted.length = 0;
    const beforeSame = feed.requested.length;
    await updater.check();
    expect(feed.requested.slice(beforeSame)).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
    ]);
    expect(emitted).toEqual([]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);

    // Newer version 0.2.2 replaces 0.2.0 silently without dropping ready, then removes 0.2.0.
    feed.publish("0.2.2");
    await updater.check();
    expect(emitted).toEqual(["ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
    expect(announced).toEqual([
      { kind: "ready", version: "0.2.0" },
      { kind: "ready", version: "0.2.2" },
    ]);
    expect(prepared).toEqual([
      ".LingerX-update-0.2.0",
      ".LingerX-update-0.2.2",
    ]);
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.2",
      STAGED_METADATA_FILE,
    ]);

    await updater.install();
    expect(restarts()).toBe(1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      "payload-0.2.2",
    );
    await host.stop("quit");
  });

  it("keeps the staged ready update intact on offline errors, bad checksums, 404 manifests, or older versions", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    const { updater, downloads, host } = await setup(feed, {
      version: "0.1.14",
    });

    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    feed.setFailMode("network");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);

    feed.setFailMode("no-manifest");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);

    // Older/rolled-back feed leaves the verified 0.2.0 stage untouched.
    feed.setFailMode("none");
    feed.publish("0.1.19");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);

    // Bad checksum on newer 0.2.2 keeps 0.2.0 ready and removes the corrupt download.
    feed.publish("0.2.2");
    feed.setFailMode("bad-checksum");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);

    // Subsequent clean check promotes straight to 0.2.2.
    feed.setFailMode("none");
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.2",
      STAGED_METADATA_FILE,
    ]);
    await host.stop("quit");
  });

  it("re-downloads when the staged bundle is deleted externally and coalesces concurrent ready re-checks", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    let releaseManifest: (() => void) | undefined;
    let holdManifest = false;
    const controlledFetch = (async (url: URL) => {
      if (holdManifest && url.pathname.endsWith("/manifest.json")) {
        await new Promise<void>((resolve) => {
          releaseManifest = resolve;
        });
      }
      return feed.fetch(url);
    }) as unknown as typeof globalThis.fetch;

    const { updater, downloads, host } = await setup(feed, {
      version: "0.1.14",
      fetch: controlledFetch,
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    // Coalesce concurrent re-checks while state stays ready.
    holdManifest = true;
    const before = feed.requested.length;
    const first = updater.check();
    const second = updater.check();
    expect(second).toBe(first);
    await waitFor(() => releaseManifest !== undefined);
    holdManifest = false;
    releaseManifest!();
    await Promise.all([first, second]);
    expect(
      feed.requested.slice(before).filter((u) => u.endsWith("/manifest.json"))
        .length,
    ).toBe(1);

    // Deleting the staged folder externally drops out of ready immediately and re-stages it.
    const recoveryStates: string[] = [];
    const offRecovery = host.ctx.bus.on("update.changed", (kind) =>
      recoveryStates.push(kind),
    );
    rmSync(path.join(downloads, ".LingerX-update-0.2.0"), {
      recursive: true,
      force: true,
    });
    await updater.check();
    offRecovery();
    expect(
      recoveryStates.filter((kind, i) => kind !== recoveryStates[i - 1]),
    ).toEqual(["checking", "downloading", "ready"]);
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });
    expect(readdirSync(downloads).sort()).toEqual([
      ".LingerX-update-0.2.0",
      STAGED_METADATA_FILE,
    ]);
    await host.stop("quit");
  });

  it("lets install() apply the prior ready version if clicked mid-prepareUpdate of a newer version and discards the superseded stage", async () => {
    const feed = createMutableFeed();
    feed.publish("0.2.0");
    let releaseSecondPrepare!: () => void;
    let secondPrepareSignal: AbortSignal | undefined;
    let prepareCount = 0;
    const { updater, bundle, downloads, host, announced, restarts } =
      await setup(feed, {
        version: "0.1.14",
        prepareUpdate: async (_stagedPath, signal) => {
          prepareCount += 1;
          if (prepareCount === 2) {
            secondPrepareSignal = signal;
            await new Promise<void>((resolve) => {
              releaseSecondPrepare = resolve;
            });
          }
        },
      });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

    feed.publish("0.2.2");
    const upgradeCheck = updater.check();
    await waitFor(() => secondPrepareSignal !== undefined);

    // User clicks Restart to Update while 0.2.2 is still preparing.
    await updater.install();
    expect(secondPrepareSignal!.aborted).toBe(true);
    expect(restarts()).toBe(1);
    expect(readFileSync(path.join(bundle, "version"), "utf8")).toBe(
      "payload-0.2.0",
    );

    releaseSecondPrepare();
    await upgradeCheck;
    expect(updater.state()).toEqual({ kind: "installing", version: "0.2.0" });
    expect(announced).toEqual([{ kind: "ready", version: "0.2.0" }]);
    expect(existsSync(path.join(downloads, ".LingerX-update-0.2.2"))).toBe(
      false,
    );
    await host.stop("quit");
  });

  it("replaces and cleans up older Windows archive and colliding setup.exe stages", async () => {
    // 1. windows-archive mode beside installDir.
    const archFeed = createMutableFeed("win32-x64-archive");
    const archZip020 = buildTestZip([
      { name: "Linger/LingerX.exe", data: "MZ-0.2.0" },
      { name: "Linger/resources/launcher/LingerX.exe", data: "launcher" },
      { name: "Linger/resources/app.asar", data: "ASAR-new" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "helper",
      },
    ]);
    const archZip022 = buildTestZip([
      { name: "Linger/LingerX.exe", data: "MZ-0.2.2" },
      { name: "Linger/resources/launcher/LingerX.exe", data: "launcher" },
      { name: "Linger/resources/app.asar", data: "ASAR-new" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "helper",
      },
    ]);
    archFeed.publish("0.2.0", {
      file: "Linger-0.2.0-windows-x64.zip",
      body: archZip020,
    });
    const winRoot = tempDirectory();
    const installDir = path.join(winRoot, "Linger");
    mkdirSync(installDir, { recursive: true });
    const winDownloads = path.join(winRoot, "updates");
    const archRun = await setup(archFeed, {
      version: "0.1.14",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      downloadDirectory: winDownloads,
      extract: async (archive, directory) => {
        const is022 = readFileSync(archive).equals(archZip022);
        const compDir = path.join(directory, "resources", "computer");
        const launcherDir = path.join(directory, "resources", "launcher");
        mkdirSync(compDir, { recursive: true });
        mkdirSync(launcherDir, { recursive: true });
        writeFileSync(
          path.join(directory, "LingerX.exe"),
          is022 ? "MZ-0.2.2" : "MZ-0.2.0",
        );
        writeFileSync(
          path.join(directory, "resources", "app.asar"),
          "ASAR-new",
        );
        writeFileSync(
          path.join(compDir, "linger-computer-daemon.exe"),
          "helper",
        );
        writeFileSync(path.join(launcherDir, "LingerX.exe"), "launcher");
      },
    });
    await archRun.updater.check();
    expect(archRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.0",
    });
    expect(existsSync(path.join(winRoot, ".LingerX-update-0.2.0"))).toBe(true);

    archFeed.publish("0.2.2", {
      file: "Linger-0.2.2-windows-x64.zip",
      body: archZip022,
    });
    await archRun.updater.check();
    expect(archRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.2",
    });
    expect(existsSync(path.join(winRoot, ".LingerX-update-0.2.0"))).toBe(false);
    expect(existsSync(path.join(winRoot, ".LingerX-update-0.2.2"))).toBe(true);
    await archRun.host.stop("quit");

    // 2. windows-setup fallback with unversioned colliding filename.
    const setupFeed = createMutableFeed("win32-x64");
    setupFeed.publish("0.2.0", { file: "Linger-setup.exe" });
    const spawned: string[] = [];
    const spawnMock: SpawnSetup = (file) => {
      spawned.push(file);
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => undefined;
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    const setupRun = await setup(setupFeed, {
      version: "0.1.14",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup" },
      spawn: spawnMock,
    });
    await setupRun.updater.check();
    expect(readdirSync(setupRun.downloads).sort()).toEqual([
      "Linger-setup.exe",
      STAGED_METADATA_FILE,
    ]);

    setupFeed.publish("0.2.2", { file: "Linger-setup.exe" });
    await setupRun.updater.check();
    expect(setupRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.2.2",
    });
    expect(readdirSync(setupRun.downloads).sort()).toEqual([
      "0.2.2-Linger-setup.exe",
      STAGED_METADATA_FILE,
    ]);
    await setupRun.updater.install();
    expect(spawned).toEqual([
      path.join(setupRun.downloads, "0.2.2-Linger-setup.exe"),
    ]);
    await setupRun.host.stop("quit");
  });

  it("advances staged version automatically on the periodic check timer and retries on backoff after ready-state errors", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const feed = createMutableFeed();
      feed.publish("0.2.0");
      const { updater, host } = await setup(feed, {
        version: "0.1.14",
        checkDelayMs: 1000,
        checkIntervalMs: 60_000,
        retryDelayMs: 5_000,
      });

      const waitRealIo = async (predicate: () => boolean): Promise<void> => {
        for (let i = 0; i < 100; i++) {
          if (predicate()) return;
          await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
        }
        throw new Error("Timed out waiting for async update I/O");
      };

      await vi.advanceTimersByTimeAsync(1000);
      await waitRealIo(
        () =>
          updater.state().kind === "ready" &&
          (updater.state() as { version?: string }).version === "0.2.0",
      );
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

      // Next periodic check hits a transient network error -> keeps 0.2.0 ready and schedules 5s retry.
      const beforeFail = feed.requested.length;
      feed.publish("0.2.2");
      feed.setFailMode("network");
      await vi.advanceTimersByTimeAsync(60_000);
      await waitRealIo(() => feed.requested.length > beforeFail);
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.0" });

      // Recovers after retryDelayMs (5s), well before the 60s normal interval.
      feed.setFailMode("none");
      await vi.advanceTimersByTimeAsync(5_000);
      await waitRealIo(
        () =>
          updater.state().kind === "ready" &&
          (updater.state() as { version?: string }).version === "0.2.2",
      );
      expect(updater.state()).toEqual({ kind: "ready", version: "0.2.2" });
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits monotonic live byte progress on update.progress without spamming update.changed and clears progress when ready", async () => {
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": {
            file,
            sha256: createHash("sha256").update(payload).digest("hex"),
            size: payload.length,
          },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );
    const chunkedFetch = async (url: URL) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(payload.subarray(0, 9)));
          controller.enqueue(new Uint8Array(payload.subarray(9, 18)));
          controller.enqueue(new Uint8Array(payload.subarray(18, 27)));
          controller.enqueue(new Uint8Array(payload.subarray(27)));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };

    let progressDuringPrepare: ReturnType<UpdaterModule["downloadProgress"]>;
    const { updater, host } = await setup(
      {
        fetch: chunkedFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {
        prepareUpdate: async () => {
          progressDuringPrepare = updater.downloadProgress();
        },
      },
    );
    const transitions: string[] = [];
    const observedProgress: number[] = [];
    host.ctx.bus.on("update.changed", (kind) => transitions.push(kind));
    host.ctx.bus.on("update.progress", () => {
      const p = updater.downloadProgress();
      if (p) observedProgress.push(p.bytesDownloaded);
    });

    await updater.check();

    expect(transitions).toEqual(["checking", "downloading", "ready"]);
    expect(observedProgress[0]).toBe(0);
    expect(observedProgress.at(-1)).toBe(payload.length);
    for (let i = 1; i < observedProgress.length; i++) {
      expect(observedProgress[i]).toBeGreaterThanOrEqual(
        observedProgress[i - 1]!,
      );
    }
    expect(progressDuringPrepare).toEqual({
      version: "0.17.0",
      bytesDownloaded: payload.length,
      bytesTotal: payload.length,
    });
    expect(updater.downloadProgress()).toBeUndefined();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("resumes interrupted downloads via HTTP 206 Range + strong If-Range across transient drops and manual Retry", async () => {
    const payload = Buffer.from(
      "Linger-Canary-resumable-archive-payload-0123456789ABCDEF",
    );
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": { file, sha256, size: payload.length },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );

    const rangeHeaders: Array<{ range?: string; ifRange?: string }> = [];
    let packageCalls = 0;
    let activeDropSocket: AddressInfo | import("node:net").Socket | null = null;
    let dropAtBytes = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.endsWith("/manifest.json")) {
        res.writeHead(200);
        res.end(manifest);
        return;
      }
      if (req.url?.endsWith("/manifest.json.sig")) {
        res.writeHead(200);
        res.end(sig);
        return;
      }
      packageCalls += 1;
      const range = req.headers.range;
      const ifRange = req.headers["if-range"];
      rangeHeaders.push({
        range,
        ifRange: Array.isArray(ifRange) ? ifRange[0] : ifRange,
      });
      const match = /^bytes=(\d+)-$/.exec(range ?? "");
      const start = match ? Number(match[1]) : 0;
      const slice = payload.subarray(start);
      if (start > 0) {
        res.writeHead(206, {
          "content-length": slice.length,
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          etag: '"strong-etag-1"',
          connection: "close",
        });
      } else {
        res.writeHead(200, {
          "content-length": payload.length,
          etag: '"strong-etag-1"',
          connection: "close",
        });
      }
      // Drop first 3 attempts deterministically once the 12-byte chunk is flushed
      // so check #1 (max 2 attempts) fails at 24 bytes and check #2 (manual Retry)
      // drops once at 36 bytes before finishing cleanly on its in-flight retry.
      if (packageCalls <= 3) {
        dropAtBytes = start + 12;
        activeDropSocket = res.socket;
        res.write(slice.subarray(0, 12));
      } else {
        res.end(slice);
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.mocked(updateFetch).mockImplementation((url, init) =>
      realUpdateFetch(new URL(url.pathname, base), {
        ...init,
        allowLocal: true,
      }),
    );
    try {
      const { updater, downloads, bundle, host } = await setup(
        {
          fetch: undefined as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        {
          fetch: undefined,
          downloadMaxAttempts: 2,
          downloadRetryDelayMs: 0,
        },
      );
      host.ctx.bus.on("update.progress", () => {
        if (
          activeDropSocket &&
          "destroy" in activeDropSocket &&
          (updater.downloadProgress()?.bytesDownloaded ?? 0) >= dropAtBytes
        ) {
          const sock = activeDropSocket;
          activeDropSocket = null;
          sock.destroy();
        }
      });

      // First check exhausts 2 attempts (0->12, 12->24) and retains only the .part file.
      await updater.check();
      expect(updater.state().kind).toBe("failed");
      const partName = `${file}.${sha256.slice(0, 16)}.part`;
      expect(readdirSync(downloads)).toEqual([partName]);
      expect(lstatSync(path.join(downloads, partName)).size).toBe(24);

      // Manual Retry (second check) resumes from byte 24, survives one more drop at 36, and finishes.
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);
      expect(rangeHeaders).toEqual([
        { range: undefined, ifRange: undefined },
        { range: "bytes=12-", ifRange: '"strong-etag-1"' },
        { range: "bytes=24-", ifRange: undefined },
        { range: "bytes=36-", ifRange: '"strong-etag-1"' },
      ]);

      await updater.install();
      expect(readFileSync(path.join(bundle, "version"))).toEqual(payload);
      await host.stop("quit");
    } finally {
      vi.mocked(updateFetch).mockReset();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("falls back to a clean full download on HTTP 416, invalid Content-Range, weak ETag, or corrupted .part prefix", async () => {
    const payload = Buffer.from("verified-full-shell-archive-bytes");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const partName = `${file}.${sha256.slice(0, 16)}.part`;

    for (const scenario of [
      "416",
      "bad-content-range",
      "corrupt-part",
    ] as const) {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version: "0.17.0",
          packages: {
            "darwin-arm64": { file, sha256, size: payload.length },
          },
        }),
      );
      const sig = Buffer.from(
        sign(null, manifest, privateKey).toString("base64"),
      );
      const seenIfRanges: Array<string | undefined> = [];
      const customFetch = async (url: URL, init?: RequestInit) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        const headers = new Headers(init?.headers);
        seenIfRanges.push(headers.get("if-range") ?? undefined);
        const range = headers.get("range");
        if (range) {
          if (scenario === "416") {
            return new Response(null, { status: 416 });
          }
          if (scenario === "bad-content-range") {
            return new Response(new Uint8Array(payload.subarray(0, 5)), {
              status: 206,
              headers: {
                "content-range": `bytes 0-4/${payload.length}`,
                etag: 'W/"weak-etag"',
              },
            });
          }
          const start = Number(/^bytes=(\d+)-$/.exec(range)![1]);
          return new Response(new Uint8Array(payload.subarray(start)), {
            status: 206,
            headers: {
              "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              etag: 'W/"weak-etag"',
            },
          });
        }
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { etag: 'W/"weak-etag"' },
        });
      };

      const run = await setup(
        {
          fetch: customFetch as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        { fetch: customFetch },
      );
      mkdirSync(run.downloads, { recursive: true });
      writeFileSync(
        path.join(run.downloads, partName),
        scenario === "corrupt-part"
          ? Buffer.from("CORRUPTED")
          : payload.subarray(0, 9),
      );

      await run.updater.check();
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(readdirSync(run.downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);
      expect(seenIfRanges.every((v) => v === undefined)).toBe(true);
      await run.updater.install();
      expect(readFileSync(path.join(run.bundle, "version"))).toEqual(payload);
      await run.host.stop("quit");
    }
  });

  it("handles capped 206 sub-ranges, premature clean EOF truncation, non-retryable 403 .part retention, stop() abort, and Windows rename lock retries", async () => {
    const payload = Buffer.from("0123456789abcdefghijABCDEFGHIJ");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const partName = `${file}.${sha256.slice(0, 16)}.part`;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const winFile = "Linger-0.17.0-windows-x64-setup.exe";
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": { file, sha256, size: payload.length },
          "win32-x64": { file: winFile, sha256, size: payload.length },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );

    // 1. Clean premature EOF (0..9) -> non-retryable 403 keeps .part -> capped 206 sub-ranges (10..19, 20..29).
    let phase: "truncate" | "403" | "capped-206" = "truncate";
    const seenRanges: Array<string | null> = [];
    const customFetch = async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      seenRanges.push(range);
      if (phase === "truncate") {
        // Stream ends cleanly at 10/30 bytes without Content-Length.
        return new Response(new Uint8Array(payload.subarray(0, 10)), {
          status: 200,
        });
      }
      if (phase === "403") {
        return new Response(null, { status: 403 });
      }
      const start = Number(/^bytes=(\d+)-$/.exec(range ?? "")![1]);
      const end = Math.min(start + 9, payload.length - 1);
      return new Response(new Uint8Array(payload.subarray(start, end + 1)), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${payload.length}`,
          etag: '"subrange-etag"',
        },
      });
    };

    const run1 = await setup(
      {
        fetch: customFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {
        fetch: customFetch,
        downloadMaxAttempts: 1,
        downloadRetryDelayMs: 0,
      },
    );
    await run1.updater.check();
    expect(run1.updater.state().kind).toBe("failed");
    expect(lstatSync(path.join(run1.downloads, partName)).size).toBe(10);

    phase = "403";
    await run1.updater.check();
    expectFail(
      run1.updater,
      expect.stringContaining("returned 403"),
      "download",
    );
    // Non-retryable 403 must keep the valid 10-byte .part prefix intact.
    expect(lstatSync(path.join(run1.downloads, partName)).size).toBe(10);

    phase = "capped-206";
    await run1.updater.check();
    expect(run1.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(seenRanges).toEqual([null, "bytes=10-", "bytes=10-", "bytes=20-"]);
    await run1.host.stop("quit");

    // 2. stop() mid-download aborts the active fetch Signal, preserves .part, and does not emit failed after stop.
    let streamSignal: AbortSignal | undefined;
    const hangingFetch = async (url: URL, init?: RequestInit) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      streamSignal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(payload.subarray(0, 8)));
          init?.signal?.addEventListener(
            "abort",
            () => {
              controller.error(new Error("aborted"));
            },
            { once: true },
          );
        },
      });
      return new Response(stream, { status: 200 });
    };
    const run2 = await setup(
      {
        fetch: hangingFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      { fetch: hangingFetch },
    );
    const pendingCheck = run2.updater.check();
    await waitFor(
      () => (run2.updater.downloadProgress()?.bytesDownloaded ?? 0) === 8,
    );
    await run2.host.stop("quit");
    await pendingCheck;
    expect(streamSignal?.aborted).toBe(true);
    expect(run2.updater.state().kind).not.toBe("failed");
    expect(lstatSync(path.join(run2.downloads, partName)).size).toBe(8);

    // 3. Windows transient EPERM/EBUSY lock on .part -> file promotion retries via renameRetrying.
    const renameSpy = vi.spyOn(fsPromises, "rename");
    renameSpy.mockClear();
    renameSpy
      .mockRejectedValueOnce(
        Object.assign(new Error("EBUSY"), { code: "EBUSY" }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      );
    try {
      const winFetch = async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        return new Response(new Uint8Array(payload));
      };
      const winRun = await setup(
        {
          fetch: winFetch as unknown as typeof globalThis.fetch,
          files: {},
          requested: [],
          publicKey: publicKey
            .export({ type: "spki", format: "pem" })
            .toString(),
        },
        {
          platform: "win32",
          arch: "x64",
          install: { kind: "windows-setup" },
          fetch: winFetch,
        },
      );
      await winRun.updater.check();
      expect(renameSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(winRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      await winRun.host.stop("quit");
    } finally {
      renameSpy.mockRestore();
    }
  });
});

describe("updateInstallFor", () => {
  it("swaps the macOS bundle, runs the Windows setup and links elsewhere", () => {
    const none = () => false;
    expect(
      updateInstallFor(
        "darwin",
        "/Applications/LingerX.app/Contents/MacOS/LingerX",
        none,
      ),
    ).toEqual({
      kind: "app-bundle",
      appBundle: path.resolve("/Applications/LingerX.app"),
    });
    const installed = "C:\\Users\\a\\AppData\\Local\\Programs\\LingerX";
    expect(
      updateInstallFor(
        "win32",
        `${installed}\\LingerX.exe`,
        (file) => file === `${installed}\\Uninstall LingerX.exe`,
      ),
    ).toEqual({
      kind: "windows-setup",
      installDir: installed,
      layout: "flat",
    });
    // The portable folder has no uninstaller.
    expect(updateInstallFor("win32", "D:\\LingerX\\LingerX.exe", none)).toEqual(
      {
        kind: "download",
      },
    );
    expect(updateInstallFor("linux", "/opt/lingerx/lingerx", none)).toEqual({
      kind: "download",
    });
  });
});

describe("appBundleOf", () => {
  it("finds the app bundle around the executable", () => {
    expect(
      appBundleOf("/Applications/LingerX.app/Contents/MacOS/LingerX"),
    ).toBe(path.resolve("/Applications/LingerX.app"));
    expect(appBundleOf("/usr/lib/electron/electron")).toBeUndefined();
  });
});

describe("UpdaterModule legacy cleanup and staged bundle reuse", () => {
  it("cleans legacy .Linger-update-* and .Linger-old-* directories alongside .LingerX-* leftovers", async () => {
    const feed = release("0.17.0");
    const root = tempDirectory();
    const applications = path.join(root, "Applications");
    const bundle = path.join(applications, "LingerX.app");
    mkdirSync(bundle, { recursive: true });
    mkdirSync(path.join(applications, "Other.app"), { recursive: true });
    mkdirSync(path.join(applications, ".Linger-update-0.1.13", "Linger.app"), {
      recursive: true,
    });
    mkdirSync(path.join(applications, ".Linger-old-12345"), {
      recursive: true,
    });
    mkdirSync(path.join(applications, ".LingerX-old-67890"), {
      recursive: true,
    });
    const downloads = path.join(root, "updates");
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle },
      downloadDirectory: downloads,
      logDirectory: path.join(root, "logs"),
      fetch: feed.fetch,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const host = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      updater,
    ]);
    await host.start();
    try {
      await waitFor(() => readdirSync(applications).length === 2);
      expect(readdirSync(applications).sort()).toEqual([
        "LingerX.app",
        "Other.app",
      ]);
    } finally {
      await host.stop("quit");
    }
  });

  it("reuses a verified staged macOS app bundle after a plain quit without re-downloading, and replaces it when a newer release arrives", async () => {
    const feed17 = release("0.17.0");
    const first = await setup(feed17);
    await first.updater.check();
    expect(first.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(
      feed17.requested.filter((url) => url.endsWith(".tar.gz")),
    ).toHaveLength(1);
    // Simulate plain Cmd+Q without clicking Restart to Update.
    await first.host.stop("quit");

    // Seed an unrelated legacy staged dir to ensure cleanup still sweeps it while preserving the verified 0.17.0 stage.
    mkdirSync(path.join(first.applications, ".Linger-update-0.1.13"), {
      recursive: true,
    });

    const extractSpy = vi.fn(async () => {
      throw new Error("should not re-extract reused bundle");
    });
    const secondDownloadsBefore = feed17.requested.filter((url) =>
      url.endsWith(".tar.gz"),
    ).length;
    let restarts = 0;
    const second = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: first.bundle },
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      fetch: feed17.fetch,
      extract: extractSpy,
      verifyMacAppSignature: async () => {},
      publicKey: feed17.publicKey,
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const secondHost = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        second,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await secondHost.start();
    try {
      // Startup cleanup sweeps legacy .Linger-update-* while preserving verified .LingerX-update-0.17.0 in downloadDirectory.
      await waitFor(
        () =>
          !readdirSync(first.applications).includes(".Linger-update-0.1.13"),
      );
      expect(readdirSync(first.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(first.downloads).sort()).toEqual([
        ".LingerX-update-0.17.0",
        STAGED_METADATA_FILE,
      ]);

      await second.check();
      expect(second.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(
        feed17.requested.filter((url) => url.endsWith(".tar.gz")),
      ).toHaveLength(secondDownloadsBefore);
      expect(extractSpy).not.toHaveBeenCalled();

      // Now simulate a third launch where 0.18.0 is published: old 0.17.0 stage is discarded and 0.18.0 is downloaded.
    } finally {
      await secondHost.stop("quit");
    }

    const feed18 = release("0.18.0");
    const third = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: first.bundle },
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      fetch: feed18.fetch,
      extract: async (_archive, directory) => {
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, "0.18.0");
      },
      verifyMacAppSignature: async () => {},
      publicKey: feed18.publicKey,
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const thirdHost = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        third,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await thirdHost.start();
    try {
      await third.check();
      expect(third.state()).toEqual({ kind: "ready", version: "0.18.0" });
      expect(readdirSync(first.applications)).toEqual(["LingerX.app"]);
      expect(readdirSync(first.downloads).sort()).toEqual([
        ".LingerX-update-0.18.0",
        STAGED_METADATA_FILE,
      ]);
      await third.install();
      expect(restarts).toBe(1);
      expect(readFileSync(path.join(first.bundle, "version"), "utf8")).toBe(
        "0.18.0",
      );
    } finally {
      await thirdHost.stop("quit");
    }
  });

  it("creates stagedDir 0o700 and atomically writes 0o600 metadata with file-tree SHA-256 manifest, rejecting escaping symlinks", async () => {
    const feed = release("0.17.0");
    const first = await setup(feed, {
      extract: async (archive, directory) => {
        const app = path.join(directory, "LingerX.app");
        writeValidMacApp(app, readFileSync(archive));
        if (process.platform !== "win32") {
          mkdirSync(path.join(app, "Contents", "Frameworks"), {
            recursive: true,
          });
          symlinkSync(
            "../MacOS/LingerX",
            path.join(app, "Contents", "Frameworks", "CurrentBin"),
          );
        }
      },
    });
    try {
      await first.updater.check();
      expect(first.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });

      const stagedDir = path.join(first.downloads, ".LingerX-update-0.17.0");
      const metaFile = path.join(stagedDir, ".lingerx-staged.json");
      if (process.platform !== "win32") {
        expect(lstatSync(stagedDir).mode & 0o777).toBe(0o700);
        expect(lstatSync(metaFile).mode & 0o777).toBe(0o600);
      }
      // Atomic write leaves no stray temporary metadata files behind.
      expect(
        readdirSync(stagedDir).filter((name) => name.endsWith(".tmp")),
      ).toEqual([]);

      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
        version: string;
        treeManifest: {
          algorithm: string;
          treeDigest: string;
          entries: Record<string, string>;
        };
      };
      expect(meta.version).toBe("0.17.0");
      expect(meta.treeManifest.algorithm).toBe("sha256");
      expect(meta.treeManifest.treeDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(meta.treeManifest.entries["Contents/Info.plist"]).toMatch(
        /^file:\d+:[0-9a-f]{64}$/,
      );
      expect(meta.treeManifest.entries["Contents/MacOS/LingerX"]).toMatch(
        /^file:\d+:[0-9a-f]{64}$/,
      );
      if (process.platform !== "win32") {
        expect(
          meta.treeManifest.entries["Contents/Frameworks/CurrentBin"],
        ).toBe("symlink:../MacOS/LingerX");
      }
    } finally {
      await first.host.stop("quit");
    }

    if (process.platform !== "win32") {
      const escapingFeed = release("0.17.1");
      const escaping = await setup(escapingFeed, {
        extract: async (archive, directory) => {
          const app = path.join(directory, "LingerX.app");
          writeValidMacApp(app, readFileSync(archive));
          symlinkSync("/etc/hosts", path.join(app, "Contents", "escape-link"));
        },
      });
      try {
        await escaping.updater.check();
        expect(escaping.updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/symlink escaping/i),
        });
        expect(
          existsSync(path.join(escaping.downloads, ".LingerX-update-0.17.1")),
        ).toBe(false);
        expect(
          existsSync(
            path.join(escaping.applications, ".LingerX-update-0.17.1"),
          ),
        ).toBe(false);
      } finally {
        await escaping.host.stop("quit");
      }
    }
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlink stagedDir, unsafe permissions, and wrong uid on reuse and falls back to re-downloading",
    async () => {
      const feed = release("0.17.0");
      const first = await setup(feed);
      await first.updater.check();
      expect(first.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      await first.host.stop("quit");

      const stagedDir = path.join(first.downloads, ".LingerX-update-0.17.0");

      // Case 1: stagedDir replaced with a symlink pointing outside.
      const decoyDir = path.join(tempDirectory(), "decoy-stage");
      mkdirSync(decoyDir, { recursive: true });
      writeFileSync(path.join(decoyDir, "keep"), "safe");
      rmSync(stagedDir, { recursive: true, force: true });
      symlinkSync(decoyDir, stagedDir);

      const downloadsBefore1 = feed.requested.filter((u) =>
        u.endsWith(".tar.gz"),
      ).length;
      const run1 = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: first.bundle },
        downloadDirectory: first.downloads,
        logDirectory: first.logs,
        fetch: feed.fetch,
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        verifyMacAppSignature: async () => {},
        publicKey: feed.publicKey,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        checkDelayMs: 60 * 60_000,
        cleanupDelayMs: 60 * 60_000,
      });
      const host1 = testHost(
        [
          stubModule("Config"),
          { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
          run1,
        ],
        { autoInstallUpdatesWhenIdle: false },
      );
      await host1.start();
      try {
        await run1.check();
        expect(run1.state()).toEqual({ kind: "ready", version: "0.17.0" });
        expect(
          feed.requested.filter((u) => u.endsWith(".tar.gz")),
        ).toHaveLength(downloadsBefore1 + 1);
        // Symlink target outside Applications was NOT deleted.
        expect(readFileSync(path.join(decoyDir, "keep"), "utf8")).toBe("safe");
        expect(lstatSync(stagedDir).isDirectory()).toBe(true);
        expect(lstatSync(stagedDir).isSymbolicLink()).toBe(false);
      } finally {
        await host1.stop("quit");
      }

      // Case 2: stagedDir widened to group/other writable (0o775).
      chmodSync(stagedDir, 0o775);
      const downloadsBefore2 = feed.requested.filter((u) =>
        u.endsWith(".tar.gz"),
      ).length;
      const run2 = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: first.bundle },
        downloadDirectory: first.downloads,
        logDirectory: first.logs,
        fetch: feed.fetch,
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        verifyMacAppSignature: async () => {},
        publicKey: feed.publicKey,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        checkDelayMs: 60 * 60_000,
        cleanupDelayMs: 60 * 60_000,
      });
      const host2 = testHost(
        [
          stubModule("Config"),
          { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
          run2,
        ],
        { autoInstallUpdatesWhenIdle: false },
      );
      await host2.start();
      try {
        await run2.check();
        expect(run2.state()).toEqual({ kind: "ready", version: "0.17.0" });
        expect(
          feed.requested.filter((u) => u.endsWith(".tar.gz")),
        ).toHaveLength(downloadsBefore2 + 1);
        expect(statSync(stagedDir).mode & 0o777).toBe(0o700);
      } finally {
        await host2.stop("quit");
      }

      // Case 3: stagedDir owned by another uid is rejected and re-downloaded.
      const realUid = process.getuid?.() ?? 1000;
      let expectedUid = realUid + 1;
      const downloadsBefore3 = feed.requested.filter((u) =>
        u.endsWith(".tar.gz"),
      ).length;
      const run3 = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: first.bundle },
        downloadDirectory: first.downloads,
        logDirectory: first.logs,
        fetch: async (url) => {
          if (url.pathname.endsWith(".tar.gz")) {
            // Fresh extraction creates a directory owned by the real user.
            expectedUid = realUid;
          }
          return feed.fetch(url);
        },
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        currentUid: () => expectedUid,
        verifyMacAppSignature: async () => {},
        publicKey: feed.publicKey,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        checkDelayMs: 60 * 60_000,
        cleanupDelayMs: 60 * 60_000,
      });
      const host3 = testHost(
        [
          stubModule("Config"),
          { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
          run3,
        ],
        { autoInstallUpdatesWhenIdle: false },
      );
      await host3.start();
      try {
        await run3.check();
        expect(run3.state()).toEqual({ kind: "ready", version: "0.17.0" });
        expect(
          feed.requested.filter((u) => u.endsWith(".tar.gz")),
        ).toHaveLength(downloadsBefore3 + 1);
      } finally {
        await host3.stop("quit");
      }
    },
  );

  it("rejects empty or tampered LingerX.app on both cross-restart reuse and before #swap()", async () => {
    const feed = release("0.17.0");
    const first = await setup(feed);
    await first.updater.check();
    expect(first.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await first.host.stop("quit");

    const stagedDir = path.join(first.downloads, ".LingerX-update-0.17.0");
    const stagedApp = path.join(stagedDir, "LingerX.app");

    // Case 1: empty LingerX.app directory (no Info.plist / executable).
    rmSync(stagedApp, { recursive: true, force: true });
    mkdirSync(stagedApp, { recursive: true });
    const downloadsBefore1 = feed.requested.filter((u) =>
      u.endsWith(".tar.gz"),
    ).length;
    const run1 = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: first.bundle },
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      fetch: feed.fetch,
      extract: async (archive, directory) => {
        writeValidMacApp(
          path.join(directory, "LingerX.app"),
          readFileSync(archive),
        );
      },
      verifyMacAppSignature: async () => {},
      publicKey: feed.publicKey,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
    });
    const host1 = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        run1,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await host1.start();
    try {
      await run1.check();
      expect(run1.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(feed.requested.filter((u) => u.endsWith(".tar.gz"))).toHaveLength(
        downloadsBefore1 + 1,
      );
    } finally {
      await host1.stop("quit");
    }

    // Case 2: single-byte tamper inside LingerX.app caught on cross-restart reuse.
    writeFileSync(path.join(stagedApp, "version"), "tampered-payload");
    const downloadsBefore2 = feed.requested.filter((u) =>
      u.endsWith(".tar.gz"),
    ).length;
    let restarts = 0;
    const run2 = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: first.bundle },
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      fetch: feed.fetch,
      extract: async (archive, directory) => {
        writeValidMacApp(
          path.join(directory, "LingerX.app"),
          readFileSync(archive),
        );
      },
      verifyMacAppSignature: async () => {},
      publicKey: feed.publicKey,
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
    });
    const host2 = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        run2,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await host2.start();
    try {
      await run2.check();
      expect(run2.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(feed.requested.filter((u) => u.endsWith(".tar.gz"))).toHaveLength(
        downloadsBefore2 + 1,
      );

      // Case 3: tamper AFTER ready, right before #swap() — install must fail
      // without touching the installed bundle and discard the tampered stage.
      writeFileSync(
        path.join(stagedApp, "Contents", "MacOS", "LingerX"),
        "#!/bin/sh\necho pwned\n",
      );
      await run2.install();
      expect(run2.state()).toMatchObject({
        kind: "failed",
        error: expect.stringMatching(/file-tree manifest/i),
      });
      expect(restarts).toBe(0);
      expect(readFileSync(path.join(first.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
      expect(existsSync(stagedDir)).toBe(false);
    } finally {
      await host2.stop("quit");
    }
  });

  it("rejects codesign or Team ID mismatch on cross-restart reuse and before #swap()", async () => {
    const feed = release("0.17.0");
    const first = await setup(feed);
    await first.updater.check();
    expect(first.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await first.host.stop("quit");

    // Reuse fails signature check once -> falls back to re-download, which passes.
    let calls = 0;
    const downloadsBefore = feed.requested.filter((u) =>
      u.endsWith(".tar.gz"),
    ).length;
    let restarts = 0;
    const run = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: first.bundle },
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      fetch: feed.fetch,
      extract: async (archive, directory) => {
        writeValidMacApp(
          path.join(directory, "LingerX.app"),
          readFileSync(archive),
        );
      },
      verifyMacAppSignature: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("codesign Team ID mismatch");
        }
        if (calls === 3) {
          throw new Error("codesign revoked before swap");
        }
      },
      publicKey: feed.publicKey,
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
    });
    const host = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        run,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await host.start();
    try {
      await run.check();
      expect(run.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(calls).toBe(2);
      expect(feed.requested.filter((u) => u.endsWith(".tar.gz"))).toHaveLength(
        downloadsBefore + 1,
      );

      // Failure right before #swap() aborts install and preserves the installed bundle.
      await run.install();
      expect(run.state()).toMatchObject({
        kind: "failed",
        error: expect.stringMatching(/codesign revoked before swap/i),
      });
      expect(restarts).toBe(0);
      expect(readFileSync(path.join(first.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("verifies macOS codesign --verify --deep --strict, TeamIdentifier, and Authority matching", async () => {
    const devIdA = [
      "Identifier=ai.lingerx.desktop",
      "Authority=Developer ID Application: Linger Labs (TEAM123456)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
      "TeamIdentifier=TEAM123456",
    ].join("\n");
    const devIdB = [
      "Identifier=ai.lingerx.desktop",
      "Authority=Developer ID Application: Evil Corp (EVIL999999)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
      "TeamIdentifier=EVIL999999",
    ].join("\n");
    const adhoc = [
      "Identifier=ai.lingerx.desktop",
      "Signature=adhoc",
      "TeamIdentifier=not set",
    ].join("\n");

    expect(parseCodesignDetails(devIdA)).toEqual({
      teamIdentifier: "TEAM123456",
      authorities: [
        "Developer ID Application: Linger Labs (TEAM123456)",
        "Developer ID Certification Authority",
        "Apple Root CA",
      ],
      identifier: "ai.lingerx.desktop",
      adhoc: false,
    });
    expect(parseCodesignDetails(adhoc)).toEqual({
      teamIdentifier: undefined,
      authorities: [],
      identifier: "ai.lingerx.desktop",
      adhoc: true,
    });

    // 1. Matching Team ID & Authority passes.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return { stdout: "", stderr: devIdA };
        },
      ),
    ).resolves.toBeUndefined();

    // 2. codesign --verify --deep --strict failure rejects.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify")
            throw new Error("a sealed resource is missing");
          return { stdout: "", stderr: devIdA };
        },
      ),
    ).rejects.toThrow(/failed codesign verification/i);

    // 3. Team ID mismatch rejects.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr: args.at(-1) === "/Apps/LingerX.app" ? devIdA : devIdB,
          };
        },
      ),
    ).rejects.toThrow(/Team ID does not match/i);

    // 4. Downgrade from Developer ID to ad-hoc rejects.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr: args.at(-1) === "/Apps/LingerX.app" ? devIdA : adhoc,
          };
        },
      ),
    ).rejects.toThrow(/Team ID does not match/i);

    // 5. Authority mismatch when TeamIdentifier is absent (e.g. custom CA) rejects.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr:
              args.at(-1) === "/Apps/LingerX.app"
                ? "Authority=Trusted Signer A\nTeamIdentifier=not set\n"
                : "Authority=Untrusted Signer B\nTeamIdentifier=not set\n",
          };
        },
      ),
    ).rejects.toThrow(/signing authority does not match/i);

    // 6. Unsigned running dev app allows valid signed staged app.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          if (args.at(-1) === "/Apps/LingerX.app")
            throw new Error("not signed");
          return { stdout: "", stderr: devIdA };
        },
      ),
    ).resolves.toBeUndefined();
  });

  it("sweeps staged directories on deferred cleanup after check() observes no newer release and rejects non-semver stage names", async () => {
    // Stage a valid 0.17.0 update first.
    const feed17 = release("0.17.0");
    const first = await setup(feed17);
    await first.updater.check();
    expect(first.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await first.host.stop("quit");

    // Also plant a bogus non-semver stage folder that would cause compareVersions() to return NaN.
    const bogusStage = path.join(
      first.applications,
      ".LingerX-update-not-semver",
    );
    mkdirSync(bogusStage, { recursive: true });
    writeValidMacApp(path.join(bogusStage, "LingerX.app"), "bogus");
    if (process.platform !== "win32") chmodSync(bogusStage, 0o700);
    // Copy valid metadata shape with bogus version to ensure semver validation rejects it.
    writeFileSync(
      path.join(bogusStage, ".lingerx-staged.json"),
      JSON.stringify({
        version: "not-semver",
        sha256: "a".repeat(64),
        size: 10,
        file: "bogus.tar.gz",
      }),
      { mode: 0o600 },
    );

    // Remove persisted staged-update.json to simulate an orphaned stage dir
    // left behind without active ownership, then verify check() sweeps both.
    rmSync(path.join(first.downloads, STAGED_METADATA_FILE), { force: true });

    // Now start an updater where the feed reports 0.16.7 (no newer update than running 0.16.7),
    // and check() runs BEFORE the deferred cleanup timer fires.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sameFeed = release("0.16.7");
      const second = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: first.bundle },
        downloadDirectory: first.downloads,
        logDirectory: first.logs,
        fetch: sameFeed.fetch,
        verifyMacAppSignature: async () => {},
        publicKey: sameFeed.publicKey,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        checkDelayMs: 60 * 60_000,
        cleanupDelayMs: 10_000,
      });
      const secondHost = testHost([
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        second,
      ]);
      await secondHost.start();
      try {
        // check() sees feed version <= current version and sets #allowPreserveStaged = false.
        await second.check();
        expect(second.state()).toEqual({ kind: "idle" });

        // Deferred cleanup fires after 10s: #runCleanupOnce() must pass #allowPreserveStaged
        // (false), sweeping BOTH .LingerX-update-0.17.0 AND .LingerX-update-not-semver.
        await vi.advanceTimersByTimeAsync(10_000);
        const deadline = Date.now() + 5_000;
        while (
          readdirSync(first.applications).length > 1 ||
          readdirSync(first.downloads).length > 0
        ) {
          if (Date.now() > deadline) {
            throw new Error(
              `Expected leftovers to be swept, remaining apps: ${readdirSync(first.applications).join(", ")}; downloads: ${readdirSync(first.downloads).join(", ")}`,
            );
          }
          await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
        }
        expect(readdirSync(first.applications)).toEqual(["LingerX.app"]);
        expect(readdirSync(first.downloads)).toEqual([]);
      } finally {
        await secondHost.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }

    // Verify separately that even when preserveVerifiedNewer is true (before any check()),
    // a non-semver stage directory with a complete app bundle and 0o600 metadata is NOT
    // preserved by #isPreservableStartupStage (compareVersions returning NaN cannot bypass).
    const root2 = tempDirectory();
    const apps2 = path.join(root2, "Applications");
    const bundle2 = path.join(apps2, "LingerX.app");
    writeValidMacApp(bundle2, "0.16.7");
    const bogus2 = path.join(apps2, ".LingerX-update-abc");
    mkdirSync(bogus2, { recursive: true });
    writeValidMacApp(path.join(bogus2, "LingerX.app"), "abc");
    writeFileSync(
      path.join(bogus2, ".lingerx-staged.json"),
      JSON.stringify({
        version: "abc",
        sha256: "a".repeat(64),
        size: 10,
        file: "LingerX-abc.tar.gz",
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") {
      chmodSync(path.join(bogus2, ".lingerx-staged.json"), 0o600);
      chmodSync(bogus2, 0o700);
    }
    const updater2 = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "app-bundle", appBundle: bundle2 },
      downloadDirectory: path.join(root2, "updates"),
      logDirectory: path.join(root2, "logs"),
      verifyMacAppSignature: async () => {},
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 0,
    });
    const host2 = testHost([
      stubModule("Config"),
      { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
      updater2,
    ]);
    await host2.start();
    try {
      await waitFor(() => readdirSync(apps2).length === 1);
      expect(readdirSync(apps2)).toEqual(["LingerX.app"]);
    } finally {
      await host2.stop("quit");
    }
  });

  it("validates BSD and GNU tar listings against path traversal, escaping links, and unsupported entry types", () => {
    const dest = path.join(tempDirectory(), "stage");
    // Valid BSD tar and GNU tar listings (including an in-root relative symlink).
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x@ 0 user staff 0 Dec 5 04:00 LingerX.app/",
          "-rw-r--r--  0 user staff 42 Dec 5 04:00 LingerX.app/Contents/Info.plist",
          "lrwxr-xr-x  0 user staff 0 Dec 5 04:00 LingerX.app/Contents/Current -> Info.plist",
        ].join("\n"),
        dest,
      ),
    ).not.toThrow();
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x root/root 0 2026-12-05 04:00 LingerX.app/",
          "-rw-r--r-- root/root 42 2026-12-05 04:00 LingerX.app/Contents/Info.plist",
          "lrwxrwxrwx root/root 0 2026-12-05 04:00 LingerX.app/Contents/Current -> Info.plist",
        ].join("\n"),
        dest,
      ),
    ).not.toThrow();

    // Unsafe tar entries are rejected across both BSD and GNU formats.
    for (const badLine of [
      "-rw-r--r-- 0 user staff 10 Dec 5 04:00 /etc/passwd",
      "-rw-r--r-- root/root 10 2026-12-05 04:00 ../outside.txt",
      "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 LingerX.app/evil -> ../../../etc/passwd",
      "lrwxrwxrwx root/root 0 2026-12-05 04:00 LingerX.app/abs -> /etc/passwd",
      "hrw-r--r-- 0 user staff 0 Dec 5 04:00 LingerX.app/hard link to ../escape",
      "crw-r--r-- 0 root wheel 1, 3 Dec 5 04:00 LingerX.app/null",
      "-unparseable-listing-line",
    ]) {
      expect(() => validateTarListing(badLine, dest)).toThrow();
    }

    // Chained symlink-pivot Tar-Slip (multi-hop relative symlinks) is rejected.
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 a/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 a/link1 -> ..",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 a/link1/link2 -> ..",
          "-rw-r--r-- 0 user staff 5 Dec 5 04:00 a/link1/link2/pwned",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/traverses through a symlink|escapes staging directory/i);

    // Forward-referenced chained symlinks resolving outside dest are rejected.
    expect(() =>
      validateTarListing(
        [
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 a/",
          "drwxr-xr-x 0 user staff 0 Dec 5 04:00 b/",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 b/link2 -> ../a/link1/../outside",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 a/link1 -> ..",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/escapes staging directory/i);

    // Symlink loops, SUID/SGID mode bits, and ambiguous delimiters are rejected.
    expect(() =>
      validateTarListing(
        [
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 a -> b",
          "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 b -> a",
        ].join("\n"),
        dest,
      ),
    ).toThrow(/symlink loop/i);
    expect(() =>
      validateTarListing(
        "-rwsr-xr-x 0 user staff 10 Dec 5 04:00 LingerX.app/Contents/MacOS/LingerX",
        dest,
      ),
    ).toThrow(/SUID\/SGID/i);
    expect(() =>
      validateTarListing(
        "lrwxr-xr-x 0 user staff 0 Dec 5 04:00 LingerX.app/foo -> bar -> /etc/passwd",
        dest,
      ),
    ).toThrow(/invalid symlink/i);
  });

  it("enforces bundle Identifier, full Authority chain, and option terminator in verifyMacAppBundleSignature", async () => {
    const devIdA = [
      "Identifier=ai.lingerx.desktop",
      "Authority=Developer ID Application: Linger Labs (TEAM123456)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
      "TeamIdentifier=TEAM123456",
    ].join("\n");
    const wrongBundleId = devIdA.replace(
      "Identifier=ai.lingerx.desktop",
      "Identifier=ai.other.app",
    );
    const forgedChain = devIdA.replace(
      "Authority=Apple Root CA",
      "Authority=Untrusted Root CA",
    );

    const seenArgs: (readonly string[])[] = [];
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          seenArgs.push(args);
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return { stdout: "", stderr: devIdA };
        },
      ),
    ).resolves.toBeUndefined();
    expect(seenArgs.every((args) => args.includes("--"))).toBe(true);

    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr:
              args.at(-1) === "/Apps/LingerX.app" ? devIdA : wrongBundleId,
          };
        },
      ),
    ).rejects.toThrow(/identifier does not match/i);

    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr: args.at(-1) === "/Apps/LingerX.app" ? devIdA : forgedChain,
          };
        },
      ),
    ).rejects.toThrow(/signing authority does not match/i);
  });

  it("supports persistent self-signed certificate transitions and signing inspection", async () => {
    const adhoc = [
      "Identifier=dev.oldwinter.lingerx.desktop",
      "TeamIdentifier=not set",
      "Signature=adhoc",
    ].join("\n");
    const selfSignedA = [
      "Identifier=dev.oldwinter.lingerx.desktop",
      "TeamIdentifier=not set",
      "Authority=LingerX Self-Signed",
    ].join("\n");
    const selfSignedB = [
      "Identifier=dev.oldwinter.lingerx.desktop",
      "TeamIdentifier=not set",
      "Authority=Other Self-Signed",
    ].join("\n");
    const devId = [
      "Identifier=dev.oldwinter.lingerx.desktop",
      "TeamIdentifier=883S554N33",
      "Authority=Developer ID Application: Example (883S554N33)",
    ].join("\n");

    // Upgrading from ad-hoc to persistent self-signed succeeds.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr: args.at(-1) === "/Apps/LingerX.app" ? adhoc : selfSignedA,
          };
        },
      ),
    ).resolves.toBeUndefined();

    // Upgrading from self-signed to the same self-signed identity succeeds.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return { stdout: "", stderr: selfSignedA };
        },
      ),
    ).resolves.toBeUndefined();

    // Downgrading from self-signed back to ad-hoc is rejected.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr: args.at(-1) === "/Apps/LingerX.app" ? selfSignedA : adhoc,
          };
        },
      ),
    ).rejects.toThrow(/cannot downgrade to an ad-hoc signature/i);

    // Switching self-signed authorities unexpectedly is rejected.
    await expect(
      verifyMacAppBundleSignature(
        "/staged/LingerX.app",
        "/Apps/LingerX.app",
        async (args) => {
          if (args[0] === "--verify") return { stdout: "", stderr: "" };
          return {
            stdout: "",
            stderr:
              args.at(-1) === "/Apps/LingerX.app" ? selfSignedA : selfSignedB,
          };
        },
      ),
    ).rejects.toThrow(/signing authority does not match/i);

    await expect(
      inspectMacAppSigning("/Apps/LingerX.app", async () => ({
        stdout: "",
        stderr: adhoc,
      })),
    ).resolves.toEqual({ mode: "adhoc", stableIdentity: false });

    await expect(
      inspectMacAppSigning("/Apps/LingerX.app", async () => ({
        stdout: "",
        stderr: selfSignedA,
      })),
    ).resolves.toEqual({
      mode: "self-signed",
      stableIdentity: true,
      authority: "LingerX Self-Signed",
    });

    await expect(
      inspectMacAppSigning("/Apps/LingerX.app", async () => ({
        stdout: "",
        stderr: devId,
      })),
    ).resolves.toEqual({
      mode: "developer-id",
      stableIdentity: true,
      authority: "Developer ID Application: Example (883S554N33)",
      teamIdentifier: "883S554N33",
    });

    await expect(inspectMacAppSigning(undefined)).resolves.toEqual({
      mode: "unknown",
      stableIdentity: false,
    });
  });

  it.skipIf(process.platform === "win32")(
    "rejects dangling chained symlink escape inside staged bundle, symlinked LingerX.app on swap, and symlinked downloadDirectory",
    async () => {
      // 1. Dangling chained symlink escape inside staged bundle is caught.
      const chainFeed = release("0.17.2");
      const chainRun = await setup(chainFeed, {
        extract: async (archive, directory) => {
          const app = path.join(directory, "LingerX.app");
          writeValidMacApp(app, readFileSync(archive));
          mkdirSync(path.join(app, "a"), { recursive: true });
          mkdirSync(path.join(app, "b"), { recursive: true });
          symlinkSync("..", path.join(app, "a", "link1"));
          symlinkSync(
            "../a/link1/../outside-missing",
            path.join(app, "b", "link2"),
          );
        },
      });
      try {
        await chainRun.updater.check();
        expect(chainRun.updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/symlink escaping/i),
        });
      } finally {
        await chainRun.host.stop("quit");
      }

      // 2. Symlinked target LingerX.app is rejected before rename in #swap().
      const swapFeed = release("0.17.3");
      const swapRun = await setup(swapFeed);
      try {
        await swapRun.updater.check();
        expect(swapRun.updater.state()).toEqual({
          kind: "ready",
          version: "0.17.3",
        });
        const realTarget = path.join(tempDirectory(), "real-target.app");
        mkdirSync(realTarget, { recursive: true });
        rmSync(swapRun.bundle, { recursive: true, force: true });
        symlinkSync(realTarget, swapRun.bundle);
        await swapRun.updater.install();
        expect(swapRun.updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/missing or not a folder/i),
        });
        expect(swapRun.restarts()).toBe(0);
      } finally {
        await swapRun.host.stop("quit");
      }

      // 3. Symlinked downloadDirectory is rejected without deleting its target.
      const dlFeed = release("0.17.4");
      const decoy = path.join(tempDirectory(), "decoy-dl");
      mkdirSync(decoy, { recursive: true });
      writeFileSync(path.join(decoy, "important.txt"), "keep");
      const root = tempDirectory();
      const applications = path.join(root, "Applications");
      const bundle = path.join(applications, "LingerX.app");
      writeValidMacApp(bundle, "0.16.7");
      const downloadsLink = path.join(root, "updates-link");
      symlinkSync(decoy, downloadsLink);
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: bundle },
        downloadDirectory: downloadsLink,
        logDirectory: path.join(root, "logs"),
        fetch: dlFeed.fetch,
        verifyMacAppSignature: async () => {},
        publicKey: dlFeed.publicKey,
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        checkDelayMs: 60 * 60_000,
        cleanupDelayMs: 0,
      });
      const host = testHost([
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        updater,
      ]);
      await host.start();
      try {
        await updater.check();
        expect(updater.state()).toMatchObject({
          kind: "failed",
          error: expect.stringMatching(/not a regular directory/i),
        });
        expect(readFileSync(path.join(decoy, "important.txt"), "utf8")).toBe(
          "keep",
        );
      } finally {
        await host.stop("quit");
      }
    },
  );

  it("rejects Windows archive install if the staged update helper binary changed after extraction and ignores install() after stop()", async () => {
    const winZip = buildTestZip([
      { name: "Linger/LingerX.exe", data: "MZ-app" },
      { name: "Linger/resources/launcher/LingerX.exe", data: "MZ-launcher" },
      { name: "Linger/resources/app.asar", data: "ASAR-app" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "MZ-original-helper",
      },
    ]);
    const feed = release("0.17.5", {
      target: "win32-x64-archive",
      file: "Linger-0.17.5-windows-x64-portable.zip",
      body: winZip,
      manifestBody: winZip,
    });
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "Linger");
    mkdirSync(installDir, { recursive: true });
    let spawned = 0;
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      downloadDirectory: path.join(root, "updates"),
      logDirectory: path.join(root, "logs"),
      fetch: feed.fetch,
      verifyWindowsAppSignature: async () => {},
      extract: async (_archive, app) => {
        const comp = path.join(app, "resources", "computer");
        const launcher = path.join(app, "resources", "launcher");
        mkdirSync(comp, { recursive: true });
        mkdirSync(launcher, { recursive: true });
        writeFileSync(path.join(app, "LingerX.exe"), "MZ-app");
        writeFileSync(path.join(launcher, "LingerX.exe"), "MZ-launcher");
        writeFileSync(path.join(app, "resources", "app.asar"), "ASAR-app");
        writeFileSync(
          path.join(comp, "linger-computer-daemon.exe"),
          "MZ-original-helper",
        );
      },
      spawn: () => {
        spawned += 1;
        const child = Object.assign(new EventEmitter(), { unref: () => {} });
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
      publicKey: feed.publicKey,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
    });
    const host = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        updater,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await host.start();
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.5" });

    // Tamper staged helper binary after extraction.
    writeFileSync(
      path.join(
        programs,
        ".LingerX-update-0.17.5",
        "Linger",
        "resources",
        "computer",
        "linger-computer-daemon.exe",
      ),
      "MZ-tampered-helper",
    );
    await updater.install();
    expect(updater.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/verified checksum/i),
    });
    expect(spawned).toBe(0);

    // install() after stop() is a clean no-op.
    await host.stop("quit");
    await expect(updater.install()).resolves.toBeUndefined();
  });

  it("caps manifest/signature response sizes and validates openDownloadPage inputs", async () => {
    const oversizedFeed = release("0.17.0");
    const { updater, host } = await setup(oversizedFeed, {
      fetch: (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-length": String(2 * 1024 * 1024) },
          });
        }
        return oversizedFeed.fetch(url);
      }) as unknown as typeof globalThis.fetch,
    });
    await updater.check();
    expect(updater.state()).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/exceeds maximum allowed size/),
    });

    await expect(updater.openDownloadPage("../evil")).rejects.toThrow(
      "Invalid minimum shell version",
    );
    host.ctx.config.update({
      updateFeedUrl: "http://untrusted.example.com/releases",
    });
    await expect(updater.openDownloadPage("0.18.0")).rejects.toThrow(
      "The update feed must use https",
    );
    await host.stop("quit");
  });

  const signedPayloadRelease = (version: string, payload: Buffer) => {
    const file = `LingerX-${version}-macos-arm64.app.tar.gz`;
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version,
        packages: {
          "darwin-arm64": {
            file,
            sha256,
            size: payload.length,
          },
        },
      }),
    );
    const files: Record<string, Buffer> = {
      [`${RELEASES}/download/desktop-channel-stable/manifest.json`]: manifest,
      [`${RELEASES}/download/desktop-channel-stable/manifest.json.sig`]:
        Buffer.from(sign(null, manifest, privateKey).toString("base64")),
      [`${RELEASES}/download/v${version}/${file}`]: payload,
    };
    const requested: string[] = [];
    const fetch = (async (url: URL) => {
      requested.push(url.toString());
      const content = files[url.toString()];
      return content
        ? new Response(new Uint8Array(content))
        : new Response("missing", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    return {
      fetch,
      files,
      requested,
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      partName: `${file}.${sha256.slice(0, 16)}.part`,
    };
  };

  it("emits throttled downloading progress with smoothed bytesPerSecond and final 100%", async () => {
    const payload = Buffer.alloc(4096, 0x61);
    const feed = signedPayloadRelease("0.17.0", payload);
    const progressEvents: Array<{
      bytesDownloaded: number;
      bytesTotal: number;
      bytesPerSecond?: number;
    }> = [];
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { updater, host } = await setup(feed, {
        progressThrottleMs: 250,
        fetch: async (url) => {
          if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
          const chunks: ReadonlyArray<{
            advanceMs: number;
            bytes: Uint8Array;
          }> = [
            // 3 quick bursts within 250ms should be throttled.
            { advanceMs: 0, bytes: payload.subarray(0, 512) },
            { advanceMs: 50, bytes: payload.subarray(512, 1024) },
            { advanceMs: 50, bytes: payload.subarray(1024, 1536) },
            // Cross 250ms throttle window -> emits intermediate update with speed.
            { advanceMs: 200, bytes: payload.subarray(1536, 2560) },
            // Next window -> another update.
            { advanceMs: 300, bytes: payload.subarray(2560, 4096) },
          ];
          let chunkIndex = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              const next = chunks[chunkIndex++];
              if (!next) {
                controller.close();
                return;
              }
              now += next.advanceMs;
              controller.enqueue(next.bytes);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          });
        },
      });
      host.ctx.bus.on("update.progress", () => {
        const s = updater.state();
        if (s.kind === "downloading" && s.progress) {
          progressEvents.push(s.progress);
        }
      });
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(progressEvents[0]).toEqual({
        bytesDownloaded: 0,
        bytesTotal: payload.length,
      });
      expect(progressEvents.at(-1)?.bytesDownloaded).toBe(payload.length);
      expect(progressEvents.at(-1)?.bytesTotal).toBe(payload.length);
      // 5 chunks collapsed into fewer intermediate emissions due to 250ms throttle.
      expect(progressEvents.length).toBeGreaterThanOrEqual(3);
      expect(progressEvents.length).toBeLessThan(7);
      expect(
        progressEvents.some(
          (event) =>
            event.bytesPerSecond !== undefined && event.bytesPerSecond > 0,
        ),
      ).toBe(true);
      await host.stop("quit");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resumes partial downloads via HTTP 206, falls back on 200/416/bad Content-Range, and promotes complete .part files", async () => {
    const payload = Buffer.from(
      "LingerX resumable archive payload with plenty of verified bytes!",
    );
    const feed = signedPayloadRelease("0.17.0", payload);
    const partName = feed.partName;

    // 1. 206 resume from pre-existing deterministic .part while sweeping stale legacy .part.
    const seenRanges: (string | null)[] = [];
    const r206 = await setup(feed, {
      downloadRetryCount: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        const range = new Headers(init?.headers).get("range");
        seenRanges.push(range);
        expect(range).toBe("bytes=20-");
        return new Response(payload.subarray(20), {
          status: 206,
          headers: {
            "content-range": `bytes 20-${payload.length - 1}/${payload.length}`,
            "content-length": String(payload.length - 20),
          },
        });
      },
    });
    mkdirSync(r206.downloads, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(r206.downloads, partName),
      payload.subarray(0, 20),
      {
        mode: 0o600,
      },
    );
    writeFileSync(
      path.join(
        r206.downloads,
        "LingerX-0.16.0-macos-arm64.app.tar.gz.deadbeef1234.part",
      ),
      "stale",
      { mode: 0o600 },
    );
    await r206.updater.check();
    expect(r206.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(seenRanges).toEqual(["bytes=20-"]);
    expect(
      readdirSync(r206.downloads).filter((name) => name.endsWith(".part")),
    ).toEqual([]);
    await r206.host.stop("quit");

    // 2. 416 Range Not Satisfiable cleans .part and restarts from byte 0 automatically.
    const ranges416: (string | null)[] = [];
    const r416 = await setup(feed, {
      downloadRetryCount: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        const range = new Headers(init?.headers).get("range");
        ranges416.push(range);
        if (range) return new Response(null, { status: 416 });
        return feed.fetch(url);
      },
    });
    mkdirSync(r416.downloads, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(r416.downloads, partName),
      payload.subarray(0, 12),
      {
        mode: 0o600,
      },
    );
    await r416.updater.check();
    expect(r416.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(ranges416).toEqual(["bytes=12-", null]);
    await r416.host.stop("quit");

    // 3. Invalid Content-Range rejects append, deletes .part, and restarts from byte 0.
    const rangesBad: (string | null)[] = [];
    const rBad = await setup(feed, {
      downloadRetryCount: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        const range = new Headers(init?.headers).get("range");
        rangesBad.push(range);
        if (range) {
          return new Response(payload.subarray(10), {
            status: 206,
            headers: {
              "content-range": `bytes 9-${payload.length - 1}/${payload.length}`,
            },
          });
        }
        return feed.fetch(url);
      },
    });
    mkdirSync(rBad.downloads, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(rBad.downloads, partName),
      payload.subarray(0, 10),
      {
        mode: 0o600,
      },
    );
    await rBad.updater.check();
    expect(rBad.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(rangesBad).toEqual(["bytes=10-", null]);
    await rBad.host.stop("quit");

    // 4. Already-complete valid .part promotes immediately without hitting network.
    let packageFetches = 0;
    const rComplete = await setup(feed, {
      fetch: async (url) => {
        if (url.pathname.endsWith(".tar.gz")) packageFetches += 1;
        return feed.fetch(url);
      },
    });
    mkdirSync(rComplete.downloads, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(rComplete.downloads, partName), payload, {
      mode: 0o600,
    });
    await rComplete.updater.check();
    expect(rComplete.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    expect(packageFetches).toBe(0);
    await rComplete.host.stop("quit");
  });

  it("auto-retries stalled streams via idle timeout and resumes from retained .part", async () => {
    const payload = Buffer.from("Resumed after stream stall timeout cleanly!");
    const feed = signedPayloadRelease("0.17.0", payload);
    let pkgCalls = 0;
    const seenRanges: (string | null)[] = [];
    const { updater, host } = await setup(feed, {
      downloadIdleTimeoutMs: 60,
      downloadRetryCount: 2,
      downloadRetryDelayMs: 5,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        pkgCalls += 1;
        const range = new Headers(init?.headers).get("range");
        seenRanges.push(range);
        if (pkgCalls === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload.subarray(0, 15));
              // Intentionally stall until idle watchdog aborts.
              init?.signal?.addEventListener("abort", () => {
                controller.error(init.signal?.reason ?? new Error("aborted"));
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          });
        }
        const offset = range === "bytes=15-" ? 15 : 0;
        return new Response(payload.subarray(offset), {
          status: offset > 0 ? 206 : 200,
          headers:
            offset > 0
              ? {
                  "content-range": `bytes ${offset}-${payload.length - 1}/${payload.length}`,
                  "content-length": String(payload.length - offset),
                }
              : { "content-length": String(payload.length) },
        });
      },
    });
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(pkgCalls).toBe(2);
    expect(seenRanges).toEqual([null, "bytes=15-"]);
    await host.stop("quit");
  });

  it("rejects symlink .part files without touching their target", async () => {
    if (process.platform === "win32") return;
    const payload = Buffer.from("symlink safety test payload");
    const feed = signedPayloadRelease("0.17.0", payload);
    const partName = feed.partName;
    const victimDir = tempDirectory();
    const victimFile = path.join(victimDir, "secret.txt");
    writeFileSync(victimFile, "original-secret");

    const { updater, downloads, host } = await setup(feed, {
      downloadRetryCount: 2,
      downloadRetryDelayMs: 1,
    });
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    symlinkSync(victimFile, path.join(downloads, partName));

    await updater.check();
    expectFail(
      updater,
      "Update partial file is not a regular file",
      "download",
    );
    expect(readFileSync(victimFile, "utf8")).toBe("original-secret");
    expect(existsSync(path.join(downloads, partName))).toBe(false);
    await host.stop("quit");
  });

  it("aborts in-flight options.fetch via cancelDownload(), deletes .part, stays idempotent, allows re-check, and resolves openDownloadPage()", async () => {
    const payload = Buffer.from("cancelable download package content");
    const feed = signedPayloadRelease("0.17.0", payload);
    const opened: string[] = [];
    let firstAborted = false;
    let chunkDelivered!: () => void;
    const gotChunk = new Promise<void>((resolve) => {
      chunkDelivered = resolve;
    });
    let attempt = 0;

    const { updater, downloads, host } = await setup(feed, {
      openExternal: async (url) => {
        opened.push(url);
      },
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        attempt += 1;
        if (attempt === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(payload.subarray(0, 10));
              chunkDelivered();
              init?.signal?.addEventListener("abort", () => {
                firstAborted = true;
                controller.error(init.signal?.reason ?? new Error("aborted"));
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          });
        }
        return feed.fetch(url);
      },
    });

    // Before discovering any version, openDownloadPage() falls back to <feed>/latest.
    await updater.openDownloadPage();
    expect(opened.at(-1)).toBe(
      "https://github.com/oldwinter/linger/releases/latest",
    );

    const pending = updater.check();
    await gotChunk;
    // While downloading, openDownloadPage() opens the active version's release tag.
    await updater.openDownloadPage();
    expect(opened.at(-1)).toBe(
      "https://github.com/oldwinter/linger/releases/tag/v0.17.0",
    );

    await updater.cancelDownload();
    await pending;
    expect(firstAborted).toBe(true);
    expect(updater.state()).toEqual({ kind: "idle" });
    expect(readdirSync(downloads)).toEqual([]);

    // Repeated cancelDownload() is a safe no-op.
    await expect(updater.cancelDownload()).resolves.toBeUndefined();
    expect(updater.state()).toEqual({ kind: "idle" });

    // Last known version is remembered after cancel/failure.
    await updater.openDownloadPage();
    expect(opened.at(-1)).toBe(
      "https://github.com/oldwinter/linger/releases/tag/v0.17.0",
    );

    // Subsequent check() uses a fresh AbortController and succeeds cleanly.
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await host.stop("quit");
  });

  it("aborts an in-flight download on mid-download channel switch so the old-channel package never becomes ready and re-checks the new channel", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const sharedPublicKey = publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const buildChannelFiles = (
      version: string,
      channel: "daily" | "stable",
      pkgBytes: Buffer,
    ) => {
      const file = `LingerX-${version}-macos-arm64.app.tar.gz`;
      const manifest = Buffer.from(
        JSON.stringify({
          schema: 2,
          version,
          packages: {
            "darwin-arm64": {
              file,
              sha256: createHash("sha256").update(pkgBytes).digest("hex"),
              size: pkgBytes.length,
            },
          },
        }),
      );
      const manifestDir = `${RELEASES}/download/desktop-channel-${channel}`;
      return {
        [`${manifestDir}/manifest.json`]: manifest,
        [`${manifestDir}/manifest.json.sig`]: Buffer.from(
          sign(null, manifest, privateKey).toString("base64"),
        ),
        [`${RELEASES}/download/v${version}/${file}`]: pkgBytes,
      };
    };

    const dailyPayload = Buffer.from("daily-channel-package-content");
    const stablePayload = Buffer.from("0.16.8");
    const allFiles: Record<string, Buffer> = {
      ...buildChannelFiles("0.17.0", "daily", dailyPayload),
      ...buildChannelFiles("0.16.8", "stable", stablePayload),
    };
    const dailyFeed = release("0.17.0", { channel: "daily" });
    let dailyDownloadAborted = false;
    let chunkDelivered!: () => void;
    const gotChunk = new Promise<void>((resolve) => {
      chunkDelivered = resolve;
    });
    const observedManifestPaths: string[] = [];

    const { updater, host, downloads, announced } = await setup(
      dailyFeed,
      {
        publicKey: sharedPublicKey,
        fetch: async (url, init) => {
          if (url.pathname.endsWith("/manifest.json")) {
            observedManifestPaths.push(url.pathname);
          }
          if (url.pathname.includes("/v0.17.0/")) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(dailyPayload.subarray(0, 10));
                chunkDelivered();
                init?.signal?.addEventListener("abort", () => {
                  dailyDownloadAborted = true;
                  controller.error(init.signal?.reason ?? new Error("aborted"));
                });
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-length": String(dailyPayload.length) },
            });
          }
          const content = allFiles[url.toString()];
          return content
            ? new Response(new Uint8Array(content))
            : new Response("missing", { status: 404 });
        },
      },
      { updateChannel: "daily" },
    );

    try {
      const firstCheck = updater.check();
      await gotChunk;
      expect(updater.state().kind).toBe("downloading");

      // Switch channel mid-download from daily -> stable.
      host.ctx.config.update({ updateChannel: "stable" });
      updater.onUpdatePreferencesChanged({
        recheck: true,
        resetPending: true,
      });

      await firstCheck;
      expect(dailyDownloadAborted).toBe(true);
      await waitFor(
        () =>
          updater.state().kind === "ready" &&
          (updater.state() as { version?: string }).version === "0.16.8",
      );

      // Old-channel 0.17.0 must NEVER be announced or staged as ready.
      expect(
        announced.some(
          (entry) => entry.kind === "ready" && entry.version === "0.17.0",
        ),
      ).toBe(false);
      expect(updater.state()).toEqual({ kind: "ready", version: "0.16.8" });
      expect(
        observedManifestPaths.some((p) => p.includes("desktop-channel-daily")),
      ).toBe(true);
      expect(
        observedManifestPaths.some((p) => p.includes("desktop-channel-stable")),
      ).toBe(true);
      expect(
        readdirSync(downloads).some((name) => name.includes("0.17.0")),
      ).toBe(false);
    } finally {
      await host.stop("quit");
    }
  });

  it("auto-installs verified updates after running tasks finish and the quiet debounce window elapses", async () => {
    const feed = release("0.18.0");
    const { updater, host, setRunning, restarts, announced } = await setup(
      feed,
      { idleDebounceMs: 40 },
      { autoInstallUpdatesWhenIdle: true },
    );
    try {
      setRunning(2);
      await updater.check();
      expect(announced).toEqual([{ kind: "ready", version: "0.18.0" }]);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });
      expect(restarts()).toBe(0);

      // Tasks drop to 0 -> quiet debounce starts, must not install immediately.
      setRunning(0);
      expect(restarts()).toBe(0);

      // A new task begins inside the debounce window -> cancels timer and stays waiting.
      await new Promise((resolve) => setTimeout(resolve, 15));
      setRunning(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(restarts()).toBe(0);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });

      // Once running stays 0 past the debounce window, update installs automatically.
      setRunning(0);
      await waitFor(() => restarts() === 1);
    } finally {
      await host.stop("quit");
    }
  });

  it("waits for active voice sessions before auto-installing when idle", async () => {
    const feed = release("0.18.0");
    let voiceIdle = false;
    const { updater, host, restarts } = await setup(
      feed,
      {
        idleDebounceMs: 15,
        isVoiceIdle: () => voiceIdle,
      },
      { autoInstallUpdatesWhenIdle: true },
    );
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });

      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(restarts()).toBe(0);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });

      voiceIdle = true;
      await waitFor(() => restarts() === 1);
    } finally {
      await host.stop("quit");
    }
  });

  it("waits for active local model invocations before auto-installing or installing without force", async () => {
    const feed = release("0.18.0");
    const { updater, host, setModelInvokes, restarts } = await setup(
      feed,
      { idleDebounceMs: 35 },
      { autoInstallUpdatesWhenIdle: true },
    );
    try {
      setModelInvokes(1);
      await updater.check();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });
      await new Promise((resolve) => setTimeout(resolve, 55));
      expect(restarts()).toBe(0);

      // Non-forced install also stays waiting while model invocations run.
      await updater.install();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });
      expect(restarts()).toBe(0);

      // Model invocations drop to 0, then resume mid-debounce -> cancels timer.
      setModelInvokes(0);
      await new Promise((resolve) => setTimeout(resolve, 15));
      setModelInvokes(2);
      await new Promise((resolve) => setTimeout(resolve, 55));
      expect(restarts()).toBe(0);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });

      // Once local model invocations stay 0 past the quiet window, install runs.
      setModelInvokes(0);
      await waitFor(() => restarts() === 1);
    } finally {
      await host.stop("quit");
    }
  });

  it("stays in ready when autoInstallUpdatesWhenIdle is disabled and supports live toggle, cancelWait, and force install", async () => {
    const feed = release("0.18.0");
    const stopTasksBeforeUpdate = vi.fn(async () => {});
    const { updater, host, setRunning, restarts } = await setup(
      feed,
      {
        idleDebounceMs: 25,
        stopTasksBeforeUpdate,
      },
      { autoInstallUpdatesWhenIdle: false },
    );
    try {
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(restarts()).toBe(0);

      // Enabling preference while busy queues auto-waiting without interrupting.
      setRunning(1);
      host.ctx.config.update({ autoInstallUpdatesWhenIdle: true });
      updater.onAutoInstallPreferenceChanged(true);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });

      // Cancel wait returns to ready and prevents automatic restart when idle.
      updater.cancelWait();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      setRunning(0);
      await new Promise((resolve) => setTimeout(resolve, 45));
      expect(restarts()).toBe(0);

      // Re-enabling preference arms waiting again; force-install runs immediately.
      setRunning(1);
      updater.onAutoInstallPreferenceChanged(true);
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.18.0" });
      await updater.install({ force: true });
      expect(stopTasksBeforeUpdate).toHaveBeenCalledOnce();
      expect(restarts()).toBe(1);
    } finally {
      await host.stop("quit");
    }
  });

  it("persists lastUpdateInstall, enforces cooldown against consecutive forced kills, coalesces startup checks, allows explicit user override, and logs full lifecycle", async () => {
    vi.useFakeTimers();
    try {
      let nowMs = Date.parse("2026-12-07T18:16:00.000Z");
      vi.setSystemTime(nowMs);
      const feed36 = release("0.3.6");
      const feed37 = release("0.3.7");
      const applications = tempDirectory();
      const bundle = path.join(applications, "LingerX.app");
      mkdirSync(path.join(bundle, "Contents", "MacOS"), { recursive: true });
      writeFileSync(path.join(bundle, "Contents", "Info.plist"), "0.3.5");
      writeFileSync(path.join(bundle, "Contents", "MacOS", "LingerX"), "bin");
      const downloads = tempDirectory();
      const logs = tempDirectory();
      const configPath = path.join(tempDirectory(), "config.json");

      const firstInfoEvents: Array<{
        event: string;
        fields?: Record<string, unknown>;
      }> = [];
      let restarts = 0;
      const stopTasks1 = vi.fn(async () => ({
        roomsChecked: 4,
        runsCancelRequested: 6,
      }));
      let runningCount = 6;
      const makeRuntimeStub = (bus: EventBus) => ({
        name: "ComputerDaemon",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
        running: () => runningCount,
        setRunning: (n: number) => {
          runningCount = n;
          bus.emit("runtime.activity", n);
        },
      });

      const firstConfig = new ConfigStore(configPath, {
        autoInstallUpdatesWhenIdle: false,
      });
      const firstBus = new EventBus();
      const firstRuntime = makeRuntimeStub(firstBus);
      const firstUpdater = new UpdaterModule({
        version: "0.3.5",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: bundle },
        downloadDirectory: downloads,
        logDirectory: logs,
        restart: async () => {
          restarts += 1;
        },
        quit: async () => {},
        stopTasksBeforeUpdate: stopTasks1,
        openExternal: async () => {},
        fetch: feed36.fetch,
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        verifyMacAppSignature: async () => {},
        publicKey: feed36.publicKey,
        checkDelayMs: 60_000,
        cleanupDelayMs: 60_000,
        updateCooldownMs: 10 * 60_000,
        now: () => nowMs,
      });
      const firstHost = new ModuleHost(
        [stubModule("Config"), firstRuntime, firstUpdater],
        {
          config: firstConfig,
          log: {
            info: (event: string, fields?: Record<string, unknown>) =>
              firstInfoEvents.push({ event, fields }),
            warn: () => {},
            error: () => {},
          },
          bus: firstBus,
        },
      );
      await firstHost.start();
      await firstUpdater.check();
      await firstUpdater.install({ force: true, userInitiated: true });
      expect(stopTasks1).toHaveBeenCalledOnce();
      expect(restarts).toBe(1);
      expect(firstConfig.get().lastUpdateInstall).toMatchObject({
        version: "0.3.6",
        forced: true,
        interruptedRuns: 6,
      });
      expect(firstInfoEvents.map((e) => e.event)).toEqual(
        expect.arrayContaining([
          "update.check_started",
          "update.download_started",
          "update.download_completed",
          "update.ready",
          "update.installing",
          "update.stopping_tasks_for_force_install",
        ]),
      );
      await firstHost.stop("update");

      // Simulate restart into 0.3.6 just 10 seconds later while 0.3.7 is already published.
      nowMs += 10_000;
      vi.setSystemTime(nowMs);
      const secondInfoEvents: Array<{
        event: string;
        fields?: Record<string, unknown>;
      }> = [];
      let secondRestarts = 0;
      const stopTasks2 = vi.fn(async () => ({
        roomsChecked: 2,
        runsCancelRequested: 3,
      }));
      const secondConfig = new ConfigStore(configPath);
      const secondBus = new EventBus();
      runningCount = 5;
      const secondRuntime = makeRuntimeStub(secondBus);
      let automaticFetches = 0;
      const secondUpdater = new UpdaterModule({
        version: "0.3.6",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "app-bundle", appBundle: bundle },
        downloadDirectory: downloads,
        logDirectory: logs,
        restart: async () => {
          secondRestarts += 1;
        },
        quit: async () => {},
        stopTasksBeforeUpdate: stopTasks2,
        openExternal: async () => {},
        fetch: async (url, init) => {
          automaticFetches += 1;
          return feed37.fetch(url, init);
        },
        extract: async (archive, directory) => {
          writeValidMacApp(
            path.join(directory, "LingerX.app"),
            readFileSync(archive),
          );
        },
        verifyMacAppSignature: async () => {},
        publicKey: feed37.publicKey,
        checkDelayMs: 60_000,
        cleanupDelayMs: 60 * 60_000,
        updateCooldownMs: 10 * 60_000,
        now: () => nowMs,
      });
      const secondHost = new ModuleHost(
        [stubModule("Config"), secondRuntime, secondUpdater],
        {
          config: secondConfig,
          log: {
            info: (event: string, fields?: Record<string, unknown>) =>
              secondInfoEvents.push({ event, fields }),
            warn: () => {},
            error: () => {},
          },
          bus: secondBus,
        },
      );
      await secondHost.start();

      // Startup records post-restart recovery and defers automatic check across cooldown.
      expect(secondInfoEvents).toContainEqual(
        expect.objectContaining({
          event: "update.post_restart_completed",
          fields: expect.objectContaining({
            version: "0.3.6",
            installed_version: "0.3.6",
            forced: true,
            interrupted_runs: 6,
          }),
        }),
      );
      expect(secondInfoEvents).toContainEqual(
        expect.objectContaining({
          event: "update.check_deferred_cooldown",
        }),
      );
      expect(secondConfig.get().lastUpdateInstall?.recoveredAt).toBeTruthy();

      // 2 minutes after restart, automatic check has NOT run yet (coalesced across 10m cooldown).
      nowMs += 120_000;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(automaticFetches).toBe(0);

      // Even if a manual check stages 0.3.7 during cooldown, a non-user-initiated
      // force install is deferred instead of killing running tasks.
      await secondUpdater.check();
      expect(secondUpdater.state()).toEqual({
        kind: "ready",
        version: "0.3.7",
      });
      await secondUpdater.install({ force: true });
      expect(secondUpdater.state()).toEqual({
        kind: "waiting",
        version: "0.3.7",
      });
      expect(stopTasks2).not.toHaveBeenCalled();
      expect(secondRestarts).toBe(0);
      expect(secondInfoEvents).toContainEqual(
        expect.objectContaining({
          event: "update.install_deferred_cooldown",
          fields: expect.objectContaining({
            version: "0.3.7",
            last_version: "0.3.6",
            forced: true,
          }),
        }),
      );

      // Explicit user-initiated "Stop Tasks & Update Now" can still bypass cooldown.
      await secondUpdater.install({ force: true, userInitiated: true });
      expect(stopTasks2).toHaveBeenCalledOnce();
      expect(secondRestarts).toBe(1);
      expect(secondInfoEvents).toContainEqual(
        expect.objectContaining({
          event: "update.cooldown_bypassed_by_user",
          fields: expect.objectContaining({
            version: "0.3.7",
            last_version: "0.3.6",
          }),
        }),
      );
      await secondHost.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("escalates persistent update.check_failed errors after threshold and logs recovery", async () => {
    const feed = release("0.16.7");
    let fail = true;
    const errors: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const infos: Array<{ event: string; fields?: Record<string, unknown> }> =
      [];
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      install: { kind: "download" },
      downloadDirectory: path.join(tempDirectory(), "updates"),
      logDirectory: path.join(tempDirectory(), "logs"),
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      fetch: async (url: URL) => {
        if (fail) {
          return new Response("forbidden", { status: 403 });
        }
        return feed.fetch(url);
      },
      publicKey: feed.publicKey,
      checkDelayMs: 60 * 60_000,
      failureEscalationThreshold: 3,
    });
    const host = testHost([
      stubModule("Config"),
      stubModule("ComputerDaemon"),
      updater,
    ]);
    vi.spyOn(host.ctx.log, "error").mockImplementation((event, fields) => {
      errors.push({ event, fields });
    });
    vi.spyOn(host.ctx.log, "info").mockImplementation((event, fields) => {
      infos.push({ event, fields });
    });
    await host.start();

    await updater.check();
    await updater.check();
    expect(errors).toHaveLength(0);
    await updater.check();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual({
      event: "update.check_escalated",
      fields: expect.objectContaining({
        error_category: "http_403",
        http_status: 403,
        host: "github.com",
        consecutive_failures: 3,
        threshold: 3,
      }),
    });

    fail = false;
    await updater.check();
    expect(infos).toContainEqual(
      expect.objectContaining({
        event: "update.check_recovered",
        fields: expect.objectContaining({ previous_failures: 3 }),
      }),
    );
    await host.stop("quit");
  });

  it("rejects HTTP 206 resume when earlier .part bytes are tampered in place before completion, never renames, and cleans up .part", async () => {
    const payload = Buffer.from(
      "LingerX-resumable-update-archive-payload-with-verified-integrity!",
    );
    const feed = signedPayloadRelease("0.17.0", payload);
    const partName = feed.partName;
    const archiveName = "LingerX-0.17.0-macos-arm64.app.tar.gz";

    let partPath = "";
    const renameSpy = vi.spyOn(fsPromises, "rename");
    const tampered = await setup(feed, {
      downloadRetryCount: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        expect(new Headers(init?.headers).get("range")).toBe("bytes=20-");
        let step = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step === 0) {
              step = 1;
              controller.enqueue(payload.subarray(20, 40));
              return;
            }
            // Tamper byte 0 in-place after the resume prefix hash was seeded
            // while keeping the exact file size intact.
            const fd = openSync(partPath, "r+");
            try {
              const flipped = Buffer.from([payload[0]! ^ 0xff]);
              writeSync(fd, flipped, 0, 1, 0);
            } finally {
              closeSync(fd);
            }
            controller.enqueue(payload.subarray(40));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 206,
          headers: {
            "content-range": `bytes 20-${payload.length - 1}/${payload.length}`,
            "content-length": String(payload.length - 20),
          },
        });
      },
    });
    partPath = path.join(tampered.downloads, partName);
    try {
      mkdirSync(tampered.downloads, { recursive: true, mode: 0o700 });
      writeFileSync(partPath, payload.subarray(0, 20), { mode: 0o600 });
      await tampered.updater.check();

      expectFail(
        tampered.updater,
        "Update package does not match its checksum",
        "download",
      );
      expect(
        renameSpy.mock.calls.some(([src]) => String(src) === partPath),
      ).toBe(false);
      expect(existsSync(partPath)).toBe(false);
      expect(existsSync(path.join(tampered.downloads, archiveName))).toBe(
        false,
      );
      expect(readdirSync(tampered.downloads)).toEqual([]);
    } finally {
      renameSpy.mockRestore();
      await tampered.host.stop("quit");
    }

    // Untampered HTTP 206 resume of the same signed release still passes full-file verification.
    const healthy = await setup(feed, {
      downloadRetryCount: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        expect(new Headers(init?.headers).get("range")).toBe("bytes=20-");
        return new Response(payload.subarray(20), {
          status: 206,
          headers: {
            "content-range": `bytes 20-${payload.length - 1}/${payload.length}`,
            "content-length": String(payload.length - 20),
          },
        });
      },
    });
    try {
      mkdirSync(healthy.downloads, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(healthy.downloads, partName),
        payload.subarray(0, 20),
        { mode: 0o600 },
      );
      await healthy.updater.check();
      expect(healthy.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
    } finally {
      await healthy.host.stop("quit");
    }
  });

  it("rejects .part files whose POSIX permissions widen before rename and checks staged Windows LingerX.exe integrity", async () => {
    if (process.platform !== "win32") {
      const payload = Buffer.from("permission-checked-update-payload-content");
      const feed = signedPayloadRelease("0.17.0", payload);
      let partPath = "";
      const { updater, downloads, host } = await setup(feed, {
        downloadRetryCount: 0,
        fetch: async (url) => {
          if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(payload.subarray(0, 16));
              await new Promise((resolve) => setTimeout(resolve, 10));
              chmodSync(partPath, 0o644);
              controller.enqueue(payload.subarray(16));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-length": String(payload.length) },
          });
        },
      });
      partPath = path.join(downloads, feed.partName);
      try {
        await updater.check();
        expectFail(
          updater,
          "Update partial file has unsafe permissions",
          "download",
        );
        expect(existsSync(partPath)).toBe(false);
      } finally {
        await host.stop("quit");
      }
    }

    // Tampering staged LingerX.exe after extraction is caught before launching the Windows helper.
    const winZip = buildTestZip([
      { name: "Linger/LingerX.exe", data: "MZ-original-app" },
      {
        name: "Linger/resources/launcher/LingerX.exe",
        data: "MZ-original-launcher",
      },
      { name: "Linger/resources/app.asar", data: "ASAR-original-app" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "MZ-original-helper",
      },
    ]);
    const winFeed = release("0.17.6", {
      target: "win32-x64-archive",
      file: "Linger-0.17.6-windows-x64-portable.zip",
      body: winZip,
      manifestBody: winZip,
    });
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "Linger");
    mkdirSync(installDir, { recursive: true });
    const verifyWinSig = vi.fn(async () => {});
    const winUpdater = new UpdaterModule({
      version: "0.16.7",
      platform: "win32",
      arch: "x64",
      install: { kind: "windows-setup", installDir },
      downloadDirectory: path.join(root, "updates"),
      logDirectory: path.join(root, "logs"),
      fetch: winFeed.fetch,
      verifyWindowsAppSignature: verifyWinSig,
      extract: async (_archive, app) => {
        const comp = path.join(app, "resources", "computer");
        const launcher = path.join(app, "resources", "launcher");
        mkdirSync(comp, { recursive: true });
        mkdirSync(launcher, { recursive: true });
        writeFileSync(path.join(app, "LingerX.exe"), "MZ-original-app");
        writeFileSync(
          path.join(launcher, "LingerX.exe"),
          "MZ-original-launcher",
        );
        writeFileSync(
          path.join(app, "resources", "app.asar"),
          "ASAR-original-app",
        );
        writeFileSync(
          path.join(comp, "linger-computer-daemon.exe"),
          "MZ-original-helper",
        );
      },
      publicKey: winFeed.publicKey,
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
      checkDelayMs: 60 * 60_000,
      cleanupDelayMs: 60 * 60_000,
    });
    const winHost = testHost(
      [
        stubModule("Config"),
        { ...stubModule("ComputerDaemon"), running: () => 0 } as never,
        winUpdater,
      ],
      { autoInstallUpdatesWhenIdle: false },
    );
    await winHost.start();
    try {
      await winUpdater.check();
      expect(winUpdater.state()).toEqual({ kind: "ready", version: "0.17.6" });
      expect(verifyWinSig).toHaveBeenCalledOnce();
      writeFileSync(
        path.join(programs, ".LingerX-update-0.17.6", "Linger", "LingerX.exe"),
        "MZ-tampered-app",
      );
      await winUpdater.install();
      expect(winUpdater.state()).toMatchObject({
        kind: "failed",
        error: expect.stringMatching(/app executable.*verified checksum/i),
      });
    } finally {
      await winHost.stop("quit");
    }
  });

  it("redacts proxy credentials, bearer tokens, and sensitive query parameters in #failCheck logs, retry logs, and state.error", async () => {
    const feed = release("0.17.0");
    const sensitiveError = new Error(
      "Proxy tunnel failed via http://proxy-user:proxy-pass@proxy.internal:8080/feed?token=sample-query-secret-value with Bearer sample-bearer-token-value",
    );
    const warnings: Array<{
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const infos: Array<{
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const { updater, host } = await setup(feed, {
      downloadRetryCount: 1,
      downloadRetryDelayMs: 1,
      fetch: async (url) => {
        if (url.pathname.endsWith(".tar.gz")) {
          throw sensitiveError;
        }
        return feed.fetch(url);
      },
    });
    const warnSpy = vi
      .spyOn(host.ctx.log, "warn")
      .mockImplementation((event, fields) => {
        warnings.push({ event, fields });
      });
    const infoSpy = vi
      .spyOn(host.ctx.log, "info")
      .mockImplementation((event, fields) => {
        infos.push({ event, fields });
      });
    try {
      await updater.check();
      const state = updater.state();
      expect(state.kind).toBe("failed");
      const exposedError = state.kind === "failed" ? state.error : "";
      expect(exposedError).not.toContain("proxy-user:proxy-pass");
      expect(exposedError).not.toContain("sample-bearer-token-value");
      expect(exposedError).not.toContain("sample-query-secret-value");
      expect(exposedError).toContain("http://[REDACTED]@proxy.internal:8080");
      expect(exposedError).toContain("Bearer [REDACTED]");
      expect(exposedError).toContain("?token=[REDACTED]");

      const checkFailedLog = warnings.find(
        (entry) => entry.event === "update.check_failed",
      );
      expect(checkFailedLog).toBeDefined();
      const loggedError =
        typeof checkFailedLog?.fields?.error === "string"
          ? checkFailedLog.fields.error
          : "";
      expect(loggedError).toBe(exposedError);
      expect(loggedError).not.toContain("proxy-user:proxy-pass");
      expect(loggedError).not.toContain("sample-bearer-token-value");
      expect(loggedError).not.toContain("sample-query-secret-value");

      const retryLog = infos.find(
        (entry) => entry.event === "update.download_retry",
      );
      expect(retryLog).toBeDefined();
      const retryError =
        typeof retryLog?.fields?.error === "string"
          ? retryLog.fields.error
          : "";
      expect(retryError).not.toContain("proxy-user:proxy-pass");
      expect(retryError).not.toContain("sample-bearer-token-value");
      expect(retryError).not.toContain("sample-query-secret-value");
      expect(retryError).toContain("http://[REDACTED]@proxy.internal:8080");
      expect(retryError).toContain("Bearer [REDACTED]");
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      await host.stop("quit");
    }
  });

  it("preserves available state during periodic background polls on transient 503 and 404 (#628)", async () => {
    const feed = release("0.17.0");
    let feedMode: "ok" | "503" | "404" = "ok";
    const transitions: string[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { updater, host } = await setup(feed, {
        install: { kind: "download" },
        checkDelayMs: 20,
        retryDelayMs: 30,
        checkIntervalMs: 40,
        fetch: async (url) => {
          if (feedMode === "503") {
            return new Response("down", { status: 503 });
          }
          if (feedMode === "404") {
            return new Response("missing", { status: 404 });
          }
          return feed.fetch(url);
        },
      });
      host.ctx.bus.on("update.changed", (kind) => transitions.push(kind));
      try {
        await vi.advanceTimersByTimeAsync(20);
        expect(updater.state()).toMatchObject({
          kind: "available",
          version: "0.17.0",
        });

        feedMode = "503";
        await vi.advanceTimersByTimeAsync(40);
        expect(updater.state()).toMatchObject({
          kind: "available",
          version: "0.17.0",
        });

        feedMode = "404";
        await vi.advanceTimersByTimeAsync(30);
        expect(updater.state()).toMatchObject({
          kind: "available",
          version: "0.17.0",
        });
        expect(transitions).toEqual(["checking", "available"]);
      } finally {
        await host.stop("quit");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces all 4 rollback security locks and persists previousVersion in lastUpdateInstall", async () => {
    const home = tempDirectory();
    const store = new BundleStoreModule({ home });
    const makeDesc = (
      version: string,
      opts: {
        rollbackSafe?: boolean;
        dbSchemaEpoch?: number;
        webSha?: string;
        backendSha?: string;
      } = {},
    ): LocalReleaseDescriptor => ({
      schema: 1,
      appVersion: version,
      channel: "stable",
      installedAt: "2026-12-09T00:00:00Z",
      source: "incremental-update",
      compat: {
        minShellVersion: "0.3.0",
        minNativeDepsHash: "deps-1",
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: opts.dbSchemaEpoch ?? 15,
        rollbackSafe: opts.rollbackSafe ?? true,
      },
      infra: {
        node: "infra/node/v26",
        postgres: "infra/postgres/17",
        voiceTools: "infra/voice/v1",
        nodeDeps: "infra/node-deps/deps-1",
      },
      modules: {
        web: {
          artifactId: `web-${version}`,
          originAppVersion: version,
          sha256: opts.webSha ?? "a".repeat(64),
          path: `store/web/web-${version}`,
          source: "store",
        },
        backend: {
          artifactId: `backend-${version}`,
          originAppVersion: version,
          sha256: opts.backendSha ?? "b".repeat(64),
          path: `store/backend/backend-${version}`,
          source: "store",
        },
      },
    });
    const seedVerified = async (desc: LocalReleaseDescriptor) => {
      await store.writeReleaseDescriptor(desc, { allowOverwriteActive: true });
      for (const mod of ["web", "backend"] as const) {
        const dir = store.moduleDir(mod, desc.modules[mod].artifactId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        await writeJsonAtomic(path.join(dir, "verified.json"), {
          artifactId: desc.modules[mod].artifactId,
          sha256: desc.modules[mod].sha256,
          verifiedAt: "2026-12-09T00:00:00Z",
        });
      }
      const depsDir = store.nodeDepsDir("deps-1");
      mkdirSync(depsDir, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(path.join(depsDir, "verified.json"), {
        shortId: "deps-1",
        sha256: "f".repeat(64),
        verifiedAt: "2026-12-09T00:00:00Z",
      });
    };
    const writePtr = async (kind: "current" | "previous", version: string) => {
      await writeJsonAtomic(path.join(store.stateDir, `${kind}.json`), {
        appVersion: version,
        releaseFile: `releases/${version}/release.json`,
        updatedAt: "2026-12-09T00:00:00Z",
        confirmedAt: "2026-12-09T00:00:00Z",
      } satisfies ReleasePointer);
    };

    const prevDesc = makeDesc("0.3.9", {
      rollbackSafe: true,
      dbSchemaEpoch: 15,
      webSha: "1".repeat(64),
      backendSha: "2".repeat(64),
    });
    const currUnsafeDesc = makeDesc("0.4.0", {
      rollbackSafe: false,
      dbSchemaEpoch: 15,
      webSha: "3".repeat(64),
      backendSha: "2".repeat(64),
    });
    await seedVerified(prevDesc);
    await seedVerified(currUnsafeDesc);
    await writePtr("previous", "0.3.9");
    await writePtr("current", "0.4.0");

    let activeRuns = 0;
    const stopTasks = vi.fn(async () => {});
    const activatePreviousRelease = vi.fn(async () => {});
    const onRollbackComplete = vi.fn(async () => {});
    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => activeRuns,
      modelInvokes: () => 0,
    };
    const config = new ConfigStore(path.join(home, "config.json"), {});
    const updater = new UpdaterModule({
      version: "0.4.0",
      platform: "darwin",
      arch: "arm64",
      install: undefined,
      downloadDirectory: path.join(home, "updates"),
      logDirectory: path.join(home, "logs"),
      restart: async () => {},
      quit: async () => {},
      stopTasksBeforeUpdate: stopTasks,
      openExternal: async () => {},
      rollback: {
        activatePreviousRelease,
        isTransitioning: () => false,
        onRollbackComplete,
      },
    });
    const host = new ModuleHost(
      [stubModule("Config"), runtime, store, updater],
      {
        config,
        log: { info: () => {}, warn: () => {}, error: () => {} },
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      // Lock 1 negative test: renderer-supplied arbitrary version/path is rejected.
      const rejectedArg =
        await updater.rollbackToPreviousVersion("../../etc/passwd");
      expect(rejectedArg).toMatchObject({ ok: false, code: "invalid_request" });
      expect(activatePreviousRelease).not.toHaveBeenCalled();

      // Lock 2 negative test: rollbackSafe: false rejects rollback in main process.
      const unsafeResult = await updater.rollbackToPreviousVersion();
      expect(unsafeResult).toMatchObject({
        ok: false,
        code: "rollback_unsafe",
      });
      expect(activatePreviousRelease).not.toHaveBeenCalled();
      expect((await store.readCurrent())?.appVersion).toBe("0.4.0");

      // Upgrade descriptor to rollbackSafe: true, but simulate active operations.
      const currSafeDesc = makeDesc("0.4.0", {
        rollbackSafe: true,
        dbSchemaEpoch: 15,
        webSha: "3".repeat(64),
        backendSha: "2".repeat(64),
      });
      await seedVerified(currSafeDesc);
      activeRuns = 2;

      // Lock 4 negative test: active operations block rollback without cancelling runs (!runs.canceled).
      const busyResult = await updater.rollbackToPreviousVersion();
      expect(busyResult).toMatchObject({
        ok: false,
        code: "active_operations",
      });
      expect(stopTasks).not.toHaveBeenCalled();
      expect(activatePreviousRelease).not.toHaveBeenCalled();

      // Once idle, verified 1-click rollback succeeds, switches only changed modules, and updates pointers + config.
      activeRuns = 0;
      const okResult = await updater.rollbackToPreviousVersion();
      expect(okResult).toEqual({
        ok: true,
        fromVersion: "0.4.0",
        toVersion: "0.3.9",
        scope: "web",
      });
      expect(activatePreviousRelease).toHaveBeenCalledExactlyOnceWith(
        prevDesc,
        ["web"],
      );
      expect(onRollbackComplete).toHaveBeenCalledExactlyOnceWith({
        fromVersion: "0.4.0",
        toVersion: "0.3.9",
        scope: "web",
      });
      expect((await store.readCurrent())?.appVersion).toBe("0.3.9");
      expect(config.get().lastUpdateInstall).toMatchObject({
        version: "0.3.9",
        previousVersion: "0.4.0",
        mode: "web",
      });
      expect(config.get().lastSeenChangelogVersion).toBe("0.3.9");

      // Repeating rollback immediately is rejected (current === previous).
      const secondAttempt = await updater.rollbackToPreviousVersion();
      expect(secondAttempt).toMatchObject({
        ok: false,
        code: "no_previous_release",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("enforces bidirectional rollback mutex, merged V2 busy checks, and stops watchdog observation before service switch", async () => {
    const home = tempDirectory();
    const store = new BundleStoreModule({ home });
    const makeDesc = (
      version: string,
      webSha: string,
      opts?: { shellWeb?: boolean; originAppVersion?: string },
    ): LocalReleaseDescriptor => ({
      schema: 1,
      appVersion: version,
      channel: "stable",
      installedAt: "2026-12-09T00:00:00Z",
      source: "incremental-update",
      compat: {
        minShellVersion: "0.3.0",
        minNativeDepsHash: "deps-1",
        runnerGatewayProtocol: 1,
        dbSchemaEpoch: 15,
        rollbackSafe: true,
      },
      infra: {
        node: "infra/node/v26",
        postgres: "infra/postgres/17",
        voiceTools: "infra/voice/v1",
        nodeDeps: "infra/node-deps/deps-1",
      },
      modules: {
        web: opts?.shellWeb
          ? {
              source: "shell",
              artifactId: `web-${version}`,
              sha256: webSha,
              path: "shell/web",
              originAppVersion: opts.originAppVersion ?? version,
            }
          : {
              source: "store",
              artifactId: `web-${version}`,
              sha256: webSha,
              path: `store/web/web-${version}`,
              originAppVersion: version,
            },
        backend: {
          source: "store",
          artifactId: `backend-${version}`,
          sha256: "2".repeat(64),
          path: `store/backend/backend-${version}`,
          originAppVersion: version,
        },
      },
    });
    const seedVerified = async (desc: LocalReleaseDescriptor) => {
      await store.writeReleaseDescriptor(desc, { allowOverwriteActive: true });
      for (const mod of ["web", "backend"] as const) {
        if (desc.modules[mod].source === "shell") continue;
        const dir = store.moduleDir(mod, desc.modules[mod].artifactId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        await writeJsonAtomic(path.join(dir, "verified.json"), {
          artifactId: desc.modules[mod].artifactId,
          sha256: desc.modules[mod].sha256,
          verifiedAt: "2026-12-09T00:00:00Z",
        });
      }
      const depsDir = store.nodeDepsDir("deps-1");
      mkdirSync(depsDir, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(path.join(depsDir, "verified.json"), {
        shortId: "deps-1",
        sha256: "f".repeat(64),
        verifiedAt: "2026-12-09T00:00:00Z",
      });
    };
    const writePtr = async (kind: "current" | "previous", version: string) => {
      await writeJsonAtomic(path.join(store.stateDir, `${kind}.json`), {
        appVersion: version,
        releaseFile: `releases/${version}/release.json`,
        updatedAt: "2026-12-09T00:00:00Z",
        confirmedAt: "2026-12-09T00:00:00Z",
      } satisfies ReleasePointer);
    };

    const prevDesc = makeDesc("0.3.9", "1".repeat(64));
    const currDesc = makeDesc("0.4.0", "3".repeat(64));
    await seedVerified(prevDesc);
    await seedVerified(currDesc);
    await writePtr("previous", "0.3.9");
    await writePtr("current", "0.4.0");

    let bundleState: { kind: string } = { kind: "idle" };
    let orchestratorState: { kind: string } = { kind: "idle" };
    const callOrder: string[] = [];
    let releaseActivate!: () => void;
    let markActivate!: () => void;
    const activateStarted = new Promise<void>((resolve) => {
      markActivate = resolve;
    });
    const activateGate = new Promise<void>((resolve) => {
      releaseActivate = resolve;
    });
    const restart = vi.fn(async () => {});
    const stopTasks = vi.fn(async () => {});

    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => 0,
      modelInvokes: () => 0,
    };
    const updater = new UpdaterModule({
      version: "0.4.0",
      platform: "darwin",
      arch: "arm64",
      install: undefined,
      downloadDirectory: path.join(home, "updates"),
      logDirectory: path.join(home, "logs"),
      restart,
      quit: async () => {},
      stopTasksBeforeUpdate: stopTasks,
      openExternal: async () => {},
      rollback: {
        activatePreviousRelease: async () => {
          callOrder.push("activate");
          markActivate();
          await activateGate;
        },
        getBundleUpdaterState: () => bundleState,
        getOrchestratorState: () => orchestratorState,
        stopWatchdogObservation: () => {
          callOrder.push("stopWatchdog");
        },
      },
    });
    const host = new ModuleHost(
      [stubModule("Config"), runtime, store, updater],
      {
        config: new ConfigStore(path.join(home, "config.json"), {}),
        log: { info: () => {}, warn: () => {}, error: () => {} },
        bus: new EventBus(),
      },
    );
    await host.start();
    try {
      // Blocked when bundleUpdater is downloading/checking or orchestrator is waiting/applying.
      bundleState = { kind: "downloading" };
      expect(await updater.rollbackToPreviousVersion()).toMatchObject({
        ok: false,
        code: "update_in_progress",
      });
      bundleState = { kind: "checking" };
      expect(await updater.rollbackToPreviousVersion()).toMatchObject({
        ok: false,
        code: "update_in_progress",
      });
      bundleState = { kind: "idle" };
      orchestratorState = { kind: "waiting" };
      expect(await updater.rollbackToPreviousVersion()).toMatchObject({
        ok: false,
        code: "update_in_progress",
      });
      orchestratorState = { kind: "applying" };
      expect(await updater.rollbackToPreviousVersion()).toMatchObject({
        ok: false,
        code: "update_in_progress",
      });
      orchestratorState = { kind: "idle" };

      // Start rollback and verify isRollingBack() mutex blocks install() and stops watchdog first.
      const rollbackPromise = updater.rollbackToPreviousVersion();
      await activateStarted;
      expect(updater.isRollingBack()).toBe(true);
      expect(callOrder).toEqual(["stopWatchdog", "activate"]);
      await updater.install({ force: true, userInitiated: true });
      expect(restart).not.toHaveBeenCalled();
      expect(stopTasks).not.toHaveBeenCalled();

      releaseActivate();
      expect(await rollbackPromise).toMatchObject({
        ok: true,
        fromVersion: "0.4.0",
        toVersion: "0.3.9",
      });
      expect(updater.isRollingBack()).toBe(false);

      // Mismatched source: "shell" originAppVersion is rejected as shell_incompatible.
      const shellPrev = makeDesc("0.3.8", "4".repeat(64), {
        shellWeb: true,
        originAppVersion: "0.3.8",
      });
      await seedVerified(shellPrev);
      await writePtr("previous", "0.3.8");
      expect(await updater.rollbackToPreviousVersion()).toMatchObject({
        ok: false,
        code: "shell_incompatible",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("fetches channel-specific feeds for stable, daily, and latest and applies HTTPS download mirrors", async () => {
    const dailyFeed = release("0.18.0", { channel: "daily" });
    const dailyRun = await setup(dailyFeed, {}, { updateChannel: "daily" });
    await dailyRun.updater.check();
    expect(dailyRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.18.0",
    });
    expect(dailyFeed.requested[0]).toBe(
      `${RELEASES}/download/desktop-channel-daily/manifest.json`,
    );
    expect(dailyRun.updater.diagnostics()).toMatchObject({
      lastChannel: "daily",
      lastManifestUrl: `${RELEASES}/download/desktop-channel-daily/manifest.json`,
      consecutiveFailures: 0,
    });
    await dailyRun.host.stop("quit");

    const latestFeed = release("0.19.0", { channel: "latest" });
    const latestRun = await setup(latestFeed, {}, { updateChannel: "latest" });
    await latestRun.updater.check();
    expect(latestRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.19.0",
    });
    expect(latestFeed.requested[0]).toBe(
      `${RELEASES}/latest/download/manifest.json`,
    );
    await latestRun.host.stop("quit");

    const mirror = "https://mirror.example.com";
    const mirroredFeed = release("0.20.0", { channel: "stable" });
    const mirrorRequests: string[] = [];
    const mirrorFetch = (async (url: URL) => {
      mirrorRequests.push(url.toString());
      const stripped = url.toString().replace(`${mirror}/`, "");
      return mirroredFeed.fetch(new URL(stripped));
    }) as unknown as typeof globalThis.fetch;
    const mirroredRun = await setup(
      { ...mirroredFeed, fetch: mirrorFetch },
      {},
      { updateChannel: "stable", updateMirrorUrl: mirror },
    );
    await mirroredRun.updater.check();
    expect(mirroredRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.20.0",
    });
    expect(mirrorRequests).toEqual([
      `${mirror}/${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${mirror}/${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
      `${mirror}/${RELEASES}/download/v0.20.0/LingerX-0.20.0-macos-arm64.app.tar.gz`,
    ]);
    await mirroredRun.host.stop("quit");
  });

  it("defers downloads when autoDownloadUpdates is false and downloads on explicit download()", async () => {
    const feed = release("0.18.0", { channel: "stable" });
    const { updater, host } = await setup(
      feed,
      {},
      { autoDownloadUpdates: false },
    );
    await updater.check();
    expect(updater.state()).toEqual({
      kind: "available",
      version: "0.18.0",
      url: `${RELEASES}/tag/v0.18.0`,
      downloadPending: true,
      packageSize: PACKAGE.length,
    });
    expect(feed.requested).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
    ]);

    await updater.download();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
    expect(feed.requested.slice(2)).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
      `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
    ]);
    await host.stop("quit");
  });

  it("skips scheduled background checks when autoCheckUpdates is false", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.18.0", { channel: "stable" });
      const { updater, host } = await setup(
        feed,
        { checkDelayMs: 1_000, checkIntervalMs: 5_000 },
        { autoCheckUpdates: false },
      );
      await vi.advanceTimersByTimeAsync(20_000);
      expect(feed.requested).toHaveLength(0);
      expect(updater.state()).toEqual({ kind: "idle" });

      // Manual check still works even with automatic background checks disabled.
      await updater.check();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms the update drain fence after drainFenceAfterMs while waiting busy, and releases it on cancelWait", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.19.0", { channel: "stable" });
      const enterDrain = vi.fn();
      const exitDrain = vi.fn();
      const { updater, host, setRunning } = await setup(
        feed,
        {
          checkDelayMs: 60_000,
          idleDebounceMs: 2_000,
          drainFenceAfterMs: 5_000,
          enterUpdateDrain: enterDrain,
          exitUpdateDrain: exitDrain,
        },
        { autoInstallUpdatesWhenIdle: true },
      );
      setRunning(1);
      await updater.check();
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.19.0" });
      expect(enterDrain).not.toHaveBeenCalled();

      // Still busy before drainFenceAfterMs -> fence not armed yet.
      await vi.advanceTimersByTimeAsync(4_900);
      expect(enterDrain).not.toHaveBeenCalled();

      // Past drainFenceAfterMs -> fence arms automatically to break livelock.
      await vi.advanceTimersByTimeAsync(200);
      expect(enterDrain).toHaveBeenCalledTimes(1);
      expect(enterDrain).toHaveBeenCalledWith("update_install");

      // Canceling the wait lifts the drain fence cleanly.
      updater.cancelWait();
      expect(updater.state()).toEqual({ kind: "ready", version: "0.19.0" });
      expect(exitDrain).toHaveBeenCalledTimes(1);

      // Manual non-forced install while busy arms the fence immediately.
      await updater.install({ userInitiated: true });
      expect(updater.state()).toEqual({ kind: "waiting", version: "0.19.0" });
      expect(enterDrain).toHaveBeenCalledTimes(2);

      // Once active work drains to 0 and stays idle for debounce, install runs.
      setRunning(0);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(updater.state()).toEqual({
        kind: "installing",
        version: "0.19.0",
      });
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits existing .part progress before the first network fetch, extends retry streak on meaningful byte progress, reports retry context, and enforces maxTotalAttempts while keeping .part", async () => {
    const payload = Buffer.alloc(6_000);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 19 + 7) & 0xff;
    }
    const feed = signedPayloadRelease("0.17.0", payload);
    const seenStates: UpdateState[] = [];
    let pkgCalls = 0;
    let stateAtFirstFetchStart: UpdateState | undefined;

    // 1. Seed 1,200 bytes on disk; drop after every 1,200 bytes across 4 drops
    // (exceeding downloadRetryCount=2) and succeed via progress-streak reset.
    const resilient = await setup(feed, {
      downloadRetryCount: 2,
      downloadMaxTotalAttempts: 10,
      downloadProgressResetBytes: 500,
      downloadRetryDelayMs: 1,
      downloadRetryJitter: () => 0.5,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        pkgCalls += 1;
        if (pkgCalls === 1) {
          stateAtFirstFetchStart = resilient.updater.state();
        }
        const range = new Headers(init?.headers).get("range");
        const match = /^bytes=(\d+)-$/.exec(range ?? "");
        const offset = match ? Number(match[1]) : 0;
        const remaining = payload.subarray(offset);
        const chunkLen = Math.min(1_200, remaining.length);
        const isLast = offset + chunkLen >= payload.length;
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(remaining.subarray(0, chunkLen));
              if (isLast) {
                controller.close();
              }
              return;
            }
            const err = new Error("read ECONNRESET") as NodeJS.ErrnoException;
            err.code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: offset > 0 ? 206 : 200,
          headers:
            offset > 0
              ? {
                  "content-range": `bytes ${offset}-${payload.length - 1}/${payload.length}`,
                  "content-length": String(remaining.length),
                  etag: '"strong-resume-1"',
                }
              : {
                  "content-length": String(payload.length),
                  etag: '"strong-resume-1"',
                },
        });
      },
    });
    mkdirSync(resilient.downloads, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(resilient.downloads, feed.partName),
      payload.subarray(0, 1_200),
      { mode: 0o600 },
    );
    resilient.host.ctx.bus.on("update.progress", () => {
      seenStates.push(resilient.updater.state());
    });
    resilient.host.ctx.bus.on("update.changed", () => {
      seenStates.push(resilient.updater.state());
    });

    await resilient.updater.check();

    // Cached .part bytes MUST be emitted BEFORE the first network request resolves.
    expect(stateAtFirstFetchStart).toMatchObject({
      kind: "downloading",
      version: "0.17.0",
      progress: {
        bytesDownloaded: 1_200,
        bytesTotal: payload.length,
        resumedBytes: 1_200,
      },
    });
    // Retry progress telemetry must be published with retrying=true and cached bytes.
    const retryStates = seenStates.filter(
      (s): s is Extract<UpdateState, { kind: "downloading" }> =>
        s.kind === "downloading" && s.progress?.retrying === true,
    );
    expect(retryStates.length).toBeGreaterThanOrEqual(3);
    expect(retryStates[0]?.progress).toMatchObject({
      retrying: true,
      attempt: 1,
      maxAttempts: 10,
      errorKind: "network",
      resumedBytes: 2_400,
    });
    expect(pkgCalls).toBe(4);
    expect(resilient.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    await resilient.host.stop("quit");

    // 2. Hard total-attempt cap stops cleanly, retains .part, and surfaces errorKind + resumedBytes.
    let capCalls = 0;
    const capped = await setup(feed, {
      downloadRetryCount: 2,
      downloadMaxTotalAttempts: 3,
      downloadProgressResetBytes: 500,
      downloadRetryDelayMs: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        capCalls += 1;
        const range = new Headers(init?.headers).get("range");
        const match = /^bytes=(\d+)-$/.exec(range ?? "");
        const offset = match ? Number(match[1]) : 0;
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(payload.subarray(offset, offset + 600));
              return;
            }
            const err = new Error("socket hang up") as NodeJS.ErrnoException;
            err.code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: offset > 0 ? 206 : 200,
          headers:
            offset > 0
              ? {
                  "content-range": `bytes ${offset}-${payload.length - 1}/${payload.length}`,
                  "content-length": String(payload.length - offset),
                }
              : { "content-length": String(payload.length) },
        });
      },
    });

    await capped.updater.check();
    expect(capCalls).toBe(3);
    expect(capped.updater.state()).toMatchObject({
      kind: "failed",
      phase: "download",
      version: "0.17.0",
      errorKind: "network",
      resumedBytes: 1_800,
      bytesTotal: payload.length,
      attempts: 3,
    });
    expect(existsSync(path.join(capped.downloads, feed.partName))).toBe(true);
    await capped.host.stop("quit");
  });

  it.each([
    { idleMs: 35, clockLeadMs: 0, error: /timed out/i },
    { idleMs: 5_000, clockLeadMs: 1, error: /exceeded max duration/i },
    { idleMs: 120, clockLeadMs: 0, error: /exceeded max duration/i },
    { idleMs: 119, clockLeadMs: 1, error: /exceeded max duration/i },
  ])(
    "distinguishes shell idle timeout from the 120ms deadline (idle $idleMs ms, clock lead $clockLeadMs ms)",
    async ({ idleMs, clockLeadMs, error }) => {
      const payload = Buffer.alloc(4_096, 0x71);
      const feed = signedPayloadRelease("0.17.0", payload);
      let onStall!: () => void;
      const stalled = new Promise<void>((resolve) => {
        onStall = resolve;
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const { updater, host, downloads } = await setup(feed, {
          downloadIdleTimeoutMs: idleMs,
          downloadMaxDurationMs: 120,
          downloadRetryCount: 0,
          fetch: async (url) => {
            if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
            // A wall-clock tick can shorten a rearmed timer by 1 ms without
            // advancing the already scheduled deadline. Exercise both orders.
            vi.setSystemTime(Date.now() + clockLeadMs);
            return new Response(
              new ReadableStream<Uint8Array>(
                {
                  start(controller) {
                    controller.enqueue(payload.subarray(0, 1));
                  },
                  // No prefetch: the next read follows the first .part write.
                  pull: onStall,
                },
                { highWaterMark: 0 },
              ),
            );
          },
        });
        try {
          const check = updater.check();
          await stalled;
          await vi.advanceTimersByTimeAsync(120);
          await check;
          expect(updater.state()).toMatchObject({
            kind: "failed",
            phase: "download",
            errorKind: "network",
            error: expect.stringMatching(error),
            resumedBytes: 1,
            attempts: 1,
          });
          expect(readFileSync(path.join(downloads, feed.partName))).toEqual(
            payload.subarray(0, 1),
          );
        } finally {
          await host.stop("quit");
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("aborts slow-drip 1-byte continuous shell downloads within maxDurationMs and preserves .part (P1-A)", async () => {
    const payload = Buffer.alloc(4_096, 0x71);
    const feed = signedPayloadRelease("0.17.0", payload);
    const timers: NodeJS.Timeout[] = [];
    let canceled = false;

    const slow = await setup(feed, {
      downloadIdleTimeoutMs: 5_000,
      downloadMaxDurationMs: 120,
      downloadRetryDelayMs: 0,
      fetch: async (url) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            return new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (canceled || offset >= payload.length) {
                  resolve();
                  return;
                }
                controller.enqueue(payload.subarray(offset, offset + 1));
                offset += 1;
                resolve();
              }, 20);
              timers.push(timer);
            });
          },
          cancel() {
            canceled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      },
    });

    const startedAt = Date.now();
    try {
      await slow.updater.check();
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(slow.updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.17.0",
        errorKind: "network",
        error: expect.stringMatching(/exceeded max duration/i),
      });
      const partPath = path.join(slow.downloads, feed.partName);
      expect(existsSync(partPath)).toBe(true);
      expect(statSync(partPath).size).toBeGreaterThan(0);
      expect(statSync(partPath).size).toBeLessThan(payload.length);
    } finally {
      canceled = true;
      for (const timer of timers) clearTimeout(timer);
      await slow.host.stop("quit");
    }
  });

  it("classifies exhausted HTTP 416 restart-zero budget as errorKind http instead of network (P2)", async () => {
    const payload = Buffer.alloc(4_096, 0x41);
    const feed = signedPayloadRelease("0.17.0", payload);
    let range416Count = 0;

    const exhausted = await setup(feed, {
      downloadRetryCount: 6,
      downloadMaxTotalAttempts: 8,
      downloadProgressResetBytes: 100,
      downloadRetryDelayMs: 0,
      fetch: async (url, init) => {
        if (!url.pathname.endsWith(".tar.gz")) return feed.fetch(url);
        const range = new Headers(init?.headers).get("range");
        if (range) {
          range416Count += 1;
          return new Response("Range Not Satisfiable", { status: 416 });
        }
        // Full GET drops after 512 bytes so the next attempt resumes via Range and triggers 416.
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(payload.subarray(0, 512));
              return;
            }
            const err = new Error("socket hang up") as NodeJS.ErrnoException;
            err.code = "ECONNRESET";
            controller.error(err);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      },
    });

    try {
      await exhausted.updater.check();
      expect(range416Count).toBe(3);
      expect(exhausted.updater.state()).toMatchObject({
        kind: "failed",
        phase: "download",
        version: "0.17.0",
        errorKind: "http",
        error: expect.stringContaining("416"),
      });
      expect(existsSync(path.join(exhausted.downloads, feed.partName))).toBe(
        false,
      );
    } finally {
      await exhausted.host.stop("quit");
    }
  });

  it("keeps background network errors silent (preserving prior state), promotes coalesced manual checks, and classifies manual check failures", async () => {
    vi.useFakeTimers();
    try {
      const feed = release("0.17.0");
      let mode: "offline" | "ok" | "deferred-offline" = "offline";
      let releaseDeferred: (() => void) | undefined;
      const customFetch = (async (url: URL) => {
        if (mode === "offline") {
          throw new Error("net::ERR_INTERNET_DISCONNECTED");
        }
        if (mode === "deferred-offline") {
          await new Promise<void>((resolve) => {
            releaseDeferred = resolve;
          });
          throw new Error("net::ERR_INTERNET_DISCONNECTED");
        }
        return feed.fetch(url);
      }) as unknown as typeof globalThis.fetch;

      const root = tempDirectory();
      const logs: Array<{ event: string; fields?: Record<string, unknown> }> =
        [];
      const updater = new UpdaterModule({
        version: "0.16.7",
        platform: "darwin",
        arch: "arm64",
        install: { kind: "download" },
        downloadDirectory: path.join(root, "updates"),
        logDirectory: path.join(tempDirectory(), "logs"),
        restart: async () => {},
        quit: async () => {},
        openExternal: async () => {},
        fetch: customFetch,
        publicKey: feed.publicKey,
        checkDelayMs: 1_000,
        retryDelayMs: 5_000,
        checkIntervalMs: 60_000,
      });
      const host = testHost(
        [stubModule("Config"), stubModule("ComputerDaemon"), updater],
        { autoInstallUpdatesWhenIdle: false },
      );
      vi.spyOn(host.ctx.log, "warn").mockImplementation((event, fields) => {
        logs.push({ event, fields });
      });
      const transitions: string[] = [];
      host.ctx.bus.on("update.changed", (state) => transitions.push(state));
      await host.start();

      // 1. Initial background poll hits offline error -> stays idle (never
      // emits failed), records lastCheckFailed for backoff/delegation, and logs.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(updater.lastCheckFailed()).toBe(true);
      expect(transitions).not.toContain("failed");
      expect(logs.at(-1)?.event).toBe("update.check_failed");

      // 2. Retry after backoff succeeds -> surfaces available and clears failure.
      mode = "ok";
      await vi.advanceTimersByTimeAsync(5_000);
      expect(updater.state().kind).toBe("available");
      expect(updater.lastCheckFailed()).toBe(false);

      // 3. Later background poll hits offline error -> preserves available silently.
      mode = "offline";
      transitions.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(updater.state().kind).toBe("available");
      expect(updater.lastCheckFailed()).toBe(true);
      expect(transitions).not.toContain("failed");

      // 4. Coalesced manual check() during an in-flight background poll promotes
      // it so the user sees a structured check/network failure instead of silence.
      mode = "deferred-offline";
      await vi.advanceTimersByTimeAsync(5_000);
      const manualPromise = updater.check();
      releaseDeferred!();
      await manualPromise;
      expect(updater.state()).toMatchObject({
        kind: "failed",
        error: "Error: net::ERR_INTERNET_DISCONNECTED",
        phase: "check",
        errorCode: "network",
      });

      await updater.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("UpdaterModule persisted staged recovery & quit-time apply (WHI-1900)", () => {
  const createStandaloneUpdater = (
    feed: ReturnType<typeof release>,
    options: Partial<UpdaterOptions> & {
      readonly downloadDirectory: string;
      readonly logDirectory: string;
      readonly install: UpdaterOptions["install"];
    },
  ) => {
    let running = 0;
    let restarts = 0;
    let quits = 0;
    const runtime = {
      ...stubModule("ComputerDaemon"),
      running: () => running,
    } as unknown as ComputerDaemonModule;
    const updater = new UpdaterModule({
      version: "0.16.7",
      platform: "darwin",
      arch: "arm64",
      restart: async () => {
        restarts += 1;
      },
      quit: async () => {
        quits += 1;
      },
      openExternal: async () => {},
      fetch: feed.fetch,
      publicKey: feed.publicKey,
      verifyMacAppSignature: async () => {},
      verifyWindowsAppSignature: async () => {},
      checkDelayMs: 60 * 60_000,
      downloadRetryDelayMs: 0,
      extract: async (archive, directory) => {
        writeValidMacApp(
          path.join(directory, "LingerX.app"),
          readFileSync(archive),
        );
      },
      ...options,
    });
    const host = testHost([stubModule("Config"), runtime, updater], {
      autoInstallUpdatesWhenIdle: false,
    });
    const setRunning = (n: number) => {
      running = n;
      host.ctx.bus.emit("runtime.activity", n);
    };
    return {
      host,
      updater,
      setRunning,
      restarts: () => restarts,
      quits: () => quits,
    };
  };

  it("restores a persisted macOS staged update on restart, protects it from cleanup, and reuses it with 0 bytes downloaded across check() and applyVerifiedShell()", async () => {
    const feed = release("0.17.0");
    const first = await setup(feed);
    await first.updater.check();
    expect(first.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    expect(first.restarts()).toBe(0);
    await first.host.stop("quit");

    // Seed stale leftovers beside the valid staged 0.17.0 before relaunch.
    mkdirSync(path.join(first.downloads, ".LingerX-old-12345"), {
      recursive: true,
    });
    writeFileSync(
      path.join(first.downloads, "LingerX-0.16.0-stale.tar.gz"),
      "stale",
    );
    mkdirSync(path.join(first.applications, ".LingerX-update-0.16.0"), {
      recursive: true,
    });

    const relaunched = createStandaloneUpdater(feed, {
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      install: { kind: "app-bundle", appBundle: first.bundle },
      cleanupDelayMs: 0,
    });
    await relaunched.host.start();
    // Immediately restored to ready without hitting the network.
    expect(relaunched.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });

    // Startup cleanup sweeps stale leftovers while keeping staged 0.17.0 + metadata intact.
    await waitFor(
      () =>
        readdirSync(first.applications).length === 1 &&
        readdirSync(first.downloads).length === 2,
    );
    expect(readdirSync(first.applications)).toEqual(["LingerX.app"]);
    expect(readdirSync(first.downloads).sort()).toEqual([
      ".LingerX-update-0.17.0",
      STAGED_METADATA_FILE,
    ]);

    // Legacy check() inspects manifest only and downloads 0 archive bytes.
    const beforeCheck = feed.requested.length;
    await relaunched.updater.check();
    expect(feed.requested.slice(beforeCheck)).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
    ]);
    expect(relaunched.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });

    // Schema 3 applyVerifiedShell() for the same version + sha256 downloads 0 bytes too.
    const beforeV3 = feed.requested.length;
    await relaunched.updater.applyVerifiedShell({
      version: "0.17.0",
      packages: {
        "darwin-arm64": {
          file: "LingerX-0.17.0-macos-arm64.app.tar.gz",
          url: `${RELEASES}/download/v0.17.0/LingerX-0.17.0-macos-arm64.app.tar.gz`,
          sha256: createHash("sha256").update(PACKAGE).digest("hex"),
          size: PACKAGE.length,
        },
      },
    });
    expect(feed.requested.slice(beforeV3)).toEqual([]);
    expect(relaunched.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });

    // Installing swaps cleanly from the restored bundle and clears metadata.
    await relaunched.updater.install();
    expect(relaunched.restarts()).toBe(1);
    expect(readFileSync(path.join(first.bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    expect(existsSync(path.join(first.downloads, STAGED_METADATA_FILE))).toBe(
      false,
    );
    await relaunched.host.stop("update");
  });

  it("re-downloads when a same-version signed manifest announces a different sha256 than the restored stage", async () => {
    const feedV1 = release("0.17.0", { body: PACKAGE });
    const first = await setup(feedV1);
    await first.updater.check();
    await first.host.stop("quit");

    const rebuiltBody = Buffer.from("rebuilt 0.17.0 payload");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const file = "LingerX-0.17.0-macos-arm64.app.tar.gz";
    const rebuiltManifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": {
            file,
            sha256: createHash("sha256").update(rebuiltBody).digest("hex"),
            size: rebuiltBody.length,
          },
        },
      }),
    );
    const requested: string[] = [];
    const rebuiltFeed: ReturnType<typeof release> = {
      requested,
      files: {},
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      fetch: (async (url: URL) => {
        requested.push(url.toString());
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(rebuiltManifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(
            sign(null, rebuiltManifest, privateKey).toString("base64"),
          );
        }
        return new Response(new Uint8Array(rebuiltBody));
      }) as unknown as typeof globalThis.fetch,
    };

    const relaunched = createStandaloneUpdater(rebuiltFeed, {
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      install: { kind: "app-bundle", appBundle: first.bundle },
    });
    const ready = { kind: "ready", version: "0.17.0" } as const;
    await relaunched.host.start();
    expect(relaunched.updater.state()).toEqual(ready);
    await relaunched.updater.check();
    expect(requested).toContain(`${RELEASES}/download/v0.17.0/${file}`);
    expect(relaunched.updater.state()).toEqual(ready);
    await relaunched.updater.install();
    expect(relaunched.restarts()).toBe(1);
    expect(readFileSync(path.join(first.bundle, "version"), "utf8")).toBe(
      rebuiltBody.toString(),
    );
    await relaunched.host.stop("update");
  });

  it("restores persisted Windows archive and setup updates on restart and rejects tampered setup.exe", async () => {
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "LingerX");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(path.join(installDir, "LingerX.exe"), "old");
    const downloads = path.join(root, "updates");
    const logs = path.join(root, "logs");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const archiveFile = "LingerX-0.17.0-windows-x64.zip";
    const winZip = buildTestZip([
      { name: "Linger/LingerX.exe", data: "new" },
      { name: "Linger/resources/launcher/LingerX.exe", data: "launcher-new" },
      { name: "Linger/resources/app.asar", data: "asar-new" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "helper",
      },
    ]);
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "win32-x64-archive": {
            file: archiveFile,
            sha256: createHash("sha256").update(winZip).digest("hex"),
            size: winZip.length,
          },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );
    const requested: string[] = [];
    const winFeed: ReturnType<typeof release> = {
      requested,
      files: {},
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      fetch: (async (url: URL) => {
        requested.push(url.toString());
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        return new Response(new Uint8Array(winZip));
      }) as unknown as typeof globalThis.fetch,
    };
    const extractWin = async (_archive: string, directory: string) => {
      mkdirSync(path.join(directory, "resources", "computer"), {
        recursive: true,
      });
      mkdirSync(path.join(directory, "resources", "launcher"), {
        recursive: true,
      });
      writeFileSync(path.join(directory, "LingerX.exe"), "new");
      writeFileSync(
        path.join(directory, "resources", "launcher", "LingerX.exe"),
        "launcher-new",
      );
      writeFileSync(path.join(directory, "resources", "app.asar"), "asar-new");
      writeFileSync(
        path.join(
          directory,
          "resources",
          "computer",
          "linger-computer-daemon.exe",
        ),
        "helper",
      );
    };

    const win1 = createStandaloneUpdater(winFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: downloads,
      logDirectory: logs,
      install: { kind: "windows-setup", installDir },
      extract: extractWin,
    });
    await win1.host.start();
    await win1.updater.check();
    expect(win1.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await win1.host.stop("quit");

    mkdirSync(path.join(programs, ".LingerX-update-0.16.0"), {
      recursive: true,
    });
    const win2 = createStandaloneUpdater(winFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: downloads,
      logDirectory: logs,
      install: { kind: "windows-setup", installDir },
      extract: extractWin,
      cleanupDelayMs: 0,
    });
    await win2.host.start();
    expect(win2.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    await waitFor(() => readdirSync(programs).length === 2);
    expect(readdirSync(programs).sort()).toEqual([
      ".LingerX-update-0.17.0",
      "LingerX",
    ]);
    const beforeWinCheck = requested.length;
    await win2.updater.check();
    expect(requested.slice(beforeWinCheck)).toEqual([
      `${RELEASES}/download/desktop-channel-stable/manifest.json`,
      `${RELEASES}/download/desktop-channel-stable/manifest.json.sig`,
    ]);
    await win2.host.stop("quit");

    // 2. Windows setup.exe restore succeeds when intact and discards when tampered.
    const setupFile = "LingerX-0.17.0-windows-x64-setup.exe";
    const setupFeed = release("0.17.0", {
      target: "win32-x64",
      file: setupFile,
    });
    const setupDownloads = path.join(tempDirectory(), "updates");
    const setupLogs = path.join(tempDirectory(), "logs");
    const setup1 = createStandaloneUpdater(setupFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: setupDownloads,
      logDirectory: setupLogs,
      install: { kind: "windows-setup" },
    });
    await setup1.host.start();
    await setup1.updater.check();
    await setup1.host.stop("quit");

    const setup2 = createStandaloneUpdater(setupFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: setupDownloads,
      logDirectory: setupLogs,
      install: { kind: "windows-setup" },
    });
    await setup2.host.start();
    expect(setup2.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    await setup2.host.stop("quit");

    writeFileSync(path.join(setupDownloads, setupFile), "tampered-bytes!");
    const setup3 = createStandaloneUpdater(setupFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: setupDownloads,
      logDirectory: setupLogs,
      install: { kind: "windows-setup" },
      cleanupDelayMs: 0,
    });
    await setup3.host.start();
    expect(setup3.updater.state()).toEqual({ kind: "idle" });
    expect(existsSync(path.join(setupDownloads, STAGED_METADATA_FILE))).toBe(
      false,
    );
    await waitFor(() => readdirSync(setupDownloads).length === 0);
    await setup3.host.stop("quit");
  });

  it("discards obsolete, corrupt, out-of-bounds, mismatched, or symlinked staged metadata on restart", async () => {
    const feed = release("0.17.0");
    const first = await setup(feed);
    await first.updater.check();
    await first.host.stop("quit");

    const alreadyUpgraded = createStandaloneUpdater(feed, {
      version: "0.17.0",
      downloadDirectory: first.downloads,
      logDirectory: first.logs,
      install: { kind: "app-bundle", appBundle: first.bundle },
      cleanupDelayMs: 0,
    });
    await alreadyUpgraded.host.start();
    expect(alreadyUpgraded.updater.state()).toEqual({ kind: "idle" });
    await waitFor(() => readdirSync(first.downloads).length === 0);
    await alreadyUpgraded.host.stop("quit");

    const badDir = path.join(tempDirectory(), "updates");
    const apps = path.join(tempDirectory(), "Applications");
    const appBundle = path.join(apps, "LingerX.app");
    mkdirSync(badDir, { recursive: true });
    mkdirSync(appBundle, { recursive: true });
    const escapedApp = path.join(tempDirectory(), "Outside", "LingerX.app");
    mkdirSync(escapedApp, { recursive: true });
    writeFileSync(path.join(escapedApp, "version"), "evil");

    const cases: Array<() => void> = [
      () => writeFileSync(path.join(badDir, STAGED_METADATA_FILE), "{bad json"),
      () =>
        writeFileSync(
          path.join(badDir, STAGED_METADATA_FILE),
          JSON.stringify({
            schema: 1,
            mode: "app-bundle",
            version: "0.17.0",
            path: escapedApp,
            targetBundle: appBundle,
            pkg: {
              file: "x.tar.gz",
              sha256: "a".repeat(64),
              size: 10,
            },
          }),
        ),
      () => {
        const mismatchedApp = path.join(
          badDir,
          ".LingerX-update-0.16.9",
          "LingerX.app",
        );
        mkdirSync(mismatchedApp, { recursive: true });
        writeFileSync(path.join(mismatchedApp, "version"), "0.16.9");
        writeFileSync(
          path.join(badDir, STAGED_METADATA_FILE),
          JSON.stringify({
            schema: 1,
            mode: "app-bundle",
            version: "0.17.0",
            path: mismatchedApp,
            targetBundle: appBundle,
            pkg: {
              file: "x.tar.gz",
              sha256: "a".repeat(64),
              size: 10,
            },
          }),
        );
      },
      () => {
        const realMeta = path.join(tempDirectory(), "real-meta.json");
        writeFileSync(realMeta, "{}");
        symlinkSync(realMeta, path.join(badDir, STAGED_METADATA_FILE));
      },
    ];

    for (const seed of cases) {
      rmSync(path.join(badDir, STAGED_METADATA_FILE), { force: true });
      seed();
      const probe = createStandaloneUpdater(feed, {
        downloadDirectory: badDir,
        logDirectory: path.join(tempDirectory(), "logs"),
        install: { kind: "app-bundle", appBundle },
      });
      await probe.host.start();
      expect(probe.updater.state()).toEqual({ kind: "idle" });
      expect(existsSync(path.join(badDir, STAGED_METADATA_FILE))).toBe(false);
      await probe.host.stop("quit");
    }
    expect(existsSync(escapedApp)).toBe(true);
  });

  it("atomically applies a waiting macOS update on explicit Cmd+Q/Quit without relaunching and suppresses late task-idle auto-restarts", async () => {
    const feed = release("0.17.0");
    const run = await setup(feed);
    await run.updater.check();
    expect(run.updater.waitingApplyVersionOnQuit()).toBeUndefined();

    expect(await run.updater.applyWaitingOnQuit()).toBe("none");
    expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
      "0.16.7",
    );
    expect(existsSync(path.join(run.downloads, STAGED_METADATA_FILE))).toBe(
      true,
    );

    run.setRunning(1);
    await run.updater.install();
    expect(run.updater.state()).toMatchObject({
      kind: "waiting",
      version: "0.17.0",
    });
    expect(run.updater.waitingApplyVersionOnQuit()).toBe("0.17.0");

    run.updater.prepareQuit();
    run.setRunning(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(run.restarts()).toBe(0);

    await run.host.stop("quit");
    const result = await run.updater.applyWaitingOnQuit();
    expect(result).toBe("applied");
    expect(run.restarts()).toBe(0);
    expect(run.quits()).toBe(0);
    expect(readFileSync(path.join(run.bundle, "version"), "utf8")).toBe(
      PACKAGE.toString(),
    );
    expect(existsSync(path.join(run.downloads, STAGED_METADATA_FILE))).toBe(
      false,
    );
    expect(readdirSync(run.downloads)).toEqual([
      expect.stringMatching(/^\.LingerX-old-/),
    ]);
  });

  it("spawns the Windows archive apply helper with relaunch:false on waiting quit and preserves staged artifacts when quit-apply fails", async () => {
    const root = tempDirectory();
    const programs = path.join(root, "Programs");
    const installDir = path.join(programs, "LingerX");
    mkdirSync(installDir, { recursive: true });
    const downloads = path.join(root, "updates");
    const logs = path.join(root, "logs");

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const archiveFile = "LingerX-0.17.0-windows-x64.zip";
    const winZip = buildTestZip([
      { name: "Linger/LingerX.exe", data: "new" },
      { name: "Linger/resources/launcher/LingerX.exe", data: "launcher-new" },
      { name: "Linger/resources/app.asar", data: "asar-new" },
      {
        name: "Linger/resources/computer/linger-computer-daemon.exe",
        data: "helper",
      },
    ]);
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "win32-x64-archive": {
            file: archiveFile,
            sha256: createHash("sha256").update(winZip).digest("hex"),
            size: winZip.length,
          },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );
    const winFeed: ReturnType<typeof release> = {
      requested: [],
      files: {},
      publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      fetch: (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        return new Response(new Uint8Array(winZip));
      }) as unknown as typeof globalThis.fetch,
    };

    const configs: Array<Record<string, unknown>> = [];
    const spawn: SpawnSetup = (_file, args) => {
      configs.push(
        JSON.parse(readFileSync(args[1]!, "utf8")) as Record<string, unknown>,
      );
      const child = Object.assign(new EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    };
    const win = createStandaloneUpdater(winFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: downloads,
      logDirectory: logs,
      install: { kind: "windows-setup", installDir },
      spawn,
      extract: async (_archive, directory) => {
        mkdirSync(path.join(directory, "resources", "computer"), {
          recursive: true,
        });
        mkdirSync(path.join(directory, "resources", "launcher"), {
          recursive: true,
        });
        writeFileSync(path.join(directory, "LingerX.exe"), "new");
        writeFileSync(
          path.join(directory, "resources", "launcher", "LingerX.exe"),
          "launcher-new",
        );
        writeFileSync(
          path.join(directory, "resources", "app.asar"),
          "asar-new",
        );
        writeFileSync(
          path.join(
            directory,
            "resources",
            "computer",
            "linger-computer-daemon.exe",
          ),
          "helper",
        );
      },
    });
    await win.host.start();
    await win.updater.check();
    win.setRunning(1);
    await win.updater.install();
    expect(win.updater.waitingApplyVersionOnQuit()).toBe("0.17.0");
    win.updater.prepareQuit();
    await win.host.stop("quit");

    const winResult = await win.updater.applyWaitingOnQuit({ relaunch: false });
    expect(winResult).toBe("deferred-external");
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      installDir,
      version: "0.17.0",
      relaunch: false,
    });
    expect(existsSync(path.join(downloads, STAGED_METADATA_FILE))).toBe(true);

    const winFetchCounts = { downloads: 0 };
    const winReuseFeed: ReturnType<typeof release> = {
      ...winFeed,
      fetch: (async (url: URL) => {
        if (url.pathname.endsWith("/manifest.json")) {
          return new Response(new Uint8Array(manifest));
        }
        if (url.pathname.endsWith("/manifest.json.sig")) {
          return new Response(new Uint8Array(sig));
        }
        winFetchCounts.downloads += 1;
        return new Response(new Uint8Array(PACKAGE));
      }) as unknown as typeof globalThis.fetch,
    };
    const winRecovered = createStandaloneUpdater(winReuseFeed, {
      version: "0.16.7",
      platform: "win32",
      arch: "x64",
      downloadDirectory: downloads,
      logDirectory: logs,
      install: { kind: "windows-setup", installDir },
      cleanupDelayMs: 0,
    });
    await winRecovered.host.start();
    expect(winRecovered.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    await waitFor(
      () =>
        readdirSync(downloads).filter(
          (f) => f !== STAGED_METADATA_FILE && f !== archiveFile,
        ).length === 0,
    );
    expect(
      existsSync(path.join(programs, ".LingerX-update-0.17.0", "archive.zip")),
    ).toBe(true);
    expect(
      existsSync(path.join(programs, ".LingerX-update-0.17.0", "Linger")),
    ).toBe(true);
    await winRecovered.updater.check();
    expect(winFetchCounts.downloads).toBe(0);
    await winRecovered.host.stop("quit");

    const winUpgraded = createStandaloneUpdater(winReuseFeed, {
      version: "0.17.0",
      platform: "win32",
      arch: "x64",
      downloadDirectory: downloads,
      logDirectory: logs,
      install: { kind: "windows-setup", installDir },
      cleanupDelayMs: 0,
    });
    await winUpgraded.host.start();
    expect(winUpgraded.updater.state()).toEqual({ kind: "idle" });
    await waitFor(
      () =>
        readdirSync(downloads).length === 0 &&
        readdirSync(programs).length === 1,
    );
    expect(readdirSync(programs)).toEqual(["LingerX"]);
    await winUpgraded.host.stop("quit");

    // 2. macOS quit-apply failure rolls back cleanly without throwing and keeps
    // staged artifacts + metadata intact for next launch recovery.
    const failFeed = release("0.17.0");
    const macFail = await setup(failFeed);
    await macFail.updater.check();
    macFail.setRunning(1);
    await macFail.updater.install();
    macFail.updater.prepareQuit();
    await macFail.host.stop("quit");

    const { rename: realRename } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const renameSpy = vi
      .spyOn(fsPromises, "rename")
      .mockImplementation(async (oldPath, newPath) => {
        if (
          path.resolve(String(newPath)) === path.resolve(macFail.bundle) &&
          path.resolve(String(oldPath)).includes(".LingerX-update-0.17.0")
        ) {
          throw Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          });
        }
        return realRename(oldPath, newPath);
      });
    try {
      expect(await macFail.updater.applyWaitingOnQuit()).toBe("none");
      expect(readFileSync(path.join(macFail.bundle, "version"), "utf8")).toBe(
        "0.16.7",
      );
      expect(
        existsSync(path.join(macFail.downloads, STAGED_METADATA_FILE)),
      ).toBe(true);
    } finally {
      renameSpy.mockRestore();
    }

    const recovered = createStandaloneUpdater(failFeed, {
      downloadDirectory: macFail.downloads,
      logDirectory: macFail.logs,
      install: { kind: "app-bundle", appBundle: macFail.bundle },
    });
    await recovered.host.start();
    expect(recovered.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    await recovered.host.stop("quit");

    // 3. Windows setup.exe fallback stays persisted on waiting quit instead of popping a GUI wizard.
    const setupFeed = release("0.17.0", {
      target: "win32-x64",
      file: "LingerX-0.17.0-setup.exe",
    });
    const setupDownloads = path.join(tempDirectory(), "updates");
    const setupRun = createStandaloneUpdater(setupFeed, {
      platform: "win32",
      arch: "x64",
      downloadDirectory: setupDownloads,
      logDirectory: path.join(tempDirectory(), "logs"),
      install: { kind: "windows-setup" },
    });
    await setupRun.host.start();
    await setupRun.updater.check();
    setupRun.setRunning(1);
    await setupRun.updater.install();
    expect(setupRun.updater.waitingApplyVersionOnQuit()).toBeUndefined();
    setupRun.updater.prepareQuit();
    await setupRun.host.stop("quit");
    expect(await setupRun.updater.applyWaitingOnQuit()).toBe("none");
    expect(existsSync(path.join(setupDownloads, STAGED_METADATA_FILE))).toBe(
      true,
    );
  });

  it("propagates staged-update.json write failures, keeps the update out of ready, and preserves any prior ready stage", async () => {
    const feed = release("0.17.0");
    const announced: unknown[] = [];
    const run = await setup(feed, {
      announce: (state) => announced.push(state),
    });
    const { writeFile: realWriteFile } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const writeSpy = vi
      .spyOn(fsPromises, "writeFile")
      .mockImplementation(async (target, data, options) => {
        const targetPath =
          typeof target === "string"
            ? target
            : target instanceof URL
              ? target.href
              : Buffer.isBuffer(target)
                ? target.toString("utf8")
                : "";
        if (targetPath.includes(`.${STAGED_METADATA_FILE}.`)) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          });
        }
        return realWriteFile(target, data, options);
      });
    try {
      await run.updater.check();
      expect(run.updater.state().kind).toBe("failed");
      expect(announced).toEqual([]);
      expect(existsSync(path.join(run.downloads, STAGED_METADATA_FILE))).toBe(
        false,
      );
      expect(
        existsSync(path.join(run.downloads, ".LingerX-update-0.17.0")),
      ).toBe(false);
    } finally {
      writeSpy.mockRestore();
      await run.host.stop("quit");
    }

    const v17Feed = release("0.17.0");
    const upgradeRun = await setup(v17Feed);
    await upgradeRun.updater.check();
    expect(upgradeRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });
    const originalMetadata = readFileSync(
      path.join(upgradeRun.downloads, STAGED_METADATA_FILE),
      "utf8",
    );

    const v18Feed = release("0.18.0", { body: Buffer.from("0.18.0 archive") });
    const secondRun = createStandaloneUpdater(v18Feed, {
      downloadDirectory: upgradeRun.downloads,
      logDirectory: upgradeRun.logs,
      install: { kind: "app-bundle", appBundle: upgradeRun.bundle },
    });
    await upgradeRun.host.stop("quit");
    await secondRun.host.start();
    expect(secondRun.updater.state()).toEqual({
      kind: "ready",
      version: "0.17.0",
    });

    const writeSpy2 = vi
      .spyOn(fsPromises, "writeFile")
      .mockImplementation(async (target, data, options) => {
        const targetPath =
          typeof target === "string"
            ? target
            : target instanceof URL
              ? target.href
              : Buffer.isBuffer(target)
                ? target.toString("utf8")
                : "";
        if (targetPath.includes(`.${STAGED_METADATA_FILE}.`)) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          });
        }
        return realWriteFile(target, data, options);
      });
    try {
      await secondRun.updater.check();
      expect(secondRun.updater.state()).toEqual({
        kind: "ready",
        version: "0.17.0",
      });
      expect(
        readFileSync(
          path.join(upgradeRun.downloads, STAGED_METADATA_FILE),
          "utf8",
        ),
      ).toBe(originalMetadata);
      expect(
        existsSync(path.join(upgradeRun.downloads, ".LingerX-update-0.18.0")),
      ).toBe(false);
      expect(
        existsSync(path.join(upgradeRun.downloads, ".LingerX-update-0.17.0")),
      ).toBe(true);
    } finally {
      writeSpy2.mockRestore();
      await secondRun.host.stop("quit");
    }
  });

  it("keeps state idle when a channel switch fires while #peekExistingPartSize is suspended and allows a subsequent check to succeed", async () => {
    const feed = release("0.17.0");
    const run = await setup(feed, {}, { updateChannel: "stable" });
    const { open: realOpen } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );

    let enteredPeek!: () => void;
    const peekEntered = new Promise<void>((resolve) => {
      enteredPeek = resolve;
    });
    let releasePeek!: () => void;
    const peekGate = new Promise<void>((resolve) => {
      releasePeek = resolve;
    });
    let interceptedOnce = false;
    const openSpy = vi
      .spyOn(fsPromises, "open")
      .mockImplementation(async (target, flags, mode) => {
        const targetStr = String(target);
        if (!interceptedOnce && targetStr.endsWith(".part")) {
          interceptedOnce = true;
          enteredPeek();
          await peekGate;
        }
        return mode !== undefined
          ? realOpen(target, flags, mode)
          : realOpen(target, flags);
      });

    try {
      const staleCheck = run.updater.check();
      await peekEntered;

      // Channel switch fires mid-#peekExistingPartSize before #setState("downloading").
      run.host.ctx.config.update({ updateChannel: "daily" });
      run.updater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: false,
      });
      expect(run.updater.state()).toEqual({ kind: "idle" });

      // Resuming #peekExistingPartSize MUST NOT overwrite state back to downloading.
      releasePeek();
      await staleCheck;
      expect(run.updater.state()).toEqual({ kind: "idle" });
      expect(run.updater.downloadProgress()).toBeUndefined();

      // Subsequent check on stable succeeds cleanly.
      openSpy.mockRestore();
      run.host.ctx.config.update({ updateChannel: "stable" });
      await run.updater.check();
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
    } finally {
      openSpy.mockRestore();
      await run.host.stop("quit");
    }
  });

  it("serializes replacement checks and isolates same-path .part cleanup by run ownership so aborted download A never deletes download B's .part file", async () => {
    const payload = Buffer.from(
      "same-path-resumable-archive-payload-0123456789",
    );
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const file = "Linger-0.17.0-macos-arm64.app.tar.gz";
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const manifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.17.0",
        packages: {
          "darwin-arm64": { file, sha256, size: payload.length },
        },
      }),
    );
    const sig = Buffer.from(
      sign(null, manifest, privateKey).toString("base64"),
    );

    let packageAttempt = 0;
    const timeline: string[] = [];
    let firstChunkDelivered!: () => void;
    const gotFirstChunk = new Promise<void>((resolve) => {
      firstChunkDelivered = resolve;
    });
    let allowCancelStreamEnd!: () => void;
    const cancelStreamGate = new Promise<void>((resolve) => {
      allowCancelStreamEnd = resolve;
    });
    let secondAttemptStarted!: () => void;
    const gotSecondAttempt = new Promise<void>((resolve) => {
      secondAttemptStarted = resolve;
    });

    const raceFetch = async (url: URL) => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(sig));
      }
      packageAttempt += 1;
      const attempt = packageAttempt;
      if (attempt === 1) {
        timeline.push("attempt1:fetch-start");
        let sentFirstChunk = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirstChunk) {
              sentFirstChunk = true;
              controller.enqueue(new Uint8Array(payload.subarray(0, 10)));
              timeline.push("attempt1:chunk-enqueued");
              return;
            }
            // pull() runs a second time only after chunk 1 was read, written to .part,
            // and the downloader is parked on the next reader.read() with onAttemptAbort armed.
            firstChunkDelivered();
          },
          async cancel() {
            await cancelStreamGate;
            timeline.push("attempt1:abort-stream-error");
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      timeline.push("attempt2:fetch-start");
      secondAttemptStarted();
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    };

    const run = await setup(
      {
        fetch: raceFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {},
      { updateChannel: "daily" },
    );

    const { open: realOpen, rm: realRm } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let firstChunkWritten!: () => void;
    const gotFirstChunkWritten = new Promise<void>((resolve) => {
      firstChunkWritten = resolve;
    });
    let observedPartPath = "";
    let observedFirstWriteFlags: number | string | undefined;
    let observedSecondPartPath = "";
    let observedSecondWriteFlags: number | string | undefined;
    let removedPartPath = "";
    let partWriteOpens = 0;
    const expectedWriteOpenFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0));
    const rmSpy = vi
      .spyOn(fsPromises, "rm")
      .mockImplementation(async (target, opts) => {
        const result = await realRm(target, opts);
        const targetStr = String(target);
        if (targetStr.endsWith(".part")) {
          removedPartPath = targetStr;
          timeline.push("attempt1:part-removed");
        }
        return result;
      });
    const openSpy = vi
      .spyOn(fsPromises, "open")
      .mockImplementation(async (target, flags, mode) => {
        const handle =
          mode !== undefined
            ? await realOpen(target, flags, mode)
            : await realOpen(target, flags);
        const targetStr = String(target);
        const isWriteOpen =
          typeof flags === "number"
            ? (flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) !== 0
            : typeof flags === "string" && /[wa+]/.test(flags);
        if (targetStr.endsWith(".part") && isWriteOpen) {
          partWriteOpens += 1;
          if (partWriteOpens === 1) {
            observedPartPath = targetStr;
            observedFirstWriteFlags = flags;
            timeline.push("attempt1:part-open");
            const origWrite = handle.write.bind(handle);
            const origClose = handle.close.bind(handle);
            handle.write = (async (
              ...args: Parameters<typeof handle.write>
            ) => {
              const res = await origWrite(...args);
              timeline.push("attempt1:part-written");
              firstChunkWritten();
              return res;
            }) as typeof handle.write;
            handle.close = async () => {
              const res = await origClose();
              timeline.push("attempt1:part-closed");
              return res;
            };
          } else if (partWriteOpens === 2) {
            observedSecondPartPath = targetStr;
            observedSecondWriteFlags = flags;
            timeline.push("attempt2:part-open");
          }
        }
        return handle;
      });

    try {
      const checkA = run.updater.check();
      await Promise.all([gotFirstChunk, gotFirstChunkWritten]);
      expect(run.updater.state().kind).toBe("downloading");
      expect(observedPartPath.endsWith(".part")).toBe(true);
      expect(existsSync(observedPartPath)).toBe(true);
      expect(statSync(observedPartPath).size).toBe(10);

      // Channel switch + immediate UI check() targeting the exact same .part path
      // while download A's stream unwind / cleanup is still delayed.
      run.host.ctx.config.update({ updateChannel: "stable" });
      run.updater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: true,
      });
      const checkB = run.updater.check();

      // While download A's cleanup is still paused, download B MUST NOT start fetching or opening the .part file.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(packageAttempt).toBe(1);
      expect(timeline).not.toContain("attempt2:fetch-start");
      expect(timeline).not.toContain("attempt2:part-open");

      // Release download A's delayed abort cleanup.
      allowCancelStreamEnd();
      await Promise.all([checkA, checkB, gotSecondAttempt]);

      // Exact chronological ordering: attempt 1 writes, aborts, closes, and removes its .part file
      // strictly BEFORE attempt 2 fetches or opens the exact same .part path with fresh write flags.
      expect(packageAttempt).toBe(2);
      expect(partWriteOpens).toBe(2);
      expect(removedPartPath).toBe(observedPartPath);
      expect(observedSecondPartPath).toBe(observedPartPath);
      expect(observedFirstWriteFlags).toBe(expectedWriteOpenFlags);
      expect(observedSecondWriteFlags).toBe(expectedWriteOpenFlags);
      const open1Idx = timeline.indexOf("attempt1:part-open");
      const write1Idx = timeline.indexOf("attempt1:part-written");
      const abortIdx = timeline.indexOf("attempt1:abort-stream-error");
      const close1Idx = timeline.indexOf("attempt1:part-closed");
      const removeIdx = timeline.indexOf("attempt1:part-removed");
      const attempt2FetchIdx = timeline.indexOf("attempt2:fetch-start");
      const attempt2OpenIdx = timeline.indexOf("attempt2:part-open");
      expect(open1Idx).toBeGreaterThan(-1);
      expect(write1Idx).toBeGreaterThan(open1Idx);
      expect(abortIdx).toBeGreaterThan(write1Idx);
      expect(close1Idx).toBeGreaterThan(abortIdx);
      expect(removeIdx).toBeGreaterThan(close1Idx);
      expect(attempt2FetchIdx).toBeGreaterThan(removeIdx);
      expect(attempt2OpenIdx).toBeGreaterThan(attempt2FetchIdx);

      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.17.0" });
      expect(
        existsSync(path.join(run.downloads, ".LingerX-update-0.17.0")),
      ).toBe(true);
    } finally {
      rmSpy.mockRestore();
      openSpy.mockRestore();
      await run.host.stop("quit");
    }
  });

  it("discards stale delegated applyVerifiedShell after a source switch even when it waited behind a new-source check", async () => {
    const oldPayload = Buffer.from("stale-channel-a-shell-archive");
    const oldSha = createHash("sha256").update(oldPayload).digest("hex");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const upToDateStableManifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.1.0",
        packages: {},
      }),
    );
    const stableSig = Buffer.from(
      sign(null, upToDateStableManifest, privateKey).toString("base64"),
    );

    let stableManifestEntered!: () => void;
    const gotStableManifest = new Promise<void>((resolve) => {
      stableManifestEntered = resolve;
    });
    let releaseStableManifest!: () => void;
    const stableManifestGate = new Promise<void>((resolve) => {
      releaseStableManifest = resolve;
    });
    const fetchedUrls: string[] = [];

    const mockFetch = async (url: URL) => {
      fetchedUrls.push(url.href);
      if (url.pathname.endsWith("/manifest.json")) {
        stableManifestEntered();
        await stableManifestGate;
        return new Response(new Uint8Array(upToDateStableManifest));
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(new Uint8Array(stableSig));
      }
      return new Response(new Uint8Array(oldPayload), {
        status: 200,
        headers: { "content-length": String(oldPayload.length) },
      });
    };

    const run = await setup(
      {
        fetch: mockFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      {},
      { updateChannel: "daily" },
    );

    try {
      const staleSourceGen = run.updater.sourceGeneration();
      const staleShell = {
        version: "0.99.0-daily",
        packages: {
          "darwin-arm64": {
            file: "Linger-0.99.0-daily-macos-arm64.app.tar.gz",
            url: `${RELEASES}/download/v0.99.0-daily/Linger-0.99.0-daily-macos-arm64.app.tar.gz`,
            sha256: oldSha,
            size: oldPayload.length,
          },
        },
      };

      // Switch channel daily -> stable and start new-source check on stable.
      run.host.ctx.config.update({ updateChannel: "stable" });
      run.updater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: false,
      });
      const newSourceCheck = run.updater.check();
      await gotStableManifest;

      // Case A: Stale delegation carrying pre-switch sourceGeneration arrives while new-source check is active.
      const staleDelegationWithGen = run.updater.applyVerifiedShell(
        staleShell,
        { sourceGeneration: staleSourceGen },
      );

      // Case B: Delegation entered before another reset waits behind #checking, then source switches again before #checking settles.
      const midFlightDelegation = run.updater.applyVerifiedShell(staleShell);
      run.updater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: false,
      });

      releaseStableManifest();
      await Promise.all([
        newSourceCheck,
        staleDelegationWithGen,
        midFlightDelegation,
      ]);

      // 0 downloads of the stale channel A shell package, and state remains idle.
      expect(fetchedUrls.some((href) => href.includes("0.99.0-daily"))).toBe(
        false,
      );
      expect(run.updater.state()).toEqual({ kind: "idle" });
    } finally {
      await run.host.stop("quit");
    }
  });

  it("bounds reader.cancel() during download abort so a wedged stream never stalls retired cleanup or subsequent checks", async () => {
    const payload = Buffer.from("bounded-cancel-update-payload-0.18.0");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.18.0",
        packages: {
          "darwin-arm64": {
            file: "Linger-0.18.0-macos-arm64.app.tar.gz",
            sha256,
            size: payload.length,
          },
        },
      }),
    );
    const sig = sign(null, manifestBytes, privateKey).toString("base64");

    let firstChunkDelivered!: () => void;
    const gotFirstChunk = new Promise<void>((resolve) => {
      firstChunkDelivered = resolve;
    });
    let cancelCalled = false;
    let packageAttempt = 0;

    const wedgedFetch = async (url: URL): Promise<Response> => {
      if (url.pathname.endsWith("/manifest.json")) {
        return new Response(new Uint8Array(manifestBytes), { status: 200 });
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(sig, { status: 200 });
      }
      packageAttempt += 1;
      if (packageAttempt === 1) {
        let sentFirst = false;
        const wedgedStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(new Uint8Array(payload.subarray(0, 8)));
              return;
            }
            firstChunkDelivered();
          },
          cancel() {
            cancelCalled = true;
            // Intentionally never settles to simulate a wedged underlying transport stream.
            return new Promise<void>(() => {});
          },
        });
        return new Response(wedgedStream, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        });
      }
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    };

    const run = await setup(
      {
        fetch: wedgedFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      { streamCancelTimeoutMs: 40 },
      { updateChannel: "daily" },
    );

    try {
      const checkA = run.updater.check();
      await gotFirstChunk;
      expect(run.updater.state().kind).toBe("downloading");

      // Switch channel while download A's reader.cancel() returns a never-settling Promise.
      run.host.ctx.config.update({ updateChannel: "stable" });
      run.updater.onUpdatePreferencesChanged({
        resetPending: true,
        recheck: false,
      });
      const checkB = run.updater.check();

      // Both retired download A and subsequent check B MUST settle promptly within the bounded cancel timeout.
      const startedAt = Date.now();
      await Promise.all([checkA, checkB]);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(cancelCalled).toBe(true);
      expect(packageAttempt).toBe(2);
      expect(run.updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
    } finally {
      await run.host.stop("quit");
    }
  });

  it("bounds never-settling body/reader cancel on oversized manifest and 404/error responses so subsequent checks proceed", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const validManifest = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.1.0",
        packages: {},
      }),
    );
    const validSig = sign(null, validManifest, privateKey).toString("base64");

    type Mode =
      | "oversized-header"
      | "oversized-stream"
      | "404"
      | "500"
      | "valid";
    let mode: Mode = "oversized-header";
    let wedgedCancels = 0;

    const makeWedgedStream = (chunks: Uint8Array[] = []) => {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index < chunks.length) {
            controller.enqueue(chunks[index++]!);
          }
          // Leave stream open so body.cancel() / reader.cancel() always invokes cancel().
        },
        cancel() {
          wedgedCancels += 1;
          return new Promise<void>(() => {});
        },
      });
    };

    const wedgedMetaFetch = async (url: URL): Promise<Response> => {
      if (url.pathname.endsWith("/manifest.json")) {
        if (mode === "oversized-header") {
          return new Response(makeWedgedStream(), {
            status: 200,
            headers: { "content-length": String(5 * 1024 * 1024) },
          });
        }
        if (mode === "oversized-stream") {
          return new Response(
            makeWedgedStream([
              new Uint8Array(600 * 1024),
              new Uint8Array(600 * 1024),
            ]),
            { status: 200 },
          );
        }
        if (mode === "404") {
          return new Response(makeWedgedStream(), { status: 404 });
        }
        if (mode === "500") {
          return new Response(makeWedgedStream(), { status: 500 });
        }
        return new Response(new Uint8Array(validManifest), { status: 200 });
      }
      if (url.pathname.endsWith("/manifest.json.sig")) {
        return new Response(validSig, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const run = await setup(
      {
        fetch: wedgedMetaFetch as unknown as typeof globalThis.fetch,
        files: {},
        requested: [],
        publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      { streamCancelTimeoutMs: 40 },
    );

    try {
      // 1. Oversized declared content-length with wedged body.cancel()
      const t1 = Date.now();
      await run.updater.check();
      expect(Date.now() - t1).toBeLessThan(2_000);
      expect(run.updater.state().kind).toBe("failed");

      // 2. Oversized streamed chunks with wedged reader.cancel()
      mode = "oversized-stream";
      const t2 = Date.now();
      await run.updater.check();
      expect(Date.now() - t2).toBeLessThan(2_000);
      expect(run.updater.state().kind).toBe("failed");

      // 3. 404 manifest response with wedged body.cancel()
      mode = "404";
      const t3 = Date.now();
      await run.updater.check();
      expect(Date.now() - t3).toBeLessThan(2_000);
      expect(run.updater.state()).toEqual({ kind: "idle" });

      // 4. Non-OK 500 manifest response with wedged body.cancel()
      mode = "500";
      const t4 = Date.now();
      await run.updater.check();
      expect(Date.now() - t4).toBeLessThan(2_000);
      expect(run.updater.state().kind).toBe("failed");

      // 5. Subsequent normal check runs cleanly after all wedged cancels
      mode = "valid";
      const t5 = Date.now();
      await run.updater.check();
      expect(Date.now() - t5).toBeLessThan(2_000);
      expect(run.updater.state()).toEqual({ kind: "idle" });
      expect(wedgedCancels).toBe(4);
    } finally {
      await run.host.stop("quit");
    }
  });

  it("detects versioned and flat Windows setup installs in updateInstallFor", () => {
    const root = "C:\\Users\\alice\\AppData\\Local\\Programs\\LingerX";
    const uninstaller = `${root}\\Uninstall LingerX.exe`;
    const exists = (file: string) =>
      file.toLowerCase() === uninstaller.toLowerCase();

    expect(
      updateInstallFor("win32", `${root}\\app-0.2.9\\LingerX.exe`, exists),
    ).toEqual({
      kind: "windows-setup",
      installDir: root,
      layout: "versioned",
      versionDir: `${root}\\app-0.2.9`,
    });
    expect(updateInstallFor("win32", `${root}\\LingerX.exe`, exists)).toEqual({
      kind: "windows-setup",
      installDir: root,
      layout: "flat",
    });
  });

  it("promotes an in-flight background poll to download when download() is called with autoDownloadUpdates disabled", async () => {
    const feed = release("0.18.0", { channel: "stable" });
    let manifestCalls = 0;
    const enteredPoll = createDeferred<void>();
    const releasePoll = createDeferred<void>();

    const { updater, host } = await setup(
      feed,
      {
        fetch: async (url) => {
          if (url.pathname.endsWith("/manifest.json")) {
            manifestCalls += 1;
            if (manifestCalls === 2) {
              enteredPoll.resolve();
              await releasePoll.promise;
            }
          }
          return feed.fetch(url);
        },
      },
      { autoDownloadUpdates: false },
    );
    try {
      await updater.check();
      expect(updater.state()).toEqual({
        kind: "available",
        version: "0.18.0",
        url: `${RELEASES}/tag/v0.18.0`,
        downloadPending: true,
        packageSize: PACKAGE.length,
      });

      const pollPromise = updater.check({ background: true });
      await enteredPoll.promise;
      expect(updater.state()).toMatchObject({
        kind: "available",
        version: "0.18.0",
        downloadPending: true,
      });

      // Explicit user download joins the in-flight background poll, switches
      // to checking immediately, and downloads in the same pass without
      // requiring a redundant manifest fetch.
      const downloadPromise = updater.download();
      expect(updater.state()).toEqual({ kind: "checking" });
      releasePoll.resolve();

      await Promise.all([pollPromise, downloadPromise]);
      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      expect(manifestCalls).toBe(2);
      expect(feed.requested).toContain(
        `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
      );
    } finally {
      await host.stop("quit");
    }
  });

  it("honors download() invoked synchronously from announce() while autoDownloadUpdates is false without duplicate fetches or downloads", async () => {
    const feed = release("0.18.0", { channel: "stable" });
    let triggeredDownload: Promise<void> | undefined;

    const { updater, host } = await setup(
      feed,
      {
        announce: (state) => {
          if (
            state.kind === "available" &&
            state.downloadPending &&
            !triggeredDownload
          ) {
            triggeredDownload = updater.download();
          }
        },
      },
      { autoDownloadUpdates: false },
    );
    try {
      await updater.check({ background: true });
      expect(triggeredDownload).toBeDefined();
      await triggeredDownload;
      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      expect(
        feed.requested.filter((u) => u.endsWith("/manifest.json")),
      ).toHaveLength(1);
      expect(
        feed.requested.filter((u) => u.endsWith("/manifest.json.sig")),
      ).toHaveLength(1);
      expect(feed.requested.filter((u) => u.endsWith(".app.tar.gz"))).toEqual([
        `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
      ]);
      expect(feed.requested).toHaveLength(3);
    } finally {
      await host.stop("quit");
    }
  });

  it("promotes synchronous re-entrant download() via update.changed and applyVerifiedShell() without duplicate fetches or downloads", async () => {
    // Subcase 1: bus update.changed listener calls download() synchronously.
    const feed1 = release("0.18.0", { channel: "stable" });
    let triggeredFromBus: Promise<void> | undefined;
    const run1 = await setup(feed1, {}, { autoDownloadUpdates: false });
    const off1 = run1.host.ctx.bus.on("update.changed", (kind) => {
      const st = run1.updater.state();
      if (
        kind === "available" &&
        st.kind === "available" &&
        st.downloadPending &&
        !triggeredFromBus
      ) {
        triggeredFromBus = run1.updater.download();
      }
    });
    try {
      await run1.updater.check({ background: true });
      expect(triggeredFromBus).toBeDefined();
      await triggeredFromBus;
      expect(run1.updater.state()).toEqual({
        kind: "ready",
        version: "0.18.0",
      });
      expect(
        feed1.requested.filter((u) => u.endsWith("/manifest.json")),
      ).toHaveLength(1);
      expect(
        feed1.requested.filter((u) => u.endsWith("/manifest.json.sig")),
      ).toHaveLength(1);
      expect(
        feed1.requested.filter((u) => u.endsWith(".app.tar.gz")),
      ).toHaveLength(1);
    } finally {
      off1();
      await run1.host.stop("quit");
    }

    // Subcase 2: applyVerifiedShell() announce() synchronously calls download().
    const feed2 = release("0.18.0", { channel: "stable" });
    let triggeredFromShellAnnounce: Promise<void> | undefined;
    const run2 = await setup(
      feed2,
      {
        announce: (state) => {
          if (
            state.kind === "available" &&
            state.downloadPending &&
            !triggeredFromShellAnnounce
          ) {
            triggeredFromShellAnnounce = run2.updater.download();
          }
        },
      },
      { autoDownloadUpdates: false },
    );
    try {
      await run2.updater.applyVerifiedShell(
        {
          version: "0.18.0",
          packages: {
            "darwin-arm64": {
              file: "LingerX-0.18.0-macos-arm64.app.tar.gz",
              url: `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
              sha256: createHash("sha256").update(PACKAGE).digest("hex"),
              size: PACKAGE.length,
            },
          },
        },
        { background: true },
      );
      expect(triggeredFromShellAnnounce).toBeDefined();
      await triggeredFromShellAnnounce;
      expect(run2.updater.state()).toEqual({
        kind: "ready",
        version: "0.18.0",
      });
      expect(feed2.requested).toEqual([
        `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      await run2.host.stop("quit");
    }

    // Subcase 3: announce() calls download() then immediately resets pending
    // -> aborts cleanly with zero package download.
    const feed3 = release("0.18.0", { channel: "stable" });
    let triggeredThenReset: Promise<void> | undefined;
    const run3 = await setup(
      feed3,
      {
        announce: (state) => {
          if (
            state.kind === "available" &&
            state.downloadPending &&
            !triggeredThenReset
          ) {
            triggeredThenReset = run3.updater.download();
            run3.updater.onUpdatePreferencesChanged({ resetPending: true });
          }
        },
      },
      { autoDownloadUpdates: false },
    );
    try {
      await run3.updater.check({ background: true });
      expect(triggeredThenReset).toBeDefined();
      await triggeredThenReset;
      expect(run3.updater.state()).toEqual({ kind: "idle" });
      expect(feed3.requested.some((u) => u.endsWith(".app.tar.gz"))).toBe(
        false,
      );
    } finally {
      await run3.host.stop("quit");
    }
  });

  it("surfaces failure and respects cancelDownload/resetPending when download() joins a background poll", async () => {
    const feed = release("0.18.0", { channel: "stable" });
    let manifestCalls = 0;
    const enteredPoll2 = createDeferred<void>();
    const releasePoll2 = createDeferred<void>();
    const enteredPoll3 = createDeferred<void>();
    const releasePoll3 = createDeferred<void>();
    const enteredPoll4 = createDeferred<void>();
    const releasePoll4 = createDeferred<void>();
    const enteredPoll5 = createDeferred<void>();
    const releasePoll5 = createDeferred<void>();
    const enteredRecheck6 = createDeferred<void>();

    const { updater, host } = await setup(
      feed,
      {
        fetch: async (url) => {
          if (url.pathname.endsWith("/manifest.json")) {
            manifestCalls += 1;
            if (manifestCalls === 2) {
              enteredPoll2.resolve();
              await releasePoll2.promise;
              throw new Error("manifest offline");
            }
            if (manifestCalls === 3) {
              enteredPoll3.resolve();
              await releasePoll3.promise;
            }
            if (manifestCalls === 4) {
              enteredPoll4.resolve();
              await releasePoll4.promise;
            }
            if (manifestCalls === 5) {
              enteredPoll5.resolve();
              await releasePoll5.promise;
            }
            if (manifestCalls === 6) {
              enteredRecheck6.resolve();
            }
          }
          return feed.fetch(url);
        },
      },
      { autoDownloadUpdates: false },
    );
    try {
      await updater.check();
      expect(updater.state()).toMatchObject({
        kind: "available",
        version: "0.18.0",
        downloadPending: true,
      });

      // Subcase 1: Network failure during promoted background poll must surface
      // visibly as a failed state rather than staying silently swallowed.
      const failPoll = updater.check({ background: true });
      await enteredPoll2.promise;
      const failDownload = updater.download();
      releasePoll2.resolve();
      await Promise.all([failPoll, failDownload]);
      expect(updater.state()).toMatchObject({
        kind: "failed",
        phase: "check",
      });

      // Subcase 2: cancelDownload() after download() joined a background poll
      // cancels cleanly and does not trigger any package download.
      const cancelPoll = updater.check({ background: true });
      await enteredPoll3.promise;
      const cancelDownloadPromise = updater.download();
      expect(updater.state()).toEqual({ kind: "checking" });
      const cancelOp = updater.cancelDownload();
      releasePoll3.resolve();
      await Promise.all([cancelPoll, cancelDownloadPromise, cancelOp]);
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(feed.requested.some((u) => u.endsWith(".app.tar.gz"))).toBe(false);

      // Subcase 3a: onUpdatePreferencesChanged({ resetPending: true }) after
      // download() joined a background poll increments sourceGeneration, resets
      // immediately to idle, aborts the promoted poll cleanly, and triggers
      // zero package downloads.
      const genBeforeReset = updater.sourceGeneration();
      const resetPoll = updater.check({ background: true });
      await enteredPoll4.promise;
      const resetDownloadPromise = updater.download();
      expect(updater.state()).toEqual({ kind: "checking" });
      updater.onUpdatePreferencesChanged({ resetPending: true });
      expect(updater.sourceGeneration()).toBe(genBeforeReset + 1);
      expect(updater.state()).toEqual({ kind: "idle" });
      releasePoll4.resolve();
      await Promise.all([resetPoll, resetDownloadPromise]);
      expect(updater.state()).toEqual({ kind: "idle" });
      expect(feed.requested.some((u) => u.endsWith(".app.tar.gz"))).toBe(false);

      // Subcase 3b: onUpdatePreferencesChanged({ resetPending: true, recheck: true })
      // aborts the promoted poll and starts a fresh check that must NOT inherit
      // the previous check's forceDownload flag while autoDownloadUpdates is false.
      const genBeforeRecheck = updater.sourceGeneration();
      const resetRecheckPoll = updater.check({ background: true });
      await enteredPoll5.promise;
      const resetRecheckDownload = updater.download();
      expect(updater.state()).toEqual({ kind: "checking" });
      updater.onUpdatePreferencesChanged({ resetPending: true, recheck: true });
      expect(updater.sourceGeneration()).toBe(genBeforeRecheck + 1);
      releasePoll5.resolve();
      await Promise.all([resetRecheckPoll, resetRecheckDownload]);
      await enteredRecheck6.promise;
      await waitFor(() => updater.state().kind === "available");
      expect(updater.state()).toEqual({
        kind: "available",
        version: "0.18.0",
        url: `${RELEASES}/tag/v0.18.0`,
        downloadPending: true,
        packageSize: PACKAGE.length,
      });
      expect(feed.requested.some((u) => u.endsWith(".app.tar.gz"))).toBe(false);
    } finally {
      await host.stop("quit");
    }
  });

  it("promotes an in-flight delegated background applyVerifiedShell() when download() is called with autoDownloadUpdates disabled", async () => {
    const feed = release("0.18.0", { channel: "stable" });
    const enteredAccess = createDeferred<void>();
    const releaseAccess = createDeferred<void>();
    const origAccess = fsPromises.access;

    const { updater, host } = await setup(
      feed,
      {},
      { autoDownloadUpdates: false },
    );
    const accessSpy = vi
      .spyOn(fsPromises, "access")
      .mockImplementationOnce(async (...args) => {
        enteredAccess.resolve();
        await releaseAccess.promise;
        return origAccess(...args);
      });
    try {
      const delegatedPromise = updater.applyVerifiedShell(
        {
          version: "0.18.0",
          packages: {
            "darwin-arm64": {
              file: "LingerX-0.18.0-macos-arm64.app.tar.gz",
              url: `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
              sha256: createHash("sha256").update(PACKAGE).digest("hex"),
              size: PACKAGE.length,
            },
          },
        },
        { background: true },
      );
      await enteredAccess.promise;

      const downloadPromise = updater.download();
      releaseAccess.resolve();
      await Promise.all([delegatedPromise, downloadPromise]);

      expect(updater.state()).toEqual({ kind: "ready", version: "0.18.0" });
      expect(feed.requested).toEqual([
        `${RELEASES}/download/v0.18.0/LingerX-0.18.0-macos-arm64.app.tar.gz`,
      ]);
    } finally {
      accessSpy.mockRestore();
      await host.stop("quit");
    }
  });
});

const expectFail = (
  mod: UpdaterModule,
  error: unknown,
  phase: "check" | "download" | "install",
) => {
  const state = mod.state();
  expect(state).toMatchObject(
    phase === "check"
      ? { kind: "failed", error, phase }
      : { kind: "failed", error, phase, version: "0.17.0" },
  );
  if (state.kind === "failed") {
    expect(["network", "verification", "http", "unknown"]).toContain(
      state.errorKind,
    );
  }
};

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out");
};
