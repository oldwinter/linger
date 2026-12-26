// Which window opening Linger again shows (a second launch, the Dock, the
// tray): setup while it is open or until this computer is connected, so a
// setup closed part way, whose installation keeps running, comes back where
// it was; the main window after. Without a server the main window could only
// ask for a team's server address.
export function appWindow(state: {
  readonly enrolled: boolean;
  readonly setupOpen: boolean;
}): "setup" | "main" {
  return state.setupOpen || !state.enrolled ? "setup" : "main";
}

// Explicit CLI quit (`Linger.exe --quit`) stops the running app and its local
// background services and models, and starts nothing when none runs.
export function quitRequested(argv: readonly string[]): boolean {
  return argv.includes("--quit");
}

// Windows setup and the uninstaller pass `--quit --keep-services` because they
// either keep warm services running for `/update` or run their own `--stop`
// immediately after the app exits. Earlier releases without `--keep-services`
// still match `--quit`.
export function keepServicesOnQuit(argv: readonly string[]): boolean {
  return quitRequested(argv) && argv.includes("--keep-services");
}

export type AppStopReason = "quit" | "update";

export interface AppLifecycleOptions {
  readonly quit: () => void;
  readonly now?: () => number;
}

// Coordinates Electron main-process launch, activation, and shutdown events so
// early `second-instance` / `activate` requests wait until modules start,
// `--quit` triggers full explicit teardown while `--quit --keep-services`
// leaves service teardown to setup/uninstaller, and reopens during explicit
// quit trigger a clean relaunch once teardown finishes.
export class AppLifecycle {
  #phase: "starting" | "started" | "quitting" | "failed" = "starting";
  #pendingShow = false;
  #quitRequested = false;
  #quitConfirmed = false;
  #replacing = false;
  #updating = false;
  #relaunch = false;
  #detachDaemonOnRestart = true;
  #quitStartedAt: number | undefined;
  #showApp: (() => void) | undefined;
  readonly #quit: () => void;
  readonly #now: () => number;

  constructor(options: AppLifecycleOptions) {
    this.#quit = options.quit;
    this.#now = options.now ?? Date.now;
  }

  handleSecondInstance(argv: readonly string[]): void {
    if (quitRequested(argv)) {
      const keepServices = keepServicesOnQuit(argv);
      const alreadyRequested = this.#quitRequested || this.#replacing;
      if (keepServices) {
        this.#replacing = true;
        // External NSIS uninstall (`Uninstall LingerX.exe`) and manual setup
        // (`LingerX-Setup.exe`) invoke `--quit --keep-services` without calling
        // `requestUpdateQuit()` first; cleanly terminate the daemon instead of
        // detaching an orphan while still returning `"update"` from beginQuit()
        // so we do not race NSIS's own `--stop` teardown.
        if (!this.#updating) {
          this.#detachDaemonOnRestart = false;
        }
      } else {
        this.#quitRequested = true;
        this.#quitStartedAt ??= this.#now();
      }
      this.#relaunch = false;
      this.#pendingShow = false;
      if (this.#phase !== "quitting" && !alreadyRequested) this.#quit();
      return;
    }
    this.handleActivate();
  }

  handleActivate(): void {
    if (this.#phase === "quitting") {
      if (!this.#replacing && !this.#updating) this.#relaunch = true;
      return;
    }
    if (
      this.#quitRequested ||
      this.#quitConfirmed ||
      this.#replacing ||
      this.#updating ||
      this.#relaunch
    )
      return;
    if (this.#phase === "starting") {
      this.#pendingShow = true;
      return;
    }
    if (this.#phase === "failed") return;
    this.#showApp?.();
  }

  requestRestart(options?: { readonly detachDaemon?: boolean }): void {
    if (
      this.#phase !== "quitting" &&
      !this.#replacing &&
      !this.#updating &&
      !this.#quitRequested &&
      !this.#quitConfirmed
    ) {
      this.#relaunch = true;
      this.#detachDaemonOnRestart = options?.detachDaemon ?? true;
    }
    if (this.#phase !== "quitting") this.#quit();
  }

  shouldDetachDaemonOnUpdate(): boolean {
    return this.#detachDaemonOnRestart;
  }

  // Locks the daemon detach decision before spawning an external Windows
  // installer/helper so a racing `--quit --keep-services` second-instance
  // signal cannot override cleanRestart or hot-survival semantics.
  prepareUpdateQuit(options: { readonly detachDaemon: boolean }): void {
    this.#updating = true;
    this.#relaunch = false;
    this.#detachDaemonOnRestart = options.detachDaemon;
  }

  cancelPreparedUpdateQuit(): void {
    if (this.#phase === "quitting") return;
    this.#updating = false;
    this.#detachDaemonOnRestart = true;
  }

  requestUpdateQuit(options?: { readonly detachDaemon?: boolean }): void {
    this.#updating = true;
    this.#relaunch = false;
    this.#detachDaemonOnRestart = options?.detachDaemon ?? true;
    if (this.#phase !== "quitting") this.#quit();
  }

  // Marks an interactive quit as confirmed (or not requiring confirmation) so
  // the resulting `before-quit` event proceeds straight into explicit `"quit"`
  // teardown without re-prompting.
  confirmQuit(): void {
    this.#quitConfirmed = true;
    if (this.#phase !== "quitting") this.#quit();
  }

  // True when shutdown was initiated non-interactively (CLI `--quit`,
  // installer `--quit --keep-services`, update restart/handoff) or after the
  // user already confirmed an interactive quit dialog.
  shouldBypassQuitConfirmation(): boolean {
    return (
      this.#quitRequested ||
      this.#quitConfirmed ||
      this.#replacing ||
      this.#updating ||
      this.#relaunch
    );
  }

  isQuitting(): boolean {
    return this.#phase === "quitting";
  }

  markStarted(showApp: () => void): void {
    if (this.#phase !== "starting" || this.shouldAbortStart()) {
      this.#pendingShow = false;
      return;
    }
    this.#phase = "started";
    this.#showApp = showApp;
    if (this.#pendingShow) {
      this.#pendingShow = false;
      showApp();
    }
  }

  markStartFailed(): void {
    this.#pendingShow = false;
    if (this.#phase === "starting") this.#phase = "failed";
  }

  beginQuit(): AppStopReason | undefined {
    if (this.#phase === "quitting") return undefined;
    this.#phase = "quitting";
    this.#pendingShow = false;
    this.#showApp = undefined;
    // Updates, relaunches, and setup/uninstaller `--quit --keep-services`
    // manage local services themselves; returning "update" keeps quit teardown
    // from stopping warm services or racing setup/uninstaller `--stop`.
    const reason: AppStopReason =
      this.#relaunch || this.#updating || this.#replacing ? "update" : "quit";
    if (reason === "quit") this.#quitStartedAt ??= this.#now();
    return reason;
  }

  quitStartedAt(): number | undefined {
    return this.#quitStartedAt;
  }

  shouldAbortStart(): boolean {
    return (
      this.#quitRequested ||
      this.#quitConfirmed ||
      this.#replacing ||
      this.#updating ||
      this.#relaunch ||
      this.#phase === "quitting"
    );
  }

  shouldRelaunch(): boolean {
    return this.#relaunch;
  }
}
