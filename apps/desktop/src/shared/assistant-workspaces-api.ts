export const ASSISTANT_WORKSPACES_IPC = {
  assistantWorkspacesGetSummary: "assistant-workspaces.get-summary",
  assistantWorkspacesGetDropInbox: "assistant-workspaces.get-drop-inbox",
  assistantWorkspacesConfigureDropInbox:
    "assistant-workspaces.configure-drop-inbox",
  assistantWorkspacesPickAndSetDefaultRoot:
    "assistant-workspaces.pick-and-set-default-root",
  assistantWorkspacesResetDefaultRoot:
    "assistant-workspaces.reset-default-root",
  assistantWorkspacesPickAndSetOverride:
    "assistant-workspaces.pick-and-set-override",
  assistantWorkspacesClearOverride: "assistant-workspaces.clear-override",
  assistantWorkspacesOpenFolder: "assistant-workspaces.open-folder",
  assistantWorkspacesMigrateLegacy: "assistant-workspaces.migrate-legacy",
} as const;

export const ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS = [
  "default_root",
  "assistant_current",
  "assistant_legacy",
  "assistant_migrated",
] as const;

export type AllowedAssistantWorkspaceOpenTarget =
  (typeof ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS)[number];

export type AssistantWorkspaceSyncState = "synced" | "pending_sync";

export type AssistantWorkspaceMigrationStatus =
  | "empty"
  | "completed"
  | "partial"
  | "failed";

export interface DesktopAssistantWorkspaceLegacyInfo {
  readonly hasLegacyOutputs: boolean;
  readonly bytes: number;
  readonly fileCount: number;
  readonly incomplete: boolean;
  readonly legacyPath?: string;
  readonly lastMigratedAtMs?: number;
  readonly lastMigratedTo?: string;
}

export type AssistantWorkspaceSyncErrorCode =
  | "PENDING_QUEUE_FULL"
  | "FOLDER_ALLOCATION_EXHAUSTED"
  | "CONFIG_CONFLICT"
  | "INSTANCE_MISMATCH"
  | "DAEMON_OFFLINE"
  | "OUTCOME_UNKNOWN"
  | "FAILED";

export interface DesktopAssistantWorkspaceItem {
  readonly agentId: string;
  readonly displayName?: string;
  readonly folderName: string;
  readonly registered?: boolean;
  readonly allocationUnavailable?: boolean;
  readonly effectivePath: string;
  readonly isCustomOverride: boolean;
  readonly customPath?: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly entryCount: number;
  readonly incomplete: boolean;
  readonly lastActiveAtMs?: number;
  readonly activeTask: boolean;
  readonly legacy: DesktopAssistantWorkspaceLegacyInfo;
}

export interface DesktopAssistantWorkspacesSummary {
  readonly scannedAtMs: number;
  readonly instanceId: string;
  readonly configRevision: number;
  readonly hasPendingSync?: boolean;
  readonly syncErrorCode?: AssistantWorkspaceSyncErrorCode;
  readonly daemonStatus: "online" | "offline";
  readonly daemonError?: string;
  readonly defaultRoot: string;
  readonly effectiveDefaultRoot: string;
  readonly isCustomDefaultRoot: boolean;
  readonly incomplete: boolean;
  readonly assistants: readonly DesktopAssistantWorkspaceItem[];
}

export interface DesktopAssistantWorkspacesGetSummaryRequest {
  readonly forceRefresh?: boolean;
}

export interface DesktopAssistantWorkspacePickOverrideRequest {
  readonly agentId: string;
  readonly displayName?: string;
}

export interface DesktopAssistantWorkspaceClearOverrideRequest {
  readonly agentId: string;
}

export interface DesktopAssistantWorkspaceActionResult {
  readonly ok: boolean;
  readonly canceled?: boolean;
  readonly syncState?: AssistantWorkspaceSyncState;
  readonly code?:
    | "CANCELLED"
    | "INVALID_AGENT_ID"
    | "UNSAFE_PATH"
    | "READ_ONLY_GRANT"
    | "CONFIG_CONFLICT"
    | "PENDING_QUEUE_FULL"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "DAEMON_OFFLINE"
    | "OUTCOME_UNKNOWN"
    | "FAILED";
  readonly message?: string;
  readonly summary?: DesktopAssistantWorkspacesSummary;
}

export interface DesktopAssistantWorkspaceOpenFolderRequest {
  readonly target: AllowedAssistantWorkspaceOpenTarget;
  readonly agentId?: string;
  readonly displayName?: string;
  readonly migrationId?: string;
}

export interface DesktopAssistantWorkspaceOpenFolderResult {
  readonly ok: boolean;
  readonly code?:
    | "INVALID_TARGET"
    | "INVALID_AGENT_ID"
    | "NOT_FOUND"
    | "SYMLINK_BLOCKED"
    | "CONFIG_CONFLICT"
    | "PENDING_QUEUE_FULL"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "UNSAFE_PATH"
    | "OPEN_FAILED";
  readonly path?: string;
  readonly message?: string;
}

export interface DesktopAssistantWorkspaceMigrateRequest {
  readonly agentId: string;
  readonly displayName?: string;
  readonly expectedConfigRevision?: number;
  readonly expectedTargetPath?: string;
}

export interface DesktopAssistantWorkspaceMigrateResult {
  readonly ok: boolean;
  readonly status?: AssistantWorkspaceMigrationStatus;
  readonly migrationId?: string;
  readonly code?:
    | "INVALID_AGENT_ID"
    | "ASSISTANT_ACTIVE"
    | "CONFIG_CONFLICT"
    | "FOLDER_ALLOCATION_EXHAUSTED"
    | "INSTANCE_MISMATCH"
    | "DAEMON_OFFLINE"
    | "UNSAFE_PATH"
    | "MIGRATION_LIMIT_EXCEEDED"
    | "ATOMIC_PUBLISH_UNSUPPORTED"
    | "METADATA_SAVE_FAILED"
    | "CANCELLED"
    | "PERMISSION_DENIED"
    | "READ_ERROR"
    | "OUTCOME_UNKNOWN"
    | "FAILED";
  readonly message?: string;
  readonly destinationPath?: string;
  readonly copiedFiles: number;
  readonly copiedBytes: number;
  readonly skippedItems: number;
  readonly errorCodes?: readonly string[];
  readonly errors: readonly string[];
  readonly summary?: DesktopAssistantWorkspacesSummary;
}

export interface DesktopAssistantDropInboxUpdateRequest {
  readonly agentId: string;
  readonly enabled?: boolean;
  readonly scaffoldOnly?: boolean;
  readonly rulesMarkdown?: string;
}

export interface DesktopAssistantDropInboxStatus {
  readonly agent_id: string;
  readonly workspace_path: string;
  readonly inbox_path: string;
  readonly outbox_path: string;
  readonly rules_path: string;
  readonly rules_exists: boolean;
  readonly enabled: boolean;
  readonly rules_markdown?: string;
  readonly rules: {
    readonly enabled: boolean;
    readonly debounce_sec: number;
    readonly airgap_only: boolean;
    readonly auto_ocr: "local" | "off";
    readonly output_format: "markdown" | "json" | "text";
    readonly max_budget_usd: number;
    readonly move_to_processed: boolean;
    readonly instructions: string;
  };
  readonly watcher_running: boolean;
  readonly watcher_active?: boolean;
  readonly last_batch_at_ms?: number;
  readonly processed_count: number;
  readonly rejected_count: number;
}

export interface DesktopAssistantWorkspacesApi {
  getDropInbox(request: {
    readonly agentId: string;
  }): Promise<DesktopAssistantDropInboxStatus>;
  configureDropInbox(
    request: DesktopAssistantDropInboxUpdateRequest,
  ): Promise<DesktopAssistantDropInboxStatus>;
  getSummary(
    request?: DesktopAssistantWorkspacesGetSummaryRequest,
  ): Promise<DesktopAssistantWorkspacesSummary>;
  pickAndSetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult>;
  resetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult>;
  pickAndSetAssistantOverride(
    request: DesktopAssistantWorkspacePickOverrideRequest,
  ): Promise<DesktopAssistantWorkspaceActionResult>;
  clearAssistantOverride(
    request: DesktopAssistantWorkspaceClearOverrideRequest,
  ): Promise<DesktopAssistantWorkspaceActionResult>;
  openFolder(
    request: DesktopAssistantWorkspaceOpenFolderRequest,
  ): Promise<DesktopAssistantWorkspaceOpenFolderResult>;
  migrateLegacyOutputs(
    request: DesktopAssistantWorkspaceMigrateRequest,
  ): Promise<DesktopAssistantWorkspaceMigrateResult>;
}
