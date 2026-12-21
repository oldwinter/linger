import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  HudActiveAgentItem,
  HudDecisionRiskTier,
  HudDropTarget,
  HudNeedsYouItem,
} from "../shared/hud-island.js";
import type { HerdrCoreActivityTerminal } from "./herdr-core/types.js";
import {
  addNonNegativeBytes,
  sanitizeFiniteTimestamp,
  sanitizeNonNegativeInt,
  sanitizeNonNegativeNumber,
} from "./tray-sanitize.js";

type Schemas = components["schemas"];
type NeedsYouInboxTrackingItem = Schemas["NeedsYouInboxTrackingItem"];
type NetworkActivityEvent = Schemas["NetworkActivityEvent"];
type NetworkActivitySnapshot = Schemas["NetworkActivitySnapshot"];
type RoomPage = Schemas["RoomPage"];
type TenantFailedRoomRun = Schemas["TenantFailedRoomRun"];
type TenantLocalHealthSummaryResponse =
  Schemas["TenantLocalHealthSummaryResponse"];
type TenantRoomActivity = Schemas["TenantRoomActivity"];
type TenantRunningTask = Schemas["TenantRunningTask"];

export const MAX_TRAY_LABEL_LENGTH = 40;
export const MAX_TRAY_NEEDS_YOU_ITEMS = 6;
export const MAX_TRAY_RUNNING_ITEMS = 8;
export const MAX_AGENT_LABEL_LENGTH = 32;
export const MAX_AVATAR_KEY_LENGTH = 128;
export const DEFAULT_AGENT_LABEL = "Another Me";
export const NETWORK_ACTIVITY_WINDOW_MS = 60_000;

const CONTROL_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/gu,
  /\b(?:api[_-]?key|token|secret|password|passwd|cookie)\s*[:=]\s*\S+/giu,
];

const PATH_OR_URL_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S+/giu,
  /(?:^|(?<=\s))~\/[^\s"'`]+/gu,
  /(?:^|(?<=\s))\/(?:Users|home|var|tmp|etc|opt|private|Applications|Library|Volumes)\/[^\s"'`]+/gu,
  /(?:^|(?<=\s))\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+/gu,
  /(?:^|(?<=\s))[A-Za-z]:\\[^\s"'`]+/gu,
];

export function sanitizeTextLine(
  raw: string | undefined | null,
  maxLength: number,
): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(CONTROL_CHARS_RE, " ");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "");
  }
  for (const pattern of PATH_OR_URL_PATTERNS) {
    text = text.replace(pattern, "");
  }
  text = text.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  const chars = [...text];
  if (chars.length <= maxLength) return text;
  if (maxLength <= 1) return chars.slice(0, maxLength).join("");
  return `${chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
}

export function sanitizeLiveActivityLabel(
  raw: string | undefined | null,
  fallback = DEFAULT_AGENT_LABEL,
): string {
  const cleaned = sanitizeTextLine(raw, MAX_AGENT_LABEL_LENGTH);
  return cleaned || fallback;
}

export function sanitizeAvatarKey(
  raw: string | undefined | null,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(CONTROL_CHARS_RE, "").trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_KEY_LENGTH) return undefined;
  if (/[/\\]|\s/u.test(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeTrayText(
  raw: string | undefined | null,
  maxLength = MAX_TRAY_LABEL_LENGTH,
): string {
  return sanitizeTextLine(raw, maxLength);
}

export interface LiveNeedsYouDecisionPreview {
  readonly id: string;
  readonly kind: "decision";
  readonly decisionId: string;
  readonly roomId: string;
  readonly title: string;
  readonly requesterName: string;
  readonly roomName?: string;
  readonly riskTier: HudDecisionRiskTier;
}

export interface LiveNeedsYouTerminalPreview {
  readonly id: string;
  readonly kind: "terminal";
  readonly title: string;
  readonly detail?: string;
  readonly machine?: string;
  readonly isRemote: boolean;
  readonly roomId?: string;
  readonly terminal?: {
    readonly computerId: string;
    readonly address: string;
  };
}

export interface LiveNeedsYouTrackingPreview {
  readonly id: string;
  readonly kind: "tracking";
  readonly title: string;
  readonly dueText?: string;
  readonly overdue: boolean;
}

export interface LiveNeedsYouFailedRoomPreview {
  readonly id: string;
  readonly kind: "failed_room";
  readonly roomId: string;
  readonly title: string;
  readonly agentName?: string;
}

export type LiveNeedsYouPreviewItem =
  | LiveNeedsYouDecisionPreview
  | LiveNeedsYouTerminalPreview
  | LiveNeedsYouTrackingPreview
  | LiveNeedsYouFailedRoomPreview;

export interface LiveRunningTaskPreview {
  readonly id: string;
  readonly kind: "task";
  readonly title: string;
  readonly assigneeName?: string;
  readonly startedAt?: string;
  readonly status: "running" | "waiting_for_approval";
  readonly rawStatus?: string;
  readonly roomId: string;
  readonly originRoomId?: string;
  readonly workItemId?: string;
}

export interface LiveRunningRoomPreview {
  readonly id: string;
  readonly kind: "room";
  readonly title: string;
  readonly roomId: string;
}

export interface LiveRunningTerminalPreview {
  readonly id: string;
  readonly kind: "terminal";
  readonly title: string;
  readonly detail?: string;
  readonly machine?: string;
  readonly isRemote: boolean;
  readonly roomId?: string;
  readonly terminal?: {
    readonly computerId: string;
    readonly address: string;
  };
}

export type LiveRunningPreviewItem =
  | LiveRunningTaskPreview
  | LiveRunningRoomPreview
  | LiveRunningTerminalPreview;

export interface LiveTerminalPreviewItem {
  readonly id: string;
  readonly label: string;
  readonly status: "working" | "blocked";
  readonly detail?: string;
  readonly machine?: string;
  readonly isRemote: boolean;
  readonly computerId?: string;
  readonly address: string;
  readonly roomId?: string;
}

export interface LiveNetworkPrivacySummary {
  readonly available: boolean;
  readonly localOnly: boolean;
  readonly pendingApprovals: number;
  readonly offDeviceBytes: number;
}

export type LiveLocalModelCheckupSeverity =
  | "none"
  | "collecting"
  | "healthy"
  | "advisory"
  | "critical"
  | "regressed";

export interface LiveLocalModelCheckupSummary {
  readonly severity: LiveLocalModelCheckupSeverity;
  readonly actionableCount: number;
  readonly regressedCount: number;
  readonly computerId?: string;
}

export interface LiveTrayActivitySnapshot {
  readonly needsYouCount: number;
  readonly runningCount: number;
  readonly waitingWorkItemsCount: number;
  readonly needsYouItems: readonly LiveNeedsYouPreviewItem[];
  readonly runningItems: readonly LiveRunningPreviewItem[];
  readonly terminals: readonly LiveTerminalPreviewItem[];
  readonly herdrAvailable: boolean;
  readonly anotherMeName?: string;
  readonly networkPrivacy: LiveNetworkPrivacySummary;
  readonly localModelCheckup?: LiveLocalModelCheckupSummary;
}

export interface ParsedRoomActivity {
  readonly runningRoomIds: readonly string[];
  readonly runningTasks: readonly LiveRunningTaskPreview[];
  readonly runningTaskRoomCoverage: ReadonlySet<string>;
  readonly failedRooms: readonly LiveNeedsYouFailedRoomPreview[];
}

export const EMPTY_NETWORK_PRIVACY: LiveNetworkPrivacySummary = {
  available: false,
  localOnly: false,
  pendingApprovals: 0,
  offDeviceBytes: 0,
};

export function isLoopbackServerUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function isOffDeviceNetworkEvent(
  event: unknown,
): event is NetworkActivityEvent {
  if (!event || typeof event !== "object") return false;
  const boundary = (event as { boundary?: unknown }).boundary;
  return boundary === "internet" || boundary === "lan";
}

export function parseInboxBlockedTerminals(
  rawTerminals: unknown,
  localComputerId: string | undefined,
): { readonly items: HudActiveAgentItem[]; readonly count: number } {
  const unsnoozed = Array.isArray(rawTerminals)
    ? rawTerminals.filter(
        (
          item,
        ): item is NonNullable<
          Schemas["NeedsYouInboxResponse"]["herdr_terminals"]
        >[number] => item != null && typeof item === "object" && !item.snoozed,
      )
    : [];
  const items = unsnoozed.slice(0, 12).map((item): HudActiveAgentItem => {
    const label = sanitizeLiveActivityLabel(
      item.app || item.name || item.title,
      DEFAULT_AGENT_LABEL,
    );
    const detail =
      sanitizeTextLine(item.block_reason || item.tail || item.title, 96) ||
      undefined;
    const machine =
      sanitizeLiveActivityLabel(item.machine || item.computer_name, "") ||
      undefined;
    const isRemote = Boolean(
      (item.computer_id &&
        localComputerId &&
        item.computer_id !== localComputerId) ||
      (item.machine && item.machine !== "local"),
    );
    return {
      id: item.id,
      label,
      status: "blocked",
      terminal: {
        computerId: item.computer_id,
        address: item.address,
      },
      ...(detail ? { detail } : {}),
      ...(machine ? { machine } : {}),
      isRemote,
      ...(item.room_id ? { roomId: item.room_id } : {}),
    };
  });
  return { items, count: unsnoozed.length };
}

export function parseDueTrackingItems(
  rawTracking: unknown,
): LiveNeedsYouTrackingPreview[] {
  if (!Array.isArray(rawTracking)) return [];
  return rawTracking
    .filter(
      (item): item is NeedsYouInboxTrackingItem =>
        item != null && typeof item === "object" && !item.snoozed,
    )
    .map((item): LiveNeedsYouTrackingPreview => {
      const dueText = sanitizeTextLine(item.due_text, 40) || undefined;
      return {
        id: `tracking:${item.id}`,
        kind: "tracking",
        title: sanitizeTextLine(item.content, MAX_TRAY_LABEL_LENGTH) || item.id,
        ...(dueText ? { dueText } : {}),
        overdue: Boolean(item.overdue),
      };
    });
}

export function parseRoomActivitySnapshot(
  body: Partial<TenantRoomActivity>,
  roomDisplayNames: ReadonlyMap<string, string>,
): ParsedRoomActivity {
  const runningRoomIds = Array.isArray(body.running_room_ids)
    ? body.running_room_ids.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    : [];
  const runningRoomSet = new Set(runningRoomIds);

  const rawTasks = Array.isArray(body.running_tasks) ? body.running_tasks : [];
  const runningTaskRoomCoverage = new Set<string>();
  const runningTasks: LiveRunningTaskPreview[] = [];
  for (const task of rawTasks) {
    if (!task || typeof task !== "object") continue;
    const typed = task as Partial<TenantRunningTask>;
    const taskId = typeof typed.task_id === "string" ? typed.task_id : "";
    const originRoomId =
      typeof typed.origin_room_id === "string" ? typed.origin_room_id : "";
    const assigneeRoomId =
      typeof typed.assignee_room_id === "string" ? typed.assignee_room_id : "";
    if (!taskId || (!originRoomId && !assigneeRoomId)) continue;
    if (originRoomId) runningTaskRoomCoverage.add(originRoomId);
    if (assigneeRoomId) runningTaskRoomCoverage.add(assigneeRoomId);
    const assigneeName =
      sanitizeLiveActivityLabel(typed.assignee_name, "") || undefined;
    const status =
      typed.status === "waiting_for_approval"
        ? "waiting_for_approval"
        : "running";
    runningTasks.push({
      id: `task:${taskId}`,
      kind: "task",
      title:
        sanitizeTextLine(typed.title, MAX_TRAY_LABEL_LENGTH) ||
        assigneeName ||
        taskId,
      ...(assigneeName ? { assigneeName } : {}),
      ...(typeof typed.started_at === "string" && typed.started_at
        ? { startedAt: typed.started_at }
        : {}),
      status,
      ...(typeof typed.status === "string" ? { rawStatus: typed.status } : {}),
      roomId: assigneeRoomId || originRoomId,
      ...(originRoomId ? { originRoomId } : {}),
      ...(typeof typed.work_item_id === "string" && typed.work_item_id
        ? { workItemId: typed.work_item_id }
        : {}),
    });
  }

  const rawFailedRooms = Array.isArray(body.failed_rooms)
    ? body.failed_rooms
    : [];
  const failedRooms: LiveNeedsYouFailedRoomPreview[] = [];
  const seenFailedRooms = new Set<string>();
  for (const failed of rawFailedRooms) {
    if (!failed || typeof failed !== "object") continue;
    const typed = failed as Partial<TenantFailedRoomRun>;
    const roomId = typeof typed.room_id === "string" ? typed.room_id : "";
    if (!roomId || runningRoomSet.has(roomId) || seenFailedRooms.has(roomId))
      continue;
    seenFailedRooms.add(roomId);
    const agentName =
      sanitizeLiveActivityLabel(typed.agent_display_name, "") || undefined;
    const title =
      sanitizeTextLine(
        typed.visibility_title ||
          typed.status_room_name ||
          roomDisplayNames.get(roomId) ||
          agentName,
        MAX_TRAY_LABEL_LENGTH,
      ) || roomId;
    failedRooms.push({
      id: `failed:${roomId}`,
      kind: "failed_room",
      roomId:
        typeof typed.status_room_id === "string" && typed.status_room_id
          ? typed.status_room_id
          : roomId,
      title,
      ...(agentName ? { agentName } : {}),
    });
  }

  return {
    runningRoomIds,
    runningTasks,
    runningTaskRoomCoverage,
    failedRooms,
  };
}

export function applyRoomsPageToDropTargets(params: {
  readonly page: Partial<RoomPage>;
  readonly targets: HudDropTarget[];
  readonly seen: Set<string>;
  readonly roomDisplayNames: Map<string, string>;
  readonly anotherMeRoomId?: string;
}): string | undefined {
  let resolvedAnotherMeName: string | undefined;
  for (const room of params.page.items ?? []) {
    if (!room?.id) continue;
    const rawLabel =
      room.direct_peer?.kind === "agent" && room.direct_peer.display_name
        ? room.direct_peer.display_name
        : room.name;
    const cleanLabel = sanitizeLiveActivityLabel(rawLabel, room.name || "Room");
    params.roomDisplayNames.set(room.id, cleanLabel);
    if (params.anotherMeRoomId && room.id === params.anotherMeRoomId) {
      const peerName = sanitizeLiveActivityLabel(
        room.direct_peer?.display_name || room.name,
        "",
      );
      if (peerName) {
        resolvedAnotherMeName = peerName;
        const idx = params.targets.findIndex(
          (t) => t.roomId === params.anotherMeRoomId,
        );
        if (idx >= 0) {
          params.targets[idx] = { ...params.targets[idx]!, label: peerName };
        }
      }
    }
    if (params.seen.has(room.id) || room.kind === "thread") continue;
    params.seen.add(room.id);
    if (params.targets.length < 12) {
      params.targets.push({
        roomId: room.id,
        label: cleanLabel,
        ...(params.targets.length === 0 ? { isDefault: true } : {}),
      });
    }
  }
  return resolvedAnotherMeName;
}

export function summarizeNetworkPrivacy(
  serverBody: Partial<NetworkActivitySnapshot> | undefined,
  daemonEvents: readonly unknown[] | null,
  nowMs: number,
): LiveNetworkPrivacySummary {
  let available = false;
  let pendingApprovals = 0;
  const allEvents: NetworkActivityEvent[] = [];

  if (serverBody) {
    available = true;
    if (Array.isArray(serverBody.pending)) {
      pendingApprovals = serverBody.pending.length;
    }
    if (Array.isArray(serverBody.events)) {
      for (const event of serverBody.events) {
        if (isOffDeviceNetworkEvent(event)) allEvents.push(event);
      }
    }
  }

  if (Array.isArray(daemonEvents)) {
    available = true;
    for (const event of daemonEvents) {
      if (isOffDeviceNetworkEvent(event)) allEvents.push(event);
    }
  }

  const safeNowMs = sanitizeFiniteTimestamp(nowMs);
  const cutoff = safeNowMs - NETWORK_ACTIVITY_WINDOW_MS;
  let offDeviceBytes = 0;
  for (const event of allEvents) {
    if (
      typeof event.at !== "number" ||
      !Number.isFinite(event.at) ||
      event.at < cutoff
    ) {
      continue;
    }
    offDeviceBytes = addNonNegativeBytes(
      addNonNegativeBytes(offDeviceBytes, event.sent),
      event.received,
    );
  }

  return {
    available,
    localOnly: available && pendingApprovals === 0 && offDeviceBytes === 0,
    pendingApprovals,
    offDeviceBytes,
  };
}

export function mergeLiveTerminals(params: {
  readonly computerId?: string;
  readonly herdrTerminals: readonly HerdrCoreActivityTerminal[];
  readonly inboxBlockedTerminals: readonly HudActiveAgentItem[];
}): readonly LiveTerminalPreviewItem[] {
  const { computerId, herdrTerminals, inboxBlockedTerminals } = params;
  const merged: LiveTerminalPreviewItem[] = [];
  const seenKeys = new Set<string>();
  const inboxByAddress = new Map<string, HudActiveAgentItem>();
  const terminalKey = (compId: string | undefined, address: string): string =>
    `${compId || "local"}\0${address}`;

  for (const item of inboxBlockedTerminals) {
    if (
      item.terminal &&
      (!computerId || item.terminal.computerId === computerId || !item.isRemote)
    ) {
      inboxByAddress.set(item.terminal.address, item);
    }
  }

  for (const term of herdrTerminals) {
    const enriched = inboxByAddress.get(term.address);
    const effectiveComputerId = enriched?.terminal?.computerId ?? computerId;
    const key = terminalKey(effectiveComputerId, term.address);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const label = sanitizeTextLine(
      term.label || enriched?.label || term.address,
      MAX_TRAY_LABEL_LENGTH,
    );
    const detail =
      sanitizeTextLine(term.detail || enriched?.detail, 64) || undefined;
    const machine = term.machine
      ? sanitizeLiveActivityLabel(term.machine, "") || undefined
      : enriched?.machine;
    merged.push({
      id: enriched?.id ?? term.address,
      label: label || term.address,
      status: term.status,
      ...(detail ? { detail } : {}),
      ...(machine ? { machine } : {}),
      isRemote: term.isRemote || Boolean(enriched?.isRemote),
      ...(effectiveComputerId ? { computerId: effectiveComputerId } : {}),
      address: term.address,
      ...(enriched?.roomId ? { roomId: enriched.roomId } : {}),
    });
  }

  for (const item of inboxBlockedTerminals) {
    if (!item.terminal) continue;
    const key = terminalKey(item.terminal.computerId, item.terminal.address);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push({
      id: item.id,
      label: sanitizeTextLine(item.label, MAX_TRAY_LABEL_LENGTH) || item.id,
      status: "blocked",
      ...(item.detail
        ? { detail: sanitizeTextLine(item.detail, 64) || undefined }
        : {}),
      ...(item.machine ? { machine: item.machine } : {}),
      isRemote: Boolean(item.isRemote),
      computerId: item.terminal.computerId,
      address: item.terminal.address,
      ...(item.roomId ? { roomId: item.roomId } : {}),
    });
  }

  merged.sort((a, b) => {
    if (a.status === b.status) return 0;
    return a.status === "blocked" ? -1 : 1;
  });
  return merged;
}

export function findUncoveredRunningRoomIds(
  runningRoomIds: readonly string[],
  runningTaskRoomCoverage: ReadonlySet<string>,
): readonly string[] {
  if (runningRoomIds.length === 0) return [];
  const seen = new Set<string>();
  const uncovered: string[] = [];
  for (const roomId of runningRoomIds) {
    if (!roomId || seen.has(roomId) || runningTaskRoomCoverage.has(roomId)) {
      continue;
    }
    seen.add(roomId);
    uncovered.push(roomId);
  }
  return uncovered;
}

const CHECKUP_SEVERITIES = new Set<LiveLocalModelCheckupSeverity>([
  "none",
  "collecting",
  "healthy",
  "advisory",
  "critical",
  "regressed",
]);

function isCheckupSeverity(
  value: unknown,
): value is LiveLocalModelCheckupSeverity {
  return (
    typeof value === "string" &&
    CHECKUP_SEVERITIES.has(value as LiveLocalModelCheckupSeverity)
  );
}

/**
 * Summarizes tenant-wide local model health for the Group 3 tray entry.
 * Returns `undefined` when healthy, collecting, cloud-only, snoozed, or when
 * speaking to an older TeamHub server that does not expose the endpoint.
 */
export function summarizeLocalModelCheckup(
  body: Partial<TenantLocalHealthSummaryResponse> | undefined,
  nowMs: number = Date.now(),
): LiveLocalModelCheckupSummary | undefined {
  if (!body || !isCheckupSeverity(body.highest_severity)) return undefined;
  const severity = body.highest_severity;
  if (
    severity === "none" ||
    severity === "collecting" ||
    severity === "healthy"
  ) {
    return undefined;
  }

  const safeNowMs = sanitizeFiniteTimestamp(nowMs);
  const computers = Array.isArray(body.computers) ? body.computers : [];
  const eligibleComputers = computers.filter((item) => {
    if (!item || typeof item !== "object") return false;
    if (!item.supported || !item.viewer_is_owner) return false;
    if (item.status === "hidden_cloud_only") return false;
    if (item.status === "regressed" || item.rollback_recommended) return true;
    if (item.status === "critical") return true;
    if (
      item.status === "advisory" &&
      sanitizeNonNegativeInt(item.actionable_finding_count) > 0
    ) {
      return !(
        typeof item.snoozed_until_ms === "number" &&
        Number.isFinite(item.snoozed_until_ms) &&
        item.snoozed_until_ms > safeNowMs
      );
    }
    return false;
  });

  // If the server sent per-computer details and every advisory computer is snoozed, stay quiet.
  if (
    computers.length > 0 &&
    severity === "advisory" &&
    eligibleComputers.length === 0
  ) {
    return undefined;
  }

  const prioritized = [...eligibleComputers].sort((a, b) => {
    const rank = (c: typeof a) =>
      c.status === "regressed" || c.rollback_recommended
        ? 3
        : c.status === "critical"
          ? 2
          : 1;
    const diff = rank(b) - rank(a);
    if (diff !== 0) return diff;
    return (
      sanitizeNonNegativeInt(b.actionable_finding_count) -
      sanitizeNonNegativeInt(a.actionable_finding_count)
    );
  });
  const topComputerId = prioritized[0]?.computer_id;

  const bodyActionable = sanitizeNonNegativeInt(body.actionable_count);
  const actionableCount =
    bodyActionable > 0
      ? bodyActionable
      : eligibleComputers.reduce(
          (sum, item) =>
            sum + sanitizeNonNegativeInt(item.actionable_finding_count),
          0,
        );
  const bodyRegressed = sanitizeNonNegativeInt(body.regressed_count);
  const regressedCount =
    bodyRegressed > 0
      ? bodyRegressed
      : eligibleComputers.filter(
          (item) => item.status === "regressed" || item.rollback_recommended,
        ).length;

  if (severity === "advisory" && actionableCount <= 0) {
    return undefined;
  }

  return {
    severity,
    actionableCount,
    regressedCount,
    ...(topComputerId ? { computerId: topComputerId } : {}),
  };
}

/**
 * Best-effort read of tenant-wide local model health summary. Silently returns
 * `undefined` on 404/non-200/network errors for mixed-version compatibility.
 */
export async function fetchLocalModelCheckupSummary(
  fetchJson: (pathname: string) => Promise<Response>,
  encodedTenant: string,
  nowMs: number,
): Promise<LiveLocalModelCheckupSummary | undefined> {
  try {
    const res = await fetchJson(
      `/v0/tenants/${encodedTenant}/local-health/summary`,
    );
    if (!res.ok) return undefined;
    const body =
      (await res.json()) as Partial<TenantLocalHealthSummaryResponse>;
    return summarizeLocalModelCheckup(body, nowMs);
  } catch {
    return undefined;
  }
}

export function buildLiveTrayActivity(params: {
  readonly needsYouItems: readonly HudNeedsYouItem[];
  readonly dueTrackingItems: readonly LiveNeedsYouTrackingPreview[];
  readonly failedRooms: readonly LiveNeedsYouFailedRoomPreview[];
  readonly runningTasks: readonly LiveRunningTaskPreview[];
  readonly runningRoomIds: readonly string[];
  readonly runningTaskRoomCoverage: ReadonlySet<string>;
  readonly roomDisplayNames: ReadonlyMap<string, string>;
  readonly mergedTerminals: readonly LiveTerminalPreviewItem[];
  readonly inboxBlockedTerminalsCount: number;
  readonly herdrBlockedCount: number;
  readonly herdrWorkingCount: number;
  readonly herdrAvailable: boolean;
  readonly localDaemonRunning: number;
  readonly waitingWorkItemsCount: number;
  readonly anotherMeName?: string;
  readonly networkPrivacy: LiveNetworkPrivacySummary;
  readonly localModelCheckup?: LiveLocalModelCheckupSummary;
}): LiveTrayActivitySnapshot {
  const blockedTerminals = params.mergedTerminals.filter(
    (item) => item.status === "blocked",
  );
  const workingTerminals = params.mergedTerminals.filter(
    (item) => item.status === "working",
  );
  const blockedTerminalsCount = Math.max(
    blockedTerminals.length,
    sanitizeNonNegativeInt(params.inboxBlockedTerminalsCount),
    sanitizeNonNegativeInt(params.herdrBlockedCount),
  );
  const needsYouCount =
    params.needsYouItems.length +
    blockedTerminalsCount +
    params.dueTrackingItems.length +
    params.failedRooms.length;
  const uncoveredRoomIds = findUncoveredRunningRoomIds(
    params.runningRoomIds,
    params.runningTaskRoomCoverage,
  );
  const teamhubRunning = params.runningTasks.length + uncoveredRoomIds.length;
  const runningCount =
    Math.max(
      teamhubRunning,
      sanitizeNonNegativeInt(params.localDaemonRunning),
    ) + sanitizeNonNegativeInt(params.herdrWorkingCount);

  const needsYouPreview: LiveNeedsYouPreviewItem[] = [];
  for (const decision of params.needsYouItems) {
    if (needsYouPreview.length >= MAX_TRAY_NEEDS_YOU_ITEMS) break;
    needsYouPreview.push({
      id: `decision:${decision.decisionId}`,
      kind: "decision",
      decisionId: decision.decisionId,
      roomId: decision.roomId,
      title:
        sanitizeTextLine(decision.title, MAX_TRAY_LABEL_LENGTH) ||
        decision.requesterName,
      requesterName: decision.requesterName,
      ...(decision.roomName ? { roomName: decision.roomName } : {}),
      riskTier: decision.riskTier,
    });
  }
  for (const term of blockedTerminals) {
    if (needsYouPreview.length >= MAX_TRAY_NEEDS_YOU_ITEMS) break;
    needsYouPreview.push({
      id: `terminal:${term.id}`,
      kind: "terminal",
      title: term.label,
      ...(term.detail ? { detail: term.detail } : {}),
      ...(term.machine ? { machine: term.machine } : {}),
      isRemote: term.isRemote,
      ...(term.roomId ? { roomId: term.roomId } : {}),
      ...(term.computerId
        ? { terminal: { computerId: term.computerId, address: term.address } }
        : {}),
    });
  }
  for (const tracking of params.dueTrackingItems) {
    if (needsYouPreview.length >= MAX_TRAY_NEEDS_YOU_ITEMS) break;
    needsYouPreview.push(tracking);
  }
  for (const failed of params.failedRooms) {
    if (needsYouPreview.length >= MAX_TRAY_NEEDS_YOU_ITEMS) break;
    needsYouPreview.push(failed);
  }

  const runningPreview: LiveRunningPreviewItem[] = [];
  for (const task of params.runningTasks) {
    if (runningPreview.length >= MAX_TRAY_RUNNING_ITEMS) break;
    runningPreview.push(task);
  }
  for (const roomId of uncoveredRoomIds) {
    if (runningPreview.length >= MAX_TRAY_RUNNING_ITEMS) break;
    const roomName = params.roomDisplayNames.get(roomId);
    runningPreview.push({
      id: `room:${roomId}`,
      kind: "room",
      title:
        sanitizeTextLine(roomName, MAX_TRAY_LABEL_LENGTH) ||
        sanitizeTextLine(roomId, MAX_TRAY_LABEL_LENGTH),
      roomId,
    });
  }
  for (const term of workingTerminals) {
    if (runningPreview.length >= MAX_TRAY_RUNNING_ITEMS) break;
    runningPreview.push({
      id: `terminal:${term.id}`,
      kind: "terminal",
      title: term.label,
      ...(term.detail ? { detail: term.detail } : {}),
      ...(term.machine ? { machine: term.machine } : {}),
      isRemote: term.isRemote,
      ...(term.roomId ? { roomId: term.roomId } : {}),
      ...(term.computerId
        ? { terminal: { computerId: term.computerId, address: term.address } }
        : {}),
    });
  }

  const pendingApprovals = sanitizeNonNegativeInt(
    params.networkPrivacy.pendingApprovals,
  );
  const offDeviceBytes = sanitizeNonNegativeNumber(
    params.networkPrivacy.offDeviceBytes,
  );
  const networkPrivacy: LiveNetworkPrivacySummary = {
    available: Boolean(params.networkPrivacy.available),
    localOnly:
      Boolean(params.networkPrivacy.available) &&
      pendingApprovals === 0 &&
      offDeviceBytes === 0 &&
      Boolean(params.networkPrivacy.localOnly),
    pendingApprovals,
    offDeviceBytes,
  };

  return {
    needsYouCount,
    runningCount,
    waitingWorkItemsCount: sanitizeNonNegativeInt(params.waitingWorkItemsCount),
    needsYouItems: needsYouPreview,
    runningItems: runningPreview,
    terminals: params.mergedTerminals,
    herdrAvailable: params.herdrAvailable || params.mergedTerminals.length > 0,
    ...(params.anotherMeName ? { anotherMeName: params.anotherMeName } : {}),
    networkPrivacy,
    ...(params.localModelCheckup
      ? { localModelCheckup: params.localModelCheckup }
      : {}),
  };
}
