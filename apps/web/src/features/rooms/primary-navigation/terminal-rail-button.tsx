import { ComputerTerminal01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { navigationMessages } from "../room-navigation.messages";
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
}: {
  accountId?: string;
  roomId?: string;
  tenantId: string;
  inert: boolean;
  onCloseMobile: () => void;
}) {
  const t = useT();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const openTerminals = useCallback(() => {
    onCloseMobile();
    setTerminalOpen(true);
  }, [onCloseMobile]);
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
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [inert, openTerminals, terminalOpen]);
  return (
    <>
      <button
        aria-keyshortcuts="Control+`"
        aria-label={t(navigationMessages.terminal)}
        className="room-rail-link flex cursor-pointer select-none items-center text-app-muted"
        onClick={openTerminals}
        title={t(navigationMessages.terminalShortcut)}
        type="button"
      >
        <RoomRailGlyph icon={ComputerTerminal01Icon} />
        <span className="primary-navigation-label truncate">
          {t(navigationMessages.terminal)}
        </span>
      </button>
      {terminalOpen ? (
        <Suspense fallback={null}>
          <ProjectTerminalDialog
            accountId={accountId}
            key={JSON.stringify([accountId, tenantId, roomId])}
            tenantId={tenantId}
            roomId={roomId}
            onClose={() => setTerminalOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
