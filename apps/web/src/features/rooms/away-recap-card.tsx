import { ArrowRight01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  awayRecap,
  awayRecapVisible,
  readAwayRecapDismissal,
  writeAwayRecapDismissal,
  type AwayRecap,
} from "./away-recap";
import { roomListMessages as m } from "./room-list.messages";

export interface AwayRecapCatchUp {
  ariaLabel: string;
  count: number;
  label: string;
  onClick?: () => void;
}

/**
 * Compact 1-line Catch-Up strip above Another Me that summarizes unread
 * activity without duplicating Room preview rows already listed below.
 */
export function AwayRecapCard({
  accountId,
  activeRoomId,
  catchUp,
  dismissedAt: controlledDismissedAt,
  onDismiss,
  rooms,
  tenantId,
}: {
  accountId?: string;
  activeRoomId?: string;
  catchUp?: AwayRecapCatchUp;
  dismissedAt?: string | null;
  onDismiss?: (cutoff: string) => void;
  rooms: readonly TeamHubRoomListItem[];
  tenantId: string;
}) {
  const t = useT();
  const recap = useMemo(
    () => awayRecap(rooms, activeRoomId),
    [activeRoomId, rooms],
  );
  const [localDismissedAt, setLocalDismissedAt] = useState<string | null>(() =>
    readAwayRecapDismissal(accountId, tenantId),
  );
  const dismissedAt = onDismiss
    ? (controlledDismissedAt ?? null)
    : localDismissedAt;
  if (!awayRecapVisible(recap, dismissedAt)) return null;
  function dismiss() {
    // A recap whose Rooms carry no usable timestamp still dismisses for the
    // session and until later activity arrives.
    const cutoff = recap.newestAt ?? new Date().toISOString();
    if (onDismiss) {
      onDismiss(cutoff);
      return;
    }
    writeAwayRecapDismissal(accountId, tenantId, cutoff);
    setLocalDismissedAt(cutoff);
  }
  const catchUpLink: AwayRecapCatchUp = catchUp ?? {
    ariaLabel: t(m.catchUpChats, { count: recap.roomCount }),
    count: recap.roomCount,
    label: t(m.catchUp),
  };
  return (
    <section
      aria-label={t(m.awayRecapTitle)}
      className="flex min-h-8 items-center gap-1 rounded-lg bg-app-surface pl-2.5 pr-1 text-xs shadow-outline"
      data-testid="away-recap-strip"
    >
      <Link
        aria-label={catchUpLink.ariaLabel}
        className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-md py-1.5 text-left transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={catchUpLink.onClick}
        to={`/t/${tenantId}/rooms/catch-up`}
      >
        <span className="min-w-0 truncate text-app-muted">
          <span className="font-medium text-foreground">
            {summaryText(recap, t)}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-foreground">
          <span>{catchUpLink.label}</span>
          <Icon className="text-app-muted" icon={ArrowRight01Icon} size={13} />
        </span>
      </Link>
      <button
        aria-label={t(m.dismissRecap)}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        data-voice-close
        onClick={dismiss}
        title={t(m.dismiss)}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={13} />
      </button>
    </section>
  );
}

function summaryText(recap: AwayRecap, t: ReturnType<typeof useT>) {
  const messages = t(m.awayRecapNewMessages, { count: recap.messageCount });
  if (recap.mentionCount === 0) {
    return t(m.awayRecapStripSummary, { messages });
  }
  return t(m.awayRecapStripSummaryWithMentions, {
    mentions: t(m.awayRecapMentions, { count: recap.mentionCount }),
    messages,
  });
}
