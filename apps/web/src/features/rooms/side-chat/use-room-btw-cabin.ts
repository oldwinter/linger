import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  TeamHubRoom,
  TeamHubRoomMember,
} from "@/features/teamhub/teamhub-types";

import type {
  MainRunSteerableInfo,
  OpenBtwCabinInput,
} from "../room-connectivity";
import { PANEL_SIDEBAR_OVERLAY_BREAKPOINT } from "../task-sidebar/panel-width";
import { useBtwCabinShortcut } from "./btw-side-cabin-shortcut";

/** Minimum `.app-room-layout` width (px) to keep `<main>` >= 480px beside inline /btw (400px). */
export const BTW_INLINE_MIN_LAYOUT_WIDTH = 880;
/** Minimum `.app-room-layout` width (px) to keep `<main>` >= 480px beside both /btw (400px) and PanelSidebar (430px). */
const BTW_AND_PANEL_MIN_LAYOUT_WIDTH = 1310;

/**
 * Overlay `/btw Side Cabin` whenever the viewport sits below the right-panel
 * overlay breakpoint (1120px, where the left Room list does not auto-collapse)
 * or the live `.app-room-layout` container cannot keep `<main>` >= 480px beside
 * the docked 400px cabin.
 */
export function shouldOverlayBtwCabin({
  layoutWidth,
  viewportWidth,
}: {
  layoutWidth?: number;
  viewportWidth?: number;
}): boolean {
  if (
    viewportWidth !== undefined &&
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0 &&
    viewportWidth < PANEL_SIDEBAR_OVERLAY_BREAKPOINT
  ) {
    return true;
  }
  if (
    layoutWidth !== undefined &&
    Number.isFinite(layoutWidth) &&
    layoutWidth > 0 &&
    layoutWidth < BTW_INLINE_MIN_LAYOUT_WIDTH
  ) {
    return true;
  }
  return false;
}

export function useRoomBtwCabin({
  closePanel,
  closeProfile,
  legacyProfileOpen,
  members,
  panelOpen,
  peerName,
  room,
  roomLayoutRef,
  roomSurfaceRef,
}: {
  closePanel: () => void;
  closeProfile: () => void;
  legacyProfileOpen: boolean;
  members: readonly TeamHubRoomMember[];
  panelOpen: boolean;
  peerName?: string;
  room: TeamHubRoom;
  roomLayoutRef: RefObject<HTMLDivElement | null>;
  roomSurfaceRef: RefObject<HTMLElement | null>;
}) {
  const canOpenBtwCabin =
    room.participation !== "left" &&
    !room.archived_at &&
    !room.channel &&
    room.kind !== "thread" &&
    !room.side_chat_of_room_id;

  const [btwCabinState, setBtwCabinState] = useState<{
    readonly initialPrompt?: string;
    readonly open: boolean;
    readonly targetAgentActorId?: string;
  }>({ open: false });
  const btwOpenRef = useRef(false);
  useEffect(() => {
    btwOpenRef.current = btwCabinState.open;
  }, [btwCabinState.open]);
  const [mainRunSteerable, setMainRunSteerable] =
    useState<MainRunSteerableInfo | null>(null);

  const btwCabinActive = canOpenBtwCabin && btwCabinState.open;

  const readOverlayRequired = useCallback(() => {
    const viewportWidth =
      typeof window === "undefined" ? undefined : window.innerWidth;
    const layoutWidth = roomLayoutRef.current?.clientWidth;
    return shouldOverlayBtwCabin({ layoutWidth, viewportWidth });
  }, [roomLayoutRef]);

  const [narrowOverlay, setNarrowOverlay] = useState<boolean>(() =>
    shouldOverlayBtwCabin({
      viewportWidth:
        typeof window === "undefined" ? undefined : window.innerWidth,
    }),
  );

  useEffect(() => {
    const syncOverlay = () => {
      setNarrowOverlay(readOverlayRequired());
    };
    syncOverlay();
    if (typeof window !== "undefined") {
      window.addEventListener("resize", syncOverlay);
    }
    const layoutEl = roomLayoutRef.current;
    let observer: ResizeObserver | undefined;
    if (layoutEl && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncOverlay);
      observer.observe(layoutEl);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", syncOverlay);
      }
      observer?.disconnect();
    };
  }, [btwCabinActive, readOverlayRequired, roomLayoutRef]);

  const canCoexistWithPanel = useCallback(() => {
    const layoutWidth = roomLayoutRef.current?.clientWidth ?? 0;
    return layoutWidth >= BTW_AND_PANEL_MIN_LAYOUT_WIDTH;
  }, [roomLayoutRef]);

  const closeBtwCabin = useCallback(() => {
    btwOpenRef.current = false;
    setBtwCabinState({ open: false });
  }, []);

  const dismissIfTight = useCallback(() => {
    if (btwOpenRef.current && !canCoexistWithPanel()) {
      btwOpenRef.current = false;
      setBtwCabinState({ open: false });
    }
  }, [canCoexistWithPanel]);

  const openBtwCabin = useCallback(
    (input?: OpenBtwCabinInput) => {
      if (!canOpenBtwCabin) return;
      if (!canCoexistWithPanel()) {
        if (panelOpen) closePanel();
        if (legacyProfileOpen) closeProfile();
      }
      setNarrowOverlay(readOverlayRequired());
      btwOpenRef.current = true;
      setBtwCabinState((current) => ({
        open: true,
        initialPrompt: input?.initialPrompt,
        targetAgentActorId:
          input?.targetAgentActorId ?? current.targetAgentActorId,
      }));
    },
    [
      canCoexistWithPanel,
      canOpenBtwCabin,
      closePanel,
      closeProfile,
      legacyProfileOpen,
      panelOpen,
      readOverlayRequired,
    ],
  );

  const toggleBtwCabin = useCallback(() => {
    if (!canOpenBtwCabin) return;
    if (btwOpenRef.current) {
      btwOpenRef.current = false;
      setBtwCabinState({ open: false });
      return;
    }
    openBtwCabin();
  }, [canOpenBtwCabin, openBtwCabin]);

  useBtwCabinShortcut(toggleBtwCabin, {
    enabled: canOpenBtwCabin,
  });

  const reportMainRunSteerable = useCallback(
    (info: MainRunSteerableInfo | null) => {
      setMainRunSteerable((current) => {
        if (current === null && info === null) return current;
        if (
          current &&
          info &&
          current.agentId === info.agentId &&
          current.agentName === info.agentName
        ) {
          return current;
        }
        return info;
      });
    },
    [],
  );

  const composerFocuserRef = useRef<(() => boolean) | null>(null);
  const registerComposerFocuser = useCallback(
    (handler: (() => boolean) | null) => {
      composerFocuserRef.current = handler;
    },
    [],
  );
  const focusRoomComposer = useCallback(() => {
    if (composerFocuserRef.current?.()) return true;
    const textarea = roomSurfaceRef.current?.querySelector<HTMLElement>(
      'textarea[data-testid="composer-input"], textarea:not([disabled])',
    );
    if (textarea) {
      textarea.focus();
      return true;
    }
    return false;
  }, [roomSurfaceRef]);

  const prevOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = btwCabinActive;
    if (!wasOpen || btwCabinActive) return;
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      return;
    }
    if (!focusRoomComposer()) {
      roomSurfaceRef.current?.focus();
    }
  }, [btwCabinActive, focusRoomComposer, roomSurfaceRef]);

  const btwAgentMembers = useMemo(
    () =>
      (Array.isArray(members) ? members : [])
        .filter((member) => member?.actor?.kind === "agent" && member.actor.id)
        .map((member) => ({
          displayName:
            typeof member.actor.display_name === "string"
              ? member.actor.display_name
              : "",
          id: member.actor.id,
        })),
    [members],
  );
  const btwDirectPeer = useMemo(
    () =>
      room.kind === "direct" && room.direct_peer?.kind === "agent"
        ? {
            displayName:
              peerName ??
              (typeof room.direct_peer.display_name === "string"
                ? room.direct_peer.display_name
                : ""),
            id: room.direct_peer.id,
          }
        : undefined,
    [peerName, room.direct_peer, room.kind],
  );

  return {
    agentMembers: btwAgentMembers,
    active: btwCabinActive,
    canOpen: canOpenBtwCabin,
    close: closeBtwCabin,
    directPeer: btwDirectPeer,
    dismissIfTight,
    initialPrompt: btwCabinState.initialPrompt,
    mainRunSteerable,
    open: openBtwCabin,
    overlay: narrowOverlay,
    registerComposerFocuser,
    reportMainRunSteerable,
    targetAgentActorId: btwCabinState.targetAgentActorId,
  };
}
