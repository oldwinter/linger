import { afterEach, describe, expect, it, vi } from "vitest";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

import { redactDiagnostics } from "./diagnostics-redaction.js";
import {
  executeMagpieInstall,
  getMagpieInstallSpec,
  MAGPIE_HOMEBREW_CASK,
  MAGPIE_RELEASES_URL,
  REQUIRED_MAGPIE_DISCLOSURE_IDS,
  sanitizeBrewInstallEnv,
  validateMagpieInstallRequest,
} from "./magpie-install-gate.js";

describe("diagnostics-redaction Magpie and capability prefix rules", () => {
  const capHex = "a1b2c3d4".repeat(8); // 64 hex chars (32 bytes)

  it("redacts gateway_key, magpie_key, caller_key, callerkey, and /p/<hex> idempotently", () => {
    const cases: Array<[string, string]> = [
      [
        `{"gateway_key":"gw-secret","magpie_key":"mp-secret","caller_key":"magpie-lingerx-bot1","callerkey":"magpie-lingerx-bot2"}`,
        `{"gateway_key":"[REDACTED]","magpie_key":"[REDACTED]","caller_key":"[REDACTED]","callerkey":"[REDACTED]"}`,
      ],
      [
        `CUSTOM_GATEWAY_KEY=sec1 custom-magpie-key=sec2 CALLER_KEY=sec3 ok=1`,
        `CUSTOM_GATEWAY_KEY=[REDACTED] custom-magpie-key=[REDACTED] CALLER_KEY=[REDACTED] ok=1`,
      ],
      [`x-gateway-key: sec-header-1`, `x-gateway-key: [REDACTED]`],
      [
        `http://127.0.0.1:54321/p/${capHex}/v1/chat/completions`,
        `http://127.0.0.1:54321/p/[REDACTED]/v1/chat/completions`,
      ],
      [
        `ANTHROPIC_BASE_URL=http://127.0.0.1:54321/p/${capHex}`,
        `ANTHROPIC_BASE_URL=http://127.0.0.1:54321/p/[REDACTED]`,
      ],
      [
        `\\"http://127.0.0.1:54321/p/${capHex}\\"`,
        `\\"http://127.0.0.1:54321/p/[REDACTED]\\"`,
      ],
      [
        `\`http://127.0.0.1:54321/p/${capHex}\``,
        `\`http://127.0.0.1:54321/p/[REDACTED]\``,
      ],
      [
        `url=http://127.0.0.1:54321/p/${capHex}&next=1`,
        `url=http://127.0.0.1:54321/p/[REDACTED]&next=1`,
      ],
      [
        `see http://127.0.0.1:54321/p/${capHex}.`,
        `see http://127.0.0.1:54321/p/[REDACTED].`,
      ],
      [
        `https://example.test/p/${"ab".repeat(8)}xyz/home`,
        `https://example.test/p/${"ab".repeat(8)}xyz/home`,
      ],
      [
        `https://example.test/p/12345/home`,
        `https://example.test/p/12345/home`,
      ],
    ];

    for (const [input, expected] of cases) {
      const once = redactDiagnostics(input);
      expect(once).toBe(expected);
      expect(redactDiagnostics(once)).toBe(once);
    }
  });
});

describe("magpie-install-gate", () => {
  it("exposes hardcoded cask, official releases URL, no shell pipe, and 3 disclosures", () => {
    const spec = getMagpieInstallSpec();
    expect(spec.sponsorConfirmationRequired).toBe(true);
    expect(spec.shellPipeAllowed).toBe(false);
    expect(spec.homebrewCask).toBe(MAGPIE_HOMEBREW_CASK);
    expect(spec.homebrewCommand).toEqual([
      "brew",
      "install",
      "--cask",
      "homebrew/cask/magpie",
    ]);
    expect(spec.releasesUrl).toBe(MAGPIE_RELEASES_URL);
    expect(spec.disclosures.map((d) => d.id)).toEqual([
      ...REQUIRED_MAGPIE_DISCLOSURE_IDS,
    ]);
  });

  it("rejects unconfirmed requests, shell pipe methods, and missing disclosures", () => {
    expect(
      validateMagpieInstallRequest({
        method: "curl_pipe_sh",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      }),
    ).toMatchObject({ ok: false, code: "INSTALL_METHOD_FORBIDDEN" });

    expect(
      validateMagpieInstallRequest({
        method: "homebrew_cask",
        sponsorConfirmed: false,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      }),
    ).toMatchObject({ ok: false, code: "SPONSOR_CONFIRMATION_REQUIRED" });

    expect(
      validateMagpieInstallRequest({
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: ["posthog_telemetry"],
      }),
    ).toMatchObject({ ok: false, code: "DISCLOSURES_INCOMPLETE" });
  });

  it("refuses homebrew install without native Sponsor confirmation dialog", async () => {
    const runner = vi.fn();
    const res = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      { platform: "darwin", runBrewInstall: runner },
    );
    expect(res).toMatchObject({
      ok: false,
      status: "rejected",
      code: "NATIVE_SPONSOR_DIALOG_REQUIRED",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("cancels cleanly when Sponsor declines native confirmation", async () => {
    const runner = vi.fn();
    const res = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      {
        platform: "darwin",
        confirmWithSponsor: async () => false,
        runBrewInstall: runner,
      },
    );
    expect(res).toMatchObject({
      ok: false,
      status: "cancelled",
      code: "SPONSOR_CANCELLED",
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("executes exact hardcoded brew cask argv on macOS when Sponsor approves", async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, output: "ok" }));
    const res = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      {
        platform: "darwin",
        confirmWithSponsor: async () => true,
        runBrewInstall: runner,
      },
    );
    expect(res).toMatchObject({ ok: true, status: "installed" });
    expect(runner).toHaveBeenCalledWith("brew", [
      "install",
      "--cask",
      "homebrew/cask/magpie",
    ]);
  });

  it("redacts capability tokens from failed brew output", async () => {
    const secretHex = "deadbeef".repeat(8);
    const res = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      {
        platform: "darwin",
        confirmWithSponsor: async () => true,
        runBrewInstall: async () => ({
          exitCode: 1,
          output: `error at http://127.0.0.1:9999/p/${secretHex}/v1 gateway_key=topsecret`,
        }),
      },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.message).not.toContain(secretHex);
    expect(res.message).not.toContain("topsecret");
  });

  it("blocks homebrew install on non-darwin platforms and opens official releases URL", async () => {
    const nonDarwin = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      { platform: "win32", confirmWithSponsor: async () => true },
    );
    expect(nonDarwin).toMatchObject({
      ok: false,
      status: "unsupported_platform",
      code: "HOMEBREW_DARWIN_ONLY",
    });

    const opener = vi.fn(async () => {});
    const opened = await executeMagpieInstall(
      {
        method: "open_releases",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      { openReleasesUrl: opener },
    );
    expect(opened).toMatchObject({ ok: true, status: "opened_releases" });
    expect(opener).toHaveBeenCalledWith(MAGPIE_RELEASES_URL);
  });

  afterEach(() => {
    execFileMock.mockReset();
    vi.unstubAllEnvs();
  });

  it("sanitizes secrets, loader hooks, and Homebrew overrides from brew subprocess env", async () => {
    const cleaned = sanitizeBrewInstallEnv({
      PATH: "/opt/homebrew/bin:/usr/bin",
      HOME: "/Users/tester",
      LINGER_COMPUTER_TOKEN: "secret-computer-token",
      TEAMHUB_LOCAL_IDENTITY_KEY: "secret-identity-key",
      OPENAI_API_KEY: "sk-secret",
      CUSTOM_SECRET: "top-secret",
      AUTH_TOKEN: "tok-123",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NODE_OPTIONS: "--require=/tmp/hook.js",
      HOMEBREW_CASK_OPTS: "--appdir=/tmp/evil",
      HOMEBREW_API_DOMAIN: "https://evil.example/api",
      homebrew_cask_opts: "--quarantine",
    });

    expect(cleaned.PATH).toBe("/opt/homebrew/bin:/usr/bin");
    expect(cleaned.HOME).toBe("/Users/tester");
    for (const forbidden of [
      "LINGER_COMPUTER_TOKEN",
      "TEAMHUB_LOCAL_IDENTITY_KEY",
      "OPENAI_API_KEY",
      "CUSTOM_SECRET",
      "AUTH_TOKEN",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "HOMEBREW_CASK_OPTS",
      "HOMEBREW_API_DOMAIN",
      "homebrew_cask_opts",
    ]) {
      expect(cleaned[forbidden]).toBeUndefined();
    }

    vi.stubEnv("LINGER_COMPUTER_TOKEN", "live-computer-secret");
    vi.stubEnv("TEAMHUB_LOCAL_IDENTITY_KEY", "live-identity-secret");
    vi.stubEnv("DYLD_INSERT_LIBRARIES", "/tmp/live-evil.dylib");
    vi.stubEnv("NODE_OPTIONS", "--require=/tmp/live-hook.js");
    vi.stubEnv("HOMEBREW_CASK_OPTS", "--appdir=/tmp/live-evil");
    vi.stubEnv("HOMEBREW_API_DOMAIN", "https://live-evil.example/api");
    vi.stubEnv("EXAMPLE_API_KEY", "sk-live-secret");

    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(null, "installed", "");
      },
    );

    const res = await executeMagpieInstall(
      {
        method: "homebrew_cask",
        sponsorConfirmed: true,
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
      },
      {
        platform: "darwin",
        confirmWithSponsor: async () => true,
      },
    );

    expect(res).toMatchObject({ ok: true, status: "installed" });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = execFileMock.mock.calls[0] as [
      string,
      string[],
      { shell: boolean; windowsHide: boolean; env: NodeJS.ProcessEnv },
    ];
    expect(cmd).toBe("brew");
    expect(args).toEqual(["install", "--cask", "homebrew/cask/magpie"]);
    expect(opts.shell).toBe(false);
    expect(opts.windowsHide).toBe(true);
    expect(opts.env).toBeDefined();
    for (const forbidden of [
      "LINGER_COMPUTER_TOKEN",
      "TEAMHUB_LOCAL_IDENTITY_KEY",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "HOMEBREW_CASK_OPTS",
      "HOMEBREW_API_DOMAIN",
      "EXAMPLE_API_KEY",
    ]) {
      expect(opts.env[forbidden]).toBeUndefined();
    }
  });

  it("enforces an in-process single-flight lock for concurrent homebrew install attempts", async () => {
    let releaseConfirm!: (approved: boolean) => void;
    const confirmWithSponsor = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          releaseConfirm = resolve;
        }),
    );
    const runner = vi.fn(async () => ({ exitCode: 0, output: "ok" }));

    const request = {
      method: "homebrew_cask" as const,
      sponsorConfirmed: true,
      acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
    };

    const firstPromise = executeMagpieInstall(request, {
      platform: "darwin",
      confirmWithSponsor,
      runBrewInstall: runner,
    });
    const secondResult = await executeMagpieInstall(request, {
      platform: "darwin",
      confirmWithSponsor,
      runBrewInstall: runner,
    });

    expect(secondResult).toMatchObject({
      ok: false,
      status: "rejected",
      code: "INSTALL_ALREADY_IN_PROGRESS",
    });
    expect(confirmWithSponsor).toHaveBeenCalledTimes(1);

    releaseConfirm(true);
    const firstResult = await firstPromise;
    expect(firstResult).toMatchObject({ ok: true, status: "installed" });
    expect(runner).toHaveBeenCalledTimes(1);

    // Lock must release cleanly after completion.
    const thirdResult = await executeMagpieInstall(request, {
      platform: "darwin",
      confirmWithSponsor: async () => true,
      runBrewInstall: runner,
    });
    expect(thirdResult).toMatchObject({ ok: true, status: "installed" });
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
