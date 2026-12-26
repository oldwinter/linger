import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type HerdrCoreConversation =
  components["schemas"]["HerdrCoreConversation"];

export type HerdrCoreConversationAgentV2 =
  components["schemas"]["HerdrCoreConversationAgentV2"];

export type HerdrCoreConversationItemKind =
  components["schemas"]["HerdrCoreConversationItemKind"];

export type HerdrCoreConversationImageRef =
  components["schemas"]["HerdrCoreConversationImageRef"];

export type HerdrCoreConversationToolCall =
  components["schemas"]["HerdrCoreConversationToolCall"];

export type HerdrCoreConversationItem =
  components["schemas"]["HerdrCoreConversationItem"];

export type HerdrCoreConversationTodo =
  components["schemas"]["HerdrCoreConversationTodo"];

export type HerdrCoreConversationQueuedMessage =
  components["schemas"]["HerdrCoreConversationQueuedMessage"];

export type HerdrCoreConversationSettings =
  components["schemas"]["HerdrCoreConversationSettings"];

export type HerdrCoreConversationPendingSubagent =
  components["schemas"]["HerdrCoreConversationPendingSubagent"];

export type HerdrCoreConversationPageResponse =
  components["schemas"]["HerdrCoreConversationPageResponse"];

export type HerdrCorePermissionMode =
  components["schemas"]["HerdrCorePermissionMode"];

export type HerdrCoreSleepSettings =
  components["schemas"]["HerdrCoreSleepSettings"];

export type HerdrCoreSleepSettingsUpdateRequest =
  components["schemas"]["HerdrCoreSleepSettingsUpdateRequest"];

export type HerdrCoreArchiveEntry =
  components["schemas"]["HerdrCoreArchiveEntry"];

export type HerdrCoreArchiveListResponse =
  components["schemas"]["HerdrCoreArchiveListResponse"];

export type HerdrCoreArchiveCreateRequest =
  components["schemas"]["HerdrCoreArchiveCreateRequest"];

export type HerdrCoreArchiveCreateResponse =
  components["schemas"]["HerdrCoreArchiveCreateResponse"];

export type HerdrCoreArchiveReopenRequest =
  components["schemas"]["HerdrCoreArchiveReopenRequest"];

export interface HerdrCoreArchiveReopenResponse {
  readonly reopened_id: string;
  readonly cwd: string;
  readonly terminal: HerdrCoreTerminal;
}

export type HerdrCoreArchiveDeleteResponse =
  components["schemas"]["HerdrCoreArchiveDeleteResponse"];

export interface HerdrCoreArchiveConversationQuery {
  readonly id: string;
  readonly before?: number;
  readonly limit?: number;
}

export type HerdrCoreCheckpointPoint =
  components["schemas"]["HerdrCoreCheckpointPoint"];

export type HerdrCoreRewindMode = components["schemas"]["HerdrCoreRewindMode"];

export interface HerdrCoreRewindPointsQuery {
  readonly address: string;
  readonly cwd?: string;
}

export type HerdrCoreRewindPointsResponse =
  components["schemas"]["HerdrCoreRewindPointsResponse"];

export interface HerdrCoreRewindPreviewQuery {
  readonly address: string;
  readonly message_id: string;
  readonly cwd?: string;
}

export type HerdrCoreRewindPreviewResponse =
  components["schemas"]["HerdrCoreRewindPreviewResponse"];

export type HerdrCoreRewindRequest =
  components["schemas"]["HerdrCoreRewindRequest"];

export type HerdrCoreRewindResponse =
  components["schemas"]["HerdrCoreRewindResponse"];

export type HerdrCoreBranchMode = components["schemas"]["HerdrCoreBranchMode"];

export type HerdrCoreBranchRequest =
  components["schemas"]["HerdrCoreBranchRequest"];

export type HerdrCoreBranchResponse =
  components["schemas"]["HerdrCoreBranchResponse"];

export interface HerdrCoreSearchQuery {
  readonly q: string;
  readonly limit?: number;
}

export type HerdrCoreSearchHit = components["schemas"]["HerdrCoreSearchHit"];

export type HerdrCoreSearchResponse =
  components["schemas"]["HerdrCoreSearchResponse"];

export type HerdrCoreMutesUpdateRequest =
  components["schemas"]["HerdrCoreMutesUpdateRequest"];

export type HerdrCorePinsUpdateRequest =
  components["schemas"]["HerdrCorePinsUpdateRequest"];

export type HerdrCoreMutesPinsResponse =
  components["schemas"]["HerdrCoreMutesPinsResponse"];

export type HerdrCoreScheduledSendItem =
  components["schemas"]["HerdrCoreScheduledSendItem"];

export interface HerdrCoreScheduledSendListQuery {
  readonly address?: string;
}

export type HerdrCoreScheduledSendListResponse =
  components["schemas"]["HerdrCoreScheduledSendListResponse"];

export type HerdrCoreScheduledSendPutRequest =
  components["schemas"]["HerdrCoreScheduledSendPutRequest"];

export type HerdrCoreScheduledSendPutResponse =
  components["schemas"]["HerdrCoreScheduledSendPutResponse"];

export interface HerdrCoreScheduledSendDeleteQuery {
  readonly id?: string;
  readonly address?: string;
}

export type HerdrCoreScheduledSendDeleteResponse =
  components["schemas"]["HerdrCoreScheduledSendDeleteResponse"];

export type HerdrCoreScheduleResumeRequest =
  components["schemas"]["HerdrCoreScheduleResumeRequest"];

export type HerdrCoreScheduledResumeItem =
  components["schemas"]["HerdrCoreScheduledResumeItem"];

export type HerdrCoreScheduleResumeResponse =
  components["schemas"]["HerdrCoreScheduleResumeResponse"];

export type HerdrCoreScheduleResumeDeleteResponse =
  components["schemas"]["HerdrCoreScheduleResumeDeleteResponse"];

export type HerdrCoreModelOption =
  components["schemas"]["HerdrCoreModelOption"];

export interface HerdrCoreModelsQuery {
  readonly agent?: string;
  readonly cwd?: string;
  readonly fast?: boolean;
}

export type HerdrCoreModelsResponse =
  components["schemas"]["HerdrCoreModelsResponse"];

export type HerdrCorePermissionModeRequest =
  components["schemas"]["HerdrCorePermissionModeRequest"];

export type HerdrCorePermissionModeResponse =
  components["schemas"]["HerdrCorePermissionModeResponse"];

export interface HerdrCoreRecapQuery {
  readonly address: string;
  readonly away_seconds?: number;
}

export type HerdrCoreRecapRequest =
  components["schemas"]["HerdrCoreRecapRequest"];

export type HerdrCoreRecapResponse =
  components["schemas"]["HerdrCoreRecapResponse"];

export type HerdrCoreRepliesRequest =
  components["schemas"]["HerdrCoreRepliesRequest"];

export type HerdrCoreRepliesResponse =
  components["schemas"]["HerdrCoreRepliesResponse"];

export interface HerdrCoreLandedQuery {
  readonly cwd: string;
  readonly branch?: string;
  readonly base?: string;
}

export type HerdrCoreLandedResponse =
  components["schemas"]["HerdrCoreLandedResponse"];

export interface HerdrCoreConversationQuery {
  readonly address: string;
  readonly before?: number;
  readonly since?: number;
  readonly limit?: number;
}

export interface HerdrCoreSubagentConversationQuery {
  readonly address: string;
  readonly tool_id: string;
  readonly before?: number;
  readonly limit?: number;
}

export interface HerdrCoreConversationStreamItemsPayload {
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly session_id?: string;
  readonly start: number;
  readonly end: number;
  readonly has_more: boolean;
  readonly items: readonly HerdrCoreConversationItem[];
}

export interface HerdrCoreConversationStreamSessionChangedPayload {
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly session_id?: string;
  readonly start: number;
  readonly end: number;
}

export interface HerdrCoreConversationStreamTickPayload {
  readonly supported?: boolean;
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly session_id?: string;
  readonly offset?: number;
}

export type HerdrCoreConversationStreamMessage =
  | {
      readonly kind: "items";
      readonly data: HerdrCoreConversationStreamItemsPayload;
    }
  | {
      readonly kind: "todos";
      readonly todos: readonly HerdrCoreConversationTodo[];
    }
  | {
      readonly kind: "queued";
      readonly queued: readonly HerdrCoreConversationQueuedMessage[];
    }
  | {
      readonly kind: "settings";
      readonly settings: HerdrCoreConversationSettings;
    }
  | {
      readonly kind: "subagents";
      readonly pending_subagents: readonly HerdrCoreConversationPendingSubagent[];
    }
  | {
      readonly kind: "session_changed";
      readonly data: HerdrCoreConversationStreamSessionChangedPayload;
    }
  | {
      readonly kind: "tick";
      readonly data: HerdrCoreConversationStreamTickPayload;
    };

export interface HerdrCoreConversationStreamHandlers {
  readonly onOpen?: () => void;
  readonly onMessage: (message: HerdrCoreConversationStreamMessage) => void;
}

export type HerdrCoreTerminalStatusWord =
  | "idle"
  | "working"
  | "done"
  | "blocked"
  | "error";

export type HerdrCoreTerminalHealthKind = "ok" | "disconnected" | "usage_limit";

export type HerdrCoreTerminalHealthWindowKind =
  | "session"
  | "5h"
  | "daily"
  | "weekly"
  | "monthly";

export interface HerdrCoreTerminalHealth {
  readonly kind: HerdrCoreTerminalHealthKind;
  readonly reset_at?: string;
  readonly window_kind?: HerdrCoreTerminalHealthWindowKind;
  readonly resume_cmd?: string;
  readonly message?: string;
}

export interface HerdrCoreLoginSession {
  readonly gui: boolean;
  readonly manager_name: string;
  readonly retired_ssh_holders: number;
}

export interface HerdrCorePtyUsage {
  readonly used: number;
  readonly max: number;
  readonly reserve: number;
}

export interface HerdrCoreSessionRepairResponse {
  readonly repaired: boolean;
  readonly already_healthy?: boolean;
  readonly handed_off_holders?: number;
  readonly reason?: string;
  readonly message?: string;
  readonly login_session?: HerdrCoreLoginSession;
}

export interface HerdrCoreTerminalStatus {
  readonly state?: string | null;
  readonly status?: string | null;
  readonly msg?: string | null;
  readonly kind?: string | null;
  readonly app?: string | null;
  readonly title?: string | null;
  readonly progress?: number | null;
  readonly detail?: string | null;
}

export interface HerdrCoreTerminalForeground {
  readonly pid?: number | null;
  readonly name?: string | null;
  readonly argv?: readonly string[] | null;
  readonly cwd?: string | null;
  readonly command?: string | null;
}

export interface HerdrCoreTerminal {
  readonly address: string;
  readonly machine?: string | null;
  readonly name?: string | null;
  readonly state: string;
  readonly cwd: string;
  readonly foreground_cwd?: string | null;
  readonly coding_assistant?: boolean;
  readonly argv?: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly parent?: string | null;
  readonly template?: string | null;
  readonly title?: string;
  readonly cols: number;
  readonly rows: number;
  readonly created_ms: number;
  readonly exit_code?: number | null;
  readonly signal?: number | null;
  readonly reason?: string | null;
  readonly pid?: number | null;
  readonly keep?: boolean;
  readonly reported?: boolean;
  readonly turn?: number;
  readonly status?: HerdrCoreTerminalStatus | null;
  readonly status_ms?: number | null;
  readonly foreground?: HerdrCoreTerminalForeground | null;
  readonly health?: HerdrCoreTerminalHealth | null;
  readonly muted?: boolean;
  readonly pinned?: boolean;
  readonly sleeping?: boolean;
  readonly permission_mode?: HerdrCorePermissionMode;
}

export interface HerdrCoreMachine {
  readonly name: string;
  readonly host?: string | null;
  readonly id?: string | null;
  readonly target?: string | null;
  readonly via?: boolean;
  readonly state?: string | null;
  readonly status?: string | null;
  readonly online?: boolean;
  readonly connected?: boolean;
  readonly needs_login?: boolean;
  readonly keeps_running_after_logout?: boolean | null;
  readonly logout_linger_user?: string | null;
  readonly error?: string | null;
}

export interface HerdrCoreStatusResponse {
  readonly available: boolean;
  readonly version: string | null;
  readonly core_id: string | null;
  readonly core_name: string | null;
  readonly pid: number | null;
  readonly uptime_ms: number | null;
  readonly live_count: number;
  readonly finished_count: number;
  readonly blocked_count: number;
  readonly working_count: number;
  readonly machines: readonly HerdrCoreMachine[];
  readonly features?: readonly string[];
  readonly login_session?: HerdrCoreLoginSession | null;
  readonly pty_usage?: HerdrCorePtyUsage | null;
  readonly shared_core?: boolean;
  readonly socket_path?: string | null;
  readonly binary_path?: string | null;
}

export interface HerdrCoreTerminalsQuery {
  readonly all?: boolean;
  readonly machine?: string;
  readonly room_id?: string;
  readonly work_item_id?: string;
  readonly status?: string;
}

export interface HerdrCoreTerminalsResponse {
  readonly terminals: readonly HerdrCoreTerminal[];
  readonly machines: readonly HerdrCoreMachine[];
  readonly hidden_finished?: number;
}

export interface HerdrCoreWorktreePR {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly head_ref_name?: string;
  readonly base_ref_name?: string;
  readonly is_draft: boolean;
}

export interface HerdrCoreWorktreeInfo {
  readonly id: string;
  readonly repo_path: string;
  readonly path: string;
  readonly branch: string;
  readonly base_ref?: string;
  readonly head_sha?: string;
  readonly slug?: string;
  readonly task_id?: string;
  readonly terminal_address?: string;
  readonly pr?: HerdrCoreWorktreePR | null;
  readonly dirty_count: number;
  readonly is_main: boolean;
  readonly managed: boolean;
  readonly created_at?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface HerdrCoreWorktreeFileChange {
  readonly path: string;
  readonly orig_path?: string;
  readonly index_status: string;
  readonly worktree_status: string;
  readonly staged: boolean;
  readonly untracked: boolean;
  readonly additions?: number;
  readonly deletions?: number;
}

export interface HerdrCoreWorktreeTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly size_bytes: number;
  readonly modified_at: string;
  readonly restricted: boolean;
}

export interface HerdrCoreWorktreeCreateSpec {
  readonly repo_path: string;
  readonly base_ref?: string;
  readonly branch?: string;
  readonly slug?: string;
  readonly task_id?: string;
  readonly worktree_root?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface HerdrCoreWorktreeCreateRequest extends HerdrCoreWorktreeCreateSpec {
  readonly launch?: {
    readonly argv?: readonly string[];
    readonly line?: string;
    readonly template?: string;
    readonly task?: string;
    readonly name?: string;
    readonly keep?: boolean;
    readonly labels?: Readonly<Record<string, string>>;
    readonly parent?: string;
    readonly rm?: boolean;
    readonly no_notify?: boolean;
  };
}

export interface HerdrCoreWorktreeCreateResponse {
  readonly worktree: HerdrCoreWorktreeInfo;
  readonly terminal?: HerdrCoreTerminal;
}

export interface HerdrCoreWorktreeListResponse {
  readonly worktrees: readonly HerdrCoreWorktreeInfo[];
}

export interface HerdrCoreWorktreeStatusQuery {
  readonly path?: string;
  readonly address?: string;
  readonly diff_path?: string;
  readonly staged?: boolean;
  readonly include_pr?: boolean;
}

export interface HerdrCoreWorktreeStatusResponse {
  readonly worktree: HerdrCoreWorktreeInfo;
  readonly is_git: boolean;
  readonly branch: string;
  readonly head_sha: string;
  readonly head_subject: string;
  readonly ahead: number;
  readonly behind: number;
  readonly dirty_count: number;
  readonly files: readonly HerdrCoreWorktreeFileChange[];
  readonly diff_path: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly diff_truncated: boolean;
  readonly pr?: HerdrCoreWorktreePR | null;
}

export interface HerdrCoreWorktreeTreeQuery {
  readonly path?: string;
  readonly address?: string;
  readonly rel_path?: string;
  readonly q?: string;
}

export interface HerdrCoreWorktreeTreeResponse {
  readonly worktree_path: string;
  readonly path: string;
  readonly parent_path: string;
  readonly entries: readonly HerdrCoreWorktreeTreeEntry[];
  readonly total_entries: number;
  readonly truncated: boolean;
}

export interface HerdrCoreWorktreeFileQuery {
  readonly path?: string;
  readonly address?: string;
  readonly rel_path: string;
  readonly max_bytes?: number;
}

export interface HerdrCoreWorktreeFileResponse {
  readonly worktree_path: string;
  readonly path: string;
  readonly name: string;
  readonly size_bytes: number;
  readonly line_count: number;
  readonly language: string;
  readonly is_binary: boolean;
  readonly truncated: boolean;
  readonly content: string;
}

export interface HerdrCoreWorktreeRemoveRequest {
  readonly repo_path?: string;
  readonly path?: string;
  readonly address?: string;
  readonly force?: boolean;
  readonly delete_branch?: boolean;
}

export interface HerdrCoreWorktreeRemoveResponse {
  readonly removed: boolean;
  readonly path: string;
}

export interface HerdrCoreWorktreePruneResponse {
  readonly pruned_repos: readonly string[];
  readonly removed_paths: readonly string[];
}

export interface HerdrCoreTerminalResponse {
  readonly terminal: HerdrCoreTerminal;
  readonly worktree?: HerdrCoreWorktreeInfo;
}

export interface HerdrCoreReadResponse {
  readonly conversation?: HerdrCoreConversation;
  readonly text: string;
  readonly complete: boolean;
  readonly how?: string | null;
  readonly why?: string | null;
}

export interface HerdrCoreLaunchRequest {
  readonly argv?: readonly string[];
  readonly line?: string;
  readonly template?: string;
  readonly task?: string;
  readonly name?: string;
  readonly cwd?: string;
  readonly on?: string;
  readonly keep?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly parent?: string;
  readonly rm?: boolean;
  readonly no_notify?: boolean;
  readonly size?: { readonly cols: number; readonly rows: number };
  readonly worktree?: HerdrCoreWorktreeCreateSpec;
}

export interface HerdrCoreSendRequest {
  readonly blocked?: components["schemas"]["HerdrCoreBlockedPrompt"];
  readonly address: string;
  readonly text: string;
  readonly if?: "idle" | "working" | "done" | "blocked" | "error";
  readonly turn?: number;
  readonly force?: boolean;
  readonly wait?: boolean;
  readonly timeout?: number;
}

export interface HerdrCoreSendResponse {
  readonly started?: boolean | null;
  readonly status?: string | null;
  readonly turn?: number;
}

export interface HerdrCoreKeysRequest {
  readonly blocked?: components["schemas"]["HerdrCoreBlockedPrompt"];
  readonly address: string;
  readonly keys: readonly string[];
}

export interface HerdrCoreInterruptRequest {
  readonly address: string;
  readonly timeout?: number;
}

export interface HerdrCoreInterruptResponse {
  readonly outcome?: string;
  readonly key?: string;
}

export interface HerdrCorePutRequest {
  readonly address: string;
  readonly name: string;
  readonly data_base64: string;
}

export interface HerdrCorePutResponse {
  readonly path: string;
  readonly name?: string;
  readonly bytes?: number;
}

export interface HerdrCoreTemplate {
  readonly name: string;
  readonly description?: string | null;
  readonly command?: string | readonly string[] | null;
  readonly error?: string | null;
}

export interface HerdrCoreTemplatesResponse {
  readonly templates: readonly HerdrCoreTemplate[];
}

export interface HerdrCoreMachinesResponse {
  readonly machines: readonly HerdrCoreMachine[];
}

export interface HerdrCoreDocResponse {
  readonly value: unknown;
  readonly version: number;
}

export interface HerdrAppTabEntry {
  readonly id: string;
  readonly title: string;
  readonly terminal?: string;
}

export interface HerdrAppSpaceEntry {
  readonly id: string;
  readonly name: string;
  readonly tabs: readonly HerdrAppTabEntry[];
}

export interface HerdrAppParsedDoc {
  readonly spaces: readonly HerdrAppSpaceEntry[];
  readonly raw: Record<string, unknown>;
}

export type HerdrCoreAttachClientMessage =
  | { readonly type: "credit"; readonly epoch: number; readonly bytes: number }
  | ({
      readonly type: "facts";
    } & import("@linger/service-kit/herdr-viewer").HerdrViewerFacts)
  | { readonly type: "resize"; readonly cols: number; readonly rows: number }
  | {
      readonly type: "mode";
      readonly observe: boolean;
      readonly cols?: number;
      readonly rows?: number;
    }
  | { readonly type: "focus"; readonly focused: boolean }
  | {
      readonly type: "put";
      readonly name: string;
      readonly data_base64: string;
    }
  | { readonly type: "ping" };

export type HerdrCoreAttachServerMessage =
  | {
      readonly type: "size_control";
      readonly cols: number;
      readonly rows: number;
      readonly leads: boolean;
    }
  | {
      readonly type: "attached";
      readonly credit_epoch?: number;
      readonly size_control?: boolean;
      readonly terminal?: HerdrCoreTerminal;
      readonly cols?: number;
      readonly rows?: number;
      readonly observe?: boolean;
      readonly resumed?: boolean;
      readonly resize_notifications?: boolean;
      readonly automatic_input?: boolean;
    }
  | { readonly type: "resize"; readonly cols: number; readonly rows: number }
  | {
      readonly type: "status";
      readonly status?: HerdrCoreTerminalStatus | string | null;
      readonly msg?: string | null;
      readonly progress?: number | null;
    }
  | {
      readonly type: "put_result";
      readonly ok?: boolean;
      readonly error?: string;
      readonly path?: string;
      readonly name?: string;
      readonly bytes?: number;
    }
  | { readonly type: "closed"; readonly reason?: string }
  | { readonly type: "error"; readonly code?: string; readonly message: string }
  | { readonly type: "pong" };

export interface DesktopHerdrCoreDetection {
  readonly installed: boolean;
  readonly running: boolean;
  readonly binaryPath: string | null;
  readonly socketPath: string | null;
  readonly session: string;
  readonly platform: string;
  readonly sharedCore: boolean;
  readonly version: string | null;
  readonly installHint: string;
}

export interface DesktopHerdrCoreBridgeInfo {
  readonly running: boolean;
  readonly baseUrl: string | null;
  readonly wsBaseUrl: string | null;
  readonly token: string | null;
  readonly detection: DesktopHerdrCoreDetection;
}

export interface DesktopHerdrCoreStartResult {
  readonly ok: boolean;
  readonly detection: DesktopHerdrCoreDetection;
  readonly error?: string;
}

export type DesktopWorktreeOpenApp = "vscode" | "cursor" | "finder";

export interface DesktopWorktreeOpenRequest {
  readonly path: string;
  readonly app: DesktopWorktreeOpenApp;
}

export type DesktopWorktreeOpenResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message?: string;
    };

export interface DesktopHerdrCoreApi {
  getBridge(): Promise<DesktopHerdrCoreBridgeInfo>;
  detect(): Promise<DesktopHerdrCoreDetection>;
  startServer(): Promise<DesktopHerdrCoreStartResult>;
  openWorktreeInApp?(
    request: DesktopWorktreeOpenRequest,
  ): Promise<DesktopWorktreeOpenResult>;
}

export type HerdrCoreTransportMode = "desktop_direct" | "teamhub_relay";

export interface HerdrCoreEventSnapshot {
  readonly seq: number;
  readonly terminals: readonly HerdrCoreTerminal[];
}

export interface HerdrCoreEventNotification {
  readonly seq: number;
  readonly terminal?: string;
  readonly type: string;
  readonly data?: unknown;
}

export interface HerdrCoreMissedNotification {
  readonly seq: number;
  readonly terminals?: readonly HerdrCoreTerminal[];
  readonly dropped?: number;
}

export type HerdrCoreEventStreamMessage =
  | {
      readonly kind: "snapshot";
      readonly snapshot: HerdrCoreEventSnapshot;
    }
  | {
      readonly kind: "event";
      readonly event: HerdrCoreEventNotification;
    }
  | {
      readonly kind: "missed";
      readonly missed: HerdrCoreMissedNotification;
    }
  | { readonly kind: "heartbeat" };

export interface HerdrCoreEventsHandlers {
  readonly onOpen?: () => void;
  readonly onMessage: (message: HerdrCoreEventStreamMessage) => void;
}
