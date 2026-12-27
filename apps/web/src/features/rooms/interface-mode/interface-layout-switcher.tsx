import { Tick02Icon } from "@hugeicons/core-free-icons";
import { type KeyboardEvent, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { InterfaceMode } from "./discovery";
import { interfaceLayoutMessages as m } from "./interface-layout.messages";
import { useInterfaceMode } from "./workspace-context";

interface LayoutCardOption {
  readonly mode: InterfaceMode;
  readonly title: typeof m.everydayMode | typeof m.engineeringMode;
  readonly summary: typeof m.everydaySummary | typeof m.engineeringSummary;
}

const LAYOUT_OPTIONS: readonly LayoutCardOption[] = [
  {
    mode: "simple",
    title: m.everydayMode,
    summary: m.everydaySummary,
  },
  {
    mode: "expert",
    title: m.engineeringMode,
    summary: m.engineeringSummary,
  },
];

function LayoutWireframe({ kind }: { readonly kind: InterfaceMode }) {
  const isEveryday = kind === "simple";
  return (
    <div
      aria-hidden="true"
      className="relative w-20 shrink-0 overflow-hidden rounded-md border border-border/75 bg-app-canvas/85 p-1"
    >
      <svg
        className="block h-10 w-full"
        fill="none"
        viewBox="0 0 232 76"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Slim Primary Rail */}
        <rect
          fill="currentColor"
          height="68"
          opacity="0.06"
          rx="4"
          width="16"
          x="4"
          y="4"
        />
        <circle cx="12" cy="14" fill="currentColor" opacity="0.45" r="2.5" />
        <circle cx="12" cy="24" fill="currentColor" opacity="0.22" r="2.2" />
        <circle cx="12" cy="34" fill="currentColor" opacity="0.22" r="2.2" />
        <circle cx="12" cy="44" fill="currentColor" opacity="0.22" r="2.2" />
        {!isEveryday ? (
          <>
            <circle
              cx="12"
              cy="54"
              fill="currentColor"
              opacity="0.22"
              r="2.2"
            />
            <rect
              fill="currentColor"
              height="2"
              opacity="0.16"
              rx="1"
              width="8"
              x="8"
              y="60"
            />
          </>
        ) : null}
        <circle cx="12" cy="66" fill="currentColor" opacity="0.32" r="2.4" />

        {/* Secondary Sidebar */}
        <rect
          fill="currentColor"
          height="68"
          opacity="0.045"
          rx="4"
          width="46"
          x="24"
          y="4"
        />
        <rect
          fill="currentColor"
          height="7"
          opacity="0.14"
          rx="2.5"
          width="38"
          x="28"
          y="9"
        />
        <rect
          fill="currentColor"
          height="5"
          opacity="0.28"
          rx="2"
          width="34"
          x="28"
          y="21"
        />
        <rect
          fill="currentColor"
          height="5"
          opacity="0.14"
          rx="2"
          width="28"
          x="28"
          y="30"
        />
        <rect
          fill="currentColor"
          height="5"
          opacity="0.14"
          rx="2"
          width="32"
          x="28"
          y="39"
        />
        {!isEveryday ? (
          <>
            {/* Nested channel/sub-chat rows in Engineering */}
            <rect
              fill="currentColor"
              height="3.5"
              opacity="0.16"
              rx="1.5"
              width="24"
              x="34"
              y="48"
            />
            <rect
              fill="currentColor"
              height="3.5"
              opacity="0.14"
              rx="1.5"
              width="20"
              x="34"
              y="55"
            />
            <rect
              fill="currentColor"
              height="3.5"
              opacity="0.12"
              rx="1.5"
              width="26"
              x="34"
              y="62"
            />
          </>
        ) : null}

        {/* Main Chat Surface */}
        <rect
          fill="currentColor"
          height="68"
          opacity="0.03"
          rx="4"
          width={isEveryday ? "92" : "82"}
          x="74"
          y="4"
        />
        {/* Chat header pill */}
        <rect
          fill="currentColor"
          height="5"
          opacity="0.26"
          rx="2.5"
          width="34"
          x="80"
          y="10"
        />
        {/* Chat message lines */}
        <rect
          fill="currentColor"
          height="5"
          opacity="0.14"
          rx="2"
          width="54"
          x="80"
          y="23"
        />
        <rect
          fill="currentColor"
          height="4"
          opacity="0.1"
          rx="2"
          width="42"
          x="80"
          y="31"
        />
        <rect
          fill="currentColor"
          height="5"
          opacity="0.2"
          rx="2"
          width="44"
          x={isEveryday ? "116" : "106"}
          y="42"
        />
        {/* Composer dock */}
        <rect
          height="10"
          rx="4"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="1"
          width={isEveryday ? "80" : "70"}
          x="80"
          y="57"
        />

        {/* Right Workspace / Artifact Preview Panel */}
        <rect
          fill="currentColor"
          height="68"
          opacity="0.055"
          rx="4"
          width={isEveryday ? "58" : "68"}
          x={isEveryday ? "170" : "160"}
          y="4"
        />
        {isEveryday ? (
          <>
            {/* Clean document preview sheet */}
            <rect
              fill="currentColor"
              height="5"
              opacity="0.28"
              rx="2"
              width="26"
              x="176"
              y="10"
            />
            <rect
              fill="currentColor"
              height="3.5"
              opacity="0.14"
              rx="1.5"
              width="44"
              x="176"
              y="22"
            />
            <rect
              fill="currentColor"
              height="3.5"
              opacity="0.12"
              rx="1.5"
              width="38"
              x="176"
              y="29"
            />
            <rect
              fill="currentColor"
              height="24"
              opacity="0.09"
              rx="3"
              width="46"
              x="176"
              y="39"
            />
          </>
        ) : (
          <>
            {/* Engineering multi-tab strip + terminal split */}
            <rect
              fill="currentColor"
              height="5"
              opacity="0.28"
              rx="2"
              width="16"
              x="165"
              y="10"
            />
            <rect
              fill="currentColor"
              height="5"
              opacity="0.15"
              rx="2"
              width="16"
              x="184"
              y="10"
            />
            <rect
              fill="currentColor"
              height="5"
              opacity="0.15"
              rx="2"
              width="16"
              x="203"
              y="10"
            />
            <rect
              fill="currentColor"
              height="22"
              opacity="0.1"
              rx="3"
              width="58"
              x="165"
              y="20"
            />
            <rect
              fill="currentColor"
              height="20"
              opacity="0.16"
              rx="3"
              width="58"
              x="165"
              y="46"
            />
            <rect
              fill="currentColor"
              height="2.5"
              opacity="0.4"
              rx="1"
              width="22"
              x="170"
              y="52"
            />
            <rect
              fill="currentColor"
              height="2.5"
              opacity="0.26"
              rx="1"
              width="34"
              x="170"
              y="58"
            />
          </>
        )}
      </svg>
    </div>
  );
}

/**
 * Raycast x Orca Dual-Card Interface Layout Switcher mounted at the top of
 * `Settings > General`. Must stay strictly inside the lazy-loaded settings
 * route chunk (never statically imported by Room Chat).
 */
export function InterfaceLayoutSwitcher() {
  const t = useT();
  const mode = useInterfaceMode();
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (!mode) return null;

  const activeMode: InterfaceMode = mode.simple ? "simple" : "expert";

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % LAYOUT_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + LAYOUT_OPTIONS.length) % LAYOUT_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = LAYOUT_OPTIONS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextOption = LAYOUT_OPTIONS[nextIndex];
    if (!nextOption) return;
    mode?.choose(nextOption.mode);
    cardRefs.current[nextIndex]?.focus();
  }

  return (
    <section
      aria-labelledby="interface-layout-switcher-heading"
      className="space-y-2"
      data-testid="interface-layout-switcher"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-1">
        <h2
          className="text-xs font-medium text-muted-foreground"
          id="interface-layout-switcher-heading"
        >
          {t(m.sectionTitle)}
        </h2>
        <p className="text-[11px] text-app-muted">{t(m.sectionDescription)}</p>
      </div>
      <div
        aria-labelledby="interface-layout-switcher-heading"
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
        role="radiogroup"
      >
        {LAYOUT_OPTIONS.map((option, index) => {
          const selected = activeMode === option.mode;
          return (
            <button
              aria-checked={selected}
              className={cn(
                "group flex min-w-0 items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selected
                  ? "border-foreground/35 bg-app-surface shadow-sm"
                  : "border-border/80 bg-app-surface-soft/55 hover:border-foreground/20 hover:bg-app-surface",
              )}
              data-layout-option={option.mode}
              data-selected={selected ? "true" : "false"}
              data-testid={`interface-layout-card-${option.mode}`}
              key={option.mode}
              onClick={() => mode.choose(option.mode)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              ref={(node) => {
                cardRefs.current[index] = node;
              }}
              role="radio"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              <LayoutWireframe kind={option.mode} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    {t(option.title)}
                  </span>
                  {selected ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground px-2 py-0.5 text-[11px] font-medium leading-none text-background"
                      data-testid={`interface-layout-active-${option.mode}`}
                    >
                      <Icon icon={Tick02Icon} size={11} />
                      <span>{t(m.activeBadge)}</span>
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="size-4 shrink-0 rounded-full border border-foreground/30 transition-colors motion-reduce:transition-none group-hover:border-foreground/55"
                    />
                  )}
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-app-muted">
                  {t(option.summary)}
                </p>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
