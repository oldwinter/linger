// Contract between the local title bar page (app://shell) and the main
// process. The title bar is desktop-owned UI; the SPA never sees this API.

import type { ResolvedPageMessages } from "../i18n/page.js";

export type ShellPlatform = "darwin" | "win32" | "linux";

// The title bar shows only the app name and, on Linux, the window controls.
export interface TitlebarState {
  readonly platform: ShellPlatform;
  readonly maximized: boolean;
  readonly focused: boolean;
  readonly locale?: ResolvedPageMessages;
}

export type ShellCommand =
  | "minimize"
  | "maximize"
  | "close"
  | "mobile-companion";

export interface LingerShellApi {
  getState(): Promise<TitlebarState>;
  onState(callback: (state: TitlebarState) => void): () => void;
  command(name: ShellCommand): void;
}

export const SHELL_IPC = {
  state: "shell.state",
  stateEvent: "shell.state.event",
  command: "shell.command",
} as const;
