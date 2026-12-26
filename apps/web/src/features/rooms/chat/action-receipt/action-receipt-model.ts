import { connectedAppDisplayName } from "../../cards/connected-app-names";
import type { Translate } from "@/i18n/language";
import {
  distinctSamples,
  hasEstimatedBytes,
  offDevice,
  stoppedBeforeSend,
} from "@/features/system-monitor/network-activity-scope";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { actionReceiptMessages } from "./action-receipt.messages";
import type { ActionReceiptVisibility } from "./action-receipt-preference";
import {
  MAX_OUTBOUND_TARGETS,
  type ActionReceiptExternalAppAction,
  type ActionReceiptReadItem,
  type ActionReceiptReadKind,
  type ActionReceiptUntouchedKind,
  type ActionReceiptWriteItem,
  type ActionReceiptWriteKind,
  type MessageActionReceipt,
} from "./action-receipt-store";

const MAX_SAMPLES_PER_BUCKET = 3;
const CARD_WINDOW_LEAD_MS = 2_000;
const CARD_WINDOW_TRAIL_MS = 5_000;
const FALLBACK_MESSAGE_TRAIL_MS = 15_000;

const READ_KIND_ORDER: readonly ActionReceiptReadKind[] = [
  "files",
  "search",
  "web",
  "messages",
  "tools",
];

const WRITE_KIND_ORDER: readonly ActionReceiptWriteKind[] = [
  "files",
  "messages",
  "commands",
  "images",
  "delegations",
];

/** Formats an outbound/inbound byte count for human-readable action receipts. */
export function formatReceiptBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatActionReceiptVisibilityLabel(
  visibility: ActionReceiptVisibility,
  t: Translate,
  short = false,
): string {
  switch (visibility) {
    case "always":
      return t(
        short
          ? actionReceiptMessages.visibilityAlwaysShort
          : actionReceiptMessages.visibilityAlways,
      );
    case "egress_only":
      return t(
        short
          ? actionReceiptMessages.visibilityEgressOnlyShort
          : actionReceiptMessages.visibilityEgressOnly,
      );
    case "hidden":
      return t(actionReceiptMessages.visibilityHidden);
    default: {
      const _exhaustive: never = visibility;
      return _exhaustive;
    }
  }
}

export interface DeriveRoomActionReceiptsInput {
  readonly roomId: string;
  readonly messages: readonly TeamHubMessage[];
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly networkEvents: readonly ActivityEvent[];
  /** Whether local Network Activity observation is active for this session. */
  readonly networkObserved: boolean;
}

interface ActivityRecord {
  readonly id: string;
  readonly kind: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.started" }
  >["kind"];
  readonly title: string;
  outcome?: Extract<
    TeamHubRuntimePresentationEventRecord["event"],
    { type: "activity.finished" }
  >["outcome"];
}

function normalizeSampleLabel(value: string | undefined): string {
  return value ? value.trim().replace(/\s+/gu, " ") : "";
}

interface SampleBucket {
  count: number;
  samples: string[];
  sampleCounts: Map<string, number>;
}

function recordBucketSample(
  bucket: SampleBucket,
  value: string | undefined,
): void {
  const normalized = normalizeSampleLabel(value);
  if (!normalized) return;
  const existing = bucket.sampleCounts.get(normalized);
  if (existing !== undefined) {
    bucket.sampleCounts.set(normalized, existing + 1);
    return;
  }
  if (bucket.samples.length < MAX_SAMPLES_PER_BUCKET) {
    bucket.samples.push(normalized);
    bucket.sampleCounts.set(normalized, 1);
  }
}

function finalizeBucketSamples(bucket: SampleBucket): {
  readonly samples: readonly string[];
  readonly sampleCounts?: Readonly<Record<string, number>>;
} {
  let hasRepeated = false;
  for (const label of bucket.samples) {
    if ((bucket.sampleCounts.get(label) ?? 1) > 1) {
      hasRepeated = true;
      break;
    }
  }
  if (!hasRepeated) {
    return { samples: bucket.samples };
  }
  const counts: Record<string, number> = {};
  for (const label of bucket.samples) {
    counts[label] = bucket.sampleCounts.get(label) ?? 1;
  }
  return { sampleCounts: counts, samples: bucket.samples };
}

/**
 * Deduplicates and folds repeated tool/file sample labels across receipt
 * buckets in first-seen order (e.g. `exec_command` repeated across `command`
 * and `message` buckets becomes `exec_command ×2` or `exec_command ×3`).
 */
export function collapseReceiptSamples(
  items: readonly {
    readonly samples: readonly string[];
    readonly sampleCounts?: Readonly<Record<string, number>>;
  }[],
  limit = MAX_SAMPLES_PER_BUCKET,
): string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const seenInItem = new Set<string>();
    for (const raw of item.samples) {
      const label = normalizeSampleLabel(raw);
      if (!label) continue;
      if (
        item.sampleCounts &&
        Object.prototype.hasOwnProperty.call(item.sampleCounts, label)
      ) {
        if (seenInItem.has(label)) continue;
        seenInItem.add(label);
        const weight = Math.max(1, Math.floor(item.sampleCounts[label] ?? 1));
        counts.set(label, (counts.get(label) ?? 0) + weight);
      } else {
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
  }
  const collapsed: string[] = [];
  for (const [label, count] of counts.entries()) {
    if (collapsed.length >= limit) break;
    collapsed.push(count > 1 ? `${label} ×${count}` : label);
  }
  return collapsed;
}

function isAgentReplyMessage(message: TeamHubMessage): boolean {
  return (
    message.author.kind === "agent" &&
    message.message_kind === "conversation" &&
    !message.card
  );
}

/**
 * Pure, deterministic aggregator that binds structured runtime activity kinds,
 * settled decision cards, and Network Activity bytes onto completed Agent
 * messages. Classification relies exclusively on structured enum fields.
 */
export function deriveRoomActionReceipts(
  input: DeriveRoomActionReceiptsInput,
): readonly MessageActionReceipt[] {
  const {
    messages,
    networkEvents,
    networkObserved,
    roomId,
    runStatuses,
    runtimePresentationEventsByRunStatusId,
  } = input;

  if (runStatuses.length === 0 || messages.length === 0) {
    return [];
  }

  const replyMessagesById = new Map<string, TeamHubMessage>();
  const agentReplyMessages: TeamHubMessage[] = [];
  const settledDecisionCards: TeamHubMessage[] = [];

  for (const message of messages) {
    if (isAgentReplyMessage(message)) {
      replyMessagesById.set(message.id, message);
      agentReplyMessages.push(message);
    } else if (
      message.card?.intent === "decision_requested" &&
      (message.card.status === "succeeded" ||
        message.card.status === "consumed")
    ) {
      settledDecisionCards.push(message);
    }
  }

  const receipts: MessageActionReceipt[] = [];
  const claimedMessageIds = new Set<string>();

  for (const runStatus of runStatuses) {
    if (isRunWorking(runStatus)) continue;
    const records = runtimePresentationEventsByRunStatusId[runStatus.id] ?? [];

    const activities = new Map<string, ActivityRecord>();
    let targetMessageId: string | undefined;

    for (const record of records) {
      const event = record.event;
      if (event.type === "activity.started") {
        activities.set(event.activity_id, {
          id: event.activity_id,
          // A replay of a start cannot erase an observed finish.
          outcome: activities.get(event.activity_id)?.outcome,
          kind: event.kind,
          title: event.title,
        });
      } else if (event.type === "activity.finished") {
        const existing = activities.get(event.activity_id);
        if (existing) {
          existing.outcome = event.outcome;
        }
      }
      if (record.message_id && replyMessagesById.has(record.message_id)) {
        targetMessageId = record.message_id;
      }
    }

    const runStartMs = Date.parse(runStatus.created_at);
    const runEndMs = Date.parse(runStatus.finished_at ?? runStatus.updated_at);

    if (
      !targetMessageId &&
      Number.isFinite(runStartMs) &&
      Number.isFinite(runEndMs)
    ) {
      for (let i = agentReplyMessages.length - 1; i >= 0; i -= 1) {
        const candidate = agentReplyMessages[i]!;
        if (candidate.author.id !== runStatus.agent.id) continue;
        if (claimedMessageIds.has(candidate.id)) continue;
        const createdMs = Date.parse(candidate.created_at);
        if (
          Number.isFinite(createdMs) &&
          createdMs >= runStartMs &&
          createdMs <= runEndMs + FALLBACK_MESSAGE_TRAIL_MS
        ) {
          targetMessageId = candidate.id;
          break;
        }
      }
    }

    if (!targetMessageId) continue;
    const targetMessage = replyMessagesById.get(targetMessageId);
    if (!targetMessage) continue;
    claimedMessageIds.add(targetMessageId);

    const readBuckets = new Map<ActionReceiptReadKind, SampleBucket>();
    const writeBuckets = new Map<ActionReceiptWriteKind, SampleBucket>();
    let totalSteps = 0;
    let hasCrossBoundaryOrSideEffect = false;

    const bumpRead = (kind: ActionReceiptReadKind, title: string) => {
      const entry = readBuckets.get(kind) ?? {
        count: 0,
        sampleCounts: new Map<string, number>(),
        samples: [],
      };
      entry.count += 1;
      recordBucketSample(entry, title);
      readBuckets.set(kind, entry);
      totalSteps += 1;
    };

    const bumpWrite = (kind: ActionReceiptWriteKind, title: string) => {
      const entry = writeBuckets.get(kind) ?? {
        count: 0,
        sampleCounts: new Map<string, number>(),
        samples: [],
      };
      entry.count += 1;
      recordBucketSample(entry, title);
      writeBuckets.set(kind, entry);
      totalSteps += 1;
      hasCrossBoundaryOrSideEffect = true;
    };

    const incomplete = new Map<string, SampleBucket>();
    for (const activity of activities.values()) {
      if (activity.outcome === "canceled") continue;
      switch (activity.kind) {
        case "read":
          bumpRead("files", activity.title);
          break;
        case "search":
          bumpRead("search", activity.title);
          hasCrossBoundaryOrSideEffect = true;
          break;
        case "browse":
          bumpRead("web", activity.title);
          hasCrossBoundaryOrSideEffect = true;
          break;
        case "message_read":
          bumpRead("messages", activity.title);
          break;
        case "tool":
          bumpRead("tools", activity.title);
          break;
        case "file_change":
          bumpWrite("files", activity.title);
          break;
        case "message":
          bumpWrite("messages", activity.title);
          break;
        case "command":
          bumpWrite("commands", activity.title);
          break;
        case "image":
          bumpWrite("images", activity.title);
          break;
        case "delegation":
          bumpWrite("delegations", activity.title);
          break;
        case "response":
        case "interaction":
        case "recovery":
        case "review":
          // Internal runtime phases do not represent external data reads or writes.
          continue;
      }
      if (activity.outcome !== "succeeded") {
        const status = activity.outcome ?? "unconfirmed";
        const bucket = incomplete.get(status) ?? {
          count: 0,
          samples: [],
          sampleCounts: new Map<string, number>(),
        };
        bucket.count += 1;
        recordBucketSample(bucket, activity.title);
        incomplete.set(status, bucket);
      }
    }
    const incompleteSteps = (
      ["failed", "declined", "unconfirmed"] as const
    ).flatMap((status) => {
      const entry = incomplete.get(status);
      return entry
        ? [{ status, count: entry.count, samples: entry.samples }]
        : [];
    });

    // Correlate settled decision cards executed during this run's window.
    const externalAppBuckets = new Map<
      string,
      SampleBucket & { appName: string }
    >();
    let sentExternalMessage = writeBuckets.has("messages");
    let ranSystemCommand = writeBuckets.has("commands");
    const targetCreatedMs = Date.parse(targetMessage.created_at);

    if (Number.isFinite(runStartMs) && Number.isFinite(targetCreatedMs)) {
      for (const cardMessage of settledDecisionCards) {
        const card = cardMessage.card;
        if (!card || card.intent !== "decision_requested") continue;
        if (card.requester?.id && card.requester.id !== runStatus.agent.id) {
          continue;
        }
        const cardTimeMs = Date.parse(
          card.decided_at ?? cardMessage.created_at,
        );
        if (
          !Number.isFinite(cardTimeMs) ||
          cardTimeMs < runStartMs - CARD_WINDOW_LEAD_MS ||
          cardTimeMs > targetCreatedMs + CARD_WINDOW_TRAIL_MS
        ) {
          continue;
        }

        if (card.kind === "connector_write" && card.connector_write) {
          const appKey = card.connector_write.app || "connector";
          const appName = connectedAppDisplayName(appKey);
          const entry = externalAppBuckets.get(appKey) ?? {
            appName,
            count: 0,
            sampleCounts: new Map<string, number>(),
            samples: [],
          };
          entry.count += 1;
          recordBucketSample(entry, card.connector_write.title || card.title);
          externalAppBuckets.set(appKey, entry);
          totalSteps += 1;
          hasCrossBoundaryOrSideEffect = true;
          if (card.connector_write.kind === "message") {
            sentExternalMessage = true;
          }
        } else if (card.kind === "cli_action_confirmation") {
          bumpWrite("commands", card.title);
          ranSystemCommand = true;
        }
      }
    }

    // Correlate Network Activity off-device traffic for this (room, turn).
    let outboundSum = 0;
    let inboundSum = 0;
    let outboundEstimated = false;
    let matchedTurnNetwork = false;
    let observedLocal = false;
    let unknownDestination = false;
    let proxy: MessageActionReceipt["proxy"];
    // One host can appear in separate connection, send and receive samples.
    const sentByHost = new Map<string, boolean>();
    const selection = { room: roomId, turn: runStatus.run_id };

    for (const event of distinctSamples(networkEvents, selection)) {
      if (!offDevice(event)) {
        if (stoppedBeforeSend(event) || event.boundary === "local") {
          observedLocal = true;
        } else if (event.boundary === "proxy") {
          proxy = {
            sent: (proxy?.sent ?? 0) + Math.max(0, event.sent),
            estimated: Boolean(proxy?.estimated || hasEstimatedBytes(event)),
          };
        } else {
          unknownDestination = true;
        }
        continue;
      }
      matchedTurnNetwork = true;
      outboundSum += Math.max(0, event.sent);
      inboundSum += Math.max(0, event.received);
      outboundEstimated ||= hasEstimatedBytes(event);
      const host = event.target?.trim();
      if (
        host &&
        host !== "…" &&
        (sentByHost.size < MAX_OUTBOUND_TARGETS || sentByHost.has(host))
      ) {
        sentByHost.set(host, event.sent > 0 || sentByHost.get(host) === true);
      }
    }

    // An active monitor with no samples for this turn cannot establish zero.
    const measured =
      networkObserved &&
      (matchedTurnNetwork || observedLocal) &&
      !unknownDestination &&
      !proxy;
    const outboundBytes = outboundSum > 0 || measured ? outboundSum : null;
    const inboundBytes = matchedTurnNetwork || measured ? inboundSum : null;

    // Suppress receipt on trivial conversational turns with no multi-step tool
    // work or external boundary crossing.
    const shouldDisplay =
      totalSteps >= 2 ||
      externalAppBuckets.size > 0 ||
      hasCrossBoundaryOrSideEffect ||
      (totalSteps >= 1 && (matchedTurnNetwork || proxy || unknownDestination));
    if (!shouldDisplay) continue;

    const readItems: ActionReceiptReadItem[] = [];
    for (const kind of READ_KIND_ORDER) {
      const entry = readBuckets.get(kind);
      if (entry && entry.count > 0) {
        readItems.push({
          kind,
          count: entry.count,
          ...finalizeBucketSamples(entry),
        });
      }
    }

    const writeItems: ActionReceiptWriteItem[] = [];
    for (const kind of WRITE_KIND_ORDER) {
      const entry = writeBuckets.get(kind);
      if (entry && entry.count > 0) {
        writeItems.push({
          kind,
          count: entry.count,
          ...finalizeBucketSamples(entry),
        });
      }
    }

    const externalAppActions: ActionReceiptExternalAppAction[] = [];
    for (const [appKey, entry] of externalAppBuckets.entries()) {
      externalAppActions.push({
        appKey,
        appName: entry.appName,
        count: entry.count,
        ...finalizeBucketSamples(entry),
      });
    }

    const untouched: ActionReceiptUntouchedKind[] = [];
    if (!writeBuckets.has("files")) untouched.push("local_files");
    if (!sentExternalMessage) untouched.push("external_messages");
    if (!ranSystemCommand) untouched.push("system_commands");
    if (
      outboundBytes === 0 &&
      !matchedTurnNetwork &&
      !externalAppActions.length
    ) {
      untouched.push("off_device");
    }

    const outboundTargets = [...sentByHost.keys()];
    receipts.push({
      externalAppActions,
      inboundBytes,
      ...(incompleteSteps.length ? { incompleteSteps } : {}),
      messageId: targetMessageId,
      outboundBytes,
      outboundEstimated,
      outboundTargets,
      sentTargets: outboundTargets.filter((host) => sentByHost.get(host)),
      proxy,
      unknownDestination,
      readItems,
      roomId,
      runId: runStatus.run_id,
      ...(targetMessage.author.id === runStatus.agent.id &&
      targetMessage.author.tenant_id === targetMessage.tenant_id
        ? {
            runtimeActor: {
              id: runStatus.agent.id,
              tenantId: targetMessage.tenant_id,
            },
          }
        : {}),
      totalSteps,
      untouched,
      writeItems,
    });
  }

  return receipts;
}
