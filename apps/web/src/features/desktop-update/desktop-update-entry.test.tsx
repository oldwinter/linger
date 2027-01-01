import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { lazy, StrictMode, useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopUpdateState } from "@/features/auth/desktop-update";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import { openDesktopUpdatePanel } from "./desktop-update-panel-trigger";
import type { DesktopUpdateRuntime as DesktopUpdateRuntimeComponent } from "./desktop-update-runtime";

let resolveRuntimeImport!: () => void;
const runtimeImportGate = new Promise<void>((resolve) => {
  resolveRuntimeImport = resolve;
});

vi.mock("./desktop-update-runtime", async () => {
  await runtimeImportGate;
  return await vi.importActual<typeof import("./desktop-update-runtime")>(
    "./desktop-update-runtime",
  );
});

async function loadActualRuntime() {
  return await vi.importActual<typeof import("./desktop-update-runtime")>(
    "./desktop-update-runtime",
  );
}

function createDeferredRuntime() {
  let resolve!: (mod: {
    default: typeof DesktopUpdateRuntimeComponent;
  }) => void;
  const DeferredRuntime = lazy(
    () =>
      new Promise<{ default: typeof DesktopUpdateRuntimeComponent }>((res) => {
        resolve = res;
      }),
  );
  return {
    DeferredRuntime,
    release: async () => {
      const mod = await loadActualRuntime();
      resolve({ default: mod.DesktopUpdateRuntime });
    },
  };
}

let restoreShowModal: (() => void) | undefined;

beforeEach(() => {
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.open = true;
  };
  restoreShowModal = () => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
  };
});

afterEach(() => {
  restoreShowModal?.();
  restoreShowModal = undefined;
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("DesktopUpdateEntry cold-start sheet handoff", () => {
  it("buffers mode=sheet open requests while LazyDesktopUpdateRuntime is suspended under StrictMode, replays once on mount, cleans up on unmount, and avoids double-open when warm", async () => {
    const check = vi.fn(async () => undefined);
    const downloadingState: DesktopUpdateState = {
      kind: "downloading",
      version: "0.4.0",
      scope: "shell",
      progress: {
        bytesDownloaded: 2 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
      },
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(async () => downloadingState),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: () => () => undefined,
        check,
        install: vi.fn(async () => undefined),
      },
    };

    // 1. While the lazy runtime is still suspended, non-sheet check-mode dispatches
    // remain unhandled (false), while mode="sheet" is captured and cleaned up on unmount.
    const firstMount = render(
      <StrictMode>
        <DesktopUpdateEntry />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel()).toBe(false);
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    firstMount.unmount();
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(false);

    // 2. Mount fresh instance while still suspended, fire duplicate mode="sheet" events,
    // then release the lazy chunk: the sheet must open exactly once without calling check().
    const secondMount = render(
      <StrictMode>
        <DesktopUpdateEntry />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();

    resolveRuntimeImport();

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(check).not.toHaveBeenCalled();

    // 3. Closing the sheet keeps it closed.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 4. Warm-start mode="sheet" opens the sheet once without double-open.
    act(() => {
      expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    });
    await screen.findByRole("dialog", { name: "LingerX 0.4.0" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(check).not.toHaveBeenCalled();

    // 5. Unmounting and remounting leaks no buffered open request.
    secondMount.unmount();
    render(
      <StrictMode>
        <DesktopUpdateEntry />
      </StrictMode>,
    );
    await screen.findByTestId("desktop-update-orb");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("preserves a buffered open-sheet request emitted once by a sibling effect across StrictMode cleanup", async () => {
    const { DeferredRuntime, release } = createDeferredRuntime();
    const downloadingState: DesktopUpdateState = {
      kind: "downloading",
      version: "0.4.0",
      scope: "shell",
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(async () => downloadingState),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
      },
    };

    const dispatchResults: boolean[] = [];
    function OneShotSiblingOpener() {
      const dispatchedRef = useRef(false);
      useEffect(() => {
        if (dispatchedRef.current) return;
        dispatchedRef.current = true;
        dispatchResults.push(openDesktopUpdatePanel({ mode: "sheet" }));
      }, []);
      return null;
    }

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={DeferredRuntime} />
        <OneShotSiblingOpener />
      </StrictMode>,
    );

    // The sibling dispatched strictly once (before StrictMode simulated cleanup),
    // and DesktopUpdateEntry accepted it while DeferredRuntime was still suspended.
    expect(dispatchResults).toEqual([true]);
    expect(screen.queryByRole("dialog")).toBeNull();

    await release();

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(dialog).toBeVisible();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("shows checking state instead of false up-to-date while initial getState() is pending after cold-start replay", async () => {
    const { DeferredRuntime, release } = createDeferredRuntime();
    let resolveState!: (state: DesktopUpdateState) => void;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(
          () =>
            new Promise<DesktopUpdateState>((resolve) => {
              resolveState = resolve;
            }),
        ),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        cancelDownload: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
      },
    };

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={DeferredRuntime} />
      </StrictMode>,
    );

    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await release();

    const loadingInner = await screen.findByTestId(
      "desktop-update-sheet-inner",
    );
    expect(loadingInner).toHaveAttribute("data-state", "checking");
    expect(
      within(loadingInner).getByText("Checking for updates…"),
    ).toBeVisible();
    expect(screen.queryByText(/up to date/i)).toBeNull();

    await act(async () => {
      resolveState({
        kind: "downloading",
        version: "0.4.0",
        scope: "shell",
      });
    });

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(
      within(dialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "downloading");
    expect(
      within(dialog).getByRole("button", { name: "Cancel Download" }),
    ).toBeVisible();
  });

  it("renders check-failed error instead of false up-to-date when initial getState() rejects, recovers on live onState, and ignores stale rejections after live state", async () => {
    // Part A: getState() rejects with no live onState -> check-failed error, then recovers on live onState.
    const first = createDeferredRuntime();
    let pushStateA: ((next: DesktopUpdateState) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(async () => {
          throw new Error("IPC_DISCONNECTED");
        }),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushStateA = cb;
          return () => {
            pushStateA = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
      },
    };

    const viewA = render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={first.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await first.release();

    const errorDialog = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    expect(
      within(errorDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "check-failed");
    expect(within(errorDialog).getByRole("alert")).toBeVisible();
    expect(
      within(errorDialog).getByRole("button", { name: "Check Again" }),
    ).toBeVisible();
    expect(screen.queryByText(/up to date/i)).toBeNull();

    // Live onState arrives later -> recovers immediately to downloading state.
    act(() => {
      pushStateA?.({
        kind: "downloading",
        version: "0.4.0",
        scope: "shell",
      });
    });
    const recoveredDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(
      within(recoveredDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "downloading");
    viewA.unmount();

    // Part B: live onState arrives BEFORE pending getState() rejects -> stale rejection must NOT clobber live state.
    const second = createDeferredRuntime();
    let rejectStateB!: (error: Error) => void;
    let pushStateB: ((next: DesktopUpdateState) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(
          () =>
            new Promise<DesktopUpdateState>((_resolve, reject) => {
              rejectStateB = reject;
            }),
        ),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushStateB = cb;
          return () => {
            pushStateB = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
      },
    };

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={second.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await second.release();

    await screen.findByTestId("desktop-update-sheet-inner");
    act(() => {
      pushStateB?.({
        kind: "downloading",
        version: "0.4.1",
        scope: "shell",
      });
    });
    await screen.findByRole("dialog", { name: "LingerX 0.4.1" });

    await act(async () => {
      rejectStateB(new Error("STALE_IPC_REJECTION"));
    });

    const liveDialog = screen.getByRole("dialog", { name: "LingerX 0.4.1" });
    expect(
      within(liveDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "downloading");
    expect(screen.queryByText("Unable to Check for Updates")).toBeNull();
  });

  it("re-reads getState() after a silent Check Again while unhydrated, stays ready on reopen, and does not let a late re-read overwrite a newer live onState", async () => {
    // Part A: Initial getState() rejects -> Check Again resolves silently without onState
    // (same-version staged ready update) -> post-check getState() hydrates ready and persists on reopen.
    const first = createDeferredRuntime();
    let checkCompleted = false;
    const getStateA = vi.fn(async (): Promise<DesktopUpdateState> => {
      if (!checkCompleted) {
        throw new Error("IPC_BOOT_FAILURE");
      }
      return {
        kind: "ready",
        version: "0.4.0",
        scope: "shell",
      };
    });
    const checkA = vi.fn(async () => {
      checkCompleted = true;
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: getStateA,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: () => () => undefined,
        check: checkA,
        install: vi.fn(async () => undefined),
      },
    };

    const viewA = render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={first.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await first.release();

    const errorDialog = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    expect(
      within(errorDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "check-failed");
    const initialGetStateCalls = getStateA.mock.calls.length;

    fireEvent.click(
      within(errorDialog).getByRole("button", { name: "Check Again" }),
    );

    const readyDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(checkA).toHaveBeenCalledTimes(1);
    expect(getStateA).toHaveBeenCalledTimes(initialGetStateCalls + 1);
    expect(
      within(readyDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "ready");
    expect(
      within(readyDialog).getByRole("button", { name: "Update Now" }),
    ).toBeEnabled();

    // Closing and reopening the sheet preserves the recovered ready state.
    fireEvent(readyDialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => {
      expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    });
    const reopenedDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(
      within(reopenedDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "ready");
    viewA.unmount();

    // Part B: Race guard — if a valid live onState push arrives while post-check getState()
    // is still in flight, the late getState() resolution must NOT overwrite the live snapshot.
    const second = createDeferredRuntime();
    let checkCompletedB = false;
    let resolvePostCheckState!: (state: DesktopUpdateState) => void;
    let pushStateB: ((next: DesktopUpdateState) => void) | undefined;
    const getStateB = vi.fn(() => {
      if (!checkCompletedB) {
        return Promise.reject(new Error("IPC_BOOT_FAILURE"));
      }
      return new Promise<DesktopUpdateState>((resolve) => {
        resolvePostCheckState = resolve;
      });
    });
    const checkB = vi.fn(async () => {
      checkCompletedB = true;
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: getStateB,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushStateB = cb;
          return () => {
            pushStateB = undefined;
          };
        },
        check: checkB,
        install: vi.fn(async () => undefined),
      },
    };

    const viewB = render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={second.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await second.release();

    const errorDialogB = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    const initialCallsB = getStateB.mock.calls.length;

    fireEvent.click(
      within(errorDialogB).getByRole("button", { name: "Check Again" }),
    );
    await waitFor(() =>
      expect(getStateB).toHaveBeenCalledTimes(initialCallsB + 1),
    );

    act(() => {
      pushStateB?.({
        kind: "downloading",
        version: "0.4.1",
        scope: "shell",
      });
    });
    await screen.findByRole("dialog", { name: "LingerX 0.4.1" });

    await act(async () => {
      resolvePostCheckState({
        kind: "ready",
        version: "0.4.0",
        scope: "shell",
      });
    });

    const liveDialogB = screen.getByRole("dialog", { name: "LingerX 0.4.1" });
    expect(
      within(liveDialogB).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "downloading");
    viewB.unmount();

    // Part C: If post-check getState() returns an invalid payload, stay cleanly in check-failed.
    const third = createDeferredRuntime();
    let checkCompletedC = false;
    const getStateC = vi.fn(async () => {
      if (!checkCompletedC) {
        throw new Error("IPC_BOOT_FAILURE");
      }
      return { kind: "bogus" } as unknown as DesktopUpdateState;
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: getStateC,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: () => () => undefined,
        check: vi.fn(async () => {
          checkCompletedC = true;
        }),
        install: vi.fn(async () => undefined),
      },
    };

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={third.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await third.release();

    const errorDialogC = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    const initialCallsC = getStateC.mock.calls.length;
    const retryButton = within(errorDialogC).getByRole("button", {
      name: "Check Again",
    });
    fireEvent.click(retryButton);

    await waitFor(() =>
      expect(getStateC).toHaveBeenCalledTimes(initialCallsC + 1),
    );
    await waitFor(() => expect(retryButton).toBeEnabled());
    expect(
      within(errorDialogC).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "check-failed");
    expect(screen.queryByText(/up to date/i)).toBeNull();
  });

  it("releases only the superseded recovery getState() lock when live ready arrives, allowing Update Now while preventing stale settlement or rejection from unlocking install()", async () => {
    // Part A: Obsolete recovery getState() resolves late while install() is in flight.
    const first = createDeferredRuntime();
    let checkCompletedA = false;
    let resolveRecoveryA!: (state: DesktopUpdateState) => void;
    let resolveInstallA!: () => void;
    let pushStateA: ((next: DesktopUpdateState) => void) | undefined;
    const getStateA = vi.fn(() => {
      if (!checkCompletedA) {
        return Promise.reject(new Error("IPC_BOOT_FAILURE"));
      }
      return new Promise<DesktopUpdateState>((resolve) => {
        resolveRecoveryA = resolve;
      });
    });
    const installA = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInstallA = resolve;
        }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: getStateA,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushStateA = cb;
          return () => {
            pushStateA = undefined;
          };
        },
        check: vi.fn(async () => {
          checkCompletedA = true;
        }),
        install: installA,
      },
    };

    const viewA = render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={first.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await first.release();

    const errorDialogA = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    const initialCallsA = getStateA.mock.calls.length;

    fireEvent.click(
      within(errorDialogA).getByRole("button", { name: "Check Again" }),
    );
    await waitFor(() =>
      expect(getStateA).toHaveBeenCalledTimes(initialCallsA + 1),
    );

    // Emit valid live ready while recovery getState() is STILL pending.
    act(() => {
      pushStateA?.({
        kind: "ready",
        version: "0.4.5",
        scope: "shell",
      });
    });
    const readyDialogA = await screen.findByRole("dialog", {
      name: "LingerX 0.4.5",
    });
    expect(
      within(readyDialogA).getByRole("button", { name: "Update Now" }),
    ).toBeEnabled();

    // Closing and reopening while recovery getState() is still pending keeps Update Now enabled.
    fireEvent(readyDialogA, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    });
    const reopenedDialogA = await screen.findByRole("dialog", {
      name: "LingerX 0.4.5",
    });
    const updateNowBtnA = within(reopenedDialogA).getByRole("button", {
      name: "Update Now",
    });
    expect(updateNowBtnA).toBeEnabled();

    // Clicking Update Now immediately starts install() even though recovery getState() is unresolved.
    fireEvent.click(updateNowBtnA);
    expect(installA).toHaveBeenCalledTimes(1);
    expect(updateNowBtnA).toBeDisabled();

    // Another live onState during install() must NOT release install()'s lock.
    act(() => {
      pushStateA?.({
        kind: "ready",
        version: "0.4.5",
        scope: "shell",
      });
    });
    expect(updateNowBtnA).toBeDisabled();

    // Resolving the obsolete recovery getState() late must NOT unlock install() or clobber state.
    await act(async () => {
      resolveRecoveryA({ kind: "idle" });
    });
    expect(updateNowBtnA).toBeDisabled();
    expect(
      within(reopenedDialogA).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "ready");
    expect(screen.queryByTestId("desktop-update-action-error")).toBeNull();
    fireEvent.click(updateNowBtnA);
    expect(installA).toHaveBeenCalledTimes(1);

    // Resolving install() cleanly re-enables the button.
    await act(async () => {
      resolveInstallA();
    });
    await waitFor(() => expect(updateNowBtnA).toBeEnabled());
    viewA.unmount();

    // Part B: Obsolete recovery getState() rejects late while install() is in flight.
    const second = createDeferredRuntime();
    let checkCompletedB = false;
    let rejectRecoveryB!: (error: Error) => void;
    let resolveInstallB!: () => void;
    let pushStateB: ((next: DesktopUpdateState) => void) | undefined;
    const getStateB = vi.fn(() => {
      if (!checkCompletedB) {
        return Promise.reject(new Error("IPC_BOOT_FAILURE"));
      }
      return new Promise<DesktopUpdateState>((_resolve, reject) => {
        rejectRecoveryB = reject;
      });
    });
    const installB = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInstallB = resolve;
        }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: getStateB,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushStateB = cb;
          return () => {
            pushStateB = undefined;
          };
        },
        check: vi.fn(async () => {
          checkCompletedB = true;
        }),
        install: installB,
      },
    };

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={second.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await second.release();

    const errorDialogB = await screen.findByRole("dialog", {
      name: "Unable to Check for Updates",
    });
    const initialCallsB = getStateB.mock.calls.length;

    fireEvent.click(
      within(errorDialogB).getByRole("button", { name: "Check Again" }),
    );
    await waitFor(() =>
      expect(getStateB).toHaveBeenCalledTimes(initialCallsB + 1),
    );

    act(() => {
      pushStateB?.({
        kind: "ready",
        version: "0.4.6",
        scope: "shell",
      });
    });
    const readyDialogB = await screen.findByRole("dialog", {
      name: "LingerX 0.4.6",
    });
    const updateNowBtnB = within(readyDialogB).getByRole("button", {
      name: "Update Now",
    });
    expect(updateNowBtnB).toBeEnabled();

    fireEvent.click(updateNowBtnB);
    expect(installB).toHaveBeenCalledTimes(1);
    expect(updateNowBtnB).toBeDisabled();

    // Rejecting obsolete recovery getState() must NOT unlock install(), show an error, or overwrite state.
    await act(async () => {
      rejectRecoveryB(new Error("STALE_RECOVERY_REJECTION"));
    });
    expect(updateNowBtnB).toBeDisabled();
    expect(
      within(readyDialogB).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "ready");
    expect(screen.queryByTestId("desktop-update-action-error")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      resolveInstallB();
    });
    await waitFor(() => expect(updateNowBtnB).toBeEnabled());
  });

  it("rejects malformed DesktopUpdateState payloads from getState() and ignores malformed onState() pushes without clobbering or suppressing valid state", async () => {
    // Part A: Malformed initial getState() ({} and { kind: "bogus" }) renders check-failed, never "up to date".
    for (const malformed of [{}, { kind: "bogus" }]) {
      const runtime = createDeferredRuntime();
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        version: "0.3.12",
        platform: "darwin",
        update: {
          getState: vi.fn(
            async () => malformed as unknown as DesktopUpdateState,
          ),
          getInfo: vi.fn(async () => ({
            shellVersion: "0.3.12",
            appVersion: "0.3.12",
            channel: "stable",
          })),
          onState: () => () => undefined,
          check: vi.fn(async () => undefined),
          install: vi.fn(async () => undefined),
        },
      };

      const view = render(
        <StrictMode>
          <DesktopUpdateEntry runtimeComponent={runtime.DeferredRuntime} />
        </StrictMode>,
      );
      expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
      await runtime.release();

      const errorDialog = await screen.findByRole("dialog", {
        name: "Unable to Check for Updates",
      });
      expect(
        within(errorDialog).getByTestId("desktop-update-sheet-inner"),
      ).toHaveAttribute("data-state", "check-failed");
      expect(screen.queryByText(/up to date/i)).toBeNull();
      view.unmount();
    }

    // Part B: Malformed onState() pushes do not mark hydration ready, do not suppress
    // a pending valid getState(), and do not clobber an established valid state.
    const runtimeB = createDeferredRuntime();
    const pendingStateResolvers: Array<(state: DesktopUpdateState) => void> =
      [];
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      update: {
        getState: vi.fn(
          () =>
            new Promise<DesktopUpdateState>((resolve) => {
              pendingStateResolvers.push(resolve);
            }),
        ),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
      },
    };

    render(
      <StrictMode>
        <DesktopUpdateEntry runtimeComponent={runtimeB.DeferredRuntime} />
      </StrictMode>,
    );
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    await runtimeB.release();

    const loadingInner = await screen.findByTestId(
      "desktop-update-sheet-inner",
    );
    expect(loadingInner).toHaveAttribute("data-state", "checking");

    // Malformed onState pushes while getState() is pending must be ignored completely.
    act(() => {
      pushState?.({} as unknown as DesktopUpdateState);
      pushState?.({ kind: "bogus" } as unknown as DesktopUpdateState);
      pushState?.({ kind: "toString" } as unknown as DesktopUpdateState);
      pushState?.([] as unknown as DesktopUpdateState);
      pushState?.(null as unknown as DesktopUpdateState);
    });
    expect(screen.getByTestId("desktop-update-sheet-inner")).toHaveAttribute(
      "data-state",
      "checking",
    );
    expect(screen.queryByText(/up to date/i)).toBeNull();

    // Pending valid getState() still hydrates cleanly because invalid onState was ignored.
    await act(async () => {
      for (const resolve of pendingStateResolvers.splice(0)) {
        resolve({
          kind: "ready",
          version: "0.4.2",
          scope: "shell",
        });
      }
    });
    const readyDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.2",
    });
    expect(
      within(readyDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "ready");

    // Malformed onState pushes after valid ready state must not clobber ready.
    act(() => {
      pushState?.({} as unknown as DesktopUpdateState);
      pushState?.({ kind: "bogus" } as unknown as DesktopUpdateState);
    });
    expect(
      within(screen.getByRole("dialog", { name: "LingerX 0.4.2" })).getByTestId(
        "desktop-update-sheet-inner",
      ),
    ).toHaveAttribute("data-state", "ready");

    // Subsequent valid onState still updates cleanly.
    act(() => {
      pushState?.({
        kind: "downloading",
        version: "0.4.3",
        scope: "shell",
      });
    });
    const downloadingDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.3",
    });
    expect(
      within(downloadingDialog).getByTestId("desktop-update-sheet-inner"),
    ).toHaveAttribute("data-state", "downloading");
  });

  it("reports false for mode=sheet when desktop update bridge is absent", () => {
    const { container } = render(<DesktopUpdateEntry />);
    expect(container).toBeEmptyDOMElement();
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(false);
  });
});
