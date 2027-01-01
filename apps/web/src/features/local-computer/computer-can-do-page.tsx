import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  Cursor02Icon,
  Download01Icon,
  EyeIcon,
  FlashIcon,
  Folder01Icon,
  HardDriveIcon,
  LaptopIcon,
  Mic01Icon,
  RefreshIcon,
  SecurityCheckIcon,
  Settings01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { computerAppGrantsQueryOptions } from "./app-grants-api";
import {
  computerPermissionActionLabel,
  computerPermissionDescription,
  computerPermissionName,
  computerPermissionStateLabel,
  computerSubjectName,
  desktopPermissionActionLabel,
  nextComputerPermissionStep,
  nextDesktopPermissionStep,
  summarizeComputerPermissions,
  type MacPermissionEntry,
} from "./computer-can-do";
import {
  actOnComputerPermission,
  type ComputerPermissionAction,
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
} from "./computer-permissions-api";
import { RowMark, StatusDot } from "./computer-row";
import { computersMessages } from "./computers.messages";
import {
  desktopPermissions,
  type DesktopExtendedPermissionId,
  type DesktopPermissionOverview,
  type DesktopPermissionOverviewEntry,
  type DesktopPermissionStep,
  useDesktopComputer,
} from "./desktop-computer";
import { localComputersQueryOptions } from "./local-computer-queries";

type PageAction =
  | { kind: "teamhub"; action: ComputerPermissionAction }
  | { kind: "desktop"; step: DesktopPermissionStep };

interface PermissionRowModel {
  key: string;
  id: string;
  subject: string;
  state: MacPermissionEntry["state"];
  relaunchRequired: boolean;
  optional?: boolean;
  settingsOnly?: boolean;
  primaryAction?: {
    ariaLabel: string;
    label: string;
    payload: PageAction;
    tone: "primary" | "secondary";
  };
  settingsAction?: {
    ariaLabel: string;
    payload: PageAction;
  };
}

const permissionIcons: Partial<Record<string, IconSvgElement>> = {
  accessibility: Cursor02Icon,
  app_management: Download01Icon,
  automation: FlashIcon,
  folders: Folder01Icon,
  full_disk: HardDriveIcon,
  microphone: Mic01Icon,
  screen_recording: EyeIcon,
};

function iconForPermission(id: string): IconSvgElement {
  return permissionIcons[id] ?? Shield01Icon;
}

function isKnownExtendedPermissionId(
  id: string,
): id is DesktopExtendedPermissionId {
  return (
    id === "screen_recording" ||
    id === "accessibility" ||
    id === "microphone" ||
    id === "automation" ||
    id === "folders" ||
    id === "full_disk" ||
    id === "app_management"
  );
}

function isTeamHubPermissionId(
  id: string,
): id is NonNullable<ComputerPermissionAction["permission"]> {
  return id === "screen_recording" || id === "accessibility";
}

function shortActionLabel(
  actionKind: "prompt" | "open_settings" | "relaunch",
  subject: string,
  t: Translate,
): string {
  if (actionKind === "relaunch") {
    return subject === "computer_use"
      ? t(computersMessages.actionRelaunchDriver)
      : t(computersMessages.actionRelaunchLinger);
  }
  if (actionKind === "prompt") {
    return t(computersMessages.actionRequest);
  }
  return t(computersMessages.actionOpenSettingsShort);
}

function buildTeamHubRow(
  subject: ComputerPermissionAction["subject"],
  entry: {
    id: NonNullable<ComputerPermissionAction["permission"]>;
    prompt: "available" | "settings_only";
    relaunch_required: boolean;
    state: MacPermissionEntry["state"];
  },
  useLocalDesktopIpc: boolean,
  t: Translate,
): PermissionRowModel {
  const step = nextComputerPermissionStep(subject, entry);
  const toPayload = (action: ComputerPermissionAction): PageAction => {
    if (useLocalDesktopIpc) {
      if (action.action === "relaunch" && action.subject === "linger") {
        return {
          kind: "desktop",
          step: { action: "relaunch", subject: "linger" },
        };
      }
      if (
        action.action === "open_settings" &&
        action.permission &&
        isKnownExtendedPermissionId(action.permission)
      ) {
        return {
          kind: "desktop",
          step: {
            action: "open_settings",
            permission: action.permission,
            subject: action.subject,
          },
        };
      }
      if (
        action.action === "prompt" &&
        action.subject === "linger" &&
        action.permission &&
        isTeamHubPermissionId(action.permission)
      ) {
        return {
          kind: "desktop",
          step: {
            action: "prompt",
            permission: action.permission,
            subject: "linger",
          },
        };
      }
    }
    return { action, kind: "teamhub" };
  };

  const settingsPayload = isTeamHubPermissionId(entry.id)
    ? toPayload({ action: "open_settings", permission: entry.id, subject })
    : undefined;

  return {
    id: entry.id,
    key: `${subject}:${entry.id}`,
    primaryAction: step
      ? {
          ariaLabel: computerPermissionActionLabel(step, t),
          label: shortActionLabel(step.action, subject, t),
          payload: toPayload(step),
          tone: step.action === "relaunch" ? "primary" : "secondary",
        }
      : undefined,
    relaunchRequired: entry.relaunch_required,
    settingsAction:
      settingsPayload && step?.action !== "open_settings"
        ? {
            ariaLabel: t(computersMessages.actionOpenSettingsPermission, {
              permission: computerPermissionName(entry.id, t),
            }),
            payload: settingsPayload,
          }
        : undefined,
    settingsOnly: entry.prompt === "settings_only" && entry.state === "unknown",
    state: entry.state,
    subject,
  };
}

function buildDesktopRow(
  entry: DesktopPermissionOverviewEntry,
  t: Translate,
): PermissionRowModel {
  const step = nextDesktopPermissionStep(entry);
  const settingsStep: DesktopPermissionStep = {
    action: "open_settings",
    permission: entry.id,
    subject: "linger",
  };
  return {
    id: entry.id,
    key: `desktop:${entry.id}`,
    optional: entry.id === "full_disk",
    primaryAction: step
      ? {
          ariaLabel: desktopPermissionActionLabel(step, t),
          label: shortActionLabel(step.action, "linger", t),
          payload: { kind: "desktop", step },
          tone: step.action === "relaunch" ? "primary" : "secondary",
        }
      : undefined,
    relaunchRequired: entry.relaunch_required,
    settingsAction:
      step?.action !== "open_settings"
        ? {
            ariaLabel: t(computersMessages.actionOpenSettingsPermission, {
              permission: computerPermissionName(entry.id, t),
            }),
            payload: { kind: "desktop", step: settingsStep },
          }
        : undefined,
    settingsOnly: entry.id === "app_management",
    state: entry.state,
    subject: "linger",
  };
}

function statusBadgeProps(
  row: PermissionRowModel,
  t: Translate,
): { label: string; tone: "success" | "warning" | "neutral" } {
  if (row.relaunchRequired) {
    return {
      label: t(computersMessages.permissionRelaunchState),
      tone: "warning",
    };
  }
  if (row.settingsOnly) {
    return {
      label: t(computersMessages.permissionManageInSettings),
      tone: "neutral",
    };
  }
  if (row.state === "granted") {
    return {
      label: computerPermissionStateLabel("granted", t),
      tone: "success",
    };
  }
  if (row.state === "denied") {
    return {
      label: computerPermissionStateLabel("denied", t),
      tone: "warning",
    };
  }
  return {
    label: computerPermissionStateLabel(row.state, t),
    tone: "neutral",
  };
}

/** The owner reviews and manages macOS permissions and capabilities for a Mac. */
export function ComputerCanDoPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const computerId = requireRoomRouteParam(useParams().computerId, "Computer");
  const desktop = useDesktopComputer();
  const desktopPermsApi = desktopPermissions();
  const isLocalDesktop = Boolean(
    desktop?.status?.computerId && desktop.status.computerId === computerId,
  );
  const canReadDesktopOverview = Boolean(
    isLocalDesktop && desktopPermsApi?.getOverview,
  );

  const computers = useQuery(localComputersQueryOptions(client, tenantId));
  const permissions = useQuery(
    computerPermissionsQueryOptions(client, tenantId, computerId, true),
  );
  const desktopOverviewQueryKey = [
    "desktop",
    "permissions-overview",
    computerId,
  ] as const;
  const desktopOverview = useQuery<DesktopPermissionOverview>({
    enabled: canReadDesktopOverview,
    queryFn: () => desktopPermsApi!.getOverview!(),
    queryKey: desktopOverviewQueryKey,
    refetchInterval: 2_000,
    retry: false,
  });

  const computer = (
    Array.isArray(computers.data?.items)
      ? computers.data.items.filter(
          (item): item is NonNullable<typeof item> =>
            Boolean(item) && typeof item === "object",
        )
      : []
  ).find((item) => item.computer_id === computerId);

  const appGrants = useQuery({
    ...computerAppGrantsQueryOptions(client, tenantId, computerId),
    enabled: Boolean(computer && computer.status === "online"),
  });

  const actPendingRef = useRef(false);
  const act = useMutation({
    mutationFn: async (payload: PageAction) => {
      if (payload.kind === "desktop") {
        if (!desktopPermsApi) {
          throw new Error("Desktop permissions bridge unavailable");
        }
        await desktopPermsApi.act(payload.step);
        return undefined;
      }
      return actOnComputerPermission(
        client,
        tenantId,
        computerId,
        payload.action,
      );
    },
    onSettled: () => {
      actPendingRef.current = false;
    },
    onSuccess: async (nextStatus) => {
      const teamHubKey = computerPermissionsQueryKey(tenantId, computerId);
      if (nextStatus) {
        queryClient.setQueryData(teamHubKey, nextStatus);
      } else {
        await queryClient.invalidateQueries({ queryKey: teamHubKey });
      }
      if (canReadDesktopOverview) {
        await queryClient.invalidateQueries({
          queryKey: desktopOverviewQueryKey,
        });
      }
    },
  });

  function runPermissionAction(payload: PageAction) {
    if (actPendingRef.current || act.isPending) return;
    actPendingRef.current = true;
    act.mutate(payload);
  }

  const name =
    computer?.display_name ?? t(computersMessages.thisComputerFallback);
  const backHref = `/t/${encodeURIComponent(tenantId)}/settings/computers?computer=${encodeURIComponent(computerId)}`;
  const useLocalIpcForLinger = Boolean(isLocalDesktop && desktopPermsApi);

  const rawSubjects = Array.isArray(permissions.data?.subjects)
    ? permissions.data.subjects.filter(
        (item): item is NonNullable<typeof item> =>
          Boolean(item) && typeof item === "object",
      )
    : [];
  const lingerSubject = rawSubjects.find((item) => item.subject === "linger");
  const cuaSubject = rawSubjects.find(
    (item) => item.subject === "computer_use",
  );
  const unknownSubjects = rawSubjects.filter(
    (item) => item.subject !== "linger" && item.subject !== "computer_use",
  );

  const desktopById = new Map<
    DesktopExtendedPermissionId,
    DesktopPermissionOverviewEntry
  >(
    (Array.isArray(desktopOverview.data?.permissions)
      ? desktopOverview.data.permissions.filter(
          (entry): entry is DesktopPermissionOverviewEntry =>
            Boolean(entry) && typeof entry === "object",
        )
      : []
    ).map((entry) => [entry.id, entry]),
  );

  const controlRows: PermissionRowModel[] = [];
  const lingerEntries = Array.isArray(lingerSubject?.permissions)
    ? lingerSubject.permissions.filter(
        (entry): entry is NonNullable<typeof entry> =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const seenLingerIds = new Set<string>();

  for (const entry of lingerEntries) {
    seenLingerIds.add(entry.id);
    const localMatch = isKnownExtendedPermissionId(entry.id)
      ? desktopById.get(entry.id)
      : undefined;
    const mergedEntry = localMatch
      ? {
          ...entry,
          relaunch_required:
            entry.relaunch_required || localMatch.relaunch_required,
          state: localMatch.state,
        }
      : entry;
    controlRows.push(
      buildTeamHubRow("linger", mergedEntry, useLocalIpcForLinger, t),
    );
  }

  // If local Desktop overview is ready while TeamHub hasn't returned linger entries yet,
  // still show the core Screen Recording & Accessibility rows seamlessly.
  for (const coreId of ["screen_recording", "accessibility"] as const) {
    if (!seenLingerIds.has(coreId)) {
      const localEntry = desktopById.get(coreId);
      if (localEntry) {
        seenLingerIds.add(coreId);
        controlRows.push(buildDesktopRow(localEntry, t));
      }
    }
  }

  const automationEntry = desktopById.get("automation");
  if (automationEntry) {
    controlRows.push(buildDesktopRow(automationEntry, t));
  }

  const voiceAndFilesRows: PermissionRowModel[] = [];
  for (const id of ["microphone", "folders", "full_disk"] as const) {
    const entry = desktopById.get(id);
    if (entry) voiceAndFilesRows.push(buildDesktopRow(entry, t));
  }

  const updatesRows: PermissionRowModel[] = [];
  const appManagementEntry = desktopById.get("app_management");
  if (appManagementEntry) {
    updatesRows.push(buildDesktopRow(appManagementEntry, t));
  }

  const cuaRows: PermissionRowModel[] = (
    Array.isArray(cuaSubject?.permissions)
      ? cuaSubject.permissions.filter(
          (entry): entry is NonNullable<typeof entry> =>
            Boolean(entry) && typeof entry === "object",
        )
      : []
  ).map((entry) =>
    buildTeamHubRow("computer_use", entry, useLocalIpcForLinger, t),
  );

  const summary = summarizeComputerPermissions(
    permissions.data,
    desktopOverview.data,
  );
  const hasAnyContent =
    controlRows.length > 0 ||
    cuaRows.length > 0 ||
    voiceAndFilesRows.length > 0 ||
    updatesRows.length > 0 ||
    unknownSubjects.length > 0;
  const needsLingerRelaunch = controlRows.some(
    (row) => row.subject === "linger" && row.relaunchRequired,
  );
  const signing = desktopOverview.data?.signing;
  const isChecking = permissions.isFetching || desktopOverview.isFetching;
  const initialPending =
    permissions.isPending &&
    (!canReadDesktopOverview || desktopOverview.isPending);

  function handleRecheck() {
    void permissions.refetch();
    if (canReadDesktopOverview) void desktopOverview.refetch();
    if (computer && computer.status === "online") void appGrants.refetch();
  }

  const folderCount = Array.isArray(computer?.workspace_grants)
    ? computer.workspace_grants.filter(
        (grant) => Boolean(grant) && typeof grant === "object",
      ).length
    : 0;
  const desktopAppsCount = Array.isArray(appGrants.data?.items)
    ? appGrants.data.items.filter(
        (grant) => Boolean(grant) && typeof grant === "object",
      ).length
    : 0;

  return (
    <main className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-10">
      <header className="space-y-1.5">
        <Link
          className="-ml-2 inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
          to={backHref}
        >
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t(computersMessages.backToComputer)}
        </Link>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl text-foreground">
            {t(computersMessages.whatComputerCanDo, { name })}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            {summary ? (
              <span
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
                  summary.relaunchRequired || summary.attention > 0
                    ? "bg-[var(--app-status-warning-surface)] text-app-warning"
                    : "bg-[var(--app-status-success-surface)] text-app-success",
                )}
              >
                <StatusDot
                  tone={
                    summary.relaunchRequired || summary.attention > 0
                      ? "warning"
                      : "success"
                  }
                />
                {summary.relaunchRequired
                  ? t(computersMessages.permissionsRelaunchNeeded)
                  : summary.attention === 0
                    ? t(computersMessages.permissionsAllSet)
                    : t(computersMessages.permissionsProgressSummary, {
                        granted: summary.granted,
                        total: summary.total,
                      })}
              </span>
            ) : null}
            <Button
              disabled={isChecking}
              onClick={handleRecheck}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              {t(
                isChecking
                  ? computersMessages.recheckingPermissions
                  : computersMessages.recheckPermissions,
              )}
            </Button>
          </div>
        </div>

        <p className="text-sm text-muted-foreground">
          {t(computersMessages.canDoIntro)}
        </p>
        {!isLocalDesktop && hasAnyContent ? (
          <p className="text-xs text-muted-foreground/85">
            {t(computersMessages.remoteMacPermissionsNote, { name })}
          </p>
        ) : null}
      </header>

      {needsLingerRelaunch ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-3.5"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-card/80 text-app-warning shadow-outline">
              <Icon icon={RefreshIcon} size={16} />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(computersMessages.relaunchBannerTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(computersMessages.relaunchBannerBody)}
              </p>
            </div>
          </div>
          <Button
            disabled={act.isPending}
            onClick={() =>
              runPermissionAction(
                useLocalIpcForLinger
                  ? {
                      kind: "desktop",
                      step: { action: "relaunch", subject: "linger" },
                    }
                  : {
                      action: { action: "relaunch", subject: "linger" },
                      kind: "teamhub",
                    },
              )
            }
            size="compact"
            tone="primary"
            type="button"
          >
            {t(computersMessages.actionRelaunchLinger)}
          </Button>
        </div>
      ) : null}

      {signing?.mode === "adhoc" ? (
        <div
          className="flex items-start gap-3 rounded-2xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]/75 px-4 py-3.5"
          role="note"
        >
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-card/80 text-app-warning shadow-outline">
            <Icon icon={Alert02Icon} size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(computersMessages.signingAdhocTitle)}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {t(computersMessages.signingAdhocBody)}
            </p>
          </div>
        </div>
      ) : signing?.stableIdentity ? (
        <div className="flex items-center gap-2.5 rounded-2xl bg-[var(--app-status-success-surface)]/70 px-4 py-2.5 text-xs text-app-success">
          <Icon className="shrink-0" icon={SecurityCheckIcon} size={15} />
          <span>
            {signing.mode === "developer-id"
              ? t(computersMessages.signingStableDeveloperId)
              : t(computersMessages.signingStableSelfSigned, {
                  authority: signing.authority ?? "LingerX",
                })}
          </span>
        </div>
      ) : null}

      {initialPending ? (
        <div
          className="rounded-2xl bg-card px-4 py-6 text-sm text-muted-foreground shadow-outline"
          role="status"
        >
          {t(computersMessages.checkingPermissions)}
        </div>
      ) : permissions.isError && !hasAnyContent ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-3.5"
          role="alert"
        >
          <p className="text-sm text-app-danger">
            {t(computersMessages.permissionsReadError)}
          </p>
          <Button
            onClick={handleRecheck}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.tryAgain)}
          </Button>
        </div>
      ) : !hasAnyContent ? (
        <div
          className="rounded-2xl bg-card px-4 py-6 text-sm text-muted-foreground shadow-outline"
          role="status"
        >
          {t(computersMessages.noMacPermissions)}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {controlRows.length > 0 ? (
            <PermissionCardSection
              disabled={act.isPending}
              onAction={runPermissionAction}
              rows={controlRows}
              t={t}
              title={t(computersMessages.canDoSectionControl)}
            />
          ) : null}

          {cuaRows.length > 0 ? (
            <PermissionCardSection
              disabled={act.isPending}
              hint={t(computersMessages.canDoSectionComputerUseHint)}
              onAction={runPermissionAction}
              rows={cuaRows}
              t={t}
              title={t(computersMessages.canDoSectionComputerUse)}
            />
          ) : null}

          {voiceAndFilesRows.length > 0 ? (
            <PermissionCardSection
              disabled={act.isPending}
              onAction={runPermissionAction}
              rows={voiceAndFilesRows}
              t={t}
              title={t(computersMessages.canDoSectionVoiceAndFiles)}
            />
          ) : null}

          {updatesRows.length > 0 ? (
            <PermissionCardSection
              disabled={act.isPending}
              onAction={runPermissionAction}
              rows={updatesRows}
              t={t}
              title={t(computersMessages.canDoSectionUpdates)}
            />
          ) : null}

          {unknownSubjects.map((subject) => {
            const subjectLabel = computerSubjectName(subject.subject, t);
            const rows = (
              Array.isArray(subject.permissions)
                ? subject.permissions.filter(
                    (entry): entry is NonNullable<typeof entry> =>
                      Boolean(entry) && typeof entry === "object",
                  )
                : []
            ).map((entry) => buildTeamHubRow(subject.subject, entry, false, t));
            return (
              <PermissionCardSection
                disabled={act.isPending}
                key={subject.subject}
                onAction={runPermissionAction}
                rows={rows}
                t={t}
                title={subjectLabel}
              />
            );
          })}

          {computer ? (
            <section
              aria-label={t(computersMessages.canDoSectionBoundaries)}
              className="space-y-2"
            >
              <div className="px-1">
                <h2 className="text-xs font-medium text-muted-foreground">
                  {t(computersMessages.canDoSectionBoundaries)}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground/80">
                  {t(computersMessages.canDoSectionBoundariesHint)}
                </p>
              </div>
              <div className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card shadow-outline">
                <div className="flex min-h-14 items-center gap-3.5 px-4 py-3">
                  <RowMark>
                    <Icon icon={Folder01Icon} size={16} />
                  </RowMark>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {t(computersMessages.canDoWorkspaceFoldersLabel)}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {folderCount === 0
                        ? t(computersMessages.canDoWorkspaceFoldersNone)
                        : t(computersMessages.canDoWorkspaceFoldersSummary, {
                            count: folderCount,
                          })}
                    </p>
                  </div>
                </div>
                <div className="flex min-h-14 items-center gap-3.5 px-4 py-3">
                  <RowMark>
                    <Icon icon={LaptopIcon} size={16} />
                  </RowMark>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {t(computersMessages.canDoDesktopAppsLabel)}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {desktopAppsCount === 0
                        ? t(computersMessages.canDoDesktopAppsNone)
                        : t(computersMessages.canDoDesktopAppsSummary, {
                            count: desktopAppsCount,
                          })}
                    </p>
                  </div>
                </div>
                <Link
                  className="group/row flex min-h-12 w-full items-center gap-3.5 px-4 py-2.5 text-sm font-medium text-foreground transition-colors duration-150 hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
                  to={backHref}
                >
                  <RowMark>
                    <Icon icon={ComputerIcon} size={15} />
                  </RowMark>
                  <span className="min-w-0 flex-1 truncate">
                    {t(computersMessages.canDoManageInComputer)}
                  </span>
                  <Icon
                    className="shrink-0 text-muted-foreground/45 transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-muted-foreground motion-reduce:transition-none"
                    icon={ArrowRight01Icon}
                    size={15}
                  />
                </Link>
              </div>
            </section>
          ) : null}
        </div>
      )}

      {act.isError ? (
        <p
          className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-3 text-sm text-app-danger"
          role="alert"
        >
          {t(computersMessages.permissionStepFailed)}
        </p>
      ) : null}
    </main>
  );
}

function PermissionCardSection({
  disabled,
  hint,
  onAction,
  rows,
  t,
  title,
}: {
  disabled: boolean;
  hint?: string;
  onAction: (payload: PageAction) => void;
  rows: readonly PermissionRowModel[];
  t: Translate;
  title: string;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <div className="px-1">
        <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
        {hint ? (
          <p className="mt-0.5 text-xs text-muted-foreground/80">{hint}</p>
        ) : null}
      </div>
      <ul className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card shadow-outline">
        {rows.map((row) => {
          const badge = statusBadgeProps(row, t);
          const description = computerPermissionDescription(
            row.subject,
            row.id,
            t,
          );
          return (
            <li
              className="flex flex-wrap items-center gap-3.5 px-4 py-3.5"
              key={row.key}
            >
              <RowMark>
                <Icon icon={iconForPermission(row.id)} size={16} />
              </RowMark>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {computerPermissionName(row.id, t)}
                  </span>
                  {row.optional ? (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {t(computersMessages.permissionOptionalBadge)}
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium",
                      badge.tone === "success"
                        ? "bg-[var(--app-status-success-surface)] text-app-success"
                        : badge.tone === "warning"
                          ? "bg-[var(--app-status-warning-surface)] text-app-warning"
                          : "bg-muted/75 text-muted-foreground",
                    )}
                  >
                    <StatusDot tone={badge.tone} />
                    {badge.label}
                  </span>
                </div>
                {description ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {description}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {row.primaryAction ? (
                  <Button
                    aria-label={row.primaryAction.ariaLabel}
                    disabled={disabled}
                    onClick={() => onAction(row.primaryAction!.payload)}
                    size="compact"
                    tone={row.primaryAction.tone}
                    type="button"
                  >
                    {row.primaryAction.label}
                  </Button>
                ) : null}
                {row.settingsAction ? (
                  <Button
                    aria-label={row.settingsAction.ariaLabel}
                    disabled={disabled}
                    onClick={() => onAction(row.settingsAction!.payload)}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    <Icon icon={Settings01Icon} size={13} />
                    {t(computersMessages.actionViewInSettings)}
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
