import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckListIcon,
} from "@hugeicons/core-free-icons";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import {
  Suspense,
  useCallback,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { Icon } from "@/components/ui/icon";
import { teamHubIdentityQueryKey } from "@/features/rooms/bootstrap-queries";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { workItemClarityMessages as cm } from "./work-item-clarity.messages";

type AcceptanceReviewData = components["schemas"]["WorkItemAcceptance"];
interface CachedIdentityData {
  readonly account?: { readonly id?: string };
}

/**
 * Passively subscribes to an existing React Query cache entry without creating
 * an observer or clobbering another component's `queryFn` on invalidation.
 */
function usePassiveQueryData<T>(queryKey: readonly unknown[]): T | undefined {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const keyHash = hashKey(queryKey);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      cache.subscribe((event) => {
        if (event.query.queryHash === keyHash) {
          onStoreChange();
        }
      }),
    [cache, keyHash],
  );

  const getSnapshot = useCallback(
    () => cache.get<T>(keyHash)?.state.data,
    [cache, keyHash],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Orca-grade controlled disclosure card for Work Item completion criteria
 * ("Done Means" / acceptance checklist).
 *
 * Reads existing React Query caches passively so the collapsed state triggers
 * zero network requests; the lazy review surface mounts only after the user
 * explicitly expands the card.
 */
export function WorkItemDoneMeansCard({
  heading,
  item,
  renderReview,
}: {
  readonly heading: string;
  readonly item: TeamHubWorkItem;
  readonly renderReview: () => ReactNode;
}) {
  const t = useT();
  const [openItemId, setOpenItemId] = useState<string | null>(null);
  const open = openItemId === item.id;
  const contentId = useId();

  const cachedIdentity = usePassiveQueryData<CachedIdentityData>(
    teamHubIdentityQueryKey,
  );
  const accountId = cachedIdentity?.account?.id;
  const cachedAcceptance = usePassiveQueryData<AcceptanceReviewData>([
    "teamhub",
    item.tenant_id,
    "work-items",
    "acceptance",
    accountId,
    item.id,
  ]);

  const rows = cachedAcceptance?.rows;
  const evidence = cachedAcceptance?.evidence ?? [];
  const totalCount = Array.isArray(rows) ? rows.length : 0;
  const passedCount = Array.isArray(rows)
    ? rows.filter(
        (row) =>
          row.status === "passed" &&
          evidence.some((entry) => entry.key === row.evidence_key),
      ).length
    : 0;

  return (
    <section
      className="min-w-0 rounded-xl border border-border bg-card text-xs text-foreground [overflow-wrap:anywhere]"
      data-testid="work-item-done-means-card"
    >
      <button
        aria-controls={contentId}
        aria-expanded={open}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-app-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          open && "rounded-b-none border-b border-border/70",
        )}
        data-testid="work-item-done-means-toggle"
        onClick={() =>
          setOpenItemId((prev) => (prev === item.id ? null : item.id))
        }
        title={open ? t(cm.doneMeansCollapseAria) : t(cm.doneMeansExpandAria)}
        type="button"
      >
        <Icon
          className="shrink-0 text-app-muted"
          icon={CheckListIcon}
          size={15}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-medium text-foreground">
            {heading}
          </span>
          <span className="block text-[11px] text-app-muted">
            {t(cm.doneMeansSubtitle)}
          </span>
        </span>
        {totalCount > 0 ? (
          <span
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
              passedCount === totalCount
                ? "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                : "bg-muted text-muted-foreground",
            )}
            data-testid="work-item-done-means-progress"
          >
            {t(cm.doneMeansProgressBadge, {
              passed: passedCount,
              total: totalCount,
            })}
          </span>
        ) : (
          <span className="hidden shrink-0 text-[11px] text-app-subtle sm:inline">
            {t(cm.doneMeansReadyHint)}
          </span>
        )}
        <Icon
          className="shrink-0 text-app-muted"
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={13}
        />
      </button>

      {open ? (
        <div
          className="px-3 py-2.5"
          data-testid="work-item-done-means-body"
          id={contentId}
        >
          <Suspense
            fallback={
              <p className="text-xs text-app-muted" role="status">
                {t(commonMessages.loading)}
              </p>
            }
          >
            {renderReview()}
          </Suspense>
        </div>
      ) : null}
    </section>
  );
}
