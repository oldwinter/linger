// Contract between the quick note capture window (app://quick-note) and the
// main process. The window only appends text to today's Pocket Note; it never
// sees the server session.

export type QuickNoteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface QuickNoteLocalePayload {
  readonly language: string;
  readonly messages: Readonly<Record<string, readonly [string, unknown]>>;
}

export interface LingerQuickNoteApi {
  readonly platform: "darwin" | "win32" | "linux";
  submit(text: string): Promise<QuickNoteResult>;
  cancel(): void;
  cancelAutoClose(): void;
  setAutoClosePaused(paused: boolean): void;
  onLanguageChanged(
    callback: (payload: QuickNoteLocalePayload) => void,
  ): () => void;
}

export const QUICK_NOTE_IPC = {
  submit: "quick-note.submit",
  cancel: "quick-note.cancel",
  cancelAutoClose: "quick-note.cancel-auto-close",
  setAutoClosePaused: "quick-note.set-auto-close-paused",
  languageChanged: "quick-note.language-changed",
} as const;
