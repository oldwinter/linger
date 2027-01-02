import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { requestBodyText, requestUrlText } from "@linger/service-kit";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { rename } from "node:fs/promises";

import {
  FAST_POLL_MS,
  FAST_POLL_WINDOW_MS,
  LOCAL_INSTANCE,
  LocalServerModule,
  anotherMeMissing,
  changeOwnerPassword,
  followHttps,
  fetchLocalOwnerEmail,
  InstallerApi,
  legacyMigrationResult,
  parseSetCookie,
  pollDelayMs,
  LocalServerUnverifiedError,
  setupModelOptions,
  PasswordChangeError,
  proveLocalServer,
  runChild,
  applyLocalServerDefaults,
  sanitizeChildEnv,
  RUNTIME_LOOKUP_LIMIT_MS,
  SignInRejectedError,
  signInFailure,
  signInWithLocalIdentity,
  signInWithPassword,
  unpackArchive,
} from "./local-server.js";
import type { SetupCommandRunner } from "./setup-sources.js";
import {
  localIdentityProof,
  localSessionProof,
} from "@linger/local-installation/account";
import * as fsRetry from "@linger/local-installation/fs-retry";
import * as teamhubBinaries from "@linger/local-installation/teamhub-binaries";
import * as windowsPrivate from "@linger/local-installation/windows-private";
import { EventBus } from "./modules.js";
import {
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
  TEAMHUB,
  APP_VERSION,
  KEY,
  server,
  fixture,
  withCheckout,
  checkout,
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

describe("followHttps", () => {
  it("refuses a redirect away from HTTPS", async () => {
    const fetcher = followHttps(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://example.com/x" },
        }),
    );
    await expect(fetcher("https://example.com/a")).rejects.toThrow(/HTTPS/);
  });

  it("rejects initial non-HTTPS URLs, embedded credentials, and SSRF redirects to restricted hosts, and strips auth headers cross-origin", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetcher = followHttps(async (input, init) => {
      const u =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push({ url: u, headers: new Headers(init?.headers) });
      if (u === "https://origin-a.example/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://origin-b.example/asset" },
        });
      }
      if (u === "https://origin-a.example/ssrf") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data/" },
        });
      }
      return new Response("ok", { status: 200 });
    });

    await expect(fetcher("http://example.com/a")).rejects.toThrow(/HTTPS/);
    await expect(fetcher("https://user:pass@example.com/a")).rejects.toThrow(
      /credentials/,
    );
    await expect(fetcher("https://origin-a.example/ssrf")).rejects.toThrow(
      /restricted host/,
    );

    const ok = await fetcher("https://origin-a.example/start", {
      headers: {
        authorization: "Bearer secret",
        cookie: "sid=secret",
        accept: "*/*",
      },
    });
    expect(ok.status).toBe(200);
    expect(calls.at(-1)?.url).toBe("https://origin-b.example/asset");
    expect(calls.at(-1)?.headers.get("authorization")).toBeNull();
    expect(calls.at(-1)?.headers.get("cookie")).toBeNull();
    expect(calls.at(-1)?.headers.get("accept")).toBe("*/*");
  });
});

describe("sanitizeChildEnv", () => {
  it("strips dynamic loader injection variables and unrelated secrets without mutating source env", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/test",
      LD_PRELOAD: "/tmp/hook.so",
      LD_AUDIT: "/tmp/audit.so",
      DYLD_INSERT_LIBRARIES: "/tmp/hook.dylib",
      DYLD_FORCE_FLAT_NAMESPACE: "1",
      NODE_OPTIONS: "--require=/tmp/inject.js",
      NODE_PATH: "/tmp/modules",
      ELECTRON_RUN_AS_NODE: "1",
      LINGER_COMPUTER_TOKEN: "secret-computer-token",
      TEAMHUB_LOCAL_IDENTITY_KEY: "secret-identity-key",
    };
    const sanitized = sanitizeChildEnv(source);
    expect(sanitized.PATH).toBe("/usr/bin:/bin");
    expect(sanitized.HOME).toBe("/Users/test");
    expect(sanitized.LD_PRELOAD).toBeUndefined();
    expect(sanitized.LD_AUDIT).toBeUndefined();
    expect(sanitized.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(sanitized.DYLD_FORCE_FLAT_NAMESPACE).toBeUndefined();
    expect(sanitized.NODE_OPTIONS).toBeUndefined();
    expect(sanitized.NODE_PATH).toBeUndefined();
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(sanitized.LINGER_COMPUTER_TOKEN).toBeUndefined();
    expect(sanitized.TEAMHUB_LOCAL_IDENTITY_KEY).toBeUndefined();
    expect(source.LD_PRELOAD).toBe("/tmp/hook.so");
  });
});

describe("applyLocalServerDefaults", () => {
  it("enables TEAMHUB_ROUTINE_PRECHECK_ENABLED by default without mutating source env", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
    };
    const next = applyLocalServerDefaults(source);
    expect(next.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("true");
    expect(source.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBeUndefined();
  });

  it("fills in true when TEAMHUB_ROUTINE_PRECHECK_ENABLED is blank", () => {
    const next = applyLocalServerDefaults({
      TEAMHUB_ROUTINE_PRECHECK_ENABLED: "   ",
    });
    expect(next.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("true");
  });

  it("preserves explicit overrides including false and 0", () => {
    expect(
      applyLocalServerDefaults({
        TEAMHUB_ROUTINE_PRECHECK_ENABLED: "false",
      }).TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    ).toBe("false");
    expect(
      applyLocalServerDefaults({
        TEAMHUB_ROUTINE_PRECHECK_ENABLED: "0",
      }).TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    ).toBe("0");
    expect(
      applyLocalServerDefaults({
        TEAMHUB_ROUTINE_PRECHECK_ENABLED: "true",
      }).TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    ).toBe("true");
  });
});

describe("LocalServer routine precheck environment wiring", () => {
  it("injects TEAMHUB_ROUTINE_PRECHECK_ENABLED=true on setup launch and resume by default and honors explicit false", async () => {
    const daemonPath = "/app/resources/computer/linger-computer-daemon";
    const seedInstalledRecord = (home: string) => {
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({ repo: "/source", origin: "http://localhost:3000" }),
      );
    };
    const priorPrecheck = process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED;
    try {
      delete process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED;
      const defaultLaunch = fixture(
        (home) => ({
          ...withCheckout(home),
          daemonExecutable: daemonPath,
        }),
        {},
        checkout,
        installerApi(),
      );
      await defaultLaunch.host.start();
      await defaultLaunch.module.begin();
      const defaultServerEnv = JSON.parse(
        readFileSync(
          path.join(defaultLaunch.home, "installer", "server-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(defaultServerEnv.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("true");
      await defaultLaunch.host.stop("quit");

      const defaultResume = fixture(
        {
          daemonExecutable: daemonPath,
        },
        {
          serverUrl: "http://localhost:3000",
          computerId: "cmp_1",
        },
        seedInstalledRecord,
      );
      await defaultResume.host.start();
      await waitForInstaller(() =>
        expect(defaultResume.module.status().phase).toBe("ready"),
      );
      const defaultResumeEnv = JSON.parse(
        readFileSync(
          path.join(defaultResume.home, "installer", "resume-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(defaultResumeEnv.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("true");
      await defaultResume.host.stop("quit");

      process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED = "false";
      const disabledLaunch = fixture(
        (home) => ({
          ...withCheckout(home),
          daemonExecutable: daemonPath,
        }),
        {},
        checkout,
        installerApi(),
      );
      await disabledLaunch.host.start();
      await disabledLaunch.module.begin();
      const disabledServerEnv = JSON.parse(
        readFileSync(
          path.join(disabledLaunch.home, "installer", "server-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(disabledServerEnv.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("false");
      await disabledLaunch.host.stop("quit");

      const disabledResume = fixture(
        {
          daemonExecutable: daemonPath,
        },
        {
          serverUrl: "http://localhost:3000",
          computerId: "cmp_1",
        },
        seedInstalledRecord,
      );
      await disabledResume.host.start();
      await waitForInstaller(() =>
        expect(disabledResume.module.status().phase).toBe("ready"),
      );
      const disabledResumeEnv = JSON.parse(
        readFileSync(
          path.join(disabledResume.home, "installer", "resume-env.json"),
          "utf8",
        ),
      ) as Record<string, string | undefined>;
      expect(disabledResumeEnv.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("false");
      await disabledResume.host.stop("quit");
    } finally {
      if (priorPrecheck === undefined) {
        delete process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED;
      } else {
        process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED = priorPrecheck;
      }
    }
  });
});

describe("InstallerApi response body cleanup", () => {
  it("cancels /api/session response body on both success and failure to avoid undici leaks", async () => {
    let okCancelled = false;
    const okStream = new ReadableStream({
      cancel() {
        okCancelled = true;
      },
    });
    const api = await InstallerApi.open(
      "http://127.0.0.1:41234/#token=abc",
      async () =>
        new Response(okStream, {
          status: 200,
          headers: {
            "set-cookie": "linger_installer_session=tok123; HttpOnly; Path=/",
          },
        }),
      10,
    );
    expect(api).toBeInstanceOf(InstallerApi);
    expect(okCancelled).toBe(true);

    let errCancelled = false;
    const errStream = new ReadableStream({
      cancel() {
        errCancelled = true;
      },
    });
    await expect(
      InstallerApi.open(
        "http://127.0.0.1:41234/#token=bad",
        async () => new Response(errStream, { status: 401 }),
        10,
      ),
    ).rejects.toThrow(/refused the session/);
    expect(errCancelled).toBe(true);
  });
});

// A TeamHub with KEY: it answers challenges for WEB_ORIGIN and logs in.
const WEB_ORIGIN = "http://localhost:3000";
const teamhub = (
  answer: (nonce: string) => Response | Promise<Response> = (nonce) =>
    Response.json({
      proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString("base64url"),
    }),
) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(requestUrlText(input));
    if (url.pathname === "/v0/local/identity")
      return answer(
        (JSON.parse(requestBodyText(init?.body)) as { nonce: string }).nonce,
      );
    return new Response("{}", {
      headers: {
        "set-cookie":
          "linger_session=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=60",
      },
    });
  });
const sentPassword = (fetcher: ReturnType<typeof teamhub>, password: string) =>
  fetcher.mock.calls.some(
    ([, init]) =>
      typeof init?.body === "string" && init.body.includes(password),
  );

describe("proveLocalServer", () => {
  // The same vector as TeamHub's internal/localidentity test.
  it("computes TeamHub's proof", () => {
    expect(
      localIdentityProof(KEY, "A".repeat(43), WEB_ORIGIN).toString("base64url"),
    ).toBe("eKUTsEU-NZv-SW4c6jF3nCKa44wHETVelI_1rT6yu9w");
  });

  it("accepts the server that holds the key, asked on its own port", async () => {
    const fetcher = teamhub();
    await proveLocalServer(server(WEB_ORIGIN), fetcher);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(requestUrlText(url)).toBe(`${TEAMHUB}/v0/local/identity`);
    const { nonce } = JSON.parse(requestBodyText(init?.body)) as {
      nonce: string;
    };
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(nonce, "base64url")).toHaveLength(32);
  });

  it.each([
    [
      "another key",
      (nonce: string) =>
        Response.json({
          proof: localIdentityProof(
            Buffer.alloc(32),
            nonce,
            WEB_ORIGIN,
          ).toString("base64url"),
        }),
      "wrong proof",
    ],
    [
      "another origin",
      (nonce: string) =>
        Response.json({
          proof: localIdentityProof(
            KEY,
            nonce,
            "http://localhost:3001",
          ).toString("base64url"),
        }),
      "wrong proof",
    ],
    ["no proof", () => Response.json({}), "wrong proof"],
    ["a page", () => new Response("<html>"), "invalid answer"],
    ["an error", () => new Response("", { status: 404 }), "status 404"],
  ])("rejects a server that answers with %s", async (_case, answer, reason) => {
    await expect(
      proveLocalServer(server(WEB_ORIGIN), teamhub(answer) as typeof fetch),
    ).rejects.toMatchObject({
      name: "LocalServerUnverifiedError",
      reason,
      message: "LingerX on this computer is not responding.",
    });
  });

  it("rejects an earlier answer replayed for a new challenge", async () => {
    let first: string | undefined;
    const fetcher = teamhub((nonce) => {
      first ??= localIdentityProof(KEY, nonce, WEB_ORIGIN).toString(
        "base64url",
      );
      return Response.json({ proof: first });
    });
    await proveLocalServer(server(WEB_ORIGIN), fetcher);
    await expect(
      proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch),
    ).rejects.toMatchObject({ reason: "wrong proof" });
    const nonces = fetcher.mock.calls.map(
      ([, init]) =>
        (JSON.parse(requestBodyText(init?.body)) as { nonce: string }).nonce,
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("gives up on a server that does not answer", async () => {
    const fetcher = teamhub(
      () => new Promise<Response>(() => {}),
    ).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal!.reason),
          ),
        ),
    );
    await expect(
      proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch, 20),
    ).rejects.toMatchObject({ reason: "no answer" });
  });

  it("treats nothing listening as no answer", async () => {
    await expect(
      proveLocalServer(server(WEB_ORIGIN), async () => {
        throw new TypeError("fetch failed");
      }),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
  });
});

describe("signInWithPassword", () => {
  it("hands the session cookies of the local server to the app", async () => {
    const set = vi.fn(async () => {});
    const fetcher = teamhub();
    await signInWithPassword(
      server(WEB_ORIGIN),
      "owner@linger.local",
      "pw",
      set,
      fetcher,
    );
    const [url, init] = fetcher.mock.calls[1]!;
    // The login goes to TeamHub's port, as the window's origin.
    expect(requestUrlText(url)).toBe(`${TEAMHUB}/v0/auth/login`);
    expect(init?.headers).toMatchObject({ origin: WEB_ORIGIN });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "linger_session",
        value: "v",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
      }),
    );
  });

  it.each([
    ["answers wrongly", () => Response.json({ proof: "A".repeat(43) })],
    ["serves a page", () => new Response("<html>login</html>")],
  ])("never sends the password to a server that %s", async (_case, answer) => {
    const fetcher = teamhub(answer);
    await expect(
      signInWithPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "a-private-password",
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(sentPassword(fetcher, "a-private-password")).toBe(false);
  });

  it("fails without a session", async () => {
    const fetcher = teamhub();
    fetcher.mockImplementationOnce(async (_input, init) => {
      const { nonce } = JSON.parse(requestBodyText(init?.body)) as {
        nonce: string;
      };
      return Response.json({
        proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString("base64url"),
      });
    });
    fetcher.mockImplementationOnce(
      async () => new Response("{}", { status: 401 }),
    );
    await expect(
      signInWithPassword(
        server(WEB_ORIGIN),
        "a",
        "b",
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toEqual(new SignInRejectedError(401));
  });
});

describe("signInWithLocalIdentity", () => {
  it("proves the server, posts a valid session proof, and sets cookies", async () => {
    const set = vi.fn(async () => {});
    const fetcher = teamhub();
    await signInWithLocalIdentity(server(WEB_ORIGIN), set, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[1]!;
    expect(
      typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
    ).toBe(`${TEAMHUB}/v0/local/session`);
    expect(init?.headers).toMatchObject({ origin: WEB_ORIGIN });
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = JSON.parse(rawBody) as {
      nonce: string;
      timestamp: number;
      proof: string;
    };
    expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.proof).toBe(
      localSessionProof(KEY, body.nonce, body.timestamp, WEB_ORIGIN).toString(
        "base64url",
      ),
    );
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "linger_session",
        value: "v",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
      }),
    );
  });

  it("rejects without posting a session proof when server identity is unverified", async () => {
    const fetcher = teamhub(() => Response.json({ proof: "A".repeat(43) }));
    await expect(
      signInWithLocalIdentity(
        server(WEB_ORIGIN),
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("throws SignInRejectedError on 401", async () => {
    const fetcher = teamhub();
    fetcher.mockImplementationOnce(async (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const { nonce } = JSON.parse(rawBody) as { nonce: string };
      return Response.json({
        proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString("base64url"),
      });
    });
    fetcher.mockImplementationOnce(
      async () => new Response("{}", { status: 401 }),
    );
    await expect(
      signInWithLocalIdentity(
        server(WEB_ORIGIN),
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toEqual(new SignInRejectedError(401));
  });

  it("extracts the verified owner email from the local session response", async () => {
    const set = vi.fn(async () => {});
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as never)
            : {};
        if (url.pathname === "/v0/local/identity") {
          const { nonce } = body as { nonce: string };
          return Response.json({
            proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString(
              "base64url",
            ),
          });
        }
        return Response.json(
          {
            id: "session_1",
            account_id: "account_1",
            identity: {
              account: { id: "account_1", email: "alice@example.com" },
            },
          },
          {
            headers: {
              "set-cookie": "linger_session=v; Path=/; HttpOnly; SameSite=Lax",
            },
          },
        );
      },
    );
    const result = await signInWithLocalIdentity(
      server(WEB_ORIGIN),
      set,
      fetcher,
    );
    expect(result).toEqual({ email: "alice@example.com" });
  });
});

describe("fetchLocalOwnerEmail", () => {
  it("reads the owner email from the verified local server and logs out the probe session", async () => {
    const seenPaths: string[] = [];
    let logoutCookie: string | undefined;
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        seenPaths.push(url.pathname);
        if (url.pathname === "/v0/local/identity") {
          const { nonce } = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { nonce: string };
          return Response.json({
            proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString(
              "base64url",
            ),
          });
        }
        if (url.pathname === "/v0/local/session") {
          return Response.json(
            {
              id: "session_2",
              account_id: "account_1",
              identity: {
                account: { id: "account_1", email: "yunhe@linger.ai" },
              },
            },
            {
              headers: {
                "set-cookie":
                  "linger_session=probe-token; Path=/; HttpOnly; SameSite=Lax",
              },
            },
          );
        }
        if (url.pathname === "/v0/auth/logout") {
          logoutCookie = (init?.headers as Record<string, string>)?.cookie;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    );
    const email = await fetchLocalOwnerEmail(server(WEB_ORIGIN), fetcher);
    expect(email).toBe("yunhe@linger.ai");
    expect(seenPaths).toEqual([
      "/v0/local/identity",
      "/v0/local/session",
      "/v0/auth/logout",
    ]);
    expect(logoutCookie).toBe("linger_session=probe-token");
  });

  it("returns undefined on 404 for older TeamHub builds", async () => {
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (url.pathname === "/v0/local/identity") {
          const { nonce } = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { nonce: string };
          return Response.json({
            proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString(
              "base64url",
            ),
          });
        }
        return new Response(null, { status: 404 });
      },
    );
    expect(
      await fetchLocalOwnerEmail(server(WEB_ORIGIN), fetcher as typeof fetch),
    ).toBeUndefined();
  });
});

// A TeamHub with KEY whose owner signs in with `current`; the password
// change answers with `change`.
const passwordTeamhub = (
  current: string,
  change: () => Response = () => new Response(null, { status: 204 }),
) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(rawUrl);
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as never) : {};
    switch (url.pathname) {
      case "/v0/local/identity":
        return Response.json({
          proof: localIdentityProof(
            KEY,
            (body as { nonce: string }).nonce,
            WEB_ORIGIN,
          ).toString("base64url"),
        });
      case "/v0/auth/login":
        return (body as { password: string }).password === current
          ? new Response("{}", {
              headers: {
                "set-cookie":
                  "linger_session=change; Path=/; HttpOnly; SameSite=Lax",
              },
            })
          : new Response("{}", { status: 401 });
      case "/v0/account/password":
        return change();
      default:
        return new Response(null, { status: 204 });
    }
  });

describe("changeOwnerPassword", () => {
  it("changes it in a session of its own, then logs that session out", async () => {
    const fetcher = passwordTeamhub("old password 1");
    await changeOwnerPassword(
      server(WEB_ORIGIN),
      "owner@linger.local",
      "old password 1",
      "new password 2",
      fetcher,
    );
    const calls = fetcher.mock.calls.map(([url, init]) => ({
      url:
        typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    }));
    expect(calls.map((call) => call.url)).toEqual([
      `${TEAMHUB}/v0/local/identity`,
      `${TEAMHUB}/v0/auth/login`,
      `${TEAMHUB}/v0/account/password`,
      `${TEAMHUB}/v0/auth/logout`,
    ]);
    expect(calls[2]).toMatchObject({
      headers: { cookie: "linger_session=change", origin: WEB_ORIGIN },
      body: {
        current_password: "old password 1",
        new_password: "new password 2",
      },
    });
    expect(calls[3]!.headers).toMatchObject({
      cookie: "linger_session=change",
    });
  });

  it.each([
    [
      400,
      { error: { code: "INVALID_CURRENT_PASSWORD" } },
      "The saved password no longer works. Log in with your email and password.",
    ],
    [
      400,
      { error: { code: "INVALID_REQUEST" } },
      "Use 8–256 characters without control characters.",
    ],
    [
      429,
      { error: { code: "RATE_LIMITED" } },
      "Too many password changes. Try again in a few minutes.",
    ],
    [500, {}, "Couldn't change the password (500)."],
  ])(
    "says what to do when TeamHub answers %i",
    async (status, body, message) => {
      const fetcher = passwordTeamhub("old password 1", () =>
        Response.json(body, { status }),
      );
      const failure = changeOwnerPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "old password 1",
        "new password 2",
        fetcher,
      );
      await expect(failure).rejects.toEqual(
        new PasswordChangeError(status, message),
      );
      // The session opened for it is still logged out.
      const lastTarget = fetcher.mock.calls.at(-1)![0];
      expect(
        typeof lastTarget === "string"
          ? lastTarget
          : lastTarget instanceof URL
            ? lastTarget.href
            : lastTarget.url,
      ).toBe(`${TEAMHUB}/v0/auth/logout`);
    },
  );

  it("never sends either password to a server that does not prove itself", async () => {
    const fetcher = teamhub(() => Response.json({ proof: "A".repeat(43) }));
    await expect(
      changeOwnerPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "old password 1",
        "new password 2",
        fetcher as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
    expect(sentPassword(fetcher, "old password 1")).toBe(false);
    expect(sentPassword(fetcher, "new password 2")).toBe(false);
  });
});

describe("signInFailure", () => {
  it("says what to do by status and error kind, not by message", () => {
    expect(signInFailure(new SignInRejectedError(401))).toBe(
      "The saved password no longer works. Log in with your email and password.",
    );
    expect(signInFailure(new SignInRejectedError(401), "local-identity")).toBe(
      "Could not verify this computer's session with Linger. Log in with your email and password.",
    );
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    expect(signInFailure(refused)).toBe(
      "LingerX on this computer is not responding.",
    );
    expect(
      signInFailure(
        new DOMException("The operation timed out", "TimeoutError"),
      ),
    ).toBe("LingerX on this computer is not responding.");
    expect(signInFailure(new DOMException("aborted", "AbortError"))).toBe(
      "LingerX on this computer is not responding.",
    );
    expect(signInFailure(new LocalServerUnverifiedError("wrong proof"))).toBe(
      "LingerX on this computer is not responding.",
    );
    // A message that merely mentions 401 is not a rejected password.
    expect(signInFailure(new Error("Signing in to LingerX failed (401)"))).toBe(
      "Signing in to LingerX failed (401)",
    );
    expect(signInFailure(new SignInRejectedError(500))).toBe(
      "Signing in to LingerX failed (500)",
    );
  });
});

describe("parseSetCookie", () => {
  it("ignores a header without a name", () => {
    expect(parseSetCookie("=x")).toBeUndefined();
    expect(parseSetCookie("a=b=c; Secure")).toMatchObject({
      name: "a",
      value: "b=c",
      secure: true,
    });
  });
});

describe("anotherMeMissing", () => {
  const online = {
    computer_id: "cmp_1",
    status: "online",
    workspace_grants: [{ mode: "workspace-write" }],
  };

  it("says how long it waited and what the server needs", () => {
    const [waited] = anotherMeMissing(undefined, 300_000).split("\n");
    expect(waited).toBe(
      "Your Another Me was not created after 5 minutes. The server creates it once this computer is connected with a signed-in AI runtime (Codex, Claude Code or Pi).",
    );
  });

  it.each([
    [null, "could not read this computer's status"],
    [undefined, "does not list this computer"],
    [{ ...online, status: "offline" }, "computer-daemon.log"],
    [{ ...online, upgrade_required: true }, "Update LingerX"],
    [{ ...online, workspace_grants: [{ mode: "read-only" }] }, "no folder"],
    [
      {
        ...online,
        runtimes: [{ type: "codex", status: "ready", models: [{}] }],
      },
      "another_me.create_failed",
    ],
    [
      { ...online, runtimes: [{ type: "pi", status: "ready", models: [] }] },
      "Pi: signed in but reports no models",
    ],
    [
      {
        ...online,
        runtimes: [
          { type: "codex", status: "error", message: "node.exe not found" },
        ],
      },
      "Codex: check failed (node.exe not found)",
    ],
    [{ ...online, runtimes: [] }, "codex login"],
  ])("names the reason for %j", (computer, reason) => {
    expect(anotherMeMissing(computer, 60_000).split("\n")[1]).toContain(reason);
  });

  it.each([
    [
      { reason: "no_online_computer", computer_id: "cmp_1" },
      "computer-daemon.log",
    ],
    [
      { reason: "computer_upgrade_required", computer_id: "cmp_1" },
      "Update Linger",
    ],
    [
      { reason: "no_writable_workspace_grant", computer_id: "cmp_1" },
      "no folder",
    ],
    [
      {
        reason: "no_ready_runtime_with_models",
        computer_id: "cmp_win_1",
        runtimes: [
          {
            type: "codex",
            status: "authentication_required",
            model_count: 0,
            message: "Sign in required",
          },
          { type: "pi", status: "ready", model_count: 0 },
        ],
      },
      "Codex: not signed in (Sign in required); Pi: signed in but reports no models",
    ],
    [
      {
        reason: "create_failed",
        computer_id: "cmp_1",
      },
      "another_me.create_failed",
    ],
  ])("prefers server placement_blocker for %j", (blocker, reason) => {
    expect(anotherMeMissing(null, 60_000, blocker).split("\n")[1]).toContain(
      reason,
    );
  });

  it("includes default workspace grant failure details when no writable grant exists", () => {
    const [, detail] = anotherMeMissing(
      undefined,
      60_000,
      { reason: "no_writable_workspace_grant", computer_id: "cmp_1" },
      { directory: "C:\\Users\\alice\\Linger", error: "EPERM: access denied" },
    ).split("\n");
    expect(detail).toContain("C:\\Users\\alice\\Linger");
    expect(detail).toContain("EPERM: access denied");
  });
});

describe("LocalServerModule on Windows", () => {
  const locked = () =>
    Object.assign(new Error("EPERM: operation not permitted, rename"), {
      code: "EPERM",
    });

  it("waits out files held right after unpacking the source", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const moves: string[] = [];
    const f = fixture({
      platform: "win32",
      checkPrivateLocation: async () => {},
      sourceArchive: { file, sha256: archive.sha256 },
      rename: async (from, to) => {
        moves.push(path.basename(to));
        if (moves.length <= 2) throw locked();
        await rename(from, to);
      },
    });
    await f.host.start();
    await f.module.begin();
    const hash = archive.sha256.slice(0, 16);
    expect(moves).toEqual([hash, hash, hash]);
    expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([hash]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("replaces a half-done source folder and unpacks under a non-ASCII folder", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const f = fixture({ sourceArchive: { file, sha256: archive.sha256 } });
    await f.host.start();
    const picked = path.join(f.root, "\u65b0\u5efa\u6587\u4ef6\u5939");
    mkdirSync(picked);
    await f.module.chooseLocation(picked);
    expect(f.module.status().location).toEqual({
      path: picked,
      custom: true,
      freeBytes: expect.any(Number),
      minFreeBytes: 1,
    });
    const hash = archive.sha256.slice(0, 16);
    const source = path.join(picked, "desktop", "source");
    // A run that stopped half-way left the folder without its marker.
    mkdirSync(path.join(source, hash), { recursive: true });
    writeFileSync(path.join(source, hash, "half"), "");
    await f.module.begin();
    expect(readdirSync(path.join(source, hash)).sort()).toEqual([
      "package.json",
      "scripts",
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("reports a move that fails for good and leaves nothing half-done", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    let moves = 0;
    const f = fixture({
      platform: "win32",
      checkPrivateLocation: async () => {},
      sourceArchive: { file, sha256: archive.sha256 },
      rename: async () => {
        moves++;
        throw Object.assign(new Error("EXDEV: cross-device link"), {
          code: "EXDEV",
        });
      },
    });
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow("EXDEV: cross-device link");
    expect(moves).toBe(1);
    expect(f.module.status()).toMatchObject({ phase: "failed" });
    expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([]);
    await f.host.stop("quit");
  });
});

describe("LocalServerModule owner account", () => {
  // The installer tests verify the actual Windows ACL policy. Here the
  // account reader still uses a real file, and we control the ACL decision.
  let acl: MockInstance<typeof windowsPrivate.windowsPrivatePath> | undefined;
  beforeEach(() => {
    if (process.platform === "win32")
      acl = vi
        .spyOn(windowsPrivate, "windowsPrivatePath")
        .mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (acl) {
      restoreSpyIfCurrent(windowsPrivate, "windowsPrivatePath", acl);
      acl = undefined;
    }
  });

  const ORIGIN = "http://localhost:3000";
  const enrolled = { serverUrl: ORIGIN, computerId: "cmp_1" };
  const installed =
    (account?: Record<string, unknown>, mode = 0o600) =>
    (home: string) => {
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({ home, repo: "/source", origin: ORIGIN }),
      );
      if (!account) return;
      const directory = path.join(home, "instances", LOCAL_INSTANCE);
      mkdirSync(directory, { recursive: true });
      const file = path.join(directory, "local-account.json");
      writeFileSync(file, JSON.stringify(account));
      chmodSync(file, mode);
    };
  const OWNER = {
    email: "owner@linger.local",
    password: "a-private-password",
    provisioned: true,
  };

  it("signs the window in to the installed server with the account file", async () => {
    const f = fixture({}, enrolled, installed(OWNER));
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(await f.module.servesWindow()).toBe(true);
    expect(await f.module.account()).toEqual({
      email: OWNER.email,
      password: OWNER.password,
      file: path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      ),
    });
    await f.module.signInWithAccount();
    expect(f.signIn).toHaveBeenCalledWith(
      server(ORIGIN),
      OWNER.email,
      OWNER.password,
    );
    await f.host.stop("quit");
  });

  it("uses passwordless local identity sign-in without reading local-account.json", async () => {
    const signInLocal = vi.fn(async () => {});
    const f = fixture({ signInLocal }, enrolled, installed());
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.module.signInWithAccount();
    expect(signInLocal).toHaveBeenCalledWith(server(ORIGIN));
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("falls back to password sign-in when /v0/local/session returns 404", async () => {
    const signInLocal = vi.fn(async () => {
      throw new SignInRejectedError(404);
    });
    const f = fixture({ signInLocal }, enrolled, installed(OWNER));
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.module.signInWithAccount();
    expect(signInLocal).toHaveBeenCalledWith(server(ORIGIN));
    expect(f.signIn).toHaveBeenCalledWith(
      server(ORIGIN),
      OWNER.email,
      OWNER.password,
    );
    await f.host.stop("quit");
  });

  it("reports a local-identity failure message when /v0/local/session returns 401", async () => {
    const signInLocal = vi.fn(async () => {
      throw new SignInRejectedError(401);
    });
    const f = fixture({ signInLocal }, enrolled, installed(OWNER));
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "Could not verify this computer's session with Linger. Log in with your email and password.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("prefers passwordless local identity sign-in during setup and falls back on 404", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: ORIGIN,
      runtime: {
        setupChoice: "pi",
        environment: { LINGER_PI_PATH: "/managed/pi" },
      },
    });
    const loginSpy = vi.spyOn(InstallerApi.prototype, "login");
    try {
      const signInLocal = vi.fn(async () => {});
      const f = fixture(
        (home) => ({ ...withCheckout(home), signInLocal }),
        {},
        checkout,
        api,
      );
      await f.host.start();
      await f.module.begin();
      expect(signInLocal).toHaveBeenCalledWith(server(ORIGIN));
      expect(loginSpy).not.toHaveBeenCalled();
      expect(f.signIn).not.toHaveBeenCalled();
      await f.host.stop("quit");

      const signInLocal404 = vi.fn(async () => {
        throw new SignInRejectedError(404);
      });
      const fallback = fixture(
        (home) => ({ ...withCheckout(home), signInLocal: signInLocal404 }),
        {},
        checkout,
        api,
      );
      await fallback.host.start();
      await fallback.module.begin();
      expect(signInLocal404).toHaveBeenCalledWith(server(ORIGIN));
      expect(loginSpy).toHaveBeenCalledOnce();
      expect(fallback.signIn).toHaveBeenCalledOnce();
      await fallback.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(InstallerApi.prototype, "login", loginSpy);
    }
  });

  it("does not offer the account while the services are not running", async () => {
    const f = fixture({}, enrolled, (home) => {
      installed(OWNER)(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    // Not started yet: nothing is serving the window.
    expect(await f.module.servesWindow()).toBe(false);
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "This window is not showing the LingerX on this computer.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it.each([
    [
      new SignInRejectedError(401),
      "The saved password no longer works. Log in with your email and password.",
    ],
    [
      new TypeError("fetch failed"),
      "LingerX on this computer is not responding.",
    ],
    [
      new LocalServerUnverifiedError("wrong proof"),
      "LingerX on this computer is not responding.",
    ],
  ])("says what to do when signing in fails (%s)", async (error, message) => {
    const f = fixture({}, enrolled, installed(OWNER));
    f.signIn.mockRejectedValueOnce(error);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await expect(f.module.signInWithAccount()).rejects.toThrow(message);
    await f.host.stop("quit");
  });

  it("offers the account only while the server proves it is this installation's", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const f = fixture({}, enrolled, installed(OWNER));
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(await f.module.servesWindow()).toBe(true);
      expect(f.proveServer).toHaveBeenLastCalledWith(server(ORIGIN));
      // The services stopped, or another program took the port.
      f.proveServer.mockRejectedValue(
        new LocalServerUnverifiedError("no answer"),
      );
      // One check serves the pages for two seconds.
      expect(await f.module.servesWindow()).toBe(true);
      now += 2_000;
      expect(await f.module.servesWindow()).toBe(false);
      expect(await f.module.servesWindow()).toBe(false);
      expect(f.proveServer).toHaveBeenCalledTimes(2);
      // The services are back.
      f.proveServer.mockResolvedValue(undefined);
      now += 2_000;
      expect(await f.module.servesWindow()).toBe(true);
      await f.host.stop("quit");
    } finally {
      restoreSpyIfCurrent(Date, "now", clock);
    }
  });

  it("neither offers nor sends the account without the server's identity", async () => {
    const f = fixture(
      {
        serverIdentity: async () => {
          throw new Error(
            "Linger on this computer has no server identity yet.",
          );
        },
      },
      enrolled,
      installed(OWNER),
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "LingerX on this computer is not responding.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("does not offer the account to another server", async () => {
    const f = fixture(
      {},
      { serverUrl: "https://team.example.com" },
      installed(OWNER),
    );
    await f.host.start();
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "This window is not showing the LingerX on this computer.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("does not offer it before Linger is installed here", async () => {
    const f = fixture({}, enrolled);
    await f.host.start();
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.account()).rejects.toThrow(
      "LingerX is not installed on this computer.",
    );
    await f.host.stop("quit");
  });

  it.each([
    [
      "missing",
      installed(),
      /^The account file of LingerX on this computer is missing \(.*local-account\.json\)\.$/,
    ],
    [
      "not provisioned",
      installed({ ...OWNER, provisioned: false }),
      "The local account file is invalid or the account has not been created.",
    ],
  ])(
    "says why a %s account file cannot sign in",
    async (_case, prepare, message) => {
      const f = fixture({}, enrolled, prepare);
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      const failure = f.module.signInWithAccount();
      await expect(failure).rejects.toThrow(message);
      await expect(failure).rejects.not.toThrow(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
      await f.host.stop("quit");
    },
  );

  it("rejects an account file readable by others", async () => {
    const message =
      process.platform === "win32"
        ? "Windows private path validation failed: the account file is shared with other accounts."
        : "The local account file must be private and owned by the current user (chmod 600).";
    acl?.mockRejectedValueOnce(new Error(message));
    const f = fixture({}, enrolled, installed(OWNER, 0o644));
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      const failure = f.module.signInWithAccount();
      await expect(failure).rejects.toThrow(message);
      await expect(failure).rejects.not.toThrow(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("changes the password on the server, then in the account file, and signs in again", async () => {
    const fetcher = passwordTeamhub(OWNER.password);
    const f = fixture({ fetch: fetcher }, enrolled, installed(OWNER));
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await f.module.changePassword("my new password 3");
      const file = path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        ...OWNER,
        password: "my new password 3",
      });
      if (process.platform !== "win32")
        expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(f.signIn).toHaveBeenLastCalledWith(
        server(ORIGIN),
        OWNER.email,
        "my new password 3",
      );
      expect(info).toHaveBeenCalledWith("local_server.password_changed");
      const logged = JSON.stringify([info.mock.calls, warn.mock.calls]);
      expect(logged).not.toContain(OWNER.password);
      expect(logged).not.toContain("my new password 3");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it("syncs local-account.json email from the verified local server", async () => {
    const seenPaths: string[] = [];
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        seenPaths.push(url.pathname);
        if (url.pathname === "/v0/local/identity") {
          const { nonce } = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { nonce: string };
          return Response.json({
            proof: localIdentityProof(KEY, nonce, ORIGIN).toString("base64url"),
          });
        }
        if (url.pathname === "/v0/local/session") {
          return Response.json(
            {
              id: "session_sync",
              account_id: "account_owner",
              identity: {
                account: { id: "account_owner", email: "Yunhe@Linger.ai" },
              },
            },
            {
              headers: {
                "set-cookie":
                  "linger_session=sync-probe; Path=/; HttpOnly; SameSite=Lax",
              },
            },
          );
        }
        if (url.pathname === "/v0/auth/logout") {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    );
    const f = fixture({ fetch: fetcher }, enrolled, installed(OWNER));
    const info = vi.spyOn(silentLog, "info");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      seenPaths.length = 0;
      await f.module.syncAccountEmail();
      const file = path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        ...OWNER,
        email: "yunhe@linger.ai",
      });
      if (process.platform !== "win32")
        expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(seenPaths).toEqual([
        "/v0/local/identity",
        "/v0/local/session",
        "/v0/auth/logout",
      ]);
      expect(info).toHaveBeenCalledWith("local_server.account_email_synced");
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await f.host.stop("quit");
    }
  });

  it("syncs local-account.json password after verifying with the installed TeamHub server", async () => {
    const updatedPassword = "updated-web-password-1";
    const seenPaths: string[] = [];
    const baseFetcher = passwordTeamhub(
      updatedPassword,
      () => new Response(null, { status: 204 }),
    );
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        seenPaths.push(url.pathname);
        return baseFetcher(input, init);
      },
    );
    const f = fixture({ fetch: fetcher }, enrolled, installed(OWNER));
    const info = vi.spyOn(silentLog, "info");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      seenPaths.length = 0;
      await f.module.syncAccountPassword(updatedPassword);
      const file = path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        ...OWNER,
        password: updatedPassword,
      });
      expect(seenPaths).toEqual([
        "/v0/local/identity",
        "/v0/auth/login",
        "/v0/auth/logout",
      ]);
      expect(info).toHaveBeenCalledWith("local_server.account_password_synced");

      // A wrong password is rejected without overwriting local-account.json.
      await expect(
        f.module.syncAccountPassword("wrong-password-123"),
      ).rejects.toThrow();
      expect(JSON.parse(readFileSync(file, "utf8")).password).toBe(
        updatedPassword,
      );
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await f.host.stop("quit");
    }
  });

  it("leaves the account file alone when the server refuses the change", async () => {
    const fetcher = passwordTeamhub(OWNER.password, () =>
      Response.json(
        { error: { code: "INVALID_CURRENT_PASSWORD" } },
        { status: 400 },
      ),
    );
    const f = fixture({ fetch: fetcher }, enrolled, installed(OWNER));
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await expect(
        f.module.changePassword("my new password 3"),
      ).rejects.toThrow(
        "The saved password no longer works. Log in with your email and password.",
      );
      expect((await f.module.account()).password).toBe(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("local_server.password_change_failed", {
        status: 400,
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(OWNER.password);
      expect(logged).not.toContain("my new password 3");
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it("changes nothing while the services are not running", async () => {
    const fetcher = passwordTeamhub(OWNER.password);
    const f = fixture({ fetch: fetcher }, enrolled, (home) => {
      installed(OWNER)(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      await expect(
        f.module.changePassword("my new password 3"),
      ).rejects.toThrow(
        "This window is not showing the Linger on this computer.",
      );
      expect(sentPassword(fetcher, OWNER.password)).toBe(false);
      expect(sentPassword(fetcher, "my new password 3")).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });
});

describe("legacyMigrationResult", () => {
  const skipped = [
    { instance: "default", reason: "Its Computer is running 2 task(s)." },
  ];

  it("only logs instances this app does not use", () => {
    expect(
      legacyMigrationResult(
        { code: 0, output: `${JSON.stringify({ skipped })}\n`, error: "" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({ skipped });
  });

  it("fails with the reason when this app's instance stayed unconverted", () => {
    const own = [
      {
        instance: LOCAL_INSTANCE,
        reason: "Another Linger installer is using it.",
      },
    ];
    expect(
      legacyMigrationResult(
        { code: 0, output: JSON.stringify({ skipped: own }), error: "" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({
      skipped: own,
      failure:
        "LingerX could not convert this computer's installation from the earlier Simplex app. Another Linger installer is using it.",
    });
  });

  it("shows every line of an installer that could not start", () => {
    expect(
      legacyMigrationResult(
        { code: 1, output: "", error: "Installer could not start: a\nb: c\n" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({ skipped: [], failure: "Installer could not start: a\nb: c" });
    expect(
      legacyMigrationResult({ code: 0, output: "", error: "" }, LOCAL_INSTANCE),
    ).toEqual({ skipped: [] });
  });
});

it("allows a slow installer runtime lookup and keeps the login deadline", async () => {
  // Native AbortSignal.timeout uses a timer outside Vitest's fake clock.
  const restoreClock = fakeClock({});
  try {
    const runtime = { setupChoice: "pi", environment: {} };
    const signals = new Map<string, AbortSignal>();
    let responseMs = 125_000;
    const api = await InstallerApi.open(
      "http://127.0.0.1:9/#token=abc",
      (input, options) => {
        const pathname = new URL(requestUrlText(input)).pathname;
        if (pathname === "/api/session")
          return Promise.resolve(
            new Response("{}", {
              headers: {
                "set-cookie": "linger_installer_session=s1; Path=/api",
              },
            }),
          );
        const signal = options!.signal!;
        signals.set(pathname, signal);
        return new Promise((resolve, reject) => {
          const reply = setTimeout(
            () => resolve(Response.json(runtime)),
            responseMs,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(reply);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
      1,
    );
    const controller = new AbortController();
    const requests = Promise.allSettled([
      api.runtime(controller.signal),
      api.login(),
    ]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(signals.get(`/api/instances/${LOCAL_INSTANCE}/login`)?.aborted).toBe(
      false,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(signals.get(`/api/instances/${LOCAL_INSTANCE}/login`)?.aborted).toBe(
      true,
    );
    expect(
      signals.get(`/api/instances/${LOCAL_INSTANCE}/runtime`)?.aborted,
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(await requests).toEqual([
      { status: "fulfilled", value: runtime },
      {
        status: "rejected",
        reason: expect.objectContaining({ name: "TimeoutError" }),
      },
    ]);

    const cancelled = api
      .runtime(controller.signal)
      .catch((error: unknown) => error);
    controller.abort(new Error("Desktop stopped"));
    expect(await cancelled).toBe(controller.signal.reason);

    // A lookup that keeps running is waited for, well past the 180 s the
    // desktop once allowed it.
    responseMs = 9 * 60_000;
    const slow = api.runtime(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await expect(slow).resolves.toEqual(runtime);

    responseMs = RUNTIME_LOOKUP_LIMIT_MS + 1;
    const overdue = api
      .runtime(new AbortController().signal)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_LIMIT_MS);
    expect(await overdue).toMatchObject({
      code: "runtime_lookup_timed_out",
      message:
        "Checking the AI runtime on this computer did not finish in time.",
    });
  } finally {
    restoreClock();
  }
});

describe("InstallerApi polling", () => {
  const reset = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("socket hang up"), {
        code: "ECONNRESET",
      }),
    });
  const job = (fields: Record<string, unknown>) =>
    Response.json({
      id: "job",
      instance: LOCAL_INSTANCE,
      createdAt: "2026-11-03T00:00:00Z",
      stage: "images",
      stages: [{ id: "images", state: "running" }],
      ...fields,
    });
  // An installer whose job polls answer from `polls`, in order; a function
  // entry throws, and the last entry repeats.
  const installer = (polls: (Record<string, unknown> | (() => never))[]) => {
    const created: unknown[] = [];
    const posts: string[] = [];
    let reads = 0;
    const fetcher = (async (input: URL, init: RequestInit = {}) => {
      if (init.method === "POST") posts.push(input.pathname);
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      if (input.pathname === "/api/jobs" && init.method === "POST") {
        created.push(JSON.parse(requestBodyText(init.body)));
        return job({ state: "queued" });
      }
      if (input.pathname === "/api/jobs") return Response.json({ items: [] });
      if (input.pathname === "/api/jobs/job") {
        const next = polls[Math.min(reads++, polls.length - 1)]!;
        return typeof next === "function" ? next() : job(next);
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
    return { fetcher, created, posts, reads: () => reads };
  };
  const warnings: Record<string, unknown>[] = [];
  const log = {
    info: () => {},
    warn: (_: string, fields?: Record<string, unknown>) =>
      warnings.push(fields!),
    error: () => {},
  };
  const open = (fetcher: typeof fetch, windowMs = 60_000) =>
    InstallerApi.open("http://127.0.0.1:9/#token=abc", fetcher, 1, log, {
      windowMs,
      maxBackoffMs: 5,
    });
  const plan = { runtime: "codex" } as Parameters<InstallerApi["run"]>[0];

  it("reconnects after a dropped connection and follows the same job", async () => {
    warnings.length = 0;
    const fake = installer([
      () => {
        throw reset();
      },
      { state: "succeeded", origin: "http://localhost:3000" },
    ]);
    const messages: string[] = [];
    const result = await (
      await open(fake.fetcher)
    ).run(plan, new AbortController().signal, (_s, _p, message) =>
      messages.push(message),
    );
    expect(result.origin).toBe("http://localhost:3000");
    expect(fake.created).toHaveLength(1);
    expect(fake.posts).toEqual(["/api/session", "/api/jobs"]);
    expect(messages).toContain("Reconnecting to the installer…");
    expect(warnings).toEqual([
      { stage: "poll_job", job_id: "job", code: "ECONNRESET", attempt: 1 },
    ]);
  });

  it("asks for the runtime again after a dropped connection or fetch's own wait", async () => {
    warnings.length = 0;
    const runtime = { setupChoice: "pi", environment: {} };
    const failures = [
      reset(),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("Headers Timeout Error"), {
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      }),
    ];
    let asked = 0;
    const fetcher = (async (input: URL) => {
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      asked++;
      const failure = failures.shift();
      if (failure) throw failure;
      return Response.json(runtime);
    }) as unknown as typeof fetch;
    await expect(
      (await open(fetcher)).runtime(new AbortController().signal),
    ).resolves.toEqual(runtime);
    expect(asked).toBe(3);
    expect(warnings).toEqual([
      { stage: "runtime", code: "ECONNRESET", attempt: 1 },
      { stage: "runtime", code: "UND_ERR_HEADERS_TIMEOUT", attempt: 2 },
    ]);
  });

  it("names a runtime lookup the installer stopped answering", async () => {
    const fetcher = (async (input: URL) => {
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      throw reset();
    }) as unknown as typeof fetch;
    await expect(
      (await open(fetcher, 30)).runtime(new AbortController().signal),
    ).rejects.toMatchObject({ code: "runtime_lookup_unreachable" });
  });

  it("gives up once the installer stays unreachable", async () => {
    const fake = installer([
      () => {
        throw reset();
      },
    ]);
    await expect(
      (await open(fake.fetcher, 30)).run(
        plan,
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toMatchObject({
      message: "Couldn't reconnect to the installation.",
      code: "installer_unreachable",
    });
    expect(fake.created).toHaveLength(1);
  });

  it("reports a failed job as before", async () => {
    const fake = installer([{ state: "failed", message: "Images broke" }]);
    await expect(
      (await open(fake.fetcher)).run(
        plan,
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow("Images broke");
  });

  it("stops reconnecting when the caller aborts", async () => {
    const controller = new AbortController();
    const fake = installer([
      () => {
        controller.abort();
        throw reset();
      },
    ]);
    await expect(
      (await open(fake.fetcher)).run(plan, controller.signal, () => {}),
    ).rejects.toThrow();
    expect(fake.reads()).toBe(1);
  });
});

describe("unpackArchive", () => {
  it.skipIf(process.platform === "win32")(
    "unpacks a tar.gz archive when the target path traverses a depth-changing symlink",
    async () => {
      const root = tempDirectory();
      const archiveRoot = path.join(root, "app-bundle");
      mkdirSync(archiveRoot, { recursive: true });
      const { bytes } = sourceArchive(archiveRoot);
      const archiveFile = path.join(archiveRoot, "linger.tar.gz");
      writeFileSync(archiveFile, bytes);

      // Reproduces macOS /tmp -> /private/tmp where the symlink path is
      // shallower than its realpath, breaking naive path.relative(unpacked, file).
      const realHome = path.join(root, "private", "tmp", "home");
      mkdirSync(realHome, { recursive: true });
      const symlinkHome = path.join(root, "tmp-link");
      symlinkSync(realHome, symlinkHome);

      const unpacked = path.join(symlinkHome, "unpacked");
      await unpackArchive(archiveFile, unpacked, new AbortController().signal);
      expect(
        existsSync(path.join(unpacked, "scripts", "source-native.mjs")),
      ).toBe(true);
      expect(
        JSON.parse(readFileSync(path.join(unpacked, "package.json"), "utf8")),
      ).toEqual({ name: "linger" });
    },
  );
});

describe("pollDelayMs", () => {
  it("uses fast polling for the first 10s then relaxes to basePollMs without exceeding basePollMs", () => {
    const start = 10_000;
    expect(FAST_POLL_MS).toBe(200);
    expect(FAST_POLL_WINDOW_MS).toBe(10_000);
    expect(pollDelayMs(start, 1_000, start)).toBe(200);
    expect(pollDelayMs(start, 1_000, start + 9_999)).toBe(200);
    expect(pollDelayMs(start, 1_000, start + 10_000)).toBe(1_000);
    expect(pollDelayMs(start, 1_000, start + 30_000)).toBe(1_000);
    expect(pollDelayMs(start, 10, start)).toBe(10);
    expect(pollDelayMs(start, 10, start + 15_000)).toBe(10);
  });
});

describe("LocalServerModule background pre-staging and early prewarm", () => {
  const readPrefetchEvents = (root: string) => {
    const file = path.join(root, "prefetch-events.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            home: string;
            event: string;
            args?: string[];
            runAsNode?: string;
          },
      );
  };

  // Sets up a bundled local source archive plus a directory-layout offline
  // native runtime and bundled TeamHub binary for pre-staging tests.
  const setupBundledArchiveFixture = (
    platform: NodeJS.Platform = "darwin",
    arch = "arm64",
    api = installerApi(),
  ) => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const sha256 = (data: string | Buffer) =>
      createHash("sha256").update(data).digest("hex");
    const target = `${platform}-${arch}`;
    const f = fixture(
      {
        platform,
        arch,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
      },
      {},
      (home) => {
        const installer = path.join(path.dirname(home), "installer");
        mkdirSync(path.join(installer, "source"), { recursive: true });
        writeFileSync(
          path.join(installer, "source", "linger.tar.gz"),
          archive.bytes,
        );
        const bundle = path.join(installer, "native", `runtime-${target}`);
        mkdirSync(path.join(bundle, "runtime", "web"), { recursive: true });
        const files = JSON.stringify({
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: archive.sha256,
          files: {},
        });
        writeFileSync(path.join(bundle, "runtime", "files.json"), files);
        writeFileSync(
          path.join(bundle, "runtime", "web", "static-host.mjs"),
          "",
        );
        writeFileSync(
          path.join(bundle, "manifest.json"),
          JSON.stringify({
            target,
            sourceCommit: "a".repeat(40),
            sourceArchiveSha256: archive.sha256,
            layout: "directory",
            directory: { file: "runtime/files.json", sha256: sha256(files) },
          }),
        );
        const teamhubDir = path.join(installer, "native", `teamhub-${target}`);
        mkdirSync(teamhubDir, { recursive: true });
        const ext = platform === "win32" ? ".exe" : "";
        const binaries: Record<
          string,
          { file: string; sha256: string; bytes: number }
        > = {};
        for (const cmd of ["teamhub", "migrate", "account"]) {
          const file = `${cmd}${ext}`;
          const binBytes = Buffer.from(`#!/bin/sh\n# ${cmd}\n`);
          writeFileSync(path.join(teamhubDir, file), binBytes, {
            mode: 0o755,
          });
          binaries[cmd] = {
            file,
            sha256: sha256(binBytes),
            bytes: binBytes.length,
          };
        }
        writeFileSync(
          path.join(teamhubDir, "manifest.json"),
          JSON.stringify({
            target,
            sourceCommit: "a".repeat(40),
            sourceArchiveSha256: archive.sha256,
            goVersion: "1.24.0",
            binaries,
          }),
        );
      },
      api,
      root,
    );
    return { ...f, archive };
  };

  it("silently pre-stages bundled source and native runtime during inspect() and joins on begin() with granular timings", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = setupBundledArchiveFixture("linux", "x64");
    const phases: string[] = [];
    const progresses: number[] = [];
    f.bus.on("local-server.changed", () => {
      const s = f.module.status();
      phases.push(s.phase);
      progresses.push(s.progress);
    });
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(info).toHaveBeenCalledWith(
          "local_server.prestage",
          expect.objectContaining({ status: "completed" }),
        ),
      );
      // Silent pre-staging must never mutate phase/progress or emit installing.
      expect(f.module.status().phase).toBe("idle");
      expect(f.module.status().progress).toBe(0);
      expect(phases).not.toContain("installing");
      expect(progresses.every((p) => p === 0)).toBe(true);

      const stagedRepo = path.join(
        f.home,
        "desktop",
        "source",
        f.archive.sha256.slice(0, 16),
      );
      expect(
        existsSync(path.join(stagedRepo, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        existsSync(
          path.join(stagedRepo, ".simplexai-runtime/offline/files.json"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(stagedRepo, ".simplexai-runtime/prebuilt/teamhub"),
        ),
      ).toBe(true);

      // Granular timings were logged with prestage: true.
      const timingCalls = () =>
        info.mock.calls
          .filter(([event]) => event === "local_server.timing")
          .map(([, fields]) => fields as Record<string, unknown>);
      const prestageSteps = timingCalls()
        .filter((fields) => fields.prestage === true)
        .map((fields) => fields.step);
      expect(prestageSteps).toEqual(
        expect.arrayContaining([
          "teamhub_binaries",
          "native_runtime",
          "native_runtime_cp",
          "native_runtime_verify",
          "native_runtime_xattr",
          "native_runtime_publish",
          "native_runtime_mark_verified",
        ]),
      );

      // Subsequent begin() joins the completed pre-stage without duplicating
      // native_runtime copy/unpack steps.
      const cpCountBefore = timingCalls().filter(
        (fields) => fields.step === "native_runtime_cp",
      ).length;
      expect(cpCountBefore).toBe(1);

      await f.module.begin();
      expect(f.module.status().phase).toBe("ready");
      expect(info).toHaveBeenCalledWith(
        "local_server.prestage",
        expect.objectContaining({ status: "joined" }),
      );
      const cpCountAfter = timingCalls().filter(
        (fields) => fields.step === "native_runtime_cp",
      ).length;
      expect(cpCountAfter).toBe(1);
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await f.host.stop("quit");
    }
  });

  it("does not pre-stage remote URL sourceArchive or developer checkout during inspect()", async () => {
    const info = vi.spyOn(silentLog, "info");
    const fetchMock = vi.fn(async () => {
      throw new Error("remote archive must not be fetched during inspect");
    }) as unknown as typeof fetch;
    const remote = fixture({
      sourceArchive: {
        url: "https://downloads.example/linger.tar.gz",
        sha256: "a".repeat(64),
      },
      fetch: fetchMock,
    });
    const dev = fixture(withCheckout, {}, checkout);
    await remote.host.start();
    await dev.host.start();
    try {
      remote.module.inspect();
      dev.module.inspect();
      await waitForInstaller(() =>
        expect(remote.module.status().localModels.state).toBe("checked"),
      );
      await waitForInstaller(() =>
        expect(dev.module.status().localModels.state).toBe("checked"),
      );
      expect(fetchMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(remote.home, "desktop", "source"))).toBe(
        false,
      );
      expect(info).not.toHaveBeenCalledWith(
        "local_server.prestage",
        expect.anything(),
      );
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await remote.host.stop("quit");
      await dev.host.stop("quit");
    }
  });

  it("aborts in-flight pre-staging on cancelPrestage() without leaving .partial directories", async () => {
    const info = vi.spyOn(silentLog, "info");
    // 1. Abort in-flight pre-stage via cancelPrestage() while rename is paused,
    //    verifying .partial is cleaned up and final directory is not published.
    let releaseRename!: () => void;
    let renameEntered!: () => void;
    const renameReady = new Promise<void>((resolve) => {
      renameEntered = resolve;
    });
    const f = setupBundledArchiveFixture("linux", "x64");
    const blocked = new LocalServerModule({
      home: f.home,
      version: APP_VERSION,
      installerDirectory: path.join(f.root, "installer"),
      platform: "linux",
      arch: "x64",
      pollMs: 10,
      freeBytes: 1,
      sourceArchive: {
        file: "source/linger.tar.gz",
        sha256: f.archive.sha256,
      },
      signIn: f.signIn,
      rename: async (from, to) => {
        renameEntered();
        await new Promise<void>((resolve) => {
          releaseRename = resolve;
        });
        await rename(from, to);
      },
    });
    const bus = new EventBus();
    const host = testHost(
      [
        {
          ...stubModule("WindowManager"),
          setServer: vi.fn(() => true),
          prewarmAssets: vi.fn(async () => {}),
          preloadAuthenticated: vi.fn(),
        } as never,
        {
          ...stubModule("Enrollment"),
          enroll: vi.fn(async () => {}),
          unenroll: vi.fn(async () => {}),
          syncLocalGatewayUrl: vi.fn(() => false),
        } as never,
        blocked,
      ],
      {},
      bus,
    );
    await host.start();
    try {
      blocked.inspect();
      await renameReady;
      blocked.cancelPrestage();
      releaseRename();
      await waitForInstaller(() =>
        expect(info).toHaveBeenCalledWith(
          "local_server.prestage",
          expect.objectContaining({ status: "aborted" }),
        ),
      );
      const sourceRoot = path.join(f.home, "desktop", "source");
      const entries = existsSync(sourceRoot) ? readdirSync(sourceRoot) : [];
      expect(entries.some((entry) => entry.endsWith(".partial"))).toBe(false);
      // Because cancelPrestage() aborted before teamhub/native_runtime ran,
      // the offline runtime directory was never published either.
      const stagedRepo = path.join(sourceRoot, f.archive.sha256.slice(0, 16));
      expect(
        existsSync(path.join(stagedRepo, ".simplexai-runtime/offline")),
      ).toBe(false);
      expect(
        existsSync(path.join(stagedRepo, ".simplexai-runtime/offline.partial")),
      ).toBe(false);
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await host.stop("quit");
    }
  });

  it("never pre-fetches the model gateway on inspect(), checkByok() or listByokModels(); installs fetch it only when used", async () => {
    const f = fixture(withCheckout, {}, checkout);
    writeFileSync(path.join(f.root, "prefetch-track"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels?.state).not.toMatch(
          /^(checking|unchecked)$/,
        ),
      );
      await f.module.checkByok({
        runtime: "codex",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/responses",
        apiKey: "k",
        modelId: "m",
        protocol: "openai-responses",
      });
      expect(f.module.status().byokCheck?.state).toBe("ready");
      await f.module.listByokModels({
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
      });
      expect(f.module.status().byokModels?.state).toBe("ready");
      await f.module.begin({ runtime: "claude" });
      expect(readPrefetchEvents(f.root)).toEqual([]);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("preserves listByokModels error code and surfaces redacted stderr diagnostics when a headless BYOK command crashes without stdout JSON", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    try {
      await f.module.listByokModels({
        baseUrl: "https://owner-fail.example",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokModels).toEqual({
        state: "failed",
        code: "LOCALMODELS_STATE_OWNER_UNSAFE",
        message:
          "Runtime state has a foreign or unreadable owner. Reset ownership.",
      });

      await f.module.listByokModels({
        baseUrl: "https://stderr-crash.example",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokModels).toMatchObject({
        state: "failed",
        code: "LOCALMODELS_STATE_OWNER_UNSAFE",
        message: expect.stringContaining(
          "Runtime state has a foreign or unreadable owner",
        ),
      });

      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        apiKey: "opaque-desktop-secret-555",
        modelId: "stderr-owner-crash",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokCheck).toMatchObject({
        state: "failed",
        code: "LOCALMODELS_STATE_OWNER_UNSAFE",
        message: expect.stringContaining(
          "Runtime state has a foreign or unreadable owner",
        ),
      });

      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        apiKey: "opaque-desktop-secret-555",
        modelId: "stderr-secret-crash",
        protocol: "openai-chat",
      });
      const secretCheck = f.module.status().byokCheck;
      expect(secretCheck?.state).toBe("failed");
      if (secretCheck?.state === "failed") {
        expect(secretCheck.message).not.toContain("opaque-desktop-secret-555");
        expect(secretCheck.message).not.toContain("sk-secret123");
        expect(secretCheck.message).not.toContain("u:p");
        expect(secretCheck.message).not.toContain("xyz");
        expect(secretCheck.message).toContain("[REDACTED]");
      }

      // Secret straddling the 32 KiB tail boundary never leaks its suffix.
      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        modelId: "stderr-bisected-secret",
        protocol: "openai-chat",
      });
      const bisectedCheck = f.module.status().byokCheck;
      expect(bisectedCheck?.state).toBe("failed");
      if (bisectedCheck?.state === "failed") {
        expect(bisectedCheck.message).not.toContain(
          "123456789abcdefghijklmnop",
        );
        expect(bisectedCheck.message).not.toContain("sk-bisect");
      }

      // Surrogate pair straddling the 32 KiB boundary never yields lone surrogates.
      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        modelId: "stderr-surrogate-cut",
        protocol: "openai-chat",
      });
      const surrogateCheck = f.module.status().byokCheck;
      expect(surrogateCheck?.state).toBe("failed");
      if (surrogateCheck?.state === "failed") {
        expect(surrogateCheck.message).toBe("bad state");
        expect(surrogateCheck.message).not.toMatch(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
        );
      }

      // Head-anchored owner refusal followed by >32 KiB noise still surfaces guidance.
      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        modelId: "stderr-head-owner-crash",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokCheck).toMatchObject({
        state: "failed",
        code: "LOCALMODELS_STATE_OWNER_UNSAFE",
        message: expect.stringContaining(
          "Runtime state has a foreign or unreadable owner",
        ),
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("sanitizes non-finite, non-positive, and unsafe contextWindow values in checkByok and listByokModels", async () => {
    const f = fixture(withCheckout, {}, checkout);
    writeFileSync(
      path.join(f.root, "installer", "installer.js"),
      String.raw`
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--check-byok")) {
  const byok = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  const rawByModel = {
    "cw-inf": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-inf","contextWindow":1e309}',
    "cw-neg-inf": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-neg-inf","contextWindow":-1e309}',
    "cw-zero": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-zero","contextWindow":0}',
    "cw-neg": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-neg","contextWindow":-4096}',
    "cw-frac-zero": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-frac-zero","contextWindow":0.5}',
    "cw-unsafe": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-unsafe","contextWindow":1e20}',
    "cw-valid": '{"ok":true,"protocol":"openai-chat","url":"https://byok.example/v1/chat/completions","modelId":"cw-valid","contextWindow":200000}',
  };
  process.stdout.write((rawByModel[byok.modelId] || '{"ok":false}') + "\n");
  process.exit(0);
}
if (args.includes("--list-byok-models")) {
  process.stdout.write(
    '{"url":"https://byok.example/v1/models","models":[' +
      '{"id":"m-inf","contextWindow":1e309},' +
      '{"id":"m-neg-inf","contextWindow":-1e309},' +
      '{"id":"m-zero","contextWindow":0},' +
      '{"id":"m-neg","contextWindow":-1},' +
      '{"id":"m-frac-zero","contextWindow":0.5},' +
      '{"id":"m-unsafe","contextWindow":1e20},' +
      '{"id":"m-valid","name":"Valid","contextWindow":200000}' +
    ']}\n',
  );
  process.exit(0);
}
process.exit(0);
`,
    );
    await f.host.start();
    try {
      for (const modelId of [
        "cw-inf",
        "cw-neg-inf",
        "cw-zero",
        "cw-neg",
        "cw-frac-zero",
        "cw-unsafe",
      ]) {
        await f.module.checkByok({
          runtime: "pi",
          baseUrl: "https://byok.example",
          path: "/v1",
          endpoint: "/chat/completions",
          modelId,
          protocol: "openai-chat",
        });
        expect(f.module.status().byokCheck).toEqual({
          state: "ready",
          protocol: "openai-chat",
          url: "https://byok.example/v1/chat/completions",
          modelId,
          contextWindow: 131_072,
        });
      }

      await f.module.checkByok({
        runtime: "pi",
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        modelId: "cw-valid",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokCheck).toEqual({
        state: "ready",
        protocol: "openai-chat",
        url: "https://byok.example/v1/chat/completions",
        modelId: "cw-valid",
        contextWindow: 200_000,
      });

      await f.module.listByokModels({
        baseUrl: "https://byok.example",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
      });
      expect(f.module.status().byokModels).toEqual({
        state: "ready",
        url: "https://byok.example/v1/models",
        models: [
          { id: "m-inf" },
          { id: "m-neg-inf" },
          { id: "m-zero" },
          { id: "m-neg" },
          { id: "m-frac-zero" },
          { id: "m-unsafe" },
          { id: "m-valid", name: "Valid", contextWindow: 200_000 },
        ],
      });
    } finally {
      await f.host.stop("quit");
    }
  });

  it("triggers early prewarmAssets once when services succeed without preloading authenticated window before enroll, and overlaps installer_runtime with sign_in_as", async () => {
    const info = vi.spyOn(silentLog, "info");
    let releaseRuntime!: () => void;
    const api = installerApi(
      [],
      {
        state: "succeeded",
        origin: "http://localhost:3000",
        stages: [
          { id: "services", state: "succeeded" },
          { id: "account", state: "succeeded" },
        ],
      },
      Response.json({ recommendation: "claude" }),
      [
        {
          state: "running",
          stage: "account",
          stages: [
            { id: "services", state: "succeeded" },
            { id: "account", state: "running" },
          ],
        },
        {
          state: "running",
          stage: "account",
          stages: [
            { id: "services", state: "succeeded" },
            { id: "account", state: "running" },
          ],
        },
      ],
    );
    api.runtime.lookup = new Promise<void>((resolve) => {
      releaseRuntime = resolve;
    });
    const order: string[] = [];
    const f = fixture(withCheckout, {}, checkout, api);
    f.prewarmAssets.mockImplementation(async () => {
      order.push("prewarmAssets");
    });
    f.signIn.mockImplementation(async () => {
      order.push("signIn");
    });
    f.enroll.mockImplementation(async () => {
      order.push("enroll");
    });
    f.preloadAuthenticated.mockImplementation(() => {
      order.push("preloadAuthenticated");
    });
    await f.host.start();
    try {
      const installing = f.module.begin();
      // Early prewarm fires during polling, and sign_in_as overlaps while
      // installer_runtime is still pending — neither enroll nor
      // preloadAuthenticated has run yet.
      await waitForInstaller(() => expect(api.runtime.asked).toBe(1));
      await waitForInstaller(() => expect(f.signIn).toHaveBeenCalledOnce());
      expect(f.prewarmAssets).toHaveBeenCalledOnce();
      expect(f.prewarmAssets).toHaveBeenCalledWith("http://localhost:3000");
      expect(f.enroll).not.toHaveBeenCalled();
      expect(f.preloadAuthenticated).not.toHaveBeenCalled();

      releaseRuntime();
      await installing;

      expect(f.module.status().phase).toBe("ready");
      // Deduplicated: prewarmAssets was NOT called a second time after job end.
      expect(f.prewarmAssets).toHaveBeenCalledOnce();
      expect(order).toEqual([
        "prewarmAssets",
        "signIn",
        "enroll",
        "preloadAuthenticated",
      ]);
      const timedSteps = info.mock.calls
        .filter(([event]) => event === "local_server.timing")
        .map(([, fields]) => (fields as { step: string }).step);
      expect(timedSteps).toEqual(
        expect.arrayContaining(["installer_runtime", "sign_in_as"]),
      );
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await f.host.stop("quit");
    }
  });

  it("serializes a new same-home install behind a cancelled pre-stage's cleanup so .partial never races", async () => {
    const info = vi.spyOn(silentLog, "info");
    let releaseFirstRename!: () => void;
    let firstRenameEntered!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      firstRenameEntered = resolve;
    });
    let renameCalls = 0;
    const api = installerApi();
    const base = setupBundledArchiveFixture("linux", "x64", api);
    const mod = new LocalServerModule({
      home: base.home,
      version: APP_VERSION,
      installerDirectory: path.join(base.root, "installer"),
      platform: "linux",
      arch: "x64",
      pollMs: 10,
      freeBytes: 1,
      sourceArchive: {
        file: "source/linger.tar.gz",
        sha256: base.archive.sha256,
      },
      signIn: base.signIn,
      serverIdentity: async (_h, origin) => ({
        origin,
        teamhub: TEAMHUB,
        key: KEY,
      }),
      proveServer: async () => {},
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        return api.handle(url, init);
      },
      rename: async (from, to) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          firstRenameEntered();
          await new Promise<void>((resolve) => {
            releaseFirstRename = resolve;
          });
          // Simulate an interrupted publish so the first task's finally block
          // removes `${directory}.partial` after cancellation.
          throw new Error("interrupted");
        }
        await rename(from, to);
      },
    });
    const bus = new EventBus();
    const host = testHost(
      [
        {
          ...stubModule("WindowManager"),
          setServer: vi.fn(() => true),
          prewarmAssets: vi.fn(async () => {}),
          preloadAuthenticated: vi.fn(),
        } as never,
        {
          ...stubModule("Enrollment"),
          enroll: vi.fn(async () => {}),
          unenroll: vi.fn(async () => {}),
          syncLocalGatewayUrl: vi.fn(() => false),
        } as never,
        mod,
      ],
      {},
      bus,
    );
    await host.start();
    try {
      mod.inspect();
      await firstReady;
      // Cancel pre-staging while its first task still holds `.partial`, then
      // immediately start begin() on the same default home.
      mod.cancelPrestage();
      const installing = mod.begin();
      await delay(60);
      // The foreground install must wait for the cancelled pre-stage to finish
      // cleaning up `.partial` before starting a new extraction/rename.
      expect(renameCalls).toBe(1);

      releaseFirstRename();
      await installing;

      expect(mod.status().phase).toBe("ready");
      expect(renameCalls).toBeGreaterThanOrEqual(2);
      const stagedRepo = path.join(
        base.home,
        "desktop",
        "source",
        base.archive.sha256.slice(0, 16),
      );
      expect(
        existsSync(path.join(stagedRepo, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(existsSync(`${stagedRepo}.partial`)).toBe(false);
    } finally {
      restoreSpyIfCurrent(silentLog, "info", info);
      await host.stop("quit");
    }
  });

  it("checks Windows private-path safety before silently pre-staging and writes nothing on refusal", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const checkPrivateLocation = vi.fn(async () => {
      throw Object.assign(new Error("unsafe ancestor ACL"), {
        code: "WINDOWS_PRIVATE_PATH_UNSAFE",
        reason: "UNSAFE_PARENT_ACCESS",
      });
    });
    const f = fixture(
      {
        platform: "win32",
        arch: "x64",
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        checkPrivateLocation,
      },
      {},
      (home) => {
        const installer = path.join(path.dirname(home), "installer");
        mkdirSync(path.join(installer, "source"), { recursive: true });
        writeFileSync(
          path.join(installer, "source", "linger.tar.gz"),
          archive.bytes,
        );
      },
      installerApi(),
      root,
    );
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(warn).toHaveBeenCalledWith(
          "local_server.prestage",
          expect.objectContaining({ status: "failed" }),
        ),
      );
      expect(checkPrivateLocation).toHaveBeenCalledWith(f.home);
      expect(existsSync(path.join(f.home, "desktop", "source"))).toBe(false);
      expect(f.module.status().phase).toBe("idle");
      expect(f.module.status().refusal).toBeUndefined();
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it.skipIf(process.platform === "win32")(
    "runChild waits for child close before rejecting when aborted on SIGTERM",
    async () => {
      const dir = tempDirectory();
      const startedFile = path.join(dir, "started");
      const exitedFile = path.join(dir, "exited");
      const script = [
        `const fs = require("node:fs");`,
        `process.on("SIGTERM", () => {`,
        `  setTimeout(() => { fs.writeFileSync(${JSON.stringify(exitedFile)}, "1"); process.exit(0); }, 150);`,
        `});`,
        `fs.writeFileSync(${JSON.stringify(startedFile)}, "1");`,
        `setInterval(() => {}, 1000);`,
      ].join("\n");
      const controller = new AbortController();
      const running = runChild(
        process.execPath,
        ["-e", script],
        dir,
        controller.signal,
      );
      await waitForInstaller(() => expect(existsSync(startedFile)).toBe(true));
      controller.abort(new Error("stop-now"));
      await expect(running).rejects.toThrow("stop-now");
      // runChild must NOT have rejected before the child finished its 150ms
      // cleanup and closed.
      expect(existsSync(exitedFile)).toBe(true);
    },
  );

  it("removes TEAMHUB_BINARY_DIRECTORY when aborted after installTeamhubBinaries wrote manifest.json and before unquarantine completes", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = setupBundledArchiveFixture("linux", "x64");
    const realInstall = teamhubBinaries.installTeamhubBinaries;
    let abortedOnce = false;
    const spy = vi
      .spyOn(teamhubBinaries, "installTeamhubBinaries")
      .mockImplementation(async (...args) => {
        const state = await realInstall(...args);
        if (!abortedOnce && state === "installed") {
          abortedOnce = true;
          f.module.cancelPrestage();
        }
        return state;
      });
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(info).toHaveBeenCalledWith(
          "local_server.prestage",
          expect.objectContaining({ status: "aborted" }),
        ),
      );
      expect(abortedOnce).toBe(true);
      const stagedRepo = path.join(
        f.home,
        "desktop",
        "source",
        f.archive.sha256.slice(0, 16),
      );
      const prebuiltDir = path.join(stagedRepo, ".simplexai-runtime/prebuilt");
      // Prebuilt directory was cleaned up so the next run reinstalls and
      // completes unquarantine instead of seeing a stale manifest.json.
      expect(existsSync(prebuiltDir)).toBe(false);

      restoreSpyIfCurrent(teamhubBinaries, "installTeamhubBinaries", spy);
      await f.module.begin();
      expect(f.module.status().phase).toBe("ready");
      expect(existsSync(path.join(prebuiltDir, "teamhub"))).toBe(true);
      expect(info).toHaveBeenCalledWith(
        "local_server.teamhub_binaries",
        expect.objectContaining({ target: "linux-x64" }),
      );
    } finally {
      restoreSpyIfCurrent(teamhubBinaries, "installTeamhubBinaries", spy);
      restoreSpyIfCurrent(silentLog, "info", info);
      await f.host.stop("quit");
    }
  });
});

// The installer's headless setup commands, answered from `answers` by their
// first argument; each call is kept.
const setupCommands = (
  answers: Record<string, Record<string, unknown>[]> = {},
  onCall: (args: readonly string[]) => void = () => undefined,
) => {
  const calls: { args: string[] }[] = [];
  const run: SetupCommandRunner = async (args, options) => {
    calls.push({ args: [...args] });
    onCall(args);
    for (const line of answers[args[0]!] ?? []) options.onLine(line);
    return {
      write: () => undefined,
      stop: () => undefined,
      done: Promise.resolve(0),
    };
  };
  return { run, calls };
};

const SIGNED_IN_BOTH = {
  "--runtime-status": [
    {
      runtimes: [
        { runtime: "codex", installed: true, signedIn: true },
        { runtime: "claude", installed: true, signedIn: true },
        { runtime: "pi", installed: false, signedIn: false },
      ],
    },
  ],
};

describe("LocalServerModule setup sources", () => {
  it("installs a subscription with Codex by default and links Claude Code", async () => {
    const commands = setupCommands(SIGNED_IN_BOTH);
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "codex",
      origin: "http://localhost:3000",
    });
    api.runtime.setupChoice = "codex";
    api.runtime.environment = { LINGER_CODEX_PATH: "/opt/codex/codex" };
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    expect(f.module.status().runtimes).toBeUndefined();
    await f.module.setupRuntimes().check();
    expect(f.module.status().runtimes?.map((row) => row.signedIn)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    await f.module.beginSetup({ runtime: "subscription" });
    expect(f.api.created).toEqual([
      {
        instance: LOCAL_INSTANCE,
        setupChoice: "codex",
        linkedRuntimes: ["claude"],
      },
    ]);
    // The installer creates the owner with its generated sign-in, as
    // Quick Install does.
    expect(
      commands.calls.map((call) => call.args[0]).filter(Boolean),
    ).not.toContain("--owner-account");
    expect(f.module.status().phase).toBe("ready");
    expect(f.host.ctx.config.get().preferredRuntime).toBe("codex");
    await f.host.stop("quit");
  });

  it("refuses a subscription with nothing signed in", async () => {
    const commands = setupCommands({
      "--runtime-status": [
        {
          runtimes: [
            { runtime: "codex", installed: false, signedIn: false },
            { runtime: "claude", installed: true, signedIn: false },
            { runtime: "pi", installed: true, signedIn: false },
          ],
        },
      ],
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      checkout,
    );
    await f.host.start();
    await f.module.setupRuntimes().check();
    await expect(
      f.module.beginSetup({ runtime: "subscription" }),
    ).rejects.toThrow("Sign in to Claude Code or Codex first.");
    expect(f.api.created).toEqual([]);
    await f.host.stop("quit");
  });

  it("installs BYOK on Pi without downloading a local model", async () => {
    const commands = setupCommands({
      "--download-local-model": [{ outcome: { state: "done" } }],
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        model: { name: "qwen3-8b", library: "qwen3-8b:Q4_K_M" },
      }),
    );
    const byok = {
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/chat/completions",
      protocol: "openai-chat" as const,
      modelId: "m",
      runtime: "pi" as const,
    };
    await f.module.beginSetup({ runtime: "pi", byok });
    expect(
      commands.calls.filter(
        (call) => call.args[0] === "--download-local-model",
      ),
    ).toEqual([]);
    expect(f.module.status().backgroundModel).toBeUndefined();
    expect(f.api.created).toEqual([
      expect.objectContaining({ setupChoice: "pi", byok }),
    ]);
    expect(f.api.created[0]).not.toHaveProperty("localModel");
    await f.host.stop("quit");
  });

  const PICKER_MODELS = [
    {
      library: "inkling-2-mini:UD-Q4_K_M",
      name: "Inkling 2 Mini",
      publisher: "Thinking Machines",
      quant: "UD-Q4_K_M",
      family: "other",
      featured: true,
      sourceOrg: "thinkingmachines",
      quality: 54,
      decodeTokS: 63.2,
      downloadBytes: 17252349088,
      memoryBytes: 26164568756,
      fits: true,
      recommended: true,
      role: "smartest",
    },
    {
      library: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      name: "Inkling 2 Mini",
      quant: "UD-IQ3_XXS",
      downloadBytes: 12305115264,
      memoryBytes: 24005334676,
      fits: true,
      role: "fastest",
    },
    {
      library: "qwen3.8-flash-next-iq2xs:GSQ-RCO-IQ2_XS",
      name: "Qwen3.8 Flash Next",
      quant: "GSQ-RCO-IQ2_XS",
      family: "qwen",
      downloadBytes: 68933635968,
      memoryBytes: 73749164887,
      fits: false,
      tooLarge: true,
      needsMemoryBytes: 69513662903,
    },
    // Malformed rows never reach the page.
    {
      library: "../escape:x",
      name: "Bad",
      quant: "x",
      downloadBytes: 1,
      memoryBytes: 1,
      fits: true,
    },
    { library: "ok:Q4", name: "No sizes", quant: "Q4", fits: true },
  ];
  const withPicker = (home: string) => {
    checkout(home);
    writeFileSync(path.join(home, "library-model"), "inkling-2-mini:UD-Q4_K_M");
    writeFileSync(
      path.join(home, "library-models"),
      JSON.stringify(PICKER_MODELS),
    );
  };

  it("keeps a model's publisher organization only when it is a plain slug", () => {
    const row = {
      library: "ling-lite:Q4_K_M",
      name: "Ling Lite",
      quant: "Q4_K_M",
      downloadBytes: 1,
      memoryBytes: 1,
      fits: true,
    };
    expect(
      setupModelOptions([
        { ...row, sourceOrg: "inclusionai" },
        { ...row, sourceOrg: "../model-logo" },
        { ...row, sourceOrg: "Inclusion AI" },
        { ...row, sourceOrg: 7 },
      ]).map((option) => option.sourceOrg),
    ).toEqual(["inclusionai", undefined, undefined, undefined]);
    expect(
      setupModelOptions([
        {
          ...row,
          engine: "llama.cpp",
          engineLabel: "llama.cpp b12588 · Metal",
        },
        {
          ...row,
          engine: "polystrata",
          engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
        },
        { ...row, engine: "future", engineLabel: "x".repeat(121) },
      ]).map((option) => ({
        engine: option.engine,
        engineLabel: option.engineLabel,
      })),
    ).toEqual([
      { engine: "llama.cpp", engineLabel: "llama.cpp b12588 · Metal" },
      {
        engine: "polystrata",
        engineLabel: "PolyStrata 0.2.20-poly.9 · Metal",
      },
      { engine: undefined, engineLabel: undefined },
    ]);
  });

  it("keeps colon-less models whose quant is empty while rejecting invalid quant values", () => {
    const base = {
      library: "Whisper-Large-v3",
      name: "Whisper Large v3",
      downloadBytes: 1,
      memoryBytes: 1,
      fits: true,
    };
    expect(
      setupModelOptions([
        { ...base, quant: "" },
        { ...base, quant: "q".repeat(61) },
        { ...base, quant: 42 },
      ]),
    ).toEqual([
      {
        library: "Whisper-Large-v3",
        name: "Whisper Large v3",
        quant: "",
        downloadBytes: 1,
        memoryBytes: 1,
        fits: true,
      },
    ]);
  });

  it("preserves engine, hybrid RAM, context, and catalog v2 metadata while dropping unknown enums", () => {
    const [valid, sanitized] = setupModelOptions([
      {
        library: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
        name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
        displayName: "Inkling 2 Mini",
        groupId: "inkling-2-mini",
        quant: "GSQ-RCO-IQ3_S",
        engine: "polystrata",
        engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
        engineDisplayName: "PolyStrata",
        hostRamBytes: 1_288_490_188,
        contextTokens: 131_072,
        fit: "gpu",
        offloadMode: "hybrid_gpu_ram",
        suitabilityRank: 1,
        bestForHost: true,
        bestForTier: true,
        quantMethod: "gsq_rco",
        bitsPerWeight: 3.5,
        quantFidelity: "high_fidelity_compact",
        recommendationReasons: [
          "polystrata_engine",
          "smaller_footprint",
          "unknown_future_code",
        ],
        baselineComparison: {
          referenceQuant: "UD-Q4_K_XL",
          downloadSavedBytes: 6_206_228_070,
          memorySavedBytes: 5_476_083_302,
          contextDeltaTokens: 0,
        },
        downloadBytes: 11_424_613_007,
        memoryBytes: 9_556_302_233,
        fits: true,
      },
      {
        library: "other:Q4_K_M",
        name: "Other",
        groupId: "../bad",
        quant: "Q4_K_M",
        engine: "future-engine",
        bestForTier: "yes",
        quantFidelity: "invented_tier",
        downloadBytes: 1,
        memoryBytes: 1,
        fits: true,
      },
    ]);
    expect(valid).toMatchObject({
      displayName: "Inkling 2 Mini",
      groupId: "inkling-2-mini",
      engine: "polystrata",
      engineLabel: "PolyStrata 0.2.20-poly.9 · CUDA",
      engineDisplayName: "PolyStrata",
      hostRamBytes: 1_288_490_188,
      contextTokens: 131_072,
      fit: "gpu",
      offloadMode: "hybrid_gpu_ram",
      suitabilityRank: 1,
      bestForHost: true,
      bestForTier: true,
      quantMethod: "gsq_rco",
      bitsPerWeight: 3.5,
      quantFidelity: "high_fidelity_compact",
      recommendationReasons: ["polystrata_engine", "smaller_footprint"],
      baselineComparison: {
        referenceQuant: "UD-Q4_K_XL",
        downloadSavedBytes: 6_206_228_070,
        memorySavedBytes: 5_476_083_302,
        contextDeltaTokens: 0,
      },
    });
    expect(sanitized?.groupId).toBeUndefined();
    expect(sanitized?.engine).toBeUndefined();
    expect(sanitized?.bestForTier).toBeUndefined();
    expect(sanitized?.quantFidelity).toBeUndefined();
  });

  it("preserves unavailableCode and memoryKind on unfitting options and strips unknown or stale values", () => {
    const base = {
      name: "Model",
      quant: "Q4_K_M",
      downloadBytes: 1,
      memoryBytes: 1,
    };
    const rows = setupModelOptions([
      {
        ...base,
        library: "vram:Q4_K_M",
        fits: false,
        tooLarge: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
      },
      {
        ...base,
        library: "igpu:Q4_K_M",
        fits: false,
        tooLarge: true,
        unavailableCode: "GPU_UNSUPPORTED",
      },
      {
        ...base,
        library: "unknown:Q4_K_M",
        fits: false,
        tooLarge: true,
        unavailableCode: "FUTURE_CODE",
        memoryKind: "hbm",
      },
      {
        ...base,
        library: "stale-fitting:Q4_K_M",
        fits: true,
        unavailableCode: "MEMORY_INSUFFICIENT",
        memoryKind: "vram",
      },
    ]);
    expect(rows[0]).toMatchObject({
      library: "vram:Q4_K_M",
      unavailableCode: "MEMORY_INSUFFICIENT",
      memoryKind: "vram",
    });
    expect(rows[1]).toMatchObject({
      library: "igpu:Q4_K_M",
      unavailableCode: "GPU_UNSUPPORTED",
    });
    expect(rows[1]?.memoryKind).toBeUndefined();
    expect(rows[2]?.unavailableCode).toBeUndefined();
    expect(rows[2]?.memoryKind).toBeUndefined();
    expect(rows[3]?.unavailableCode).toBeUndefined();
    expect(rows[3]?.memoryKind).toBeUndefined();
  });

  it("lists the kit's models, prices a pick and installs exactly that model", async () => {
    // A 1 MiB model keeps the install's free-space check off the host disk.
    const commands = setupCommands({
      "--check-local-model": [
        {
          library: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
          fits: true,
          memoryBytes: 24e9,
          downloadBytes: 12.3e9,
          diskBytes: 1024 ** 2,
          diskFreeBytes: 400e9,
        },
      ],
    });
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "local-models",
      origin: "http://localhost:3000",
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      withPicker,
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        totalMemoryBytes: 68719476736,
        availableMemoryBytes: 41231686041,
      }),
    );
    const check = f.module.status().localModels;
    const listed = check.state === "checked" ? check.models : undefined;
    expect(listed).toEqual(PICKER_MODELS.slice(0, 3));
    await f.module.checkModel("inkling-2-mini-iq3xxs:UD-IQ3_XXS");
    expect(commands.calls).toContainEqual({
      args: ["--check-local-model", "inkling-2-mini-iq3xxs:UD-IQ3_XXS"],
    });
    expect(f.module.status().modelCheck).toEqual({
      library: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      state: "checked",
      fits: true,
      memoryBytes: 24e9,
      downloadBytes: 12.3e9,
      diskBytes: 1024 ** 2,
      diskFreeBytes: 400e9,
    });
    // Only a model the check listed is priced.
    await expect(f.module.checkModel("other:Q4")).rejects.toThrow(
      "Pick a model this computer offers.",
    );
    await f.module.beginSetup({
      runtime: "local",
      localModel: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
    });
    expect(f.api.created).toEqual([
      expect.objectContaining({
        setupChoice: "local-models",
        localModel: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      }),
    ]);
    await f.host.stop("quit");
  });

  it("holds the install when the disk has no room for the picked model", async () => {
    const commands = setupCommands({
      "--check-local-model": [
        {
          library: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
          fits: true,
          diskBytes: 9e15,
        },
      ],
    });
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "local-models",
      origin: "http://localhost:3000",
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      withPicker,
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
      }),
    );
    await f.module.checkModel("inkling-2-mini-iq3xxs:UD-IQ3_XXS");
    await expect(
      f.module.beginSetup({
        runtime: "local",
        localModel: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      }),
    ).rejects.toThrow(/Needs \d+ GB free/);
    expect(f.api.created).toEqual([]);
    await f.host.stop("quit");
  });

  it("reports a pick the kit refuses, and keeps an unlisted model out of the install", async () => {
    const commands = setupCommands({
      "--check-local-model": [
        {
          library: "inkling-2-mini:UD-Q4_K_M",
          fits: false,
          code: "MEMORY_INSUFFICIENT",
        },
      ],
    });
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "local-models",
      origin: "http://localhost:3000",
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      withPicker,
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
      }),
    );
    await f.module.checkModel("inkling-2-mini:UD-Q4_K_M");
    expect(f.module.status().modelCheck).toEqual({
      library: "inkling-2-mini:UD-Q4_K_M",
      state: "checked",
      fits: false,
      code: "MEMORY_INSUFFICIENT",
    });
    f.module.recheck();
    expect(f.module.status().modelCheck).toBeUndefined();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
      }),
    );
    expect(f.module.status().modelCheck).toBeUndefined();
    await f.module.beginSetup({ runtime: "local", localModel: "other:Q4" });
    expect(f.api.created[0]).not.toHaveProperty("localModel");
    await f.host.stop("quit");
  });

  it("leaves the local model's install for another source and keeps downloading it", async () => {
    const commands = setupCommands({
      "--download-local-model": [
        { event: "progress", phase: "download", completed: 4, total: 10 },
      ],
    });
    // The local model's job, still downloading.
    const api = installerApi(
      [
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          setupChoice: "local-models",
          state: "running",
          stage: "runtime",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ],
      DONE,
      undefined,
      Array.from({ length: 10_000 }, () => ({
        state: "running",
        stage: "runtime",
      })),
    );
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({ state: "checked" }),
    );
    const install = f.module.beginSetup({ runtime: "local" });
    await waitForInstaller(() =>
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        step: "services",
        source: "local",
      }),
    );
    await f.module.leaveLocalModel();
    await install;
    expect(f.api.canceled).toEqual(["job"]);
    expect(f.module.status()).toMatchObject({ phase: "idle" });
    expect(f.module.status().source).toBeUndefined();
    expect(f.module.status().backgroundModel).toMatchObject({
      model: "qwen3-8b:Q4_K_M",
      completed: 4,
      total: 10,
    });
    await f.host.stop("quit");
  });

  it("cancels an active Setup local-model install before stopLocalModelsOnQuit invokes stopModels", async () => {
    const events: string[] = [];
    const baseApi = installerApi(
      [
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          setupChoice: "local-models",
          state: "running",
          stage: "runtime",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ],
      DONE,
      undefined,
      Array.from({ length: 10_000 }, () => ({
        state: "running",
        stage: "runtime",
      })),
    );
    const api = {
      ...baseApi,
      handle: async (url: URL, init?: RequestInit) => {
        if (
          url.pathname === "/api/jobs/job/cancel" &&
          init?.method === "POST"
        ) {
          events.push("cancel-job");
        }
        return baseApi.handle(url, init);
      },
    };
    const stopLocalModels = vi.fn(async () => {
      events.push("stop-models");
      return undefined;
    });
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: stopLocalModels,
      }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({ state: "checked" }),
    );
    const install = f.module.beginSetup({ runtime: "local" });
    await waitForInstaller(() =>
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        step: "services",
        source: "local",
      }),
    );

    await f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    await install;
    await f.host.stop("quit");
    await f.module.stopLocalServicesOnQuit();

    expect(baseApi.canceled).toEqual(["job"]);
    expect(events).toEqual(["cancel-job", "stop-models"]);
    expect(
      JSON.parse(readFileSync(path.join(f.home, "stop-services.json"), "utf8")),
    ).toEqual({
      args: [
        "--home",
        f.home,
        "--stop",
        "--skip-localmodels",
        "--instance",
        LOCAL_INSTANCE,
      ],
      runAsNode: "1",
    });
  });

  it("stops an active background local-model download before stopLocalModelsOnQuit invokes stopModels", async () => {
    const events: string[] = [];
    const run: SetupCommandRunner = async (args, options) => {
      if (args[0] === "--download-local-model") {
        options.onLine({
          event: "progress",
          phase: "download",
          completed: 4,
          total: 10,
        });
        let resolveDone!: (code: number) => void;
        const done = new Promise<number>((resolve) => {
          resolveDone = resolve;
        });
        return {
          write: () => undefined,
          stop: () => {
            events.push("bg-stop-requested");
            setTimeout(() => {
              events.push("bg-exited");
              resolveDone(143);
            }, 20);
          },
          done,
        };
      }
      return {
        write: () => undefined,
        stop: () => undefined,
        done: Promise.resolve(0),
      };
    };
    const api = installerApi(
      [
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          setupChoice: "local-models",
          state: "running",
          stage: "runtime",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ],
      DONE,
      undefined,
      Array.from({ length: 10_000 }, () => ({
        state: "running",
        stage: "runtime",
      })),
    );
    const stopLocalModels = vi.fn(async () => {
      events.push("stop-models");
      return undefined;
    });
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        setupCommand: run,
        daemonDirectory: "/tmp/linger-daemon",
        daemonExecutable: "/bin/linger-computer-daemon",
        stopLocalModels: stopLocalModels,
      }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({ state: "checked" }),
    );
    const install = f.module.beginSetup({ runtime: "local" });
    await waitForInstaller(() =>
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        step: "services",
        source: "local",
      }),
    );
    await f.module.leaveLocalModel();
    await install;
    await waitForInstaller(() =>
      expect(f.module.status().backgroundModel).toMatchObject({
        model: "qwen3-8b:Q4_K_M",
        state: "downloading",
      }),
    );

    await f.module.stopLocalModelsOnQuit("/tmp/linger-daemon/state");
    await f.host.stop("quit");

    expect(events).toEqual(["bg-stop-requested", "bg-exited", "stop-models"]);
  });

  it("stops in-flight runtime commands and rechecks runtimes when chooseLocation changes the home", async () => {
    let statusCalls = 0;
    let stoppedLogin = false;
    let releaseLogin!: (code: number) => void;
    const run: SetupCommandRunner = async (args, options) => {
      if (args[0] === "--runtime-status") {
        statusCalls += 1;
        const signedInAtDefault = statusCalls === 1;
        options.onLine({
          runtimes: [
            {
              runtime: "codex",
              installed: signedInAtDefault,
              signedIn: signedInAtDefault,
            },
            { runtime: "claude", installed: false, signedIn: false },
            { runtime: "pi", installed: false, signedIn: false },
          ],
        });
        return {
          write: () => {},
          stop: () => {},
          done: Promise.resolve(0),
        };
      }
      if (args[0] === "--runtime-login") {
        const done = new Promise<number>((resolve) => {
          releaseLogin = resolve;
        });
        return {
          write: () => {},
          stop: () => {
            stoppedLogin = true;
            releaseLogin(0);
          },
          done,
        };
      }
      return { write: () => {}, stop: () => {}, done: Promise.resolve(0) };
    };

    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: run }),
      {},
      checkout,
    );
    const otherHome = path.join(f.root, "other-home");
    await f.host.start();
    try {
      await f.module.setupRuntimes().check();
      expect(f.module.status().runtimes).toContainEqual(
        expect.objectContaining({
          runtime: "codex",
          installed: true,
          signedIn: true,
        }),
      );
      const signing = f.module.setupRuntimes().signIn("claude");
      await waitForInstaller(() =>
        expect(f.module.status().runtimes).toContainEqual(
          expect.objectContaining({ runtime: "claude", state: "signing_in" }),
        ),
      );

      await f.module.chooseLocation(otherHome);
      await signing;

      expect(stoppedLogin).toBe(true);
      await waitForInstaller(() => expect(statusCalls).toBe(2));
      expect(f.module.status().runtimes).toContainEqual(
        expect.objectContaining({
          runtime: "codex",
          installed: false,
          signedIn: false,
          state: "idle",
        }),
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("preserves the failing installer stage and error codes in status and local_server.install_failed", async () => {
    const api = installerApi(
      [],
      {
        state: "failed",
        stage: "runtime",
        errorCode: "INSTALL_FAILED",
        message: "Command produced no output for 240 s",
      },
      Response.json({ recommendation: "codex" }),
      [
        {
          state: "running",
          stage: "account",
          message: "Preparing local account and workspace…",
        },
      ],
    );
    const f = fixture(withCheckout, {}, checkout, api);
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await expect(f.module.begin({ runtime: "codex" })).rejects.toThrow(
        "Command produced no output for 240 s",
      );
      // Even though parallel account progress moved step to "workspace", the
      // terminal failure records the failing installer stage ("runtime") and
      // maps step back to that stage's step ("services").
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "services",
        installerStage: "runtime",
        errorCode: "INSTALL_FAILED",
        message: "Command produced no output for 240 s",
      });
      expect(warn).toHaveBeenCalledWith("local_server.install_failed", {
        step: "services",
        stage: "runtime",
        error_code: "INSTALL_FAILED",
        error: "Command produced no output for 240 s",
      });
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it("clears installerStage once the installer job succeeds before desktop connect fails", async () => {
    const api = installerApi(
      [],
      DONE,
      Response.json({ recommendation: "codex" }),
      {
        state: "running",
        stage: "runtime",
        message: "Preparing AI runtime…",
      },
    );
    const f = fixture(withCheckout, {}, checkout, api);
    f.enroll.mockRejectedValueOnce(new Error("enrollment refused"));
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await expect(f.module.begin({ runtime: "codex" })).rejects.toThrow(
        "enrollment refused",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "connect",
        message: "enrollment refused",
      });
      expect(f.module.status().installerStage).toBeUndefined();
      expect(f.module.status().errorCode).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("local_server.install_failed", {
        step: "connect",
        error: "enrollment refused",
      });
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it("clears installerStage before awaitSignIn so sign-in failures do not inherit a stale stage", async () => {
    const api = installerApi(
      [],
      {
        ...DONE,
        stage: "runtime",
        stages: [{ id: "runtime", state: "waiting_user" }],
      },
      Response.json({ recommendation: "codex" }),
      {
        state: "running",
        stage: "runtime",
        message: "Preparing AI runtime…",
      },
    );
    api.runtime.setupChoice = "codex";
    const baseHandle = api.handle;
    const failingSignInApi: typeof api = {
      ...api,
      handle: async (url, init) => {
        if (url.pathname === "/api/runtime-login" && init?.method === "GET") {
          return Response.json(
            { message: "Runtime login status failed" },
            { status: 500 },
          );
        }
        return baseHandle(url, init);
      },
    };
    const f = fixture(withCheckout, {}, checkout, failingSignInApi);
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await expect(f.module.begin({ runtime: "codex" })).rejects.toThrow(
        "Runtime login status failed",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "services",
        message: "Runtime login status failed",
      });
      expect(f.module.status().installerStage).toBeUndefined();
      expect(f.module.status().errorCode).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("local_server.install_failed", {
        step: "services",
        error: "Runtime login status failed",
      });
    } finally {
      restoreSpyIfCurrent(silentLog, "warn", warn);
      await f.host.stop("quit");
    }
  });

  it("patches account-profile with name, cookie, and origin before opening the server", async () => {
    const order: string[] = [];
    let patchRequest:
      | {
          method: string;
          headers: Record<string, string>;
          body: Record<string, unknown>;
        }
      | undefined;
    const server = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (url.pathname === "/v0/me") {
        return Response.json({
          actors: [{ kind: "human", tenant_id: "t1" }],
        });
      }
      if (
        url.pathname === "/v0/tenants/t1/account-profile" &&
        init?.method === "PATCH"
      ) {
        order.push("patch_profile");
        const headers = new Headers(init.headers);
        patchRequest = {
          method: init.method,
          headers: {
            accept: headers.get("accept") ?? "",
            "content-type": headers.get("content-type") ?? "",
            origin: headers.get("origin") ?? "",
            cookie: headers.get("cookie") ?? "",
          },
          body: JSON.parse(
            typeof init.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>,
        };
        return Response.json({
          name: "Ada Lovelace",
        });
      }
      if (url.pathname === "/v0/tenants/t1/another-me") {
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      }
      if (url.pathname === "/v0/tenants/t1/rooms") {
        return Response.json({
          items: [{ name: "Getting Started" }],
        });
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
    f.setServer.mockImplementation(() => {
      order.push("set_server");
      return true;
    });
    f.preloadAuthenticated.mockImplementation(() => {
      order.push("preload_authenticated");
    });

    await f.host.start();
    try {
      const sampleAvatar = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
      await f.module.beginSetup({
        runtime: "recommended",
        profile: { name: "  Ada Lovelace  ", avatarImage: sampleAvatar },
      });
      expect(patchRequest).toEqual({
        method: "PATCH",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: "session=s",
        },
        body: {
          name: "Ada Lovelace",
          avatar_image: sampleAvatar,
        },
      });
      expect(order.indexOf("patch_profile")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("patch_profile")).toBeLessThan(
        order.indexOf("set_server"),
      );
      expect(order.indexOf("patch_profile")).toBeLessThan(
        order.indexOf("preload_authenticated"),
      );
      expect(f.module.status().phase).toBe("ready");
    } finally {
      await f.host.stop("quit");
    }
  });

  it("reports hasLocalInstance() false when local-server.json is absent or config points to a remote server", async () => {
    const f = fixture(() => ({}));
    // 1. No desktop/local-server.json on disk -> Thin Client (remote mode).
    expect(await f.module.hasLocalInstance()).toBe(false);

    // 2. Seed a local-server.json record matching http://127.0.0.1:41234.
    const recordPath = path.join(f.home, "desktop", "local-server.json");
    mkdirSync(path.dirname(recordPath), { recursive: true });
    writeFileSync(
      recordPath,
      JSON.stringify({
        origin: "http://127.0.0.1:41234",
        home: f.home,
        repo: path.join(f.home, "source"),
      }),
    );

    // Matching origin or unset serverUrl -> local server mode.
    expect(await f.module.hasLocalInstance({})).toBe(true);
    expect(
      await f.module.hasLocalInstance({ serverUrl: "http://127.0.0.1:41234" }),
    ).toBe(true);

    // Explicit localServer: false or remote serverUrl -> remote mode even with residual local-server.json.
    expect(
      await f.module.hasLocalInstance({
        serverUrl: "http://127.0.0.1:41234",
        localServer: false,
      }),
    ).toBe(false);
    expect(
      await f.module.hasLocalInstance({
        serverUrl: "https://remote.heylinger.com",
      }),
    ).toBe(false);
  });
});

describe("spy and fake clock cleanup isolation", () => {
  it("does not clobber a newer attempt's plain, prototype, or module-export spy when an earlier finally block settles late", async () => {
    const originalInfo = silentLog.info;
    const originalRemove = fsRetry.removeRetrying;
    const originalLogin = InstallerApi.prototype.login;

    let releaseFirstAttempt!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstAttempt = resolve;
    });
    const firstInfo = vi.spyOn(silentLog, "info");
    const firstRemove = vi
      .spyOn(fsRetry, "removeRetrying")
      .mockResolvedValue(undefined);
    const firstLogin = vi
      .spyOn(InstallerApi.prototype, "login")
      .mockResolvedValue({ email: "first@example.com", password: "first" });
    const firstAttempt = (async () => {
      try {
        await firstGate;
      } finally {
        restoreSpyIfCurrent(silentLog, "info", firstInfo);
        restoreSpyIfCurrent(fsRetry, "removeRetrying", firstRemove);
        restoreSpyIfCurrent(InstallerApi.prototype, "login", firstLogin);
      }
    })();

    // Simulate afterEach cleaning up after the first attempt timed out.
    vi.restoreAllMocks();
    expect(silentLog.info).toBe(originalInfo);
    expect(fsRetry.removeRetrying).toBe(originalRemove);
    expect(InstallerApi.prototype.login).toBe(originalLogin);

    // Retry attempt installs fresh spies on the same properties.
    const secondInfo = vi.spyOn(silentLog, "info");
    const secondRemove = vi
      .spyOn(fsRetry, "removeRetrying")
      .mockResolvedValue(undefined);
    const secondLogin = vi
      .spyOn(InstallerApi.prototype, "login")
      .mockResolvedValue({ email: "second@example.com", password: "second" });
    expect(secondInfo).not.toBe(firstInfo);
    expect(secondRemove).not.toBe(firstRemove);
    expect(secondLogin).not.toBe(firstLogin);

    try {
      // Late finally from the timed-out first attempt runs while retry is active.
      releaseFirstAttempt();
      await firstAttempt;

      expect(silentLog.info).toBe(secondInfo);
      expect(fsRetry.removeRetrying).toBe(secondRemove);
      expect(InstallerApi.prototype.login).toBe(secondLogin);
      silentLog.info("retry.event");
      await fsRetry.removeRetrying("/nonexistent/retry-path");
      expect(secondInfo).toHaveBeenCalledWith("retry.event");
      expect(secondRemove).toHaveBeenCalledWith("/nonexistent/retry-path");
      expect(firstInfo).not.toHaveBeenCalled();
      expect(firstRemove).not.toHaveBeenCalled();
      expect(firstLogin).not.toHaveBeenCalled();
    } finally {
      restoreSpyIfCurrent(silentLog, "info", secondInfo);
      restoreSpyIfCurrent(fsRetry, "removeRetrying", secondRemove);
      restoreSpyIfCurrent(InstallerApi.prototype, "login", secondLogin);
    }

    expect(silentLog.info).toBe(originalInfo);
    expect(fsRetry.removeRetrying).toBe(originalRemove);
    expect(InstallerApi.prototype.login).toBe(originalLogin);
  });

  it("does not restore real timers or strip AbortSignal.timeout when an earlier fakeClock finally block settles late", async () => {
    const originalTimeout = AbortSignal.timeout;

    let releaseFirstAttempt!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstAttempt = resolve;
    });
    const restoreFirstClock = fakeClock();
    const firstTimeout = AbortSignal.timeout;
    const firstAttempt = (async () => {
      try {
        await firstGate;
      } finally {
        restoreFirstClock();
      }
    })();

    // Simulate afterEach cleaning up after the first attempt timed out.
    vi.restoreAllMocks();
    restoreActiveFakeClock();
    expect(vi.isFakeTimers()).toBe(false);
    expect(AbortSignal.timeout).toBe(originalTimeout);

    // Retry attempt installs a fresh fake clock.
    const restoreSecondClock = fakeClock();
    const secondTimeout = AbortSignal.timeout;
    expect(vi.isFakeTimers()).toBe(true);
    expect(secondTimeout).not.toBe(firstTimeout);

    try {
      // Late finally from the timed-out first attempt runs while retry is active.
      releaseFirstAttempt();
      await firstAttempt;

      expect(vi.isFakeTimers()).toBe(true);
      expect(AbortSignal.timeout).toBe(secondTimeout);
      const signal = AbortSignal.timeout(5_000);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(signal.aborted).toBe(true);
    } finally {
      restoreSecondClock();
    }

    expect(vi.isFakeTimers()).toBe(false);
    expect(AbortSignal.timeout).toBe(originalTimeout);
  });
});
