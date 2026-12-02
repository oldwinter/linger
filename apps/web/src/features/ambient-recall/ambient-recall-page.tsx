import {
  EyeIcon,
  FlashIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";

import { ambientRecallStrings as m } from "./ambient-recall.messages";
import { AmbientSentinelPanel } from "./ambient-sentinel-panel";
import { createDesktopAmbientRecallApi, type AmbientRecallApi } from "./api";
import {
  screenRecallSnapshotQueryOptions,
  sentinelSnapshotQueryOptions,
} from "./queries";
import { ScreenRecallPanel } from "./screen-recall-panel";
import type { SentinelDecisionAction, SentinelTriggerRecord } from "./types";

type AmbientRecallTab = "sentinel" | "screen-recall";

export interface AmbientRecallPageProps {
  /** Optional API adapter override for tests or custom desktop transports. */
  readonly api?: AmbientRecallApi;
  readonly initialTab?: AmbientRecallTab;
  readonly onTriggerQuickAction?: (
    trigger: SentinelTriggerRecord,
    action: SentinelDecisionAction,
  ) => void;
}

/**
 * Lazy-loadable hub combining Feature #6 (24/7 Local Ambient Sentinel) and
 * Feature #7 (100% Local Screen Recall). Persists nothing in browser web
 * storage and runs exclusively against the local Desktop IPC bridge.
 */
export function AmbientRecallPage({
  api: injectedApi,
  initialTab = "sentinel",
  onTriggerQuickAction,
}: AmbientRecallPageProps = {}) {
  const t = useT();
  const api = useMemo(
    () => injectedApi ?? createDesktopAmbientRecallApi(),
    [injectedApi],
  );
  const available = api.isAvailable();
  const [activeTab, setActiveTab] = useState<AmbientRecallTab>(initialTab);

  const sentinelQuery = useQuery({
    ...sentinelSnapshotQueryOptions(api),
    enabled: available,
  });
  const recallQuery = useQuery({
    ...screenRecallSnapshotQueryOptions(api),
    enabled: available,
  });

  const tabs: readonly SegmentedTab<AmbientRecallTab>[] = [
    {
      id: "sentinel",
      label: (
        <span className="inline-flex items-center gap-1.5">
          <Icon icon={FlashIcon} size={14} />
          {t(m.tabSentinel)}
        </span>
      ),
    },
    {
      id: "screen-recall",
      label: (
        <span className="inline-flex items-center gap-1.5">
          <Icon icon={EyeIcon} size={14} />
          {t(m.tabScreenRecall)}
        </span>
      ),
    },
  ];

  function handleRefresh() {
    void sentinelQuery.refetch();
    void recallQuery.refetch();
  }

  const isFetching = sentinelQuery.isFetching || recallQuery.isFetching;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-col space-y-5 pb-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl text-foreground">{t(m.pageTitle)}</h1>
          <p className="text-sm text-muted-foreground">{t(m.pageSubtitle)}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {available ? (
            <>
              <SegmentedTabs
                items={tabs}
                label={t(m.tabsLabel)}
                onChange={setActiveTab}
                value={activeTab}
              />
              <Button
                aria-label={t(m.refresh)}
                loading={isFetching}
                onClick={handleRefresh}
                size="compact"
                tone="secondary"
              >
                {isFetching ? null : <Icon icon={RefreshIcon} size={13} />}
                {t(m.refresh)}
              </Button>
            </>
          ) : null}
        </div>
      </header>

      {!available ? (
        <section
          aria-label={t(m.desktopOnlyTitle)}
          className="flex flex-col items-center rounded-xl border border-border bg-card px-6 py-12 text-center"
          data-desktop-only-state
        >
          <span className="flex size-14 items-center justify-center rounded-2xl bg-muted text-foreground shadow-outline">
            <Icon icon={Shield01Icon} size={24} />
          </span>
          <h2 className="mt-4 text-lg text-foreground">
            {t(m.desktopOnlyTitle)}
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
            {t(m.desktopOnlyBody)}
          </p>
        </section>
      ) : activeTab === "sentinel" ? (
        sentinelQuery.isError ? (
          <LoadErrorCard
            body={t(m.loadErrorBody)}
            onRetry={handleRefresh}
            retryLabel={t(m.retry)}
            title={t(m.loadErrorTitle)}
          />
        ) : sentinelQuery.data ? (
          <AmbientSentinelPanel
            api={api}
            onQuickAction={onTriggerQuickAction}
            snapshot={sentinelQuery.data}
          />
        ) : (
          <LoadingSkeleton label={t(m.loading)} />
        )
      ) : recallQuery.isError ? (
        <LoadErrorCard
          body={t(m.loadErrorBody)}
          onRetry={handleRefresh}
          retryLabel={t(m.retry)}
          title={t(m.loadErrorTitle)}
        />
      ) : recallQuery.data ? (
        <ScreenRecallPanel api={api} snapshot={recallQuery.data} />
      ) : (
        <LoadingSkeleton label={t(m.loading)} />
      )}
    </div>
  );
}

function LoadErrorCard({
  body,
  onRetry,
  retryLabel,
  title,
}: {
  readonly body: string;
  readonly onRetry: () => void;
  readonly retryLabel: string;
  readonly title: string;
}) {
  return (
    <section
      aria-label={title}
      className="flex flex-col items-center rounded-xl border border-border bg-card px-6 py-10 text-center"
    >
      <h2 className="text-base font-medium text-foreground">{title}</h2>
      <p className="mt-1.5 max-w-md text-sm text-muted-foreground">{body}</p>
      <Button
        className="mt-4"
        onClick={onRetry}
        size="compact"
        tone="secondary"
      >
        <Icon icon={RefreshIcon} size={13} />
        {retryLabel}
      </Button>
    </section>
  );
}

function LoadingSkeleton({ label }: { readonly label: string }) {
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="space-y-4"
      role="status"
    >
      <span className="sr-only">{label}…</span>
      <Skeleton className="h-24 w-full rounded-xl" />
      <Skeleton className="h-32 w-full rounded-xl" />
      <Skeleton className="h-48 w-full rounded-xl" />
    </div>
  );
}

export default AmbientRecallPage;
