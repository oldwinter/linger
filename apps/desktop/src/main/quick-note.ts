import {
  BrowserWindow,
  ipcMain,
  session,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import { z } from "zod";

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { localizePage, resolvePageMessages } from "../i18n/page.js";
import messagesHtml from "../shell/messages.html";
import quickNoteHtml from "../shell/quick-note.html";
import { quickNoteMessages } from "../shell/quick-note.messages.js";
import { QUICK_NOTE_IPC, type QuickNoteResult } from "../shared/quick-note.js";
import type { LanguageModule } from "./language.js";
import type { Module, ModuleContext } from "./modules.js";
import { currentShellColors, onShellThemeChange } from "./shell-theme.js";

type Schemas = components["schemas"];
type PocketNote = Schemas["PocketNote"];
type PocketNotePage = Schemas["PocketNotePage"];
type PocketNoteUpdateRequest = Schemas["PocketNoteUpdateRequest"];

export const QUICK_NOTE_URL = "app://quick-note/";
// Its own session: the capture window never sees the server's cookies.
const PARTITION = "linger-quick-note";
const REQUEST_TIMEOUT_MS = 30_000;
// Long enough to read the confirmation before the window goes away.
export const AUTO_CLOSE_MS = 1_600;
const MAXIMUM_NOTE_LENGTH = 20_000;
const MAX_CONFLICT_RETRIES = 3;

const noteInput = z.string().max(MAXIMUM_NOTE_LENGTH);

export interface QuickNoteOptions {
  readonly preload: string;
  // Session cookie header of the signed-in web session, which the window
  // itself cannot see. Never logged.
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
}

// The tray's "New Note" capture window. It appends the typed text to today's
// Pocket Note through TeamHub, using the web session's cookie.
export class QuickNoteModule implements Module {
  readonly name = "QuickNote";
  readonly dependsOn = ["Config", "Language"];
  readonly #options: QuickNoteOptions;
  #ctx: ModuleContext | undefined;
  #window: BrowserWindow | undefined;
  #stopping = false;
  #closeTimer: NodeJS.Timeout | undefined;
  #autoClosePending = false;
  #autoClosePaused = false;
  #submitQueue: Promise<unknown> = Promise.resolve();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: QuickNoteOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopping = false;
    const pages = this.#session();
    pages.protocol.handle("app", (request) => this.#serve(request));
    const fromCapture = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      event.sender === this.#window?.webContents &&
      !!event.senderFrame?.url.startsWith(QUICK_NOTE_URL);
    const cancel = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#close();
    };
    const cancelAutoClose = (event: IpcMainEvent): void => {
      if (!fromCapture(event)) return;
      this.#autoClosePending = false;
      this.#autoClosePaused = false;
      this.#clearCloseTimer();
    };
    const setAutoClosePaused = (event: IpcMainEvent, paused: unknown): void => {
      if (!fromCapture(event) || typeof paused !== "boolean") return;
      this.#autoClosePaused = paused;
      if (paused) {
        this.#clearCloseTimer();
      } else if (this.#autoClosePending) {
        this.#armCloseTimer();
      }
    };
    ipcMain.handle(
      QUICK_NOTE_IPC.submit,
      (event: IpcMainInvokeEvent, text: unknown) => {
        if (!fromCapture(event)) throw new Error("Not allowed");
        return this.#submit(text);
      },
    );
    ipcMain.on(QUICK_NOTE_IPC.cancel, cancel);
    ipcMain.on(QUICK_NOTE_IPC.cancelAutoClose, cancelAutoClose);
    ipcMain.on(QUICK_NOTE_IPC.setAutoClosePaused, setAutoClosePaused);
    this.#unsubscribe.push(
      () => ipcMain.removeHandler(QUICK_NOTE_IPC.submit),
      () => ipcMain.removeListener(QUICK_NOTE_IPC.cancel, cancel),
      () =>
        ipcMain.removeListener(QUICK_NOTE_IPC.cancelAutoClose, cancelAutoClose),
      () =>
        ipcMain.removeListener(
          QUICK_NOTE_IPC.setAutoClosePaused,
          setAutoClosePaused,
        ),
      () => pages.protocol.unhandle("app"),
      onShellThemeChange((colors) => {
        if (this.#window && !this.#window.isDestroyed())
          this.#window.setBackgroundColor(colors.content);
      }),
      ctx.bus.on("language.changed", () => {
        if (this.#window && !this.#window.isDestroyed()) {
          const currentLanguage = ctx.get<LanguageModule>("Language").current();
          this.#window.setTitle(this.#t(quickNoteMessages.pageTitle));
          this.#window.webContents.send(
            QUICK_NOTE_IPC.languageChanged,
            resolvePageMessages(quickNoteMessages, currentLanguage),
          );
        }
      }),
    );
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#resetAutoClose();
    this.#window?.destroy();
    this.#window = undefined;
  }

  show(): void {
    if (!this.#ctx || this.#stopping) return;
    this.#resetAutoClose();
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.show();
      this.#window.focus();
      return;
    }
    const window = new BrowserWindow({
      width: 468,
      height: 264,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      show: false,
      title: this.#t(quickNoteMessages.pageTitle),
      backgroundColor: currentShellColors().content,
      ...(process.platform === "darwin" ? {} : { autoHideMenuBar: true }),
      webPreferences: {
        preload: this.#options.preload,
        session: this.#session(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    const contents = window.webContents;
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => event.preventDefault());
    window.once("ready-to-show", () => {
      window.show();
      window.focus();
    });
    window.on("closed", () => {
      if (this.#window === window) this.#window = undefined;
      this.#resetAutoClose();
    });
    this.#window = window;
    void window.loadURL(QUICK_NOTE_URL).catch(() => undefined);
  }

  #submit(value: unknown): Promise<QuickNoteResult> {
    const run = this.#submitQueue.then(async (): Promise<QuickNoteResult> => {
      const parsed = noteInput.safeParse(value);
      if (!parsed.success)
        return { ok: false, message: this.#t(quickNoteMessages.tooLong) };
      const note = parsed.data.trim();
      if (!note)
        return { ok: false, message: this.#t(quickNoteMessages.empty) };
      try {
        const result = await this.#appendToToday(note);
        if (result.ok) this.#closeSoon();
        return result;
      } catch (error) {
        this.#ctx?.log.warn("quick_note.failed", { error: String(error) });
        return { ok: false, message: this.#t(quickNoteMessages.saveFailed) };
      }
    });
    this.#submitQueue = run.catch(() => undefined);
    return run;
  }

  async #appendToToday(note: string): Promise<QuickNoteResult> {
    const ctx = this.#ctx!;
    const { serverUrl, tenantId } = ctx.config.get();
    if (!serverUrl || !tenantId)
      return { ok: false, message: this.#t(quickNoteMessages.notConnected) };
    const cookie = await this.#options.sessionCookie(serverUrl);
    if (!cookie)
      return { ok: false, message: this.#t(quickNoteMessages.notSignedIn) };
    const request = (
      pathname: string,
      init: { method?: string; body?: unknown } = {},
    ): Promise<Response> =>
      fetch(new URL(pathname, serverUrl), {
        method: init.method ?? "GET",
        headers: {
          accept: "application/json",
          cookie,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    const base = `/v0/tenants/${encodeURIComponent(tenantId)}/me/pocket-notes`;
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      const page = await request(base);
      if (page.status === 401)
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      if (!page.ok)
        return { ok: false, message: this.#t(quickNoteMessages.readFailed) };
      const body = (await page.json()) as PocketNotePage;
      if (typeof body.today !== "string" || !Array.isArray(body.items))
        return { ok: false, message: this.#t(quickNoteMessages.readFailed) };
      const todayItem = body.items.find((item) => item.date === body.today);
      const todayText = todayItem?.text ?? "";
      const expectedUpdatedAt =
        !todayItem || todayText === "" ? "" : todayItem.updated_at || undefined;
      const text = todayText ? `${todayText.trimEnd()}\n\n${note}` : note;
      if (text.length > MAXIMUM_NOTE_LENGTH)
        return {
          ok: false,
          message: this.#t(quickNoteMessages.tooLongForToday),
        };
      const updateBody: PocketNoteUpdateRequest = {
        text,
        ...(expectedUpdatedAt !== undefined
          ? { expected_updated_at: expectedUpdatedAt }
          : {}),
      };
      const saved = await request(`${base}/today`, {
        method: "PUT",
        body: updateBody,
      });
      if (saved.status === 401)
        return { ok: false, message: this.#t(quickNoteMessages.sessionEnded) };
      if (saved.status === 409) {
        if (attempt < MAX_CONFLICT_RETRIES) continue;
        return {
          ok: false,
          message: this.#t(quickNoteMessages.conflictRetryFailed),
        };
      }
      if (!saved.ok)
        return { ok: false, message: this.#t(quickNoteMessages.saveFailed) };
      let updatedAt: string | undefined;
      let savedDate = body.today;
      try {
        const savedNote = (await saved.json()) as Partial<PocketNote>;
        if (typeof savedNote.date === "string" && savedNote.date)
          savedDate = savedNote.date;
        if (typeof savedNote.updated_at === "string" && savedNote.updated_at)
          updatedAt = savedNote.updated_at;
      } catch {
        // Older responses without a JSON body still saved successfully.
      }
      ctx.log.info("quick_note.saved", {});
      ctx.bus.emit("pocket-note.updated", {
        tenantId,
        date: savedDate,
        ...(updatedAt ? { updatedAt } : {}),
      });
      return { ok: true };
    }
    return {
      ok: false,
      message: this.#t(quickNoteMessages.conflictRetryFailed),
    };
  }

  #closeSoon(): void {
    this.#clearCloseTimer();
    if (this.#stopping || !this.#window || this.#window.isDestroyed()) return;
    this.#autoClosePending = true;
    if (this.#autoClosePaused) return;
    this.#armCloseTimer();
  }

  #armCloseTimer(): void {
    this.#clearCloseTimer();
    if (
      this.#stopping ||
      !this.#autoClosePending ||
      this.#autoClosePaused ||
      !this.#window ||
      this.#window.isDestroyed()
    ) {
      return;
    }
    this.#closeTimer = setTimeout(() => {
      this.#closeTimer = undefined;
      this.#autoClosePending = false;
      this.#autoClosePaused = false;
      if (this.#stopping) return;
      this.#window?.close();
    }, AUTO_CLOSE_MS);
    this.#closeTimer.unref?.();
  }

  #resetAutoClose(): void {
    this.#autoClosePending = false;
    this.#autoClosePaused = false;
    this.#clearCloseTimer();
  }

  #clearCloseTimer(): void {
    if (this.#closeTimer) clearTimeout(this.#closeTimer);
    this.#closeTimer = undefined;
  }

  #close(): void {
    this.#resetAutoClose();
    this.#window?.close();
  }

  #session(): Session {
    return session.fromPartition(PARTITION);
  }

  get #t() {
    return this.#ctx!.get<LanguageModule>("Language").t;
  }

  #serve(request: Request): Response {
    if (new URL(request.url).host !== "quick-note")
      return new Response(null, { status: 404 });
    const page = localizePage(
      quickNoteHtml,
      messagesHtml,
      quickNoteMessages,
      this.#ctx!.get<LanguageModule>("Language").current(),
    );
    return new Response(page, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
}
