import { ArrowUpRight01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import { desktopPinnedCards } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { LivePanelCard } from "./live-panel-card";
import {
  closeFloatingLivePanel,
  useFloatingLivePanel,
} from "./live-panel-floating-store";
import { isLivePanel, livePanelRoutinesQueryOptions } from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";
import {
  pinnedWidgetsPath,
  pinnedWidgetsQueryOptions,
} from "./pinned-widgets-api";

export function LivePanelFloatingHost({
  rooms = [],
  tenantId,
}: {
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  if (!runtime || !tenantId) return null;
  return (
    <LivePanelFloatingHostActive
      client={runtime.client}
      rooms={rooms}
      tenantId={tenantId}
    />
  );
}

function LivePanelFloatingHostActive({
  client,
  rooms,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const t = useT();
  const floating = useFloatingLivePanel();
  const restoredForTenantRef = useRef<string | null>(null);
  const desktopApi = desktopPinnedCards();

  const shouldFetch = Boolean(
    Boolean(desktopApi) || floating?.tenantId === tenantId,
  );

  const widgetsQuery = useQuery({
    ...pinnedWidgetsQueryOptions(client, tenantId),
    enabled: shouldFetch,
  });

  const routinesQuery = useQuery({
    ...livePanelRoutinesQueryOptions(client, tenantId),
    enabled: floating?.tenantId === tenantId,
    retry: false,
  });

  // Automatically restore Desktop always-on-top Live Panel windows once per tenant on startup.
  useEffect(() => {
    if (!desktopApi || !widgetsQuery.data) return;
    if (restoredForTenantRef.current === tenantId) return;
    restoredForTenantRef.current = tenantId;

    const toRestore = widgetsQuery.data.items.filter(
      (item) => isLivePanel(item) && item.desktop_pinned,
    );
    if (toRestore.length === 0) return;

    void desktopApi
      .list()
      .then((current) => {
        const alreadyOpen = new Set(
          (current?.items ?? []).map((win) => win.widgetId),
        );
        const limit = current?.maxWindows ?? 3;
        let openCount = alreadyOpen.size;
        for (const panel of toRestore) {
          if (openCount >= limit) break;
          if (alreadyOpen.has(panel.id)) continue;
          openCount += 1;
          void desktopApi
            .open({
              widgetId: panel.id,
              sourceRoomId: panel.source_room_id,
              sourceMessageId: panel.source_message_id,
              title: panel.title,
              htmlFragment: panel.html_fragment,
              sizePreset: panel.size_preset,
              alwaysOnTop: true,
            })
            .catch(() => null);
        }
      })
      .catch(() => null);
  }, [desktopApi, tenantId, widgetsQuery.data]);

  useEffect(() => {
    if (!floating || floating.tenantId !== tenantId) return;
    function onKeyDown(event: KeyboardEvent) {
      if (isImeComposition(event)) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        closeFloatingLivePanel();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [floating, tenantId]);

  if (!floating || floating.tenantId !== tenantId) return null;

  const targetWidget = widgetsQuery.data?.items.find(
    (item) => item.id === floating.widgetId && isLivePanel(item),
  );
  if (!targetWidget) return null;

  return createPortal(
    <aside
      aria-label={t(m.floatingWindowAria)}
      className="fixed inset-x-2 bottom-2 z-50 mx-auto flex max-h-[min(86dvh,42rem)] max-w-lg flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl sm:right-5 sm:left-auto sm:w-[26rem]"
      data-testid="live-panel-floating-window"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-2 text-xs">
        <span className="truncate font-semibold text-foreground">
          {targetWidget.title}
        </span>
        <div className="flex items-center gap-1">
          <Link
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-app-hover hover:text-foreground"
            to={pinnedWidgetsPath(tenantId)}
          >
            {t(m.floatingWindowOpenWall)}
            <Icon icon={ArrowUpRight01Icon} size={11} />
          </Link>
          <Button
            aria-label={t(m.floatingWindowClose)}
            data-voice-close
            onClick={() => closeFloatingLivePanel(targetWidget.id)}
            size="compactIcon"
            tone="ghost"
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      </div>
      <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-2.5">
        <LivePanelCard
          desktopAvailable={Boolean(desktopApi)}
          rooms={rooms}
          routines={routinesQuery.data?.items ?? []}
          tenantId={tenantId}
          variant="sidebar"
          widget={targetWidget}
        />
      </div>
    </aside>,
    document.body,
  );
}
