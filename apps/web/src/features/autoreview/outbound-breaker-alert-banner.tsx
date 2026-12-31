import { RefreshIcon, ShieldAlertIcon } from "@hugeicons/core-free-icons";
import { useLayoutEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime, parseValidTimestamp } from "@/lib/date-format";

import {
  type AutoReviewBreakerAlert,
  isExplicitDenialAlert,
  isHaltedBreakerAlert,
  isResumableBreakerAlert,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";
import { outboundBreakerAlertMessages as m } from "./outbound-breaker-alert.messages";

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

function resolveCooldownTimestamp(alert: AutoReviewBreakerAlert): Date | null {
  return (
    parseValidTimestamp(alert.retry_after_until) ??
    parseValidTimestamp(alert.cooldown_until)
  );
}

function remainingText(
  timestamp: Date | null,
  now: number,
  locale: string,
): string | null {
  if (timestamp === null || timestamp.getTime() <= now) return null;
  return formatRemaining((timestamp.getTime() - now) / 1000, locale);
}

function buildBreakerTestId(
  prefix: "breaker-alert" | "breaker-reset",
  sourceKey: string,
  target: string,
  duplicateTarget: boolean,
): string {
  if (!duplicateTarget && !target.includes("/")) {
    return `${prefix}-${target}`;
  }
  return `${prefix}-src/${encodeURIComponent(sourceKey)}/${encodeURIComponent(target)}`;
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

  const resumableTargets: string[] = [];
  const seenResumableTargets = new Set<string>();
  const targetCounts = new Map<string, number>();
  let maxActiveCooldownMs = 0;

  for (const alert of safeAlerts) {
    targetCounts.set(alert.target, (targetCounts.get(alert.target) ?? 0) + 1);
    if (isResumableBreakerAlert(alert)) {
      if (!seenResumableTargets.has(alert.target)) {
        seenResumableTargets.add(alert.target);
        resumableTargets.push(alert.target);
      }
      continue;
    }
    if (!isHaltedBreakerAlert(alert)) {
      const ts = resolveCooldownTimestamp(alert);
      if (ts !== null && ts.getTime() > maxActiveCooldownMs) {
        maxActiveCooldownMs = ts.getTime();
      }
    }
  }

  const [now, setNow] = useState(() => Date.now());

  useLayoutEffect(() => {
    if (maxActiveCooldownMs <= 0) return;
    const initialNow = Date.now();
    setNow((prev) => (prev === initialNow ? prev : initialNow));
    if (initialNow >= maxActiveCooldownMs) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= maxActiveCooldownMs) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [maxActiveCooldownMs]);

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
        {resumableTargets.length > 1 ? (
          <Button
            data-testid="breaker-reset-all-button"
            data-voice-risk="confirm"
            disabled={isResetting}
            onClick={() => onResetAll(resumableTargets)}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.resetAllAction)}</span>
          </Button>
        ) : null}
      </div>

      {typeof resetError === "string" && resetError.trim() ? (
        <p
          className="text-xs text-app-danger"
          data-testid="breaker-reset-error"
        >
          {t(m.resetFailed, { reason: resetError })}
        </p>
      ) : null}

      <ul className="flex flex-col gap-2">
        {safeAlerts.map((alert) => {
          const explicitDenial = isExplicitDenialAlert(alert);
          const halted = isHaltedBreakerAlert(alert);
          const resumable = isResumableBreakerAlert(alert);
          const parsedUntil = resolveCooldownTimestamp(alert);
          const formattedUntil = parsedUntil
            ? formatDateTime(parsedUntil, undefined, locale)
            : "";
          const remaining = remainingText(parsedUntil, now, locale);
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
          const sourceKey = alert.source ?? "daemon";
          const duplicateTarget = (targetCounts.get(alert.target) ?? 0) > 1;
          const rowTestId = buildBreakerTestId(
            "breaker-alert",
            sourceKey,
            alert.target,
            duplicateTarget,
          );
          const resetTestId = buildBreakerTestId(
            "breaker-reset",
            sourceKey,
            alert.target,
            duplicateTarget,
          );
          const resetAriaLabel = duplicateTarget
            ? `${t(m.manualResumeAction)}: ${alert.target} (${sourceKey})`
            : `${t(m.manualResumeAction)}: ${alert.target}`;

          return (
            <li
              className="flex flex-col items-start gap-2.5 rounded-xl border border-app-danger-border/60 bg-app-surface px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              data-breaker-source={sourceKey}
              data-breaker-target={alert.target}
              data-testid={rowTestId}
              key={JSON.stringify([sourceKey, alert.target])}
            >
              <div className="w-full min-w-0 sm:flex-1">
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
              {resumable ? (
                <Button
                  aria-label={resetAriaLabel}
                  className="shrink-0 self-start sm:self-center"
                  data-testid={resetTestId}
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
