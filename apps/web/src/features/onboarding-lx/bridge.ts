import { createContext, useContext } from "react";

import type {
  DesktopOnboardingLxGrantedFolder,
  DesktopOnboardingLxMilestoneId,
  DesktopOnboardingLxState,
} from "@/app/desktop-shell";

import type { OnboardingLxLocalState } from "./store";

export interface OnboardingLxComposerHook {
  readonly fillAndFocus: (body?: string) => void;
}

export interface OnboardingLxContextValue {
  readonly accountId: string;
  readonly tenantId: string;
  readonly isDesktop: boolean;
  readonly desktopState: DesktopOnboardingLxState | null;
  readonly state: OnboardingLxLocalState;
  readonly completedCount: number;
  readonly totalCount: number;
  readonly modalOpen: boolean;
  readonly modalMode: "first_run" | "revisit";
  readonly modalStep: 1 | 2;
  readonly checklistOpen: boolean;
  readonly phonePairingOpen: boolean;
  readonly openGuide: (options?: {
    readonly mode?: "first_run" | "revisit";
    readonly step?: 1 | 2;
  }) => void;
  readonly closeGuide: (options?: { readonly skipped?: boolean }) => void;
  readonly openPhonePairing: () => void;
  readonly closePhonePairing: () => void;
  readonly setChecklistOpen: (open: boolean) => void;
  readonly setChecklistDismissed: (dismissed: boolean) => void;
  readonly recordMilestone: (id: DesktopOnboardingLxMilestoneId) => void;
  readonly refreshRadar: () => Promise<void>;
  readonly setQuickPanelShortcut: (accelerator: string | null) => Promise<void>;
  readonly tryQuickPanel: () => Promise<void>;
  readonly setOpenAtLogin: (on: boolean) => Promise<void>;
  readonly setHudIsland: (on: boolean) => Promise<void>;
  readonly pickReadOnlyFolder: () => Promise<DesktopOnboardingLxGrantedFolder | null>;
  readonly cancelBackgroundDownload: () => Promise<void>;
  readonly registerComposer: (hook: OnboardingLxComposerHook | null) => void;
  readonly fillComposerAndClose: (prompt?: string) => void;
  readonly openSettingsSection: (section: string) => void;
}

export const OnboardingLxContext =
  createContext<OnboardingLxContextValue | null>(null);

export function useOptionalOnboardingLx(): OnboardingLxContextValue | null {
  return useContext(OnboardingLxContext);
}

export function useOnboardingLx(): OnboardingLxContextValue {
  const ctx = useContext(OnboardingLxContext);
  if (!ctx) {
    throw new Error("useOnboardingLx must be used inside OnboardingLxProvider");
  }
  return ctx;
}
