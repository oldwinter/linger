import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useT } from "@/i18n/use-translation";

import { wikiCollections } from "./wiki-display-state";
import { usePersonalWikiRefresh } from "./wiki-refresh";
import { wikiPreviewPath } from "./wiki-routes";
import { wikiSubpagesMessages as m } from "./wiki-subpages.messages";
import { wikiWritingPages, type WikiWritingPage } from "./wiki-writing-walk";

/**
 * Walks the pages Another Me has written in the current Wiki refresh, before
 * they are published. The first non-empty preview stays put so a later poll
 * does not skip the page you are reading.
 */
export function WikiWritingWalk() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <WikiWritingWalkContent key={tenantId} tenantId={tenantId} />;
}

function WikiWritingWalkContent({ tenantId }: { readonly tenantId: string }) {
  const t = useT();
  const refresh = usePersonalWikiRefresh(tenantId);
  const refreshId = refresh.latestRefreshId ?? "";
  const scopeKey = `${tenantId}\0${refreshId}`;
  const activeScopeRef = useRef(scopeKey);
  const seqRef = useRef(0);
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    seqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
    };
  }, [scopeKey]);
  const live = useMemo(
    () => wikiWritingPages(refresh.preview),
    [refresh.preview],
  );
  const [walkState, setWalkState] = useState<{
    pages: WikiWritingPage[];
    scope: string;
    step: number;
  } | null>(null);
  const home = `/t/${encodeURIComponent(tenantId)}/library/wiki?tab=wiki`;

  const scopedState = walkState?.scope === scopeKey ? walkState : null;
  const seen = scopedState ? scopedState.pages : live.length > 0 ? live : null;
  const step = scopedState ? scopedState.step : 0;

  const pages = seen ?? [];
  const current = pages[step];
  const finished = seen !== null && step >= pages.length;

  const updateStep = (delta: number) => {
    if (activeScopeRef.current !== scopeKey || !seen) return;
    seqRef.current += 1;
    setWalkState((prev) => {
      const base =
        prev && prev.scope === scopeKey
          ? prev
          : { pages: seen, scope: scopeKey, step: 0 };
      return {
        ...base,
        step: Math.max(0, base.step + delta),
      };
    });
  };

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToWiki)}
      backTo={home}
      title={t(m.writingTitle)}
    >
      {seen === null ? (
        <p className="text-sm text-muted-foreground" role="status">
          {refresh.refreshing ? t(m.writingNotReady) : t(m.notWritingNow)}
        </p>
      ) : finished ? (
        <section className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 shadow-xs">
          <h2 className="text-lg font-medium text-foreground">
            {t(m.readPagesSoFar)}
          </h2>
          <p className="text-sm text-muted-foreground">
            {refresh.refreshing ? t(m.stillWriting) : t(m.pagesInWikiNow)}
          </p>
          {refresh.refreshing ? (
            <Button
              onClick={() => {
                if (activeScopeRef.current !== scopeKey) return;
                seqRef.current += 1;
                setWalkState(null);
              }}
              size="compact"
              tone="secondary"
            >
              {t(m.checkForNewPages)}
            </Button>
          ) : null}
        </section>
      ) : current ? (
        <section
          aria-label={current.name}
          className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-5 shadow-xs"
        >
          <p className="text-sm text-muted-foreground tabular-nums">
            {t(m.pageOfCollection, {
              collection: t(wikiCollections[current.collection].label),
              current: step + 1,
              total: pages.length,
            })}
          </p>
          <h2 className="text-2xl font-semibold text-foreground">
            {current.name}
          </h2>
          {current.description ? (
            <p className="text-sm text-muted-foreground">
              {current.description}
            </p>
          ) : null}
          {current.excerpt ? (
            <p className="text-[15px] leading-6 text-foreground">
              {current.excerpt}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Link
              className="inline-flex h-9 items-center rounded-lg bg-app-ink px-3 text-sm text-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              to={wikiPreviewPath(tenantId, current.path)}
            >
              {t(m.openPage)}
            </Link>
            <Button
              disabled={step === 0}
              onClick={() => updateStep(-1)}
              size="compact"
              tone="ghost"
            >
              {t(m.previous)}
            </Button>
            <Button
              onClick={() => updateStep(1)}
              size="compact"
              tone="secondary"
            >
              {step + 1 === pages.length ? t(m.finish) : t(m.next)}
            </Button>
          </div>
        </section>
      ) : null}
    </LibrarySubpageShell>
  );
}
