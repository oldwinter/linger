export interface ActionsCacheEntry {
  readonly id: number;
  readonly key: string;
  readonly ref: string;
  readonly size_in_bytes: number;
  readonly created_at?: string;
  readonly last_accessed_at?: string;
}

export interface DropIfPresentRule {
  readonly dropPrefix: string;
  readonly requiredPrefix: string;
}

export interface PruneOptions {
  readonly ref?: string;
  readonly keep?: number;
  readonly keepLatestPrefixes?: readonly string[];
  readonly dropPrefixes?: readonly string[];
  readonly dropIfPresent?: readonly DropIfPresentRule[];
  readonly pruneTagCaches?: boolean;
  readonly currentRef?: string;
  readonly dryRun?: boolean;
  readonly strict?: boolean;
}

export interface PlannedCacheDeletion extends ActionsCacheEntry {
  readonly reason: string;
}

export interface PrunePlan {
  readonly kept: ActionsCacheEntry[];
  readonly toDelete: PlannedCacheDeletion[];
  readonly keptManagedCount: number;
  readonly totalBytesBefore: number;
  readonly bytesToFree: number;
}

export interface RunPruneResult {
  readonly plan: PrunePlan;
  readonly deletedCount: number;
  readonly alreadyDeletedCount: number;
  readonly failedCount: number;
  readonly freedBytes: number;
  readonly estimatedRemaining: number;
}

export declare function planCachePrune(
  caches: readonly ActionsCacheEntry[],
  options: PruneOptions,
): PrunePlan;

export declare function parseArgs(
  argv: readonly string[],
): Required<PruneOptions>;

export declare function listCaches(params: {
  readonly apiUrl?: string;
  readonly repository: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<ActionsCacheEntry[]>;

export declare function deleteCache(params: {
  readonly apiUrl?: string;
  readonly repository: string;
  readonly token: string;
  readonly id: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly status: "deleted" | "already-deleted" | "failed";
  readonly httpStatus: number;
  readonly error?: string;
}>;

export declare function runPrune(
  options: PruneOptions,
  runtime?: {
    readonly apiUrl?: string;
    readonly repository?: string;
    readonly token?: string;
    readonly fetchImpl?: typeof fetch;
    readonly log?: (line: string) => void;
    readonly warn?: (line: string) => void;
  },
): Promise<RunPruneResult>;
