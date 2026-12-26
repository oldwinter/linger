import type { InfiniteData } from "@tanstack/react-query";

import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoomBackgroundTask,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { safeExternalHttpUrl } from "@/features/work-items/work-item-external-links";

import { messageLink } from "../message-link";
import { roomChatPath } from "../room-routes";
import { flattenCachedMessagesChronological } from "../side-chat/clarity-lingerx/side-chat-recap-preview-model";
import {
  resolveSideChatDisplayTitle,
  SIDE_CHAT_FORKED_CARD_TITLE,
  truncateCodePoints,
} from "../side-chat/clarity-lingerx/side-chat-title-model";
import {
  containsSecretPrefixOrJwt,
  isSensitiveKeyIdentifier,
  redactGluedSecretsLinear,
  sanitizeVerificationText,
  SENSITIVE_URL_PARAM_NAMES,
} from "./verification-rollup-sanitizer";
export { redactGluedSecretsLinear, sanitizeVerificationText };
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";

export type VerificationStatus =
  | "verified"
  | "diverged"
  | "gap"
  | "in_progress";

export type VerificationSourceAvailability =
  | "active"
  | "archived"
  | "read_only"
  | "offline_cached"
  | "empty_cache";

export type VerificationFollowUpDisabledReason =
  | "archived"
  | "read_only"
  | "offline"
  | "empty_cache";

export type VerificationSourceKind = "side_chat" | "delegated_task";

export interface VerificationEvidenceAnchor {
  readonly roomId: string;
  readonly messageId?: string;
  readonly href?: string;
  readonly externalUrl?: string;
  readonly externalLabel?: string;
  readonly excerpt?: string;
  readonly message?: TeamHubMessage;
}

export interface VerificationCheckItem {
  readonly id: string;
  readonly sourceKind: VerificationSourceKind;
  readonly helperName: string;
  readonly checkedScope: string;
  readonly conclusionSummary: string;
  readonly status: VerificationStatus;
  readonly evidenceAnchor: VerificationEvidenceAnchor;
  readonly sourceState: VerificationSourceAvailability;
  readonly canFollowUp: boolean;
  readonly followUpDisabledReason?: VerificationFollowUpDisabledReason;
  readonly updatedAt: string;
}

export interface VerificationRollupCounts {
  readonly total: number;
  readonly consensus: number;
  readonly divergence: number;
  readonly gap: number;
  readonly inProgress: number;
}

export interface VerificationRollupProjection {
  readonly scopeKey: string;
  readonly items: readonly VerificationCheckItem[];
  readonly counts: VerificationRollupCounts;
  readonly shouldRender: boolean;
}

export const MIN_VERIFICATION_ROLLUP_ITEMS = 2;
const MAX_SCOPE_CODE_POINTS = 120;
const MAX_CONCLUSION_CODE_POINTS = 220;
const MAX_HELPER_NAME_CODE_POINTS = 48;
const MAX_EVIDENCE_EXCERPT_CODE_POINTS = 160;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasSecretInUrlParams(rawSegment: string): boolean {
  if (!rawSegment) return false;
  const trimmed =
    rawSegment.startsWith("?") || rawSegment.startsWith("#")
      ? rawSegment.slice(1)
      : rawSegment;
  if (!trimmed) return false;
  for (const pair of trimmed.split(/[&;]/u)) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq === -1) {
      if (containsSecretPrefixOrJwt(pair)) return true;
      try {
        if (containsSecretPrefixOrJwt(decodeURIComponent(pair))) return true;
      } catch {
        // Ignore malformed percent encoding; raw check already ran.
      }
      continue;
    }
    const rawName = pair.slice(0, eq);
    const rawVal = pair.slice(eq + 1);
    const lowerName = rawName.toLowerCase();
    if (
      SENSITIVE_URL_PARAM_NAMES.has(lowerName) ||
      isSensitiveKeyIdentifier(rawName) ||
      containsSecretPrefixOrJwt(rawVal)
    ) {
      return true;
    }
    try {
      const decodedName = decodeURIComponent(rawName);
      const decodedVal = decodeURIComponent(rawVal);
      if (
        SENSITIVE_URL_PARAM_NAMES.has(decodedName.toLowerCase()) ||
        isSensitiveKeyIdentifier(decodedName) ||
        containsSecretPrefixOrJwt(decodedVal)
      ) {
        return true;
      }
    } catch {
      // Ignore malformed percent encoding; raw check already ran.
    }
  }
  return false;
}

/**
 * Validates external evidence URLs using `safeExternalHttpUrl` (read-only) and
 * rejects any control-char obfuscation, userinfo credentials (`user:pass@host`
 * or colon-less `pat@host`), sensitive query/fragment parameters (`api_key`,
 * `token`, `access_token`, `auth`, `key`, `secret`, `password`, `sig`,
 * `signature`, etc.), or common secret prefixes (`ghp_`, `glpat-`, `sk-`,
 * `eyJ`, `AKIA`, etc.). Returns `null` when rejected so no clickable link renders.
 */
export function sanitizeVerificationExternalUrl(
  raw: string | undefined,
): string | null {
  if (typeof raw !== "string" || !raw) return null;
  if (hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  const safe = safeExternalHttpUrl(trimmed);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    if (parsed.username || parsed.password) return null;
    if (
      hasSecretInUrlParams(parsed.search) ||
      hasSecretInUrlParams(parsed.hash)
    ) {
      return null;
    }
    return safe;
  } catch {
    return null;
  }
}

export function verificationRollupScopeKey(input: {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
}): string {
  return JSON.stringify([
    input.accountId.trim(),
    input.tenantId.trim(),
    input.roomId.trim(),
  ]);
}

function isSubstantiveMessage(message: TeamHubMessage | undefined): boolean {
  if (!message || typeof message !== "object") return false;
  if (message.message_kind && message.message_kind !== "conversation") {
    return false;
  }
  if (message.card_title === SIDE_CHAT_FORKED_CARD_TITLE) return false;
  const raw =
    typeof message.raw_message === "string" ? message.raw_message : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== SIDE_CHAT_FORKED_CARD_TITLE;
}

function resolveStructuredMessageDivergence(message: TeamHubMessage): boolean {
  const card = message.card as
    | { readonly status?: unknown; readonly kind?: unknown }
    | undefined;
  if (
    card &&
    (card.status === "failed" ||
      card.status === "rejected" ||
      card.status === "error")
  ) {
    return true;
  }
  return false;
}

function synthesizeFollowUpMessage(input: {
  readonly id: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly helperName: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly authorId?: string;
}): TeamHubMessage {
  const safeText = sanitizeVerificationText(input.summary, {
    maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
  });
  return {
    attachments: [],
    author: {
      display_name: input.helperName,
      id: input.authorId || `helper:${input.id}`,
      kind: "agent",
      tenant_id: input.tenantId,
    },
    created_at: input.createdAt,
    id: input.id,
    message_kind: "conversation",
    raw_message: safeText,
    room_id: input.roomId,
    segments: [{ content: safeText, type: "text" }],
    tenant_id: input.tenantId,
  };
}

function resolveAvailability(input: {
  readonly isOffline: boolean;
  readonly isArchived: boolean;
  readonly canCompose: boolean;
  readonly hasTargetRoom: boolean;
  readonly hasEvidenceMessage: boolean;
}): {
  readonly sourceState: VerificationSourceAvailability;
  readonly canFollowUp: boolean;
  readonly followUpDisabledReason?: VerificationFollowUpDisabledReason;
} {
  if (input.isOffline) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "offline",
      sourceState: "offline_cached",
    };
  }
  if (input.isArchived) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "archived",
      sourceState: "archived",
    };
  }
  if (!input.canCompose) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "read_only",
      sourceState: "read_only",
    };
  }
  if (!input.hasTargetRoom || !input.hasEvidenceMessage) {
    return {
      canFollowUp: false,
      followUpDisabledReason: "empty_cache",
      sourceState: "empty_cache",
    };
  }
  return {
    canFollowUp: true,
    sourceState: "active",
  };
}

function classifyWorkItemStatus(
  item: TeamHubWorkItem,
  runningTask: TenantRunningTask | undefined,
  hasPendingDecision: boolean,
): VerificationStatus {
  if (
    item.resolution === "failed" ||
    item.task_execution?.status === "failed" ||
    hasPendingDecision ||
    item.task_execution?.status === "waiting_for_approval" ||
    runningTask?.status === "waiting_for_approval"
  ) {
    return "diverged";
  }
  if (
    item.task_execution?.status === "running" ||
    item.state === "in_progress" ||
    runningTask?.status === "running"
  ) {
    return "in_progress";
  }
  if (item.state === "resolved" && item.resolution === "completed") {
    return "verified";
  }
  return "gap";
}

function firstSafeExternalLink(
  item: TeamHubWorkItem,
): { readonly label: string; readonly url: string } | undefined {
  const links = Array.isArray(item.external_links) ? item.external_links : [];
  for (const link of links) {
    const safeUrl = sanitizeVerificationExternalUrl(link?.url);
    if (!safeUrl) continue;
    const label =
      sanitizeVerificationText(link.label || link.ref || safeUrl, {
        firstLineOnly: true,
        maxCodePoints: 48,
      }) || "Evidence";
    return { label, url: safeUrl };
  }
  const deliverables = Array.isArray(item.deliverables)
    ? item.deliverables
    : [];
  for (const deliverable of deliverables) {
    const safeUrl = sanitizeVerificationExternalUrl(deliverable?.ref);
    if (!safeUrl) continue;
    const label =
      sanitizeVerificationText(deliverable.label || safeUrl, {
        firstLineOnly: true,
        maxCodePoints: 48,
      }) || "Evidence";
    return { label, url: safeUrl };
  }
  return undefined;
}

function timestampMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface BuildVerificationRollupInput {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly sideChats?: readonly TeamHubSideChatSummary[];
  readonly cachedMessagesByRoomId?: ReadonlyMap<
    string,
    InfiniteData<TeamHubMessagePage> | readonly TeamHubMessage[] | undefined
  >;
  readonly workItems?: readonly TeamHubWorkItem[];
  readonly runningTasks?: readonly TenantRunningTask[];
  readonly backgroundTasks?: readonly TeamHubRoomBackgroundTask[];
  readonly failedRooms?: readonly TenantFailedRoomRun[];
  readonly pendingDecisionWorkItemIds?: ReadonlySet<string>;
  readonly runningRoomIds?: readonly string[];
  readonly canCompose?: boolean;
  readonly roomArchived?: boolean;
  readonly isOffline?: boolean;
  /**
   * When true (used in Handoff Brief), include tenant-authorized delegated
   * work items across rooms instead of restricting to a single `roomId`.
   */
  readonly scopeMode?: "room" | "tenant_handoff";
  readonly defaultSideChatTitle?: string;
}

function resolveCachedMessageList(
  raw: InfiniteData<TeamHubMessagePage> | readonly TeamHubMessage[] | undefined,
): readonly TeamHubMessage[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return flattenCachedMessagesChronological(
    raw as InfiniteData<TeamHubMessagePage>,
  );
}

/**
 * Pure, zero-network projection of authorized side-chats and delegated helper
 * tasks for `(accountId, tenantId, roomId)` into a structured verification
 * rollup. Never performs fetches or LLM calls.
 */
export function buildVerificationRollupProjection(
  input: BuildVerificationRollupInput,
): VerificationRollupProjection {
  const tenantId = input.tenantId.trim();
  const roomId = input.roomId.trim();
  const scopeKey = verificationRollupScopeKey({
    accountId: input.accountId,
    roomId,
    tenantId,
  });

  if (!tenantId || !roomId) {
    return {
      counts: { consensus: 0, divergence: 0, gap: 0, inProgress: 0, total: 0 },
      items: [],
      scopeKey,
      shouldRender: false,
    };
  }

  const scopeMode = input.scopeMode ?? "room";
  const isOffline = Boolean(input.isOffline);
  const canCompose = input.canCompose !== false;
  const roomArchived = Boolean(input.roomArchived);
  const runningRoomSet = new Set(input.runningRoomIds ?? []);
  const failedRoomMap = new Map<string, TenantFailedRoomRun>();
  for (const failed of input.failedRooms ?? []) {
    if (!failed?.room_id) continue;
    failedRoomMap.set(failed.room_id, failed);
    if (failed.status_room_id) failedRoomMap.set(failed.status_room_id, failed);
  }
  const runningTaskByWorkItemId = new Map<string, TenantRunningTask>();
  for (const task of input.runningTasks ?? []) {
    if (task?.work_item_id)
      runningTaskByWorkItemId.set(task.work_item_id, task);
  }
  const workItemById = new Map<string, TeamHubWorkItem>();
  for (const wi of input.workItems ?? []) {
    if (!wi?.id) continue;
    if (wi.tenant_id && wi.tenant_id !== tenantId) continue;
    workItemById.set(wi.id, wi);
  }

  const items: VerificationCheckItem[] = [];
  const representedWorkItemIds = new Set<string>();
  const defaultTitle = input.defaultSideChatTitle ?? "Side chat";

  // 1. Project authorized Side Chats belonging to this (tenantId, roomId).
  for (const sideChat of input.sideChats ?? []) {
    if (!sideChat?.id) continue;
    if (sideChat.tenant_id !== tenantId) continue;
    if (scopeMode === "room" && sideChat.side_chat_of_room_id !== roomId) {
      continue;
    }
    if (sideChat.side_chat_kind === "btw" || sideChat.ephemeral) continue;

    const cachedRaw = input.cachedMessagesByRoomId?.get(sideChat.id);
    const cachedMessages = resolveCachedMessageList(cachedRaw);
    const substantive = cachedMessages.filter(isSubstantiveMessage);
    const firstHuman = substantive.find((msg) => msg.author?.kind === "human");
    const latestAgent = [...substantive]
      .reverse()
      .find((msg) => msg.author?.kind === "agent");
    const latestCached = substantive.at(-1);
    const evidenceMsg = latestAgent ?? latestCached;

    const resolvedTitle = resolveSideChatDisplayTitle({
      cachedMessages:
        cachedRaw && !Array.isArray(cachedRaw)
          ? (cachedRaw as InfiniteData<TeamHubMessagePage>)
          : undefined,
      defaultTitle,
      latestMessageText: sideChat.latest_message?.raw_message,
      rawTitle: sideChat.title,
    }).title;

    const helperName =
      sanitizeVerificationText(resolvedTitle || defaultTitle, {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || defaultTitle;

    const checkedScope =
      sanitizeVerificationText(
        firstHuman?.raw_message || sideChat.title || resolvedTitle,
        {
          firstLineOnly: true,
          maxCodePoints: MAX_SCOPE_CODE_POINTS,
        },
      ) || helperName;

    const boundWorkItem = sideChat.bound_work_item_id
      ? workItemById.get(sideChat.bound_work_item_id)
      : undefined;
    if (boundWorkItem) representedWorkItemIds.add(boundWorkItem.id);

    const rawConclusion =
      evidenceMsg?.raw_message ??
      sideChat.latest_message?.raw_message ??
      boundWorkItem?.wait_reason ??
      boundWorkItem?.description ??
      "";
    const conclusionSummary = sanitizeVerificationText(rawConclusion, {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });

    const isRunning =
      sideChat.run_state === "running" || runningRoomSet.has(sideChat.id);
    const failedRun = failedRoomMap.get(sideChat.id);
    const hasPendingDecision = Boolean(
      boundWorkItem && input.pendingDecisionWorkItemIds?.has(boundWorkItem.id),
    );

    let status: VerificationStatus;
    if (isRunning) {
      status = "in_progress";
    } else if (
      failedRun ||
      (evidenceMsg && resolveStructuredMessageDivergence(evidenceMsg)) ||
      (boundWorkItem &&
        (boundWorkItem.resolution === "failed" ||
          boundWorkItem.task_execution?.status === "failed" ||
          boundWorkItem.task_execution?.status === "waiting_for_approval" ||
          hasPendingDecision))
    ) {
      status = "diverged";
    } else if (
      !conclusionSummary ||
      (boundWorkItem &&
        (boundWorkItem.state === "open" || boundWorkItem.state === "waiting"))
    ) {
      status = "gap";
    } else {
      status = "verified";
    }

    const evidenceMessageId =
      evidenceMsg?.id ??
      sideChat.latest_message?.id ??
      sideChat.forked_from_message_id;
    const followUpMessage =
      evidenceMsg ??
      (evidenceMessageId && conclusionSummary
        ? synthesizeFollowUpMessage({
            createdAt:
              sideChat.latest_message?.created_at ?? sideChat.updated_at,
            helperName,
            id: evidenceMessageId,
            roomId: sideChat.id,
            summary: conclusionSummary,
            tenantId,
          })
        : undefined);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(evidenceMessageId && followUpMessage),
      hasTargetRoom: Boolean(sideChat.id),
      isArchived: roomArchived || Boolean(sideChat.archived_at),
      isOffline,
    });

    const externalLink = boundWorkItem
      ? firstSafeExternalLink(boundWorkItem)
      : undefined;

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        ...(externalLink
          ? {
              externalLabel: externalLink.label,
              externalUrl: externalLink.url,
            }
          : {}),
        href: evidenceMessageId
          ? messageLink(roomChatPath(tenantId, sideChat.id), evidenceMessageId)
          : roomChatPath(tenantId, sideChat.id),
        message: followUpMessage,
        messageId: evidenceMessageId,
        roomId: sideChat.id,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `side-chat:${sideChat.id}`,
      sourceKind: "side_chat",
      sourceState: availability.sourceState,
      status,
      updatedAt:
        sideChat.latest_message?.created_at ??
        sideChat.updated_at ??
        sideChat.created_at,
    });
  }

  // 2. Project authorized delegated Work Items.
  for (const wi of input.workItems ?? []) {
    if (!wi?.id || representedWorkItemIds.has(wi.id)) continue;
    if (wi.tenant_id && wi.tenant_id !== tenantId) continue;
    if (
      scopeMode === "room" &&
      wi.origin_room_id !== roomId &&
      wi.work_room_id !== roomId
    ) {
      continue;
    }
    representedWorkItemIds.add(wi.id);

    const workRoomId = wi.work_room_id || wi.origin_room_id;
    const runningTask = runningTaskByWorkItemId.get(wi.id);
    const hasPendingDecision = Boolean(
      input.pendingDecisionWorkItemIds?.has(wi.id),
    );
    const status = classifyWorkItemStatus(wi, runningTask, hasPendingDecision);

    const primaryAssignee = Array.isArray(wi.assignees)
      ? wi.assignees.find((a) => a?.actor?.display_name)?.actor
      : undefined;
    const helperName =
      sanitizeVerificationText(
        primaryAssignee?.display_name || wi.title || "Helper",
        {
          firstLineOnly: true,
          maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
        },
      ) || "Helper";
    const checkedScope =
      sanitizeVerificationText(wi.title || wi.goal_title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;

    const cachedTargetMessages = workRoomId
      ? resolveCachedMessageList(input.cachedMessagesByRoomId?.get(workRoomId))
      : [];
    const latestTargetAgentMsg = [...cachedTargetMessages]
      .reverse()
      .find((msg) => isSubstantiveMessage(msg) && msg.author?.kind === "agent");

    const rawConclusion =
      latestTargetAgentMsg?.raw_message ||
      runningTask?.latest_summary ||
      wi.wait_reason ||
      wi.description ||
      "";
    const conclusionSummary = sanitizeVerificationText(rawConclusion, {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });

    // An origin message belongs to its origin Room, even when the assignee
    // works elsewhere. Keep navigation and draft staging on the same pair.
    const source =
      latestTargetAgentMsg ??
      (wi.origin_room_id && wi.origin_message_id
        ? { room_id: wi.origin_room_id, id: wi.origin_message_id }
        : undefined);
    const targetRoomId = source?.room_id ?? workRoomId ?? "";
    const evidenceMessageId = source?.id;
    const followUpMessage =
      latestTargetAgentMsg ??
      (targetRoomId && evidenceMessageId
        ? synthesizeFollowUpMessage({
            authorId: primaryAssignee?.id,
            createdAt: wi.updated_at || wi.created_at,
            helperName,
            id: evidenceMessageId,
            roomId: targetRoomId,
            summary: conclusionSummary || checkedScope,
            tenantId,
          })
        : undefined);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(evidenceMessageId && followUpMessage),
      hasTargetRoom: Boolean(targetRoomId),
      isArchived: roomArchived || Boolean(wi.archived_at),
      isOffline,
    });

    const externalLink = firstSafeExternalLink(wi);

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        ...(externalLink
          ? {
              externalLabel: externalLink.label,
              externalUrl: externalLink.url,
            }
          : {}),
        href: targetRoomId
          ? evidenceMessageId
            ? messageLink(
                roomChatPath(tenantId, targetRoomId),
                evidenceMessageId,
              )
            : roomChatPath(tenantId, targetRoomId)
          : undefined,
        message: followUpMessage,
        messageId: evidenceMessageId,
        roomId: targetRoomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `work-item:${wi.id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status,
      updatedAt: wi.updated_at || wi.created_at,
    });
  }

  // 3. Project standalone delegated running tasks not already represented by a work item.
  for (const task of input.runningTasks ?? []) {
    if (!task?.task_id) continue;
    if (task.work_item_id && representedWorkItemIds.has(task.work_item_id)) {
      continue;
    }
    if (scopeMode === "room" && task.origin_room_id !== roomId) continue;

    const targetRoomId = task.origin_room_id || "";
    const helperName =
      sanitizeVerificationText(task.title || "Helper task", {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || "Helper task";
    const checkedScope =
      sanitizeVerificationText(task.title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;
    const conclusionSummary = sanitizeVerificationText(
      task.latest_summary || "",
      { maxCodePoints: MAX_CONCLUSION_CODE_POINTS },
    );
    const status: VerificationStatus =
      task.status === "waiting_for_approval" ? "diverged" : "in_progress";

    const cachedTargetMessages = targetRoomId
      ? resolveCachedMessageList(
          input.cachedMessagesByRoomId?.get(targetRoomId),
        )
      : [];
    const latestMsg = [...cachedTargetMessages]
      .reverse()
      .find(isSubstantiveMessage);

    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(latestMsg),
      hasTargetRoom: Boolean(targetRoomId),
      isArchived: roomArchived,
      isOffline,
    });

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        href: targetRoomId
          ? latestMsg
            ? messageLink(roomChatPath(tenantId, targetRoomId), latestMsg.id)
            : roomChatPath(tenantId, targetRoomId)
          : undefined,
        message: latestMsg,
        messageId: latestMsg?.id,
        roomId: targetRoomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `task:${task.task_id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status,
      updatedAt: task.started_at,
    });
  }

  // 4. Project room-level background tasks not already represented by work items.
  for (const bg of input.backgroundTasks ?? []) {
    if (!bg?.id || representedWorkItemIds.has(bg.id)) continue;
    const helperName =
      sanitizeVerificationText(bg.title || "Background task", {
        firstLineOnly: true,
        maxCodePoints: MAX_HELPER_NAME_CODE_POINTS,
      }) || "Background task";
    const checkedScope =
      sanitizeVerificationText(bg.title || helperName, {
        firstLineOnly: true,
        maxCodePoints: MAX_SCOPE_CODE_POINTS,
      }) || helperName;
    const conclusionSummary = sanitizeVerificationText(bg.requirement || "", {
      maxCodePoints: MAX_CONCLUSION_CODE_POINTS,
    });
    const cachedMsgs = resolveCachedMessageList(
      input.cachedMessagesByRoomId?.get(roomId),
    );
    const latestMsg = [...cachedMsgs].reverse().find(isSubstantiveMessage);
    const availability = resolveAvailability({
      canCompose,
      hasEvidenceMessage: Boolean(latestMsg),
      hasTargetRoom: Boolean(roomId),
      isArchived: roomArchived,
      isOffline,
    });

    items.push({
      canFollowUp: availability.canFollowUp,
      checkedScope,
      conclusionSummary,
      evidenceAnchor: {
        excerpt: conclusionSummary
          ? truncateCodePoints(
              conclusionSummary,
              MAX_EVIDENCE_EXCERPT_CODE_POINTS,
            )
          : undefined,
        href: latestMsg
          ? messageLink(roomChatPath(tenantId, roomId), latestMsg.id)
          : roomChatPath(tenantId, roomId),
        message: latestMsg,
        messageId: latestMsg?.id,
        roomId,
      },
      ...(availability.followUpDisabledReason
        ? { followUpDisabledReason: availability.followUpDisabledReason }
        : {}),
      helperName,
      id: `bg:${bg.id}`,
      sourceKind: "delegated_task",
      sourceState: availability.sourceState,
      status: "in_progress",
      updatedAt: bg.created_at,
    });
  }

  // Sort deterministically: diverged -> gap -> in_progress -> verified, then newest first.
  const statusRank: Record<VerificationStatus, number> = {
    diverged: 0,
    gap: 1,
    in_progress: 2,
    verified: 3,
  };
  items.sort((left, right) => {
    const rankDiff = statusRank[left.status] - statusRank[right.status];
    if (rankDiff !== 0) return rankDiff;
    return timestampMs(right.updatedAt) - timestampMs(left.updatedAt);
  });

  const counts: VerificationRollupCounts = {
    consensus: items.filter((item) => item.status === "verified").length,
    divergence: items.filter((item) => item.status === "diverged").length,
    gap: items.filter((item) => item.status === "gap").length,
    inProgress: items.filter((item) => item.status === "in_progress").length,
    total: items.length,
  };

  return {
    counts,
    items,
    scopeKey,
    shouldRender: items.length >= MIN_VERIFICATION_ROLLUP_ITEMS,
  };
}
