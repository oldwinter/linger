import { useNavigate } from "react-router";
import { workItemStoryPath } from "@/features/work-items/work-item-story";
import type { TerminalTarget } from "./terminal-navigation";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { Select, SelectItem } from "@/components/ui/select";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useRoomOutletContext } from "@/features/rooms/room-connectivity";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { isInsideXterm } from "@/lib/modal-presence";
import { cn } from "@/lib/cn";

import {
  isInsideProtectedTerminalSurface,
  wasXtermEscapeRecent,
} from "./alma-ux-lingerx/escape-guard";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { EXPANDED_TERMINAL_MODAL_CLASS } from "./fullscreen-portal-context";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import {
  terminalProjectScope,
  readPreference,
  writePreference,
} from "./terminal-project";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { useHerdrInterfaceMode } from "./use-herdr-interface-mode";

export interface HerdrCoreRoomPanelProps {
  readonly tenantId: string;
  readonly accountId?: string;
  readonly roomId?: string;
  readonly directOpen?: boolean;
  readonly target?: TerminalTarget;
  readonly onDismiss?: () => void;
  readonly onRegisterCancelHandler?: (handler: (() => boolean) | null) => void;
  readonly hidden?: boolean;
  readonly dialogOpen?: boolean;
  readonly fullscreen?: boolean;
  readonly onToggleFullscreen?: () => void;
}

/**
 * Lazy-loaded Room right-panel and global dialog entry for the unified
 * `TerminalWorkspace` engine. Persists workspace layouts per Account & Tenant
 * (independent of active Room) so switching Rooms preserves active terminals.
 */
export function HerdrCoreRoomPanel({
  tenantId,
  accountId,
  directOpen = true,
  target,
  onDismiss,
  onRegisterCancelHandler,
  roomId,
  hidden = false,
  dialogOpen = true,
  fullscreen,
  onToggleFullscreen,
}: HerdrCoreRoomPanelProps) {
  const t = useT();
  const navigate = useNavigate();
  const { client, events } = useTeamHubRuntime();
  const { insertComposerDraft } = useRoomOutletContext();
  const desktop = useDesktopComputer();
  const scope = accountId
    ? terminalProjectScope(accountId, tenantId)
    : undefined;
  const [chosenComputerId, setChosenComputerId] = useState(() =>
    readPreference(scope),
  );

  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: !hidden,
  });

  const rawComputers = computersQuery.data?.items;
  const computers = Array.isArray(rawComputers)
    ? rawComputers.filter(
        (computer) =>
          Boolean(computer) &&
          typeof computer === "object" &&
          !Array.isArray(computer) &&
          typeof computer.computer_id === "string",
      )
    : [];
  const desktopComputerId = desktop?.status?.computerId;
  const preferredComputer = target?.computerId
    ? computers.find((c) => c.computer_id === target.computerId)
    : (computers.find((c) => c.computer_id === chosenComputerId) ??
      computers.find((c) => c.computer_id === desktopComputerId) ??
      computers.find((c) => c.status === "online") ??
      computers[0]);

  if (hidden) return null;

  if (computersQuery.isLoading) {
    return (
      <div
        aria-busy="true"
        aria-label={t(m.loadingWorkbench)}
        className="flex h-full flex-col gap-3 p-3"
        role="status"
      >
        <Skeleton className="h-9 w-full rounded-lg" />
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-32 flex-1 rounded-xl" />
      </div>
    );
  }

  if (!preferredComputer) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 py-10 text-center">
        <p className="text-sm font-semibold text-foreground">
          {t(target?.computerId ? m.unreachablePane : m.noComputersTitle)}
        </p>
        <p className="mt-1 max-w-xs text-xs text-muted-foreground">
          {t(m.noComputersBody)}
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!target?.computerId && computers.length > 1 ? (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-sidebar/40 px-3 py-1.5">
          <label
            className="text-[11px] font-medium text-muted-foreground"
            htmlFor="herdr-room-computer-picker"
          >
            {t(m.computerLabel)}
          </label>
          <Select
            aria-label={t(m.selectComputer)}
            className="min-h-0 h-7 max-w-[200px] shrink-0 rounded-md border border-input px-2 py-0 text-xs hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
            disabled={!dialogOpen}
            id="herdr-room-computer-picker"
            onValueChange={(value) => {
              setChosenComputerId(value);
              if (!target) writePreference(scope, value);
            }}
            value={preferredComputer.computer_id}
            variant="field"
          >
            {computers.map((computer) => {
              const suffix =
                computer.status === "offline"
                  ? ` (${t(m.machineOffline)})`
                  : "";
              return (
                <SelectItem
                  key={computer.computer_id}
                  value={computer.computer_id}
                >
                  {`${computer.display_name}${suffix}`}
                </SelectItem>
              );
            })}
          </Select>
        </div>
      ) : null}

      <HerdrCoreWorkbench
        computerId={preferredComputer.computer_id}
        isDesktopLocalComputer={
          Boolean(desktopComputerId) &&
          preferredComputer.computer_id === desktopComputerId
        }
        key={JSON.stringify([scope, preferredComputer.computer_id])}
        dialogOpen={dialogOpen}
        directOpen={directOpen}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        initialAddress={target?.address}
        defaultWorkItemId={target?.workItemId}
        onOpenWorkItem={(id) => {
          onDismiss?.();
          void navigate(workItemStoryPath(tenantId, id));
        }}
        onRegisterCancelHandler={onRegisterCancelHandler}
        projectKey={
          scope ? scope + "." + preferredComputer.computer_id : undefined
        }
        onSendToRoomChat={insertComposerDraft}
        roomId={roomId}
        teamHubApi={client.api}
        teamHubEvents={events}
        tenantId={tenantId}
      />
    </div>
  );
}

export function ProjectTerminalDialog({
  onClose,
  open = true,
  ...props
}: HerdrCoreRoomPanelProps & {
  readonly onClose: () => void;
  readonly open?: boolean;
}) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
  const [fullscreen, setFullscreen] = useState(false);
  const cancelHandlerRef = useRef<(() => boolean) | null>(null);
  useEffect(() => {
    if (!open) setFullscreen(false);
  }, [open]);
  const registerCancelHandler = useCallback(
    (handler: (() => boolean) | null) => {
      cancelHandlerRef.current = handler;
    },
    [],
  );

  const handleCancel = useCallback(() => {
    if (cancelHandlerRef.current?.()) return;
    if (wasXtermEscapeRecent()) return;
    if (
      typeof document !== "undefined" &&
      (isInsideXterm(document.activeElement) ||
        isInsideProtectedTerminalSurface(document.activeElement))
    ) {
      return;
    }
    onClose();
  }, [onClose]);

  return (
    <ModalDialog
      title={t(simple ? ux.simpleWorkbenchTitle : m.workbenchTitle)}
      onCancel={handleCancel}
      onClose={onClose}
      open={open}
      className={
        fullscreen
          ? EXPANDED_TERMINAL_MODAL_CLASS
          : "w-[min(1180px,96vw)] max-w-none !max-h-[96dvh]"
      }
    >
      <div
        className={cn(
          "min-h-0 px-3 pb-3",
          fullscreen ? "flex-1 h-full" : "h-[min(760px,calc(92dvh-88px))]",
        )}
      >
        <HerdrCoreRoomPanel
          {...props}
          dialogOpen={open}
          directOpen
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((prev) => !prev)}
          onDismiss={onClose}
          onRegisterCancelHandler={registerCancelHandler}
        />
      </div>
    </ModalDialog>
  );
}
