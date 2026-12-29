import { Flag01Icon, Idea01Icon, Sun03Icon } from "@hugeicons/core-free-icons";
import { useRef, type KeyboardEvent } from "react";
import { Link } from "react-router";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { personalPulseMessages as m } from "./personal-pulse.messages";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";

export type PersonalPulseSection = "moments" | "ideas" | "goals";

interface PulseNavItem {
  readonly icon: IconSvgElement;
  readonly id: PersonalPulseSection;
  readonly label: Message<string>;
}

const PULSE_NAV_ITEMS: readonly PulseNavItem[] = [
  { id: "moments", icon: Sun03Icon, label: m.navMoments },
  { id: "ideas", icon: Idea01Icon, label: m.navIdeas },
  { id: "goals", icon: Flag01Icon, label: m.navGoals },
] as const;

export function PersonalPulseNav({
  active,
  generating = false,
  tenantId,
}: {
  readonly active: PersonalPulseSection;
  readonly generating?: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const linkRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const encodedTenant = encodeURIComponent(tenantId);

  function handleKeyDown(
    event: KeyboardEvent<HTMLAnchorElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % PULSE_NAV_ITEMS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + PULSE_NAV_ITEMS.length) % PULSE_NAV_ITEMS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = PULSE_NAV_ITEMS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    linkRefs.current[nextIndex]?.focus();
  }

  return (
    <nav
      aria-label={t(m.pulseNavigation)}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border/70"
    >
      <div className="-mb-px -ml-3 flex max-w-full items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {PULSE_NAV_ITEMS.map((item, index) => {
          const isActive = item.id === active;
          return (
            <Link
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "relative inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 pb-2.5 pt-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
                isActive
                  ? "font-medium text-foreground"
                  : "font-normal text-muted-foreground hover:text-foreground",
              )}
              data-voice-readonly=""
              key={item.id}
              onKeyDown={(event) => handleKeyDown(event, index)}
              ref={(node) => {
                linkRefs.current[index] = node;
              }}
              to={`/t/${encodedTenant}/${item.id}`}
            >
              <Icon className="shrink-0" icon={item.icon} size={15} />
              <span>{t(item.label)}</span>
              {isActive ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-foreground"
                />
              ) : null}
            </Link>
          );
        })}
      </div>

      {generating ? (
        <div
          className="inline-flex shrink-0 items-center gap-2 pb-2 text-xs text-muted-foreground"
          data-testid="pulse-nav-generating"
        >
          <CalmStatusDot size="xs" tone="running" />
          <span>{t(v2m.navGeneratingHint)}</span>
        </div>
      ) : null}
    </nav>
  );
}
