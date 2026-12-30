import { RefreshIcon, ShieldAlertIcon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime, parseValidTimestamp } from "@/lib/date-format";

import {
  type AutoReviewBreakerAlert,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";
import { outboundBreakerAlertMessages as m } from "./outbound-breaker-alert.messages";

function isExplicitDenial(alert: AutoReviewBreakerAlert): boolean {
  return (
    alert.kind === "explicit_denial" ||
    alert.reason === "explicit_denial" ||
    (alert.state === "halted" &&
      (alert.last_status_code === 401 || alert.last_status_code === 403))
  );
}

function isHalted(alert: AutoReviewBreakerAlert): boolean {
  return (
    isExplicitDenial(alert) ||
    alert.state === "halted" ||
    alert.kind === "transient_halt" ||
    alert.reason === "transient_limit" ||
    Boolean(alert.manual_resume_required)
  );
}

function formatRemaining(seconds: number, locale: string): string {
  const wholeSeconds = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(wholeSeconds / 3600);
  const hourRemainder = wholeSeconds % 3600;
  const minutes = Math.floor(wholeSeconds / 60);
  const rest = wholeSeconds % 60;
  if (hours > 0) {
    const minuteRemainder = Math.floor(hourRemainder / 60);
    if (locale.startsWith("zh")) {
      return minuteRemainder > 0
        ? `${hours} \u5c0f\u65f6 ${minuteRemainder} \u5206`
        : `${hours} \u5c0f\u65f6`;
    }
    return minuteRemainder > 0 ? `${hours}h ${minuteRemainder}m` : `${hours}h`;
  }
  if (locale.startsWith("zh")) {
    return minutes > 0 ? `${minutes} \u5206 ${rest} \u79d2` : `${rest} \u79d2`;
  }
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

function remainingText(
  until: string,
  now: number,
  locale: string,
): string | null {
  const timestamp = parseValidTimestamp(until);
  if (timestamp === null || timestamp.getTime() <= now) return null;
  return formatRemaining((timestamp.getTime() - now) / 1000, locale);
}

export interface OutboundBreakerAlertBannerProps {
  readonly alerts: readonly AutoReviewBreakerAlert[];
  readonly isResetting: boolean;
  readonly resetError?: string | null;
  readonly onResetTarget: (target: string) => void;
  readonly onResetAll: (targets: readonly string[]) => void;
}

/** Shows active outbound access pauses without reserving space when healthy. */
export function OutboundBreakerAlertBanner({
  alerts,
  isResetting,
  onResetAll,
  onResetTarget,
  resetError,
}: OutboundBreakerAlertBannerProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const safeAlerts = sanitizeAutoReviewBreakerAlerts(alerts);
  const hasCooldown = safeAlerts.some((alert) => !isHalted(alert));
  const resumableAlerts = safeAlerts.filter(
    (alert) => isHalted(alert) && alert.can_manual_reset !== false,
  );
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!hasCooldown) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasCooldown]);

  if (safeAlerts.length === 0) return null;

  return (
    <section
      aria-label={t(m.heading)}
      className="flex flex-col gap-3 rounded-2xl border border-app-danger-border bg-destructive/10 p-4"
      data-testid="outbound-breaker-alert-banner"
      role="alert"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-app-danger">
          <Icon className="shrink-0" icon={ShieldAlertIcon} size={16} />
          <span>{t(m.heading)}</span>
        </div>
        {resumableAlerts.length > 1 ? (
          <Button
            data-testid="breaker-reset-all-button"
            data-voice-risk="confirm"
            disabled={isResetting}
            onClick={() =>
              onResetAll(resumableAlerts.map((alert) => alert.target))
            }
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.resetAllAction)}</span>
          </Button>
        ) : null}
      </div>

      {resetError ? (
        <p
          className="text-xs text-app-danger"
          data-testid="breaker-reset-error"
        >
          {t(m.resetFailed, { reason: resetError })}
        </p>
      ) : null}

      <ul className="flex flex-col gap-2">
        {safeAlerts.map((alert) => {
          const explicitDenial = isExplicitDenial(alert);
          const halted = isHalted(alert);
          const until =
            (typeof alert.retry_after_until === "string" &&
              alert.retry_after_until) ||
            (typeof alert.cooldown_until === "string" &&
              alert.cooldown_until) ||
            "";
          const parsedUntil = parseValidTimestamp(until);
          const formattedUntil = parsedUntil
            ? formatDateTime(parsedUntil, undefined, locale)
            : "";
          const remaining = remainingText(until, now, locale);
          const title = explicitDenial
            ? t(m.explicitDenialTitle, { target: alert.target })
            : halted
              ? t(m.temporaryHaltTitle, { target: alert.target })
              : t(m.cooldownTitle, { target: alert.target });
          const body = explicitDenial
            ? t(m.explicitDenialBody)
            : halted
              ? t(m.temporaryHaltBody)
              : t(m.cooldownBody);
          return (
            <li
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-app-danger-border/60 bg-app-surface px-3 py-2.5 text-xs"
              data-testid={`breaker-alert-${alert.target}`}
              key={`${alert.source ?? "daemon"}:${alert.target}`}
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium text-app-ink [overflow-wrap:anywhere]">
                  {title}
                </p>
                <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
                  {body}
                </p>
                {!halted ? (
                  <p className="mt-1 text-muted-foreground tabular-nums">
                    {remaining === null
                      ? t(m.noResumeTime)
                      : t(m.expectedResume, {
                          remaining,
                          until: formattedUntil,
                        })}
                  </p>
                ) : null}
              </div>
              {halted && alert.can_manual_reset !== false ? (
                <Button
                  data-testid={`breaker-reset-${alert.target}`}
                  data-voice-risk="confirm"
                  disabled={isResetting}
                  onClick={() => onResetTarget(alert.target)}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(m.manualResumeAction)}</span>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
