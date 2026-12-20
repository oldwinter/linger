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

import {
  ATLAS_VIDEOS_IPC,
  type AtlasVideosBridgeInfo,
} from "../../shared/atlas-videos.js";
import { rejectForbiddenKeys } from "../../shared/world-radio.js";
import { createConfigAirGapAdapter } from "../companion-vault-keys.js";
import type { ComputerDaemonModule } from "../computer-daemon.js";
import { defaultEffectiveUid } from "../computer-daemon-bridge.js";
import type { ModuleContext } from "../modules.js";
import {
  defaultIsPidAlive,
  isLoopbackHttpUrl,
} from "../world-radio/gateway-reader.js";

export const ATLAS_VIDEOS_GATEWAY_SUBDIR = "atlas-videos";
export const ATLAS_VIDEOS_GATEWAY_FILENAME = "gateway.json";
const MAX_GATEWAY_DESCRIPTOR_BYTES = 8 * 1024;

export interface AtlasVideosGatewayDescriptor {
  readonly baseUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly updatedAt: string;
}

export interface ReadAtlasVideosGatewayOptions {
  readonly expectedUid?: number;
  readonly platform?: NodeJS.Platform;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface AtlasVideosGatewayReaderOptions extends ReadAtlasVideosGatewayOptions {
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

export function atlasVideosGatewayPath(stateDir: string): string {
  return path.join(
    path.resolve(stateDir),
    ATLAS_VIDEOS_GATEWAY_SUBDIR,
    ATLAS_VIDEOS_GATEWAY_FILENAME,
  );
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
  options?: ReadAtlasVideosGatewayOptions,
): {
  readonly descriptor: AtlasVideosGatewayDescriptor;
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
  const gatewayDir = path.join(resolvedStateDir, ATLAS_VIDEOS_GATEWAY_SUBDIR);
  if (!validateGatewayParentDir(gatewayDir, expectedUid, platform)) {
    return null;
  }

  const gatewayFile = path.join(gatewayDir, ATLAS_VIDEOS_GATEWAY_FILENAME);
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

export function readAtlasVideosGatewayDescriptor(
  stateDir: string,
  options?: ReadAtlasVideosGatewayOptions,
): AtlasVideosGatewayDescriptor | null {
  return readDescriptorWithStat(stateDir, options)?.descriptor ?? null;
}

export class AtlasVideosGatewayReader {
  readonly #options: AtlasVideosGatewayReaderOptions;
  #cached:
    | {
        readonly stateDir: string;
        readonly descriptor: AtlasVideosGatewayDescriptor;
        readonly mtimeMs: number;
        readonly size: number;
        readonly ino: number;
      }
    | undefined;

  constructor(options: AtlasVideosGatewayReaderOptions) {
    this.#options = options;
  }

  invalidate(): void {
    this.#cached = undefined;
  }

  read(options?: {
    readonly refresh?: boolean;
  }): AtlasVideosGatewayDescriptor | null {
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
        const fileStat = lstatSync(atlasVideosGatewayPath(stateDir));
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
        // Fall through to fresh read when file disappears.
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

export interface RegisterAtlasVideosIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly ctx: ModuleContext;
}

function optionalDaemon(ctx: ModuleContext): ComputerDaemonModule | undefined {
  try {
    return ctx.get<ComputerDaemonModule>("ComputerDaemon");
  } catch {
    return undefined;
  }
}

export function registerAtlasVideosIpc(
  options: RegisterAtlasVideosIpcOptions,
): () => void {
  const { handle, ctx } = options;
  const airGap = createConfigAirGapAdapter(() => ctx.config.get());
  const reader = new AtlasVideosGatewayReader({
    stateDir: () => optionalDaemon(ctx)?.stateDirectory() ?? "",
    isDaemonOnline: () => {
      const runtime = optionalDaemon(ctx)?.state?.();
      return runtime !== "stopped" && runtime !== "crashed";
    },
  });

  handle(
    ATLAS_VIDEOS_IPC.atlasVideosGetBridge,
    (): AtlasVideosBridgeInfo | null => {
      const desc = reader.read();
      if (!desc) return null;
      return {
        baseUrl: desc.baseUrl,
        token: desc.token,
        airGapped: airGap.isAirGapped(),
      };
    },
  );

  const offBridge = ctx.bus.on("computer.bridge_connected", () => {
    reader.invalidate();
  });
  const offRuntime = ctx.bus.on("runtime.state", (runtimeState) => {
    if (runtimeState === "stopped" || runtimeState === "crashed") {
      reader.invalidate();
    }
  });

  return () => {
    offBridge();
    offRuntime();
    reader.invalidate();
  };
}
