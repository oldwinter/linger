import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { useEffectiveDecisionCard } from "../card-lifecycle";
import {
  knownRoomMessageCard,
  type DecisionMessageCard,
} from "../room-message-card-contract";
import { approvalUxMessages as m } from "./approval-ux.messages";
import { isPendingDecidableApprovalCard } from "./approval-ux-card-context";
import {
  getActiveApprovalCard,
  isApprovalCardInViewport,
  isRoomKeyboardShortcutsEligible,
  makeApprovalUxScopeKey,
  subscribeApprovalUxScope,
  type RegisteredApprovalCard,
} from "./approval-ux-store";

const MAX_TIMEOUT_MS = 2_147_483_647;
const PRIMARY_COMMAND_KEYS = [
  "command",
  "cmd",
  "path",
  "url",
  "query",
] as const;

export interface DockedApprovalCandidate {
  readonly card: DecisionMessageCard;
  readonly decisionKey: string;
  readonly message: TeamHubMessage;
}

export interface DockedApprovalSummary {
  readonly commandPreview?: string;
  readonly detailText?: string;
  readonly diffText?: string;
  readonly rationale?: string;
  readonly subtitle?: string;
  readonly title: string;
  readonly toolName?: string;
}

function formatStructuredInput(rawInput: string | undefined): {
  readonly detailText?: string;
  readonly preview?: string;
} {
  if (!rawInput) return {};
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed === "{}") return {};

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const entries = Object.entries(record).filter(
        ([, value]) => value !== undefined && value !== null && value !== "",
      );
      let primaryValue: string | undefined;
      for (const key of PRIMARY_COMMAND_KEYS) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) {
          primaryValue = value.trim();
          break;
        }
      }
      if (primaryValue && entries.length === 1) {
        return { detailText: primaryValue, preview: primaryValue };
      }
      const formattedLines = entries.map(([key, value]) =>
        typeof value === "string"
          ? `${key}: ${value}`
          : `${key}: ${JSON.stringify(value)}`,
      );
      const detailText =
        formattedLines.length > 0 ? formattedLines.join("\n") : trimmed;
      return {
        detailText,
        preview: primaryValue ?? formattedLines[0] ?? trimmed,
      };
    }
  } catch {
    // Non-JSON payload: display verbatim below.
  }
  return { detailText: trimmed, preview: trimmed };
}

/**
 * Extracts localized header and expandable structured payload details for any
 * actionable pending approval card kind.
 */
export function extractDockedApprovalSummary(
  card: DecisionMessageCard,
  t: Translate,
): DockedApprovalSummary {
  switch (card.kind) {
    case "runtime_permission": {
      const perm = card.runtime_permission;
      const parsedInput = formatStructuredInput(perm?.input);
      const scriptBody = perm?.script?.body?.trim();
      const pageUrl = perm?.page?.url?.trim();
      const commandPreview = scriptBody || parsedInput.preview || pageUrl;
      const detailText = scriptBody || parsedInput.detailText || pageUrl;
      return {
        commandPreview,
        detailText,
        diffText: perm?.patch?.trim() || undefined,
        rationale: perm?.rationale?.trim() || undefined,
        subtitle: perm?.tool?.trim() || undefined,
        title:
          perm?.title?.trim() || card.title || t(m.dockedFallbackApprovalTitle),
        toolName: perm?.tool?.trim() || undefined,
      };
    }
    case "cli_action_confirmation": {
      const cli = card.cli_action_confirmation;
      const diffText = cli?.frozen_diff?.length
        ? cli.frozen_diff
            .map((entry) => {
              const header = entry.field ? `--- ${entry.field}` : "";
              const body = [
                entry.before ? `- ${entry.before}` : "",
                entry.after ? `+ ${entry.after}` : "",
              ]
                .filter(Boolean)
                .join("\n");
              return [header, body].filter(Boolean).join("\n");
            })
            .filter(Boolean)
            .join("\n\n")
        : undefined;
      return {
        commandPreview: cli?.command_preview?.trim() || undefined,
        detailText: cli?.command_preview?.trim() || undefined,
        diffText,
        rationale: cli?.agent_rationale?.trim() || undefined,
        subtitle: cli?.domain?.trim() || undefined,
        title: card.title || t(m.dockedFallbackActionConfirmationTitle),
        toolName: cli?.domain?.trim() || undefined,
      };
    }
    case "connector_write": {
      const write = card.connector_write;
      const fieldsText = write?.fields?.length
        ? write.fields
            .filter((field) => field && (field.label || field.value))
            .map((field) => `${field.label}: ${field.value}`)
            .join("\n")
        : undefined;
      const msg = write?.message;
      const messageSummary =
        msg && typeof msg === "object"
          ? [
              msg.subject
                ? t(m.dockedMessageSubject, { subject: msg.subject })
                : "",
              Array.isArray(msg.to) && msg.to.length
                ? t(m.dockedMessageTo, { recipients: msg.to.join(", ") })
                : "",
              typeof msg.body === "string" && msg.body.trim()
                ? msg.body.trim()
                : "",
            ]
              .filter(Boolean)
              .join("\n")
          : undefined;
      const parsedInput = formatStructuredInput(write?.input);
      const preview =
        msg?.subject?.trim() ||
        write?.account?.trim() ||
        fieldsText?.split("\n")[0] ||
        parsedInput.preview;
      return {
        commandPreview: preview || undefined,
        detailText: messageSummary || fieldsText || parsedInput.detailText,
        rationale: write?.account?.trim() || undefined,
        subtitle: write?.app?.trim() || undefined,
        title:
          write?.title?.trim() ||
          card.title ||
          t(m.dockedFallbackConnectorActionTitle),
        toolName: write?.app?.trim() || undefined,
      };
    }
    case "external_access_request": {
      const ext = card.external_access_request;
      return {
        commandPreview: ext?.message_preview?.trim() || undefined,
        detailText:
          ext?.message_preview?.trim() || ext?.prompt?.trim() || undefined,
        rationale: ext?.prompt?.trim() || undefined,
        subtitle: ext?.workspace_name?.trim() || ext?.provider || undefined,
        title: card.title || t(m.dockedFallbackExternalAccessTitle),
        toolName: ext?.provider || undefined,
      };
    }
    case "agent_change": {
      const change = card.agent_change;
      const detailLines = change?.changes?.length
        ? change.changes
            .map(
              (entry) => `${entry.field}: ${entry.after ?? entry.before ?? ""}`,
            )
            .join("\n")
        : undefined;
      return {
        detailText: detailLines,
        subtitle: change?.agent_name?.trim() || undefined,
        title: card.title || t(m.dockedFallbackAgentUpdateTitle),
      };
    }
    case "room_creation": {
      const creation = card.room_creation;
      return {
        detailText: creation?.description?.trim() || undefined,
        subtitle: creation?.name?.trim() || undefined,
        title: card.title || t(m.dockedFallbackCreateRoomTitle),
      };
    }
    default:
      return {
        title: card.title || t(m.dockedFallbackApprovalTitle),
      };
  }
}

/**
 * Pure selector activating ONLY when strictly one actionable pending approval
 * card exists in the room for the current user. Returns `null` when zero or
 * multiple pending approval cards compete so users are never prompted for the
 * wrong request.
 */
export function selectSinglePendingApprovalCard(input: {
  readonly currentActorId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly now?: number;
  readonly workspaceAgentIds: ReadonlySet<string>;
}): DockedApprovalCandidate | null {
  const now = input.now ?? Date.now();
  let single: DockedApprovalCandidate | null = null;

  for (const message of input.messages) {
    if (!message?.card) continue;
    const card = knownRoomMessageCard(message.card);
    if (!card) continue;
    const roomMemberDecisionAllowed =
      message.author.kind === "agent" &&
      input.workspaceAgentIds.has(message.author.id);
    if (
      !isPendingDecidableApprovalCard(
        card,
        input.currentActorId,
        roomMemberDecisionAllowed,
        now,
      )
    ) {
      continue;
    }
    if (single !== null) {
      // Multiple actionable pending approvals exist: keep inline cards in charge.
      return null;
    }
    single = {
      card,
      decisionKey: `${card.decision_id}:${card.version}`,
      message,
    };
  }

  return single;
}

export interface UseDockedApprovalCardResult {
  readonly active: boolean;
  readonly candidate: DockedApprovalCandidate | null;
  readonly dismiss: () => void;
  readonly keyboardEligible: boolean;
  readonly registeredCard: RegisteredApprovalCard | null;
  readonly scopeKey: string;
}

/**
 * Activates the docked porcelain approval card above the composer strictly when
 * a single actionable pending approval exists in the room, the reader is at the
 * bottom of the thread, the inline card is scrolled out of view, and the reader
 * has not dismissed this decision version.
 */
export function useDockedApprovalCard({
  atBottom,
  currentActorId,
  messages,
  now,
  roomId,
  tenantId,
  workspaceAgentIds,
}: {
  readonly atBottom: boolean;
  readonly currentActorId?: string;
  readonly messages: readonly TeamHubMessage[];
  readonly now?: number;
  readonly roomId: string;
  readonly tenantId: string;
  readonly workspaceAgentIds: ReadonlySet<string>;
}): UseDockedApprovalCardResult {
  const scopeKey = useMemo(
    () => makeApprovalUxScopeKey(tenantId, roomId),
    [roomId, tenantId],
  );
  const [expiryTick, setExpiryTick] = useState(0);
  const effectiveNow = now ?? (expiryTick >= 0 ? Date.now() : Date.now());

  const rawCandidate = useMemo(
    () =>
      selectSinglePendingApprovalCard({
        currentActorId,
        messages,
        now: effectiveNow,
        workspaceAgentIds,
      }),
    [currentActorId, effectiveNow, messages, workspaceAgentIds],
  );

  // Schedule a single wake-up when the active pending card's `expires_at`
  // arrives so expired approvals automatically leave the dock without waiting
  // for another room event.
  const expiresAt = rawCandidate?.card.expires_at;
  useEffect(() => {
    if (now !== undefined || !expiresAt || typeof window === "undefined") {
      return;
    }
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const delayMs = expiresMs - Date.now();
    if (delayMs <= 0 || delayMs > MAX_TIMEOUT_MS) return;
    const timer = window.setTimeout(() => {
      setExpiryTick((value) => value + 1);
    }, delayMs + 16);
    return () => window.clearTimeout(timer);
  }, [expiresAt, now]);

  // Sync with optimistic local decision settlement so approving/denying removes
  // the docked card on the same tick before the server round-trip finishes.
  const { card: effectiveCard } = useEffectiveDecisionCard(rawCandidate?.card);
  const candidate = useMemo<DockedApprovalCandidate | null>(() => {
    if (!rawCandidate || !effectiveCard) return null;
    if (effectiveCard.status !== "pending") return null;
    return {
      card: effectiveCard,
      decisionKey: `${effectiveCard.decision_id}:${effectiveCard.version}`,
      message: rawCandidate.message,
    };
  }, [effectiveCard, rawCandidate]);

  const [dismissed, setDismissed] = useState<{
    readonly decisionKey: string;
    readonly scopeKey: string;
  } | null>(null);

  useEffect(() => {
    if (!dismissed) return;
    if (
      dismissed.scopeKey !== scopeKey ||
      !candidate ||
      dismissed.decisionKey !== candidate.decisionKey
    ) {
      setDismissed(null);
    }
  }, [candidate, dismissed, scopeKey]);

  const subscribe = useCallback(
    (listener: () => void) => subscribeApprovalUxScope(scopeKey, listener),
    [scopeKey],
  );
  const getRegisteredSnapshot = useCallback(
    () => getActiveApprovalCard(scopeKey),
    [scopeKey],
  );
  const getKeyboardSnapshot = useCallback(
    () => isRoomKeyboardShortcutsEligible(scopeKey),
    [scopeKey],
  );

  const candidateDecisionId = candidate?.card.decision_id;
  const getInlineVisibleSnapshot = useCallback(
    () =>
      candidateDecisionId
        ? isApprovalCardInViewport(scopeKey, candidateDecisionId)
        : false,
    [candidateDecisionId, scopeKey],
  );
  const inlineVisible = useSyncExternalStore(
    subscribe,
    getInlineVisibleSnapshot,
    getInlineVisibleSnapshot,
  );
  const registeredCard = useSyncExternalStore(
    subscribe,
    getRegisteredSnapshot,
    getRegisteredSnapshot,
  );
  const keyboardEligible = useSyncExternalStore(
    subscribe,
    getKeyboardSnapshot,
    getKeyboardSnapshot,
  );

  const isDismissed = Boolean(
    dismissed &&
    candidate &&
    dismissed.scopeKey === scopeKey &&
    dismissed.decisionKey === candidate.decisionKey,
  );

  const dismiss = useCallback(() => {
    if (!candidate) return;
    setDismissed({ decisionKey: candidate.decisionKey, scopeKey });
  }, [candidate, scopeKey]);

  const active =
    Boolean(candidate) && atBottom && !inlineVisible && !isDismissed;

  return {
    active,
    candidate,
    dismiss,
    keyboardEligible,
    registeredCard,
    scopeKey,
  };
}
