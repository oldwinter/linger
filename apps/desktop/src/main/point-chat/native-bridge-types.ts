// Structural bridge types matching Track 2A's native accessibility adapter
// (`./native-ax.ts`) plus a safe runtime fallback loader so Track 2B compiles,
// bundles, and tests cleanly both before and after Wave 3 merges Track 2A.
import type { PointChatBounds } from "../../shared/point-chat.js";
import type { Logger } from "../log.js";

export interface NativePointHit {
  readonly found: boolean;
  readonly mode?: "element" | "window";
  readonly token?: string;
  readonly bounds: PointChatBounds;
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
  readonly token?: string;
  readonly bounds: PointChatBounds;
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
}

export interface NativePointInspectInput {
  readonly token?: string;
  readonly x?: number;
  readonly y?: number;
  readonly excludePid?: number;
}

export interface PointNativeBridge {
  isAvailable?(): boolean;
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
  dispose?(): void | Promise<void>;
}

export interface PointNativeBridgeLoadOptions {
  readonly log?: Logger;
  readonly resourcesPath?: string;
  readonly isPackaged?: boolean;
  readonly excludePid?: number;
  readonly moduleLoader?: (specifier: string) => Promise<unknown>;
}

export function createNoopPointNativeBridge(): PointNativeBridge {
  return {
    isAvailable: () => false,
    hitTest: async () => null,
    adjustScope: async () => null,
    inspect: async () => null,
    windowAt: async () => null,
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

/**
 * Loads `./native-ax.js` dynamically when present (after Wave 3 integrates
 * Track 2A) and falls back to a safe no-op bridge when absent or unsupported.
 * Uses a runtime-assembled specifier so standalone Track 2B bundling succeeds
 * without `native-ax.ts` existing yet.
 */
export async function loadPointNativeBridge(
  options: PointNativeBridgeLoadOptions = {},
): Promise<PointNativeBridge> {
  const specifier = ["./native-ax", ".js"].join("");
  const loader =
    options.moduleLoader ?? ((spec: string): Promise<unknown> => import(spec));
  try {
    const loaded = (await loader(specifier)) as Record<string, unknown> | null;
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
    }
    if (typeof loaded.PointNativeAxBridge === "function") {
      const Ctor = loaded.PointNativeAxBridge as new (
        opts?: PointNativeBridgeLoadOptions,
      ) => unknown;
      const instance = new Ctor(options);
      if (isPointNativeBridge(instance)) return instance;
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
