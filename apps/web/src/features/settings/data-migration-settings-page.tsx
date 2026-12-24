import { Download01Icon, Upload01Icon } from "@hugeicons/core-free-icons";
import { useParams, useSearchParams } from "react-router";

import { desktopPlatform } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { AgentPackageExportView } from "@/features/agents/package/agent-package-export-view";
import { AgentPackageImportView } from "@/features/agents/package/agent-package-import-view";
import { agentPackageMessages as m } from "@/features/agents/package/agent-package.messages";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { SettingsPage } from "./settings-ui";

type DataMigrationTab = "export" | "import";

/**
 * Settings › Account & Workspace › Data & Migration (`/t/:tenantId/settings/data`).
 * Unified home for single-Agent sharing, full-machine encrypted migration
 * exports, and drag-and-drop imports with smart runtime mapping and post-import
 * checklists. Reachable identically in both Simple and Expert modes.
 */
export function DataMigrationSettingsPage() {
  const t = useT();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();

  const tabParam = searchParams.get("tab");
  const activeTab: DataMigrationTab =
    tabParam === "import" ? "import" : "export";
  const initialAgentId = searchParams.get("agentId")?.trim() || undefined;
  // On macOS, Electron exposes an inactive tab's AXValue as writable and
  // setting it can crash the main process (electron/electron#56395).
  // Mark the current page on ordinary buttons. Chromium briefly clears
  // a toggle's native checked state on a repeated AXPress.
  const isMacDesktop = desktopPlatform() === "darwin";

  function selectTab(next: DataMigrationTab) {
    if (next === activeTab) return;
    const updated = new URLSearchParams(searchParams);
    updated.set("tab", next);
    if (next === "import") {
      updated.delete("agentId");
    }
    setSearchParams(updated, { replace: true });
  }

  const tabs = (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.pageDescription)}
      </p>
      <div
        aria-label={t(m.pageTitle)}
        className="inline-flex w-fit items-center gap-0.5 rounded-lg bg-muted p-[3px]"
        role={isMacDesktop ? "group" : "tablist"}
      >
        {(
          [
            ["export", m.tabExport, Download01Icon],
            ["import", m.tabImport, Upload01Icon],
          ] as const
        ).map(([id, labelMsg, icon]) => {
          const active = activeTab === id;
          return (
            <button
              aria-current={isMacDesktop && active ? "page" : undefined}
              aria-selected={isMacDesktop ? undefined : active}
              className={cn(
                "inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-md px-3.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-testid={`data-migration-tab-${id}`}
              key={id}
              onClick={() => selectTab(id)}
              role={isMacDesktop ? undefined : "tab"}
              type="button"
            >
              <Icon icon={icon} size={14} />
              <span>{t(labelMsg)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <SettingsPage
      data-testid="settings-data-migration-page"
      tabs={tabs}
      title={t(m.pageTitle)}
    >
      {activeTab === "export" ? (
        <AgentPackageExportView
          initialAgentId={initialAgentId}
          tenantId={tenantId}
          variant="workspace"
        />
      ) : (
        <AgentPackageImportView tenantId={tenantId} />
      )}
    </SettingsPage>
  );
}
