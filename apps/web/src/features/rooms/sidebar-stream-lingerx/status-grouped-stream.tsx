import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CalmStatusDot } from "../calm-status-lingerx/calm-status-dot";
import type { CalmStatusTone } from "../calm-status-lingerx/calm-status-model";
import { resolveStatusBucketMessage } from "./sidebar-stream-labels";
import { sidebarStreamMessages as m } from "./sidebar-stream.messages";
import type {
  StatusStreamBucket,
  StatusStreamBucketId,
} from "./status-stream-model";

function bucketDotTone(bucket: StatusStreamBucket): CalmStatusTone {
  if (bucket.id === "needs-attention") {
    return bucket.hasFailed ? "error" : "attention";
  }
  if (bucket.id === "in-progress") return "running";
  return "idle";
}

export function StatusViewModeChip({
  menuOpen,
  onOpenMenu,
  onSwitchToDefault,
}: {
  readonly menuOpen: boolean;
  readonly onOpenMenu: () => void;
  readonly onSwitchToDefault: () => void;
}) {
  const t = useT();
  return (
    <span
      className="inline-flex h-[22px] max-w-full shrink-0 items-center overflow-hidden rounded-full border border-border/80 bg-app-hover/85 text-[11px] leading-none font-medium text-app-ink transition-colors"
      data-testid="sidebar-status-view-chip"
    >
      <button
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        className="flex h-full min-w-0 items-center gap-1 overflow-hidden rounded-l-full pr-1 pl-2 text-left whitespace-nowrap transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sidebar-status-view-chip-trigger"
        onClick={(event) => {
          event.stopPropagation();
          onOpenMenu();
        }}
        type="button"
      >
        <span className="whitespace-nowrap">{t(m.statusViewChipLabel)}</span>
      </button>
      <button
        aria-label={t(m.statusViewSwitchBack)}
        className="flex h-full w-5 shrink-0 items-center justify-center rounded-r-full pr-0.5 text-app-muted transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sidebar-status-view-chip-reset"
        data-voice-close=""
        onClick={(event) => {
          event.stopPropagation();
          onSwitchToDefault();
        }}
        title={t(m.statusViewSwitchBack)}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={10} />
      </button>
    </span>
  );
}

export function StatusGroupedSidebarStream({
  buckets,
  collapsedBuckets,
  onToggleBucket,
  renderRoom,
}: {
  readonly buckets: readonly StatusStreamBucket[];
  readonly collapsedBuckets: Readonly<
    Partial<Record<StatusStreamBucketId, boolean>>
  >;
  readonly onToggleBucket: (bucketId: StatusStreamBucketId) => void;
  readonly renderRoom: (room: TeamHubRoomListItem, index: number) => ReactNode;
}) {
  const t = useT();
  const nonEmptyBuckets = buckets.filter((bucket) => bucket.rooms.length > 0);
  if (nonEmptyBuckets.length === 0) return null;

  return (
    <div className="space-y-1.5" data-testid="sidebar-status-grouped-stream">
      {nonEmptyBuckets.map((bucket) => {
        const label = t(resolveStatusBucketMessage(bucket.id));
        const collapsed = Boolean(collapsedBuckets[bucket.id]);
        const tone = bucketDotTone(bucket);

        return (
          <div
            className="space-y-0.5 pt-1 first:pt-0"
            data-status-bucket={bucket.id}
            data-testid={`status-bucket-${bucket.id}`}
            key={bucket.id}
          >
            <div className="flex min-h-6 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-muted/50">
              <button
                aria-expanded={!collapsed}
                aria-label={t(m.statusBucketAria, {
                  count: bucket.rooms.length,
                  label,
                })}
                className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] leading-4 font-medium tracking-wide text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`status-bucket-toggle-${bucket.id}`}
                onClick={() => onToggleBucket(bucket.id)}
                type="button"
              >
                <Icon
                  className={cn(
                    "size-3 shrink-0 transition-transform duration-150",
                    collapsed ? "-rotate-90" : "",
                  )}
                  icon={ArrowDown01Icon}
                  size={12}
                />
                <CalmStatusDot halo={false} size="xs" tone={tone} />
                <span className="min-w-0 truncate">{label}</span>
                <span
                  className="ml-auto shrink-0 text-[11px] leading-none font-medium tabular-nums text-app-muted"
                  data-testid={`status-bucket-count-${bucket.id}`}
                >
                  {bucket.rooms.length}
                </span>
              </button>
            </div>
            {collapsed ? null : (
              <div className="space-y-1">
                {bucket.rooms.map((room, index) => renderRoom(room, index))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ActiveHiddenSectionFallback({
  children,
}: {
  readonly children: ReactNode;
}) {
  const t = useT();
  return (
    <div
      className="space-y-1 rounded-lg border border-border/60 bg-app-surface-soft/50 p-1"
      data-testid="sidebar-active-room-echo"
    >
      <div className="flex items-center justify-between gap-1 px-1.5 pt-0.5 text-[10px] leading-4 font-medium text-app-muted">
        <span className="truncate">{t(m.activeFallbackLabel)}</span>
        <span className="shrink-0 opacity-80">{t(m.activeFallbackHint)}</span>
      </div>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

export function HiddenSectionsNoticeBar({
  hiddenCount,
  onOpenCustomize,
}: {
  readonly hiddenCount: number;
  readonly onOpenCustomize: () => void;
}) {
  const t = useT();
  if (hiddenCount <= 0) return null;
  return (
    <div
      className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-[11px] leading-4 text-app-muted"
      data-testid="sidebar-hidden-sections-notice"
    >
      <span className="min-w-0 truncate tabular-nums">
        {t(m.hiddenSectionsSummary, { count: hiddenCount })}
      </span>
      <button
        className="shrink-0 font-medium text-app-ink underline underline-offset-2 transition-colors hover:text-app-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sidebar-hidden-sections-manage"
        onClick={onOpenCustomize}
        type="button"
      >
        {t(m.manageHiddenSections)}
      </button>
    </div>
  );
}
