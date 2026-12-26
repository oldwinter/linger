import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Pulse01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { EventUpgradeAdvisorCard } from "@/features/routines/event-upgrade-advisor-card";
import { routineDisplayName } from "@/features/routines/routines-model";
import { routinesHubMessages as m } from "@/features/routines/routines-page.messages";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { roomRoutinesQueryOptions } from "../room-queries";

import { useRoomTransientState } from "./use-room-transient-state";

const COMPACT_VIEWPORT_QUERY = "(max-width: 639px)";

function readIsCompactViewport(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(COMPACT_VIEWPORT_QUERY).matches;
}

/**
 * Lightweight inline card at the top of a Room conversation whenever an
 * enabled Automation in this Room is polling a connected external source and
 * can be switched to real-time event triggers in one click.
 *
 * On narrow mobile viewports, starts collapsed to a single-row bar so it never
 * permanently crowds out the chat transcript.
 */
export function RoomEventUpgradeBanner({
  client,
  roomArchived = false,
  roomId,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly roomArchived?: boolean;
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const [compactViewport, setCompactViewport] = useState(readIsCompactViewport);
  const [mobileExpanded, setMobileExpanded] = useRoomTransientState(
    tenantId,
    roomId,
    false,
  );

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia(COMPACT_VIEWPORT_QUERY);
    const sync = () => setCompactViewport(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  const query = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, roomId),
    enabled: !roomArchived,
  });

  if (roomArchived) return null;

  const items = Array.isArray(query.data?.items) ? query.data.items : [];
  const candidate = items.find(
    (routine) =>
      routine != null &&
      routine.enabled &&
      routine.event_upgrade_suggestion != null,
  );

  if (!candidate) return null;

  const displayName = routineDisplayName(candidate, t(m.untitledAutomation));

  if (compactViewport && !mobileExpanded) {
    return (
      <div
        className="mx-auto w-full max-w-3xl px-3 pt-2"
        data-testid="room-event-upgrade-banner"
      >
        <button
          aria-expanded={false}
          className="flex w-full items-center gap-2 rounded-lg border border-border bg-app-surface-soft/90 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="room-event-upgrade-banner-toggle"
          onClick={() => setMobileExpanded(true)}
          type="button"
        >
          <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border bg-card text-(--app-info)">
            <Icon icon={Pulse01Icon} size={12} />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {t(m.roomUpgradeBannerTarget, { name: displayName })}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted-foreground">
            <span>{t(m.eventUpgradeExpandBanner)}</span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="mx-auto w-full max-w-3xl px-4 pt-3"
      data-testid="room-event-upgrade-banner"
    >
      <div className="relative">
        <EventUpgradeAdvisorCard
          client={client}
          compact
          key={`${roomId}:${candidate.id}`}
          routine={candidate}
          showTargetName
          tenantId={tenantId}
        />
        {compactViewport ? (
          <div className="mt-1 flex justify-end">
            <button
              aria-expanded={true}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="room-event-upgrade-banner-toggle"
              onClick={() => setMobileExpanded(false)}
              type="button"
            >
              <span>{t(m.eventUpgradeCollapseBanner)}</span>
              <Icon icon={ArrowUp01Icon} size={12} />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
