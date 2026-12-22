import { createContext, useContext } from "react";

export interface HerdrFullscreenPortalContextValue {
  /** Whether the terminal panel is actively visible (not parked in a hidden tab or collapsed sidebar). */
  readonly active: boolean;
  /** Stable identifier for owned modal dialogs mounted by this workbench while fullscreen. */
  readonly ownerId: string;
  /** Portal container inside the fullscreen host when internal fullscreen is active; null otherwise. */
  readonly portalContainer: HTMLElement | null;
}

const DEFAULT_FULLSCREEN_PORTAL_CONTEXT: HerdrFullscreenPortalContextValue = {
  active: true,
  ownerId: "",
  portalContainer: null,
};

export const HerdrFullscreenPortalContext =
  createContext<HerdrFullscreenPortalContextValue>(
    DEFAULT_FULLSCREEN_PORTAL_CONTEXT,
  );

export function useHerdrFullscreenPortal(): HerdrFullscreenPortalContextValue {
  return useContext(HerdrFullscreenPortalContext);
}

/**
 * Shared Tailwind classes for controlled expanded terminal ModalDialogs
 * (`ProjectTerminalDialog`, `HerdrCoreComputerDialog`). Reserves safe top
 * clearance below macOS traffic lights (`data-desktop-chrome="inset"`) and
 * Windows 44px native caption overlays (`data-desktop-chrome="overlay"`), and
 * flexes `.app-dialog-body` so inner terminal views fill 100% height cleanly.
 */
export const EXPANDED_TERMINAL_MODAL_CLASS =
  "h-[calc(100dvh-24px)] !max-h-[calc(100dvh-24px)] w-[calc(100vw-24px)] max-w-none " +
  "[[data-desktop-chrome='inset']_&]:!mt-[calc(var(--desktop-inset-top,38px)+6px)] " +
  "[[data-desktop-chrome='inset']_&]:!mb-3 " +
  "[[data-desktop-chrome='inset']_&]:!h-[calc(100dvh-var(--desktop-inset-top,38px)-18px)] " +
  "[[data-desktop-chrome='inset']_&]:!max-h-[calc(100dvh-var(--desktop-inset-top,38px)-18px)] " +
  "[[data-desktop-chrome='overlay']_&]:!mt-[calc(max(env(titlebar-area-height,44px),44px)_+_6px)] " +
  "[[data-desktop-chrome='overlay']_&]:!mb-3 " +
  "[[data-desktop-chrome='overlay']_&]:!h-[calc(100dvh_-_max(env(titlebar-area-height,44px),44px)_-_18px)] " +
  "[[data-desktop-chrome='overlay']_&]:!max-h-[calc(100dvh_-_max(env(titlebar-area-height,44px),44px)_-_18px)] " +
  "[&_.app-dialog-body]:!flex [&_.app-dialog-body]:!flex-1 [&_.app-dialog-body]:!flex-col [&_.app-dialog-body]:!overflow-hidden";
