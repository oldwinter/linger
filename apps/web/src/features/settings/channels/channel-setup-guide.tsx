import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { AutoHeight } from "@/components/ui/auto-height";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export interface ChannelSetupStep {
  readonly title: string;
  readonly description: string;
  readonly linkHref?: string;
  readonly linkLabel?: string;
  readonly highlight?: boolean;
  readonly highlightBadge?: string;
}

/**
 * Reusable collapsible 30-second beginner setup guide for Settings › Channels
 * provider cards (Telegram in Wave 1A, and Wave 1B/2 providers).
 */
export function ChannelSetupGuide({
  title,
  durationBadge,
  steps,
  defaultOpen = true,
}: {
  readonly title: string;
  readonly durationBadge?: string;
  readonly steps: readonly ChannelSetupStep[];
  readonly defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();

  return (
    <div className="rounded-xl border border-border/80 bg-muted/35">
      <button
        aria-controls={contentId}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{title}</span>
          {durationBadge ? (
            <span className="shrink-0 rounded-full bg-background px-2 py-0.5 text-[11px] font-normal text-muted-foreground shadow-outline">
              {durationBadge}
            </span>
          ) : null}
        </span>
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-150",
            "motion-reduce:transition-none",
            open ? "rotate-0" : "-rotate-90",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      </button>

      <AutoHeight open={open}>
        <ol
          className="flex flex-col gap-2.5 border-t border-border/60 px-3.5 py-3"
          id={contentId}
        >
          {steps.map((step, index) => (
            <li
              className={cn(
                "flex items-start gap-2.5",
                step.highlight
                  ? "rounded-lg border border-app-warning/35 bg-[var(--app-status-warning-surface)]/55 p-2.5"
                  : undefined,
              )}
              key={step.title}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums shadow-outline",
                  step.highlight
                    ? "bg-app-warning/15 text-app-warning"
                    : "bg-background text-foreground",
                )}
              >
                {index + 1}
              </span>
              <div className="min-w-0 flex-1 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="font-medium text-foreground">{step.title}</p>
                  {step.highlightBadge ? (
                    <span className="rounded-full bg-app-warning/15 px-1.5 py-0.5 text-[10px] font-semibold text-app-warning">
                      {step.highlightBadge}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-muted-foreground">
                  {step.description}
                </p>
                {step.linkHref && step.linkLabel ? (
                  <a
                    className="mt-1 inline-flex items-center gap-1 font-medium text-foreground underline decoration-border underline-offset-2 transition-colors hover:decoration-foreground"
                    href={step.linkHref}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span>{step.linkLabel}</span>
                    <Icon icon={ArrowUpRight01Icon} size={12} />
                  </a>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      </AutoHeight>
    </div>
  );
}
