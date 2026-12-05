import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as loader from "./artifact-preview-loader";
import { useFileDownload } from "./use-file-download";

/**
 * Triggers a state update outside React's act() wrapper and invokes `onCommit`
 * from a MutationObserver microtask as soon as the DOM mutation commits —
 * before React flushes the prior render's scheduled passive useEffect cleanups.
 */
async function updateAndActBeforePassiveEffects(
  triggerUpdate: () => void,
  isCommitted: () => boolean,
  onCommit: () => void,
) {
  const done = new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      if (!isCommitted()) return;
      observer.disconnect();
      onCommit();
      resolve();
    });
    observer.observe(document.body, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
  const globalAct = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousAct = globalAct.IS_REACT_ACT_ENVIRONMENT;
  globalAct.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    triggerUpdate();
    await done;
  } finally {
    globalAct.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
}

describe("useFileDownload passive-effect races", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not abort a download started between enabled=false->true commit and passive effect flush", async () => {
    const blob = new Blob(["latest markdown"]);
    const downloadFn = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      expect(signal.aborted).toBe(false);
      return blob;
    });
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementation(() => undefined);

    let enableDownload!: () => void;
    function Harness() {
      const [ready, setReady] = useState(false);
      enableDownload = () => setReady(true);
      const download = useFileDownload({
        download: ready ? downloadFn : undefined,
        filename: "product-v0-brief.md",
        resetKey: "doc-1:ver-1",
      });
      return (
        <div>
          <span data-testid="status">{download.state.status}</span>
          <button
            disabled={!download.start}
            onClick={download.start}
            type="button"
          >
            Download
          </button>
        </div>
      );
    }

    render(<Harness />);
    expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();

    await updateAndActBeforePassiveEffects(
      enableDownload,
      () =>
        !screen
          .getByRole("button", { name: "Download" })
          .hasAttribute("disabled"),
      () => fireEvent.click(screen.getByRole("button", { name: "Download" })),
    );

    await waitFor(
      () => {
        expect(save).toHaveBeenCalledExactlyOnceWith(
          blob,
          "product-v0-brief.md",
        );
        expect(screen.getByTestId("status")).toHaveTextContent("done");
      },
      { timeout: 1_000 },
    );
  });

  it("does not abort a download started immediately after resetKey changes before passive effect flush", async () => {
    const blob = new Blob(["doc 2 content"]);
    const downloadFn = vi.fn(async () => blob);
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementation(() => undefined);

    let switchDoc!: (nextKey: string) => void;
    function Harness() {
      const [docKey, setDocKey] = useState("doc-1:ver-1");
      switchDoc = setDocKey;
      const download = useFileDownload({
        download: downloadFn,
        filename: `${docKey}.md`,
        resetKey: docKey,
      });
      return (
        <div>
          <span data-testid="doc-key">{docKey}</span>
          <span data-testid="status">{download.state.status}</span>
          <button onClick={download.start} type="button">
            Download
          </button>
        </div>
      );
    }

    render(<Harness />);
    await updateAndActBeforePassiveEffects(
      () => switchDoc("doc-2:ver-1"),
      () => screen.getByTestId("doc-key").textContent === "doc-2:ver-1",
      () => fireEvent.click(screen.getByRole("button", { name: "Download" })),
    );

    await waitFor(
      () => {
        expect(save).toHaveBeenCalledExactlyOnceWith(blob, "doc-2-ver-1.md");
        expect(screen.getByTestId("status")).toHaveTextContent("done");
      },
      { timeout: 1_000 },
    );
  });

  it("aborts a stale transfer and starts the new one when resetKey changes mid-download before passive effects flush", async () => {
    const signals: AbortSignal[] = [];
    const blob2 = new Blob(["doc 2 content"]);
    const downloadFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      if (signals.length === 1) {
        return new Promise<Blob>(() => undefined);
      }
      return Promise.resolve(blob2);
    });
    const save = vi
      .spyOn(loader, "triggerArtifactDownload")
      .mockImplementation(() => undefined);

    let switchDoc!: (nextKey: string) => void;
    function Harness() {
      const [docKey, setDocKey] = useState("doc-1:ver-1");
      switchDoc = setDocKey;
      const download = useFileDownload({
        download: downloadFn,
        filename: `${docKey}.md`,
        resetKey: docKey,
      });
      return (
        <div>
          <span data-testid="doc-key">{docKey}</span>
          <span data-testid="status">{download.state.status}</span>
          <button onClick={download.start} type="button">
            Download
          </button>
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    await updateAndActBeforePassiveEffects(
      () => switchDoc("doc-2:ver-1"),
      () => screen.getByTestId("doc-key").textContent === "doc-2:ver-1",
      () => fireEvent.click(screen.getByRole("button", { name: "Download" })),
    );

    expect(signals[0]!.aborted).toBe(true);
    await waitFor(
      () => {
        expect(save).toHaveBeenCalledExactlyOnceWith(blob2, "doc-2-ver-1.md");
        expect(screen.getByTestId("status")).toHaveTextContent("done");
      },
      { timeout: 1_000 },
    );
  });

  it("aborts active transfer and clears timers on unmount and disable", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const blob = new Blob(["content"]);
      let call = 0;
      const downloadFn = vi.fn(({ signal }: { signal: AbortSignal }) => {
        capturedSignal = signal;
        call += 1;
        if (call === 1) return Promise.resolve(blob);
        return new Promise<Blob>(() => undefined);
      });
      vi.spyOn(loader, "triggerArtifactDownload").mockImplementation(
        () => undefined,
      );

      let setEnabledFn!: (next: boolean) => void;
      function Harness() {
        const [enabled, setEnabled] = useState(true);
        setEnabledFn = setEnabled;
        const download = useFileDownload({
          download: enabled ? downloadFn : undefined,
          filename: "file.txt",
          resetKey: "doc-1:ver-1",
        });
        return (
          <div>
            <span data-testid="status">{download.state.status}</span>
            <span data-testid="just-completed">
              {String(download.state.justCompleted)}
            </span>
            <button
              disabled={!download.start}
              onClick={download.start}
              type="button"
            >
              Download
            </button>
          </div>
        );
      }

      const view = render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByTestId("status")).toHaveTextContent("done");
      expect(screen.getByTestId("just-completed")).toHaveTextContent("true");

      // Disabling clears the completion timer and resets state to idle.
      act(() => {
        setEnabledFn(false);
      });
      expect(screen.getByTestId("status")).toHaveTextContent("idle");
      expect(vi.getTimerCount()).toBe(0);

      // Re-enabling starts fresh, and unmounting aborts an active transfer.
      act(() => {
        setEnabledFn(true);
      });
      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(screen.getByTestId("status")).toHaveTextContent("downloading");
      expect(capturedSignal?.aborted).toBe(false);

      view.unmount();
      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
