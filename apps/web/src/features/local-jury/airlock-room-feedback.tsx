import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import {
  createPrivacyRouterClient,
  ENTITY_CATEGORIES,
  type AirlockAuditEvent,
  type DecisionChoice,
  type PendingAirlockDecision,
  type PrivacyRouterClient,
} from "@/features/privacy-router/api";
import { categoryMessage } from "@/features/privacy-router/privacy-shield-popover";
import { useSubmitAirlockDecisionMutation } from "@/features/privacy-router/queries";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localJuryMessages as m } from "./local-jury.messages";
import type { PrivacyChannelStatus } from "./privacy-channel";
import type { AirlockRedactionPreview } from "./redaction-preview";
import { useVolatileAirlockRunReceipt } from "./volatile-airlock-store";

function formatCloudPartnerName(runtime: string): string {
  switch (runtime.trim().toLowerCase()) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
    default:
      return runtime.trim() || "Cloud";
  }
}

function formatShortEventTime(timestamp: string, locale: string): string {
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) return "";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(parsed));
}

/**
 * Quiet, clickable backend protection receipt rendered beneath an Agent reply
 * only when the local Airlock proxy actually masked (and optionally restored)
 * sensitive entities during that turn — including secrets read by Agent tools.
 */
export function AgentMessageAirlockReceiptBadge({
  messageId,
}: {
  readonly messageId: string;
}) {
  const t = useT();
  const receipt = useVolatileAirlockRunReceipt(messageId);
  const [expanded, setExpanded] = useState(false);

  if (!receipt) return null;

  const categories = ENTITY_CATEGORIES.filter(
    (cat) => (receipt.entityCounts[cat] ?? 0) > 0,
  );
  const targetLabel =
    receipt.routeTo && receipt.routeTo !== "local"
      ? formatCloudPartnerName(receipt.routeTo)
      : null;
  const summaryLabel = targetLabel
    ? receipt.totalRehydrated > 0
      ? t(m.shieldReplyReceiptEscalatedAndRestored, {
          count: receipt.totalMasked,
          target: targetLabel,
        })
      : t(m.shieldReplyReceiptEscalatedOnly, {
          count: receipt.totalMasked,
          target: targetLabel,
        })
    : receipt.totalRehydrated > 0
      ? t(m.shieldReplyReceiptProtectedAndRestored, {
          count: receipt.totalMasked,
        })
      : t(m.shieldReplyReceiptProtectedOnly, {
          count: receipt.totalMasked,
        });

  return (
    <div
      className="mt-1 flex flex-col items-start gap-1"
      data-agent-airlock-receipt={messageId}
    >
      <button
        aria-expanded={expanded}
        aria-label={t(m.shieldReplyReceiptToggleAria)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text) transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-agent-airlock-receipt-toggle="true"
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <Icon className="shrink-0" icon={ShieldCheckIcon} size={12} />
        <span className="truncate">{summaryLabel}</span>
        <Icon
          className="shrink-0 opacity-75"
          icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
          size={11}
        />
      </button>

      {expanded ? (
        <div
          className="flex max-w-full flex-col gap-1.5 rounded-xl border border-border/80 bg-app-surface px-2.5 py-2 text-[11px] text-app-ink shadow-xs"
          data-agent-airlock-receipt-details="true"
        >
          {targetLabel || receipt.engineUsed ? (
            <div className="flex flex-wrap items-center gap-1">
              {targetLabel ? (
                <StatusPill tone="info">
                  {t(m.shieldReplyReceiptRouteBadge, { target: targetLabel })}
                </StatusPill>
              ) : null}
              {receipt.engineUsed ? (
                <StatusPill tone="neutral">
                  {t(
                    receipt.engineUsed === "hot_llm"
                      ? m.engineHotLlmLabel
                      : m.engineL1OnlyLabel,
                  )}
                </StatusPill>
              ) : null}
            </div>
          ) : null}
          {categories.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {categories.map((cat) => (
                <StatusPill key={cat} tone="success">
                  {t(categoryMessage(cat))} ×
                  {String(receipt.entityCounts[cat] ?? 0)}
                </StatusPill>
              ))}
            </div>
          ) : null}
          <p className="text-[10px] leading-relaxed text-app-muted">
            {t(m.shieldReplyReceiptDetailMeta, {
              count: receipt.requestCount,
            })}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Compact list of verified, secret-free backend proxy enforcement events shown
 * inside the Privacy Shield popover so background tool-call protection is visible.
 */
export function BackendAirlockEventsList({
  events,
}: {
  readonly events: readonly AirlockAuditEvent[];
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);

  const safeEvents: readonly AirlockAuditEvent[] = Array.isArray(events)
    ? events
    : [];

  if (safeEvents.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5" data-privacy-backend-events="true">
      <span className="text-[11px] text-app-muted">
        {t(m.shieldBackendEventsTitle)}
      </span>
      {safeEvents.slice(0, 4).map((event) => {
        const categories = ENTITY_CATEGORIES.filter(
          (cat) => (event.entity_counts?.[cat] ?? 0) > 0,
        );
        const isBlocked = event.action === "block";
        const timeLabel = formatShortEventTime(event.timestamp, locale);

        return (
          <div
            className="flex flex-col gap-1 rounded-lg bg-background px-2 py-1.5 text-[11px] shadow-xs"
            data-privacy-backend-event-id={event.id}
            key={event.id}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Icon
                  className={cn(
                    "shrink-0",
                    isBlocked
                      ? "text-(--app-status-danger-text)"
                      : "text-(--app-status-success-text)",
                  )}
                  icon={isBlocked ? ShieldAlertIcon : ShieldCheckIcon}
                  size={12}
                />
                <span className="truncate font-medium text-app-ink tabular-nums">
                  {isBlocked
                    ? t(m.shieldBackendEventBlocked)
                    : t(m.shieldBackendEventMasked, {
                        count: event.total_masked,
                      })}
                </span>
                {!isBlocked && event.rehydrated_count > 0 ? (
                  <span className="rounded-full bg-(--app-status-success-surface) px-1.5 py-px text-[10px] font-medium text-(--app-status-success-text) tabular-nums">
                    {t(m.shieldBackendEventRestored, {
                      count: event.rehydrated_count,
                    })}
                  </span>
                ) : null}
              </div>
              {timeLabel ? (
                <span className="shrink-0 font-mono text-[10px] text-app-muted tabular-nums">
                  {timeLabel}
                </span>
              ) : null}
            </div>
            {categories.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {categories.map((cat) => (
                  <span
                    className="rounded-full bg-muted/70 px-1.5 py-px text-[10px] text-app-muted tabular-nums"
                    key={cat}
                  >
                    {t(categoryMessage(cat))} ×
                    {String(event.entity_counts?.[cat] ?? 0)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Inline pre-send high-risk draft guard mounted right above the Room composer
 * when the user hits Send with a blocked secret (such as a PEM private key).
 * Prevents needless 403 failures by offering one-click mask-and-send first.
 */
export function ComposerHighRiskSendGuard({
  channel,
  onEditDraft,
  onMaskAndSend,
  onSendOriginal,
  preview,
}: {
  readonly channel: PrivacyChannelStatus;
  readonly preview: AirlockRedactionPreview;
  readonly onMaskAndSend: () => void;
  readonly onEditDraft: () => void;
  readonly onSendOriginal: () => void;
}) {
  const t = useT();
  const isDirect = channel.kind === "direct";
  const count =
    preview.blockedCount > 0 ? preview.blockedCount : preview.totalMasked;
  const activeCategories = ENTITY_CATEGORIES.filter(
    (cat) => (preview.entityCounts[cat] ?? 0) > 0,
  );

  return (
    <section
      aria-label={
        isDirect
          ? t(m.shieldSendGuardTitleDirect, {
              count,
              runtime: channel.runtimeLabel,
            })
          : t(m.shieldSendGuardTitleProtected, { count })
      }
      className={cn(
        "mb-2 flex flex-col gap-2 rounded-2xl border px-3.5 py-3 text-xs shadow-xs",
        isDirect
          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
          : "border-(--app-status-danger-border) bg-(--app-status-danger-surface)",
      )}
      data-airlock-high-risk-send-guard="true"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <Icon
          className={cn(
            "mt-0.5 shrink-0",
            isDirect
              ? "text-(--app-status-warning-text)"
              : "text-(--app-status-danger-text)",
          )}
          icon={ShieldAlertIcon}
          size={16}
        />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-app-ink">
            {isDirect
              ? t(m.shieldSendGuardTitleDirect, {
                  count,
                  runtime: channel.runtimeLabel,
                })
              : t(m.shieldSendGuardTitleProtected, { count })}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-app-muted">
            {isDirect
              ? t(m.shieldSendGuardBodyDirect, {
                  runtime: channel.runtimeLabel,
                })
              : t(m.shieldSendGuardBodyProtected)}
          </p>
        </div>
      </div>

      {activeCategories.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {activeCategories.map((cat) => (
            <StatusPill key={cat} tone={isDirect ? "warning" : "danger"}>
              {t(categoryMessage(cat))} ×
              {String(preview.entityCounts[cat] ?? 0)}
            </StatusPill>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-airlock-guard-mask-send="true"
          data-voice-risk="never"
          onClick={onMaskAndSend}
          size="compact"
          tone="primary"
        >
          {t(m.shieldSendGuardMaskAndSend)}
        </Button>
        <Button
          data-airlock-guard-edit="true"
          onClick={onEditDraft}
          size="compact"
          tone="secondary"
        >
          {t(m.shieldSendGuardEditDraft)}
        </Button>
        <Button
          data-airlock-guard-send-original="true"
          data-voice-risk="never"
          onClick={onSendOriginal}
          size="compact"
          tone="ghost"
        >
          {t(m.shieldSendGuardSendAnyway)}
        </Button>
      </div>
    </section>
  );
}

/**
 * Inline Room confirmation card rendered right above the composer whenever the
 * local Airlock pauses or blocks a high-risk outbound request during a Run
 * (for example, when an Agent reads a private key from a local file).
 */
export function RoomAirlockDecisionBanner({
  client: clientOverride,
  computerId,
  decisions,
  onAutoResume,
  tenantId,
}: {
  readonly tenantId: string;
  readonly computerId: string;
  readonly decisions: readonly PendingAirlockDecision[];
  readonly onAutoResume?: (
    decision: PendingAirlockDecision,
  ) => Promise<void> | void;
  readonly client?: PrivacyRouterClient;
}) {
  const t = useT();
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const submittingIdsRef = useRef<Set<string>>(new Set());

  const client = useMemo(
    () =>
      clientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId,
      }),
    [clientOverride, computerId, tenantId],
  );
  const submitDecision = useSubmitAirlockDecisionMutation(
    client,
    tenantId,
    computerId,
  );

  const safeDecisions: readonly PendingAirlockDecision[] = Array.isArray(
    decisions,
  )
    ? decisions
    : [];

  if (safeDecisions.length === 0) return null;

  async function handleChoice(
    decision: PendingAirlockDecision,
    choice: DecisionChoice,
  ) {
    const decisionId = decision.decision_id;
    if (submittingIdsRef.current.has(decisionId)) return;
    submittingIdsRef.current.add(decisionId);
    setSubmittingId(decisionId);
    try {
      await submitDecision.mutateAsync({
        decisionId,
        choice,
      });
      if (choice === "pseudonymize_and_send") {
        if (decision.in_flight) {
          showToast({
            message: t(m.shieldInlineDecisionResumedToast),
            tone: "success",
          });
        } else {
          showToast({
            message: t(m.shieldInlineDecisionAutoResumeToast),
            tone: "success",
          });
          await onAutoResume?.(decision);
        }
      } else if (choice === "fallback_local") {
        showToast({
          message: t(m.shieldInlineDecisionFallbackToast),
          tone: "neutral",
        });
      } else {
        showToast({
          message: t(m.shieldInlineDecisionAbortedToast),
          tone: "neutral",
        });
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : t(m.shieldInlineDecisionSubmitFailed);
      showToast({
        message,
        tone: "danger",
      });
    } finally {
      submittingIdsRef.current.delete(decisionId);
      setSubmittingId((current) => (current === decisionId ? null : current));
    }
  }

  return (
    <div
      className="mb-2 flex flex-col gap-2"
      data-room-airlock-decision-banner="true"
    >
      {safeDecisions.map((decision) => {
        const isInFlight = Boolean(decision.in_flight);
        const busy =
          submitDecision.isPending && submittingId === decision.decision_id;
        const categories = ENTITY_CATEGORIES.filter(
          (cat) => (decision.entity_counts?.[cat] ?? 0) > 0,
        );
        const choices: readonly DecisionChoice[] = Array.isArray(
          decision.choices,
        )
          ? decision.choices
          : [];
        const allowFallbackLocal =
          choices.length === 0 || choices.includes("fallback_local");

        return (
          <section
            aria-label={
              isInFlight
                ? t(m.shieldInlineDecisionInFlightTitle)
                : t(m.shieldInlineDecisionBlockedTitle)
            }
            className={cn(
              "flex flex-col gap-2 rounded-2xl border px-3.5 py-3 text-xs shadow-xs",
              isInFlight
                ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
                : "border-(--app-status-danger-border) bg-(--app-status-danger-surface)",
            )}
            data-room-airlock-decision-id={decision.decision_id}
            data-room-airlock-decision-inflight={isInFlight ? "true" : "false"}
            key={decision.decision_id}
            role="alert"
          >
            <div className="flex items-start gap-2.5">
              <Icon
                className={cn(
                  "mt-0.5 shrink-0",
                  isInFlight
                    ? "text-(--app-status-warning-text)"
                    : "text-(--app-status-danger-text)",
                )}
                icon={ShieldAlertIcon}
                size={16}
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="font-semibold text-app-ink">
                    {isInFlight
                      ? t(m.shieldInlineDecisionInFlightTitle)
                      : t(m.shieldInlineDecisionBlockedTitle)}
                  </p>
                  {isInFlight ? (
                    <StatusPill tone="warning">
                      {t(m.shieldInlineDecisionInFlightBadge)}
                    </StatusPill>
                  ) : null}
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-app-muted">
                  {isInFlight
                    ? t(m.shieldInlineDecisionInFlightBody)
                    : t(m.shieldInlineDecisionBlockedBody)}
                </p>
              </div>
            </div>

            {categories.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {categories.map((cat) => (
                  <StatusPill
                    key={cat}
                    tone={isInFlight ? "warning" : "danger"}
                  >
                    {t(categoryMessage(cat))} ×
                    {String(decision.entity_counts?.[cat] ?? 0)}
                  </StatusPill>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                data-room-airlock-approve="true"
                data-voice-risk="never"
                disabled={submitDecision.isPending}
                loading={busy}
                onClick={() =>
                  void handleChoice(decision, "pseudonymize_and_send")
                }
                size="compact"
                tone="primary"
              >
                {isInFlight
                  ? t(m.shieldInlineDecisionResumeInFlight)
                  : t(m.shieldInlineDecisionApproveAndResume)}
              </Button>
              {allowFallbackLocal ? (
                <Button
                  data-room-airlock-fallback-local="true"
                  disabled={submitDecision.isPending}
                  onClick={() => void handleChoice(decision, "fallback_local")}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.shieldInlineDecisionFallbackLocal)}
                </Button>
              ) : null}
              <Button
                data-room-airlock-abort="true"
                data-voice-risk="never"
                disabled={submitDecision.isPending}
                onClick={() => void handleChoice(decision, "abort")}
                size="compact"
                tone="danger"
              >
                {t(m.shieldInlineDecisionAbort)}
              </Button>
            </div>
          </section>
        );
      })}
    </div>
  );
}
