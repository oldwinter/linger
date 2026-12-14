import { lazy, useCallback, useEffect, useState } from "react";

/** Matches --app-emphasized-duration in globals.css. */
const SECONDARY_NAV_TRANSITION_MS = 200;

let loadedRoomSecondaryNavigation:
  | typeof import("./room-secondary-navigation").RoomSecondaryNavigation
  | undefined;
let roomSecondaryNavigationModule:
  | Promise<typeof import("./room-secondary-navigation")>
  | undefined;

export function loadRoomSecondaryNavigation() {
  roomSecondaryNavigationModule ??= import("./room-secondary-navigation").then(
    (module) => {
      loadedRoomSecondaryNavigation = module.RoomSecondaryNavigation;
      return module;
    },
    (error: unknown) => {
      roomSecondaryNavigationModule = undefined;
      throw error;
    },
  );
  return roomSecondaryNavigationModule;
}

const LazyRoomSecondaryNavigation = lazy(async () => ({
  default: (await loadRoomSecondaryNavigation()).RoomSecondaryNavigation,
}));

/**
 * Renders the warmed RoomSecondaryNavigation export directly when preloaded,
 * avoiding React.lazy's first-mount Suspense tick while keeping the chunk lazy.
 */
export function InlineRoomSecondaryNavigation(
  props: Parameters<
    typeof import("./room-secondary-navigation").RoomSecondaryNavigation
  >[0],
) {
  const [Navigation] = useState(
    () => loadedRoomSecondaryNavigation ?? LazyRoomSecondaryNavigation,
  );
  return <Navigation {...props} />;
}

let loadedLiveCenterPanel:
  | typeof import("./action-center/live-center-panel").LiveCenterPanel
  | undefined;
let liveCenterPanelModule:
  | Promise<typeof import("./action-center/live-center-panel")>
  | undefined;

export function loadLiveCenterPanel() {
  liveCenterPanelModule ??= import("./action-center/live-center-panel").then(
    (module) => {
      loadedLiveCenterPanel = module.LiveCenterPanel;
      return module;
    },
    (error: unknown) => {
      liveCenterPanelModule = undefined;
      throw error;
    },
  );
  return liveCenterPanelModule;
}

const LazyLiveCenterPanel = lazy(async () => ({
  default: (await loadLiveCenterPanel()).LiveCenterPanel,
}));

/**
 * Renders the warmed LiveCenterPanel export directly when preloaded so
 * switching into Live Center does not flash a Suspense fallback frame.
 */
export function InlineLiveCenterPanel(
  props: Parameters<
    typeof import("./action-center/live-center-panel").LiveCenterPanel
  >[0],
) {
  const [Panel] = useState(() => loadedLiveCenterPanel ?? LazyLiveCenterPanel);
  return <Panel {...props} />;
}

/**
 * Keeps the Rooms/Live Center secondary sidebar mounted and expanded
 * synchronously on route enter/exit (preventing one-frame missing-sidebar or
 * double-sidebar gaps) while preserving the slide transition when collapsing or
 * expanding inside /rooms.
 */
export function useSecondarySidebarTransition({
  roomNavigationVisible,
  secondaryNavigationVisible,
}: {
  roomNavigationVisible: boolean;
  secondaryNavigationVisible: boolean;
}) {
  const [state, setState] = useState(() => ({
    expanded: secondaryNavigationVisible,
    mounted: secondaryNavigationVisible,
    prevRoomVisible: roomNavigationVisible,
    prevVisible: secondaryNavigationVisible,
  }));

  if (
    state.prevRoomVisible !== roomNavigationVisible ||
    state.prevVisible !== secondaryNavigationVisible
  ) {
    const stayedInRooms = state.prevRoomVisible && roomNavigationVisible;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!roomNavigationVisible) {
      setState({
        expanded: false,
        mounted: false,
        prevRoomVisible: false,
        prevVisible: false,
      });
    } else if (secondaryNavigationVisible) {
      const animateExpand = stayedInRooms && !reduceMotion && !state.mounted;
      setState({
        expanded: !animateExpand,
        mounted: true,
        prevRoomVisible: true,
        prevVisible: true,
      });
    } else {
      setState({
        expanded: false,
        mounted: stayedInRooms && !reduceMotion && state.mounted,
        prevRoomVisible: true,
        prevVisible: false,
      });
    }
  }

  useEffect(() => {
    if (!roomNavigationVisible) return;
    if (secondaryNavigationVisible) {
      if (state.mounted && !state.expanded) {
        const frame = window.requestAnimationFrame(() => {
          setState((current) =>
            current.prevRoomVisible && current.prevVisible && !current.expanded
              ? { ...current, expanded: true }
              : current,
          );
        });
        return () => window.cancelAnimationFrame(frame);
      }
      return;
    }
    if (!state.mounted) return;
    const timer = window.setTimeout(() => {
      setState((current) =>
        !current.prevVisible && current.mounted
          ? { ...current, expanded: false, mounted: false }
          : current,
      );
    }, SECONDARY_NAV_TRANSITION_MS + 80);
    return () => window.clearTimeout(timer);
  }, [
    roomNavigationVisible,
    secondaryNavigationVisible,
    state.expanded,
    state.mounted,
  ]);

  const finishCollapseTransition = useCallback(() => {
    setState((current) =>
      !current.prevVisible && current.mounted
        ? { ...current, expanded: false, mounted: false }
        : current,
    );
  }, []);

  return {
    finishCollapseTransition,
    secondaryExpanded: roomNavigationVisible && state.expanded,
    secondaryMounted: roomNavigationVisible && state.mounted,
  };
}
