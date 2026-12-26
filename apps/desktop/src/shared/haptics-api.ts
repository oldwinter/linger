// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
//
// Shared IPC contract and types for LingerX macOS lightweight trackpad haptics
// powered strictly by official AppKit NSHapticFeedbackManager.

export const HAPTICS_MODES = ["edc", "subtle", "off"] as const;
export type HapticsMode = (typeof HAPTICS_MODES)[number];
export const DEFAULT_HAPTICS_MODE: HapticsMode = "edc";

export const HAPTICS_ALLOWED_PATTERNS = [
  "generic",
  "alignment",
  "level",
] as const;
export type HapticsPattern = (typeof HAPTICS_ALLOWED_PATTERNS)[number];

export const HAPTICS_MAX_SEQUENCE_CHARS = 48;
export const HAPTICS_MAX_PULSES = 3;
export const HAPTICS_MAX_STEP_DELAY_MS = 500;
export const HAPTICS_MAX_TOTAL_DELAY_MS = 600;

export const HAPTICS_IPC = {
  hapticsGetState: "haptics:getState",
  hapticsSetMode: "haptics:setMode",
  hapticsTick: "haptics:tick",
  hapticsStateEvent: "haptics:stateEvent",
} as const;

export interface HapticsStateSnapshot {
  readonly supported: boolean;
  readonly mode: HapticsMode;
}

export interface DesktopHapticsApi {
  getState(): Promise<HapticsStateSnapshot>;
  setMode(mode: HapticsMode): Promise<HapticsStateSnapshot>;
  tick(sequence: string): Promise<void>;
  onState?(callback: (state: HapticsStateSnapshot) => void): () => void;
}
