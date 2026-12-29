import type {
  DesktopDeepLinkEvent,
  LocalVaultAccessMode,
  LocalVaultCliStatus,
  LocalVaultReindexItem,
  LocalVaultSearchMode,
  LocalVaultSearchResult,
  LocalVaultStatus,
} from "./types";

export interface VaultSourceRequest {
  readonly tenantId: string;
  readonly actorId: string;
  readonly vaultId: string;
  readonly relativePath: string;
}

export type VaultSourceResult =
  | { status: "ok"; content: string }
  | { status: "missing" | "denied" | "tooLarge" | "unavailable" };

export interface DesktopLocalVaultsBridge {
  readSource?(request: VaultSourceRequest): Promise<VaultSourceResult>;
  list(): Promise<readonly LocalVaultStatus[]>;
  pickAndMount(options?: {
    readonly label?: string;
    readonly accessMode?: LocalVaultAccessMode;
    readonly writableSubpath?: string;
  }): Promise<LocalVaultStatus | null>;
  unmount(vaultId: string): Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly message?: string;
  }>;
  updateAccess(request: {
    readonly vaultId: string;
    readonly accessMode: LocalVaultAccessMode;
    readonly writableSubpath?: string;
    readonly label?: string;
  }): Promise<LocalVaultStatus>;
  reindex(request?: {
    readonly vaultId?: string;
    readonly full?: boolean;
  }): Promise<readonly LocalVaultReindexItem[]>;
  search(request: {
    readonly tenantId?: string;
    readonly mode?: LocalVaultSearchMode;
    readonly query: string;
    readonly vaultId?: string;
    readonly tags?: readonly string[];
    readonly pathPrefix?: string;
    readonly limit?: number;
  }): Promise<LocalVaultSearchResult>;
  openInObsidian(request: {
    readonly vaultId: string;
    readonly relativePath: string;
    readonly heading?: string;
  }): Promise<{ readonly ok: boolean; readonly message?: string }>;
  revealFile(request: {
    readonly vaultId: string;
    readonly relativePath: string;
  }): Promise<{ readonly ok: boolean; readonly message?: string }>;
  getCliStatus(): Promise<LocalVaultCliStatus>;
  installCli(): Promise<
    LocalVaultCliStatus & { readonly ok: boolean; readonly message?: string }
  >;
}

/** Native Obsidian Vault & CLI IPC bridge exposed by LingerX Desktop. */
export function desktopLocalVaults(): DesktopLocalVaultsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { lingerDesktop?: { localVaults?: DesktopLocalVaultsBridge } }
  ).lingerDesktop?.localVaults;
  return typeof candidate?.list === "function" ? candidate : undefined;
}

interface DesktopDeepLinkBridge {
  consumePending(): Promise<readonly DesktopDeepLinkEvent[]>;
  onEvent(callback: (event: DesktopDeepLinkEvent) => void): () => void;
}

/** Consumes any buffered cold-start `linger://` / `lingerx://` deep links. */
export async function consumePendingDesktopDeepLinks(): Promise<
  readonly DesktopDeepLinkEvent[]
> {
  if (typeof window === "undefined") return [];
  const bridge = (
    window as { lingerDesktop?: { deepLink?: DesktopDeepLinkBridge } }
  ).lingerDesktop?.deepLink;
  if (typeof bridge?.consumePending !== "function") return [];
  return await bridge.consumePending();
}

/** Returns true when running on macOS so file-manager labels use Finder vs Folder. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

/** Subscribes to warm-start `linger://` / `lingerx://` deep-link events. */
export function subscribeDesktopDeepLink(
  callback: (event: DesktopDeepLinkEvent) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const bridge = (
    window as { lingerDesktop?: { deepLink?: DesktopDeepLinkBridge } }
  ).lingerDesktop?.deepLink;
  return typeof bridge?.onEvent === "function"
    ? bridge.onEvent(callback)
    : () => undefined;
}
