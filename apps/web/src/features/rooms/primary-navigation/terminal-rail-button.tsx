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
import { navigationMessages } from "../room-navigation.messages";

const railButton =
  "room-rail-link flex cursor-pointer select-none items-center text-app-muted";

const ProjectTerminalDialog = lazy(async () => ({
  default: (await import("@/features/herdr-core/herdr-core-room-panel"))
    .ProjectTerminalDialog,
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
  roomId,
  tenantId,
  inert,
  onCloseMobile,
  pending,
}: {
  accountId?: string;
  roomId?: string;
  tenantId: string;
  inert: boolean;
  onCloseMobile: () => void;
  pending?: { computer_id: string; address: string };
}) {
  const t = useT();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [target, setTarget] = useState<TerminalTarget>();
  const openTerminals = useCallback(
    (destination?: TerminalTarget) => {
      setTarget(destination);
      onCloseMobile();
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
      if (window.document.querySelector("dialog:modal") && !terminalOpen)
        return;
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
  return (
    <>
      <button
        aria-keyshortcuts="Control+`"
        aria-label={t(navigationMessages.terminal)}
        className={railButton}
        onClick={() => openTerminals()}
        title={t(navigationMessages.terminalShortcut)}
        type="button"
      >
        <RoomRailGlyph icon={ComputerTerminal01Icon} />
        <span className="primary-navigation-label truncate">
          {t(navigationMessages.terminal)}
        </span>
      </button>
      {pending ? (
        <button
          type="button"
          className={railButton}
          title={t(navigationMessages.terminalWaiting)}
          aria-label={t(navigationMessages.terminalWaiting)}
          onClick={() =>
            openTerminals({
              computerId: pending.computer_id,
              address: pending.address,
            })
          }
        >
          <span
            aria-hidden="true"
            className="room-rail-glyph grid size-5 shrink-0 place-items-center rounded-full bg-[var(--app-status-warning-surface)] text-sm font-semibold text-app-warning"
          >
            !
          </span>
          <span className="primary-navigation-label truncate">
            {t(navigationMessages.terminalWaiting)}
          </span>
        </button>
      ) : null}
      {terminalOpen ? (
        <Suspense fallback={null}>
          <ProjectTerminalDialog
            accountId={accountId}
            key={JSON.stringify([accountId, tenantId, roomId, target])}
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
      className={railButton}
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
