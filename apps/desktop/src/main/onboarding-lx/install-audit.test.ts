import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  defaultInstallAuditPath,
  readInstallAudit,
  WEB_INSTALLER_AUDIT_SCHEMA,
} from "./install-audit.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lingerx-audit-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readInstallAudit", () => {
  it("parses a verified web-installer audit record", async () => {
    const home = makeTempHome();
    const auditFile = defaultInstallAuditPath(home);
    mkdirSync(path.dirname(auditFile), { recursive: true });
    writeFileSync(
      auditFile,
      JSON.stringify({
        schema: WEB_INSTALLER_AUDIT_SCHEMA,
        installerVersion: "0.5.0",
        completedAt: "2026-12-13T10:00:00.000Z",
        installMode: "simple",
        status: "succeeded",
        manifest: {
          domain: "github.com",
          ed25519Verified: true,
          publicKeyFingerprint: "ed25519:abcdef1234567890",
        },
        components: [
          {
            id: "desktop-core",
            domain: "objects.githubusercontent.com",
            sizeBytes: 42_000_000,
            sha256Verified: true,
          },
          {
            id: "daemon",
            domain: "objects.githubusercontent.com",
            sizeBytes: 18_000_000,
            sha256Verified: true,
          },
        ],
        networkEvents: [
          { target: "github.com", received: 12_000 },
          { target: "objects.githubusercontent.com", received: 60_000_000 },
        ],
      }),
    );

    const summary = await readInstallAudit(home);
    expect(summary).toEqual({
      schema: WEB_INSTALLER_AUDIT_SCHEMA,
      verified: true,
      ed25519Verified: true,
      sha256AllVerified: true,
      installerVersion: "0.5.0",
      completedAt: "2026-12-13T10:00:00.000Z",
      installMode: "simple",
      componentCount: 2,
      verifiedComponentCount: 2,
      totalBytesReceived: 60_012_000,
      domains: ["github.com", "objects.githubusercontent.com"],
      publicKeyFingerprint: "ed25519:abcdef1234567890",
    });
  });

  it("returns null gracefully when install-audit.json does not exist", async () => {
    const home = makeTempHome();
    expect(await readInstallAudit(home)).toBeNull();
  });

  it("returns null gracefully on malformed JSON or wrong schema", async () => {
    const home = makeTempHome();
    const auditFile = defaultInstallAuditPath(home);
    mkdirSync(path.dirname(auditFile), { recursive: true });

    writeFileSync(auditFile, "{not valid json");
    expect(await readInstallAudit(home)).toBeNull();

    writeFileSync(
      auditFile,
      JSON.stringify({ schema: "other.schema/v9", components: [] }),
    );
    expect(await readInstallAudit(home)).toBeNull();
  });

  it("marks verified false when any component SHA-256 fails", async () => {
    const home = makeTempHome();
    const auditFile = defaultInstallAuditPath(home);
    mkdirSync(path.dirname(auditFile), { recursive: true });
    writeFileSync(
      auditFile,
      JSON.stringify({
        schema: WEB_INSTALLER_AUDIT_SCHEMA,
        manifest: { ed25519Verified: true },
        components: [
          { id: "core", sizeBytes: 1000, sha256Verified: true },
          { id: "extra", sizeBytes: 2000, sha256Verified: false },
        ],
        networkEvents: [],
      }),
    );

    const summary = await readInstallAudit(home);
    expect(summary?.verified).toBe(false);
    expect(summary?.ed25519Verified).toBe(true);
    expect(summary?.sha256AllVerified).toBe(false);
    expect(summary?.verifiedComponentCount).toBe(1);
    expect(summary?.totalBytesReceived).toBe(3000);
  });
});
