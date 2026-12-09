import {
  Cancel01Icon,
  Clock01Icon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useState } from "react";

import {
  CloudEscalationPrivacyReviewPanel,
  formatCloudPartnerName,
  type CloudEscalationPrivacyPanelData,
} from "@/features/local-jury/cloud-escalation-privacy-panel";
import { localJuryMessages as m } from "@/features/local-jury/local-jury.messages";
import type { PrivacyClassifierEngine } from "@/features/privacy-router/api";
import { useT } from "@/i18n/use-translation";

import { CardBox, CardDone } from "./card-shell";
import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "./room-message-card-contract";

interface CloudEscalationPrivacyDecisionProps {
  readonly card: DecisionMessageCard;
  readonly currentActorId?: string;
  readonly messageId: string;
  readonly onDecision: (decision: RoomCardDecision) => Promise<void> | void;
}

function isEngine(value: unknown): value is PrivacyClassifierEngine {
  return (
    value === "l1_only" ||
    value === "hot_llm" ||
    value === "dedicated_ner" ||
    value === "cascade"
  );
}

function extractView(
  card: DecisionMessageCard,
): CloudEscalationPrivacyPanelData | null {
  const raw = card.cloud_escalation_privacy;
  if (!raw || typeof raw !== "object") return null;
  const engineUsed = isEngine(raw.engine_used) ? raw.engine_used : "l1_only";
  const channelKind = raw.channel_kind === "direct" ? "direct" : "protected";
  return {
    escalation_id: raw.escalation_id,
    route_from: raw.route_from ?? "local",
    route_to: raw.route_to ?? "claude",
    target_model: raw.target_model,
    reason: raw.reason,
    channel_kind: channelKind,
    workspace_risk_warning: Boolean(raw.workspace_risk_warning),
    engine_used: engineUsed,
    block_reason: raw.block_reason,
    sanitized_brief_preview: raw.sanitized_brief_preview ?? "",
    total_masked: raw.total_masked ?? 0,
    items: (raw.items ?? []).map((item) => ({
      index: item.index,
      category: item.category,
      label: item.label,
      placeholder: item.placeholder,
      risk: item.risk,
      source: item.source,
      confidence: item.confidence ?? 1,
      redacted_preview: item.redacted_preview,
      masked_by_default: item.masked_by_default,
      snippet_index: item.snippet_index ?? -1,
    })),
  };
}

/**
 * Room inline DecisionCard for `cloud_escalation_privacy` (Level 2 Mode A
 * local-to-cloud privacy gate). Strictly secret-free; raw secrets stay in RAM.
 */
export function CloudEscalationPrivacyDecision({
  card,
  currentActorId,
  messageId,
  onDecision,
}: CloudEscalationPrivacyDecisionProps) {
  const t = useT();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const view = extractView(card);
  if (!view) return null;

  const targetName = formatCloudPartnerName(view.route_to);
  const canDecide =
    card.status === "pending" &&
    Boolean(currentActorId) &&
    currentActorId === card.decision_owner.id;

  async function submit(decision: RoomCardDecision) {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onDecision(decision);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  if (card.status !== "pending") {
    const chosen =
      typeof card.answer?.answers?.choice === "string"
        ? card.answer.answers.choice
        : undefined;
    const doneMeta =
      card.status === "expired"
        ? {
            icon: Clock01Icon,
            text: t(m.escalationDoneExpired),
            tone: "muted" as const,
          }
        : card.status === "denied" || chosen === "fallback_local"
          ? {
              icon: Cancel01Icon,
              text: t(m.escalationDoneStayLocal),
              tone: "muted" as const,
            }
          : chosen === "send_original_once"
            ? {
                icon: ShieldCheckIcon,
                text: t(m.escalationDoneOriginal, { target: targetName }),
                tone: "warning" as const,
              }
            : {
                icon: ShieldCheckIcon,
                text: t(m.escalationDoneMasked, { target: targetName }),
                tone: "success" as const,
              };

    return (
      <CardBox
        heading={t(m.escalationCardTitle, { target: targetName })}
        label={t(m.escalationCardTitle, { target: targetName })}
      >
        <CardDone
          icon={doneMeta.icon}
          text={doneMeta.text}
          tone={doneMeta.tone}
        />
      </CardBox>
    );
  }

  return (
    <CardBox label={t(m.escalationCardTitle, { target: targetName })}>
      <CloudEscalationPrivacyReviewPanel
        busy={submitting}
        data={view}
        error={error}
        onMaskAndEscalate={(unmaskedIndices) => {
          void submit({
            decision: "approve",
            expectedVersion: card.version,
            messageId,
            requestId: card.decision_id,
            answers: {
              choice: "mask_and_escalate",
              ...(unmaskedIndices.length > 0
                ? { unmasked_indices: unmaskedIndices.map(String) }
                : {}),
            },
          });
        }}
        onSendOriginalOnce={() => {
          void submit({
            decision: "approve",
            expectedVersion: card.version,
            messageId,
            requestId: card.decision_id,
            answers: { choice: "send_original_once" },
          });
        }}
        onStayLocal={() => {
          void submit({
            decision: "deny",
            expectedVersion: card.version,
            messageId,
            requestId: card.decision_id,
          });
        }}
        readOnly={!canDecide}
      />
    </CardBox>
  );
}
