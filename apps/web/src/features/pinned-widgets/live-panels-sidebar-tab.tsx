import {
  ArrowUpRight01Icon,
  LayoutGridIcon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { tenantRoomsQueryOptions } from "@/features/rooms/bootstrap-queries";
import { skillManifestsQueryOptions } from "@/features/skills/skills-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { LivePanelSkillOption } from "./live-panel-blocks";
import { normalizeSkillManifests } from "./pinned-widget-normalize";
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

const SIDEBAR_TEMPLATES = [
  { kind: "daily_todo", label: m.templateDailyTodo },
  { kind: "habit_tracker", label: m.templateHabitTracker },
  { kind: "briefing_dashboard", label: m.templateBriefingDashboard },
  { kind: "quick_actions", label: m.templateQuickActions },
] as const;

export function LivePanelsSidebarTab({
  hidden,
  tenantId,
}: {
  readonly hidden: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const desktopState = useDesktopPinnedCardsState();
  const [scopeFilter, setScopeFilter] = useState<"docked" | "all">("docked");
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [creatorTemplate, setCreatorTemplate] =
    useState<LivePanelTemplateKind>("daily_todo");

  const widgetsQuery = useQuery({
    ...pinnedWidgetsQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(tenantId),
    retry: false,
  });

  const routinesQuery = useQuery({
    ...livePanelRoutinesQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(tenantId),
    retry: false,
  });

  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(tenantId),
    retry: false,
  });

  const skillsQuery = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    enabled: !hidden && Boolean(tenantId),
    retry: false,
  });

  const skills = useMemo<LivePanelSkillOption[]>(
    () =>
      normalizeSkillManifests(skillsQuery.data).map((item) => ({
        skillId: item.skill_id,
        title: item.name || item.skill_id,
        version: item.manifest_version,
      })),
    [skillsQuery.data],
  );

  const allLivePanels = useMemo(
    () =>
      (Array.isArray(widgetsQuery.data?.items)
        ? widgetsQuery.data.items
        : []
      ).filter(isLivePanel),
    [widgetsQuery.data?.items],
  );

  const dockedPanels = useMemo(
    () => allLivePanels.filter((panel) => Boolean(panel.dock_sidebar)),
    [allLivePanels],
  );

  const visiblePanels =
    scopeFilter === "docked" && dockedPanels.length > 0
      ? dockedPanels
      : allLivePanels;

  function openCreator(kind: LivePanelTemplateKind) {
    setCreatorTemplate(kind);
    setCreatorOpen(true);
  }

  return (
    <div
      className={
        hidden ? "hidden" : "flex h-full min-h-0 flex-col bg-card text-xs"
      }
      data-testid="panel-tab-live-panels"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon className="text-primary" icon={LayoutGridIcon} size={15} />
          <h2 className="truncate text-sm font-semibold text-foreground">
            {t(m.sidebarTabTitle)}
          </h2>
        </div>
        <div className="flex items-center gap-1">
          <Button
            data-testid="sidebar-new-live-panel-btn"
            onClick={() => openCreator("daily_todo")}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={12} />
            <span>{t(m.newPanelAction)}</span>
          </Button>
          <Link
            aria-label={t(m.openAllPanels)}
            className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-app-surface text-muted-foreground hover:text-foreground"
            to={pinnedWidgetsPath(tenantId)}
          >
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </Link>
        </div>
      </header>

      {allLivePanels.length > 0 ? (
        <div className="flex items-center gap-1 border-b border-border/60 px-3.5 py-2">
          <button
            aria-pressed={scopeFilter === "docked"}
            className={cn(
              "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
              scopeFilter === "docked"
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
            )}
            onClick={() => setScopeFilter("docked")}
            type="button"
          >
            {t(m.sidebarFilterDocked)} ({dockedPanels.length})
          </button>
          <button
            aria-pressed={scopeFilter === "all"}
            className={cn(
              "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
              scopeFilter === "all"
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
            )}
            onClick={() => setScopeFilter("all")}
            type="button"
          >
            {t(m.sidebarFilterAll)} ({allLivePanels.length})
          </button>
        </div>
      ) : null}

      <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
        {visiblePanels.length === 0 ? (
          <div className="space-y-3 rounded-xl border border-dashed border-border bg-app-surface-soft/50 p-4 text-center">
            <div className="mx-auto grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
              <Icon icon={LayoutGridIcon} size={18} />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                {t(m.sidebarTabEmpty)}
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.sidebarTabEmptyDesc)}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-1.5 text-left">
              {SIDEBAR_TEMPLATES.map((tpl) => (
                <button
                  className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-xs font-medium text-foreground transition-colors hover:border-app-border-interactive hover:bg-app-hover"
                  key={tpl.kind}
                  onClick={() => openCreator(tpl.kind)}
                  type="button"
                >
                  <Icon
                    className="shrink-0 text-primary"
                    icon={templateIconForKind(tpl.kind)}
                    size={14}
                  />
                  <span>{t(tpl.label)}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {visiblePanels.map((panel) => (
              <LivePanelCard
                desktopAvailable={desktopState.available}
                desktopFloating={desktopState.byWidgetId.has(panel.id)}
                key={panel.id}
                rooms={roomsQuery.data?.items ?? []}
                routines={routinesQuery.data?.items ?? []}
                skills={skills}
                tenantId={tenantId}
                variant="sidebar"
                widget={panel}
              />
            ))}
          </div>
        )}
      </div>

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
    </div>
  );
}
