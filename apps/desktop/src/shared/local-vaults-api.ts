export type DesktopLocalVaultAccessMode = "read_only" | "append_inbox";

export interface DesktopLocalVaultStatus {
  readonly vault_id: string;
  readonly tenant_id?: string;
  readonly owner_actor_id?: string;
  readonly root_path?: string;
  readonly label: string;
  readonly vault_name: string;
  readonly is_obsidian_vault: boolean;
  readonly access_mode: DesktopLocalVaultAccessMode;
  readonly writable_subpath?: string;
  readonly status: string;
  readonly note_count: number;
  readonly chunk_count: number;
  readonly link_count: number;
  readonly tag_count: number;
  readonly index_size_bytes: number;
  readonly indexed_at?: string;
  readonly last_error?: string;
  readonly watcher_mode: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface DesktopLocalVaultSearchHit {
  readonly matchKind?: "filename" | "content" | "both";
  readonly vault_id: string;
  readonly vault_name: string;
  readonly is_obsidian_vault: boolean;
  readonly rel_path: string;
  readonly title: string;
  readonly heading_path?: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly snippet: string;
  readonly tags?: readonly string[];
  readonly score: number;
}

export interface DesktopLocalVaultSearchResult {
  readonly contentIndexState?:
    | "ready"
    | "disabled"
    | "unavailable"
    | "unindexed";
  readonly degraded?: boolean;
  readonly searchedScope?:
    | "all"
    | "content"
    | "filename_only"
    | "none"
    | "partial";
  readonly query: string;
  readonly total_hits: number;
  readonly duration_ms: number;
  readonly hits: readonly DesktopLocalVaultSearchHit[];
}

export interface DesktopLocalVaultReindexItem {
  readonly vault_id: string;
  readonly vault_name: string;
  readonly files_scanned: number;
  readonly files_indexed: number;
  readonly files_skipped: number;
  readonly files_removed: number;
  readonly note_count: number;
  readonly chunk_count: number;
  readonly link_count: number;
  readonly duration_ms: number;
  readonly indexed_at: string;
}

export interface DesktopLocalVaultPickMountOptions {
  readonly label?: string;
  readonly accessMode?: DesktopLocalVaultAccessMode;
  readonly writableSubpath?: string;
}

export interface DesktopLocalVaultActionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface DesktopCliStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly targetDir: string;
  readonly lingerPath: string;
  readonly lingerxPath: string;
  readonly daemonPath: string;
  readonly onPath: boolean;
  readonly shellSnippet: string;
}

export interface VaultSourceRequest {
  readonly tenantId: string;
  readonly actorId: string;
  readonly vaultId: string;
  readonly relativePath: string;
}

export type VaultSourceResult =
  | { status: "ok"; content: string }
  | { status: "missing" | "denied" | "tooLarge" | "unavailable" };

export interface DesktopLocalVaultsApi {
  readSource(request: VaultSourceRequest): Promise<VaultSourceResult>;
  list(): Promise<readonly DesktopLocalVaultStatus[]>;
  pickAndMount(
    options?: DesktopLocalVaultPickMountOptions,
  ): Promise<DesktopLocalVaultStatus | null>;
  unmount(vaultId: string): Promise<DesktopLocalVaultActionResult>;
  updateAccess(request: {
    readonly vaultId: string;
    readonly accessMode: DesktopLocalVaultAccessMode;
    readonly writableSubpath?: string;
    readonly label?: string;
  }): Promise<DesktopLocalVaultStatus>;
  reindex(request?: {
    readonly vaultId?: string;
    readonly full?: boolean;
  }): Promise<readonly DesktopLocalVaultReindexItem[]>;
  search(request: {
    readonly tenantId?: string;
    readonly mode?: "all" | "filename" | "content";
    readonly query: string;
    readonly vaultId?: string;
    readonly tags?: readonly string[];
    readonly pathPrefix?: string;
    readonly limit?: number;
  }): Promise<DesktopLocalVaultSearchResult>;
  openInObsidian(request: {
    readonly vaultId: string;
    readonly relativePath: string;
    readonly heading?: string;
  }): Promise<DesktopLocalVaultActionResult>;
  revealFile(request: {
    readonly vaultId: string;
    readonly relativePath: string;
  }): Promise<DesktopLocalVaultActionResult>;
  getCliStatus(): Promise<DesktopCliStatus>;
  installCli(): Promise<DesktopCliStatus & DesktopLocalVaultActionResult>;
}

export type DesktopDeepLinkSettingsSection =
  | "general"
  | "models"
  | "privacy-router"
  | "modules"
  | "airgap"
  | "recovery"
  | "knowledge-vaults"
  | "appearance"
  | "language"
  | "about"
  | "shortcuts"
  | "mobile"
  | "voice"
  | "computers"
  | "workspaces"
  | "mcp"
  | "tools";

export type DesktopDeepLinkEvent =
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "open";
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "agent";
      readonly agentRef: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "ask";
      readonly agentRef?: string;
      readonly prompt?: string;
      readonly vaultId?: string;
      readonly vaultName?: string;
      readonly relativePath?: string;
      readonly isObsidianVault?: boolean;
      // Security invariant: external deep links NEVER auto-send.
      readonly prefillOnly: true;
      readonly ignoredAutoSend?: boolean;
      readonly blockedFileReason?: string;
      readonly blockedFileRaw?: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "vault";
      readonly vaultId: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "settings";
      readonly section: DesktopDeepLinkSettingsSection;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "airgap";
      readonly action: "status" | "on" | "off" | "toggle";
      readonly requiresConfirmation: boolean;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "room";
      readonly roomId: string;
      readonly messageId?: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "pair";
      readonly rawUri: string;
      readonly receivedAt: string;
    };

export interface DesktopDeepLinkApi {
  consumePending(): Promise<readonly DesktopDeepLinkEvent[]>;
  onEvent(callback: (event: DesktopDeepLinkEvent) => void): () => void;
}
