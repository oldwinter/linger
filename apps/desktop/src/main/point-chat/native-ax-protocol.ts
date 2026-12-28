import type { PointChatMatchQuality } from "../../shared/point-chat.js";
import { isSensitivePrivacyTarget } from "./context-envelope.js";

export interface NativePointRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type NativeMatchQuality = PointChatMatchQuality;

export interface NativeHoverResult {
  readonly found: boolean;
  readonly kind: "ax_element" | "window_fallback";
  readonly token?: string;
  readonly pid?: number;
  readonly windowId?: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly roleDescription?: string;
  readonly title?: string;
  readonly description?: string;
  readonly valuePreview?: string;
  readonly isSecure: boolean;
  readonly bounds: NativePointRect;
  readonly windowBounds?: NativePointRect;
  readonly matchQuality?: NativeMatchQuality;
  readonly depthIndex: number;
  readonly maxDepthIndex: number;
  readonly browserUrl?: string;
}

export interface NativeSurroundingItem {
  readonly role?: string;
  readonly text: string;
}

export interface NativeExtractedContext {
  readonly found: boolean;
  readonly kind: "ax_element" | "window_fallback";
  readonly reason?: string;
  readonly pid?: number;
  readonly windowId?: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly browserUrl?: string;
  readonly role?: string;
  readonly subrole?: string;
  readonly roleDescription?: string;
  readonly title?: string;
  readonly description?: string;
  readonly value?: string;
  readonly selectedText?: string;
  readonly isSecure: boolean;
  readonly bounds: NativePointRect;
  readonly windowBounds?: NativePointRect;
  readonly matchQuality?: NativeMatchQuality;
  readonly surrounding: readonly NativeSurroundingItem[];
  readonly truncated: boolean;
}

export interface NativeWindowCaptureInput {
  readonly windowId: number;
  readonly pid: number;
  readonly cropBounds?: NativePointRect;
  readonly maxEdge?: number;
  readonly maxPngBytes?: number;
  readonly jpegQuality?: number;
}

export interface NativeApprovedWindowRef {
  readonly windowId: number;
  readonly pid: number;
}

export interface NativeRegionCaptureInput {
  readonly approvedWindows: readonly NativeApprovedWindowRef[];
  readonly cropBounds: NativePointRect;
  readonly maxEdge?: number;
  readonly maxPngBytes?: number;
  readonly jpegQuality?: number;
}

export interface NativeWindowCaptureResult {
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly filename: string;
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

export interface NativeVisibleWindowInfo {
  readonly windowId?: number;
  readonly pid?: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly appPath?: string;
  readonly windowTitle?: string;
  readonly bounds: NativePointRect;
  readonly isSecure: boolean;
}

export interface NativeVisibleWindowsResult {
  readonly complete: boolean;
  readonly windows: readonly NativeVisibleWindowInfo[];
}

export interface PointNativeBridge {
  warmup(): Promise<void>;
  beginSession?(): Promise<void>;
  endSession?(): Promise<void>;
  hoverAt(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null>;
  windowAt?(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null>;
  listVisibleWindows?(input: {
    bounds: NativePointRect;
    excludePids: readonly number[];
  }): Promise<NativeVisibleWindowsResult | null>;
  adjustDepth(input: {
    token: string;
    delta: -1 | 1;
  }): Promise<NativeHoverResult | null>;
  extractContext(input: {
    token?: string;
    x: number;
    y: number;
    excludePids: readonly number[];
    maxChars?: number;
    maxSiblings?: number;
  }): Promise<NativeExtractedContext | null>;
  captureWindow?(
    input: NativeWindowCaptureInput,
  ): Promise<NativeWindowCaptureResult | null>;
  captureApprovedRegion?(
    input: NativeRegionCaptureInput,
  ): Promise<NativeWindowCaptureResult | null>;
  dispose(): void;
}

export interface PointNativeBridgeOptions {
  readonly platform: NodeJS.Platform;
  readonly helperBinaryPath?: string | null;
  readonly cacheDir?: string;
  readonly log?: {
    readonly info: (...args: unknown[]) => void;
    readonly warn: (...args: unknown[]) => void;
  };
  readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
  };
  readonly physicalToDipRect?: (rect: NativePointRect) => NativePointRect;
  readonly idleTimeoutMs?: number;
  readonly hoverTimeoutMs?: number;
  readonly firstQueryTimeoutMs?: number;
  readonly maxConsecutiveTimeouts?: number;
  readonly readyTimeoutMs?: number;
  readonly coldReadyTimeoutMs?: number;
  readonly warmReadyTimeoutMs?: number;
  readonly onHelperStderrChunk?: () => void;
}

export const NOOP_POINT_NATIVE_BRIDGE: PointNativeBridge = {
  warmup: () => Promise.resolve(),
  beginSession: () => Promise.resolve(),
  endSession: () => Promise.resolve(),
  hoverAt: () => Promise.resolve(null),
  windowAt: () => Promise.resolve(null),
  listVisibleWindows: () => Promise.resolve(null),
  adjustDepth: () => Promise.resolve(null),
  extractContext: () => Promise.resolve(null),
  captureWindow: () => Promise.resolve(null),
  dispose: () => {},
};

const SECURE_ROLES = new Set([
  "axsecuretextfield",
  "axsecuretextarea",
  "axpasswordfield",
  "password text",
  "password",
]);

const MATCH_QUALITIES = new Set<NativeMatchQuality>([
  "exact",
  "geometry",
  "window_fallback",
  "ambiguous",
]);

export function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? value : undefined;
}

export function readFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function parseMatchQuality(
  value: unknown,
): NativeMatchQuality | undefined {
  if (typeof value !== "string") return undefined;
  return MATCH_QUALITIES.has(value as NativeMatchQuality)
    ? (value as NativeMatchQuality)
    : undefined;
}

export function isSecureMetadata(raw: Record<string, unknown>): boolean {
  if (raw.is_secure === true || raw.isSecure === true) {
    return true;
  }
  const role = (readOptionalString(raw.role) ?? "").trim().toLowerCase();
  const subrole = (readOptionalString(raw.subrole) ?? "").trim().toLowerCase();
  if (SECURE_ROLES.has(role) || SECURE_ROLES.has(subrole)) {
    return true;
  }
  if (
    subrole.includes("secure") ||
    subrole.includes("password") ||
    role.includes("secure") ||
    role.includes("password")
  ) {
    return true;
  }
  const appName = readOptionalString(raw.app_name);
  const bundleId = readOptionalNonEmptyString(raw.bundle_id);
  const windowTitle = readOptionalNonEmptyString(raw.window_title);
  return isSensitivePrivacyTarget({
    ...(appName !== undefined ? { appName } : {}),
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(windowTitle !== undefined ? { windowTitle } : {}),
  });
}

export function parseRect(
  raw: unknown,
  convert?: (rect: NativePointRect) => NativePointRect,
): NativePointRect {
  const rec =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const base: NativePointRect = {
    x: readFiniteNumber(rec.x, 0),
    y: readFiniteNumber(rec.y, 0),
    width: Math.max(0, readFiniteNumber(rec.width, 0)),
    height: Math.max(0, readFiniteNumber(rec.height, 0)),
  };
  if (!convert) return base;
  const mapped = convert(base);
  return {
    x: readFiniteNumber(mapped.x, base.x),
    y: readFiniteNumber(mapped.y, base.y),
    width: Math.max(0, readFiniteNumber(mapped.width, base.width)),
    height: Math.max(0, readFiniteNumber(mapped.height, base.height)),
  };
}

function parseOptionalRect(
  raw: unknown,
  convert?: (rect: NativePointRect) => NativePointRect,
): NativePointRect | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = parseRect(raw, convert);
  if (parsed.width <= 0 || parsed.height <= 0) return undefined;
  return parsed;
}

export function parseHoverResult(
  raw: Record<string, unknown>,
  physicalToDipRect?: (rect: NativePointRect) => NativePointRect,
): NativeHoverResult | null {
  if (raw.found !== true) return null;
  const isSecure = isSecureMetadata(raw);
  const kind: "ax_element" | "window_fallback" =
    raw.kind === "ax_element" ? "ax_element" : "window_fallback";
  const depthIndex = Math.max(
    0,
    Math.trunc(readFiniteNumber(raw.depth_index, 0)),
  );
  const maxDepthIndex = Math.max(
    depthIndex,
    Math.trunc(readFiniteNumber(raw.max_depth_index, 0)),
  );
  const windowBounds = parseOptionalRect(raw.window_bounds, physicalToDipRect);
  const matchQuality = parseMatchQuality(raw.match_quality);
  return {
    found: true,
    kind,
    token: readOptionalNonEmptyString(raw.token),
    pid: readOptionalFiniteNumber(raw.pid),
    windowId: readOptionalFiniteNumber(raw.window_id),
    appName: readOptionalString(raw.app_name) ?? "",
    bundleId: readOptionalNonEmptyString(raw.bundle_id),
    appPath: readOptionalNonEmptyString(raw.app_path),
    windowTitle: readOptionalNonEmptyString(raw.window_title),
    role: readOptionalNonEmptyString(raw.role),
    subrole: readOptionalNonEmptyString(raw.subrole),
    roleDescription: readOptionalNonEmptyString(raw.role_description),
    title: readOptionalNonEmptyString(raw.title),
    description: readOptionalNonEmptyString(raw.description),
    valuePreview: isSecure ? "" : readOptionalString(raw.value_preview),
    isSecure,
    bounds: parseRect(raw.bounds, physicalToDipRect),
    ...(windowBounds ? { windowBounds } : {}),
    ...(matchQuality ? { matchQuality } : {}),
    depthIndex,
    maxDepthIndex,
    browserUrl: readOptionalNonEmptyString(raw.browser_url),
  };
}

export function parseExtractedContext(
  raw: Record<string, unknown>,
  physicalToDipRect?: (rect: NativePointRect) => NativePointRect,
): NativeExtractedContext | null {
  if (raw.found !== true) {
    const reason = readOptionalNonEmptyString(raw.reason);
    if (reason === "window_changed") {
      return {
        found: false,
        kind: "window_fallback",
        reason,
        appName: "",
        isSecure: false,
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        surrounding: [],
        truncated: false,
      };
    }
    return null;
  }
  const isSecure = isSecureMetadata(raw);
  const kind: "ax_element" | "window_fallback" =
    raw.kind === "ax_element" ? "ax_element" : "window_fallback";
  const rawSurrounding =
    !isSecure && Array.isArray(raw.surrounding) ? raw.surrounding : [];
  const surrounding: NativeSurroundingItem[] = [];
  for (const item of rawSurrounding) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (isSecureMetadata(rec)) continue;
    const text = readOptionalString(rec.text);
    if (!text) continue;
    const role = readOptionalNonEmptyString(rec.role);
    surrounding.push(role !== undefined ? { role, text } : { text });
  }
  const windowBounds = parseOptionalRect(raw.window_bounds, physicalToDipRect);
  const matchQuality = parseMatchQuality(raw.match_quality);
  return {
    found: true,
    kind,
    pid: readOptionalFiniteNumber(raw.pid),
    windowId: readOptionalFiniteNumber(raw.window_id),
    appName: readOptionalString(raw.app_name) ?? "",
    bundleId: readOptionalNonEmptyString(raw.bundle_id),
    appPath: readOptionalNonEmptyString(raw.app_path),
    windowTitle: readOptionalNonEmptyString(raw.window_title),
    browserUrl: readOptionalNonEmptyString(raw.browser_url),
    role: readOptionalNonEmptyString(raw.role),
    subrole: readOptionalNonEmptyString(raw.subrole),
    roleDescription: readOptionalNonEmptyString(raw.role_description),
    title: readOptionalNonEmptyString(raw.title),
    description: readOptionalNonEmptyString(raw.description),
    value: isSecure ? "" : readOptionalString(raw.value),
    selectedText: isSecure ? "" : readOptionalString(raw.selected_text),
    isSecure,
    bounds: parseRect(raw.bounds, physicalToDipRect),
    ...(windowBounds ? { windowBounds } : {}),
    ...(matchQuality ? { matchQuality } : {}),
    surrounding,
    truncated: raw.truncated === true,
  };
}

export function parseWindowCaptureResult(
  raw: Record<string, unknown>,
): NativeWindowCaptureResult | null {
  if (raw.found !== true) return null;
  const base64 = readOptionalNonEmptyString(raw.image_base64);
  if (!base64) return null;
  const rawMediaType = readOptionalNonEmptyString(raw.media_type);
  const mediaType: "image/png" | "image/jpeg" =
    rawMediaType === "image/jpeg" ? "image/jpeg" : "image/png";
  const width = Math.max(1, Math.round(readFiniteNumber(raw.width, 0)));
  const height = Math.max(1, Math.round(readFiniteNumber(raw.height, 0)));
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength === 0) return null;
  return {
    bytes,
    byteLength: bytes.byteLength,
    mediaType,
    filename:
      mediaType === "image/jpeg"
        ? "point-chat-capture.jpg"
        : "point-chat-capture.png",
    dataUrl: `data:${mediaType};base64,${bytes.toString("base64")}`,
    width,
    height,
  };
}

function parseStrictPositiveRect(
  raw: unknown,
  convert?: (rect: NativePointRect) => NativePointRect,
): NativePointRect | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const x = readOptionalFiniteNumber(rec.x);
  const y = readOptionalFiniteNumber(rec.y);
  const width = readOptionalFiniteNumber(rec.width);
  const height = readOptionalFiniteNumber(rec.height);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  const base: NativePointRect = { x, y, width, height };
  if (!convert) return base;
  const mapped = convert(base);
  if (
    typeof mapped.x !== "number" ||
    !Number.isFinite(mapped.x) ||
    typeof mapped.y !== "number" ||
    !Number.isFinite(mapped.y) ||
    typeof mapped.width !== "number" ||
    !Number.isFinite(mapped.width) ||
    typeof mapped.height !== "number" ||
    !Number.isFinite(mapped.height) ||
    mapped.width <= 0 ||
    mapped.height <= 0
  ) {
    return null;
  }
  return mapped;
}

export function parseVisibleWindowsResult(
  raw: Record<string, unknown>,
  physicalToDipRect?: (rect: NativePointRect) => NativePointRect,
): NativeVisibleWindowsResult {
  if (raw.complete !== true || !Array.isArray(raw.windows)) {
    return { complete: false, windows: [] };
  }
  let complete = true;
  const windows: NativeVisibleWindowInfo[] = [];
  for (const item of raw.windows) {
    if (!item || typeof item !== "object") {
      complete = false;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const bounds = parseStrictPositiveRect(rec.bounds, physicalToDipRect);
    if (!bounds) {
      complete = false;
      continue;
    }
    const appName = (readOptionalString(rec.app_name) ?? "").trim();
    const bundleId = readOptionalNonEmptyString(rec.bundle_id);
    const appPath = readOptionalNonEmptyString(rec.app_path);
    const windowTitle = readOptionalNonEmptyString(rec.window_title);
    if (!appName && !bundleId && !appPath) {
      complete = false;
    }
    const isSecure = isSecureMetadata(rec);
    windows.push({
      ...(readOptionalFiniteNumber(rec.window_id) !== undefined
        ? { windowId: readOptionalFiniteNumber(rec.window_id) }
        : {}),
      ...(readOptionalFiniteNumber(rec.pid) !== undefined
        ? { pid: readOptionalFiniteNumber(rec.pid) }
        : {}),
      appName,
      ...(bundleId ? { bundleId } : {}),
      ...(appPath ? { appPath } : {}),
      ...(!isSecure && windowTitle ? { windowTitle } : {}),
      bounds,
      isSecure,
    });
  }
  return { complete, windows };
}
