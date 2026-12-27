import { RefreshIcon, ShieldAlertIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import type { AutoReviewBreakerAlert } from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";

function describeBreakerReason(
  alert: AutoReviewBreakerAlert,
  t: Translate,
): string {
  switch (alert.reason) {
    case "minute_quota_exceeded":
      return t(m.breakerReasonMinuteQuota, {
        current: String(alert.requests_last_minute),
        limit: String(alert.limit_per_minute),
      });
    case "hour_quota_exceeded":
      return t(m.breakerReasonHourQuota, {
        current: String(alert.requests_last_hour),
        limit: String(alert.limit_per_hour),
      });
    case "consecutive_429_403":
      return t(m.breakerReasonConsecutiveHttp, {
        count: String(alert.consecutive_errors),
        status: String(alert.last_status_code ?? 429),
      });
    case "upstream_rate_limited":
      return t(m.breakerReasonUpstreamRateLimit);
    default:
      return t(m.breakerReasonUnknown);
  }
}

export interface OutboundBreakerAlertBannerProps {
  readonly alerts: readonly AutoReviewBreakerAlert[];
  readonly isResetting: boolean;
  readonly onResetTarget: (target: string) => void;
  readonly onResetAll: () => void;
}

/**
 * Surfaces tripped external site/connector rate-limit circuit breakers with a
 * clear localized alert and 1-click manual recovery controls.
 */
export function OutboundBreakerAlertBanner({
  alerts,
  isResetting,
  onResetAll,
  onResetTarget,
}: OutboundBreakerAlertBannerProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const safeAlerts = Array.isArray(alerts)
    ? alerts.filter(
        (alert): alert is AutoReviewBreakerAlert =>
          Boolean(alert) && typeof alert === "object",
      )
    : [];
  if (safeAlerts.length === 0) return null;

  return (
    <section
      aria-label={t(m.breakerAlertHeading)}
      className="flex flex-col gap-3 rounded-2xl border border-app-danger-border bg-destructive/10 p-4"
      data-testid="outbound-breaker-alert-banner"
      role="alert"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-app-danger">
          <Icon className="shrink-0" icon={ShieldAlertIcon} size={16} />
          <span>{t(m.breakerAlertHeading)}</span>
        </div>
        {safeAlerts.length > 1 ? (
          <Button
            data-testid="breaker-reset-all-button"
            data-voice-risk="confirm"
            disabled={isResetting}
            onClick={onResetAll}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.breakerResetAllAction)}</span>
          </Button>
        ) : null}
      </div>

      <ul className="flex flex-col gap-2">
        {safeAlerts.map((alert) => (
          <li
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-app-danger-border/60 bg-app-surface px-3 py-2.5 text-xs"
            data-testid={`breaker-alert-${alert.target}`}
            key={`${alert.source ?? "daemon"}:${alert.target}`}
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium text-app-ink [overflow-wrap:anywhere]">
                {t(m.breakerAlertBody, {
                  reason: describeBreakerReason(alert, t),
                  target: alert.target,
                  until:
                    formatDateTime(alert.cooldown_until, undefined, locale) ||
                    "—",
                })}
              </p>
            </div>
            {alert.can_manual_reset ? (
              <Button
                data-testid={`breaker-reset-${alert.target}`}
                data-voice-risk="confirm"
                disabled={isResetting}
                onClick={() => onResetTarget(alert.target)}
                size="compact"
                tone="secondary"
              >
                <Icon icon={RefreshIcon} size={13} />
                <span>{t(m.breakerManualResetAction)}</span>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
