/**
 * Shared Desktop IPC channel constants and types for LingerX Rearview
 * (local zero-privacy execution trail ledger).
 *
 * Adapted from Alma (yetone/alma, MIT License) two-column trail ledger format.
 */

export const REARVIEW_IPC = {
  status: "rearview:status",
  entries: "rearview:entries",
  entry: "rearview:entry",
  stats: "rearview:stats",
  freeze: "rearview:freeze",
  ack: "rearview:ack",
  openSnapshotsFolder: "rearview:openSnapshotsFolder",
} as const;

export type RearviewMark = "\u2713" | "?" | "!";

export interface RearviewPrivateMeta {
  readonly roomId?: string;
  readonly runId?: string;
  readonly agentActorId?: string;
}

export interface RearviewPublicEntry {
  readonly i: string;
  readonly t: string;
  readonly c: string;
  readonly m: RearviewMark;
}

export interface RearviewEntry extends RearviewPublicEntry {
  readonly x?: RearviewPrivateMeta;
}

export interface RearviewStatus {
  readonly available: boolean;
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
  readonly pendingMilestoneAck: boolean;
  readonly okCount: number;
  readonly errorCount: number;
  readonly unknownCount: number;
  readonly snapshotsDir: string;
}

export interface RearviewWaypointStats {
  readonly total: number;
  readonly error: number;
  readonly unknown: number;
}

export interface RearviewStats {
  readonly total: number;
  readonly byMark: Readonly<Record<RearviewMark, number>>;
  readonly byRoot: Readonly<Record<string, number>>;
  readonly byWaypoint: Readonly<Record<string, RearviewWaypointStats>>;
}

export interface RearviewEntriesRequest {
  readonly limit?: number;
  readonly offset?: number;
  readonly filter?: "all" | "issues" | RearviewMark;
  readonly query?: string;
}

export interface RearviewEntryRequest {
  readonly id: string;
}

export interface RearviewFreezeRequest {
  readonly filter?: "all" | "issues";
}

export interface RearviewFreezeResult {
  readonly path: string;
  readonly filename: string;
  readonly lineCount: number;
  readonly previewLines: readonly string[];
  readonly content: string;
  readonly filter: "all" | "issues";
}

export interface RearviewAckRequest {
  readonly milestone?: number;
}

export interface RearviewAckResult {
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
  readonly pendingMilestoneAck: boolean;
}

export interface RearviewOpenSnapshotsRequest {
  readonly filename?: string;
}

export interface RearviewOpenSnapshotsResult {
  readonly ok: boolean;
  readonly path: string;
  readonly error?: string;
}

export interface DesktopRearviewApi {
  status(): Promise<RearviewStatus>;
  entries(request?: RearviewEntriesRequest): Promise<readonly RearviewEntry[]>;
  entry(request: RearviewEntryRequest): Promise<RearviewEntry | null>;
  stats(): Promise<RearviewStats>;
  freeze(request?: RearviewFreezeRequest): Promise<RearviewFreezeResult>;
  ack(request?: RearviewAckRequest): Promise<RearviewAckResult>;
  openSnapshotsFolder(
    request?: RearviewOpenSnapshotsRequest,
  ): Promise<RearviewOpenSnapshotsResult>;
}
