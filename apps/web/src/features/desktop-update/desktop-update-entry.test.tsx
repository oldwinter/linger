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

  it("reports false for mode=sheet when desktop update bridge is absent", () => {
    const { container } = render(<DesktopUpdateEntry />);
    expect(container).toBeEmptyDOMElement();
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(false);
  });
});
