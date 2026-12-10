import {
  Activity01Icon,
  AiChipIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Delete02Icon,
  InformationCircleIcon,
  LaptopIcon,
  Link01Icon,
  Moon02Icon,
  PlayIcon,
  PowerIcon,
  RefreshIcon,
  Search01Icon,
  Shield01Icon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, type ReactNode, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
  settingsSurfaceClassName,
} from "@/features/settings/settings-ui";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { ComputeMeshSection } from "./compute-mesh-section";

import { ComputerAgentGrid } from "./computer-agent-grid";
import { AppBrandIcon } from "./computer-app-brand-icon";
import { AppSetupDialog, CommandLine } from "./computer-app-setup-dialog";
import type { ComputerPermissionSummary } from "./computer-can-do";
import { useComputerConnectionStatus } from "./computer-connection-status";
import { Hint, HintCard } from "./computer-hint";
import {
  computerCommand,
  computerInstallCommand,
  ComputerPlatformSelector,
  type ComputerPlatform,
} from "./computer-platform";
import {
  appDescriptions,
  appNames,
  appStatus,
  appSupported,
  computerReadiness,
  appOrder,
  preferredComputerRuntime,
  type ComputerReadiness,
} from "./computer-readiness";
import { ComputerRow, RowMark, StatusDot } from "./computer-row";
import { isManagedSetupRuntime } from "./computer-runtime-setup-api";
import { CopyValueButton } from "./computer-setup-instructions";
import { isUpgradeRecommended } from "./computer-version";
import { computersMessages } from "./computers.messages";
import { type DesktopComputer, useDesktopComputer } from "./desktop-computer";
import { DesktopPreventSleep } from "./desktop-prevent-sleep";
import { localRuntimeMessage } from "./local-runtime-message";

type LocalComputer = TeamHubLocalComputerPage["items"][number];
interface AppSetup {
  app: TeamHubLocalRuntimeType;
  choosable: boolean;
}

const LazyHerdrCoreComputerDialog = lazy(() =>
  import("@/features/herdr-core/herdr-core-computer-drawer").then((module) => ({
    default: module.HerdrCoreComputerDialog,
  })),
);

export function ComputerDetail({
  activeRuntime,
  agents,
  appGrants,
  browserConnection,
  canDoHref,
  cliInstallAvailable = true,
  computer: latestComputer,
  localModelsHref,
  onConnect,
  onOpenAgent,
  onOpenCanDo,
  onRefreshStatus,
  onRemove,
  permissionSummary,
  teamHubApi,
  tenantId,
}: {
  /** Active runtime from the Computer's current model source when known. */
  activeRuntime?: TeamHubLocalRuntimeType;
  agents: TeamHubTenantAgent[];
  /** Persistent per-app desktop grants rendered inside Access; the page owns its TeamHub reads. */
  appGrants?: ReactNode;
  /** The browser status as an Access row or summary; the page owns its TeamHub reads. */
  browserConnection?: (variant: "row" | "summary") => ReactNode;
  /** Where the owner asks macOS what this computer may do. */
  canDoHref?: string;
  /** Whether the active server ships the standalone CLI daemon (`linger-computer`). */
  cliInstallAvailable?: boolean;
  computer: LocalComputer;
  /** Where this Computer's Local models page is; the page owns the route. */
  localModelsHref?: string;
  onConnect?: () => void;
  onOpenAgent: (actorId: string) => void;
  /** Navigates to the macOS permissions page from summary status chips. */
  onOpenCanDo?: () => void;
  /** Refreshes TeamHub computer queries alongside live desktop status checks. */
  onRefreshStatus?: () => Promise<void> | void;
  onRemove?: () => void;
  /** Summarized macOS permission status when known. */
  permissionSummary?: ComputerPermissionSummary;
  teamHubApi?: TeamHubApi;
  tenantId: string;
}) {
  const t = useT();
  const canDoTitleId = useId();
  const canDoSubtitleId = useId();
  const [reportedComputer, setReportedComputer] = useState(latestComputer);
  if (
    reportedComputer.computer_id !== latestComputer.computer_id ||
    (latestComputer.status === "online" && reportedComputer !== latestComputer)
  ) {
    setReportedComputer(latestComputer);
  }
  // An offline Computer keeps showing what it last reported.
  const computer =
    latestComputer.status === "offline" &&
    reportedComputer.computer_id === latestComputer.computer_id
      ? {
          ...latestComputer,
          daemon_version: reportedComputer.daemon_version,
          platform: latestComputer.platform ?? reportedComputer.platform,
          recommended_version:
            latestComputer.recommended_version ??
            reportedComputer.recommended_version,
          runtimes: reportedComputer.runtimes,
        }
      : latestComputer;
  const displayStatus = useComputerConnectionStatus(
    computer.computer_id,
    computer.status,
  );
  const preferredRuntime = preferredComputerRuntime(agents, activeRuntime);
  const readiness = computerReadiness(
    computer,
    displayStatus,
    preferredRuntime,
  );
  const [setup, setSetup] = useState<AppSetup | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [desktopChecked, setDesktopChecked] = useState(false);
  const [terminalsOpen, setTerminalsOpen] = useState(false);
  const desktopComputer = useDesktopComputer();
  const isThisComputer =
    desktopComputer?.status?.computerId === computer.computer_id;
  const thisDesktopComputer =
    isThisComputer && desktopComputer ? desktopComputer : undefined;
  const online = displayStatus === "online";
  const openSetup = (app: TeamHubLocalRuntimeType, choosable = false) =>
    setSetup({ app, choosable });

  function handleDesktopRefresh() {
    if (!thisDesktopComputer) return;
    setDesktopChecked(false);
    void Promise.all([
      thisDesktopComputer.refreshStatus(),
      Promise.resolve(onRefreshStatus?.()),
    ]).then(([nextStatus]) => {
      if (nextStatus !== undefined) setDesktopChecked(true);
    });
  }

  function handleDesktopReconnect() {
    if (!thisDesktopComputer) return;
    setDesktopChecked(false);
    thisDesktopComputer.connect();
    void Promise.resolve(onRefreshStatus?.());
  }
  const activeReadyApp = readiness.kind === "ready" ? readiness.app : undefined;
  const folderCount = computer.workspace_grants.length;
  const showUpdatePill =
    cliInstallAvailable &&
    isUpgradeRecommended(computer) &&
    !computer.upgrade_required;
  const showMacCanDo = Boolean(canDoHref && computer.platform === "darwin");
  const permissionNeedsAction = Boolean(
    showMacCanDo &&
    permissionSummary &&
    (permissionSummary.attention > 0 || permissionSummary.relaunchRequired),
  );
  const permissionAction =
    permissionNeedsAction && permissionSummary && onOpenCanDo ? (
      <Button
        onClick={onOpenCanDo}
        size="compact"
        title={t(computersMessages.permissionsPendingChipHint)}
        tone="subtle"
      >
        <Icon icon={Shield01Icon} size={14} />
        {permissionSummary.relaunchRequired
          ? t(computersMessages.permissionsRelaunchNeeded)
          : t(computersMessages.permissionsPendingChip)}
      </Button>
    ) : undefined;

  return (
    <div
      aria-label={t(computersMessages.detailsLabel, {
        computer: computer.display_name,
      })}
      className="w-full space-y-6"
      role="region"
    >
      <ComputerSummary
        cliInstallAvailable={cliInstallAvailable}
        computer={computer}
        desktopComputer={thisDesktopComputer}
        isThisComputer={isThisComputer}
        onConnect={onConnect}
        onDesktopReconnect={
          thisDesktopComputer ? handleDesktopReconnect : undefined
        }
        onDesktopRefresh={
          thisDesktopComputer ? handleDesktopRefresh : undefined
        }
        onSetUp={openSetup}
        onUpdate={cliInstallAvailable ? () => setUpdateOpen(true) : undefined}
        online={online}
        permissionAction={permissionAction}
        readiness={readiness}
      />

      <ComputerAgentGrid
        agents={agents}
        onOpenAgent={onOpenAgent}
        tenantId={tenantId}
      />

      <SettingsSection title={t(computersMessages.aiApps)}>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <HarnessRailItems
            activeReadyApp={activeReadyApp}
            cliInstallAvailable={cliInstallAvailable}
            computer={computer}
            modelsHref={localModelsHref}
            onSetUp={(app) => openSetup(app)}
            online={online}
          />
        </div>
      </SettingsSection>

      <SettingsSection title={t(computersMessages.systemSection)}>
        <SettingsCard className="overflow-hidden">
          {showMacCanDo && canDoHref ? (
            <Link
              aria-describedby={canDoSubtitleId}
              aria-labelledby={canDoTitleId}
              className="group/row flex min-h-14 w-full items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
              to={canDoHref}
            >
              <RowMark>
                <Icon icon={Shield01Icon} size={16} />
              </RowMark>
              <span className="min-w-0 flex-1 text-left">
                <span
                  className="block truncate text-sm font-medium text-foreground"
                  id={canDoTitleId}
                >
                  {t(computersMessages.whatThisMacCanDo)}
                </span>
                <span
                  className="mt-0.5 block truncate text-xs text-muted-foreground"
                  id={canDoSubtitleId}
                >
                  {t(computersMessages.whatThisMacCanDoHint)}
                </span>
              </span>
              {permissionSummary ? (
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
                    permissionSummary.relaunchRequired ||
                      permissionSummary.attention > 0
                      ? "bg-[var(--app-status-warning-surface)] text-app-warning"
                      : "bg-[var(--app-status-success-surface)] text-app-success",
                  )}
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
                    ? t(computersMessages.permissionsRelaunchNeeded)
                    : permissionSummary.attention > 0
                      ? t(computersMessages.permissionsNeedsAttention, {
                          count: permissionSummary.attention,
                        })
                      : t(computersMessages.permissionsAllSet)}
                </span>
              ) : null}
              <Icon
                className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
                icon={ArrowRight01Icon}
                size={15}
              />
            </Link>
          ) : null}
          {localModelsHref ? (
            <Link
              className="group/row flex min-h-14 w-full items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
              to={localModelsHref}
            >
              <RowMark>
                <Icon icon={AiChipIcon} size={16} />
              </RowMark>
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate text-sm font-medium text-foreground">
                  {t(computersMessages.manageLocalModels)}
                </span>
                <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                  {t(computersMessages.manageLocalModelsHint)}
                </span>
              </span>
              <Icon
                className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
                icon={ArrowRight01Icon}
                size={15}
              />
            </Link>
          ) : null}
          <button
            className="group/row flex min-h-14 w-full items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
            onClick={() => setTerminalsOpen(true)}
            type="button"
          >
            <RowMark>
              <Icon icon={ComputerTerminal01Icon} size={16} />
            </RowMark>
            <span className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-foreground">
                {t(computersMessages.openTerminalsWorkbench)}
              </span>
            </span>
            <Icon
              className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
              icon={ArrowRight01Icon}
              size={15}
            />
          </button>
          {isThisComputer ? (
            <DesktopPreventSleep
              leading={
                <RowMark>
                  <Icon icon={Moon02Icon} size={16} />
                </RowMark>
              }
              renderGroup={(content) => <div>{content}</div>}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {teamHubApi ? (
        <ComputeMeshSection
          computerId={computer.computer_id}
          online={online}
          teamHubApi={teamHubApi}
        />
      ) : null}

      <SettingsCard>
        {displayStatus === "offline" ? null : (
          <DisclosureItem
            meta={
              <span className="text-xs text-muted-foreground">
                {folderCount > 0 ? (
                  <>
                    {t(computersMessages.foldersCount, { count: folderCount })}
                    {browserConnection?.("summary")}
                  </>
                ) : (
                  t(computersMessages.accessDescription)
                )}
              </span>
            }
            position="first"
            title={t(computersMessages.access)}
          >
            <div className="divide-inset">
              {browserConnection?.("row")}
              {appGrants}
              <WorkspaceRows computer={computer} />
            </div>
          </DisclosureItem>
        )}

        <DisclosureItem
          meta={
            showUpdatePill ? (
              <SettingsStatusBadge tone="warning">
                {t(computersMessages.update)}
              </SettingsStatusBadge>
            ) : null
          }
          position={displayStatus === "offline" ? "only" : "last"}
          title={t(computersMessages.advanced)}
        >
          <AdvancedRows
            cliInstallAvailable={cliInstallAvailable}
            computer={computer}
            desktopChecked={desktopChecked}
            desktopComputer={thisDesktopComputer}
            onDesktopReconnect={
              thisDesktopComputer ? handleDesktopReconnect : undefined
            }
            onDesktopRefresh={
              thisDesktopComputer ? handleDesktopRefresh : undefined
            }
            onRemove={onRemove}
            onUpdate={
              cliInstallAvailable ? () => setUpdateOpen(true) : undefined
            }
          />
        </DisclosureItem>
      </SettingsCard>

      {setup ? (
        <AppSetupDialog
          app={setup.app}
          choosable={setup.choosable}
          computer={computer}
          key={`${setup.app}-${setup.choosable}`}
          onClose={() => setSetup(null)}
          tenantId={tenantId}
        />
      ) : null}
      {terminalsOpen ? (
        <Suspense fallback={null}>
          <LazyHerdrCoreComputerDialog
            computerId={computer.computer_id}
            computerName={computer.display_name}
            isDesktopLocalComputer={isThisComputer}
            onClose={() => setTerminalsOpen(false)}
            teamHubApi={teamHubApi}
          />
        </Suspense>
      ) : null}
      {cliInstallAvailable && updateOpen ? (
        <ModalDialog
          footer={
            <Button data-voice-close onClick={() => setUpdateOpen(false)}>
              {t(commonMessages.close)}
            </Button>
          }
          onClose={() => setUpdateOpen(false)}
          size="md"
          title={
            computer.upgrade_required
              ? t(computersMessages.updateRequired)
              : computer.recommended_version
                ? t(computersMessages.updateTo, {
                    version: computer.recommended_version,
                  })
                : t(computersMessages.updateLingerComputer)
          }
        >
          <div className="px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(computersMessages.updateInstructions, {
                computer: computer.display_name,
              })}
            </p>
            <UpgradeCommand
              key={computer.computer_id}
              platform={computer.platform}
            />
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function DisclosureItem({
  children,
  defaultOpen = false,
  meta,
  position,
  title,
}: {
  children: ReactNode;
  defaultOpen?: boolean;
  meta?: ReactNode;
  position: "first" | "last" | "only";
  title: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const roundedClass =
    position === "only"
      ? open
        ? "rounded-t-2xl"
        : "rounded-2xl"
      : position === "first"
        ? "rounded-t-2xl"
        : open
          ? ""
          : "rounded-b-2xl";
  return (
    <section aria-label={title}>
      <button
        aria-expanded={open}
        aria-label={title}
        className={cn(
          "flex h-12 w-full items-center gap-3 px-4 text-left transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
          roundedClass,
        )}
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {title}
        </span>
        {meta ? <span className="shrink-0">{meta}</span> : null}
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground/55 transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      </button>
      {open ? (
        <div className="border-t border-border/60">{children}</div>
      ) : null}
    </section>
  );
}

function ComputerSummary({
  cliInstallAvailable,
  computer,
  desktopComputer,
  isThisComputer,
  onConnect,
  onDesktopReconnect,
  onDesktopRefresh,
  onSetUp,
  onUpdate,
  online,
  permissionAction,
  readiness,
}: {
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  desktopComputer?: DesktopComputer;
  isThisComputer: boolean;
  onConnect?: () => void;
  onDesktopReconnect?: () => void;
  onDesktopRefresh?: () => void;
  onSetUp: (app: TeamHubLocalRuntimeType, choosable?: boolean) => void;
  onUpdate?: () => void;
  online: boolean;
  permissionAction?: ReactNode;
  readiness: ComputerReadiness;
}) {
  const t = useT();
  const metadata = platformLabel(computer.platform);

  const action =
    readiness.kind === "update" ? (
      onUpdate ? (
        <Button onClick={onUpdate} size="compact" tone="primary">
          {t(computersMessages.update)}
        </Button>
      ) : null
    ) : readiness.kind === "signIn" ? (
      <Button
        onClick={() => onSetUp(readiness.app)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.signInToApp, { app: appNames[readiness.app] })}
      </Button>
    ) : readiness.kind === "updateApp" ? (
      <Button
        onClick={() => onSetUp(readiness.app)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.updateApp, { app: appNames[readiness.app] })}
      </Button>
    ) : readiness.kind === "check" ? (
      isManagedSetupRuntime(readiness.app) ? (
        <Button
          onClick={() => onSetUp(readiness.app)}
          size="compact"
          tone="primary"
        >
          {t(computersMessages.checkAgain)}
        </Button>
      ) : desktopComputer && onDesktopRefresh ? (
        <Button
          loading={desktopComputer.refreshing}
          onClick={onDesktopRefresh}
          size="compact"
          tone="primary"
        >
          {t(computersMessages.checkAgain)}
        </Button>
      ) : (
        <RuntimeCheckCard
          align="end"
          app={readiness.app}
          cliInstallAvailable={cliInstallAvailable}
          computer={computer}
        >
          <Button size="compact" tone="primary">
            {t(computersMessages.checkAgain)}
          </Button>
        </RuntimeCheckCard>
      )
    ) : readiness.kind === "setUp" ? (
      <Button
        onClick={() => onSetUp(readiness.app, true)}
        size="compact"
        tone="primary"
      >
        {t(computersMessages.setUpApp, { app: appNames[readiness.app] })}
      </Button>
    ) : null;

  return (
    <section className={settingsSurfaceClassName}>
      <div className="flex flex-wrap items-center gap-3.5 px-4 py-4">
        <span className="grid size-11 shrink-0 place-items-center text-foreground">
          <Icon icon={LaptopIcon} size={26} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-[15px] font-medium text-foreground">
              {computer.display_name}
            </h2>
            {isThisComputer ? (
              <span className="rounded-md bg-muted/75 px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                {t(computersMessages.thisComputer)}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
            {metadata ? (
              <>
                <span className="truncate">{metadata}</span>
                <span aria-hidden>·</span>
              </>
            ) : null}
            <span
              className="inline-flex shrink-0 items-center gap-1.5"
              role="status"
            >
              <StatusDot tone={online ? "success" : "neutral"} />
              {readiness.kind === "reconnecting" ? (
                <span className="town-shimmer-text">
                  {t(computersMessages.reconnecting)}
                </span>
              ) : (
                t(online ? computersMessages.online : computersMessages.offline)
              )}
            </span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <SummaryStatus readiness={readiness} />
          {permissionAction}
          {action}
        </div>
      </div>

      {readiness.kind === "offline" ? (
        <OfflineSteps
          cliInstallAvailable={cliInstallAvailable}
          computer={computer}
          desktopComputer={desktopComputer}
          onConnect={onConnect}
          onDesktopReconnect={onDesktopReconnect}
          onDesktopRefresh={onDesktopRefresh}
        />
      ) : null}
    </section>
  );
}

function SummaryStatus({ readiness }: { readiness: ComputerReadiness }) {
  const t = useT();
  const text =
    readiness.kind === "update"
      ? t(computersMessages.updateRequired)
      : readiness.kind === "check"
        ? t(computersMessages.couldNotCheckApp, {
            app: appNames[readiness.app],
          })
        : null;
  if (!text) return null;
  return (
    <SettingsStatusBadge role="status" tone="warning">
      <StatusDot tone="warning" />
      {text}
    </SettingsStatusBadge>
  );
}

function OfflineSteps({
  cliInstallAvailable,
  computer,
  desktopComputer,
  onConnect,
  onDesktopReconnect,
  onDesktopRefresh,
}: {
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  desktopComputer?: DesktopComputer;
  onConnect?: () => void;
  onDesktopReconnect?: () => void;
  onDesktopRefresh?: () => void;
}) {
  const t = useT();
  if (desktopComputer && onDesktopReconnect) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-border/70 bg-muted/25 px-4 py-3">
        <Button
          loading={desktopComputer.connecting}
          onClick={onDesktopReconnect}
          size="compact"
          tone="primary"
        >
          {desktopComputer.connecting ? null : (
            <Icon icon={Link01Icon} size={14} />
          )}
          {t(
            desktopComputer.connecting
              ? computersMessages.reconnectingThisComputer
              : computersMessages.reconnectThisComputer,
          )}
        </Button>
        {onDesktopRefresh ? (
          <Button
            loading={desktopComputer.refreshing}
            onClick={onDesktopRefresh}
            size="compact"
            tone="secondary"
          >
            {desktopComputer.refreshing ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            {t(
              desktopComputer.refreshing
                ? computersMessages.checkingStatus
                : computersMessages.checkStatus,
            )}
          </Button>
        ) : null}
        {desktopComputer.error ? (
          <p className="w-full text-xs text-app-danger" role="alert">
            {desktopComputer.error}
          </p>
        ) : null}
      </div>
    );
  }
  const stepClass =
    "inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card pr-2.5 pl-1.5 text-xs text-foreground transition-colors duration-150 hover:border-border-hover";
  const bubbleClass =
    "flex size-4 items-center justify-center rounded-full bg-muted text-muted-foreground";
  return (
    <div className="rounded-b-xl border-t border-border/70 bg-muted/25 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Hint
          align="start"
          focusable
          placement="top"
          text={t(computersMessages.turnOnHint)}
        >
          <span className={stepClass}>
            <span className={bubbleClass}>
              <Icon icon={PowerIcon} size={10} />
            </span>
            {t(computersMessages.turnOn)}
          </span>
        </Hint>
        {cliInstallAvailable ? (
          <>
            <Icon
              className="text-muted-foreground/45"
              icon={ArrowRight01Icon}
              size={12}
            />
            <HintCard
              focusable
              content={
                <>
                  <span className="block text-sm font-medium text-foreground">
                    {t(computersMessages.stillOffline)}
                  </span>
                  {t(computersMessages.runInTerminalOn, {
                    computer: computer.display_name,
                  })}
                  <CommandLine command={`${computerCommand()} daemon start`} />
                </>
              }
            >
              <span className={stepClass}>
                <span className={bubbleClass}>
                  <Icon icon={PlayIcon} size={10} />
                </span>
                {t(computersMessages.startApp)}
              </span>
            </HintCard>
          </>
        ) : null}
        {onConnect ? (
          <>
            <Icon
              className="text-muted-foreground/45"
              icon={ArrowRight01Icon}
              size={12}
            />
            <Hint
              align="start"
              placement="top"
              text={t(computersMessages.reconnectHint)}
            >
              <button className={stepClass} onClick={onConnect} type="button">
                <span className={bubbleClass}>
                  <Icon icon={Link01Icon} size={10} />
                </span>
                {t(computersMessages.reconnect)}
              </button>
            </Hint>
          </>
        ) : null}
      </div>
    </div>
  );
}

function HarnessRailItems({
  activeReadyApp,
  cliInstallAvailable,
  computer,
  modelsHref,
  onSetUp,
  online,
}: {
  activeReadyApp?: TeamHubLocalRuntimeType;
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  modelsHref?: string;
  onSetUp: (app: TeamHubLocalRuntimeType) => void;
  online: boolean;
}) {
  const ordered = [...appOrder].sort((left, right) => {
    const rank = (app: TeamHubLocalRuntimeType) => {
      if (!appSupported(computer, app)) return 4;
      const status = appStatus(computer, app);
      if (status === "not_installed") return 3;
      if (app === activeReadyApp) return 0;
      return status === "ready" ? 2 : 1;
    };
    return rank(left) - rank(right);
  });

  return (
    <>
      {ordered.map((app) => (
        <HarnessTile
          active={app === activeReadyApp}
          app={app}
          cliInstallAvailable={cliInstallAvailable}
          computer={computer}
          key={app}
          modelsHref={modelsHref}
          onSetUp={() => onSetUp(app)}
          online={online}
        />
      ))}
    </>
  );
}

function HarnessTile({
  active,
  app,
  cliInstallAvailable,
  computer,
  modelsHref,
  onSetUp,
  online,
}: {
  active: boolean;
  app: TeamHubLocalRuntimeType;
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  modelsHref?: string;
  onSetUp: () => void;
  online: boolean;
}) {
  const t = useT();
  const navigate = useNavigate();
  const runtime = computer.runtimes.find((item) => item.type === app);
  const supported = appSupported(computer, app);
  const rawStatus = runtime?.status ?? "not_installed";
  // Pi ships with Linger and only needs a model source from Settings › Models,
  // so without one it reads as not set up rather than signed out; its other
  // failures show the runtime check like any installed app.
  const isPi = app === "pi";
  const installed =
    supported &&
    rawStatus !== "not_installed" &&
    !(isPi && rawStatus === "authentication_required");
  const isReady = installed && rawStatus === "ready";
  const availableVersion =
    (isReady || rawStatus === "authentication_required") &&
    online &&
    isManagedSetupRuntime(app)
      ? runtime?.available_version
      : undefined;
  const needsAction = installed && online && !isReady;
  const name = appNames[app];
  const description = t(appDescriptions[app]);
  const hint = !supported
    ? t(computersMessages.needsNewerLingerHint, {
        app: name,
        computer: computer.display_name,
      })
    : [name, runtime?.version].filter(Boolean).join(" ") + ` · ${description}`;

  const topRight = !supported ? null : !installed && isPi ? (
    online && modelsHref ? (
      <Button
        onClick={() => void navigate(modelsHref)}
        size="compact"
        tone="subtle"
      >
        {t(computersMessages.setUp)}
      </Button>
    ) : null
  ) : !installed ? (
    online ? (
      <Button onClick={onSetUp} size="compact" tone="subtle">
        {t(computersMessages.add)}
      </Button>
    ) : null
  ) : !online ? null : isReady ? (
    availableVersion ? (
      <Hint
        align="end"
        floating
        placement="top"
        text={t(computersMessages.updateAvailableHint, {
          app: name,
          version: availableVersion,
        })}
      >
        <Button onClick={onSetUp} size="compact" tone="subtle">
          {t(computersMessages.update)}
        </Button>
      </Hint>
    ) : null
  ) : rawStatus === "authentication_required" ? (
    availableVersion ? (
      <Hint
        align="end"
        floating
        placement="top"
        text={t(computersMessages.updateAvailableHint, {
          app: name,
          version: availableVersion,
        })}
      >
        <Button onClick={onSetUp} size="compact" tone="primary">
          {t(computersMessages.update)}
        </Button>
      </Hint>
    ) : (
      <Button onClick={onSetUp} size="compact" tone="primary">
        {t(computersMessages.signIn)}
      </Button>
    )
  ) : rawStatus === "incompatible" && !isPi ? (
    <Button onClick={onSetUp} size="compact" tone="primary">
      {t(computersMessages.update)}
    </Button>
  ) : isManagedSetupRuntime(app) ? (
    <Hint
      align="end"
      floating
      placement="top"
      text={runtimeMessage(computer, app, t)}
    >
      <Button onClick={onSetUp} size="compact" tone="subtle">
        {t(computersMessages.checkAgain)}
      </Button>
    </Hint>
  ) : (
    <RuntimeCheckCard
      align="end"
      app={app}
      cliInstallAvailable={cliInstallAvailable}
      computer={computer}
      floating
      focusable
    >
      <span className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
        <Icon icon={InformationCircleIcon} size={14} />
      </span>
    </RuntimeCheckCard>
  );

  const subline = !supported ? (
    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
      {t(computersMessages.needsNewerLinger)}
    </span>
  ) : installed && !online ? (
    <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
      {t(offlineAppStates[rawStatus])}
    </span>
  ) : needsAction ? (
    <span className="mt-0.5 block truncate text-[11px] text-app-warning">
      {t(onlineAppStates[rawStatus])}
    </span>
  ) : null;

  return (
    <div
      className={cn(
        "flex w-full flex-col justify-between gap-2.5 rounded-2xl px-3.5 py-3 transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none",
        !supported
          ? "bg-muted/30 opacity-65"
          : !installed
            ? "bg-muted/45 hover:bg-muted/75"
            : needsAction
              ? "bg-[var(--app-status-warning-surface)]/55"
              : active && online
                ? "bg-card shadow-sm"
                : "bg-card shadow-outline hover:shadow-sm",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center",
            installed && !online && "opacity-50 grayscale",
          )}
        >
          <AppBrandIcon
            active={installed && online && isReady}
            app={app}
            size={20}
          />
        </span>
        {topRight ? <span className="shrink-0">{topRight}</span> : null}
      </div>
      <Hint align="start" floating fullWidth placement="top" text={hint}>
        <div className="min-w-0">
          <span
            className={cn(
              "block truncate text-[13px] font-medium leading-tight",
              !supported || (installed && !online)
                ? "text-muted-foreground"
                : installed
                  ? "text-foreground"
                  : "text-foreground/80",
            )}
          >
            {name}
          </span>
          {subline}
        </div>
      </Hint>
    </div>
  );
}

type InstalledAppStatus = Exclude<
  LocalComputer["runtimes"][number]["status"],
  "not_installed"
>;

const onlineAppStates: Record<InstalledAppStatus, Message<string>> = {
  authentication_required: computersMessages.signedOut,
  error: computersMessages.couldNotCheck,
  incompatible: computersMessages.updateNeeded,
  ready: computersMessages.ready,
  unknown: computersMessages.couldNotCheck,
};

/** What an offline Computer last reported about an app. */
const offlineAppStates: Record<InstalledAppStatus, Message<string>> = {
  authentication_required: computersMessages.lastSeenSignedOut,
  error: computersMessages.lastCheckFailed,
  incompatible: computersMessages.lastSeenOutdated,
  ready: computersMessages.lastSeenReady,
  unknown: computersMessages.notCheckedYet,
};

/** The reason the Computer gave, or a plain "couldn't check" without one. */
function runtimeMessage(
  computer: LocalComputer,
  app: TeamHubLocalRuntimeType,
  t: Translate,
) {
  const runtime = computer.runtimes.find((item) => item.type === app);
  return (
    (runtime && localRuntimeMessage(runtime, app, computer.display_name, t)) ??
    t(computersMessages.couldNotCheckApp, { app: appNames[app] })
  );
}

/** Why an app could not be checked, with the command that checks it again. */
function RuntimeCheckCard({
  align,
  app,
  children,
  cliInstallAvailable,
  computer,
  floating = false,
  focusable = false,
}: {
  align?: "start" | "end";
  app: TeamHubLocalRuntimeType;
  children: ReactNode;
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  floating?: boolean;
  focusable?: boolean;
}) {
  const t = useT();
  return (
    <HintCard
      align={align}
      floating={floating}
      focusable={focusable}
      content={
        <>
          <span className="block text-sm font-medium text-foreground">
            {runtimeMessage(computer, app, t)}
          </span>
          {cliInstallAvailable ? (
            <>
              {t(computersMessages.checkAgainOn, {
                computer: computer.display_name,
              })}
              <CommandLine command={`${computerCommand()} runtime check`} />
            </>
          ) : null}
        </>
      }
    >
      {children}
    </HintCard>
  );
}

function WorkspaceFolderIcon() {
  return (
    <svg
      aria-hidden
      className="size-4 shrink-0"
      fill="none"
      viewBox="0 0 20 20"
    >
      <path
        d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.45c.44 0 .86.19 1.15.53l.85.99c.2.23.48.36.78.36H16A1.5 1.5 0 0 1 17.5 7.38V14.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"
        fill="currentColor"
        fillOpacity={0.08}
        stroke="currentColor"
        strokeLinejoin="round"
        strokeWidth={1.45}
      />
      <path
        d="M2.5 8.25h15"
        stroke="currentColor"
        strokeOpacity={0.28}
        strokeWidth={1.2}
      />
    </svg>
  );
}

function WorkspaceRows({ computer }: { computer: LocalComputer }) {
  const t = useT();
  return computer.workspace_grants.map((grant) => (
    <ComputerRow
      hint={t(computersMessages.workspaceHint)}
      key={grant.grant_id}
      mark={
        <RowMark>
          <WorkspaceFolderIcon />
        </RowMark>
      }
      subtitle={
        grant.mode === "read-only"
          ? t(computersMessages.agentsCanView)
          : t(computersMessages.agentsCanEdit)
      }
      title={grant.label}
    />
  ));
}

function AdvancedRows({
  cliInstallAvailable,
  computer,
  desktopChecked = false,
  desktopComputer,
  onDesktopReconnect,
  onDesktopRefresh,
  onRemove,
  onUpdate,
}: {
  cliInstallAvailable: boolean;
  computer: LocalComputer;
  desktopChecked?: boolean;
  desktopComputer?: DesktopComputer;
  onDesktopReconnect?: () => void;
  onDesktopRefresh?: () => void;
  onRemove?: () => void;
  onUpdate?: () => void;
}) {
  const t = useT();
  const computerIdRef = useRef<HTMLElement>(null);
  const command = computerCommand();
  const tools: [IconSvgElement, Message<string>, string][] = [
    [Activity01Icon, computersMessages.toolStatus, `${command} daemon status`],
    [RefreshIcon, computersMessages.toolRestart, `${command} daemon restart`],
    [Search01Icon, computersMessages.toolRecheck, `${command} runtime check`],
    [Link01Icon, computersMessages.reconnect, `${command} login`],
    [StopIcon, computersMessages.toolStop, `${command} daemon stop`],
  ];
  const row = "flex min-h-11 flex-wrap items-center gap-3 px-4 py-2";
  const label = "w-28 shrink-0 text-xs text-muted-foreground";
  const desktopStatus = desktopComputer?.status;
  return (
    <div className="divide-inset">
      <div className={row}>
        <span className={label}>{t(computersMessages.app)}</span>
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-foreground">
            {computer.daemon_version ?? t(computersMessages.notReported)}
          </span>
          {onUpdate &&
          (computer.upgrade_required || isUpgradeRecommended(computer)) ? (
            <button
              className="inline-flex items-center gap-1 text-xs font-medium text-app-warning hover:underline"
              onClick={onUpdate}
              type="button"
            >
              <Icon icon={RefreshIcon} size={12} />
              {computer.recommended_version
                ? t(computersMessages.versionAvailable, {
                    version: computer.recommended_version,
                  })
                : t(computersMessages.update)}
            </button>
          ) : null}
        </span>
      </div>
      <div className={row}>
        <span className={label}>{t(computersMessages.computerId)}</span>
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <code
            className="min-w-0 truncate font-mono text-xs text-muted-foreground"
            ref={computerIdRef}
          >
            {computer.computer_id}
          </code>
          <CopyValueButton
            selectionTargetRef={computerIdRef}
            value={computer.computer_id}
          />
        </span>
      </div>
      {desktopComputer && desktopStatus ? (
        <div className={cn(row, "items-start py-2.5")}>
          <span className={cn(label, "pt-1.5")}>
            {t(computersMessages.liveDiagnostics)}
          </span>
          <div className="min-w-0 flex-1 space-y-2.5">
            <dl className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">
                  {t(computersMessages.diagnosticBridge)}
                </dt>
                <dd className="mt-0.5 flex items-center gap-1.5 font-medium text-foreground">
                  <StatusDot tone={bridgeStatusTone(desktopStatus.bridge)} />
                  <span>{bridgeStatusLabel(desktopStatus.bridge, t)}</span>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t(computersMessages.diagnosticRuntime)}
                </dt>
                <dd className="mt-0.5 flex items-center gap-1.5 font-medium text-foreground">
                  <StatusDot tone={runtimeStatusTone(desktopStatus.runtime)} />
                  <span>{runtimeStatusLabel(desktopStatus.runtime, t)}</span>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t(computersMessages.diagnosticActiveOps)}
                </dt>
                <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                  {desktopStatus.activeOperations}
                </dd>
              </div>
            </dl>
            <div className="flex flex-wrap items-center gap-2">
              {onDesktopRefresh ? (
                <Button
                  loading={desktopComputer.refreshing}
                  onClick={onDesktopRefresh}
                  size="compact"
                  tone="secondary"
                >
                  {desktopComputer.refreshing ? null : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                  {t(
                    desktopComputer.refreshing
                      ? computersMessages.checkingStatus
                      : computersMessages.checkStatus,
                  )}
                </Button>
              ) : null}
              {onDesktopReconnect ? (
                <Button
                  loading={desktopComputer.connecting}
                  onClick={onDesktopReconnect}
                  size="compact"
                  tone="secondary"
                >
                  {desktopComputer.connecting ? null : (
                    <Icon icon={Link01Icon} size={14} />
                  )}
                  {t(
                    desktopComputer.connecting
                      ? computersMessages.reconnectingThisComputer
                      : computersMessages.reconnectThisComputer,
                  )}
                </Button>
              ) : null}
              {desktopChecked &&
              !desktopComputer.refreshing &&
              !desktopComputer.error ? (
                <span className="text-xs text-app-success" role="status">
                  {t(computersMessages.statusChecked)}
                </span>
              ) : null}
            </div>
            {desktopComputer.error ? (
              <p className="text-xs text-app-danger" role="alert">
                {desktopComputer.error}
              </p>
            ) : null}
          </div>
        </div>
      ) : cliInstallAvailable ? (
        <div className={cn(row, "items-start py-2.5")}>
          <span className={cn(label, "pt-1.5")}>
            {t(computersMessages.troubleshoot)}
          </span>
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-xs text-muted-foreground">
              {t(computersMessages.remoteCommandsHint, {
                computer: computer.display_name,
              })}
            </p>
            <span className="flex flex-wrap gap-1">
              {tools.map(([icon, name, toolCommand]) => (
                <HintCard
                  content={
                    <>
                      <span className="mb-1 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {t(name)}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                          <Icon icon={ComputerTerminal01Icon} size={12} />
                          {t(computersMessages.terminalCommandBadge)}
                        </span>
                      </span>
                      {t(computersMessages.runInTerminalOn, {
                        computer: computer.display_name,
                      })}
                      <CommandLine command={toolCommand} />
                    </>
                  }
                  key={name.id}
                >
                  <Button
                    size="compact"
                    title={t(computersMessages.showTerminalCommand, {
                      action: t(name),
                    })}
                    tone="ghost"
                  >
                    <Icon icon={icon} size={13} />
                    {t(name)}
                  </Button>
                </HintCard>
              ))}
            </span>
          </div>
        </div>
      ) : null}
      {onRemove ? (
        <div className={row}>
          <span className={label} />
          <Button
            className="-ml-2.5 border-transparent"
            data-voice-risk="never"
            onClick={onRemove}
            size="compact"
            tone="danger"
          >
            <Icon icon={Delete02Icon} size={14} />
            {t(computersMessages.removeComputer)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function bridgeStatusTone(bridge: string): "neutral" | "success" | "warning" {
  if (bridge === "online" || bridge === "connected") return "success";
  if (
    bridge === "auth_failed" ||
    bridge === "identity_conflict" ||
    bridge === "upgrade_required"
  ) {
    return "warning";
  }
  return "neutral";
}

function bridgeStatusLabel(bridge: string, t: Translate) {
  switch (bridge) {
    case "online":
    case "connected":
      return t(computersMessages.bridgeOnline);
    case "connecting":
      return t(computersMessages.bridgeConnecting);
    case "disconnected":
      return t(computersMessages.bridgeDisconnected);
    case "auth_failed":
      return t(computersMessages.bridgeAuthFailed);
    case "identity_conflict":
      return t(computersMessages.bridgeIdentityConflict);
    case "upgrade_required":
      return t(computersMessages.bridgeUpgradeRequired);
    default:
      return bridge;
  }
}

function runtimeStatusTone(runtime: string): "neutral" | "success" | "warning" {
  if (runtime === "ready" || runtime === "running") return "success";
  if (runtime === "crashed" || runtime === "draining") return "warning";
  return "neutral";
}

function runtimeStatusLabel(runtime: string, t: Translate) {
  switch (runtime) {
    case "ready":
    case "running":
      return t(computersMessages.runtimeReady);
    case "starting":
      return t(computersMessages.runtimeStarting);
    case "stopped":
      return t(computersMessages.runtimeStopped);
    case "draining":
      return t(computersMessages.runtimeDraining);
    case "crashed":
      return t(computersMessages.runtimeCrashed);
    default:
      return runtime;
  }
}

function UpgradeCommand({ platform }: { platform?: ComputerPlatform }) {
  const t = useT();
  const [selected, setSelected] = useState<ComputerPlatform | "">("");
  const target = selected || platform || "";
  return (
    <>
      <ComputerPlatformSelector value={target} onChange={setSelected} />
      {target ? (
        <>
          {target === "win32" ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {t(computersMessages.runInPowerShellWindows)}
            </p>
          ) : null}
          <CommandLine command={computerInstallCommand(target)} key={target} />
        </>
      ) : null}
    </>
  );
}

export function platformLabel(platform?: ComputerPlatform) {
  return platform
    ? { darwin: "macOS", linux: "Linux", win32: "Windows" }[platform]
    : null;
}
