import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { tempDirectory } from "./test-support.js";
import {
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
  mkdirSync(downloads, { recursive: true });

  const runningExe = path.join(installDir, "LingerX.exe");
  const stagedExe = path.join(stagedDir, "LingerX.exe");
  const stagedHelper = path.join(
    stagedDir,
    "resources",
    "computer",
    "linger-computer-daemon.exe",
  );
  const setupExe = path.join(downloads, "LingerX-0.18.0-windows-x64-setup.exe");

  writeFileSync(runningExe, "MZ-running");
  writeFileSync(stagedExe, "MZ-staged");
  writeFileSync(stagedHelper, "MZ-helper");
  writeFileSync(setupExe, "MZ-setup");

  return { root, stagedDir, runningExe, stagedExe, stagedHelper, setupExe };
}

function makeProbe(table: Record<string, WindowsAuthenticodeDetails>) {
  return async (target: string): Promise<WindowsAuthenticodeDetails> => {
    const hit = table[target];
    if (!hit) throw new Error(`unexpected probe target ${target}`);
    return hit;
  };
}

describe("verifyWindowsAppBundleSignature and index.ts wiring", () => {
  it("parses Get-AuthenticodeSignature JSON output fail-closed", () => {
    expect(
      parseWindowsAuthenticodeSignature(
        JSON.stringify({
          Status: "Valid",
          Subject: "CN=SimplexAI Inc., O=SimplexAI Inc., C=US",
          Thumbprint: "abcdef1234",
        }),
      ),
    ).toEqual({
      status: "Valid",
      subject: "CN=SimplexAI Inc., O=SimplexAI Inc., C=US",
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

  it("enforces Authenticode parity against the running Windows executable across archive and setup targets", async () => {
    const f = createStagedWindowsApp();
    const validPub: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "CN=LingerX Publisher, O=LingerX, C=US",
      thumbprint: "1111",
    };
    const evilPub: WindowsAuthenticodeDetails = {
      status: "Valid",
      subject: "CN=Evil Corp, O=Evil, C=US",
      thumbprint: "2222",
    };
    const notSigned: WindowsAuthenticodeDetails = {
      status: "NotSigned",
      subject: undefined,
      thumbprint: undefined,
    };
    const hashMismatch: WindowsAuthenticodeDetails = {
      status: "HashMismatch",
      subject: validPub.subject,
      thumbprint: "1111",
    };

    // Signed running app + matching signed archive -> ACCEPTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).resolves.toBeUndefined();

    // Signed running app + unsigned downgrade -> REJECTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: validPub,
          [f.stagedHelper]: notSigned,
        }),
      ),
    ).rejects.toThrow(/Authenticode verification \(NotSigned\)/i);

    // Signed running app + different publisher -> REJECTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: validPub,
          [f.stagedExe]: evilPub,
          [f.stagedHelper]: validPub,
        }),
      ),
    ).rejects.toThrow(/signing subject does not match/i);

    // Signed running app + matching signed setup.exe -> ACCEPTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        f.runningExe,
        makeProbe({ [f.runningExe]: validPub, [f.setupExe]: validPub }),
      ),
    ).resolves.toBeUndefined();

    // Omitted runningExecutable requires Valid signature fail-closed.
    await expect(
      verifyWindowsAppBundleSignature(
        f.setupExe,
        undefined,
        makeProbe({ [f.setupExe]: notSigned }),
      ),
    ).rejects.toThrow(/Authenticode verification \(NotSigned\)/i);

    // Unsigned running build + unsigned staged build -> ACCEPTED; tampered signature -> REJECTED.
    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: notSigned,
          [f.stagedExe]: notSigned,
          [f.stagedHelper]: notSigned,
        }),
      ),
    ).resolves.toBeUndefined();

    await expect(
      verifyWindowsAppBundleSignature(
        f.stagedDir,
        f.runningExe,
        makeProbe({
          [f.runningExe]: notSigned,
          [f.stagedExe]: notSigned,
          [f.stagedHelper]: hashMismatch,
        }),
      ),
    ).rejects.toThrow(/Authenticode verification \(HashMismatch\)/i);

    // Symlinked target is rejected before invoking the probe.
    const linkedSetup = path.join(f.root, "linked-setup.exe");
    symlinkSync(f.setupExe, linkedSetup);
    await expect(
      verifyWindowsAppBundleSignature(linkedSetup, f.runningExe, makeProbe({})),
    ).rejects.toThrow(/missing or invalid/i);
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
    expect(updaterBlock![0]).toContain(
      "verifyWindowsAppBundleSignature(stagedTarget, process.execPath)",
    );
    expect(updaterBlock![0]).toContain(
      'process.platform === "win32" && app.isPackaged',
    );

    const bundleUpdaterBlock =
      /onShellUpgradeRequired:[\s\S]*?onManifestMissing:/.exec(indexSource);
    expect(bundleUpdaterBlock).not.toBeNull();
    expect(bundleUpdaterBlock![0]).toContain("rawManifestBytes");
    expect(bundleUpdaterBlock![0]).toContain("signedManifest:");
  });
});
