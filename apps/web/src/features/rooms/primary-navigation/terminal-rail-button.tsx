import {
  subscribeTerminalTarget,
  type TerminalTarget,
} from "@/features/herdr-core/terminal-navigation";
import { searchShortcutLabel } from "@/features/search/search-shortcut";
import {
  Search01Icon,
  ComputerTerminal01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import {
  hasNestedOpenModalDialog,
  hasOpenModalDialog,
} from "@/lib/modal-presence";
import { navigationMessages } from "../room-navigation.messages";

const railButton =
  "room-rail-link relative flex cursor-pointer select-none items-center";

const loadProjectTerminalDialog = () =>
  import("@/features/herdr-core/herdr-core-room-panel");

let terminalChunksPrefetched = false;
function prefetchTerminalChunks(): void {
  if (terminalChunksPrefetched) return;
  terminalChunksPrefetched = true;
  void loadProjectTerminalDialog().catch(() => {
    terminalChunksPrefetched = false;
  });
  void import("@/features/herdr-core/lazy-xterm-view").catch(() => {});
}

const ProjectTerminalDialog = lazy(async () => ({
  default: (await loadProjectTerminalDialog()).ProjectTerminalDialog,
}));
export function RoomRailGlyph({ icon }: { icon: IconSvgElement }) {
  return (
    <Icon
      className="room-rail-glyph pointer-events-none size-5 shrink-0"
      icon={icon}
      size={20}
    />
  );
}

export function TerminalRailButton({
  accountId,
  expanded = false,
  roomId,
  tenantId,
  inert,
  onCloseMobile,
  pending,
}: {
  accountId?: string;
  expanded?: boolean;
  roomId?: string;
  tenantId: string;
  inert: boolean;
  onCloseMobile: () => void;
  pending?: { computer_id: string; address: string };
}) {
  const t = useT();
  const [hasOpened, setHasOpened] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [target, setTarget] = useState<TerminalTarget>();
  const openTerminals = useCallback(
    (destination?: TerminalTarget) => {
      if (destination !== undefined) {
        setTarget(destination);
      }
      onCloseMobile();
      setHasOpened(true);
      setTerminalOpen(true);
    },
    [onCloseMobile],
  );
  useEffect(() => {
    if (inert) return;
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.code !== "Backquote" ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (!terminalOpen && hasOpenModalDialog()) return;
      // Do not close the terminal workspace when a nested modal (e.g. LaunchTerminalDialog) is open.
      if (terminalOpen && hasNestedOpenModalDialog()) return;
      event.preventDefault();
      event.stopPropagation();
      if (terminalOpen) setTerminalOpen(false);
      else openTerminals();
    }
    const unsubscribe = subscribeTerminalTarget(openTerminals);
    window.addEventListener("keydown", onKey, true);
    return () => {
      unsubscribe();
      window.removeEventListener("keydown", onKey, true);
    };
  }, [inert, openTerminals, terminalOpen]);
  const triggerLabel = pending
    ? `${t(navigationMessages.terminal)} — ${t(navigationMessages.terminalWaiting)}`
    : t(navigationMessages.terminal);
  return (
    <>
      {(pending || terminalOpen) && (
        <button
          aria-keyshortcuts="Control+`"
          aria-label={triggerLabel}
          aria-pressed={terminalOpen}
          className={`${railButton} ${
            terminalOpen ? "text-app-ink" : "text-app-muted"
          }`}
          data-active={terminalOpen || undefined}
          data-rail-item="terminal"
          onClick={() =>
            pending
              ? openTerminals({
                  computerId: pending.computer_id,
                  address: pending.address,
                })
              : openTerminals()
          }
          onFocus={prefetchTerminalChunks}
          onPointerEnter={prefetchTerminalChunks}
          title={
            pending
              ? t(navigationMessages.terminalWaiting)
              : t(navigationMessages.terminalShortcut)
          }
          type="button"
        >
          <RoomRailGlyph icon={ComputerTerminal01Icon} />
          <span className="primary-navigation-label truncate">
            {t(navigationMessages.terminal)}
          </span>
          {pending ? (
            <span
              aria-hidden="true"
              className={
                expanded
                  ? "ml-auto mr-2.5 grid size-4 shrink-0 place-items-center rounded-full bg-[var(--app-status-warning-text)] text-[9px] font-bold leading-none text-background"
                  : "room-rail-badge pointer-events-none absolute top-1 right-1 grid size-3.5 shrink-0 place-items-center rounded-full bg-[var(--app-status-warning-text)] text-[9px] font-bold leading-none text-background"
              }
              data-testid="terminal-waiting-badge"
            >
              !
            </span>
          ) : null}
        </button>
      )}
      {hasOpened ? (
        <Suspense fallback={null}>
          <ProjectTerminalDialog
            accountId={accountId}
            key={JSON.stringify([accountId, tenantId])}
            open={terminalOpen}
            target={target}
            tenantId={tenantId}
            roomId={target?.roomId ?? roomId}
            onClose={() => setTerminalOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export function RailSearchButton({
  expanded,
  onClick,
}: {
  expanded: boolean;
  onClick: () => void;
}) {
  const t = useT();
  const shortcut = searchShortcutLabel();
  return (
    <button
      aria-keyshortcuts="Control+k Meta+k"
      aria-label={t(navigationMessages.search)}
      className={`${railButton} text-app-muted`}
      onClick={onClick}
      title={t(navigationMessages.searchShortcut, { shortcut })}
      type="button"
    >
      <RoomRailGlyph icon={Search01Icon} />
      <span className="primary-navigation-label truncate">
        {t(navigationMessages.search)}
      </span>
      {expanded ? (
        <kbd className="ml-auto mr-2 hidden shrink-0 font-sans text-2xs text-app-subtle md:inline">
          {shortcut}
        </kbd>
      ) : null}
    </button>
  );
}
