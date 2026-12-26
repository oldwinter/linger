import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  InformationCircleIcon,
  LaptopIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";

import { isDesktopShell } from "@/app/desktop-shell";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useCoreModules } from "@/features/core-modules";
import { computerAppGrantsQueryOptions } from "@/features/local-computer/app-grants-api";
import { ComputerAppGrants } from "@/features/local-computer/computer-app-grants";
import {
  computerCanDoPath,
  summarizeComputerPermissions,
} from "@/features/local-computer/computer-can-do";
import { computerPermissionsQueryOptions } from "@/features/local-computer/computer-permissions-api";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { OpenKitchenSessionsSection } from "@/features/open-kitchen/open-kitchen-sessions-section";
import {
  type CuaHumanTakeoverHostAvailability,
  CuaHumanTakeoverSettingsSection,
} from "@/features/rooms/chat/cua-takeover-lingerx/cua-human-takeover-settings-section";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { PointChatSettingsCard } from "@/features/settings/point-chat-settings-card";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { CuaBlockedAppsSection } from "../cua-blocked-apps-lingerx/cua-blocked-apps-section";
import { ToolPanelShell } from "./tool-panel-shell";

export function ToolComputerUsePanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const coreModules = useCoreModules();
  const inDesktop = isDesktopShell();
  const desktop = useDesktopComputer();

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const activeComputer = useActiveComputer({
    queryComputerId,
    onSelectQueryComputer: (nextId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("computer", nextId);
          return next;
        },
        { replace: true },
      );
    },
  });

  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId;
  const isOnline = computer?.status === "online";
  const isMac = computer?.platform === "darwin";

  const thisComputerId = desktop?.status?.computerId;
  const desktopSettled = Boolean(desktop?.settled);
  const hasThisComputerInInventory = Boolean(
    thisComputerId &&
    activeComputer.computers.some(
      (entry) => entry.computer_id === thisComputerId,
    ),
  );
  // Point & Chat controls operate exclusively on the local desktop host.
  // Mount the interactive card ONLY when inventory and desktop status have both
  // settled cleanly and the selected computer explicitly matches this host.
  const isResolvedLocalDesktopComputer = Boolean(
    inDesktop &&
    desktopSettled &&
    !activeComputer.isLoading &&
    !activeComputer.isError &&
    thisComputerId !== undefined &&
    computer !== undefined &&
    computer.computer_id === thisComputerId,
  );

  const takeoverHostAvailability: CuaHumanTakeoverHostAvailability = !inDesktop
    ? "web"
    : activeComputer.isLoading || activeComputer.isError || !desktopSettled
      ? "resolving"
      : isResolvedLocalDesktopComputer
        ? "local"
        : "remote";

  const macPermissions = useQuery({
    ...computerPermissionsQueryOptions(
      client,
      tenantId,
      computerId ?? "",
      false,
    ),
    enabled: Boolean(computerId && isMac && isOnline),
  });
  const permissionSummary =
    isMac && macPermissions.data
      ? summarizeComputerPermissions(macPermissions.data)
      : undefined;

  const appGrantsQuery = useQuery({
    ...computerAppGrantsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId && isOnline),
  });
  const appGrantCount = Array.isArray(appGrantsQuery.data?.items)
    ? appGrantsQuery.data.items.length
    : 0;
  const showInlineAppGrants = Boolean(
    isOnline && (appGrantsQuery.isError || appGrantCount > 0),
  );
  // Keep ComputerAppGrants mounted continuously whenever the computer is online
  // so an error -> mount -> refetchOnMount -> pending -> unmount cycle can never
  // occur (ComputerAppGrants itself returns null when empty and non-errored).
  const showFallbackAppGrantsSection = Boolean(
    !isOnline || (!appGrantsQuery.isError && appGrantCount === 0),
  );

  const automationEnabled = coreModules.isEnabled("computer-automation");
  const automationStatus = coreModules.statuses["computer-automation"];
  const canDoHref =
    computerId && isMac ? computerCanDoPath(tenantId, computerId) : undefined;
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;

  return (
    <ToolPanelShell
      actions={
        activeComputer.pickerOptions.length > 0 && computerId ? (
          <ComputerPicker
            onSelect={activeComputer.selectComputer}
            options={activeComputer.pickerOptions}
            value={computerId}
          />
        ) : null
      }
      description={t(tm.toolComputerUseDescription)}
      testId="tool-panel-computer-use"
      title={t(tm.toolComputerUse)}
    >
      <SettingsSection title={t(tm.computerUseModuleTitle)}>
        <SettingsCard>
          <SettingRow
            description={t(tm.computerUseModuleDescription)}
            label={t(tm.computerUseModuleTitle)}
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={LaptopIcon} size={16} />
              </span>
            }
          >
            <input
              aria-label={t(tm.computerUseModuleTitle)}
              checked={automationEnabled}
              className="agent-connector-switch"
              data-testid="tool-computer-use-module-toggle"
              disabled={
                automationStatus === "not_installed" ||
                automationStatus === "unsupported_platform"
              }
              onChange={(event) =>
                void coreModules.setEnabled(
                  "computer-automation",
                  event.target.checked,
                )
              }
              role="switch"
              type="checkbox"
            />
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      <CuaHumanTakeoverSettingsSection
        hostAvailability={takeoverHostAvailability}
      />

      {activeComputer.isLoading ? (
        <SettingsCard divided={false}>
          <p className="px-4 py-5 text-sm text-muted-foreground" role="status">
            {t(tm.computerUseComputersLoading)}
          </p>
        </SettingsCard>
      ) : activeComputer.isError ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
            role="alert"
          >
            <p className="text-sm text-app-danger">
              {t(tm.computerUseComputersLoadFailed)}
            </p>
            <Button
              onClick={() => activeComputer.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(commonMessages.retry)}
            </Button>
          </div>
        </SettingsCard>
      ) : !computer ? (
        <SettingsCard divided={false}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-5">
            <p className="text-sm text-muted-foreground">
              {t(tm.noComputersConnected)}
            </p>
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(tm.goToComputers)}
            </Link>
          </div>
        </SettingsCard>
      ) : (
        <>
          <SettingsSection
            description={t(tm.computerUsePermissionsDescription)}
            title={t(tm.computerUsePermissionsTitle)}
          >
            <SettingsCard divided={false}>
              {!isMac ? (
                <div className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={InformationCircleIcon}
                    size={15}
                  />
                  <span>{t(tm.computerUsePermissionsNonMac)}</span>
                </div>
              ) : !isOnline ? (
                <div className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={InformationCircleIcon}
                    size={15}
                  />
                  <span>{t(tm.computerUsePermissionsOffline)}</span>
                </div>
              ) : macPermissions.isError ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
                  role="alert"
                >
                  <p className="text-xs text-app-danger">
                    {t(tm.computerUsePermissionsLoadFailed)}
                  </p>
                  <Button
                    onClick={() => void macPermissions.refetch()}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={14} />
                    {t(commonMessages.retry)}
                  </Button>
                </div>
              ) : canDoHref ? (
                <Link
                  className="group/row flex min-h-14 w-full items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
                  data-testid="tool-computer-use-permissions-link"
                  data-voice-readonly=""
                  to={canDoHref}
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                    <Icon icon={Shield01Icon} size={16} />
                  </span>
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {t(tm.computerUsePermissionsManage)}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {computer.display_name}
                    </span>
                  </span>
                  {macPermissions.isPending ? (
                    <span
                      className="text-xs text-muted-foreground"
                      role="status"
                    >
                      {t(tm.computerUsePermissionsLoading)}
                    </span>
                  ) : permissionSummary ? (
                    <SettingsStatusBadge
                      className={cn(
                        permissionSummary.relaunchRequired ||
                          permissionSummary.attention > 0
                          ? "bg-(--app-status-warning-surface) text-app-warning"
                          : "bg-(--app-status-success-surface) text-app-success",
                      )}
                      tone={
                        permissionSummary.relaunchRequired ||
                        permissionSummary.attention > 0
                          ? "warning"
                          : "neutral"
                      }
                    >
                      <StatusDot
                        tone={
                          permissionSummary.relaunchRequired ||
                          permissionSummary.attention > 0
                            ? "warning"
                            : "success"
                        }
                      />
                      {permissionSummary.relaunchRequired
                        ? t(tm.computerUsePermissionsRelaunch)
                        : permissionSummary.attention > 0
                          ? t(tm.computerUsePermissionsAttention, {
                              count: permissionSummary.attention,
                            })
                          : t(tm.computerUsePermissionsAllSet)}
                    </SettingsStatusBadge>
                  ) : null}
                  <Icon
                    className="shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-foreground motion-reduce:transition-none"
                    icon={ArrowRight01Icon}
                    size={15}
                  />
                </Link>
              ) : null}
              {isOnline ? (
                <div
                  className={cn(
                    showInlineAppGrants && "border-t border-border",
                  )}
                >
                  <ComputerAppGrants
                    computerId={computer.computer_id}
                    tenantId={tenantId}
                  />
                </div>
              ) : null}
            </SettingsCard>
          </SettingsSection>

          {showFallbackAppGrantsSection ? (
            <SettingsSection
              description={t(tm.computerUseAppGrantsDescription)}
              title={t(tm.computerUseAppGrantsTitle)}
            >
              <SettingsCard divided={false}>
                {!isOnline ? (
                  <p className="px-4 py-4 text-xs text-muted-foreground">
                    {t(tm.computerUseAppGrantsOffline)}
                  </p>
                ) : appGrantsQuery.isPending ? (
                  <p
                    className="px-4 py-4 text-xs text-muted-foreground"
                    role="status"
                  >
                    {t(tm.computerUseAppGrantsLoading)}
                  </p>
                ) : (
                  <p className="px-4 py-4 text-xs text-muted-foreground">
                    {t(tm.computerUseAppGrantsEmpty)}
                  </p>
                )}
              </SettingsCard>
            </SettingsSection>
          ) : null}

          <CuaBlockedAppsSection
            computerId={computer.computer_id}
            isLocalDesktopComputer={isResolvedLocalDesktopComputer}
            isOnline={isOnline}
            platform={computer.platform}
            tenantId={tenantId}
          />
        </>
      )}

      {isResolvedLocalDesktopComputer ? (
        <PointChatSettingsCard />
      ) : (
        <SettingsSection title={t(tm.computerUsePointChatTitle)}>
          <SettingsCard divided={false}>
            {!inDesktop ? (
              <div
                className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground"
                data-testid="tool-computer-use-point-chat-web-note"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={InformationCircleIcon}
                  size={15}
                />
                <span>{t(tm.computerUsePointChatWebNote)}</span>
              </div>
            ) : activeComputer.isLoading || !desktopSettled ? (
              <p
                className="px-4 py-4 text-xs text-muted-foreground"
                data-testid="tool-computer-use-point-chat-loading"
                role="status"
              >
                {t(tm.computerUsePointChatLoading)}
              </p>
            ) : activeComputer.isError ? (
              <div
                className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground"
                data-testid="tool-computer-use-point-chat-error-note"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={InformationCircleIcon}
                  size={15}
                />
                <span>{t(tm.computerUsePointChatUnavailableError)}</span>
              </div>
            ) : (
              <div
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs leading-5 text-muted-foreground"
                data-testid="tool-computer-use-point-chat-remote-note"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={InformationCircleIcon}
                    size={15}
                  />
                  <span>{t(tm.computerUsePointChatRemoteNote)}</span>
                </div>
                {thisComputerId && hasThisComputerInInventory ? (
                  <Button
                    data-testid="tool-computer-use-switch-local-btn"
                    onClick={() =>
                      activeComputer.selectComputer(thisComputerId)
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(tm.computerUseSwitchToThisComputer)}
                  </Button>
                ) : null}
              </div>
            )}
          </SettingsCard>
        </SettingsSection>
      )}

      <OpenKitchenSessionsSection />
    </ToolPanelShell>
  );
}
