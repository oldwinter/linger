import { Clock01Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import { usageInsightsMessages as m } from "@/features/usage-telemetry/usage-insights-lingerx/usage-insights.messages";
import { useT } from "@/i18n/use-translation";

import {
  estimatePromptCacheRereadCostUsd,
  formatPromptCacheCostDelta,
  formatPromptCacheRemaining,
  type ResolvedPromptCacheState,
} from "./prompt-cache-model";
import type { PromptCacheCountdownSnapshot } from "./use-prompt-cache-countdown";

/**
 * Restrained amber countdown pill revealed next to the context gauge ring ONLY
 * during the final warning window (60s for 5m TTL, 5m for 1h TTL) and
 * automatically collapsed once expired.
 */
export function PromptCacheExpiryPill({
  cache,
  snapshot,
}: {
  readonly cache: ResolvedPromptCacheState;
  readonly snapshot: PromptCacheCountdownSnapshot;
}) {
  const t = useT();
  if (!snapshot.inWarningWindow || snapshot.expired) return null;
  const formattedTime = formatPromptCacheRemaining(snapshot.remainingSeconds);
  const label = cache.estimated ? `~${formattedTime}` : formattedTime;

  return (
    <span
      aria-label={t(m.cacheWarningPillAria, { time: formattedTime })}
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--app-status-warning-text)] tabular-nums"
      data-estimated={cache.estimated ? "true" : "false"}
      data-testid="composer-cache-expiry-pill"
      title={t(
        cache.estimated
          ? m.cacheWarningPillEstimatedTitle
          : m.cacheWarningPillTitle,
        { time: formattedTime },
      )}
    >
      <Icon className="shrink-0" icon={Clock01Icon} size={11} />
      <span>{label}</span>
    </span>
  );
}

/**
 * Prompt cache countdown and re-read impact detail section shown inside the
 * ComposerContextGauge popover whenever a cloud prompt cache is warm.
 */
export function PromptCacheDetailCard({
  cache,
  isLocal,
  model,
  snapshot,
}: {
  readonly cache: ResolvedPromptCacheState;
  readonly isLocal: boolean;
  readonly model?: string;
  readonly snapshot: PromptCacheCountdownSnapshot;
}) {
  const t = useT();
  if (snapshot.expired || snapshot.remainingSeconds <= 0) return null;

  const formattedTime = formatPromptCacheRemaining(snapshot.remainingSeconds);
  const rereadDeltaUsd = estimatePromptCacheRereadCostUsd(
    model,
    isLocal,
    cache.tokens,
  );
  const tokensText = formatCompactTokens(cache.tokens);

  return (
    <div
      className={
        snapshot.inWarningWindow
          ? "mt-2.5 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2.5 py-2 text-[11px] tabular-nums"
          : "mt-2.5 rounded-lg border border-border/80 bg-muted/45 px-2.5 py-2 text-[11px] tabular-nums"
      }
      data-estimated={cache.estimated ? "true" : "false"}
      data-testid="composer-context-prompt-cache-card"
      data-warning={snapshot.inWarningWindow ? "true" : "false"}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <Icon
            className={
              snapshot.inWarningWindow
                ? "shrink-0 text-[var(--app-status-warning-text)]"
                : "shrink-0 text-muted-foreground"
            }
            icon={Clock01Icon}
            size={12}
          />
          <span className="truncate">
            {t(
              cache.estimated
                ? m.cacheRemainingEstimated
                : m.cacheRemainingExact,
              { time: formattedTime },
            )}
          </span>
        </span>
        <span className="shrink-0 rounded-[4px] border border-border/70 bg-card/80 px-1.5 py-0.5 text-[9.5px] font-medium text-muted-foreground">
          {t(
            cache.estimated
              ? m.cacheDetailEstimatedBadge
              : m.cacheDetailExactBadge,
          )}
        </span>
      </div>
      <p
        className="mt-1 leading-snug text-muted-foreground"
        data-testid="composer-context-prompt-cache-reread"
      >
        {rereadDeltaUsd !== null
          ? t(m.cacheRereadWithCost, {
              cost: formatPromptCacheCostDelta(rereadDeltaUsd),
              tokens: tokensText,
            })
          : t(m.cacheRereadTokensOnly, { tokens: tokensText })}
      </p>
    </div>
  );
}
