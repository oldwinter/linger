import { describe, expect, it, vi } from "vitest";

import { redactDiagnostics } from "./diagnostics-redaction.js";
import {
  executeMagpieInstall,
  getMagpieInstallSpec,
  MAGPIE_HOMEBREW_CASK,
  MAGPIE_RELEASES_URL,
  REQUIRED_MAGPIE_DISCLOSURE_IDS,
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
});
