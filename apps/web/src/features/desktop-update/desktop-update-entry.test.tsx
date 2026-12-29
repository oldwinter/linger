import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopUpdateState } from "@/features/auth/desktop-update";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import { openDesktopUpdatePanel } from "./desktop-update-panel-trigger";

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

  it("reports false for mode=sheet when desktop update bridge is absent", () => {
    const { container } = render(<DesktopUpdateEntry />);
    expect(container).toBeEmptyDOMElement();
    expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(false);
  });
});
