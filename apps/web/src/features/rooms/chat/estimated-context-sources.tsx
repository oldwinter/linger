import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { type CSSProperties, useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  SegmentedBar,
  formatCompactTokens,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import type { TeamHubRoomContextEstimatedBreakdown } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { normalizeEstimatedContextBreakdown } from "../context-telemetry-normalizer";
import { composerMessages as m } from "./composer.messages";

export interface EstimatedContextSourcesSectionProps {
  readonly breakdown: TeamHubRoomContextEstimatedBreakdown;
  readonly compact?: boolean;
  readonly defaultOpen?: boolean;
  readonly className?: string;
}

/**
 * Collapsible pre-send context source census rendered with a dotted-border
 * SegmentedBar and an explicit "Estimated" town-badge. Kept visually and
 * semantically separate from exact provider-reported token occupancy.
 */
export function EstimatedContextSourcesSection({
  breakdown,
  className,
  compact = false,
  defaultOpen = false,
}: EstimatedContextSourcesSectionProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();

  const safeBreakdown = normalizeEstimatedContextBreakdown(breakdown);
  if (!safeBreakdown || safeBreakdown.total_estimated_tokens <= 0) {
    return null;
  }

  const segments: SegmentedBarSegment[] = [
    {
      id: "system",
      label: t(m.contextEstimatedSourceSystem),
      value: safeBreakdown.system_instructions_tokens,
      color: "var(--telemetry-wired)",
      formattedValue: formatCompactTokens(
        safeBreakdown.system_instructions_tokens,
      ),
    },
    {
      id: "memory",
      label: t(m.contextEstimatedSourceMemory),
      value: safeBreakdown.memory_tokens,
      color: "var(--telemetry-weights)",
      formattedValue: formatCompactTokens(safeBreakdown.memory_tokens),
    },
    {
      id: "skills",
      label: t(m.contextEstimatedSourceSkills),
      value: safeBreakdown.skills_tokens,
      color: "var(--telemetry-compressed)",
      formattedValue: formatCompactTokens(safeBreakdown.skills_tokens),
    },
    {
      id: "mcp-tools",
      label: t(m.contextEstimatedSourceMcpTools),
      value: safeBreakdown.mcp_tools_tokens,
      color: "var(--telemetry-compute)",
      formattedValue: formatCompactTokens(safeBreakdown.mcp_tools_tokens),
    },
    {
      id: "history-inbox",
      label: t(m.contextEstimatedSourceHistoryInbox),
      value: safeBreakdown.history_and_inbox_tokens,
      color: "var(--telemetry-kv)",
      formattedValue: formatCompactTokens(
        safeBreakdown.history_and_inbox_tokens,
      ),
    },
  ].filter((segment) => segment.value > 0);

  if (segments.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "border-t border-border/70",
        compact ? "mt-2.5 pt-2.5" : "pt-2.5",
        className,
      )}
      data-testid="estimated-context-sources"
    >
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md py-0.5 text-left text-[11px] text-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
        data-testid="estimated-context-sources-toggle"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        <span className="flex min-w-0 items-center gap-1">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={13}
          />
          <span className="truncate font-medium">
            {t(m.contextEstimatedSourcesTitle)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
          <span
            className="town-badge h-[18px] px-1.5 text-[10px] font-normal text-muted-foreground"
            data-testid="estimated-context-badge"
            style={
              {
                "--town-badge-dot": "var(--telemetry-wired)",
              } as CSSProperties
            }
            title={t(m.contextEstimatedTooltip)}
          >
            <span>{t(m.contextEstimatedBadge)}</span>
          </span>
          {!compact ? (
            <span className="font-mono text-[10.5px] text-muted-foreground">
              {t(m.contextEstimatedTotalValue, {
                tokens: formatCompactTokens(
                  safeBreakdown.total_estimated_tokens,
                ),
              })}
            </span>
          ) : null}
        </span>
      </button>

      {open ? (
        <div
          className="mt-2 space-y-1.5"
          data-testid="estimated-context-sources-panel"
          id={panelId}
        >
          <SegmentedBar
            ariaLabel={t(m.contextEstimatedBarAria)}
            dotted
            height="sm"
            segments={segments}
            showLegend
            total={safeBreakdown.total_estimated_tokens}
          />
          <p className="text-[10.5px] leading-relaxed text-muted-foreground">
            {compact ? (
              <span className="mr-1 font-mono text-foreground tabular-nums">
                {t(m.contextEstimatedTotalValue, {
                  tokens: formatCompactTokens(
                    safeBreakdown.total_estimated_tokens,
                  ),
                })}
                {" · "}
              </span>
            ) : null}
            {t(m.contextEstimatedFootnote)}
          </p>
        </div>
      ) : null}
    </div>
  );
}
