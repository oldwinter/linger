export interface WorktreePRInfo {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly head_ref_name?: string;
  readonly base_ref_name?: string;
  readonly is_draft: boolean;
}

export interface WorktreeInfo {
  readonly id: string;
  readonly repo_path: string;
  readonly path: string;
  readonly branch: string;
  readonly base_ref?: string;
  readonly head_sha?: string;
  readonly slug?: string;
  readonly task_id?: string;
  readonly terminal_address?: string;
  readonly pr?: WorktreePRInfo | null;
  readonly dirty_count: number;
  readonly is_main: boolean;
  readonly managed: boolean;
  readonly created_at?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface WorktreeFileChange {
  readonly path: string;
  readonly orig_path?: string;
  readonly index_status: string;
  readonly worktree_status: string;
  readonly staged: boolean;
  readonly untracked: boolean;
  readonly additions?: number | null;
  readonly deletions?: number | null;
}

export interface WorktreeTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "dir" | "file";
  readonly size_bytes: number;
  readonly modified_at: string;
  readonly restricted: boolean;
}

export interface WorktreeStatusResponse {
  readonly worktree: WorktreeInfo;
  readonly is_git: boolean;
  readonly branch: string;
  readonly head_sha: string;
  readonly head_subject: string;
  readonly ahead: number;
  readonly behind: number;
  readonly dirty_count: number;
  readonly files: readonly WorktreeFileChange[];
  readonly diff_path: string;
  readonly staged: boolean;
  readonly diff: string;
  readonly diff_truncated: boolean;
  readonly pr?: WorktreePRInfo | null;
}

export interface WorktreeTreeResponse {
  readonly worktree_path: string;
  readonly path: string;
  readonly parent_path: string;
  readonly entries: readonly WorktreeTreeEntry[];
  readonly total_entries: number;
  readonly truncated: boolean;
}

export interface WorktreeLineRange {
  readonly startLine: number;
  readonly lineCount: number;
}

export interface WorktreeFileResponse {
  readonly worktree_path: string;
  readonly path: string;
  readonly name: string;
  readonly size_bytes: number;
  readonly line_count: number;
  readonly language: string;
  readonly is_binary: boolean;
  readonly truncated: boolean;
  readonly content: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly returnedLines?: number;
  readonly hasMore?: boolean;
}

export interface WorktreeCreateInput {
  readonly repo_path: string;
  readonly base_ref?: string;
  readonly branch?: string;
  readonly slug?: string;
  readonly task_id?: string;
  readonly terminal_address?: string;
  readonly worktree_root?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface WorktreeRemoveInput {
  readonly repo_path?: string;
  readonly path: string;
  readonly force?: boolean;
  readonly delete_branch?: boolean;
}

export interface WorktreePruneResult {
  readonly pruned_repos: readonly string[];
  readonly removed_paths: readonly string[];
}

export interface WorktreeServiceError {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export type WorktreeServiceResult<T> =
  | { readonly ok: true; readonly data: T }
  | WorktreeServiceError;

export interface HerdrCoreWorktreePort {
  createWorktree(
    input: WorktreeCreateInput,
  ): Promise<WorktreeServiceResult<WorktreeInfo>>;
  listWorktrees(
    repoPath?: string,
  ): Promise<WorktreeServiceResult<readonly WorktreeInfo[]>>;
  removeWorktree(
    input: WorktreeRemoveInput,
  ): Promise<
    WorktreeServiceResult<{ readonly removed: true; readonly path: string }>
  >;
  pruneWorktrees(
    repoPath?: string,
  ): Promise<WorktreeServiceResult<WorktreePruneResult>>;
  bindTerminal(
    worktreePath: string,
    terminalAddress: string,
  ): Promise<WorktreeServiceResult<WorktreeInfo>>;
  findByTerminal(terminalAddress: string): WorktreeInfo | undefined;
  inspectStatus(
    targetPath: string,
    options?: {
      readonly diffPath?: string | null;
      readonly staged?: boolean;
      readonly includePr?: boolean;
    },
  ): Promise<WorktreeServiceResult<WorktreeStatusResponse>>;
  inspectTree(
    targetPath: string,
    relPath?: string | null,
    query?: string | null,
  ): Promise<WorktreeServiceResult<WorktreeTreeResponse>>;
  inspectFile(
    targetPath: string,
    relPath: string,
    maxBytes?: number,
    range?: WorktreeLineRange,
    signal?: AbortSignal,
  ):
    | WorktreeServiceResult<WorktreeFileResponse>
    | Promise<WorktreeServiceResult<WorktreeFileResponse>>;
}
