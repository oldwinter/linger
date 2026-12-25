// Shared IPC contract and types for LingerX macOS hide-Dock-on-close
// (keep LingerX in the menu bar only after closing the main window).

export const DEFAULT_HIDE_DOCK_ON_CLOSE = false;

export const DOCK_VISIBILITY_IPC = {
  dockVisibilityGetState: "dock-visibility.get-state",
  dockVisibilityUpdate: "dock-visibility.update",
  dockVisibilityStateEvent: "dock-visibility.state.event",
} as const;

export interface DockVisibilityStateSnapshot {
  readonly supported: boolean;
  readonly hideDockOnClose: boolean;
  readonly dockHidden: boolean;
}

export interface DockVisibilityPreferencesPatch {
  readonly hideDockOnClose: boolean;
}

export interface DesktopDockVisibilityApi {
  getState(): Promise<DockVisibilityStateSnapshot>;
  update(
    patch: DockVisibilityPreferencesPatch,
  ): Promise<DockVisibilityStateSnapshot>;
  onState(callback: (state: DockVisibilityStateSnapshot) => void): () => void;
}
