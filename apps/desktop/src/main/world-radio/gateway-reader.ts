import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import { rejectForbiddenKeys } from "../../shared/world-radio.js";
import { defaultEffectiveUid } from "../computer-daemon-bridge.js";

export const WORLD_RADIO_GATEWAY_SUBDIR = "world-radio";
export const WORLD_RADIO_GATEWAY_FILENAME = "gateway.json";
const MAX_GATEWAY_DESCRIPTOR_BYTES = 8 * 1024;

export interface WorldRadioGatewayDescriptor {
  readonly baseUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly updatedAt: string;
}

export interface ReadWorldRadioGatewayOptions {
  readonly expectedUid?: number;
  readonly platform?: NodeJS.Platform;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface WorldRadioGatewayReaderOptions extends ReadWorldRadioGatewayOptions {
  readonly stateDir: () => string;
  readonly isDaemonOnline?: () => boolean;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const rawDescriptorSchema = z
  .object({
    base_url: z.string().trim().min(1).max(512),
    token: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        (value) => !hasControlChars(value) && !/\s/u.test(value),
        "Invalid gateway token",
      ),
    pid: z.number().int().gt(1),
    updated_at: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((value) => !hasControlChars(value), "Invalid updated_at"),
  })
  .strict();

export function worldRadioGatewayPath(stateDir: string): string {
  return path.join(
    path.resolve(stateDir),
    WORLD_RADIO_GATEWAY_SUBDIR,
    WORLD_RADIO_GATEWAY_FILENAME,
  );
}

export function isLoopbackHttpUrl(raw: string): string | null {
  if (!raw || hasControlChars(raw) || raw.length > 512) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (!parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host !== "127.0.0.1" &&
      host !== "localhost" &&
      host !== "::1" &&
      host !== "[::1]"
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function validateGatewayParentDir(
  dirPath: string,
  expectedUid: number,
  platform: NodeJS.Platform,
): boolean {
  let info: Stats;
  try {
    info = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  if (platform !== "win32") {
    if (info.uid !== expectedUid) return false;
    if ((info.mode & 0o022) !== 0) return false;
  }
  return true;
}

function readDescriptorWithStat(
  stateDir: string,
  options?: ReadWorldRadioGatewayOptions,
): {
  readonly descriptor: WorldRadioGatewayDescriptor;
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
} | null {
  if (!stateDir || hasControlChars(stateDir) || !path.isAbsolute(stateDir)) {
    return null;
  }
  const platform = options?.platform ?? process.platform;
  const expectedUid = options?.expectedUid ?? defaultEffectiveUid();
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;

  const resolvedStateDir = path.resolve(stateDir);
  const radioDir = path.join(resolvedStateDir, WORLD_RADIO_GATEWAY_SUBDIR);
  if (!validateGatewayParentDir(radioDir, expectedUid, platform)) {
    return null;
  }

  const gatewayFile = path.join(radioDir, WORLD_RADIO_GATEWAY_FILENAME);
  try {
    const fileLstat = lstatSync(gatewayFile);
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(gatewayFile, flags);
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size <= 0 ||
      info.size > MAX_GATEWAY_DESCRIPTOR_BYTES
    ) {
      return null;
    }
    if (platform !== "win32") {
      if (info.uid !== expectedUid) return null;
      if ((info.mode & 0o077) !== 0) return null;
    }

    const buf = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const read = readSync(fd, buf, offset, info.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset <= 0) return null;

    const parsedJson: unknown = JSON.parse(
      buf.subarray(0, offset).toString("utf8"),
    );
    const parsed = rawDescriptorSchema.safeParse(
      rejectForbiddenKeys(parsedJson),
    );
    if (!parsed.success) return null;

    const baseUrl = isLoopbackHttpUrl(parsed.data.base_url);
    if (!baseUrl) return null;
    if (!isPidAlive(parsed.data.pid)) return null;

    return {
      descriptor: {
        baseUrl,
        token: parsed.data.token,
        pid: parsed.data.pid,
        updatedAt: parsed.data.updated_at,
      },
      mtimeMs: info.mtimeMs,
      size: info.size,
      ino: info.ino,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptor handle.
      }
    }
  }
}

export function readWorldRadioGatewayDescriptor(
  stateDir: string,
  options?: ReadWorldRadioGatewayOptions,
): WorldRadioGatewayDescriptor | null {
  return readDescriptorWithStat(stateDir, options)?.descriptor ?? null;
}

export class WorldRadioGatewayReader {
  readonly #options: WorldRadioGatewayReaderOptions;
  #cached:
    | {
        readonly stateDir: string;
        readonly descriptor: WorldRadioGatewayDescriptor;
        readonly mtimeMs: number;
        readonly size: number;
        readonly ino: number;
      }
    | undefined;

  constructor(options: WorldRadioGatewayReaderOptions) {
    this.#options = options;
  }

  invalidate(): void {
    this.#cached = undefined;
  }

  read(options?: {
    readonly refresh?: boolean;
  }): WorldRadioGatewayDescriptor | null {
    if (this.#options.isDaemonOnline && !this.#options.isDaemonOnline()) {
      this.#cached = undefined;
      return null;
    }
    const stateDir = this.#options.stateDir();
    const isPidAlive = this.#options.isPidAlive ?? defaultIsPidAlive;

    if (
      !options?.refresh &&
      this.#cached &&
      this.#cached.stateDir === stateDir
    ) {
      const cached = this.#cached;
      try {
        const fileStat = lstatSync(worldRadioGatewayPath(stateDir));
        if (
          !fileStat.isSymbolicLink() &&
          fileStat.isFile() &&
          fileStat.mtimeMs === cached.mtimeMs &&
          fileStat.size === cached.size &&
          fileStat.ino === cached.ino &&
          isPidAlive(cached.descriptor.pid)
        ) {
          return cached.descriptor;
        }
      } catch {
        // File vanished or became unreadable; clear cache and fall through.
      }
      this.#cached = undefined;
    }

    const fresh = readDescriptorWithStat(stateDir, this.#options);
    if (!fresh) {
      this.#cached = undefined;
      return null;
    }
    this.#cached = { stateDir, ...fresh };
    return fresh.descriptor;
  }
}
