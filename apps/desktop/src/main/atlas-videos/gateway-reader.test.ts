import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ATLAS_VIDEOS_GATEWAY_FILENAME,
  ATLAS_VIDEOS_GATEWAY_SUBDIR,
  AtlasVideosGatewayReader,
  readAtlasVideosGatewayDescriptor,
} from "./gateway-reader.js";

const createdDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-atlas-videos-"));
  createdDirs.push(dir);
  return dir;
}

function writeDescriptor(
  stateDir: string,
  payload: Record<string, unknown>,
  mode = 0o600,
): string {
  const subdir = path.join(stateDir, ATLAS_VIDEOS_GATEWAY_SUBDIR);
  mkdirSync(subdir, { recursive: true, mode: 0o700 });
  const filePath = path.join(subdir, ATLAS_VIDEOS_GATEWAY_FILENAME);
  writeFileSync(filePath, JSON.stringify(payload), { mode });
  if (process.platform !== "win32") {
    chmodSync(subdir, 0o700);
    chmodSync(filePath, mode);
  }
  return filePath;
}

describe("AtlasVideosGatewayReader", () => {
  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a valid owner-only loopback gateway descriptor", () => {
    const stateDir = makeStateDir();
    writeDescriptor(stateDir, {
      base_url: "http://127.0.0.1:48123",
      token: "atlas-secret-token",
      pid: process.pid,
      updated_at: "2026-12-20T10:00:00Z",
    });

    const desc = readAtlasVideosGatewayDescriptor(stateDir, {
      isPidAlive: (pid) => pid === process.pid,
    });
    expect(desc).toEqual({
      baseUrl: "http://127.0.0.1:48123",
      token: "atlas-secret-token",
      pid: process.pid,
      updatedAt: "2026-12-20T10:00:00Z",
    });
  });

  it("rejects non-loopback URLs, dead PIDs, symlinks, and world-readable descriptors", () => {
    const stateDir = makeStateDir();
    writeDescriptor(stateDir, {
      base_url: "https://evil.example.com:443",
      token: "tok",
      pid: process.pid,
      updated_at: "2026-12-20T10:00:00Z",
    });
    expect(
      readAtlasVideosGatewayDescriptor(stateDir, { isPidAlive: () => true }),
    ).toBeNull();

    writeDescriptor(stateDir, {
      base_url: "http://127.0.0.1:48123",
      token: "tok",
      pid: 999_999,
      updated_at: "2026-12-20T10:00:00Z",
    });
    expect(
      readAtlasVideosGatewayDescriptor(stateDir, { isPidAlive: () => false }),
    ).toBeNull();

    if (process.platform !== "win32") {
      writeDescriptor(
        stateDir,
        {
          base_url: "http://127.0.0.1:48123",
          token: "tok",
          pid: process.pid,
          updated_at: "2026-12-20T10:00:00Z",
        },
        0o644,
      );
      expect(
        readAtlasVideosGatewayDescriptor(stateDir, { isPidAlive: () => true }),
      ).toBeNull();

      const symState = makeStateDir();
      const target = path.join(symState, "real.json");
      writeFileSync(
        target,
        JSON.stringify({
          base_url: "http://127.0.0.1:48123",
          token: "tok",
          pid: process.pid,
          updated_at: "2026-12-20T10:00:00Z",
        }),
        { mode: 0o600 },
      );
      const subdir = path.join(symState, ATLAS_VIDEOS_GATEWAY_SUBDIR);
      mkdirSync(subdir, { recursive: true, mode: 0o700 });
      symlinkSync(target, path.join(subdir, ATLAS_VIDEOS_GATEWAY_FILENAME));
      expect(
        readAtlasVideosGatewayDescriptor(symState, { isPidAlive: () => true }),
      ).toBeNull();
    }
  });

  it("caches valid descriptors and clears when daemon goes offline", () => {
    const stateDir = makeStateDir();
    writeDescriptor(stateDir, {
      base_url: "http://127.0.0.1:48124",
      token: "cached-token",
      pid: process.pid,
      updated_at: "2026-12-20T10:00:00Z",
    });

    let online = true;
    const reader = new AtlasVideosGatewayReader({
      stateDir: () => stateDir,
      isDaemonOnline: () => online,
      isPidAlive: () => true,
    });

    expect(reader.read()?.token).toBe("cached-token");
    online = false;
    expect(reader.read()).toBeNull();
  });
});
