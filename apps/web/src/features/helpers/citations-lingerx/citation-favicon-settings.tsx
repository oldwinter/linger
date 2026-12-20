import { AirplaneModeIcon, Globe02Icon } from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  useCitationFaviconAutoLoad,
  writeCitationFaviconAutoLoad,
} from "./citation-favicon-preference";
import { citationsLingerxMessages as m } from "./citations-lingerx.messages";

/**
 * Privacy control for citation website favicons rendered inside
 * Settings -> System -> Network activity alongside Flight Mode and
 * Action Receipts.
 */
export function CitationFaviconSettings() {
  const t = useT();
  const headingId = useId();
  const descriptionId = useId();
  const enabled = useCitationFaviconAutoLoad();
  const { enabled: airgapEnabled } = useAirgap();

  function handleToggle(): void {
    writeCitationFaviconAutoLoad(!enabled);
  }

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-border bg-card p-4"
      data-testid="citation-favicon-settings"
      id="citation-favicons"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/60 text-muted-foreground">
            <Icon icon={Globe02Icon} size={15} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                className="text-sm font-medium text-foreground"
                id={headingId}
              >
                {t(m.faviconSettingTitle)}
              </h2>
              {airgapEnabled ? (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium leading-3 text-[var(--app-status-warning-text)]"
                  data-testid="citation-favicon-settings-airgap-pill"
                >
                  <Icon icon={AirplaneModeIcon} size={10} />
                  {t(m.faviconSettingAirgapBadge)}
                </span>
              ) : null}
            </div>
            <p
              className="mt-0.5 text-xs leading-5 text-muted-foreground"
              id={descriptionId}
            >
              {t(m.faviconSettingDescription)}
            </p>
            <p className="mt-1 text-[11px] leading-4 text-muted-foreground/85">
              {enabled
                ? airgapEnabled
                  ? t(m.faviconSettingAirgapHint)
                  : t(m.faviconSettingEnabledHint)
                : t(m.faviconSettingDisabledHint)}
            </p>
          </div>
        </div>

        <button
          aria-checked={enabled}
          aria-describedby={descriptionId}
          aria-labelledby={headingId}
          className={cn(
            "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border p-[3px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            enabled ? "border-primary bg-primary" : "border-border bg-muted",
          )}
          data-testid="citation-favicon-auto-load-toggle"
          data-voice-risk="never"
          onClick={handleToggle}
          role="switch"
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "inline-block size-4 rounded-full bg-background shadow-xs transition-transform duration-150 motion-reduce:transition-none",
              enabled ? "translate-x-4" : "translate-x-0",
            )}
          />
        </button>
      </div>
    </section>
  );
}
