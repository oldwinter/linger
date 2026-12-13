import { z } from "zod";

import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  IPC,
} from "../../shared/api.js";
import type {
  OnboardingLxDesktopState,
  OnboardingLxOpenRequest,
  OnboardingLxPickFolderResult,
  OnboardingLxQuickPhonePairingState,
  OnboardingLxStatePatch,
} from "../../shared/onboarding-lx.js";
import type { Module, ModuleContext } from "../modules.js";
import { idleQuickPhonePairingState } from "./quick-phone-pairing.js";
import { initialRadarSnapshot } from "./radar.js";

interface OnboardingLxHost extends Module {
  getState(): OnboardingLxDesktopState;
  openInMainWindow(options?: OnboardingLxOpenRequest): void;
  refreshRadar(): Promise<OnboardingLxDesktopState>;
  setQuickPanelShortcut(accelerator: string | null): OnboardingLxDesktopState;
  tryQuickPanel(): OnboardingLxDesktopState;
  setOpenAtLogin(on: boolean): OnboardingLxDesktopState;
  setHudIsland(on: boolean): OnboardingLxDesktopState;
  pickReadOnlyFolder(): Promise<OnboardingLxPickFolderResult>;
  updateState(patch: OnboardingLxStatePatch): OnboardingLxDesktopState;
  cancelBackgroundDownload(): Promise<OnboardingLxDesktopState>;
  startQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState>;
  stopQuickPhonePairing(): Promise<OnboardingLxQuickPhonePairingState>;
  getQuickPhonePairingState(): OnboardingLxQuickPhonePairingState;
}

const openOptionsInput = z
  .object({
    mode: z.enum(["first_run", "revisit"]).optional(),
    step: z.union([z.literal(1), z.literal(2)]).optional(),
    surface: z.enum(["guide", "pair_phone"]).optional(),
  })
  .strict()
  .optional();

const acceleratorInput = z.string().trim().min(1).max(64).nullable();
const booleanInput = z.boolean();
const timestampOrNull = z.string().trim().min(1).max(64).nullable();

const statePatchInput = z
  .object({
    completedAt: timestampOrNull.optional(),
    skippedAt: timestampOrNull.optional(),
    checklistDismissed: z.boolean().optional(),
    interfaceMode: z.enum(["simple", "expert"]).nullable().optional(),
    milestones: z
      .object({
        first_chat: timestampOrNull.optional(),
        quick_panel: timestampOrNull.optional(),
        folder_grant: timestampOrNull.optional(),
        routine_or_helper: timestampOrNull.optional(),
        phone_paired: timestampOrNull.optional(),
        expert_preview: timestampOrNull.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function optionalOnboardingLx(
  ctx: ModuleContext,
): OnboardingLxHost | undefined {
  try {
    return ctx.get<OnboardingLxHost>("OnboardingLx");
  } catch {
    return undefined;
  }
}

function fallbackState(): OnboardingLxDesktopState {
  const platform: "darwin" | "win32" | "linux" =
    process.platform === "darwin" || process.platform === "win32"
      ? process.platform
      : "linux";
  return {
    platform,
    version: "0.0.0",
    enrolled: false,
    openAtLogin: false,
    hudIslandEnabled: false,
    shortcuts: {
      quickPanel: {
        enabled: true,
        accelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
        defaultAccelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
        alternateAccelerator: "Alt+Space",
        registered: false,
        conflict: false,
      },
      quickNoteAccelerator: DEFAULT_QUICK_NOTE_ACCELERATOR,
      platform,
    },
    radar: initialRadarSnapshot({}),
    backgroundResume: null,
    grantedFolders: [],
    checklistDismissed: false,
    milestones: {},
    quickPhonePairing: idleQuickPhonePairingState(false),
  };
}

export function registerOnboardingLxDesktopIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  ctx: ModuleContext,
): void {
  handle(IPC.onboardingLxOpen, (rawOptions) => {
    const parsed = openOptionsInput.parse(rawOptions);
    ctx.bus.emit("onboarding-lx.open", {
      mode: parsed?.mode ?? "revisit",
      ...(parsed?.step ? { step: parsed.step } : {}),
      ...(parsed?.surface ? { surface: parsed.surface } : {}),
    });
  });
  handle(IPC.onboardingLxState, () => {
    return optionalOnboardingLx(ctx)?.getState() ?? fallbackState();
  });
  handle(IPC.onboardingLxRefreshRadar, async () => {
    const mod = optionalOnboardingLx(ctx);
    return mod ? mod.refreshRadar() : fallbackState();
  });
  handle(IPC.onboardingLxSetQuickPanelShortcut, (rawAccelerator) => {
    const accelerator = acceleratorInput.parse(rawAccelerator);
    return (
      optionalOnboardingLx(ctx)?.setQuickPanelShortcut(accelerator) ??
      fallbackState()
    );
  });
  handle(IPC.onboardingLxTryQuickPanel, () => {
    return optionalOnboardingLx(ctx)?.tryQuickPanel() ?? fallbackState();
  });
  handle(IPC.onboardingLxSetOpenAtLogin, (rawOn) => {
    const on = booleanInput.parse(rawOn);
    return optionalOnboardingLx(ctx)?.setOpenAtLogin(on) ?? fallbackState();
  });
  handle(IPC.onboardingLxSetHudIsland, (rawOn) => {
    const on = booleanInput.parse(rawOn);
    return optionalOnboardingLx(ctx)?.setHudIsland(on) ?? fallbackState();
  });
  handle(IPC.onboardingLxPickReadOnlyFolder, async () => {
    const mod = optionalOnboardingLx(ctx);
    return mod
      ? mod.pickReadOnlyFolder()
      : { granted: null, state: fallbackState() };
  });
  handle(IPC.onboardingLxUpdateState, (rawPatch) => {
    const parsed = statePatchInput.parse(rawPatch);
    const patch: OnboardingLxStatePatch = {
      ...(parsed.completedAt !== undefined
        ? { completedAt: parsed.completedAt }
        : {}),
      ...(parsed.skippedAt !== undefined
        ? { skippedAt: parsed.skippedAt }
        : {}),
      ...(parsed.checklistDismissed !== undefined
        ? { checklistDismissed: parsed.checklistDismissed }
        : {}),
      ...(parsed.interfaceMode !== undefined
        ? { interfaceMode: parsed.interfaceMode }
        : {}),
      ...(parsed.milestones !== undefined
        ? { milestones: parsed.milestones }
        : {}),
    };
    return optionalOnboardingLx(ctx)?.updateState(patch) ?? fallbackState();
  });
  handle(IPC.onboardingLxCancelBackgroundDownload, async () => {
    const mod = optionalOnboardingLx(ctx);
    return mod ? mod.cancelBackgroundDownload() : fallbackState();
  });
  handle(IPC.onboardingLxQuickPhoneStart, async () => {
    const mod = optionalOnboardingLx(ctx);
    return mod
      ? mod.startQuickPhonePairing()
      : idleQuickPhonePairingState(Boolean(ctx.config.get().serverUrl));
  });
  handle(IPC.onboardingLxQuickPhoneStop, async () => {
    const mod = optionalOnboardingLx(ctx);
    return mod
      ? mod.stopQuickPhonePairing()
      : idleQuickPhonePairingState(Boolean(ctx.config.get().serverUrl));
  });
  handle(IPC.onboardingLxQuickPhoneState, () => {
    const mod = optionalOnboardingLx(ctx);
    return (
      mod?.getQuickPhonePairingState() ??
      idleQuickPhonePairingState(Boolean(ctx.config.get().serverUrl))
    );
  });
}
