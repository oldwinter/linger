import {
  ArrowUpRight01Icon,
  LayoutGridIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { LivePanelCard, templateIconForKind } from "./live-panel-card";
import { LivePanelCreatorDialog } from "./live-panel-creator-dialog";
import {
  isLivePanel,
  livePanelRoutinesQueryOptions,
  type LivePanelTemplateKind,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";
import {
  pinnedWidgetsPath,
  pinnedWidgetsQueryOptions,
  useDesktopPinnedCardsState,
} from "./pinned-widgets-api";

const QUICK_TEMPLATE_BUTTONS = [
  { kind: "daily_todo", label: m.templateDailyTodo },
  { kind: "habit_tracker", label: m.templateHabitTracker },
  { kind: "briefing_dashboard", label: m.templateBriefingDashboard },
  { kind: "quick_actions", label: m.templateQuickActions },
] as const;

export function LiveCenterLivePanelsDock({
  onNavigate,
  rooms,
  tenantId,
}: {
  readonly onNavigate?: () => void;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  if (
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function" ||
    !tenantId
  ) {
    return null;
  }
  return (
    <LiveCenterLivePanelsDockActive
      client={runtime.client}
      onNavigate={onNavigate}
      rooms={rooms}
      tenantId={tenantId}
    />
  );
}

function LiveCenterLivePanelsDockActive({
  client,
  onNavigate,
  rooms,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly onNavigate?: () => void;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const t = useT();
  const desktopState = useDesktopPinnedCardsState();
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [creatorTemplate, setCreatorTemplate] =
    useState<LivePanelTemplateKind>("daily_todo");

  const widgetsQuery = useQuery({
    ...pinnedWidgetsQueryOptions(client, tenantId),
    retry: false,
  });

  const routinesQuery = useQuery({
    ...livePanelRoutinesQueryOptions(client, tenantId),
    retry: false,
  });

  const dockedPanels = (widgetsQuery.data?.items ?? []).filter(
    (item) => isLivePanel(item) && Boolean(item.dock_home),
  );

  function openTemplateCreator(kind: LivePanelTemplateKind) {
    setCreatorTemplate(kind);
    setCreatorOpen(true);
  }

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="space-y-2.5 border-t border-border/60 pt-3"
      data-testid="live-center-live-panels-dock"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon className="text-primary" icon={LayoutGridIcon} size={14} />
          <h3 className="truncate text-xs font-semibold text-foreground">
            {t(m.sectionTitle)}
          </h3>
          {dockedPanels.length > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
              {dockedPanels.length}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          <Button
            data-testid="live-center-new-panel-btn"
            onClick={() => openTemplateCreator("daily_todo")}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            <span>{t(m.newPanelAction)}</span>
          </Button>
          <Link
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground hover:bg-app-hover hover:text-foreground"
            onClick={onNavigate}
            to={pinnedWidgetsPath(tenantId)}
          >
            <span>{t(m.openAllPanels)}</span>
            <Icon icon={ArrowUpRight01Icon} size={11} />
          </Link>
        </div>
      </div>

      {dockedPanels.length === 0 ? (
        <div className="space-y-2.5 rounded-xl border border-dashed border-border bg-app-surface-soft/50 p-3 text-xs">
          <div className="space-y-0.5">
            <p className="font-medium text-foreground">
              {t(m.emptyDockedTitle)}
            </p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t(m.emptyDockedDescription)}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {QUICK_TEMPLATE_BUTTONS.map((tpl) => (
              <button
                className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1.5 text-left text-[11px] font-medium text-foreground transition-colors hover:border-app-border-interactive hover:bg-app-hover"
                key={tpl.kind}
                onClick={() => openTemplateCreator(tpl.kind)}
                type="button"
              >
                <Icon
                  className="shrink-0 text-primary"
                  icon={templateIconForKind(tpl.kind)}
                  size={13}
                />
                <span className="truncate">{t(tpl.label)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {dockedPanels.map((panel) => (
            <LivePanelCard
              desktopAvailable={desktopState.available}
              desktopFloating={desktopState.byWidgetId.has(panel.id)}
              key={panel.id}
              rooms={rooms}
              routines={routinesQuery.data?.items ?? []}
              tenantId={tenantId}
              variant="compact"
              widget={panel}
            />
          ))}
        </div>
      )}

      {creatorOpen ? (
        <LivePanelCreatorDialog
          defaultDockHome
          defaultDockSidebar
          defaultTemplate={creatorTemplate}
          key={creatorTemplate}
          onClose={() => setCreatorOpen(false)}
          open={creatorOpen}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}
