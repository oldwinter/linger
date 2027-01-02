import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileMock } = vi.hoisted(() => {
  const fn = vi.fn();
  return { execFileMock: fn };
});

vi.mock("node:child_process", async () => {
  const { promisify: nodePromisify } =
    await vi.importActual<typeof import("node:util")>("node:util");
  const wrapped = Object.assign((...args: unknown[]) => execFileMock(...args), {
    [nodePromisify.custom]: (...args: unknown[]) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFileMock(
          ...args,
          (err: Error | null, stdout: string, stderr: string) => {
            if (err) reject(err);
            else resolve({ stdout, stderr });
          },
        );
      }),
  });
  return { execFile: wrapped };
});

import type { Logger } from "./log.js";
import { tempDirectory } from "./test-support.js";
import {
  MAX_SIGNATURE_OUTPUT_BYTES,
  defaultWindowsAuthenticodeRunner,
  parseWindowsAuthenticodeSignature,
  verifyWindowsAppBundleSignature,
  type WindowsAuthenticodeDetails,
} from "./windows-app-signature.js";

function createStagedWindowsApp() {
  const root = tempDirectory();
  const installDir = path.join(root, "Programs", "LingerX");
  const stagedDir = path.join(
    root,
    "Programs",
    ".LingerX-update-0.18.0",
    "Linger",
  );
  const downloads = path.join(root, "updates");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(path.join(stagedDir, "resources", "computer"), { recursive: true });
  mkdirSync(path.join(stagedDir, "resources", "launcher"), { recursive: true });
  mkdirSync(downloads, { recursive: true });

  const runningExe = path.join(installDir, "LingerX.exe");
  const stagedExe = path.join(stagedDir, "LingerX.exe");
  const stagedLauncher = path.join(
    stagedDir,
    "resources",
    "launcher",
    "LingerX.exe",
  );
  const stagedHelper = path.join(
    stagedDir,
    "resources",
    "computer",
    "linger-computer-daemon.exe",
  );
  const setupExe = path.join(downloads, "LingerX-0.18.0-windows-x64-setup.exe");

  writeFileSync(runningExe, "MZ-running");
  writeFileSync(stagedExe, "MZ-staged");
  writeFileSync(stagedLauncher, "MZ-launcher");
  writeFileSync(stagedHelper, "MZ-helper");
  writeFileSync(setupExe, "MZ-setup");

  return {
    root,
    stagedDir,
    runningExe,
    stagedExe,
    stagedLauncher,
    stagedHelper,
    setupExe,
  };
}

function makeProbe(table: Record<string, WindowsAuthenticodeDetails>) {
  return async (target: string): Promise<WindowsAuthenticodeDetails> => {
    const hit = table[target];
    if (!hit) throw new Error(`unexpected probe target ${target}`);
    return hit;
  };
}

function makeCaptureLogger() {
  const warnings: Array<{
    readonly event: string;
    readonly fields?: Record<string, unknown>;
  }> = [];
  const log: Logger = {
    info: () => {},
    warn: (event, fields) => warnings.push({ event, fields }),
    error: () => {},
  };
  return { log, warnings };
}

describe("verifyWindowsAppBundleSignature and index.ts wiring", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("parses Get-AuthenticodeSignature JSON output (Status, Subject, Issuer, Thumbprint) fail-closed", () => {
    expect(
      parseWindowsAuthenticodeSignature(
        JSON.stringify({
          Status: "Valid",
          Subject: "CN=SimplexAI Inc., O=SimplexAI Inc., C=US",
          Issuer: "CN=DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1",
          Thumbprint: "abcdef1234",
        }),
      ),
    ).toEqual({
      status: "Valid",
      subject: "CN=SimplexAI Inc., O=SimplexAI Inc., C=US",
      issuer: "CN=DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1",
      thumbprint: "ABCDEF1234",
    });
    expect(() => parseWindowsAuthenticodeSignature("not-json")).toThrow(
      /invalid JSON/i,
    );
    expect(() => parseWindowsAuthenticodeSignature("[]")).toThrow(
      /invalid output/i,
    );
    expect(() => parseWindowsAuthenticodeSignature("{}")).toThrow(
      /omitted status/i,
    );
  });

  it("invokes PowerShell via execFile with explicit shell:false, maxBuffer, windowsHide:true, and env target path", async () => {
    execFileMock.mockImplementation(
      (
        _file: string,
        _args: readonly string[],
        _options: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(
          null,
          JSON.stringify({
            Status: "Valid",
            Subject: "CN=LingerX Publisher, O=LingerX, C=US",
            Issuer: "CN=Trusted CA, O=DigiCert, C=US",
            Thumbprint: "aabbcc",
          }),
          "",
        );
      },
    );

    const exeTarget = "C:\\Program Files\\LingerX\\LingerX.exe";
    const result = await defaultWindowsAuthenticodeRunner(exeTarget);
    expect(result).toEqual({
      status: "Valid",
      subject: "CN=LingerX Publisher, O=LingerX, C=US",
      issuer: "CN=Trusted CA, O=DigiCert, C=US",
      thumbprint: "AABBCC",
    });
    expect(execFileMock).toHaveBeenCalledOnce();
    const callOptions = execFileMock.mock.calls[0]?.[2] as Record<
      string,
      unknown
    >;
    expect(callOptions.shell).toBe(false);
    expect(callOptions.maxBuffer).toBe(MAX_SIGNATURE_OUTPUT_BYTES);
    expect(callOptions.windowsHide).toBe(true);
    expect(
      (callOptions.env as Record<string, string>).LINGER_APP_SIGNATURE_EXE,
    ).toBe(exeTarget);
  });

  it("enforces Subject + Issuer + Thumbprint parity when signed and requireSigned/warning policy when unsigned", async () => {
    const f = createStagedWindowsApp();
    const validPub: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "CN=LingerX Publisher, O=LingerX, C=US",
      issuer: "CN=DigiCert Trusted G4 Code Signing CA, O=DigiCert, C=US",
      thumbprint: "1111AAAA",
    };
    const sameSubjectDiffThumbprint: WindowsAuthenticodeDetails = {
      ...validPub,
      thumbprint: "2222BBBB",
    };
    const sameSubjectDiffIssuer: WindowsAuthenticodeDetails = {
      ...validPub,
      issuer: "CN=Rogue Self-Signed CA, O=Attacker, C=US",
    };
    const otherSubject: WindowsAuthenticodeDetails = {
      ...validPub,
      subject: "CN=Evil Corp, O=Evil, C=US",
    };
    const notSigned: WindowsAuthenticodeDetails = {
      status: "NotSigned",
      subject: undefined,
      issuer: undefined,
      thumbprint: undefined,
    };

    // 1. Signed running app + matching Subject + Issuer + Thumbprint -> PASS.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).resolves.toBeUndefined();

    // 2. Signed running app + matching Subject + mismatched Thumbprint -> FAIL.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: sameSubjectDiffThumbprint,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).rejects.toThrow(/thumbprint does not match/i);

    // 3. Explicit rotation allowlist passes matching Subject+Issuer, still rejects mismatched Issuer.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: sameSubjectDiffThumbprint,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
        { allowedThumbprints: ["2222bbbb"] },
      ),
    ).resolves.toBeUndefined();

    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: sameSubjectDiffIssuer,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
        { allowedThumbprints: ["1111AAAA"] },
      ),
    ).rejects.toThrow(/issuer does not match/i);

    // 4. Signed running app + different Subject -> FAIL.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: otherSubject,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).rejects.toThrow(/signing subject does not match/i);

    // 5. Signed running app vs NotSigned staged binary -> FAIL.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: notSigned,
        }),
      ),
    ).rejects.toThrow(/Authenticode verification \(NotSigned\)/i);

    // 6. Signed running app + matching signed setup.exe -> PASS.
    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        f.runningExe,
        makeProbe({ [f.runningExe]: validPub, [f.setupExe]: validPub }),
      ),
    ).resolves.toBeUndefined();

    // 7. Unsigned running app vs NotSigned staged binary:
    //    requireSigned: false -> PASS + structured warning; requireSigned: true -> FAIL!
    const { log, warnings } = makeCaptureLogger();
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: notSigned,
          [f.stagedExe]: notSigned,
          [f.stagedLauncher]: notSigned,
          [f.stagedHelper]: notSigned,
        }),
        { requireSigned: false, log },
      ),
    ).resolves.toBeUndefined();
    expect(warnings).toEqual([
      expect.objectContaining({
        event: "update.windows_authenticode_deferred_unsigned_host",
        fields: expect.objectContaining({
          reason: "running_executable_not_signed",
        }),
      }),
    ]);

    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: notSigned,
          [f.stagedExe]: notSigned,
          [f.stagedLauncher]: notSigned,
          [f.stagedHelper]: notSigned,
        }),
        { requireSigned: true },
      ),
    ).rejects.toThrow(/Authenticode verification \(NotSigned\)/i);

    // 8. Unsigned running app vs ANY tampered/invalid Authenticode status -> ALWAYS FAIL.
    for (const badStatus of [
      "HashMismatch",
      "NotTrusted",
      "UnknownError",
      "Incompatible",
      "NotSupportedFileFormat",
    ]) {
      await expect(
        verifyWindowsAppBundleSignature(
          f.stagedDir,
          f.runningExe,
          makeProbe({
            [f.runningExe]: notSigned,
            [f.stagedExe]: notSigned,
            [f.stagedLauncher]: notSigned,
            [f.stagedHelper]: {
              status: badStatus,
              subject: validPub.subject,
              issuer: validPub.issuer,
              thumbprint: validPub.thumbprint,
            },
          }),
          { requireSigned: false },
        ),
        badStatus,
      ).rejects.toThrow(
        new RegExp(`Authenticode verification \\(${badStatus}\\)`),
      );
    }

    // 9. Omitted runningExecutable or symlink target -> FAIL CLOSED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        undefined,
        makeProbe({ [f.setupExe]: notSigned }),
      ),
    ).rejects.toThrow(/Authenticode verification \(NotSigned\)/i);

    const linkedSetup = path.join(f.root, "linked-setup.exe");
    symlinkSync(f.setupExe, linkedSetup);
    await expect(
      verifyWindowsAppBundleSignature(linkedSetup, f.runningExe, makeProbe({})),
    ).rejects.toThrow(/missing or invalid/i);
  });

  it("requires non-empty normalized Issuer on every Valid host and target signature and enforces issuer parity unconditionally", async () => {
    const f = createStagedWindowsApp();
    const validPub: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "CN=LingerX Publisher, O=LingerX, C=US",
      issuer: "CN=DigiCert Trusted G4 Code Signing CA, O=DigiCert, C=US",
      thumbprint: "1111AAAA",
    };
    const validPubWithWhitespace: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "  CN=LingerX Publisher, O=LingerX, C=US  ",
      issuer: "  CN=DigiCert Trusted G4 Code Signing CA, O=DigiCert, C=US  ",
      thumbprint: " 1111aaaa ",
    };
    const mismatchedIssuerSameThumbprint: WindowsAuthenticodeDetails = {
      ...validPub,
      issuer: "CN=Rogue Self-Signed CA, O=Attacker, C=US",
    };
    const notSigned: WindowsAuthenticodeDetails = {
      status: "NotSigned",
      subject: undefined,
      issuer: undefined,
      thumbprint: undefined,
    };

    const blankIssuerVariants: readonly {
      readonly label: string;
      readonly details: WindowsAuthenticodeDetails;
    }[] = [
      {
        label: "omitted issuer",
        details: {
          status: "Valid",
          subject: validPub.subject,
          thumbprint: validPub.thumbprint,
        },
      },
      {
        label: "empty issuer",
        details: {
          status: "Valid",
          subject: validPub.subject,
          issuer: "",
          thumbprint: validPub.thumbprint,
        },
      },
      {
        label: "whitespace issuer",
        details: {
          status: "Valid",
          subject: validPub.subject,
          issuer: "   \t  ",
          thumbprint: validPub.thumbprint,
        },
      },
    ];

    for (const variant of blankIssuerVariants) {
      // 1. Valid host with missing/empty Issuer + Valid target with populated Issuer
      //    (same Subject + Thumbprint) -> REJECTED fail-closed (both archive dir and setup exe).
      await expect(
        verifyWindowsAppBundleSignature(
          f.stagedDir,
          f.runningExe,
          makeProbe({
            [f.runningExe]: variant.details,
            [f.stagedExe]: validPub,
            [f.stagedLauncher]: validPub,
            [f.stagedHelper]: validPub,
          }),
        ),
        `host ${variant.label} archive`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      await expect(
        verifyWindowsAppBundleSignature(
          f.setupExe,
          f.runningExe,
          makeProbe({
            [f.runningExe]: variant.details,
            [f.setupExe]: validPub,
          }),
        ),
        `host ${variant.label} setup`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      // 2. Valid host with populated Issuer + Valid target with missing/empty Issuer
      //    (same Subject + Thumbprint) -> REJECTED fail-closed (both archive dir and setup exe).
      await expect(
        verifyWindowsAppBundleSignature(
          f.stagedDir,
          f.runningExe,
          makeProbe({
            [f.runningExe]: validPub,
            [f.stagedExe]: variant.details,
            [f.stagedLauncher]: validPub,
            [f.stagedHelper]: validPub,
          }),
        ),
        `target ${variant.label} archive`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      await expect(
        verifyWindowsAppBundleSignature(
          f.setupExe,
          f.runningExe,
          makeProbe({
            [f.runningExe]: validPub,
            [f.setupExe]: variant.details,
          }),
        ),
        `target ${variant.label} setup`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      // 3. Both Valid with missing/empty Issuer -> REJECTED fail-closed.
      await expect(
        verifyWindowsAppBundleSignature(
          f.setupExe,
          f.runningExe,
          makeProbe({
            [f.runningExe]: variant.details,
            [f.setupExe]: variant.details,
          }),
        ),
        `both ${variant.label}`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      // 4. Valid target with missing/empty Issuer when runningExecutable is omitted or NotSigned -> REJECTED.
      await expect(
        verifyWindowsAppBundleSignature(
          f.setupExe,
          undefined,
          makeProbe({ [f.setupExe]: variant.details }),
        ),
        `omitted host target ${variant.label}`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);

      await expect(
        verifyWindowsAppBundleSignature(
          f.setupExe,
          f.runningExe,
          makeProbe({
            [f.runningExe]: notSigned,
            [f.setupExe]: variant.details,
          }),
          { requireSigned: false },
        ),
        `unsigned host valid target ${variant.label}`,
      ).rejects.toThrow(/missing subject, issuer, or thumbprint/i);
    }

    // 5. Matching non-empty Subject + Issuer + Thumbprint (including trimmed normalization) -> ACCEPTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPubWithWhitespace,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).resolves.toBeUndefined();

    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPubWithWhitespace,
          [f.setupExe]: validPub,
        }),
      ),
    ).resolves.toBeUndefined();

    // 6. Mismatched non-empty Issuer (even with identical Subject + Thumbprint) -> REJECTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: mismatchedIssuerSameThumbprint,
          [f.stagedLauncher]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).rejects.toThrow(/signing issuer does not match/i);

    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.setupExe]: mismatchedIssuerSameThumbprint,
        }),
      ),
    ).rejects.toThrow(/signing issuer does not match/i);
  });

  it("wires verifyWindowsAppSignature and signedManifest forwarding cleanly in apps/desktop/src/main/index.ts", () => {
    const indexSource = readFileSync(
      path.join(import.meta.dirname, "index.ts"),
      "utf8",
    );
    const updaterBlock =
      /const updater = new UpdaterModule\(\{[\s\S]*?isManagedByBundleUpdater:/.exec(
        indexSource,
      );
    expect(updaterBlock).not.toBeNull();
    expect(updaterBlock![0]).toContain("verifyWindowsAppSignature:");
    expect(updaterBlock![0]).toContain("verifyWindowsAppBundleSignature(");
    expect(updaterBlock![0]).toContain("process.execPath");
    expect(updaterBlock![0]).toContain(
      'process.platform === "win32" && app.isPackaged',
    );

    const bundleUpdaterBlock =
      /onShellUpgradeRequired:[\s\S]*?onManifestMissing:/.exec(indexSource);
    expect(bundleUpdaterBlock).not.toBeNull();
    expect(bundleUpdaterBlock![0]).toContain("rawManifestBytes");
    expect(bundleUpdaterBlock![0]).toContain("signedManifest:");
  });

  it("verifies Authenticode signature parity on resources/launcher/linger-cli.exe whenever bundled", async () => {
    const f = createStagedWindowsApp();
    const cliShim = path.join(
      f.stagedDir,
      "resources",
      "launcher",
      "linger-cli.exe",
    );
    writeFileSync(cliShim, "MZ-cli-shim");
    const validPub: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "CN=LingerX Publisher",
      issuer: "CN=Trusted Root CA",
      thumbprint: "AABBCCDD",
    };
    const tampered: WindowsAuthenticodeDetails = {
      status: "HashMismatch",
      subject: "CN=LingerX Publisher",
      issuer: "CN=Trusted Root CA",
      thumbprint: "AABBCCDD",
    };

    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedLauncher]: validPub,
          [cliShim]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).resolves.toBeUndefined();

    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedLauncher]: validPub,
          [cliShim]: tampered,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).rejects.toThrow(/linger-cli\.exe.*HashMismatch/i);
  });
});
