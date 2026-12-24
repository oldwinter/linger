import "./memory.css";
import { useQuery } from "@tanstack/react-query";
import {
  HierarchySquare01Icon,
  Loading03Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { lazy, Suspense, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  filterWikiGraph,
  useWikiDisplayState,
} from "@/features/wiki/wiki-display-state";
import { WikiBack } from "@/features/wiki/wiki-home-page";
import { usePersonalWikiRefresh } from "@/features/wiki/wiki-refresh";
import { wikiPreviewPages } from "@/features/wiki/wiki-preview-pages";
import { graphWithPagesBeingWritten } from "./graph-being-written";
import {
  WikiRefreshBanner,
  WikiRefreshFailureNotice,
} from "@/features/wiki/wiki-refresh-status";
import { useAnotherMeActorId } from "@/features/wiki/wiki-working-card";
import { isCalendarDay } from "./day-review";
import { wikiMessages } from "@/features/wiki/wiki.messages";
import { WikiFlashbackCard } from "./wiki-flashback-card";
import {
  type NodeMoment,
  nodeMoments,
  parseEmbeddedWikiGraph,
  type TimeGranularity,
} from "./wiki-graph-model";
import { usePeriodReports, type PeriodReportKind } from "./wiki-period-reports";
import { WikiReportStream } from "./wiki-report-stream";
import { wikiTimelineMessages as m } from "./wiki-timeline.messages";

const DailyPanel = lazy(async () => {
  const { WikiGraphDailyPanel } = await import("./wiki-graph-daily-panel");
  return { default: WikiGraphDailyPanel };
});

// TeamHub names this state with a code, so it can be worded in the language
// on screen; any other error keeps the words it arrived with.
function graphErrorText(error: Error, t: Translate) {
  if (error instanceof TeamHubError && error.code === "GRAPH_UNAVAILABLE") {
    return t(m.graphUnavailable);
  }
  return error.message || t(m.unavailable);
}

// srcDoc does not inherit the API response headers. Restrict the fallback
// document before any markup from an older Memory service can load resources.
const graphPolicy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:; base-uri 'none'; form-action 'none'">`;

const noMoments = new Map<string, NodeMoment[]>();

export function WikiGraphPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const reportDay = searchParams.get("day") ?? searchParams.get("week");
  const reportKind: PeriodReportKind = searchParams.has("day")
    ? "daily"
    : "weekly";
  const selectedReport = isCalendarDay(reportDay)
    ? { kind: reportKind, day: reportDay }
    : undefined;
  const reports = usePeriodReports(tenantId, "daily");
  const anotherMe = useAnotherMeActorId(tenantId);
  const [granularity, setGranularity] = useState<TimeGranularity>("day");
  const [orderedDaysByKind, setOrderedDaysByKind] = useState<
    Partial<Record<PeriodReportKind, string[]>>
  >({});
  const refresh = usePersonalWikiRefresh(tenantId);
  const graph = useQuery({
    enabled: refresh.hasPublishedWiki,
    queryFn: () => client.getPersonalKnowledgeGraphVisualization(tenantId),
    queryKey: ["teamhub", tenantId, "personal-wiki", "graph"],
  });
  const display = useWikiDisplayState(tenantId);
  const parsedGraph = useMemo(
    () => (graph.data ? parseEmbeddedWikiGraph(graph.data) : undefined),
    [graph.data],
  );
  const writing = useMemo(() => {
    if (!parsedGraph || !refresh.preview) return undefined;
    const pages = wikiPreviewPages(refresh.preview);
    if (pages.length === 0) return undefined;
    return graphWithPagesBeingWritten(parsedGraph, pages);
  }, [parsedGraph, refresh.preview]);
  const liveGraph =
    writing && writing.arrived.length > 0 ? writing.graph : parsedGraph;
  const filteredGraph = useMemo(
    () =>
      liveGraph ? filterWikiGraph(liveGraph, display.decisions) : undefined,
    [liveGraph, display.decisions],
  );
  const timelineMoments = useMemo(
    () => (filteredGraph ? nodeMoments(filteredGraph) : undefined),
    [filteredGraph],
  );
  const graphBusy = refresh.refreshing || graph.isFetching;
  const arriving = writing?.arrived.at(-1);
  const arrivingLinks = arriving
    ? arriving.links.flatMap((id) => {
        const title = liveGraph?.nodes.find((node) => node.id === id)?.title;
        return title ? [title] : [];
      })
    : [];
  const statusFailed = Boolean(refresh.statusError && !graph.data);
  const timelineError =
    (statusFailed ? refresh.statusError : null) ?? graph.error;

  function selectReport(
    kind: PeriodReportKind,
    day: string,
    orderedDays?: string[],
  ) {
    if (orderedDays) {
      setOrderedDaysByKind((current) => ({ ...current, [kind]: orderedDays }));
    }
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("day");
      next.delete("week");
      next.set(kind === "daily" ? "day" : "week", day);
      return next;
    });
  }

  function closeReport() {
    if (!searchParams.has("day") && !searchParams.has("week")) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("day");
        next.delete("week");
        return next;
      },
      { replace: true },
    );
  }

  const isLoading =
    refresh.statusPending ||
    (refresh.hasPublishedWiki && graph.isPending) ||
    (refresh.initializing && !graph.data) ||
    (graphBusy && !graph.data && !timelineError);

  // Before the first Wiki generation there is no graph, but Memory may already
  // hold daily reports, and an empty stream shows the Daily report intro.
  const noWikiYet = !refresh.hasPublishedWiki && !graph.data;
  const showReportStream =
    !isLoading && !timelineError && (noWikiYet || Boolean(filteredGraph));

  const failureNotice = (
    <WikiRefreshFailureNotice {...refresh} tenantId={tenantId} />
  );

  return (
    <main className="workspace-content-viewport workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-app-surface [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-[820px] flex-1 flex-col px-4 pt-6 pb-16 md:px-8">
        <WikiBack />

        {!showReportStream ? (
          <div className="mb-6 flex items-center justify-between gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {t(wikiMessages.knowledgeGraph)}
            </h1>
            {failureNotice}
          </div>
        ) : null}

        <div className="mb-4 empty:mb-0">
          <WikiRefreshBanner {...refresh} agentActorId={anotherMe} />
        </div>
        {arriving ? (
          <p className="mb-4 text-sm text-foreground" role="status">
            {arriving.day
              ? t(m.arrivingOnDay, { day: arriving.day, name: arriving.name })
              : t(m.arrivingOnGraph, { name: arriving.name })}
            {arrivingLinks.length
              ? ` ${t(m.arrivingConnectsTo, {
                  links: arrivingLinks.join(t(wikiMessages.listSeparator)),
                })}`
              : ""}
          </p>
        ) : null}

        {/* A first build is worth saying; an ordinary load draws nothing, since
            Daily may turn out empty and show its intro instead. */}
        {isLoading ? (
          refresh.initializing ? (
            <div
              aria-busy="true"
              className="flex min-h-[360px] flex-1 items-center justify-center gap-2 text-sm text-app-muted"
            >
              <Icon
                icon={Loading03Icon}
                className="motion-safe:animate-spin"
                size={16}
              />
              <span className="town-shimmer-text">{t(m.generating)}</span>
            </div>
          ) : null
        ) : timelineError ? (
          <div
            aria-label={graphErrorText(timelineError, t)}
            className="flex min-h-[360px] flex-1 flex-col items-center justify-center text-center"
            role="alert"
          >
            <Icon
              icon={HierarchySquare01Icon}
              className="mb-3 text-app-muted"
              size={24}
            />
            <p className="text-sm text-app-danger">
              {graphErrorText(timelineError, t)}
            </p>
            <Button
              className="mt-3"
              disabled={
                statusFailed ? refresh.statusFetching : graph.isFetching
              }
              onClick={() => {
                if (statusFailed) {
                  void refresh.refetchStatus();
                  return;
                }
                void graph.refetch();
              }}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />{" "}
              {t(statusFailed ? commonMessages.retry : m.retryGraph)}
            </Button>
          </div>
        ) : showReportStream ? (
          <>
            <WikiFlashbackCard
              reports={reports.data}
              onOpen={(day) => selectReport("daily", day)}
            />
            <WikiReportStream
              granularity={granularity}
              headerNotice={failureNotice}
              key={tenantId}
              moments={timelineMoments ?? noMoments}
              onGranularityChange={(next) => {
                closeReport();
                setGranularity(next);
              }}
              onSelectReport={selectReport}
              pages={filteredGraph?.nodes ?? []}
              tenantId={tenantId}
            />
            {selectedReport ? (
              // Nothing shows while the report's code loads, so the stream keeps
              // its layout until the dialog opens over it.
              <Suspense fallback={null}>
                <DailyPanel
                  day={selectedReport.day}
                  key={tenantId}
                  kind={selectedReport.kind}
                  onClose={closeReport}
                  onNavigate={(day) => selectReport(selectedReport.kind, day)}
                  onOpenDay={
                    selectedReport.kind === "daily"
                      ? (next) => selectReport("daily", next)
                      : undefined
                  }
                  orderedDays={orderedDaysByKind[selectedReport.kind]}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
          </>
        ) : Object.values(display.decisions).includes("delete") ? (
          <p role="alert" className="py-4 text-sm text-app-muted">
            {t(m.hiddenPreferences)}
          </p>
        ) : (
          <iframe
            className="block min-h-[480px] w-full flex-1 border border-app-border bg-app-surface"
            key={tenantId}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={graph.data?.replace(
              /^(\s*<!doctype html>)?/iu,
              `$&${graphPolicy}`,
            )}
            title={t(m.graphFrame)}
          />
        )}
      </div>
    </main>
  );
}
