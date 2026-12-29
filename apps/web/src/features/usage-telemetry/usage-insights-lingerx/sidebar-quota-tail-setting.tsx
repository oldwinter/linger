import { type KeyboardEvent, useId, useRef } from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type SidebarQuotaBadgeMode,
  useSidebarQuotaBadgeMode,
  writeSidebarQuotaBadgeMode,
} from "./sidebar-quota-preference";
import { usageInsightsMessages as m } from "./usage-insights.messages";

const OPTIONS = [
  {
    value: "off",
    label: m.sidebarQuotaOff,
    hint: m.sidebarQuotaOffHint,
  },
  {
    value: "today_tokens",
    label: m.sidebarQuotaTodayTokens,
    hint: m.sidebarQuotaTodayTokensHint,
  },
  {
    value: "today_cost",
    label: m.sidebarQuotaTodayCost,
    hint: m.sidebarQuotaTodayCostHint,
  },
  {
    value: "tightest_plan_limit",
    label: m.sidebarQuotaTightestPlanLimit,
    hint: m.sidebarQuotaTightestPlanLimitHint,
  },
] as const satisfies ReadonlyArray<{
  readonly value: SidebarQuotaBadgeMode;
  readonly label: (typeof m)[keyof typeof m];
  readonly hint: (typeof m)[keyof typeof m];
}>;

/**
 * Settings -> Usage 4-option single-select control for the opt-in sidebar
 * usage indicator (defaults to `off`).
 */
export function SidebarQuotaTailSetting() {
  const t = useT();
  const titleId = useId();
  const mode = useSidebarQuotaBadgeMode();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + OPTIONS.length) % OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = OPTIONS.length - 1;
    }
    if (nextIndex === undefined) return;
    const nextOption = OPTIONS[nextIndex];
    if (!nextOption) return;
    event.preventDefault();
    writeSidebarQuotaBadgeMode(nextOption.value);
    radioRefs.current[nextIndex]?.focus();
  }

  return (
    <section
      aria-labelledby={titleId}
      className="rounded-xl border border-border bg-card p-4"
      data-testid="sidebar-quota-tail-setting"
    >
      <div className="mb-3">
        <h2 className="text-sm font-semibold text-foreground" id={titleId}>
          {t(m.sidebarQuotaTitle)}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(m.sidebarQuotaDescription)}
        </p>
      </div>

      <div
        aria-label={t(m.sidebarQuotaGroupAria)}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
        role="radiogroup"
      >
        {OPTIONS.map((option, index) => {
          const active = mode === option.value;
          return (
            <button
              aria-checked={active}
              className={cn(
                "flex cursor-pointer flex-col items-start rounded-lg border px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active
                  ? "border-foreground/50 bg-app-selected text-foreground shadow-xs"
                  : "border-border/80 bg-background/60 text-muted-foreground hover:border-border-strong hover:bg-app-hover/60 hover:text-foreground",
              )}
              data-option={option.value}
              data-testid={`sidebar-quota-option-${option.value}`}
              key={option.value}
              onClick={() => writeSidebarQuotaBadgeMode(option.value)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              ref={(node) => {
                radioRefs.current[index] = node;
              }}
              role="radio"
              tabIndex={active ? 0 : -1}
              type="button"
            >
              <span className="flex w-full items-center justify-between gap-2 text-xs font-medium text-foreground">
                <span className="truncate">{t(option.label)}</span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-2 shrink-0 rounded-full border",
                    active
                      ? "border-foreground bg-foreground"
                      : "border-muted-foreground/45 bg-transparent",
                  )}
                />
              </span>
              <span className="mt-1 text-[11px] leading-snug text-muted-foreground">
                {t(option.hint)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
