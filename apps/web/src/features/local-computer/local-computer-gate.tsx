import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, type ReactNode, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { readDiscovery } from "@/features/rooms/interface-mode/discovery";
import { ModelSetup } from "@/features/rooms/interface-mode/model-setup";
import { Spinner } from "@/components/ui/spinner";
import { pluginDockMessages } from "@/features/plugins/plugin-dock.messages";
import { anotherMeQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { CommandLine } from "./computer-app-setup-dialog";
import {
  browserComputerPlatform,
  computerCommand,
  computerInstallCommand,
  ComputerPlatformSelector,
} from "./computer-platform";
import {
  appNames,
  appStatus,
  appSupported,
  runtimeStatusLabels,
  subscriptionAppOrder,
} from "./computer-readiness";
import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { useCliInstallAvailable, useDesktopComputer } from "./desktop-computer";
import { DesktopComputerSetup } from "./desktop-computer-setup";
import { localComputersQueryOptions } from "./local-computer-queries";
import { LocalRuntimeAuthenticationGuidance } from "./local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "./local-runtime-install-guidance";
import { ServerConnection } from "./server-connection";

type LocalComputer = TeamHubLocalComputerPage["items"][number];
type RuntimeStatus = LocalComputer["runtimes"][number]["status"];

// Runtime installs and sign-ins happen on the Computer and reach the Web only
// through the inventory, so the gate polls while it is open.
const pollIntervalMs = 3_000;

function keepGateOpen() {}

/**
 * Every model call, Another Me's included, runs on the Human's own Computer,
 * so this build has nothing to offer before one runs an AI app. TeamHub
 * creates Another Me the first time such a Computer comes online; until then
 * this gate covers the product except Settings, where a Pi-only Computer
 * loads its first local model. It exists only while no hosted runtime does.
 */
export function LocalComputerGate({
  accountId,
  onBrowseReadOnly,
  onSignOut,
  signingOut,
  tenantId,
}: {
  accountId?: string;
  /** Optional escape hatch letting the user browse existing rooms read-only. */
  onBrowseReadOnly?: () => void;
  onSignOut: () => void;
  signingOut: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [simple] = useState(
    () => accountId && readDiscovery(accountId).mode === "simple",
  );
  const desktop = useDesktopComputer();
  const cliInstallAvailable = useCliInstallAvailable();
  const [platform, setPlatform] = useState(browserComputerPlatform);
  const [cliStepsOpen, setCliStepsOpen] = useState(false);
  // The desktop preloads this page hidden so "Open Linger" can reveal a
  // rendered Room, and the realtime stream is closed while hidden, so the gate
  // keeps polling in the background or it never sees Another Me arrive.
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    refetchInterval: pollIntervalMs,
    refetchIntervalInBackground: true,
  });
  useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    refetchInterval: pollIntervalMs,
    refetchIntervalInBackground: true,
  });
  const computer = gateComputer(computers.data?.items ?? []);
  const online = computer?.status === "online" && !computer.upgrade_required;
  const ready = online && hasReadyRuntime(computer);
  const desktopOnlyStep = Boolean(
    desktop && (!computer || !cliInstallAvailable),
  );
  const command = computerCommand();

  const dismissGate = onBrowseReadOnly ?? keepGateOpen;
  const showWebExploreCard =
    !ready && !desktop && !computer && Boolean(onBrowseReadOnly);
  const showCliSteps = !showWebExploreCard || cliStepsOpen;

  return (
    <ModalDialog
      ariaLabel={t(computersMessages.gateTitle)}
      className="workspace-scrollbar flex flex-col overflow-x-hidden overflow-y-auto p-0 text-foreground"
      onCancel={dismissGate}
      onClose={dismissGate}
      size="md"
    >
      <header className="px-4 pb-4 pt-5 sm:px-6">
        <h2 className="text-lg" id="local-computer-gate-title">
          {t(computersMessages.gateTitle)}
        </h2>
        <p className="mt-1 text-sm text-app-muted">
          {t(computersMessages.gateIntro)}
        </p>
        {desktop || !showCliSteps ? null : (
          <div
            data-testid="gate-platform-selector"
            style={
              {
                "--app-field-focus": "hsl(var(--town-foreground))",
                "--app-ring": "hsl(var(--town-foreground) / 0.35)",
              } as CSSProperties
            }
          >
            <ComputerPlatformSelector onChange={setPlatform} value={platform} />
          </div>
        )}
      </header>

      {showWebExploreCard && onBrowseReadOnly ? (
        <div
          className="mx-4 mb-4 rounded-xl border border-border bg-app-surface p-4 sm:mx-6"
          data-testid="gate-web-explore-card"
        >
          <p className="text-sm font-medium text-app-ink">
            {t(computersMessages.gateExploreTitle)}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-app-muted">
            {t(computersMessages.gateExploreBody)}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button onClick={onBrowseReadOnly} size="compact" tone="primary">
              {t(computersMessages.browseReadOnly)}
            </Button>
            <Button
              aria-expanded={cliStepsOpen}
              data-testid="gate-cli-toggle"
              data-voice-close={cliStepsOpen ? "" : undefined}
              onClick={() => setCliStepsOpen((open) => !open)}
              size="compact"
              tone="secondary"
            >
              {cliStepsOpen
                ? t(computersMessages.gateHideCliSetup)
                : t(computersMessages.gateShowCliSetup)}
            </Button>
          </div>
        </div>
      ) : null}

      {computers.isError ? (
        <div className="px-4 pt-4 sm:px-6">
          <FormFeedback tone="danger">
            <span className="flex flex-wrap items-center gap-2">
              <span>
                {computers.error instanceof Error && computers.error.message
                  ? computers.error.message
                  : t(computersMessages.couldNotCheckComputersRightNow)}
              </span>
              <button
                className="font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                disabled={computers.isFetching}
                onClick={() => void computers.refetch()}
                type="button"
              >
                {computers.isFetching
                  ? t(computersMessages.retrying)
                  : t(commonMessages.retry)}
              </button>
            </span>
          </FormFeedback>
        </div>
      ) : null}

      {ready ? (
        <p
          className="flex items-center justify-center gap-2 px-4 py-10 text-sm sm:px-6"
          role="status"
        >
          <Spinner size={14} />
          {t(computersMessages.gateReady)}
        </p>
      ) : showCliSteps ? (
        <ol className="px-4 sm:px-6">
          {desktopOnlyStep && desktop ? (
            <GateStep
              number={1}
              state={online ? "done" : "current"}
              title={t(computerSetupMessages.connectThisComputer)}
            >
              {online && computer ? (
                <p className="mt-2 text-xs text-app-success" role="status">
                  {t(computersMessages.computerOnline, {
                    computer: computer.display_name,
                  })}
                </p>
              ) : (
                <DesktopComputerSetup desktop={desktop} />
              )}
            </GateStep>
          ) : (
            <>
              <GateStep
                number={1}
                state={computer ? "done" : "current"}
                title={t(computersMessages.installTheCli)}
              >
                <CommandLine
                  command={computerInstallCommand(platform)}
                  key={platform}
                />
              </GateStep>
              <GateStep
                number={2}
                state={online ? "done" : computer ? "current" : "next"}
                title={t(computerSetupMessages.connectThisComputer)}
              >
                <CommandLine command={`${command} login`} />
                <ConnectionStatus
                  command={command}
                  computer={computer}
                  hasError={computers.isError}
                />
              </GateStep>
            </>
          )}
          <GateStep
            number={desktopOnlyStep ? 2 : 3}
            state={online ? "current" : "next"}
            title={t(computersMessages.setUpAiApp)}
          >
            {computer && online ? (
              simple ? (
                <div
                  className="mt-2 min-w-0 space-y-3 rounded-xl border border-border bg-card p-3"
                  data-testid="local-computer-gate-simple-card"
                >
                  <ModelSetup
                    computer={computer.display_name}
                    computerId={computer.computer_id}
                    embedded
                    tenantId={tenantId}
                  />
                  <div className="border-t border-border/70 pt-2.5">
                    <AppSetup compact computer={computer} tenantId={tenantId} />
                  </div>
                </div>
              ) : (
                <AppSetup computer={computer} tenantId={tenantId} />
              )
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                {t(computersMessages.availableOnceOnline)}
              </p>
            )}
          </GateStep>
        </ol>
      ) : null}
      {ready || desktop || !showCliSteps ? null : (
        <div className="px-4 pb-5 sm:px-6">
          <ServerConnection tenantId={tenantId} />
        </div>
      )}

      <footer
        className={cn(
          "flex flex-wrap items-center gap-2 bg-muted/40 px-4 py-3 sm:px-6",
          onBrowseReadOnly && !showWebExploreCard
            ? "justify-between"
            : "justify-end",
        )}
      >
        {onBrowseReadOnly && !showWebExploreCard ? (
          <Button onClick={onBrowseReadOnly} tone="secondary">
            {t(computersMessages.browseReadOnly)}
          </Button>
        ) : null}
        <Button
          data-voice-risk="never"
          disabled={signingOut}
          onClick={onSignOut}
          tone="ghost"
        >
          {signingOut
            ? t(computersMessages.signingOut)
            : t(computersMessages.signOut)}
        </Button>
      </footer>
    </ModalDialog>
  );
}

function ConnectionStatus({
  command,
  computer,
  hasError,
}: {
  command: string;
  computer: LocalComputer | undefined;
  hasError: boolean;
}) {
  const t = useT();
  if (!computer) {
    if (hasError) return null;
    return (
      <p
        className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
        role="status"
      >
        <Spinner size={12} />
        {t(computersMessages.waitingForComputer)}
      </p>
    );
  }
  if (computer.upgrade_required)
    return (
      <p className="mt-2 text-xs text-app-warning" role="status">
        {t(computersMessages.computerNeedsUpdate, {
          computer: computer.display_name,
        })}
      </p>
    );
  if (computer.status !== "online")
    return (
      <p className="mt-2 text-xs text-app-warning" role="status">
        <RichMessage
          message={computersMessages.computerOfflineStart}
          tags={{
            code: (text) => (
              <code className="font-mono [overflow-wrap:anywhere]">{text}</code>
            ),
          }}
          values={{
            command: `${command} daemon start`,
            computer: computer.display_name,
          }}
        />
      </p>
    );
  return (
    <p className="mt-2 text-xs text-app-success" role="status">
      {t(computersMessages.computerOnline, { computer: computer.display_name })}
    </p>
  );
}

function AppSetup({
  compact = false,
  computer,
  tenantId,
}: {
  compact?: boolean;
  computer: LocalComputer;
  tenantId: string;
}) {
  const t = useT();
  const apps = subscriptionAppOrder.filter((app) =>
    appSupported(computer, app),
  );
  const missing = apps.filter(
    (app) => appStatus(computer, app) === "not_installed",
  );
  const outdated = apps.filter(
    (app) => appStatus(computer, app) === "incompatible",
  );
  const signIn = apps.filter(
    (app) => appStatus(computer, app) === "authentication_required",
  );
  return (
    <div className={compact ? "min-w-0 space-y-2.5" : "mt-2 min-w-0 space-y-3"}>
      {compact ? null : (
        <>
          <p className="text-xs text-muted-foreground">
            {t(computersMessages.aiAppsHint)}
          </p>
          <ul className="rounded-lg border border-border">
            {apps.map((app) => (
              <AppRow app={app} key={app} status={appStatus(computer, app)} />
            ))}
          </ul>
        </>
      )}
      <Link
        className="inline-block text-xs font-medium underline underline-offset-2"
        to={`/t/${encodeURIComponent(tenantId)}/settings/plugins?computer=${encodeURIComponent(computer.computer_id)}`}
      >
        {t(pluginDockMessages.manage)}
      </Link>
      {signIn.map((app) => (
        <div className="text-xs" key={app} role="status">
          <LocalRuntimeAuthenticationGuidance
            computer={computer}
            computerName={computer.display_name}
            runtimeType={app}
          />
        </div>
      ))}
      {signIn.length === 0 ? (
        <>
          <LocalRuntimeInstallGuidance
            action="update"
            computerName={computer.display_name}
            platform={computer.platform}
            runtimeTypes={outdated}
          />
          <LocalRuntimeInstallGuidance
            computerName={computer.display_name}
            platform={computer.platform}
            runtimeTypes={missing}
          />
        </>
      ) : null}
      <p className="text-xs text-muted-foreground">
        <RichMessage
          message={computersMessages.orRunLocalModel}
          tags={{
            link: (text) => (
              <Link
                className="text-foreground underline underline-offset-2"
                to={`/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(computer.computer_id)}`}
              >
                {text}
              </Link>
            ),
          }}
          values={{ computer: computer.display_name }}
        />
      </p>
      <p
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
        role="status"
      >
        <Spinner size={12} />
        {t(computersMessages.checkingComputer, {
          computer: computer.display_name,
        })}
      </p>
    </div>
  );
}

function AppRow({
  app,
  status,
}: {
  app: TeamHubLocalRuntimeType;
  status: RuntimeStatus;
}) {
  const t = useT();
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-sm">
      {appNames[app]}
      <span
        className={cn(
          "text-xs",
          status === "ready"
            ? "text-app-success"
            : status === "authentication_required"
              ? "text-app-warning"
              : "text-muted-foreground",
        )}
      >
        {t(
          typeof status === "string" &&
            Object.hasOwn(runtimeStatusLabels, status)
            ? runtimeStatusLabels[status]
            : runtimeStatusLabels.unknown,
        )}
      </span>
    </li>
  );
}

function GateStep({
  children,
  number,
  state,
  title,
}: {
  children: ReactNode;
  number: number;
  state: "done" | "current" | "next";
  title: string;
}) {
  return (
    <li className="flex gap-3 py-4">
      <span
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold",
          state === "done"
            ? "bg-app-success text-primary-foreground"
            : state === "current"
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground",
        )}
      >
        {state === "done" ? <Icon icon={Tick02Icon} size={12} /> : number}
      </span>
      <div className={cn("min-w-0 flex-1", state === "next" && "opacity-60")}>
        <p className="text-sm font-medium">{title}</p>
        {children}
      </div>
    </li>
  );
}

/** The Computer closest to running Another Me: online and ready first. */
function gateComputer(computers: readonly LocalComputer[]) {
  const online = computers.filter(
    (computer) => computer.status === "online" && !computer.upgrade_required,
  );
  return online.find(hasReadyRuntime) ?? online[0] ?? computers[0] ?? undefined;
}

function hasReadyRuntime(computer: LocalComputer) {
  return (
    Array.isArray(computer?.runtimes) &&
    computer.runtimes.some(
      (runtime) =>
        runtime?.status === "ready" &&
        Array.isArray(runtime?.models) &&
        runtime.models.length > 0,
    )
  );
}
