// Static native accessibility bridge wiring & adapter bridging Track 2A's
// `./native-ax.ts` (`hoverAt`, `adjustDepth`, `extractContext`) to Track 2B's
// `PointChatController` interface (`hitTest`, `adjustScope`, `inspect`, `windowAt`).
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  PointChatBounds,
  PointChatMatchQuality,
} from "../../shared/point-chat.js";
import type { Logger } from "../log.js";
import {
  createPointNativeBridge as createNativeAxBridge,
  type NativeApprovedWindowRef,
  type NativeExtractedContext,
  type NativeHoverResult,
  type NativePointRect,
  type NativeRegionCaptureInput,
  type NativeVisibleWindowInfo,
  type NativeVisibleWindowsResult,
  type NativeWindowCaptureInput,
  type NativeWindowCaptureResult,
  type PointNativeBridge as NativeAxBridge,
} from "./native-ax.js";

export type {
  NativeApprovedWindowRef,
  NativeRegionCaptureInput,
  NativeVisibleWindowInfo,
  NativeVisibleWindowsResult,
  NativeWindowCaptureInput,
  NativeWindowCaptureResult,
};

export interface NativePointHit {
  readonly found: boolean;
  readonly mode?: "element" | "window";
  readonly token?: string;
  readonly windowId?: number;
  readonly bounds: PointChatBounds;
  readonly windowBounds?: PointChatBounds;
  readonly matchQuality?: PointChatMatchQuality;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly pid?: number;
  readonly windowTitle?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly label: string;
  readonly isSecure: boolean;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
}

export interface NativePointInspectResult {
  readonly found: boolean;
  readonly mode?: "element" | "window";
  readonly reason?: string;
  readonly token?: string;
  readonly windowId?: number;
  readonly bounds: PointChatBounds;
  readonly windowBounds?: PointChatBounds;
  readonly matchQuality?: PointChatMatchQuality;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly pid?: number;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly label: string;
  readonly text?: string;
  readonly selectedText?: string;
  readonly surrounding?: string;
  readonly isSecure: boolean;
  readonly scopeDepth: number;
  readonly maxScopeDepth: number;
}

export interface NativePointHitOptions {
  readonly excludePid?: number;
  readonly excludePids?: readonly number[];
}

export interface NativePointInspectInput {
  readonly token?: string;
  readonly x?: number;
  readonly y?: number;
  readonly excludePid?: number;
  readonly excludePids?: readonly number[];
}

export interface PointNativeBridge {
  isAvailable?(): boolean;
  warmup?(): Promise<void>;
  beginSession?(): Promise<void>;
  endSession?(): Promise<void>;
  hitTest(
    x: number,
    y: number,
    options?: NativePointHitOptions,
  ): Promise<NativePointHit | null>;
  adjustScope(token: string, delta: -1 | 1): Promise<NativePointHit | null>;
  inspect(
    input: NativePointInspectInput,
  ): Promise<NativePointInspectResult | null>;
  windowAt?(
    x: number,
    y: number,
    options?: NativePointHitOptions,
  ): Promise<NativePointHit | null>;
  listVisibleWindows?(
    bounds: PointChatBounds,
    options?: NativePointHitOptions,
  ): Promise<NativeVisibleWindowsResult | null>;
  captureWindow?(
    input: NativeWindowCaptureInput,
  ): Promise<NativeWindowCaptureResult | null>;
  captureApprovedRegion?(
    input: NativeRegionCaptureInput,
  ): Promise<NativeWindowCaptureResult | null>;
  dispose?(): void | Promise<void>;
}

export interface PointNativeBridgeLoadOptions {
  readonly log?: Logger;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly here?: string;
  readonly helperBinaryPath?: string | null;
  readonly cacheDir?: string;
  readonly excludePid?: number;
  readonly excludePids?: readonly number[];
  readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
  };
  readonly physicalToDipRect?: (rect: NativePointRect) => NativePointRect;
  readonly moduleLoader?: (specifier: string) => Promise<unknown>;
}

const MAX_CACHED_TOKEN_DEPTHS = 64;

const MAX_CACHED_BINARY_INSPECT_BYTES = 16 * 1024 * 1024;
const MACHO_MAGICS = new Set([
  0xcffaedfe, 0xfeedfacf, 0xcefaedfe, 0xfeedface, 0xcafebabe, 0xbebafeca,
]);

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function isTrustedOwnerUid(uid: number): boolean {
  if (typeof process.getuid !== "function") return true;
  return uid === process.getuid();
}

function cachedBinarySupportsPointOps(fullPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, "r");
    const header = Buffer.alloc(4);
    const readHead = readSync(fd, header, 0, 4, 0);
    if (readHead < 4) return false;
    const magic = header.readUInt32BE(0);
    if (!MACHO_MAGICS.has(magic)) {
      // Allow non-Mach-O test scripts through to runtime ready handshake.
      return true;
    }
    const stat = statSync(fullPath);
    const size = Math.min(stat.size, MAX_CACHED_BINARY_INSPECT_BYTES);
    const buf = Buffer.alloc(size);
    const readBytes = readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, readBytes).includes("point_element_at");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isSafeCachedMacQueryDir(cacheDir: string): boolean {
  try {
    const dirStat = lstatSync(cacheDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    if (process.platform !== "win32") {
      if ((dirStat.mode & 0o022) !== 0) return false;
      if (!isTrustedOwnerUid(dirStat.uid)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isSafeCachedMacQueryBinary(fullPath: string): {
  readonly ok: boolean;
  readonly mtimeMs: number;
} {
  try {
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { ok: false, mtimeMs: -1 };
    }
    if (process.platform !== "win32") {
      if ((stat.mode & 0o111) === 0) return { ok: false, mtimeMs: -1 };
      if ((stat.mode & 0o022) !== 0) return { ok: false, mtimeMs: -1 };
      if (stat.nlink !== 1) return { ok: false, mtimeMs: -1 };
      if (!isTrustedOwnerUid(stat.uid)) return { ok: false, mtimeMs: -1 };
    }
    if (!cachedBinarySupportsPointOps(fullPath)) {
      return { ok: false, mtimeMs: -1 };
    }
    return { ok: true, mtimeMs: stat.mtimeMs };
  } catch {
    return { ok: false, mtimeMs: -1 };
  }
}

function findNewestCachedMacQueryBinary(cacheDir: string): string | null {
  try {
    if (!isSafeCachedMacQueryDir(cacheDir)) return null;
    let bestPath: string | null = null;
    let bestMtimeMs = -1;
    for (const name of readdirSync(cacheDir)) {
      if (!name.startsWith("mac-cg-query-") || name.endsWith(".swift")) {
        continue;
      }
      const fullPath = path.join(cacheDir, name);
      const checked = isSafeCachedMacQueryBinary(fullPath);
      if (checked.ok && checked.mtimeMs > bestMtimeMs) {
        bestMtimeMs = checked.mtimeMs;
        bestPath = fullPath;
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

/**
 * Resolves the macOS `linger-window-share --query-daemon` binary in order:
 * 1. Explicit `helperBinaryPath` override
 * 2. Packaged app resources (`computer/LingerWindowShare.app/Contents/MacOS/linger-window-share`)
 * 3. Local dev build output (`dist/computer/darwin-<arch>/LingerWindowShare.app/...`) — skipped when packaged
 * 4. Validated daemon-compiled `~/Library/Caches/linger/mac-cg-query-*` binary
 */
export function resolveMacPointHelperBinary(options: {
  readonly helperBinaryPath?: string | null;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly here?: string;
  readonly arch?: string;
  readonly cacheDir?: string;
}): string | null {
  const explicit = options.helperBinaryPath?.trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }

  const arch = options.arch ?? process.arch;
  const candidates: string[] = [];

  if (options.resourcesPath) {
    candidates.push(
      path.join(
        options.resourcesPath,
        "computer",
        "LingerWindowShare.app",
        "Contents",
        "MacOS",
        "linger-window-share",
      ),
      path.join(
        options.resourcesPath,
        "LingerWindowShare.app",
        "Contents",
        "MacOS",
        "linger-window-share",
      ),
      path.join(options.resourcesPath, "computer", "linger-window-share"),
    );
  }

  if (options.isPackaged !== true) {
    const devRoots = new Set<string>();
    if (options.here) {
      devRoots.add(path.resolve(options.here, "../.."));
      devRoots.add(path.resolve(options.here, "../../.."));
    } else {
      const cwd = process.cwd();
      devRoots.add(cwd);
      devRoots.add(path.join(cwd, "apps", "desktop"));
    }

    for (const root of devRoots) {
      const targetDir = path.join(root, "dist", "computer", `darwin-${arch}`);
      candidates.push(
        path.join(
          targetDir,
          "LingerWindowShare.app",
          "Contents",
          "MacOS",
          "linger-window-share",
        ),
        path.join(targetDir, "linger-window-share"),
      );
    }
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const cacheDir =
    options.cacheDir ?? path.join(os.homedir(), "Library", "Caches", "linger");
  return findNewestCachedMacQueryBinary(cacheDir);
}

function firstNonEmpty(
  ...values: readonly (string | undefined)[]
): string | undefined {
  for (const val of values) {
    const trimmed = val?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function mapHoverToHit(hit: NativeHoverResult): NativePointHit {
  const label = hit.isSecure
    ? "Protected field"
    : (firstNonEmpty(
        hit.title,
        hit.valuePreview,
        hit.description,
        hit.windowTitle,
        hit.roleDescription,
        hit.role,
        hit.appName,
      ) ?? "Selected item");
  return {
    found: hit.found,
    mode: hit.kind === "window_fallback" ? "window" : "element",
    ...(hit.token ? { token: hit.token } : {}),
    ...(hit.windowId !== undefined ? { windowId: hit.windowId } : {}),
    bounds: hit.bounds,
    ...(hit.windowBounds ? { windowBounds: hit.windowBounds } : {}),
    ...(hit.matchQuality ? { matchQuality: hit.matchQuality } : {}),
    appName: hit.appName || "Screen",
    ...(hit.bundleId ? { bundleId: hit.bundleId } : {}),
    ...(hit.appPath ? { appPath: hit.appPath } : {}),
    ...(hit.pid !== undefined ? { pid: hit.pid } : {}),
    ...(!hit.isSecure && hit.windowTitle
      ? { windowTitle: hit.windowTitle }
      : {}),
    ...(hit.role ? { role: hit.role } : {}),
    ...(hit.subrole ? { subrole: hit.subrole } : {}),
    label,
    isSecure: hit.isSecure,
    scopeDepth: hit.depthIndex,
    maxScopeDepth: hit.maxDepthIndex,
  };
}

function mapContextToInspect(
  ctx: NativeExtractedContext,
  token: string | undefined,
  depthMeta?: { readonly scopeDepth: number; readonly maxScopeDepth: number },
): NativePointInspectResult {
  if (!ctx.found && ctx.reason) {
    return {
      found: false,
      reason: ctx.reason,
      ...(token ? { token } : {}),
      bounds: ctx.bounds,
      appName: "",
      label: "",
      isSecure: false,
      scopeDepth: depthMeta?.scopeDepth ?? 0,
      maxScopeDepth: depthMeta?.maxScopeDepth ?? 0,
    };
  }
  const label = ctx.isSecure
    ? "Protected field"
    : (firstNonEmpty(
        ctx.title,
        ctx.description,
        ctx.windowTitle,
        ctx.roleDescription,
        ctx.role,
        ctx.appName,
      ) ?? "Selected element");
  const text = ctx.isSecure
    ? undefined
    : firstNonEmpty(ctx.value, ctx.title, ctx.description);
  const selectedText = ctx.isSecure
    ? undefined
    : firstNonEmpty(ctx.selectedText);
  const surroundingLines = ctx.isSecure
    ? []
    : ctx.surrounding
        .map((item) => item.text.trim())
        .filter((line) => line.length > 0);
  const surrounding =
    surroundingLines.length > 0 ? surroundingLines.join("\n") : undefined;

  return {
    found: ctx.found,
    mode: ctx.kind === "window_fallback" ? "window" : "element",
    ...(token ? { token } : {}),
    ...(ctx.windowId !== undefined ? { windowId: ctx.windowId } : {}),
    bounds: ctx.bounds,
    ...(ctx.windowBounds ? { windowBounds: ctx.windowBounds } : {}),
    ...(ctx.matchQuality ? { matchQuality: ctx.matchQuality } : {}),
    appName: ctx.appName || "Screen",
    ...(ctx.bundleId ? { bundleId: ctx.bundleId } : {}),
    ...(ctx.appPath ? { appPath: ctx.appPath } : {}),
    ...(ctx.pid !== undefined ? { pid: ctx.pid } : {}),
    ...(!ctx.isSecure && ctx.windowTitle
      ? { windowTitle: ctx.windowTitle }
      : {}),
    ...(!ctx.isSecure && ctx.browserUrl ? { browserUrl: ctx.browserUrl } : {}),
    ...(ctx.role ? { role: ctx.role } : {}),
    ...(ctx.subrole ? { subrole: ctx.subrole } : {}),
    label,
    ...(text ? { text } : {}),
    ...(selectedText ? { selectedText } : {}),
    ...(surrounding ? { surrounding } : {}),
    isSecure: ctx.isSecure,
    scopeDepth: depthMeta?.scopeDepth ?? 0,
    maxScopeDepth: depthMeta?.maxScopeDepth ?? 0,
  };
}

function mergeExcludePids(
  ...sources: readonly (number | readonly number[] | undefined)[]
): readonly number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const add = (pid: number): void => {
    if (!Number.isFinite(pid) || pid <= 0) return;
    const normalized = Math.trunc(pid);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  for (const src of sources) {
    if (typeof src === "number") {
      add(src);
    } else if (Array.isArray(src)) {
      for (const pid of src) {
        if (typeof pid === "number") add(pid);
      }
    }
  }
  return out;
}

/**
 * Adapts Track 2A's low-level `NativeAxBridge` (`hoverAt`, `adjustDepth`,
 * `extractContext`) to `PointChatController`'s `PointNativeBridge` contract.
 */
export function adaptNativeAxBridge(
  axBridge: NativeAxBridge,
  options: {
    readonly available?: boolean;
    readonly defaultExcludePid?: number;
    readonly defaultExcludePids?: readonly number[];
  } = {},
): PointNativeBridge {
  const tokenDepths = new Map<
    string,
    { readonly scopeDepth: number; readonly maxScopeDepth: number }
  >();
  const available = options.available ?? true;

  const rememberDepth = (hit: NativePointHit): void => {
    if (!hit.token) return;
    if (tokenDepths.size >= MAX_CACHED_TOKEN_DEPTHS) {
      const oldest = tokenDepths.keys().next().value;
      if (oldest !== undefined) tokenDepths.delete(oldest);
    }
    tokenDepths.set(hit.token, {
      scopeDepth: hit.scopeDepth,
      maxScopeDepth: hit.maxScopeDepth,
    });
  };

  const excludePidsFor = (opts?: {
    readonly excludePid?: number;
    readonly excludePids?: readonly number[];
  }): readonly number[] =>
    mergeExcludePids(
      opts?.excludePids,
      opts?.excludePid,
      options.defaultExcludePids,
      options.defaultExcludePid,
    );

  return {
    isAvailable: () => available,
    warmup: () => axBridge.warmup(),
    beginSession: () =>
      axBridge.beginSession ? axBridge.beginSession() : Promise.resolve(),
    endSession: () =>
      axBridge.endSession ? axBridge.endSession() : Promise.resolve(),
    hitTest: async (x, y, opts) => {
      const res = await axBridge.hoverAt({
        x,
        y,
        excludePids: excludePidsFor(opts),
      });
      if (!res) return null;
      const mapped = mapHoverToHit(res);
      rememberDepth(mapped);
      return mapped;
    },
    adjustScope: async (token, delta) => {
      const res = await axBridge.adjustDepth({ token, delta });
      if (!res) return null;
      const mapped = mapHoverToHit(res);
      rememberDepth(mapped);
      return mapped;
    },
    inspect: async (input) => {
      const res = await axBridge.extractContext({
        ...(input.token ? { token: input.token } : {}),
        x: input.x ?? 0,
        y: input.y ?? 0,
        excludePids: excludePidsFor(input),
      });
      if (!res) return null;
      const depthMeta = input.token ? tokenDepths.get(input.token) : undefined;
      return mapContextToInspect(res, input.token, depthMeta);
    },
    windowAt: async (x, y, opts) => {
      const req = { x, y, excludePids: excludePidsFor(opts) };
      const res = axBridge.windowAt
        ? await axBridge.windowAt(req)
        : await axBridge.hoverAt(req);
      return res ? mapHoverToHit(res) : null;
    },
    listVisibleWindows: async (bounds, opts) => {
      if (!axBridge.listVisibleWindows) return null;
      return axBridge.listVisibleWindows({
        bounds,
        excludePids: excludePidsFor(opts),
      });
    },
    captureWindow: async (input) => {
      if (!axBridge.captureWindow) return null;
      return axBridge.captureWindow(input);
    },
    captureApprovedRegion: async (input) => {
      if (!axBridge.captureApprovedRegion) return null;
      return axBridge.captureApprovedRegion(input);
    },
    dispose: () => {
      tokenDepths.clear();
      axBridge.dispose();
    },
  };
}

export function createNoopPointNativeBridge(): PointNativeBridge {
  return {
    isAvailable: () => false,
    warmup: async () => undefined,
    beginSession: async () => undefined,
    endSession: async () => undefined,
    hitTest: async () => null,
    adjustScope: async () => null,
    inspect: async () => null,
    windowAt: async () => null,
    listVisibleWindows: async () => null,
    captureWindow: async () => null,
    captureApprovedRegion: async () => null,
    dispose: () => undefined,
  };
}

function isPointNativeBridge(value: unknown): value is PointNativeBridge {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.hitTest === "function" &&
    typeof candidate.adjustScope === "function" &&
    typeof candidate.inspect === "function"
  );
}

function isNativeAxBridge(value: unknown): value is NativeAxBridge {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.hoverAt === "function" &&
    typeof candidate.adjustDepth === "function" &&
    typeof candidate.extractContext === "function"
  );
}

/**
 * Statically constructs the cross-platform Point & Chat native accessibility
 * bridge with zero dynamic-import runtime hazard under esbuild.
 */
export function createWiredPointNativeBridge(
  options: PointNativeBridgeLoadOptions = {},
): PointNativeBridge {
  const platform = options.platform ?? process.platform;
  const helperBinaryPath =
    platform === "darwin"
      ? resolveMacPointHelperBinary({
          helperBinaryPath: options.helperBinaryPath,
          resourcesPath: options.resourcesPath,
          isPackaged: options.isPackaged,
          here: options.here,
          arch: options.arch,
          cacheDir: options.cacheDir,
        })
      : (options.helperBinaryPath ?? null);

  if (platform === "darwin" && !helperBinaryPath) {
    options.log?.warn("point_chat.mac_helper_not_found", {
      resourcesPath: options.resourcesPath ?? null,
    });
    return createNoopPointNativeBridge();
  }

  const bridgeLog = options.log
    ? {
        info: (...args: unknown[]) => {
          const [msg, fields] = args;
          options.log?.info(
            typeof msg === "string" && msg ? msg : "point_chat.native_ax",
            fields && typeof fields === "object"
              ? (fields as Record<string, unknown>)
              : undefined,
          );
        },
        warn: (...args: unknown[]) => {
          const [msg, fields] = args;
          options.log?.warn(
            typeof msg === "string" && msg ? msg : "point_chat.native_ax",
            fields && typeof fields === "object"
              ? (fields as Record<string, unknown>)
              : undefined,
          );
        },
      }
    : undefined;

  const axBridge = createNativeAxBridge({
    platform,
    helperBinaryPath,
    ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    ...(bridgeLog ? { log: bridgeLog } : {}),
    ...(options.dipToPhysicalPoint
      ? { dipToPhysicalPoint: options.dipToPhysicalPoint }
      : {}),
    ...(options.physicalToDipRect
      ? { physicalToDipRect: options.physicalToDipRect }
      : {}),
  });
  return adaptNativeAxBridge(axBridge, {
    available: true,
    defaultExcludePid: options.excludePid ?? process.pid,
    ...(options.excludePids ? { defaultExcludePids: options.excludePids } : {}),
  });
}

/**
 * Loads the Point & Chat native accessibility bridge. Uses the statically
 * bundled `./native-ax.ts` adapter by default, and still supports an explicit
 * `moduleLoader` override for isolated unit tests.
 */
export async function loadPointNativeBridge(
  options: PointNativeBridgeLoadOptions = {},
): Promise<PointNativeBridge> {
  if (options.moduleLoader) {
    try {
      const loaded = (await options.moduleLoader("./native-ax.js")) as Record<
        string,
        unknown
      > | null;
      if (!loaded || typeof loaded !== "object") {
        return createNoopPointNativeBridge();
      }
      const factory =
        typeof loaded.createPointNativeBridge === "function"
          ? (loaded.createPointNativeBridge as (
              opts?: PointNativeBridgeLoadOptions,
            ) => unknown)
          : typeof loaded.default === "function"
            ? (loaded.default as (
                opts?: PointNativeBridgeLoadOptions,
              ) => unknown)
            : undefined;
      if (factory) {
        const created = await Promise.resolve(factory(options));
        if (isPointNativeBridge(created)) return created;
        if (isNativeAxBridge(created)) {
          return adaptNativeAxBridge(created, {
            available: true,
            defaultExcludePid: options.excludePid ?? process.pid,
            ...(options.excludePids
              ? { defaultExcludePids: options.excludePids }
              : {}),
          });
        }
      }
      if (isPointNativeBridge(loaded.default)) {
        return loaded.default;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") {
        options.log?.warn("point_chat.native_bridge_unavailable", {
          error: String(error),
        });
      }
    }
    return createNoopPointNativeBridge();
  }

  return createWiredPointNativeBridge(options);
}
