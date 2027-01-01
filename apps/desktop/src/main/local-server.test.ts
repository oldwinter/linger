import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";

import { requestUrlText } from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";

import {
  LOCAL_INSTANCE,
  LOCAL_STEPS,
  LOCATION_FREE_BYTES,
  LocalServerModule,
  MIN_MACOS,
  checkLocation,
  computerNotOnline,
  formatInstallJobFailure,
  freeDiskBytes,
  hasNativePostgres,
  InstallerApi,
  installLocation,
  RUNTIME_LOOKUP_HINT_MS,
  RUNTIME_LOOKUP_LIMIT_MS,
} from "./local-server.js";
import { tarCommand } from "@linger/local-installation/archive";
import {
  atomicPrivate,
  composeProject,
  privateDirectory,
} from "@linger/local-installation/instance";
import {
  fixtureNode,
  silentLog,
  stubModule,
  tempDirectory,
  testHost,
  waitForInstaller,
} from "./test-support.js";

// These tests unpack source archives with real tar and run the installer stub
// in real subprocesses, which can exceed 1s under CI load on any host (and
// take longer on Windows).
import {
  isWindowsHost,
  fakeClock,
  restoreActiveFakeClock,
  restoreSpyIfCurrent,
  sourceArchive,
  DONE,
  installerApi,
  APP_VERSION,
  server,
  fixture,
  installerArgs,
  inspectArgs,
  withCheckout,
  checkout,
  macCheckout,
} from "./local-server.test.helpers.js";

vi.setConfig({ testTimeout: isWindowsHost ? 20_000 : 15_000 });

afterEach(() => {
  // A timeout can leave a test waiting on a deferred promise. Restore spies
  // and fake timers before retries capture them as originals. Late finally
  // blocks must only restore their own spies and clocks, never those of a
  // new attempt.
  vi.restoreAllMocks();
  restoreActiveFakeClock();
});

describe("LocalServerModule", () => {
  it("is offered only where native source mode runs", () => {
    const { module } = fixture({
      platform: "win32",
      arch: "arm64",
      checkout: "/src",
    });
    expect(module.status()).toMatchObject({
      available: false,
      phase: "idle",
    });
    expect(fixture({ checkout: "/src" }).module.status().available).toBe(true);
    expect(
      fixture({
        platform: "win32",
        arch: "x64",
        checkout: "/src",
      }).module.status().available,
    ).toBe(true);
    // Without the source package or a checkout there is nothing to install.
    expect(fixture().module.status().available).toBe(false);
  });

  it("offers Native only with PostgreSQL for this computer", async () => {
    const directory = tempDirectory();
    const write = (value: unknown) =>
      writeFileSync(
        path.join(directory, "distribution.json"),
        JSON.stringify(value),
      );
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(false);
    write({ platform: "linux", arch: "x64", nativeSources: [] });
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(false);
    write({
      platform: "linux",
      arch: "x64",
      nativeSources: [{ target: "linux-x64" }],
    });
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(true);
    // A distribution for another computer does not count.
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(false);
    // A developer's own sources replace the distribution's.
    expect(
      hasNativePostgres(directory, "linux-x64", {
        LINGER_NATIVE_DEPENDENCIES_JSON: "[]",
      }),
    ).toBe(false);
    expect(
      hasNativePostgres(directory, "win32-x64", {
        LINGER_NATIVE_DEPENDENCIES_JSON: '[{"target":"win32-x64"}]',
      }),
    ).toBe(true);
    // Windows gets Native as soon as its distribution pins PostgreSQL.
    write({
      platform: "win32",
      arch: "x64",
      nativeSources: [{ target: "win32-x64" }],
    });
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(true);
    // The Windows build bundles it beside the installer; it must be there.
    const bundled = { target: "win32-x64", file: "native/postgres.tar.gz" };
    write({ platform: "win32", arch: "x64", nativeSources: [bundled] });
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(false);
    mkdirSync(path.join(directory, "native"));
    writeFileSync(path.join(directory, bundled.file), "archive");
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(true);
    expect(fixture(withCheckout, {}, checkout).module.status().available).toBe(
      true,
    );
  });

  it("is not offered where the build has no PostgreSQL for this computer", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      writeFileSync(
        path.join(path.dirname(home), "installer", "distribution.json"),
        JSON.stringify({ platform: "linux", arch: "x64", nativeSources: [] }),
      );
    });
    await f.host.start();
    expect(f.module.status().available).toBe(false);
    await expect(f.module.begin()).rejects.toThrow(/not supported/);
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });

  it("refuses an older macOS before it runs the installer", async () => {
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "darwin",
        arch: "arm64",
        macosVersion: () => "13.2",
      }),
      {},
      macCheckout,
    );
    await f.host.start();
    expect(f.module.status().available).toBe(true);
    await expect(f.module.begin()).rejects.toThrow(
      "LingerX needs macOS 14.0 or later. This Mac runs macOS 13.2. Update macOS in System Settings > General > Software Update, then try again.",
    );
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      step: "prepare",
    });
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
    // From the minimum on, the installer runs.
    const current = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "darwin",
        arch: "arm64",
        macosVersion: () => "14.0",
      }),
      {},
      macCheckout,
    );
    await current.host.start();
    await current.module.begin().catch(() => undefined);
    expect(existsSync(path.join(current.home, "installer", "args.json"))).toBe(
      true,
    );
    await current.host.stop("quit");
    // macOS refuses to open the app on an older system too.
    const packaging = readFileSync(
      path.join(import.meta.dirname, "../../packaging/mac/package.py"),
      "utf8",
    );
    expect(packaging).toContain(`MINIMUM_MACOS = "${MIN_MACOS}"`);
    expect(packaging).toContain("LSMinimumSystemVersion=MINIMUM_MACOS");
    const buildDaemon = readFileSync(
      path.join(import.meta.dirname, "../../scripts/build-daemon.mjs"),
      "utf8",
    );
    expect(buildDaemon).toMatch(
      new RegExp(
        `<key>LSMinimumSystemVersion</key>\\s*<string>${MIN_MACOS.replace(".", "\\.")}</string>`,
      ),
    );
  });

  it("uses the runtime returned by the completed install without another lookup", async () => {
    const runtime = {
      setupChoice: "pi",
      environment: { LINGER_PI_PATH: "/managed/pi" },
    };
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      runtime,
    });
    const lookup = vi.spyOn(InstallerApi.prototype, "runtime");
    try {
      const f = fixture(withCheckout, {}, checkout, api);
      await f.host.start();
      await f.module.begin();
      expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
        runtime.environment,
      );
      expect(lookup).not.toHaveBeenCalled();
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(InstallerApi.prototype, "runtime", lookup);
    }
  });

  it("installs from the pinned source, signs in and connects this computer", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrlText(input);
      if (url === "https://github.com/linger.tar.gz")
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/linger.tar.gz" },
        });
      return new Response(archive.bytes);
    });
    const f = fixture({
      sourceArchive: {
        url: "https://github.com/linger.tar.gz",
        sha256: archive.sha256,
      },
      fetch: fetcher,
    });
    await f.host.start();
    const progress: number[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      progress.push(f.module.status().progress),
    );
    await f.module.begin();
    // The source comes over the network, so downloading shows as a step;
    // the runtime is signed in already, so signing in does not.
    expect(f.module.status().steps).toEqual(
      LOCAL_STEPS.filter((step) => step !== "signin"),
    );
    expect(f.module.status().signIn).toBeUndefined();
    expect(f.api.runtime.logins).toEqual([]);
    // The Computer daemon runs the runtime the installer set up.
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
      f.api.runtime.environment,
    );

    const args = installerArgs(f.home);
    const repo = args[args.indexOf("--source-repo") + 1]!;
    expect(repo.startsWith(path.join(f.home, "desktop", "source"))).toBe(true);
    expect(readFileSync(path.join(repo, "scripts/source-native.mjs"))).toEqual(
      Buffer.alloc(0),
    );
    expect(args).toEqual(
      expect.arrayContaining(["--external-computer", "--no-open"]),
    );
    expect(args[args.indexOf("--instance") + 1]).toBe(LOCAL_INSTANCE);
    expect(f.api.created).toEqual([
      {
        instance: LOCAL_INSTANCE,
        setupChoice: "pi",
      },
    ]);
    expect(f.signIn).toHaveBeenCalledWith(
      server("http://localhost:3000"),
      "owner@linger.local",
      "pw",
    );
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      undefined,
      { reason: "local_ready" },
    );
    expect(f.enroll).toHaveBeenCalled();
    expect(f.api.shutdowns).toBe(1);
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      progress: 1,
      origin: "http://localhost:3000",
    });
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await f.host.stop("quit");
  });

  it("asks for the runtime sign-in when there is none and goes on once signed in", async () => {
    // The desktop connects the Computer itself, so the job succeeds and
    // only its runtime stage waits for the sign-in.
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "codex",
      origin: "http://localhost:3000",
      stages: [
        { id: "runtime", state: "waiting_user" },
        { id: "computer", state: "skipped" },
      ],
    });
    const requests = vi.spyOn(api, "handle");
    const lookups = () =>
      requests.mock.calls.filter(([url]) => url.pathname.endsWith("/runtime"));
    api.runtime.setupChoice = "codex";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async () => {});
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() => expect(f.module.status().step).toBe("signin"));
    expect(lookups()).toHaveLength(0);
    expect(f.module.status()).toMatchObject({
      phase: "installing",
      message: "Sign in to Codex",
      signIn: { runtime: "codex", state: "required" },
    });
    expect(f.module.status().steps).toContain("signin");
    expect(f.enroll).not.toHaveBeenCalled();

    // The runtime's own login runs in the installer. On Linux, Codex's
    // browser login leaves its page to this app, which opens it once.
    const oauth =
      "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=x";
    api.runtime.login = { state: "waiting_user", url: oauth };
    await f.module.startSignIn();
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE, method: "browser" },
    ]);
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "waiting_user",
      url: oauth,
    });
    await waitForInstaller(() => expect(openExternal).toHaveBeenCalledTimes(1));
    expect(openExternal).toHaveBeenCalledWith(oauth);

    // A code for another device instead; its page opens too.
    api.runtime.login = {
      state: "waiting_user",
      url: "https://auth.openai.com/codex/device",
      deviceCode: "ABCD-1234",
    };
    await f.module.startSignIn(undefined, true);
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "waiting_user",
      url: "https://auth.openai.com/codex/device",
      deviceCode: "ABCD-1234",
    });
    await waitForInstaller(() => expect(openExternal).toHaveBeenCalledTimes(2));
    expect(openExternal).toHaveBeenLastCalledWith(
      "https://auth.openai.com/codex/device",
    );

    // Claude Code's page shows a code to paste back.
    await f.module.startSignIn("pasted-code");
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE, method: "browser" },
      { instance: LOCAL_INSTANCE, method: "device" },
      { instance: LOCAL_INSTANCE, code: "pasted-code" },
    ]);

    // Signing in finishes in the browser; the next check sees it.
    api.runtime.login = { state: "ready" };
    await done;
    expect(lookups()).toHaveLength(1);
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      signIn: { runtime: "codex", state: "signed_in" },
    });
    expect(f.module.status().steps).toContain("signin");
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(f.enroll).toHaveBeenCalled();
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
      api.runtime.environment,
    );
    await f.host.stop("quit");
  });

  it("leaves the browser to the runtime, and cancels and retries its login", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      stages: [{ id: "runtime", state: "waiting_user" }],
    });
    api.runtime.setupChoice = "claude";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async () => {});
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "claude",
        state: "required",
      }),
    );

    // Claude Code opens the browser on its own callback page; the link it
    // prints is the paste-code fallback, so nothing opens it here.
    const fallback = {
      state: "waiting_user" as const,
      url: "https://claude.com/cai/oauth/authorize?state=x",
      acceptsCode: true,
    };
    api.runtime.login = fallback;
    await f.module.startSignIn();
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      ...fallback,
    });
    expect(openExternal).not.toHaveBeenCalled();
    // "Open browser again" opens it on request.
    await f.module.openSignInPage();
    expect(openExternal).toHaveBeenCalledWith(fallback.url);

    await f.module.cancelSignIn();
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE },
      "cancel",
    ]);
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      state: "required",
    });

    // The login ends without a sign-in: the failure stays until a retry.
    api.runtime.login = {
      state: "failed",
      message: "Sign-in was not completed.",
    };
    await f.module.startSignIn();
    api.runtime.login = { state: "idle" };
    await delay(30);
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      state: "failed",
      message: "Sign-in was not completed.",
    });

    api.runtime.login = fallback;
    await f.module.startSignIn();
    expect(f.module.status().signIn?.state).toBe("waiting_user");
    api.runtime.login = { state: "ready" };
    await done;
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      signIn: { runtime: "claude", state: "signed_in" },
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    await f.host.stop("quit");
  });

  it("auto-opens daemon-captured Antigravity OAuth URLs and formats the label in post-install sign-in", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      stages: [{ id: "runtime", state: "waiting_user" }],
    });
    api.runtime.setupChoice = "antigravity";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async () => {});
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status()).toMatchObject({
        step: "signin",
        message: "Sign in to Antigravity",
        signIn: { runtime: "antigravity", state: "required" },
      }),
    );

    const authUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=xyz";
    api.runtime.login = {
      state: "waiting_user",
      url: authUrl,
      acceptsCode: true,
      browserCaptured: true,
    };
    await f.module.startSignIn();
    await waitForInstaller(() => expect(openExternal).toHaveBeenCalledTimes(1));
    expect(openExternal).toHaveBeenCalledWith(authUrl);
    expect(f.module.status()).toMatchObject({
      message: "Sign in to Antigravity",
      signIn: {
        runtime: "antigravity",
        state: "waiting_user",
        url: authUrl,
        acceptsCode: true,
      },
    });

    api.runtime.login = { state: "ready" };
    await done;
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("says when no browser opens, and why a sign-in ended", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      stages: [{ id: "runtime", state: "waiting_user" }],
    });
    api.runtime.setupChoice = "codex";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async (_url: string): Promise<void> => {
      throw new Error("xdg-open exited with 3");
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn?.state).toBe("required"),
    );
    const login = {
      state: "waiting_user" as const,
      url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=x",
    };
    api.runtime.login = login;
    await f.module.startSignIn();
    // No browser opened: the step says so, and the next checks keep it.
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "codex",
        ...login,
        browserFailed: true,
      }),
    );
    await delay(30);
    expect(f.module.status().signIn?.browserFailed).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(1);
    // Opening it by hand works now.
    openExternal.mockResolvedValueOnce(undefined);
    await f.module.openSignInPage();
    expect(f.module.status().signIn).toEqual({ runtime: "codex", ...login });

    // The installer says why it ended; the step keeps the reason.
    api.runtime.login = {
      state: "failed",
      reason: "timed_out",
      message: "Sign-in timed out. Retry or sign in later.",
    };
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "codex",
        state: "failed",
        reason: "timed_out",
        message: "Sign-in timed out. Retry or sign in later.",
      }),
    );
    api.runtime.login = { state: "idle" };
    await delay(30);
    expect(f.module.status().signIn?.reason).toBe("timed_out");

    api.runtime.login = { state: "ready" };
    await done;
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "signed_in",
    });
    await f.host.stop("quit");
  });

  it("retries sign-in polling on transient 504 and TimeoutError responses without aborting installation", async () => {
    const api = installerApi();
    api.runtime.setupChoice = "codex";
    api.runtime.login = { state: "idle" };
    let pollCount = 0;
    const baseHandle = api.handle;
    const flakyApi: typeof api = {
      ...api,
      handle: async (url, init) => {
        if (url.pathname === "/api/runtime-login" && init?.method === "GET") {
          pollCount += 1;
          if (pollCount === 1) {
            return Response.json(
              {
                code: "RUNTIME_LOGIN_TIMEOUT",
                message:
                  "Checking the AI runtime sign-in status timed out. Retry shortly.",
              },
              { status: 504 },
            );
          }
          if (pollCount === 2) {
            throw new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            );
          }
          if (pollCount === 3) {
            throw Object.assign(new Error("headers timeout"), {
              code: "UND_ERR_HEADERS_TIMEOUT",
            });
          }
          api.runtime.login = { state: "ready" };
        }
        return baseHandle(url, init);
      },
    };
    const f = fixture(
      (home) => ({ ...withCheckout(home), signInPollMs: 5 }),
      {},
      checkout,
      flakyApi,
    );
    const warn = vi.spyOn(f.host.ctx.log, "warn");
    try {
      await f.host.start();
      await f.module.begin();
      expect(pollCount).toBeGreaterThanOrEqual(4);
      expect(f.module.status().phase).toBe("ready");
      expect(warn).toHaveBeenCalledWith(
        "local_server.runtime_login_poll_failed",
        expect.objectContaining({
          runtime: "codex",
          status: 504,
          code: "RUNTIME_LOGIN_TIMEOUT",
        }),
      );
      expect(warn).toHaveBeenCalledWith(
        "local_server.runtime_login_poll_failed",
        expect.objectContaining({
          runtime: "codex",
        }),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(f.host.ctx.log, "warn", warn);
    }
  });

  it("names the runtime Auto chose, and installs another one instead", async () => {
    // Auto resolves to the local model, which runs on Pi.
    const api = installerApi();
    api.runtime.setupChoice = "local-models";
    api.runtime.login = {
      state: "failed",
      message: "Native browser sign-in is unavailable for this runtime.",
    };
    const f = fixture(
      (home) => ({ ...withCheckout(home), signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "pi",
        state: "failed",
        message: "Native browser sign-in is unavailable for this runtime.",
      }),
    );
    expect(f.module.status().message).toBe("Sign in to Pi");

    api.runtime.setupChoice = "codex";
    api.runtime.environment = { LINGER_CODEX_PATH: "/opt/codex/codex" };
    api.runtime.login = { state: "ready" };
    f.module.switchRuntime("codex");
    await done;
    expect(f.api.created).toEqual([
      { instance: LOCAL_INSTANCE, setupChoice: "pi" },
      { instance: LOCAL_INSTANCE, setupChoice: "codex" },
    ]);
    expect(f.module.status().phase).toBe("ready");
    // Signed in already, so the step went away with the old runtime.
    expect(f.module.status().signIn).toBeUndefined();
    expect(f.module.status().steps).not.toContain("signin");
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual({
      LINGER_CODEX_PATH: "/opt/codex/codex",
    });
    expect(f.host.ctx.config.get().preferredRuntime).toBe("codex");
    await f.host.stop("quit");
  });

  it("unpacks the published dependency store into the source, or goes on without it", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const store = path.join(root, "deps", "pnpm-store", "v11");
    mkdirSync(store, { recursive: true });
    writeFileSync(path.join(store, "index"), "packages");
    const bundleFile = path.join(root, "deps.tar.gz");
    execFileSync(tarCommand(), [
      "-czf",
      bundleFile,
      "-C",
      path.join(root, "deps"),
      "pnpm-store",
    ]);
    const bundle = readFileSync(bundleFile);
    for (const available of [true, false]) {
      const fetcher = vi.fn(async (input: string | URL | Request) =>
        requestUrlText(input).endsWith("/deps.tar.gz")
          ? available
            ? new Response(bundle)
            : new Response("missing", { status: 404 })
          : new Response(archive.bytes),
      );
      const f = fixture({
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        sourceDependencies: {
          url: "https://cdn.example/deps.tar.gz",
          sha256: createHash("sha256").update(bundle).digest("hex"),
        },
        fetch: fetcher,
      });
      await f.host.start();
      await f.module.begin();
      const args = installerArgs(f.home);
      const repo = args[args.indexOf("--source-repo") + 1]!;
      const index = path.join(repo, ".linger-runtime/pnpm-store/v11/index");
      expect(existsSync(index)).toBe(available);
      if (available) expect(readFileSync(index, "utf8")).toBe("packages");
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("downloads the source package from a mirror when its host fails", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const hosts: string[] = [];
    const f = fixture({
      sourceArchive: {
        url: "https://github.com/linger.tar.gz",
        mirrors: ["https://mirror.example/linger.tar.gz"],
        sha256: archive.sha256,
      },
      fetch: async (input: string | URL | Request) => {
        const url = new URL(requestUrlText(input));
        hosts.push(url.host);
        return url.host === "github.com"
          ? new Response("unavailable", { status: 503 })
          : new Response(archive.bytes);
      },
    });
    await f.host.start();
    await f.module.begin();
    expect(hosts[0]).toBe("github.com");
    expect(hosts.at(-1)).toBe("mirror.example");
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("keeps only the running version's source and then the new one's", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    let during: string[] = [];
    const f = fixture({
      sourceArchive: {
        url: "https://cdn.example/linger.tar.gz",
        sha256: archive.sha256,
      },
      fetch: async () => {
        during = readdirSync(sources);
        return new Response(archive.bytes);
      },
    });
    const sources = path.join(f.home, "desktop", "source");
    for (const old of ["older", "running"])
      mkdirSync(path.join(sources, old, "node_modules"), { recursive: true });
    writeFileSync(
      path.join(f.home, "desktop", "local-server.json"),
      JSON.stringify({
        home: f.home,
        repo: path.join(sources, "running"),
        origin: "http://localhost:3000",
      }),
    );
    await f.host.start();
    await f.module.begin();
    const current = archive.sha256.slice(0, 16);
    // The download comes after the older version is gone.
    expect(during).toEqual(["running"]);
    expect(readdirSync(sources)).toEqual([current]);
    await f.host.stop("quit");
  });

  it("keeps edits in a retired source folder until its marker is removed", async () => {
    const archive = sourceArchive(tempDirectory());
    const f = fixture({
      sourceArchive: {
        url: "https://cdn.example/linger.tar.gz",
        sha256: archive.sha256,
      },
      fetch: async () => new Response(archive.bytes),
    });
    const sources = path.join(f.home, "desktop", "source");
    const marked = path.join(sources, "marked");
    const unmarked = path.join(sources, "unmarked");
    mkdirSync(marked, { recursive: true });
    mkdirSync(unmarked);
    const marker = path.join(marked, ".linger-keep");
    const edit = path.join(marked, "local-edit.txt");
    writeFileSync(marker, "");
    writeFileSync(edit, "local changes");

    await f.host.start();
    try {
      await f.module.begin();
      expect(f.module.status().phase).toBe("ready");
      expect(existsSync(unmarked)).toBe(false);
      expect(readFileSync(edit, "utf8")).toBe("local changes");
      rmSync(marker);
      await f.module.begin();
      expect(f.module.status().phase).toBe("ready");
      expect(existsSync(marked)).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("opens the app once the Another Me and the starter agents are there", async () => {
    const polls = { anotherMe: 0, rooms: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        // The server answers {} until it has created the Another Me.
        return Response.json(
          ++polls.anotherMe < 3 ? {} : { agent_actor_id: "actor_anotherme_1" },
        );
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({
          items: ++polls.rooms < 2 ? [] : [{ name: "Getting Started" }],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
      }),
      {},
      checkout,
    );
    await f.host.start();
    const seen: { step: string; message: string }[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      const { step, message } = f.module.status();
      seen.push({ step, message });
    });
    await f.module.begin();
    expect(seen).toContainEqual({
      step: "agents",
      message: "Preparing your Another Me…",
    });
    expect(polls).toEqual({ anotherMe: 4, rooms: 2 });
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("defers preloadAuthenticated until after awaitAgents finishes and skips it when awaitAgents fails", async () => {
    let releaseRooms!: () => void;
    let roomsReached!: () => void;
    const roomsRequested = new Promise<void>((resolve) => {
      roomsReached = resolve;
    });
    const roomsGate = new Promise<void>((resolve) => {
      releaseRooms = resolve;
    });
    const order: string[] = [];
    const server = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms") {
        roomsReached();
        await roomsGate;
        order.push("awaitAgents");
        return Response.json({ items: [{ name: "Getting Started" }] });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
      }),
      {},
      checkout,
    );
    f.enroll.mockImplementation(async () => {
      order.push("enroll");
    });
    f.preloadAuthenticated.mockImplementation(() => {
      order.push("preloadAuthenticated");
    });
    await f.host.start();
    try {
      const installing = f.module.begin();
      await roomsRequested;
      // Enrollment finished and awaitAgents is actively polling, but the
      // hidden window must not preload before agents and starter rooms exist.
      expect(f.enroll).toHaveBeenCalledOnce();
      expect(f.preloadAuthenticated).not.toHaveBeenCalled();

      releaseRooms();
      await installing;

      expect(f.module.status().phase).toBe("ready");
      expect(f.preloadAuthenticated).toHaveBeenCalledExactlyOnceWith(
        "http://localhost:3000",
      );
      expect(order).toEqual(["enroll", "awaitAgents", "preloadAuthenticated"]);
    } finally {
      await f.host.stop("quit");
    }

    const failingServer = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({});
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const failed = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: failingServer,
        sessionCookie: async () => "session=s",
        agentsTimeoutMs: 0,
      }),
      {},
      checkout,
    );
    await failed.host.start();
    try {
      await expect(failed.module.begin()).rejects.toThrow();
      expect(failed.preloadAuthenticated).not.toHaveBeenCalled();
    } finally {
      await failed.host.stop("quit");
    }
  });

  it("says what the server is missing when the Another Me never comes", async () => {
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({});
      if (url.pathname === "/v0/tenants/t1/local-computers")
        return Response.json({
          items: [
            {
              computer_id: "cmp_1",
              status: "online",
              workspace_grants: [{ mode: "workspace-write" }],
              runtimes: [
                { type: "claude", status: "not_installed", models: [] },
                { type: "codex", status: "authentication_required" },
              ],
            },
          ],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        agentsTimeoutMs: 0,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow(
      "No signed-in AI runtime is reported by this computer. It found Claude Code: not found on this computer; Codex: not signed in.",
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("surfaces server placement_blocker diagnostics while polling and on timeout", async () => {
    let polls = 0;
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls += 1;
        return Response.json({
          placement_blocker: {
            reason: "no_ready_runtime_with_models",
            computer_id: "cmp_win_1",
            runtimes: [
              {
                type: "codex",
                status: "error",
                model_count: 0,
                message: "node.exe not found",
              },
              {
                type: "pi",
                status: "ready",
                model_count: 0,
              },
            ],
          },
        });
      }
      // Even when /local-computers returns 404, server placement_blocker explains why.
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
        agentsTimeoutMs: 15,
      }),
      { computerId: "cmp_win_1" },
      checkout,
    );
    const messages: string[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      messages.push(f.module.status().message);
    });
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow(
      "No signed-in AI runtime is reported by this computer. It found Codex: check failed (node.exe not found); Pi: signed in but reports no models.",
    );
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(messages).toContain("Waiting for a signed-in AI runtime…");
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("completes setup when placement_blocker clears after the runtime becomes ready", async () => {
    let polls = 0;
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls += 1;
        return Response.json(
          polls < 3
            ? {
                placement_blocker: {
                  reason: "no_ready_runtime_with_models",
                  computer_id: "cmp_win_1",
                  runtimes: [
                    {
                      type: "codex",
                      status: "authentication_required",
                      model_count: 0,
                    },
                  ],
                },
              }
            : { agent_actor_id: "actor_anotherme_1" },
        );
      }
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers")
        return Response.json({
          items: [{ computer_id: "cmp_win_1", status: "online" }],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_win_1" },
      checkout,
    );
    await f.host.start();
    await f.module.begin();
    expect(polls).toBe(3);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("stops waiting immediately when creating the default workspace folder failed", async () => {
    let polls = 0;
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls += 1;
        return Response.json({
          placement_blocker: {
            reason: "no_writable_workspace_grant",
            computer_id: "cmp_1",
          },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    f.defaultGrantFailure.mockReturnValue({
      directory: "/Users/alice/Linger",
      error: "EACCES: permission denied",
    });
    await expect(f.module.begin()).rejects.toThrow(
      "LingerX could not create its default workspace folder (/Users/alice/Linger): EACCES: permission denied. Choose a writable folder in LingerX Settings, then try again.",
    );
    expect(polls).toBe(1);
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("stops waiting once the Computer service cannot start", async () => {
    const polls = { anotherMe: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls.anotherMe += 1;
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const setup = f.module.begin();
    await waitForInstaller(() => expect(polls.anotherMe).toBeGreaterThan(0));
    f.host.ctx.bus.emit(
      "computer.failed",
      "read Computer config: private path grants access to another user (S-1-5-11)",
    );
    await expect(setup).rejects.toThrow(
      "The Computer service on this computer cannot start: read Computer config: private path grants access to another user (S-1-5-11). computer-daemon.log in the logs has details.",
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("stops waiting immediately when the Computer daemon reports an identity conflict", async () => {
    const polls = { anotherMe: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls.anotherMe += 1;
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const setup = f.module.begin();
    await waitForInstaller(() => expect(polls.anotherMe).toBeGreaterThan(0));
    f.host.ctx.bus.emit("computer.connection", "identity_conflict");
    await expect(setup).rejects.toThrow(
      /already connected to another Computer registration/,
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("waits for the enrolled Computer to report online before finishing setup", async () => {
    let computerPolls = 0;
    const server = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers") {
        computerPolls += 1;
        return Response.json({
          items: [
            {
              computer_id: "cmp_1",
              status: computerPolls < 3 ? "offline" : "online",
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const messages: string[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      messages.push(f.module.status().message);
    });
    await f.module.begin();
    expect(computerPolls).toBe(3);
    expect(messages).toContain("Connecting this computer…");
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");

    // On timeout while offline, it reports the Computer is offline instead
    // of claiming Another Me is missing.
    const offlineServer = (async (input: string | URL | Request) => {
      const url = new URL(requestUrlText(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers")
        return Response.json({
          items: [{ computer_id: "cmp_1", status: "offline" }],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const offline = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: offlineServer,
        sessionCookie: async () => "session=s",
        agentsTimeoutMs: 0,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await offline.host.start();
    await expect(offline.module.begin()).rejects.toThrow(
      computerNotOnline({ status: "offline" }),
    );
    await offline.host.stop("quit");
  });

  it("rejects a source package with the wrong digest", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture({
      sourceArchive: {
        url: "https://example.com/linger.tar.gz",
        sha256: "0".repeat(64),
      },
      fetch: async () => new Response(archive.bytes),
    });
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow();
    // The failure stays on the step it happened in.
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      step: "download",
    });
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it("installs from the source package bundled in the app", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const bundled = (sha256: string) =>
      new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        freeBytes: 1,
        sourceArchive: { file: "source/linger.tar.gz", sha256 },
        signIn: f.signIn,
      });
    const damaged = bundled("0".repeat(64));
    await expect(damaged.begin()).rejects.toThrow(
      "The bundled linger.tar.gz is damaged",
    );
    // The installer stops after the source is in place; only the source matters.
    await bundled(archive.sha256)
      .begin()
      .catch(() => undefined);
    const args = installerArgs(f.home);
    const repo = args[args.indexOf("--source-repo") + 1]!;
    expect(existsSync(path.join(repo, "scripts/source-native.mjs"))).toBe(true);
  });

  it("hands Native the TeamHub binaries built from its source package", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const binaries = path.join(
      f.root,
      "installer",
      "native",
      "teamhub-linux-x64",
    );
    mkdirSync(binaries, { recursive: true });
    const manifest = (sourceArchiveSha256: string) =>
      writeFileSync(
        path.join(binaries, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256,
          goVersion: "1.26.5",
          binaries: Object.fromEntries(
            ["teamhub", "migrate", "account"].map((command) => {
              writeFileSync(path.join(binaries, command), command);
              return [
                command,
                {
                  file: command,
                  sha256: createHash("sha256").update(command).digest("hex"),
                  bytes: command.length,
                },
              ];
            }),
          ),
        }),
      );
    const install = async () => {
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        freeBytes: 1,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const args = installerArgs(f.home);
      return path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/prebuilt",
      );
    };
    // Binaries of another source package stay out; Native compiles.
    manifest("0".repeat(64));
    const prebuilt = await install();
    expect(existsSync(prebuilt)).toBe(false);
    manifest(archive.sha256);
    await install();
    expect(readFileSync(path.join(prebuilt, "migrate"), "utf8")).toBe(
      "migrate",
    );
    expect(existsSync(path.join(prebuilt, "manifest.json"))).toBe(true);
  });

  it("unpacks the services built from its source package into the source", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const bundle = path.join(
      f.root,
      "installer",
      "native",
      "runtime-linux-x64",
    );
    const tree = path.join(f.root, "runtime-tree", "runtime");
    mkdirSync(tree, { recursive: true });
    writeFileSync(
      path.join(tree, "files.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archive.sha256,
        files: {},
      }),
    );
    mkdirSync(bundle, { recursive: true });
    writeFileSync(
      path.join(bundle, "runtime.tar.zst"),
      zstdCompressSync(
        execFileSync(tarCommand(), [
          "-cf",
          "-",
          "-C",
          path.dirname(tree),
          "runtime",
        ]),
      ),
    );
    const runtimeSha256 = createHash("sha256")
      .update(readFileSync(path.join(bundle, "runtime.tar.zst")))
      .digest("hex");
    const manifest = (sourceArchiveSha256: string, sha256 = runtimeSha256) =>
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256,
          archive: {
            file: "runtime.tar.zst",
            sha256,
            bytes: statSync(path.join(bundle, "runtime.tar.zst")).size,
          },
        }),
      );
    const install = async (glibcVersion = "2.35") => {
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        freeBytes: 1,
        glibcVersion,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const args = installerArgs(f.home);
      return path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/offline",
      );
    };
    // Services of another source package, or a damaged archive, stay out;
    // Native installs the source's packages instead.
    manifest("0".repeat(64));
    const offline = await install();
    expect(existsSync(offline)).toBe(false);
    manifest(archive.sha256, "0".repeat(64));
    await install();
    expect(existsSync(offline)).toBe(false);
    manifest(archive.sha256);
    // Their native packages need glibc 2.35, like the PostgreSQL build.
    await install("2.31");
    expect(existsSync(offline)).toBe(false);
    await install();
    expect(
      JSON.parse(readFileSync(path.join(offline, "files.json"), "utf8")),
    ).toMatchObject({
      target: "linux-x64",
      sourceArchiveSha256: archive.sha256,
    });
    // The installer checks an unpacked runtime by size, not by hashing it.
    expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
    // It unpacks in place, with no folder to rename after.
    expect(existsSync(`${offline}.partial`)).toBe(false);
    // An unpacking that stopped partway has no record and is done again.
    rmSync(path.join(offline, "verified.json"));
    writeFileSync(path.join(offline, "leftover"), "");
    await install();
    expect(existsSync(path.join(offline, "leftover"))).toBe(false);
    expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
  });

  it("fails explicitly instead of falling back to source builds for a minimal 8-file offline skeleton", async () => {
    const f = fixture();
    const skeletonRoot = path.join(f.root, "skeleton-tree", "linger-1.0.0");
    mkdirSync(path.join(skeletonRoot, "apps", "teamhub"), { recursive: true });
    mkdirSync(path.join(skeletonRoot, "scripts"), { recursive: true });
    writeFileSync(path.join(skeletonRoot, ".env.example"), "");
    writeFileSync(
      path.join(skeletonRoot, "apps", "teamhub", "go.mod"),
      "module example.com/teamhub\n",
    );
    writeFileSync(
      path.join(skeletonRoot, "package.json"),
      JSON.stringify({ name: "linger" }),
    );
    writeFileSync(
      path.join(skeletonRoot, "scripts", "env-inventory.json"),
      JSON.stringify({ variables: [] }),
    );
    writeFileSync(path.join(skeletonRoot, "scripts", "local-defaults.env"), "");
    writeFileSync(
      path.join(skeletonRoot, "scripts", "replace-process.mjs"),
      "",
    );
    writeFileSync(path.join(skeletonRoot, "scripts", "source-native.mjs"), "");
    writeFileSync(path.join(skeletonRoot, "scripts", "with-local-env.mjs"), "");

    const archiveFile = path.join(f.root, "skeleton-linger.tar.gz");
    execFileSync(tarCommand(), [
      "-czf",
      archiveFile,
      "-C",
      path.join(f.root, "skeleton-tree"),
      "linger-1.0.0",
    ]);
    const archiveBytes = readFileSync(archiveFile);
    const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

    mkdirSync(path.join(f.root, "installer", "source"), { recursive: true });
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archiveBytes,
    );

    const runtimeBundle = path.join(
      f.root,
      "installer",
      "native",
      "runtime-linux-x64",
    );
    const runtimeTree = path.join(f.root, "skeleton-runtime-tree", "runtime");
    mkdirSync(runtimeTree, { recursive: true });
    writeFileSync(
      path.join(runtimeTree, "files.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archiveSha,
        files: {},
      }),
    );
    mkdirSync(runtimeBundle, { recursive: true });
    writeFileSync(
      path.join(runtimeBundle, "runtime.tar.zst"),
      zstdCompressSync(
        execFileSync(tarCommand(), [
          "-cf",
          "-",
          "-C",
          path.dirname(runtimeTree),
          "runtime",
        ]),
      ),
    );
    const runtimeSha = createHash("sha256")
      .update(readFileSync(path.join(runtimeBundle, "runtime.tar.zst")))
      .digest("hex");
    const writeRuntimeManifest = (sha256 = runtimeSha) =>
      writeFileSync(
        path.join(runtimeBundle, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: archiveSha,
          archive: { file: "runtime.tar.zst", sha256, bytes: 1 },
        }),
      );

    const runInstall = (glibcVersion = "2.35") =>
      new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        freeBytes: 1,
        glibcVersion,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archiveSha },
        signIn: f.signIn,
      }).begin();

    // 1. Linux glibc older than 2.35 fails explicitly instead of skipping silently.
    writeRuntimeManifest();
    await expect(runInstall("2.31")).rejects.toThrow(
      "Linger requires Linux with glibc 2.35 or later (detected 2.31) because this release uses prebuilt offline services.",
    );

    // 2. Damaged offline runtime archive fails explicitly instead of falling back.
    writeRuntimeManifest("0".repeat(64));
    await expect(runInstall("2.35")).rejects.toThrow(
      /The bundled offline Linger services could not be unpacked or verified \(.*\)\. Reinstall Linger to restore them\./,
    );

    // 3. Damaged TeamHub binaries fail explicitly instead of falling back to Go compilation.
    const teamhubBundle = path.join(
      f.root,
      "installer",
      "native",
      "teamhub-linux-x64",
    );
    mkdirSync(teamhubBundle, { recursive: true });
    writeFileSync(
      path.join(teamhubBundle, "manifest.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: "0".repeat(64),
        goVersion: "1.26.5",
        binaries: {},
      }),
    );
    await expect(runInstall("2.35")).rejects.toThrow(
      /The bundled TeamHub binaries could not be verified \(.*\)\. Reinstall Linger to restore them\./,
    );
  });

  it(
    "copies the services and Node.js a Mac build bundles as folders",
    async () => {
      const node = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(node(home), { recursive: true, force: true }),
      );
      const installer = path.join(f.root, "installer");
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(path.join(bundle, "runtime", "web"), { recursive: true });
      mkdirSync(path.join(bundle, "node", "bin"), { recursive: true });
      const files = JSON.stringify({
        target: "darwin-arm64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archive.sha256,
        files: {},
      });
      writeFileSync(path.join(bundle, "runtime", "files.json"), files);
      writeFileSync(path.join(bundle, "runtime", "web", "static-host.mjs"), "");
      // The signed binary; here the Node.js running the tests.
      fixtureNode(path.join(bundle, "node", "bin", "node"));
      const sha256 = (data: string | Buffer) =>
        createHash("sha256").update(data).digest("hex");
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: archive.sha256,
          layout: "directory",
          directory: { file: "runtime/files.json", sha256: sha256(files) },
          node: {
            version: NODE_RUNTIME_VERSION,
            file: "node/bin/node",
            sha256: sha256(readFileSync(process.execPath)),
          },
        }),
      );
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        freeBytes: 1,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      expect(sha256(readFileSync(path.join(node(f.home), "bin", "node")))).toBe(
        sha256(readFileSync(process.execPath)),
      );
      const args = installerArgs(f.home);
      const offline = path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/offline",
      );
      expect(readFileSync(path.join(offline, "files.json"), "utf8")).toBe(
        files,
      );
      expect(existsSync(path.join(offline, "web", "static-host.mjs"))).toBe(
        true,
      );
      expect(existsSync(`${offline}.partial`)).toBe(false);
    },
    isWindowsHost ? 40_000 : 15_000,
  );

  it("reuses the shared Computer tools Node.js on Windows and macOS without network downloads", async () => {
    const sha256 = (data: string | Buffer) =>
      createHash("sha256").update(data).digest("hex");

    // Windows: copies resources/runtime/bin/node.exe into <home>/desktop/node/v<version>/node.exe.
    {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(f.root, "resources");
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(path.join(installer, "installer.js"), "process.exit(0);\n");
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node.exe");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      const nodeBytes = Buffer.from("MZ-fake-windows-node-binary");
      writeFileSync(sharedNode, nodeBytes);

      const bundle = path.join(installer, "native", "runtime-win32-x64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "win32-x64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "archive",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node.exe",
            sha256: sha256(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      const fetchMock = vi.fn(async () => {
        throw new Error("unexpected network download");
      }) as unknown as typeof fetch;

      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        bundledNodePath: sharedNode,
        platform: "win32",
        arch: "x64",
        freeBytes: 1,
        checkPrivateLocation: async () => {},
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
        fetch: fetchMock,
      })
        .begin()
        .catch(() => undefined);

      const copied = path.join(nodeDir(f.home), "node.exe");
      expect(existsSync(copied)).toBe(true);
      expect(readFileSync(copied)).toEqual(nodeBytes);
      expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    }

    // macOS: resolves fallback <resources>/runtime/bin/node when bundledNodePath is omitted.
    {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(
        f.root,
        "Linger.app",
        "Contents",
        "Resources",
      );
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(
        path.join(installer, "installer.js"),
        readFileSync(path.join(f.root, "installer", "installer.js")),
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      fixtureNode(sharedNode);
      const nodeBytes = readFileSync(sharedNode);

      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "directory",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node",
            sha256: sha256(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      const fetchedUrls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        fetchedUrls.push(requestUrlText(input));
        throw new Error("unexpected network download");
      }) as unknown as typeof fetch;

      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        freeBytes: 1,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
        fetch: fetchMock,
      })
        .begin()
        .catch(() => undefined);

      const copied = path.join(nodeDir(f.home), "bin", "node");
      expect(existsSync(copied)).toBe(true);
      expect(sha256(readFileSync(copied))).toBe(sha256(nodeBytes));
      expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
      expect(fetchedUrls.some((url) => url.includes("node-v"))).toBe(false);
    }
  });

  it("falls back to downloading Node.js when the shared binary is missing or fails checksum", async () => {
    for (const mode of ["missing", "tampered"] as const) {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const warn = vi.spyOn(silentLog, "warn");
      try {
        const f = fixture({}, {}, (home) =>
          rmSync(nodeDir(home), { recursive: true, force: true }),
        );
        const installer = path.join(f.root, "installer");
        writeFileSync(
          path.join(installer, "distribution.json"),
          JSON.stringify({
            platform: "win32",
            arch: "x64",
            nativeSources: [{ target: "win32-x64" }],
          }),
        );
        const sharedNode = path.join(f.root, "shared", "node.exe");
        if (mode === "tampered") {
          mkdirSync(path.dirname(sharedNode), { recursive: true });
          writeFileSync(sharedNode, "corrupted-bytes");
        }
        const bundle = path.join(installer, "native", "runtime-win32-x64");
        mkdirSync(bundle, { recursive: true });
        writeFileSync(
          path.join(bundle, "manifest.json"),
          JSON.stringify({
            target: "win32-x64",
            sourceArchiveSha256: "a".repeat(64),
            layout: "archive",
            node: {
              version: NODE_RUNTIME_VERSION,
              shared: true,
              binary: "runtime/bin/node.exe",
              sha256: "f".repeat(64),
              bytes: 123,
            },
          }),
        );
        const fetchedUrls: string[] = [];
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
          fetchedUrls.push(requestUrlText(input));
          return new Response("missing", { status: 404 });
        }) as unknown as typeof fetch;

        const archive = sourceArchive(f.root);
        mkdirSync(path.join(installer, "source"));
        writeFileSync(
          path.join(installer, "source", "linger.tar.gz"),
          archive.bytes,
        );

        const module = new LocalServerModule({
          home: f.home,
          version: APP_VERSION,
          installerDirectory: installer,
          bundledNodePath: sharedNode,
          platform: "win32",
          arch: "x64",
          freeBytes: 1,
          checkPrivateLocation: async () => {},
          sourceArchive: {
            file: "source/linger.tar.gz",
            sha256: archive.sha256,
          },
          signIn: f.signIn,
          fetch: fetchMock,
        });
        const host = testHost([
          stubModule("WindowManager"),
          stubModule("Enrollment"),
          module,
        ]);
        await host.start();
        await expect(module.begin()).rejects.toThrow();
        await host.stop("quit");

        expect(fetchedUrls.some((url) => url.includes("node-v"))).toBe(true);
        expect(existsSync(path.join(nodeDir(f.home), "node.exe"))).toBe(false);
        expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          mode === "missing"
            ? "local_server.shared_node_missing"
            : "local_server.shared_node_failed",
          expect.any(Object),
        );
      } finally {
        restoreSpyIfCurrent(silentLog, "warn", warn);
      }
    }
  });

  it("checks once whether this computer can serve a local model", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const f = fixture({ checkout: "/src" });
      // The app's own Node runs the check; the Node runtime is not needed.
      rmSync(path.join(f.home, "desktop", "node"), {
        recursive: true,
        force: true,
      });
      await f.host.start();
      expect(f.module.status().localModels).toEqual({ state: "unchecked" });
      f.module.inspect();
      expect(f.module.status().localModels).toEqual({ state: "checking" });
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({
          state: "checked",
          eligible: true,
          memoryBytes: 64 * 1024 ** 3,
          diskFreeBytes: 200 * 1024 ** 3,
          gpu: "RTX 4090",
          model: {
            name: "qwen3-8b",
            downloadBytes: 6 * 1024 ** 3,
            diskBytes: 1024 ** 2,
            memoryBytes: 12 * 1024 ** 3,
          },
          recommendation: "local-models",
        }),
      );
      expect(inspectArgs(f.home)).toEqual([
        "--home",
        f.home,
        "--inspect",
        "--inspect-target",
        f.home,
      ]);
      // How long the check took, as the installer reported it.
      expect(info).toHaveBeenCalledWith("local_server.inspect_log", {
        line: "Checked this computer in 1.5s.",
      });
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("reports a failed check with its cause instead of a crash", async () => {
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    try {
      const f = fixture({ checkout: "/src" }, {}, (home) => {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "check-fails"), "");
      });
      await f.host.start();
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({ state: "unavailable" }),
      );
      expect(warn).toHaveBeenCalledWith(
        "local_server.inspect_failed",
        expect.objectContaining({
          error: "The installer could not check this computer",
        }),
      );
      expect(info).toHaveBeenCalledWith("local_server.inspect_log", {
        line: "The check failed: Unsupported or changed Codex provider configuration",
      });
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      restoreSpyIfCurrent(silentLog, "warn", warn);
    }
  });

  it("counts the localmodels tool download while checking", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "tool-download"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toEqual({
        state: "checking",
        download: { completed: 5, total: 10 },
      }),
    );
    writeFileSync(path.join(f.home, "tool-ready"), "");
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        recommendation: "local-models",
      }),
    );
  });

  it("does not recommend a local model it cannot name", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "unnamed-model"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("recommendation");
  });

  it("reports a computer too small for a local model", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const f = fixture({ checkout: "/src" }, {}, (home) => {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "small-computer"), "");
      });
      await f.host.start();
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: false,
          reasons: [{ code: "facts-unavailable" }],
          recommendation: "codex",
        }),
      );
      expect(f.module.status().localModels).not.toHaveProperty("model");
      // The page gets the code only; the tool's words go to the log.
      expect(JSON.stringify(f.module.status())).not.toContain("nvidia-smi");
      expect(info).toHaveBeenCalledWith(
        "local_server.inspected",
        expect.objectContaining({
          eligible: false,
          reasons: ["facts-unavailable: nvidia-smi was not found"],
        }),
      );
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("passes the resolved login-shell environment only to setup inspection and keeps it out of BYOK, setup server, and resume", async () => {
    const daemonPath = "/app/resources/computer/linger-computer-daemon";
    const shellOnlyEnv = {
      ...(process.env as Record<string, string>),
      PATH: `/custom/nvm/bin${path.delimiter}/usr/bin${path.delimiter}/bin`,
      ANTHROPIC_BASE_URL: "https://shell-profile.example",
      XAI_API_KEY: "shell-xai-secret",
      NODE_OPTIONS: "--max-old-space-size=9999",
      PGHOST: "shell-pg.invalid",
    };

    // 1. --inspect receives inspectEnv + LINGER_COMPUTER_DAEMON;
    //    --check-byok and setup server receive only process.env + LINGER_COMPUTER_DAEMON.
    const installFixture = fixture(
      (home) => ({
        ...withCheckout(home),
        daemonExecutable: daemonPath,
        inspectEnv: Promise.resolve(shellOnlyEnv),
      }),
      {},
      checkout,
      installerApi(),
    );
    await installFixture.host.start();
    installFixture.module.inspect();
    await waitForInstaller(() =>
      expect(installFixture.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
      }),
    );
    const seenInspect = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "runtime", "inspect-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenInspect.PATH).toContain("/custom/nvm/bin");
    expect(seenInspect.ANTHROPIC_BASE_URL).toBe(
      "https://shell-profile.example",
    );
    expect(seenInspect.LINGER_COMPUTER_DAEMON).toBe(daemonPath);

    await installFixture.module.checkByok({
      runtime: "codex",
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/responses",
      apiKey: "test-key",
      modelId: "m",
      protocol: "openai-responses",
    });
    const seenByok = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "installer", "byok-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenByok.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenByok.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenByok.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenByok.PGHOST).not.toBe("shell-pg.invalid");
    expect(seenByok.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    // A failed check keeps its code for the page's short line.
    await installFixture.module.checkByok({
      runtime: "codex",
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/responses",
      modelId: "unreachable",
      protocol: "openai-responses",
    });
    expect(installFixture.module.status().byokCheck).toEqual({
      state: "failed",
      code: "BYOK_UNREACHABLE",
      message: "Could not reach https://byok.example/v1/responses (URLError).",
    });

    await installFixture.module.begin();
    const seenServer = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "installer", "server-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenServer.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenServer.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenServer.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenServer.PGHOST).not.toBe("shell-pg.invalid");

    // 2. --check-byok resolves OS system proxy against input.baseUrl.
    const resolvedProxyUrls: string[] = [];
    const proxyFixture = fixture(
      (home) => ({
        ...withCheckout(home),
        daemonExecutable: daemonPath,
        resolveProxy: async (url) => {
          resolvedProxyUrls.push(url);
          return url.startsWith("http://127.0.0.1")
            ? "DIRECT"
            : "PROXY 127.0.0.1:7890";
        },
      }),
      {},
      checkout,
      installerApi(),
    );
    await proxyFixture.host.start();
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    try {
      await proxyFixture.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        apiKey: "test-key",
        modelId: "m",
        protocol: "openai-chat",
      });
      const remoteByokEnv = JSON.parse(
        readFileSync(
          path.join(proxyFixture.home, "installer", "byok-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(remoteByokEnv.LINGER_SYSTEM_HTTPS_PROXY).toBe(
        "http://127.0.0.1:7890",
      );

      await proxyFixture.module.checkByok({
        runtime: "pi",
        baseUrl: "http://127.0.0.1:11434",
        path: "/v1",
        endpoint: "/chat/completions",
        modelId: "m",
        protocol: "openai-chat",
      });
      const localByokEnv = JSON.parse(
        readFileSync(
          path.join(proxyFixture.home, "installer", "byok-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(localByokEnv.LINGER_SYSTEM_HTTPS_PROXY).toBeUndefined();
      expect(resolvedProxyUrls).toEqual([
        "https://byok.example/",
        "http://127.0.0.1:11434/",
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(seenServer.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    await installFixture.host.stop("quit");

    // 2. --resume receives only process.env + LINGER_COMPUTER_DAEMON, never inspectEnv.
    const resumeFixture = fixture(
      {
        daemonExecutable: daemonPath,
        inspectEnv: Promise.resolve(shellOnlyEnv),
      },
      {
        serverUrl: "http://localhost:3000",
        computerId: "cmp_1",
      },
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({ repo: "/source", origin: "http://localhost:3000" }),
        );
      },
    );
    await resumeFixture.host.start();
    await waitForInstaller(() =>
      expect(resumeFixture.module.status().phase).toBe("ready"),
    );
    const seenResume = JSON.parse(
      readFileSync(
        path.join(resumeFixture.home, "installer", "resume-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenResume.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenResume.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenResume.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenResume.PGHOST).not.toBe("shell-pg.invalid");
    expect(seenResume.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    await resumeFixture.host.stop("quit");
  });

  it("re-resolves dynamic V2 daemonExecutable on every setup inspection", async () => {
    let activeDaemon = "/app/resources/computer/linger-computer-daemon";
    const f = fixture({
      checkout: "/src",
      daemonExecutable: async () => activeDaemon,
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
      }),
    );
    const first = JSON.parse(
      readFileSync(path.join(f.home, "runtime", "inspect-env.json"), "utf8"),
    ) as { LINGER_COMPUTER_DAEMON?: string };
    expect(first.LINGER_COMPUTER_DAEMON).toBe(
      "/app/resources/computer/linger-computer-daemon",
    );

    // Simulate a V2 backend hot-reload promoting a newer daemon binary.
    activeDaemon =
      "/home/user/.linger/store/backend/backend-abc123/computer-daemon/linger-computer-daemon";
    f.module.recheck();
    await waitForInstaller(() => {
      const updated = JSON.parse(
        readFileSync(path.join(f.home, "runtime", "inspect-env.json"), "utf8"),
      ) as { LINGER_COMPUTER_DAEMON?: string };
      expect(updated.LINGER_COMPUTER_DAEMON).toBe(activeDaemon);
    });
  });
  it("forwards validated CUDA driver versions without leaking tool prose", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const f = fixture({ checkout: "/src" }, {}, (home) => {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "old-driver"), "");
      });
      await f.host.start();
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: false,
          reasons: [
            {
              code: "cuda-driver-update-required",
              detectedCudaVersion: "12.1",
              requiredCudaVersion: "12.4",
              driverVersion: "535.98",
            },
            {
              code: "cuda-driver-version-unknown",
              requiredCudaVersion: "12.4",
            },
          ],
          recommendation: "codex",
        }),
      );
      const serialized = JSON.stringify(f.module.status());
      expect(serialized).not.toContain("invalid prose");
      expect(serialized).not.toContain("Driver 535.98 supports CUDA 12.1");
      expect(info).toHaveBeenCalledWith(
        "local_server.inspected",
        expect.objectContaining({
          eligible: false,
          reasons: [
            "cuda-driver-update-required: Driver 535.98 supports CUDA 12.1; requires CUDA >= 12.4.",
            "cuda-driver-version-unknown: Could not read driver CUDA version.",
          ],
        }),
      );
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("forwards validated gpuVendor on gpu-unsupported without leaking tool prose", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "amd-gpu"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        reasons: [
          { code: "gpu-unsupported", gpuVendor: "amd" },
          { code: "gpu-unsupported" },
        ],
        recommendation: "codex",
      }),
    );
    const serialized = JSON.stringify(f.module.status());
    expect(serialized).not.toContain("invalid-vendor-prose");
    expect(serialized).not.toContain("AMD Radeon RX 7800 XT");
  });

  it("holds a local model that needs free memory until a check finds it", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const f = fixture({ checkout: "/src" }, {}, (home) => {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "low-memory"), "");
      });
      await f.host.start();
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: false,
          blockedNow: true,
          freeMemory: {
            ramAvailableBytes: 2899102924,
            ramRequiredBytes: 13689304433,
          },
          model: { name: "qwen3-8b" },
          reasons: [
            {
              code: "free-memory-required",
              freeBytes: 2899102924,
              requiredBytes: 13689304433,
            },
          ],
          recommendation: "codex",
        }),
      );
      expect(info).toHaveBeenCalledWith(
        "local_server.inspected",
        expect.objectContaining({ eligible: false, blocked_now: true }),
      );
      // The person closed other programs and checks again.
      rmSync(path.join(f.home, "low-memory"));
      f.module.recheck();
      expect(f.module.status().localModels).toEqual({ state: "checking" });
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
          model: { name: "qwen3-8b" },
          recommendation: "local-models",
        }),
      );
      expect(f.module.status().localModels).not.toHaveProperty("blockedNow");
      expect(f.module.status().localModels).not.toHaveProperty("freeMemory");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
    }
  });

  it("forwards sanitized memory upgrade reasons when a smaller local model fits right now", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "upgrade-ready"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
        model: { name: "spark-x2.6-4b" },
        reasons: [
          {
            code: "free-memory-required",
            freeBytes: 12884901888,
            requiredBytes: 15998753178,
          },
        ],
        recommendation: "local-models",
      }),
    );
    expect(JSON.stringify(f.module.status().localModels)).not.toContain(
      "Close other apps to free RAM",
    );
    await f.host.stop("quit");
  });

  it("marks localModels blockedNow even when plan is null (such as gateway-port-in-use)", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "port-in-use"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        blockedNow: true,
        reasons: [{ code: "gateway-port-in-use" }],
        recommendation: "codex",
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("model");
    await f.host.stop("quit");
  });

  it("forwards blocked-now from setup-plan without duplicating promotion logic", async () => {
    const GIB = 1024 ** 3;
    const fLow = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "low-memory"), "");
      writeFileSync(
        path.join(home, "library-models"),
        JSON.stringify([
          {
            library: "spark-x2.6-4b-q4km:Q4_K_M",
            name: "Spark X2.6 4B (Q4_K_M)",
            displayName: "Spark X2.6 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.8 * GIB),
            memoryBytes: Math.round(4.8 * GIB),
            fits: false,
            needsMemoryBytes: Math.round(6.2 * GIB),
          },
        ]),
      );
    });
    await fLow.host.start();
    fLow.module.inspect();
    await waitForInstaller(() =>
      expect(fLow.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        blockedNow: true,
        recommendation: "codex",
      }),
    );
    await fLow.host.stop("quit");

    const fPort = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "port-in-use"), "");
      writeFileSync(
        path.join(home, "library-models"),
        JSON.stringify([
          {
            library: "spark-x2.6-4b-q4km:Q4_K_M",
            name: "Spark X2.6 4B (Q4_K_M)",
            displayName: "Spark X2.6 4B",
            quant: "Q4_K_M",
            downloadBytes: Math.round(2.8 * GIB),
            memoryBytes: Math.round(4.8 * GIB),
            fits: true,
          },
        ]),
      );
    });
    await fPort.host.start();
    fPort.module.inspect();
    await waitForInstaller(() =>
      expect(fPort.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        blockedNow: true,
        reasons: [{ code: "gateway-port-in-use" }],
        recommendation: "codex",
      }),
    );
    await fPort.host.stop("quit");
  });

  it("approves the deployment of the chosen local model", async () => {
    const api = installerApi([], {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { planId: "a".repeat(64) },
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(withCheckout, {}, checkout, api);
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.created).toEqual([
      expect.objectContaining({
        setupChoice: "local-models",
      }),
    ]);
    expect(f.api.retried).toEqual([{ localModelsApproval: "a".repeat(64) }]);
    expect(f.module.status().phase).toBe("ready");
    // The local model runs on Pi, so the Computer prefers Pi.
    expect(f.host.ctx.config.get().preferredRuntime).toBe("pi");
    await f.host.stop("quit");
  });

  it("waits out a slow runtime lookup, says what it waits on and finishes", async () => {
    const restore = fakeClock();
    try {
      const api = installerApi([], {
        state: "succeeded",
        origin: "http://localhost:3000",
      });
      let finish!: () => void;
      api.runtime.lookup = new Promise((resolve) => {
        finish = resolve;
      });
      const f = fixture(withCheckout, {}, checkout, api);
      // As the desktop's enrollment does once signed in.
      f.enroll.mockImplementation(async () => {
        f.host.ctx.config.update({ computerId: "computer-1" });
      });
      await f.host.start();
      const done = f.module.begin();
      await waitForInstaller(() => expect(api.runtime.asked).toBe(1));
      expect(f.module.status()).toMatchObject({ phase: "installing" });
      expect(f.module.status().waiting).toBeUndefined();
      await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_HINT_MS);
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        waiting: "runtime",
      });
      // The lookup took 104 s on a reporter's Windows computer (#549),
      // past the 60 s the desktop once allowed it (#385).
      await vi.advanceTimersByTimeAsync(104_000 - RUNTIME_LOOKUP_HINT_MS);
      finish();
      await done;
      expect(f.module.status().phase).toBe("ready");
      expect(f.module.status().waiting).toBeUndefined();
      expect(api.runtime.asked).toBe(1);
      expect(f.host.ctx.config.get()).toMatchObject({
        runtimeEnvironment: api.runtime.environment,
        computerId: "computer-1",
      });
      await f.host.stop("quit");
    } finally {
      restore();
    }
  });

  it("names a runtime lookup that never ends, and Try Again picks up its late answer", async () => {
    const restore = fakeClock();
    try {
      const api = installerApi([], {
        state: "succeeded",
        origin: "http://localhost:3000",
      });
      let finish!: () => void;
      api.runtime.lookup = new Promise((resolve) => {
        finish = resolve;
      });
      const f = fixture(withCheckout, {}, checkout, api);
      f.enroll.mockImplementation(async () => {
        f.host.ctx.config.update({ computerId: "computer-1" });
      });
      await f.host.start();
      const first = f.module.begin().catch((error: unknown) => error);
      await waitForInstaller(() => expect(api.runtime.asked).toBe(1));
      await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_LIMIT_MS);
      expect(await first).toMatchObject({ code: "runtime_lookup_timed_out" });
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        failure: "runtime_lookup_timed_out",
      });
      expect(f.module.status().waiting).toBeUndefined();
      expect(f.enroll).not.toHaveBeenCalled();
      expect(f.host.ctx.config.get().computerId).toBeFalsy();
      // The installer's lookup ends after the desktop stopped waiting and
      // keeps its answer; Try Again (or the next launch) gets it at once.
      finish();
      await f.module.begin();
      expect(api.runtime.asked).toBe(2);
      expect(f.module.status()).toMatchObject({ phase: "ready" });
      expect(f.module.status().failure).toBeUndefined();
      expect(f.host.ctx.config.get().computerId).toBe("computer-1");
      await f.host.stop("quit");
    } finally {
      restore();
    }
  });

  it("asks for a new local model plan after a stopped deployment", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      }),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([{ localModelsReplan: true }]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("does not replan on binding-unavailable and reports the structured reason", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorReasons: ["binding-unavailable"],
        message:
          "The upstream tool could not verify the local stack binding: Restore the existing install and try again.",
      }),
    );
    await f.host.start();
    await expect(f.module.begin({ runtime: "local" })).rejects.toThrow(
      "The local model stack couldn't be checked. Try again, or choose another AI runtime. Details: The upstream tool could not verify the local stack binding: Restore the existing install and try again.",
    );
    expect(f.api.retried).toEqual([]);
    await f.host.stop("quit");
  });

  it("reports a repairable setup or verification error without double periods for LOCAL_MODELS_RECOVERY_REQUIRED", () => {
    const formatted = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message:
        "The upstream tool could not verify the local stack binding: Pi's configuration or this computer's state cannot be read safely. Restore the existing install and try again.. Existing resources were preserved.",
    });
    expect(formatted).not.toContain("can't run the local model");
    expect(formatted).toMatch(
      /^The local model service didn't start or couldn't be verified\. Try again, or choose another AI runtime\. Details: /,
    );
    expect(formatted).not.toMatch(/folder permissions|GPU|graphics card/);
    expect(formatted).not.toContain("..");
    expect(formatted).toContain(
      "Restore the existing install and try again. Existing resources were preserved.",
    );

    const withReason = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message: "The upstream tool could not verify the local stack binding.",
      errorReasons: ["binding-unavailable"],
    });
    expect(withReason).toBe(
      "The local model stack couldn't be checked. Try again, or choose another AI runtime. Details: The upstream tool could not verify the local stack binding.",
    );
  });

  it("names the localmodels tool's code and reason when the local model service fails to start", () => {
    const formatted = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "STACK_APPLY_FAILED",
      message:
        "Local model installation or verification did not finish: deployment interrupted: the service may have started. Existing resources were preserved.",
    });
    expect(formatted).toBe(
      "The local model service didn't start or couldn't be verified. Try again, or choose another AI runtime. Details (STACK_APPLY_FAILED): Local model installation or verification did not finish: deployment interrupted: the service may have started. Existing resources were preserved.",
    );
    expect(formatted).not.toMatch(/folder permissions|graphics card/);

    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "STACK_APPLY_FAILED",
      }),
    ).toBe(
      "The local model service didn't start or couldn't be verified. Try again, or choose another AI runtime. Details: STACK_APPLY_FAILED",
    );
  });

  it("blames GPU memory only when the localmodels tool reports it", () => {
    const message =
      "Local model installation or verification did not finish: requires 6.2 GiB VRAM, 3.1 GiB available. Existing resources were preserved.";
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "INSUFFICIENT_VRAM",
        message,
      }),
    ).toBe(
      `The local model service didn't start or couldn't be verified. The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU and try again, or choose another AI runtime. Details (INSUFFICIENT_VRAM): ${message}`,
    );
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
        errorCauseCode: "INSUFFICIENT_VRAM",
        message: "requires 6.2 GiB VRAM, 3.1 GiB available.",
      }),
    ).toBe(
      "The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU and try again, or choose another AI runtime. (requires 6.2 GiB VRAM, 3.1 GiB available.)",
    );
  });

  it("blames GPU memory for the localmodels STACK_VRAM_INSUFFICIENT cause and never folder permissions", () => {
    const message =
      "Local model installation or verification did not finish: The graphics card doesn't have enough free memory to start the local model. Close programs that use the GPU and try again. Existing resources were preserved.";
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "STACK_VRAM_INSUFFICIENT",
        message,
      }),
    ).toBe(
      `The local model service didn't start or couldn't be verified. The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU and try again, or choose another AI runtime. Details (STACK_VRAM_INSUFFICIENT): ${message}`,
    );
    // An unknown cause keeps the generic advice without guessing a reason.
    const unknown = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "STACK_SOMETHING_NEW",
      message: "Applying the local model plan did not finish.",
    });
    expect(unknown).toBe(
      "The local model service didn't start or couldn't be verified. Try again, or choose another AI runtime. Details (STACK_SOMETHING_NEW): Applying the local model plan did not finish.",
    );
    expect(unknown).not.toMatch(/folder permissions|graphics card|GPU/);
  });

  it("says how much GPU memory was free and needed when the installer gives the counts", () => {
    const gpuMemory = {
      freeBytes: 8_268_000_000,
      requiredBytes: 6_442_450_944,
    };
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "STACK_VRAM_INSUFFICIENT",
        errorGpuMemory: gpuMemory,
      }),
    ).toBe(
      "The local model service didn't start or couldn't be verified. The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU and try again, or choose another AI runtime. Details: STACK_VRAM_INSUFFICIENT",
    );
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
        errorCauseCode: "STACK_VRAM_INSUFFICIENT",
        errorGpuMemory: gpuMemory,
      }),
    ).toBe(
      "The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU and try again, or choose another AI runtime.",
    );
    // Counts that are not plain non-negative integers are left out.
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
        errorCauseCode: "STACK_VRAM_INSUFFICIENT",
        errorGpuMemory: { freeBytes: -1, requiredBytes: 6_442_450_944 },
      }),
    ).toBe(
      "The graphics card doesn't have enough free memory for this local model. Close programs that use the GPU and try again, or choose another AI runtime.",
    );
  });

  it("blames GPU memory for a library refusal on a GPU pool, and only with its counts", () => {
    const message =
      "Could not reload local model qwen:Q4_K_M: not enough free memory to load the model.";
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "LOAD_NO_ROOM",
        errorGpuMemory: {
          freeBytes: 8_268_000_000,
          requiredBytes: 6_442_450_944,
        },
        message,
      }),
    ).toBe(
      `The local model service didn't start or couldn't be verified. The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU and try again, or choose another AI runtime. Details (LOAD_NO_ROOM): ${message}`,
    );
    // Without GPU counts (system or unified memory) it keeps the generic advice.
    const generic = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "LOAD_NO_ROOM",
      message,
    });
    expect(generic).toBe(
      `The local model service didn't start or couldn't be verified. Try again, or choose another AI runtime. Details (LOAD_NO_ROOM): ${message}`,
    );
    expect(generic).not.toMatch(/graphics card|GPU/);
    // A download left idle for room carries the counts of the load after it.
    expect(
      formatInstallJobFailure({
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorCauseCode: "NO_ROOM_TO_LOAD",
        errorGpuMemory: {
          freeBytes: 8_268_000_000,
          requiredBytes: 6_442_450_944,
        },
      }),
    ).toBe(
      "The local model service didn't start or couldn't be verified. The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU and try again, or choose another AI runtime. Details: NO_ROOM_TO_LOAD",
    );
  });

  it("asks to free memory only when no local model fits", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
      }),
    );
    await f.host.start();
    await expect(f.module.begin({ runtime: "local" })).rejects.toThrow(
      "Close other programs to free memory",
    );
    await f.host.stop("quit");
  });

  it("reports Hub reachability and disk failures accurately without blaming memory", async () => {
    for (const [causeCode, expected, forbidden] of [
      [
        "HUB_UNREACHABLE",
        "Couldn't reach the model download service",
        "free memory",
      ],
      ["DISK_INSUFFICIENT", "enough free disk space", "free memory"],
      [
        "PORT_PROBE_FAILED",
        "Couldn't check whether the local ports the local model needs are free. Wait a moment and try again.",
        "free memory",
      ],
      [
        "PORTS_IN_USE",
        "Some local ports the local model needs are in use. Close the programs using them and try again.",
        "another AI runtime",
      ],
      [
        "GPU_CONFLICT",
        "Choose another AI runtime and try again.",
        "free memory",
      ],
      [
        "STACK_PLAN_FAILED",
        "Choose another AI runtime and try again.",
        "free memory",
      ],
      ["MEMORY_INSUFFICIENT", "Close other programs to free memory", "disk"],
    ] as const) {
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi([], {
          state: "waiting_user",
          errorCode: "LOCAL_MODELS_UNAVAILABLE",
          errorCauseCode: causeCode,
          message: `upstream cause ${causeCode}`,
        }),
      );
      await f.host.start();
      const failure = f.module.begin({ runtime: "local" });
      await expect(failure).rejects.toThrow(expected);
      await expect(failure).rejects.not.toThrow(forbidden);
      await f.host.stop("quit");
    }
  });

  it("retries the approved plan once on interrupted download instead of blind replanning", async () => {
    const planId = "a".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId },
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          DONE,
        ],
      ),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([
      { localModelsApproval: planId },
      { localModelsApproval: planId },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("stops without blind replanning when retrying the approved plan fails again with STACK_COMPONENT_FAILED", async () => {
    const planId = "a".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId },
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
        ],
      ),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "local" });
    await expect(failure).rejects.toThrow(
      "Local model download or setup was interrupted",
    );
    await expect(failure).rejects.not.toThrow("free memory");
    expect(f.api.retried).toEqual([
      { localModelsApproval: planId },
      { localModelsApproval: planId },
    ]);
    await f.host.stop("quit");
  });

  it("still replans once when an approved plan fails with a non-retryable recovery cause", async () => {
    for (const causeCode of ["STACK_PLAN_CHANGED", "SEARCH_UNAVAILABLE"]) {
      const firstPlan = "a".repeat(64);
      const secondPlan = "b".repeat(64);
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi(
          [],
          [
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
              localModelsPlan: { planId: firstPlan },
            },
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
              errorCauseCode: causeCode,
            },
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
              localModelsPlan: { planId: secondPlan },
            },
            DONE,
          ],
        ),
      );
      await f.host.start();
      await f.module.begin({ runtime: "local" });
      expect(f.api.retried).toEqual([
        { localModelsApproval: firstPlan },
        { localModelsReplan: true },
        { localModelsApproval: secondPlan },
      ]);
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("replans once when STACK_COMPONENT_FAILED arrives without a prior approval in this run", async () => {
    const replannedPlan = "c".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId: replannedPlan },
          },
          DONE,
        ],
      ),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([
      { localModelsReplan: true },
      { localModelsApproval: replannedPlan },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("replans once when the GPU lacks free memory, then names it for the setup page", async () => {
    const firstPlan = "a".repeat(64);
    const secondPlan = "b".repeat(64);
    const vram = {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "STACK_VRAM_INSUFFICIENT",
      errorGpuMemory: {
        freeBytes: 8_268_000_000,
        requiredBytes: 6_442_450_944,
      },
      message:
        "Local model installation or verification did not finish: The graphics card doesn't have enough free memory to start the local model (7.7 GB free, 6.0 GB needed). Close programs that use the GPU and try again. Existing resources were preserved.",
    } as const;
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId: firstPlan },
          },
          vram,
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId: secondPlan },
          },
          vram,
        ],
      ),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "local" });
    await expect(failure).rejects.toMatchObject({
      code: "local_model_gpu_memory",
      message: expect.stringContaining(
        "The graphics card doesn't have enough free memory for this local model (7.7 GB free, 6.0 GB needed).",
      ),
    });
    await expect(failure).rejects.not.toThrow(/folder permissions|interrupted/);
    // Re-applying the same plan at once finds the GPU just as busy; a new
    // plan can fit what is free now.
    expect(f.api.retried).toEqual([
      { localModelsApproval: firstPlan },
      { localModelsReplan: true },
      { localModelsApproval: secondPlan },
    ]);
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      failure: "local_model_gpu_memory",
      gpuMemory: { freeBytes: 8_268_000_000, requiredBytes: 6_442_450_944 },
    });
    await f.host.stop("quit");
  });

  it("keeps a library GPU refusal as the failure when the replan offers the plan that just failed", async () => {
    const planId = "a".repeat(64);
    const vram = {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      errorCauseCode: "LOAD_NO_ROOM",
      errorGpuMemory: {
        freeBytes: 8_268_000_000,
        requiredBytes: 6_442_450_944,
      },
      message:
        "Could not reload local model qwen:Q4_K_M: not enough free memory to load the model.",
    } as const;
    const approval = {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { planId },
      message: "Review the upstream local model plan before installing.",
    } as const;
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], [approval, vram, approval]),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "local" });
    await expect(failure).rejects.toMatchObject({
      code: "local_model_gpu_memory",
      message: expect.stringContaining("(7.7 GB free, 6.0 GB needed)"),
    });
    await expect(failure).rejects.not.toThrow(/Review the upstream/);
    expect(f.api.retried).toEqual([
      { localModelsApproval: planId },
      { localModelsReplan: true },
    ]);
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      failure: "local_model_gpu_memory",
      gpuMemory: vram.errorGpuMemory,
    });
    await f.host.stop("quit");
  });

  it("emits local-server.busy while installing and releases it on both success and failure", async () => {
    const events: boolean[] = [];
    const ok = fixture(withCheckout, {}, checkout, installerApi());
    ok.bus.on("local-server.busy", (busy) => events.push(busy));
    await ok.host.start();
    await ok.module.begin({ runtime: "local" });
    expect(events).toEqual([true, false]);
    await ok.host.stop("quit");

    events.length = 0;
    const failed = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
        errorCauseCode: "HUB_UNREACHABLE",
      }),
    );
    failed.bus.on("local-server.busy", (busy) => events.push(busy));
    await failed.host.start();
    await expect(failed.module.begin({ runtime: "local" })).rejects.toThrow(
      "model download service",
    );
    expect(events).toEqual([true, false]);
    await failed.host.stop("quit");
  });

  it("starts again past an attempt that stopped waiting for the person", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          createdAt: "2026-11-03T00:00:00Z",
          state: "waiting_user",
          errorCode: "LOCAL_MODELS_UNAVAILABLE",
        },
      ]),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    // The stopped attempt is closed first, or the installer hands it back.
    expect(f.api.canceled).toEqual(["job"]);
    expect(f.api.created).toEqual([
      { instance: LOCAL_INSTANCE, setupChoice: "local-models" },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("approves no local model the person did not choose", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
        localModelsPlan: { planId: "a".repeat(64) },
        message: "Review the plan before installing.",
      }),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "pi" });
    await expect(failure).rejects.toThrow("can't run the local model");
    await expect(failure).rejects.not.toThrow("free memory");
    // The installer's own reason follows the advice.
    await expect(failure).rejects.toThrow(
      "Choose another AI runtime and try again. (Review the plan before installing.)",
    );
    expect(f.api.retried).toEqual([]);
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("installs LINGER_CHECKOUT only when it is a Linger source", async () => {
    const f = fixture(withCheckout, {}, (home) =>
      mkdirSync(path.join(home, "src"), { recursive: true }),
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow(/not a Linger checkout/);
    checkout(f.home);
    await f.module.begin({ runtime: "claude" });
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(
      realpathSync(path.join(f.home, "src")),
    );
    expect(f.api.created).toEqual([
      expect.objectContaining({
        setupChoice: "claude",
      }),
    ]);
    expect(f.module.status()).toMatchObject({
      phase: "ready",
    });
    // A checkout downloads nothing.
    expect(f.module.status().steps).not.toContain("download");
    await f.host.stop("quit");
  });

  it("logs the serving installer's timing events at info and other stderr at warn", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      writeFileSync(
        path.join(home, "serve-stderr"),
        `${JSON.stringify({
          event: "installer.runtime_lookup_timings",
          instance: "desktop",
          timings: {
            config: 1,
            runtime: 2,
            localModels: 3,
            tool: 4,
            total: 10,
          },
        })}\nSomething else\n`,
      );
    });
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    try {
      await f.host.start();
      await f.module.begin({ runtime: "claude" });
      await waitForInstaller(() =>
        expect(warn).toHaveBeenCalledWith("local_server.installer_stderr", {
          line: "Something else",
        }),
      );
      expect(info).toHaveBeenCalledWith(
        "local_server.installer_runtime_timings",
        {
          instance: "desktop",
          config_ms: 1,
          runtime_ms: 2,
          local_models_ms: 3,
          tool_ms: 4,
          total_ms: 10,
        },
      );
      expect(warn).not.toHaveBeenCalledWith(
        "local_server.installer_stderr",
        expect.objectContaining({
          line: expect.stringContaining("runtime_lookup_timings"),
        }),
      );
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      restoreSpyIfCurrent(silentLog, "warn", warn);
    }
  });

  it("enrolls this computer again, once, after the installer set the earlier Simplex data aside", async () => {
    const backup = (home: string) =>
      path.join(
        home,
        "instances",
        LOCAL_INSTANCE,
        "simplex-backup-2026-11-17T03-04-05-678Z",
      );
    const prepare = (home: string) => {
      checkout(home);
      mkdirSync(backup(home), { recursive: true });
    };
    const f = fixture(withCheckout, {}, prepare);
    await f.host.start();
    await f.module.begin();
    expect(f.unenroll).toHaveBeenCalledOnce();
    expect(f.unenroll.mock.invocationCallOrder[0]).toBeLessThan(
      f.enroll.mock.invocationCallOrder[0]!,
    );
    expect(f.config().legacyBackup).toBe(backup(f.home));
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      legacyBackup: backup(f.home),
    });
    await f.host.stop("quit");

    // Told about already: the enrollment of the fresh database stays.
    const again = fixture(withCheckout, {}, prepare);
    again.host.ctx.config.update({ legacyBackup: backup(again.home) });
    await again.host.start();
    await again.module.begin();
    expect(again.unenroll).not.toHaveBeenCalled();
    expect(again.enroll).toHaveBeenCalled();
    expect(again.module.status().legacyBackup).toBeUndefined();
    await again.host.stop("quit");
  });

  it("shows no download step when nothing is downloaded", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    const seen: { step: string; progress: number }[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      const { step, progress } = f.module.status();
      seen.push({ step, progress });
    });
    await f.module.begin();
    expect(f.module.status().steps).toEqual([
      "prepare",
      "services",
      "workspace",
      "connect",
      "agents",
    ]);
    expect(seen.map(({ step }) => step)).not.toContain("download");
    // The installer's download stages finish preparing, within its share.
    expect(
      seen.filter(({ step }) => step === "prepare").at(-1)!.progress,
    ).toBeLessThanOrEqual(1 / 5);
    const progress = seen.map(({ progress }) => progress);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    await f.host.stop("quit");
  });

  it("falls back to Codex when the installer cannot inspect this computer", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        undefined,
        Response.json({ message: "invalid" }, { status: 400 }),
      ),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toEqual([
      expect.objectContaining({ setupChoice: "codex" }),
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("moves the bar while native services come up", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, {
        state: "running",
        stage: "services",
        message: "Waiting for native compilation and readiness (2/4 ready).",
        stages: [{ id: "services", state: "running" }],
      }),
    );
    await f.host.start();
    const seen: number[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      seen.push(f.module.status().progress),
    );
    await f.module.begin();
    // Services are the second of five steps without a download; half ready
    // is 1/5 + 0.625/5.
    expect(seen).toContain(0.325);
    await f.host.stop("quit");
  });

  it("shows the local model download the installer counts", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, {
        state: "running",
        stage: "runtime",
        message: "Downloading the local model…",
        stages: [
          {
            id: "runtime",
            state: "running",
            progress: {
              completed: 4,
              total: 10,
              unit: "bytes",
              bytesPerSecond: 2,
              partial: true,
            },
          },
        ],
      }),
    );
    await f.host.start();
    const seen: unknown[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      seen.push(f.module.status().transfer),
    );
    await f.module.begin();
    expect(seen).toContainEqual({
      label: "Downloading the local model…",
      completed: 4,
      total: 10,
      bytesPerSecond: 2,
      partial: true,
    });
    // Done, nothing downloads.
    expect(f.module.status().transfer).toBeUndefined();
    await f.host.stop("quit");
  });

  it("never steps back while the runtime prepares beside the checkout", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, [
        {
          state: "running",
          stage: "runtime",
          stages: [{ id: "runtime", state: "running" }],
        },
        { state: "running", stage: "images" },
      ]),
    );
    await f.host.start();
    const steps: string[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      steps.push(f.module.status().step),
    );
    await f.module.begin();
    // The runtime reports from its own task while dependencies install.
    expect(steps).toContain("services");
    expect(steps.slice(steps.indexOf("services"))).not.toContain("prepare");
    await f.host.stop("quit");
  });

  it("follows the installation already running", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "other",
          instance: "default",
          state: "running",
          createdAt: "2026-11-04T00:00:00Z",
          stages: [],
        },
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          state: "running",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ]),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toEqual([]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it.each([
    ["a subscription runtime", { runtime: "codex" } as const, "codex"],
    // The subscription on a computer whose pick is the local model.
    ["the installer's pick", { runtime: "recommended" } as const, "pi"],
  ])(
    "does not follow the local model download after %s is chosen instead",
    async (_name, plan, setupChoice) => {
      // The person chose the local model, quit part way through its
      // download, and chose again; the installer kept that job running.
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi([
          {
            id: "download",
            instance: LOCAL_INSTANCE,
            setupChoice: "local-models",
            state: "running",
            stage: "runtime",
            message: "Downloading the local model…",
            createdAt: "2026-11-03T00:00:00Z",
            stages: [{ id: "runtime", state: "running" }],
          },
        ]),
      );
      await f.host.start();
      const messages: string[] = [];
      f.host.ctx.bus.on("local-server.changed", () =>
        messages.push(f.module.status().message),
      );
      await f.module.begin(plan);
      expect(f.api.created).toEqual([
        { instance: LOCAL_INSTANCE, setupChoice },
      ]);
      expect(messages).not.toContain("Downloading the local model…");
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    },
  );

  it("installs the local model chosen after a subscription setup", async () => {
    const subscription = {
      id: "old",
      instance: LOCAL_INSTANCE,
      setupChoice: "codex",
      state: "succeeded",
      origin: "http://localhost:3000",
      createdAt: "2026-11-03T00:00:00Z",
      stages: [],
    };
    // Its services still answer, so the same choice would follow it.
    const answering = (home: string) => ({
      ...withCheckout(home),
      fetch: (async () => new Response(null)) as typeof fetch,
    });
    const same = fixture(answering, {}, checkout, installerApi([subscription]));
    await same.host.start();
    await same.module.begin({ runtime: "codex" });
    expect(same.api.created).toEqual([]);
    await same.host.stop("quit");
    for (const state of ["succeeded", "running"]) {
      const f = fixture(
        answering,
        {},
        checkout,
        installerApi(
          [{ ...subscription, state }],
          DONE,
          undefined,
          // The new job stays queued until the running one has stopped,
          // which takes until the end of a step such as starting services.
          state === "running"
            ? [
                { state: "queued" },
                { state: "queued" },
                { state: "queued" },
                { state: "running", stage: "images" },
              ]
            : undefined,
        ),
      );
      await f.host.start();
      await f.module.begin({ runtime: "local" });
      expect(f.api.created).toEqual([
        { instance: LOCAL_INSTANCE, setupChoice: "local-models" },
      ]);
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("installs again when a finished installation's data is gone", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [
          {
            id: "old",
            instance: LOCAL_INSTANCE,
            state: "succeeded",
            origin: "http://localhost:3000",
            createdAt: "2026-11-03T00:00:00Z",
            stages: [],
          },
        ],
        DONE,
        undefined,
        undefined,
        false,
      ),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toHaveLength(1);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("installs again when a finished installation's services are not running", async () => {
    // The app or the computer stopped after the installation finished and
    // before this computer connected; nothing answers at its origin.
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "old",
          instance: LOCAL_INSTANCE,
          state: "succeeded",
          origin: "http://localhost:3000",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ]),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toHaveLength(1);
    expect(f.enroll).toHaveBeenCalledOnce();
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("follows an installation that moved to another origin as the same server", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home,
          repo: path.join(home, "src"),
          origin: "http://localhost:2999",
        }),
      );
    });
    await f.host.start();
    await f.module.begin();
    expect(f.module.status().phase).toBe("ready");
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:2999",
      { reason: "local_ready" },
    );
    expect(f.unenroll).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("saves provider keys in user.env before the installation runs again with them", async () => {
    const finishedJob = {
      id: "old",
      instance: LOCAL_INSTANCE,
      state: "succeeded",
      origin: "http://localhost:3000",
      createdAt: "2026-11-03T00:00:00Z",
      stages: [],
    };
    const f = fixture(withCheckout, {}, checkout, installerApi([finishedJob]));
    await f.host.start();
    expect(f.module.status().keys).toEqual({ composio: false });
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    try {
      await f.module.begin({
        runtime: "claude",
        keys: { composio: "composio-1" },
      });
      // The keys go over stdin, never in the arguments.
      const keysArgs = readFileSync(
        path.join(f.home, "keys-args.json"),
        "utf8",
      );
      expect(JSON.parse(keysArgs)).toEqual([
        "--home",
        f.home,
        "--instance",
        LOCAL_INSTANCE,
        "--user-keys",
      ]);
      expect(
        readFileSync(
          path.join(f.home, "instances", LOCAL_INSTANCE, "user.env"),
          "utf8",
        ),
      ).toBe("COMPOSIO_API_KEY=composio-1\n");
      expect(f.module.status().keys).toEqual({ composio: true });
      // The finished installation does not carry them, so a new one runs.
      expect(f.api.created).toHaveLength(1);
      expect(f.module.status().phase).toBe("ready");
      expect(info).toHaveBeenCalledWith("local_server.keys_saved", {
        saved: ["COMPOSIO_API_KEY"],
      });
      const logged = JSON.stringify([info.mock.calls, warn.mock.calls]);
      expect(logged).not.toContain("composio-1");
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      restoreSpyIfCurrent(silentLog, "warn", warn);
    }

    // Removing the Composio key keeps the voice keys a person put in
    // user.env by hand; without changes the finished
    // installation is followed as before.
    const again = fixture(
      withCheckout,
      {},
      (home) => {
        checkout(home);
        mkdirSync(path.join(home, "instances", LOCAL_INSTANCE), {
          recursive: true,
        });
        writeFileSync(
          path.join(home, "instances", LOCAL_INSTANCE, "user.env"),
          "COMPOSIO_API_KEY=composio-1\nSONIOX_API_KEY=soniox-1\n",
        );
      },
      installerApi([finishedJob]),
    );
    await again.host.start();
    await again.module.begin({
      runtime: "claude",
      keys: { composio: "" },
    });
    expect(again.module.status().keys).toEqual({ composio: false });
    expect(
      readFileSync(
        path.join(again.home, "instances", LOCAL_INSTANCE, "user.env"),
        "utf8",
      ),
    ).toBe("SONIOX_API_KEY=soniox-1\n");
    await again.host.stop("quit");
    // Its services still answer.
    const plain = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: async () => new Response(null),
      }),
      {},
      checkout,
      installerApi([finishedJob]),
    );
    await plain.host.start();
    await plain.module.begin({ runtime: "claude" });
    expect(existsSync(path.join(plain.home, "keys-args.json"))).toBe(false);
    expect(plain.api.created).toEqual([]);
    await plain.host.stop("quit");
  });

  it("stops before installing when the keys cannot be saved", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    await expect(
      f.module.begin({
        runtime: "claude",
        keys: { composio: "bad" },
      }),
    ).rejects.toThrow(
      "Keys could not be saved: COMPOSIO_API_KEY is not a valid key",
    );
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("reports a failed installation", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], { state: "failed", message: "Port 3000 is in use" }),
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow("Port 3000 is in use");
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      message: "Port 3000 is in use",
    });
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("keeps the installer's refusal of a folder with the failure it caused", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    try {
      writeFileSync(path.join(f.home, "start-refused"), "");
      await expect(f.module.begin()).rejects.toThrow(
        "The installer stopped while starting. Installer could not start (WINDOWS_PRIVATE_PATH_UNSAFE): Windows private path validation failed",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        refusal: {
          code: "WINDOWS_PRIVATE_PATH_UNSAFE",
          reason: "UNSAFE_OWNER",
        },
      });
      rmSync(path.join(f.home, "start-refused"));
      await expect(
        f.module.begin({ runtime: "claude", keys: { composio: "refused" } }),
      ).rejects.toThrow("Keys could not be saved");
      expect(f.module.status().refusal).toEqual({
        code: "WINDOWS_PRIVATE_PATH_UNSAFE",
        reason: "UNSAFE_PARENT_ACCESS",
      });
      // Another failure does not carry it on.
      await expect(
        f.module.begin({ runtime: "claude", keys: { composio: "bad" } }),
      ).rejects.toThrow("COMPOSIO_API_KEY is not a valid key");
      expect(f.module.status().phase).toBe("failed");
      expect(f.module.status().refusal).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("pre-checks both the install home and Computer daemon directory on Windows before unpacking", async () => {
    const checked: string[] = [];
    const daemonDir = "C:\\Users\\me\\AppData\\Roaming\\Linger\\computer";
    const winCheckout = (home: string) => {
      checkout(home);
      writeFileSync(
        path.join(path.dirname(home), "installer", "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
    };
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "win32",
        arch: "x64",
        daemonDirectory: daemonDir,
        checkPrivateLocation: async (directory) => {
          checked.push(directory);
          if (directory === daemonDir) {
            throw Object.assign(
              new Error(
                `Windows private path validation failed: ${daemonDir} is inside a folder other accounts on this computer can rename or replace (ancestor: C:\\Users\\me\\AppData\\Roaming, sid: S-1-5-21-1-2-3-1007).`,
              ),
              {
                code: "WINDOWS_PRIVATE_PATH_UNSAFE",
                reason: "UNSAFE_PARENT_ACCESS",
              },
            );
          }
        },
      }),
      {},
      winCheckout,
    );
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(
        `Desktop Computer directory validation failed: Windows private path validation failed: ${daemonDir}`,
      );
      expect(checked).toEqual([f.home, daemonDir]);
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "prepare",
      });
      // Daemon directory refusal must not masquerade as an install-location refusal.
      expect(f.module.status().refusal).toBeUndefined();
      // Installer never launched because preflight stopped in prepare.
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("preserves the Windows private-path refusal and keeps existing sources when home preflight fails", async () => {
    const f = fixture({
      platform: "win32",
      arch: "x64",
      sourceArchive: { file: "source/linger.tar.gz", sha256: "a".repeat(64) },
      daemonDirectory: "C:\\Users\\me\\AppData\\Roaming\\Linger\\computer",
      checkPrivateLocation: async () => {
        throw Object.assign(
          new Error(
            "Windows private path validation failed: home is inside a folder other accounts on this computer can rename or replace (ancestor: C:\\Users\\me, sid: S-1-5-21-1-2-3-1007).",
          ),
          {
            code: "WINDOWS_PRIVATE_PATH_UNSAFE",
            reason: "UNSAFE_PARENT_ACCESS",
          },
        );
      },
    });
    const oldSource = path.join(f.home, "desktop", "source", "old");
    mkdirSync(oldSource, { recursive: true });
    const oldSettings = path.join(oldSource, ".env");
    writeFileSync(oldSettings, "TZ=UTC\n");
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(
        "Windows private path validation failed",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "prepare",
        refusal: {
          code: "WINDOWS_PRIVATE_PATH_UNSAFE",
          reason: "UNSAFE_PARENT_ACCESS",
        },
      });
      expect(readFileSync(oldSettings, "utf8")).toBe("TZ=UTC\n");
      expect(
        existsSync(path.join(f.home, "instances", LOCAL_INSTANCE, "user.env")),
      ).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });
});

describe("LocalServerModule install location", () => {
  it.each(["empty", "missing", "nonempty"])(
    "leaves the %s candidate untouched when selecting, resetting and selecting it again",
    async (kind) => {
      const f = fixture({ checkout: "/src" });
      const picked = path.join(f.root, "data");
      if (kind !== "missing") mkdirSync(picked);
      if (kind === "nonempty")
        writeFileSync(path.join(picked, "notes.txt"), "keep");
      const target = kind === "nonempty" ? path.join(picked, "Linger") : picked;
      await f.host.start();
      try {
        f.module.inspect();
        await waitForInstaller(() =>
          expect(f.module.status().localModels.state).toBe("checked"),
        );
        for (let attempt = 0; attempt < 2; attempt++) {
          await f.module.chooseLocation(picked);
          await waitForInstaller(() =>
            expect(f.module.status().localModels.state).toBe("checked"),
          );
          expect(f.module.status().location.path).toBe(target);
          expect(
            kind === "missing" ? existsSync(picked) : readdirSync(picked),
          ).toEqual(
            kind === "missing" ? false : kind === "empty" ? [] : ["notes.txt"],
          );
          if (kind === "nonempty") expect(existsSync(target)).toBe(false);
          await f.module.chooseLocation(null);
          await waitForInstaller(() =>
            expect(f.module.status().localModels.state).toBe("checked"),
          );
        }
      } finally {
        await f.host.stop("quit");
      }
    },
  );

  it("rechecks a new location and allows manual checks after installation fails", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], { state: "failed", message: "Disk full" }),
    );
    const picked = path.join(f.root, "models");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
      await expect(f.module.begin()).rejects.toThrow("Disk full");
      expect(f.module.status().phase).toBe("failed");
      mkdirSync(path.join(picked, "instances"), { recursive: true });
      writeFileSync(path.join(picked, "small-computer"), "");
      await f.module.chooseLocation(picked);
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: false,
        }),
      );
      expect(inspectArgs(f.home)).toContain(picked);
      rmSync(path.join(picked, "small-computer"));
      f.module.recheck();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("checks the folder selected before the first model check", async () => {
    const f = fixture({ checkout: "/src" });
    const picked = path.join(f.root, "models");
    await f.host.start();
    try {
      await f.module.chooseLocation(picked);
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels.state).toBe("checked"),
      );
      expect(inspectArgs(f.home)).toEqual([
        "--home",
        f.home,
        "--inspect",
        "--inspect-target",
        picked,
      ]);
      expect(existsSync(picked)).toBe(false);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it.each([false, true])(
    "rechecks the selected folder when an earlier check finishes (failed: %s)",
    async (failed) => {
      const f = fixture({ checkout: "/src" });
      const picked = path.join(f.root, "models");
      writeFileSync(path.join(f.home, "tool-download"), "");
      if (failed) writeFileSync(path.join(f.home, "check-fails"), "");
      await f.host.start();
      try {
        f.module.inspect();
        await waitForInstaller(() =>
          expect(inspectArgs(f.home)).toContain("--inspect"),
        );
        await f.module.chooseLocation(picked);
        writeFileSync(path.join(f.home, "tool-ready"), "");
        await waitForInstaller(() =>
          expect(inspectArgs(f.home)).toEqual([
            "--home",
            f.home,
            "--inspect",
            "--inspect-target",
            picked,
          ]),
        );
        await waitForInstaller(() =>
          expect(f.module.status().localModels).toMatchObject({
            state: "checked",
            eligible: true,
          }),
        );
        rmSync(path.join(f.home, "check-fails"), { force: true });
        writeFileSync(path.join(f.home, "small-computer"), "");
        await f.module.chooseLocation(null);
        await waitForInstaller(() =>
          expect(f.module.status().localModels).toMatchObject({
            state: "checked",
            eligible: false,
          }),
        );
      } finally {
        writeFileSync(path.join(f.home, "tool-ready"), "");
        await f.host.stop("quit");
      }
    },
  );

  it("aborts an in-flight inspection without warning when installing into a custom location", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    const f = fixture(withCheckout, {}, checkout);
    const picked = path.join(f.root, "custom-home");
    writeFileSync(path.join(f.home, "tool-download"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({
          state: "checking",
          download: { completed: 5, total: 10 },
        }),
      );
      await f.module.chooseLocation(picked);
      await f.module.begin({
        runtime: "codex",
        byok: {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-5.4",
          runtime: "codex",
        },
      });
      // tool-ready was never created: the check only settled because install aborted it.
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({ state: "unchecked" }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        "local_server.inspect_failed",
        expect.anything(),
      );
      expect(f.module.status().phase).toBe("ready");
      expect(installerArgs(picked)).toContain(picked);
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await f.host.stop("quit");
    }
  });

  it("keeps an in-flight inspection running when installing BYOK into the default location", async () => {
    const f = fixture(withCheckout, {}, checkout);
    writeFileSync(path.join(f.home, "tool-download"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({
          state: "checking",
          download: { completed: 5, total: 10 },
        }),
      );
      await f.module.begin({
        runtime: "codex",
        byok: {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-5.4",
          runtime: "codex",
        },
      });
      // Default-location install succeeds while inspection stays in flight.
      expect(f.module.status().phase).toBe("ready");
      expect(f.module.status().localModels.state).toBe("checking");
      // Releasing the tool download lets the same un-aborted inspection finish cleanly.
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
    } finally {
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await f.host.stop("quit");
    }
  });

  it("installs into the folder picked on the setup page", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const f = fixture({ sourceArchive: { file, sha256: archive.sha256 } });
    await f.host.start();
    expect(f.module.status().location).toEqual({
      path: f.home,
      custom: false,
    });
    const picked = path.join(f.root, "Data");
    mkdirSync(picked);
    writeFileSync(path.join(picked, "notes.txt"), "");
    await f.module.chooseLocation(picked);
    const home = path.join(picked, "Linger");
    expect(f.module.status().location).toEqual({
      path: home,
      custom: true,
      freeBytes: expect.any(Number),
      minFreeBytes: 1,
    });

    await f.module.begin();
    const args = installerArgs(home);
    expect(args[args.indexOf("--home") + 1]).toBe(home);
    expect(
      args[args.indexOf("--source-repo") + 1]!.startsWith(
        path.join(home, "desktop", "source"),
      ),
    ).toBe(true);
    // The desktop's record stays in the default home and points there.
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ home });
    expect(existsSync(path.join(f.home, "installer"))).toBe(false);
    expect(f.module.status().location).toEqual({ path: home, custom: false });
    await f.host.stop("quit");
  });

  it("creates the picked folder and can restore the default", async () => {
    const f = fixture({ checkout: "/src" });
    await f.host.start();
    await f.module.chooseLocation(path.join(f.root, "missing", "deeper"));
    // A folder that does not exist yet is made in the nearest one that does.
    expect(f.module.status().location).toEqual({
      path: path.join(f.root, "missing", "deeper"),
      custom: true,
      freeBytes: expect.any(Number),
      minFreeBytes: 1,
    });
    await f.module.chooseLocation(null);
    expect(f.module.status().location).toEqual({
      path: f.home,
      custom: false,
      freeBytes: expect.any(Number),
      minFreeBytes: 1,
    });
    await f.host.stop("quit");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects a folder without POSIX write permission",
    async () => {
      const f = fixture({ checkout: "/src" });
      const locked = path.join(f.root, "locked");
      mkdirSync(locked, { mode: 0o500 });
      await f.host.start();
      try {
        await f.module.chooseLocation(locked);
        expect(f.module.status().location).toEqual({
          path: f.home,
          custom: false,
          error: "LingerX can't write to this folder. Choose another one.",
          errorDetail: { code: "not_writable" },
          rejectedPath: locked,
        });
      } finally {
        chmodSync(locked, 0o700);
        await f.host.stop("quit");
      }
    },
  );

  it("installs into an empty folder or one that holds Linger", async () => {
    const root = tempDirectory();
    expect(await installLocation(root)).toBe(root);
    writeFileSync(path.join(root, ".DS_Store"), "");
    expect(await installLocation(root)).toBe(root);
    mkdirSync(path.join(root, "instances"));
    writeFileSync(path.join(root, "notes.txt"), "");
    expect(await installLocation(root)).toBe(root);
    const other = tempDirectory();
    writeFileSync(path.join(other, "notes.txt"), "");
    expect(await installLocation(other)).toBe(path.join(other, "Linger"));
  });

  it("asks for free space on the folder's disk", async () => {
    const root = tempDirectory();
    expect(await checkLocation(root, 1)).toBeUndefined();
    expect(await checkLocation(root, Number.MAX_SAFE_INTEGER)).toMatch(
      /^Needs \d+ GB free; this disk has \d+ GB\.$/,
    );
    expect(await checkLocation("relative", 1)).toBe(
      "Choose a folder on this computer.",
    );
  });

  it("checks the default Windows data folder before launching the installer", async () => {
    const f = fixture({
      checkout: "/src",
      platform: "win32",
      freeBytes: Number.MAX_SAFE_INTEGER,
      checkPrivateLocation: async () => {},
    });
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(/Needs \d+ GB free/);
      expect(f.module.status().message).toContain(f.home);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("blocks installation after an unsafe Windows selection until the location is reset", async () => {
    const checkPrivateLocation = vi
      .fn()
      .mockRejectedValueOnce(new Error("This folder has shared access."));
    const f = fixture({
      checkout: "/src",
      platform: "win32",
      checkPrivateLocation,
    });
    const picked = path.join(f.root, "shared");
    await f.host.start();
    try {
      await f.module.chooseLocation(picked);
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        error: "This folder has shared access.",
        rejectedPath: picked,
      });
      await expect(f.module.begin()).rejects.toThrow(
        "This folder has shared access.",
      );
      expect(checkPrivateLocation.mock.calls).toEqual([[picked]]);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
      await f.module.chooseLocation(null);
      const resetLocation = f.module.status().location;
      expect(resetLocation).toMatchObject({
        path: f.home,
        custom: false,
      });
      expect(resetLocation.error).toBeUndefined();
      expect(resetLocation.rejectedPath).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps existing sources when the target location is not writable before cleanup",
    async () => {
      const f = fixture({
        sourceArchive: { file: "source/linger.tar.gz", sha256: "a".repeat(64) },
      });
      const oldSource = path.join(f.home, "desktop", "source", "old");
      mkdirSync(oldSource, { recursive: true });
      const oldSettings = path.join(oldSource, ".env");
      writeFileSync(oldSettings, "TZ=UTC\n");
      // Pre-create instances/<id> so reverting checkLocationWritable would
      // actually migrate old/.env into user.env and prune oldSource.
      mkdirSync(path.join(f.home, "instances", LOCAL_INSTANCE), {
        recursive: true,
      });
      chmodSync(f.home, 0o500);
      await f.host.start();
      try {
        await expect(f.module.begin()).rejects.toThrow("can't write");
        expect(readFileSync(oldSettings, "utf8")).toBe("TZ=UTC\n");
        expect(
          existsSync(
            path.join(f.home, "instances", LOCAL_INSTANCE, "user.env"),
          ),
        ).toBe(false);
      } finally {
        chmodSync(f.home, 0o700);
        await f.host.stop("quit");
      }
    },
  );

  it("reads freeDiskBytes read-only without creating missing folders or probe files", async () => {
    const root = tempDirectory();
    const missing = path.join(root, "does-not-exist", "deeper");
    const free = await freeDiskBytes(missing);
    expect(typeof free).toBe("number");
    expect(Number.isFinite(free)).toBe(true);
    expect(free!).toBeGreaterThanOrEqual(0);
    expect(existsSync(path.join(root, "does-not-exist"))).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(await freeDiskBytes("relative/path")).toBeUndefined();
  });

  it("refreshes location space and emits only when freeBytes changes", async () => {
    const GiB = 1024 ** 3;
    let currentHomeFree = 5 * GiB;
    const f = fixture({
      checkout: "/src",
      freeBytes: 6 * GiB,
      freeDiskBytes: async () => currentHomeFree,
    });
    await f.host.start();
    const changed = vi.fn();
    const off = f.bus.on("local-server.changed", changed);
    try {
      await f.module.refreshLocationSpace();
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 5 * GiB,
        minFreeBytes: 6 * GiB,
      });
      expect(changed).toHaveBeenCalledTimes(1);

      // Same value does not emit again.
      await f.module.refreshLocationSpace();
      expect(changed).toHaveBeenCalledTimes(1);

      // A changed value updates status and emits.
      currentHomeFree = 35 * GiB;
      await f.module.refreshLocationSpace();
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 35 * GiB,
        minFreeBytes: 6 * GiB,
      });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      off();
      await f.host.stop("quit");
    }
  });

  it("defaults location.minFreeBytes to LOCATION_FREE_BYTES when freeBytes is omitted", async () => {
    const GiB = 1024 ** 3;
    expect(LOCATION_FREE_BYTES).toBe(6 * GiB);
    const f = fixture({
      checkout: "/src",
      freeBytes: undefined,
      freeDiskBytes: async () => 5 * GiB,
    });
    await f.host.start();
    try {
      await f.module.refreshLocationSpace();
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 5 * GiB,
        minFreeBytes: LOCATION_FREE_BYTES,
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("discards a stale refreshLocationSpace result when chooseLocation runs concurrently", async () => {
    const GiB = 1024 ** 3;
    let staleResolve!: (value: number | undefined) => void;
    const picked = path.join(tempDirectory(), "custom-disk");
    mkdirSync(picked);
    let homeCalls = 0;
    const f = fixture({
      checkout: "/src",
      freeBytes: 1,
      freeDiskBytes: async (directory) => {
        if (directory === f.home) {
          homeCalls += 1;
          if (homeCalls === 1) {
            return new Promise<number | undefined>((resolve) => {
              staleResolve = resolve;
            });
          }
          return 12 * GiB;
        }
        return 95 * GiB;
      },
    });
    await f.host.start();
    try {
      const pendingRefresh = f.module.refreshLocationSpace();
      await f.module.chooseLocation(picked);
      expect(f.module.status().location).toEqual({
        path: picked,
        custom: true,
        freeBytes: 95 * GiB,
        minFreeBytes: 1,
      });
      // Resolve the older default-home probe after choosing the new path.
      staleResolve(4 * GiB);
      await pendingRefresh;
      expect(f.module.status().location).toEqual({
        path: picked,
        custom: true,
        freeBytes: 95 * GiB,
        minFreeBytes: 1,
      });
      // Resetting refreshes freeBytes for the default home.
      await f.module.chooseLocation(null);
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 12 * GiB,
        minFreeBytes: 1,
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("preserves active path and freeBytes when a picked folder is rejected", async () => {
    const GiB = 1024 ** 3;
    const f = fixture({
      checkout: "/src",
      platform: "win32",
      freeBytes: 1,
      freeDiskBytes: async () => 18 * GiB,
      checkPrivateLocation: async () => {
        throw new Error("This folder has shared access.");
      },
    });
    await f.host.start();
    try {
      await f.module.refreshLocationSpace();
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 18 * GiB,
        minFreeBytes: 1,
      });
      const picked = path.join(f.root, "shared");
      await f.module.chooseLocation(picked);
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        error: "This folder has shared access.",
        rejectedPath: picked,
        freeBytes: 18 * GiB,
        minFreeBytes: 1,
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("commits chooseLocation atomically and keeps only the latest overlapping choice", async () => {
    const GiB = 1024 ** 3;
    const slowDir = path.join(tempDirectory(), "slow-disk");
    const fastDir = path.join(tempDirectory(), "fast-disk");
    mkdirSync(slowDir);
    mkdirSync(fastDir);
    let slowProbeStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      slowProbeStarted = resolve;
    });
    let resolveSlow!: (value: number | undefined) => void;
    const f = fixture({
      checkout: "/src",
      freeBytes: 1,
      freeDiskBytes: async (directory) => {
        if (directory === f.home) return 10 * GiB;
        if (directory === slowDir) {
          slowProbeStarted();
          return new Promise<number | undefined>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return 120 * GiB;
      },
    });
    await f.host.start();
    const changed = vi.fn();
    const off = f.bus.on("local-server.changed", changed);
    try {
      await f.module.refreshLocationSpace();
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 10 * GiB,
        minFreeBytes: 1,
      });
      changed.mockClear();

      // Start a slow chooseLocation and wait until it is awaiting freeDiskBytes.
      const slowChoice = f.module.chooseLocation(slowDir);
      await slowStarted;
      // Must not expose (slowDir, 10 GiB) while freeDiskBytes(slowDir) is still pending.
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 10 * GiB,
        minFreeBytes: 1,
      });
      expect(changed).not.toHaveBeenCalled();

      // A newer fast chooseLocation commits (fastDir, 120 GiB).
      await f.module.chooseLocation(fastDir);
      expect(f.module.status().location).toEqual({
        path: fastDir,
        custom: true,
        freeBytes: 120 * GiB,
        minFreeBytes: 1,
      });
      expect(changed).toHaveBeenCalledTimes(1);

      // When the older slow choice resolves later, it is discarded without overwriting or emitting.
      resolveSlow(45 * GiB);
      await slowChoice;
      expect(f.module.status().location).toEqual({
        path: fastDir,
        custom: true,
        freeBytes: 120 * GiB,
        minFreeBytes: 1,
      });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      off();
      await f.host.stop("quit");
    }
  });

  it("checks the default data folder before launching the installer on non-Windows platforms too", async () => {
    const f = fixture({
      checkout: "/src",
      platform: "darwin",
      arch: "arm64",
      freeBytes: Number.MAX_SAFE_INTEGER,
    });
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(/Needs \d+ GB free/);
      expect(f.module.status().message).toContain(f.home);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("does not starve an in-flight refreshLocationSpace call when a second caller overlaps for the same target", async () => {
    const GiB = 1024 ** 3;
    const resolvers: Array<(value: number | undefined) => void> = [];
    const probe = vi.fn(
      () =>
        new Promise<number | undefined>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const f = fixture({
      checkout: "/src",
      freeBytes: 6 * GiB,
      freeDiskBytes: probe,
    });
    await f.host.start();
    try {
      const first = f.module.refreshLocationSpace();
      const second = f.module.refreshLocationSpace();
      expect(probe).toHaveBeenCalledTimes(2);
      // Resolving the first probe while the second is still pending must still populate freeBytes.
      resolvers[0]!(14 * GiB);
      await first;
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 14 * GiB,
        minFreeBytes: 6 * GiB,
      });
      resolvers[1]!(15 * GiB);
      await second;
      expect(f.module.status().location).toEqual({
        path: f.home,
        custom: false,
        freeBytes: 15 * GiB,
        minFreeBytes: 6 * GiB,
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("refreshes location space when recheck is called while inspection is already checking", async () => {
    const GiB = 1024 ** 3;
    let free = 30 * GiB;
    const probe = vi.fn(async () => free);
    const f = fixture({
      checkout: "/src",
      freeBytes: 6 * GiB,
      freeDiskBytes: probe,
    });
    writeFileSync(path.join(f.home, "tool-download"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().location.freeBytes).toBe(30 * GiB),
      );
      expect(f.module.status().localModels.state).toBe("checking");

      free = 11 * GiB;
      f.module.recheck();
      await waitForInstaller(() =>
        expect(f.module.status().location.freeBytes).toBe(11 * GiB),
      );
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await f.host.stop("quit");
    }
  });

  it("refreshes location.freeBytes automatically when begin fails", async () => {
    const GiB = 1024 ** 3;
    let free = 40 * GiB;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        freeBytes: 1,
        freeDiskBytes: async () => free,
      }),
      {},
      checkout,
      installerApi([], { state: "failed", message: "Disk full" }),
    );
    await f.host.start();
    try {
      await f.module.refreshLocationSpace();
      expect(f.module.status().location.freeBytes).toBe(40 * GiB);

      free = 3 * GiB;
      await expect(f.module.begin()).rejects.toThrow("Disk full");
      expect(f.module.status().phase).toBe("failed");
      await waitForInstaller(() =>
        expect(f.module.status().location.freeBytes).toBe(3 * GiB),
      );
    } finally {
      await f.host.stop("quit");
    }
  });
});

describe("LocalServerModule.approvedDocumentPreviewOrigins", () => {
  it("returns an empty set when no local installation or document-preview.env exists", async () => {
    const f = fixture();
    expect(await f.module.approvedDocumentPreviewOrigins()).toEqual(new Set());
  });

  it("returns the dedicated local document-preview origin and fails closed if document-preview.env is corrupt", async () => {
    const f = fixture();
    const instanceRoot = path.join(f.home, "instances", "desktop");
    await privateDirectory(instanceRoot);
    const repoDir = path.join(instanceRoot, "repo");
    await atomicPrivate(
      path.join(instanceRoot, "instance.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "desktop",
        mode: "source-native",
        root: instanceRoot,
        port: 3000,
        origin: "http://localhost:3000",
        project: composeProject(instanceRoot, "desktop"),
        computerConfig: path.join(instanceRoot, "computer", "config.json"),
        computerExecutable: path.join(instanceRoot, "computer-bin"),
        releaseDir: repoDir,
        source: {
          repo: repoDir,
          ports: {
            web: 3000,
            teamhub: 7797,
            nodeServices: 7798,
            document: 7799,
            postgres: 5432,
          },
        },
      }),
    );
    await atomicPrivate(
      path.join(instanceRoot, "document-preview.env"),
      "TEAMHUB_DOCUMENT_PREVIEW_PORT=7801\n",
    );

    expect(await f.module.approvedDocumentPreviewOrigins()).toEqual(
      new Set(["http://127.0.0.1:7801"]),
    );

    await atomicPrivate(
      path.join(instanceRoot, "document-preview.env"),
      "TEAMHUB_DOCUMENT_PREVIEW_PORT=not-a-port\n",
    );
    await expect(f.module.approvedDocumentPreviewOrigins()).rejects.toThrow(
      /Document preview settings/i,
    );
  });
});
