import {
  ArrowRight01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { truncationContinueMessages as m } from "./truncation-continue.messages";
import {
  triggerContinueTruncatedReply,
  useMessageTruncationContinueState,
  type TruncationContinueDisableReason,
} from "./truncation-continue-store";

export interface TruncationContinueBannerProps {
  readonly message: TeamHubMessage;
  readonly telemetry: TeamHubMessageReplyTelemetry;
}

function describeDisableReason(
  reason: TruncationContinueDisableReason,
  t: Translate,
): string {
  switch (reason) {
    case "running":
      return t(m.disabledRunning);
    case "archived":
      return t(m.disabledArchived);
    case "readonly":
      return t(m.disabledReadonly);
    case "agent_unavailable":
      return t(m.disabledAgentUnavailable);
    case "author_left":
      return t(m.disabledAuthorLeft);
  }
}

/**
 * Calm notice rendered beneath an Assistant reply that hit `max_tokens`.
 *
 * - Latest uncontinued truncated reply: renders a restrained notice card with
 *   a secondary hint and an accessible one-click "Continue" button (gracefully
 *   disabled with an explicit reason when the Room is running, archived, or
 *   read-only).
 * - Earlier / already-continued truncated replies: collapses automatically into
 *   a compact read-only badge so history never fills with stale action buttons.
 */
export function TruncationContinueBanner({
  message,
  telemetry,
}: TruncationContinueBannerProps) {
  const t = useT();
  const reasonId = useId();
  const { disableReason, isLatestEligible, isSending, sendError } =
    useMessageTruncationContinueState(
      message.room_id,
      message.id,
      message.author.id,
    );

  if (!isLatestEligible) {
    return (
      <div
        aria-label={t(m.regionAria)}
        className="mt-1.5 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-app-border/70 bg-app-surface-soft/75 px-2.5 py-1 text-[11px] leading-4 text-app-subtle"
        data-testid="truncation-continue-readonly"
        role="status"
      >
        <Icon
          aria-hidden="true"
          className="shrink-0 text-(--app-status-warning-text)"
          icon={InformationCircleIcon}
          size={12}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {t(m.readonlyBadge)}
        </span>
      </div>
    );
  }

  const disabledHint = disableReason
    ? describeDisableReason(disableReason, t)
    : undefined;
  const secondaryHint =
    disabledHint ?? (telemetry.is_local ? t(m.hintLocal) : t(m.hintRemote));
  const buttonDisabled = Boolean(disableReason) || isSending;

  const handleContinue = () => {
    void triggerContinueTruncatedReply(message.room_id, message);
  };

  return (
    <div
      aria-label={t(m.regionAria)}
      className="mt-2 flex w-full max-w-full flex-col gap-1.5 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-app-ink"
      data-disable-reason={disableReason ?? undefined}
      data-testid="truncation-continue-banner"
      role="region"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Icon
            aria-hidden="true"
            className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
            icon={InformationCircleIcon}
            size={14}
          />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium leading-4 text-app-ink [overflow-wrap:anywhere]">
              {t(m.title)}
            </p>
            <p
              className="text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]"
              data-testid="truncation-continue-hint"
              id={reasonId}
            >
              {secondaryHint}
            </p>
          </div>
        </div>
        <Button
          aria-describedby={reasonId}
          aria-label={
            disabledHint
              ? `${t(m.continueButtonAria)} — ${disabledHint}`
              : t(m.continueButtonAria)
          }
          className="shrink-0"
          data-testid="truncation-continue-button"
          data-voice-risk="never"
          disabled={buttonDisabled}
          loading={isSending}
          onClick={handleContinue}
          size="compact"
          title={disabledHint ?? t(m.continueButtonAria)}
          tone="surface"
          type="button"
        >
          <span>{isSending ? t(m.continuingButton) : t(m.continueButton)}</span>
          {!isSending ? (
            <Icon aria-hidden="true" icon={ArrowRight01Icon} size={13} />
          ) : null}
        </Button>
      </div>
      {sendError ? (
        <p
          className="text-[11px] leading-4 text-app-danger [overflow-wrap:anywhere]"
          data-testid="truncation-continue-error"
          role="alert"
        >
          {sendError}
        </p>
      ) : null}
    </div>
  );
}
