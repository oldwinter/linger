import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { chmod, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

import { afterEach, vi } from "vitest";

import { ConfigStore, type DesktopConfig } from "./config.js";
import type { Logger } from "./log.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";

export const silentLog: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const tempDirectories: string[] = [];

async function reopenForRemoval(directory: string): Promise<void> {
  await chmod(directory, 0o700).catch(() => undefined);
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.isSymbolicLink()) return;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await reopenForRemoval(child);
      } else if (process.platform === "win32") {
        await chmod(child, 0o600).catch(() => undefined);
      }
    }),
  );
}

afterEach(async () => {
  // Windows caps hard links per file. Do not let repeated test runs exhaust
  // the executable's links and fall back to copying it for every fixture.
  await Promise.all(
    tempDirectories.splice(0).map(async (directory) => {
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EACCES" && code !== "EPERM") throw error;
        // Verified localmodels kits are sealed read-only; reopen before cleanup.
        await reopenForRemoval(directory);
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    }),
  );
});

export function tempDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "desktop-test-"));
  tempDirectories.push(directory);
  return directory;
}

/**
 * Places the running Node.js at a simulated runtime's binary path. The runtime
 * keeps its target layout, but the installer stub runs on the host: Windows
 * can hardlink without Developer Mode and spawns the .exe.
 */
export function fixtureNode(binary: string): void {
  if (process.platform !== "win32") {
    symlinkSync(process.execPath, binary);
    return;
  }
  const put = (file: string) => {
    try {
      linkSync(process.execPath, file);
    } catch {
      copyFileSync(process.execPath, file);
    }
  };
  put(binary);
  if (path.extname(binary) !== ".exe") put(binary + ".exe");
}

/**
 * Waits for state the installer stub's real subprocess reports. Subprocesses
 * can take longer under load, especially on Windows.
 */
export function waitForInstaller<T>(check: () => T): Promise<T> {
  return vi.waitFor(check, {
    timeout: process.platform === "win32" ? 10_000 : 5_000,
  });
}

export const testHost = (
  modules: readonly Module[],
  defaults: Partial<DesktopConfig> = {},
  bus = new EventBus(),
): ModuleHost =>
  new ModuleHost(modules, {
    config: new ConfigStore(
      path.join(tempDirectory(), "config.json"),
      defaults,
    ),
    log: silentLog,
    bus,
  });

export const stubModule = (name: string, dependsOn: string[] = []): Module => ({
  name,
  dependsOn,
  start: async () => {},
  stop: async () => {},
});

export interface TestZipEntry {
  readonly name: string;
  readonly data?: Buffer | string;
  readonly directory?: boolean;
  readonly method?: number;
  readonly flags?: number;
  readonly versionMadeBy?: number;
  readonly externalAttr?: number;
  readonly localName?: string;
  readonly crc32Override?: number;
  readonly uncompressedSizeOverride?: number;
  readonly dataDescriptor?: boolean;
}

export function buildTestZip(
  entries: readonly TestZipEntry[],
  options?: { readonly forceZip64?: boolean },
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const isDir = entry.directory === true || entry.name.endsWith("/");
    const rawData = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(entry.data ?? "", "utf8");
    const method = entry.method ?? (isDir ? 0 : 8);
    const compressed =
      method === 8 && !isDir ? deflateRawSync(rawData) : rawData;
    const entryCrc = entry.crc32Override ?? crc32(rawData) >>> 0;
    const uncompressedSize = entry.uncompressedSizeOverride ?? rawData.length;
    const flags = (entry.flags ?? 0) | (entry.dataDescriptor ? 0x0008 : 0);
    const nameBuf = Buffer.from(entry.name, "utf8");
    const localNameBuf = Buffer.from(entry.localName ?? entry.name, "utf8");
    const versionMadeBy = entry.versionMadeBy ?? 0x031e;
    const externalAttr =
      entry.externalAttr ?? (isDir ? 0o040755 << 16 : 0o100644 << 16);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(options?.forceZip64 ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : entryCrc, 14);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : uncompressedSize, 22);
    lfh.writeUInt16LE(localNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = entry.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.dataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(entryCrc, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(uncompressedSize, 12);
    }

    const useZip64Entry = options?.forceZip64 === true;
    const cdExtra = useZip64Entry ? Buffer.alloc(28) : Buffer.alloc(0);
    if (useZip64Entry) {
      cdExtra.writeUInt16LE(0x0001, 0);
      cdExtra.writeUInt16LE(24, 2);
      cdExtra.writeBigUInt64LE(BigInt(uncompressedSize), 4);
      cdExtra.writeBigUInt64LE(BigInt(compressed.length), 12);
      cdExtra.writeBigUInt64LE(BigInt(offset), 20);
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(versionMadeBy, 4);
    cdh.writeUInt16LE(useZip64Entry ? 45 : 20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(entryCrc, 16);
    cdh.writeUInt32LE(useZip64Entry ? 0xffffffff : compressed.length, 20);
    cdh.writeUInt32LE(useZip64Entry ? 0xffffffff : uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(cdExtra.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt32LE(externalAttr >>> 0, 38);
    cdh.writeUInt32LE(useZip64Entry ? 0xffffffff : offset, 42);

    localParts.push(lfh, localNameBuf, compressed, dd);
    cdParts.push(cdh, nameBuf, cdExtra);
    offset += lfh.length + localNameBuf.length + compressed.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const cdOffset = offset;
  const cdSize = cdBuf.length;

  if (options?.forceZip64) {
    const zip64EocdOffset = cdOffset + cdSize;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(entries.length), 24);
    z64.writeBigUInt64LE(BigInt(entries.length), 32);
    z64.writeBigUInt64LE(BigInt(cdSize), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    loc.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 4);
    eocd.writeUInt16LE(0xffff, 6);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, cdBuf, z64, loc, eocd]);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function buildTestZipFromDirectory(
  rootDir: string,
  prefix = "Linger",
): Buffer {
  const entries: TestZipEntry[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const fullPath = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const info = lstatSync(fullPath);
      if (info.isDirectory()) {
        walk(fullPath, rel);
      } else if (info.isFile()) {
        entries.push({
          name: prefix ? `${prefix}/${rel}` : rel,
          data: readFileSync(fullPath),
        });
      }
    }
  };
  walk(rootDir, "");
  return buildTestZip(entries);
}

export function signTestManifestPayload<T>(payload: T) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = sign(null, bytes, privateKey).toString("base64");
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    payload,
    bytes,
    signature,
    publicKeyPem,
    signedManifest: {
      manifestBase64: bytes.toString("base64"),
      signature,
    },
  };
}

export function makeTestSpawnRecorder() {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const spawn = (file: string, args: readonly string[]) => {
    calls.push({ file, args });
    const child = Object.assign(new EventEmitter(), { unref: () => {} });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  return { calls, spawn };
}
