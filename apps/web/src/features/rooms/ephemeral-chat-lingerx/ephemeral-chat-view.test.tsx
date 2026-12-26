import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import * as clipboard from "@/lib/clipboard";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  clearSendShortcutPreference,
  writeSendShortcutMode,
} from "../chat/composer-writing-ux-lingerx/send-shortcut-preference";
import {
  COMPOSER_MAX_HEIGHT_PX,
  isTranscriptNearBottom,
} from "./ephemeral-chat-helpers";
import { Component } from "./ephemeral-chat-view";

const path = "/v0/tenants/{tenantId}/ephemeral-chat/stream";
const items = [
  { id: "remote", local: false, label: "Remote" },
  { id: "local", local: true, label: "Local" },
];

function harness(offline = false, refresh = vi.fn(async () => undefined)) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/ephemeral-chat/models",
    () => ({ items }),
  );
  function open() {
    return render(
      <MemoryRouter initialEntries={["/t/tenant-northstar/temporary-chat"]}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AirgapProvider initialState={{ enabled: offline, refresh }}>
            <Routes>
              <Route
                path="/t/:tenantId/temporary-chat"
                element={<Component />}
              />
            </Routes>
          </AirgapProvider>
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
  }
  return { open, server: runtime.server };
}

const input = () => screen.getByRole<HTMLTextAreaElement>("textbox");
const sendButton = () => screen.getByRole("button", { name: "Send" });
const clearButton = () =>
  screen.getByTestId<HTMLButtonElement>("temporary-chat-clear-button");

function confirmClear() {
  fireEvent.click(clearButton());
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByTestId("temporary-chat-clear-confirm"));
}

function ask(value: string) {
  fireEvent.change(input(), { target: { value } });
  fireEvent.click(sendButton());
}

const done = (text: string) =>
  new Response(JSON.stringify({ done: text }) + "\n");

function createControlledStream() {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    close() {
      streamController?.close();
    },
    pushDelta(delta: string) {
      streamController?.enqueue(
        encoder.encode(JSON.stringify({ delta }) + "\n"),
      );
    },
    pushDone(text: string) {
      streamController?.enqueue(
        encoder.encode(JSON.stringify({ done: text }) + "\n"),
      );
      streamController?.close();
    },
    response: new Response(stream),
  };
}

function setScrollMetrics(
  element: HTMLElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop: number },
) {
  let currentScrollTop = metrics.scrollTop;
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
  });
  return {
    getScrollTop: () => currentScrollTop,
    setScrollHeight: (next: number) => {
      metrics.scrollHeight = next;
    },
    setScrollTop: (next: number) => {
      currentScrollTop = next;
    },
  };
}

afterEach(() => {
  cleanup();
  clearSendShortcutPreference();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps multi-turn Markdown in memory, disables external content, and destroys drafts and replies", async () => {
  const { open, server } = harness();
  const first =
    "**Answer**\n\n```js\nconst result = 2;\n```\n\n![pixel](https://example.test/track)";
  const second = "|x|y|\n|---|---|\n|1|2|";
  const requests: unknown[] = [];
  server.on("POST", path, ({ body }) => {
    requests.push(body);
    return done(requests.length === 1 ? first : second);
  });
  const view = open();
  await screen.findByText(/using a local model/);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  ask("private question");
  expect((await screen.findByText("Answer")).tagName).toBe("STRONG");
  expect(view.container.querySelector("pre code")).toHaveTextContent(
    "const result",
  );
  expect(view.container.querySelector("img")).toBeNull();
  expect(screen.getByRole("combobox")).toBeDisabled();
  ask("as a table");
  expect(await screen.findByRole("table")).toHaveTextContent("xy12");
  expect(requests[1]).toEqual({
    model: "local",
    local_only: true,
    messages: [
      { role: "user", content: "private question" },
      { role: "assistant", content: first },
      { role: "user", content: "as a table" },
    ],
  });
  fireEvent.change(input(), { target: { value: "sensitive draft" } });
  confirmClear();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByText("private question")).toBeNull();
  expect(input()).toHaveValue("");
  await screen.findByText(/using a local model/);
  ask("another question");
  await screen.findByRole("table");
  view.unmount();
  open();
  await screen.findByText(/using a local model/);
  expect(screen.queryByText("another question")).toBeNull();
  expect(input()).toHaveValue("");
  expect(writes).not.toHaveBeenCalled();
});

it.each([true, false])(
  "reports cloud processing and enforces the airgap policy (offline %s)",
  async (offline) => {
    const { open, server } = harness(offline);
    const post = vi.fn(() => done("okay"));
    server.on("POST", path, post);
    open();
    await screen.findByText(/using a local model/);
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: /Remote/ }));
    expect(
      screen.getByText(
        offline ? /blocks cloud models/ : /selected cloud model provider/,
      ),
    ).toBeVisible();
    if (offline) {
      ask("no cloud");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(sendButton()).toBeDisabled();
      expect(post).not.toHaveBeenCalled();
    }
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to a local model" }),
    );
    ask("safe");
    await screen.findByText("okay");
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ local_only: true, model: "local" }),
      }),
    );
  },
);

it("aborts the live stream on clear and removes text before a page is frozen", async () => {
  const { open, server } = harness();
  let signal: AbortSignal | undefined;
  server.on("POST", path, ({ request }) => {
    signal = request.signal;
    const bytes = new TextEncoder().encode('{"delta":"chunk"}\n');
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 8));
          controller.enqueue(bytes.slice(8));
        },
      }),
    );
  });
  open();
  await screen.findByText(/using a local model/);
  ask("sensitive");
  await screen.findByText("chunk");
  confirmClear();
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByText("chunk")).toBeNull();
  await screen.findByText(/using a local model/);
  fireEvent.change(input(), { target: { value: "unsent" } });
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(input()).toHaveValue("");
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
});

it("does not promote a truncated stream to completed history", async () => {
  const { open, server } = harness();
  server.on("POST", path, () => new Response('{"delta":"partial"}\n'));
  open();
  await screen.findByText(/using a local model/);
  ask("retry this");
  await screen.findByRole("alert");
  expect(screen.queryByText("partial")).toBeNull();
  expect(input()).toHaveValue("retry this");
});

it("refreshes the Airgap state after a server-side cloud block", async () => {
  const refresh = vi.fn(async () => undefined);
  const { open, server } = harness(false, refresh);
  server.on("POST", path, () =>
    Response.json(
      {
        error: {
          code: "AIRGAP_BLOCKED",
          message: "Air-Gapped Mode requires a local model",
        },
      },
      { status: 403 },
    ),
  );
  open();
  await screen.findByText(/using a local model/);
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(await screen.findByRole("option", { name: /Remote/ }));
  ask("blocked by policy");
  await screen.findByRole("alert");
  expect(refresh).toHaveBeenCalledTimes(1);
});

describe("UX-SCOUT-01 Temporary Chat polish", () => {
  it("aborts streaming on Stop, preserves partial assistant text and history, ignores late chunks, and restores composer without red error", async () => {
    const { open, server } = harness();
    let activeSignal: AbortSignal | undefined;
    let streamCount = 0;
    const secondStream = createControlledStream();

    server.on("POST", path, ({ request }) => {
      streamCount += 1;
      if (streamCount === 1) {
        return done("First completed answer");
      }
      if (streamCount === 2) {
        activeSignal = request.signal;
        return secondStream.response;
      }
      return done("Follow-up answer after stop");
    });

    open();
    await screen.findByText(/using a local model/);
    const writes = vi.spyOn(Storage.prototype, "setItem");

    ask("First question");
    await screen.findByText("First completed answer");

    ask("Second question");
    await act(async () => {
      secondStream.pushDelta("Partial reply ");
      secondStream.pushDelta("so far");
    });
    await screen.findByText("Partial reply so far");

    const stopButton = screen.getByRole("button", { name: "Stop generation" });
    expect(stopButton).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(stopButton);
    expect(activeSignal?.aborted).toBe(true);

    // Late chunks arriving after Stop must be ignored.
    await act(async () => {
      try {
        secondStream.pushDelta(" late-ghost-token");
      } catch {
        // Stream may already be canceled by reader.cancel().
      }
    });

    expect(screen.getByText("First question")).toBeVisible();
    expect(screen.getByText("First completed answer")).toBeVisible();
    expect(screen.getByText("Second question")).toBeVisible();
    expect(screen.getByText("Partial reply so far")).toBeVisible();
    expect(screen.queryByText(/late-ghost-token/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByTestId("temporary-chat-stopped-status"),
    ).toHaveTextContent("Generation stopped");
    expect(input()).not.toHaveAttribute("readonly");
    expect(sendButton()).toBeInTheDocument();

    // User can immediately compose and send another turn.
    ask("Third question");
    await screen.findByText("Follow-up answer after stop");
    expect(screen.queryByTestId("temporary-chat-stopped-status")).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(["", "\n  "])(
    "restores the exact draft and keeps complete history on Stop after %j",
    async (partial) => {
      const { open, server } = harness();
      const controlled = createControlledStream();
      const requests: unknown[] = [];
      server.on("POST", path, ({ body }) => {
        requests.push(body);
        if (requests.length === 2) return controlled.response;
        return done(requests.length === 1 ? "Prior answer" : "Next answer");
      });

      open();
      await screen.findByText(/using a local model/);
      ask("Prior turn");
      await screen.findByText("Prior answer");
      const draft = "  unfinished\nquestion  ";
      ask(draft);
      await waitFor(() => expect(requests).toHaveLength(2));
      if (partial) {
        await act(async () => {
          controlled.pushDelta(partial);
        });
        await waitFor(() =>
          expect(screen.queryByText("Answering…")).toBeNull(),
        );
      }
      fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
      expect(input()).toHaveValue(draft);
      expect(screen.getByText("Generation stopped")).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();

      fireEvent.click(sendButton());
      await screen.findByText("Next answer");
      expect(requests[2]).toEqual({
        local_only: true,
        model: "local",
        messages: [
          { content: "Prior turn", role: "user" },
          { content: "Prior answer", role: "assistant" },
          { content: draft.trim(), role: "user" },
        ],
      });
    },
  );

  it("pauses auto-scroll when scrolled up > 24px, reveals Scroll to bottom without voice-risk, and resumes auto-follow on click", async () => {
    expect(
      isTranscriptNearBottom({
        scrollHeight: 1000,
        clientHeight: 400,
        scrollTop: 576,
      }),
    ).toBe(true);
    expect(
      isTranscriptNearBottom({
        scrollHeight: 1000,
        clientHeight: 400,
        scrollTop: 575,
      }),
    ).toBe(false);

    const { open, server } = harness();
    const controlled = createControlledStream();
    server.on("POST", path, () => controlled.response);

    open();
    await screen.findByText(/using a local model/);

    const transcript = screen.getByTestId("temporary-chat-transcript");
    const scrollToMock = vi.fn(({ top }: { top?: number }) => {
      if (typeof top === "number") {
        metrics.setScrollTop(top);
      }
    });
    transcript.scrollTo = scrollToMock as unknown as typeof transcript.scrollTo;

    const metrics = setScrollMetrics(transcript, {
      clientHeight: 400,
      scrollHeight: 1000,
      scrollTop: 600,
    });

    ask("Stream long reply");
    await act(async () => {
      controlled.pushDelta("Chunk 1");
    });
    await screen.findByText("Chunk 1");
    expect(metrics.getScrollTop()).toBe(1000);
    expect(screen.queryByTestId("temporary-chat-scroll-to-bottom")).toBeNull();

    // User scrolls up by 120px (> 24px threshold).
    metrics.setScrollTop(480);
    fireEvent.scroll(transcript);

    const scrollBtn = screen.getByRole("button", { name: "Scroll to bottom" });
    expect(scrollBtn).toBeVisible();
    expect(scrollBtn).not.toHaveAttribute("data-voice-risk");

    // Incoming tokens while scrolled up must NOT hijack scrollTop.
    metrics.setScrollHeight(1300);
    await act(async () => {
      controlled.pushDelta(" Chunk 2");
    });
    await screen.findByText("Chunk 1 Chunk 2");
    expect(metrics.getScrollTop()).toBe(480);

    // Clicking Scroll to bottom smoothly scrolls to bottom and resumes tracking.
    fireEvent.click(scrollBtn);
    expect(scrollToMock).toHaveBeenCalledWith({
      top: 1300,
      behavior: "smooth",
    });
    expect(screen.queryByTestId("temporary-chat-scroll-to-bottom")).toBeNull();

    metrics.setScrollHeight(1500);
    await act(async () => {
      controlled.pushDone("Chunk 1 Chunk 2 done");
    });
    await screen.findByText("Chunk 1 Chunk 2 done");
    expect(metrics.getScrollTop()).toBe(1500);
  });

  it("honors enter and mod-enter preferences, guards CJK IME Enter/229, and auto-grows textarea capped at 180px", async () => {
    const { open, server } = harness();
    const post = vi.fn(() => done("ok"));
    server.on("POST", path, post);

    open();
    await screen.findByText(/using a local model/);

    const textarea = input();
    let mockScrollHeight = 110;
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get: () => mockScrollHeight,
    });

    // Multi-line draft grows smoothly.
    fireEvent.change(textarea, { target: { value: "line 1\nline 2\nline 3" } });
    expect(textarea.style.height).toBe("110px");
    expect(textarea.style.overflowY).toBe("hidden");

    // Content taller than 180px clamps to 180px and enables vertical scroll.
    mockScrollHeight = 320;
    fireEvent.change(textarea, {
      target: {
        value: "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7",
      },
    });
    expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
    expect(textarea.style.overflowY).toBe("auto");

    // IME composing / keyCode 229 / active composition session must never submit.
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.compositionEnd(textarea);
    expect(post).not.toHaveBeenCalled();

    // Shift+Enter in default "enter" mode inserts newline without sending.
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(post).not.toHaveBeenCalled();

    // Plain Enter in "enter" mode submits and resets textarea height cleanly.
    fireEvent.keyDown(textarea, { key: "Enter" });
    await screen.findByText("ok");
    expect(post).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("");
    expect(textarea.style.height).toBe("");
    expect(textarea.style.overflowY).toBe("hidden");

    // Switch global send shortcut preference to "mod-enter".
    act(() => {
      writeSendShortcutMode("mod-enter");
    });

    fireEvent.change(textarea, { target: { value: "mod-enter message" } });
    // Plain Enter must NOT send in mod-enter mode.
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(post).toHaveBeenCalledTimes(1);

    // Meta+Enter sends.
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    // Ctrl+Enter also sends.
    fireEvent.change(textarea, { target: { value: "ctrl-enter message" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  });

  it("copies assistant replies synchronously inside click, shows Copied feedback, handles rejection safely, and cleans up timer on unmount", async () => {
    const { open, server } = harness();
    server.on("POST", path, () => done("Copyable **markdown** reply"));

    let resolveCopy!: () => void;
    const copySpy = vi
      .spyOn(clipboard, "writeClipboardText")
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveCopy = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("Clipboard denied"));

    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    const view = open();
    await screen.findByText(/using a local model/);
    ask("Give me markdown");
    await screen.findByText("markdown");

    const copyBtn = screen.getByRole("button", { name: "Copy reply" });
    expect(copyBtn).not.toHaveAttribute("data-voice-risk");

    // Synchronous invocation inside onClick before promise settles.
    fireEvent.click(copyBtn);
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(copySpy).toHaveBeenCalledWith("Copyable **markdown** reply");

    await act(async () => {
      resolveCopy();
    });
    expect(
      screen.getByRole("button", { name: "Copied reply" }),
    ).toHaveTextContent("Copied");

    // Unmounting while the Copied reset timer is pending cleans up the timer.
    view.unmount();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // Rejection path shows alert safely without throwing unhandled errors.
    open();
    await screen.findByText(/using a local model/);
    ask("Trigger copy error");
    await screen.findByText("markdown");

    fireEvent.click(screen.getByRole("button", { name: "Copy reply" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not copy",
    );
  });

  it.each(["success", "truncated"])(
    "keeps focus on Cancel when the stream settles with %s",
    async (outcome) => {
      const { open, server } = harness();
      const controlled = createControlledStream();
      const post = vi.fn(() => controlled.response);
      server.on("POST", path, post);
      open();
      await screen.findByText(/using a local model/);
      ask("Question in flight");
      await act(async () => {
        controlled.pushDelta("Partial");
      });
      await screen.findByText("Partial");
      fireEvent.click(clearButton());
      const cancel = screen.getByTestId("temporary-chat-clear-cancel");
      expect(document.activeElement).toBe(cancel);

      await act(async () => {
        if (outcome === "success") controlled.pushDone("Complete");
        else controlled.close();
      });
      if (outcome === "success") await screen.findByText("Complete");
      else
        await waitFor(() => expect(input()).toHaveValue("Question in flight"));

      expect(document.activeElement).toBe(cancel);
      await act(async () => {
        fireEvent.keyDown(input(), { key: "Enter" });
      });
      expect(post).toHaveBeenCalledTimes(1);
      fireEvent.click(cancel);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      if (outcome === "truncated") expect(sendButton()).toBeEnabled();
      await waitFor(() =>
        expect(outcome === "truncated" ? input() : clearButton()).toHaveFocus(),
      );
    },
  );

  it("disables Clear when empty and guards non-empty Clear with an accessible alertdialog", async () => {
    const { open, server } = harness();
    server.on("POST", path, () => done("Reply to keep or clear"));

    open();
    await screen.findByText(/using a local model/);

    // Empty session disables top Clear button.
    expect(clearButton()).toBeDisabled();
    expect(clearButton()).toHaveAttribute("data-voice-risk", "never");

    ask("Hello temporary");
    await screen.findByText("Reply to keep or clear");
    expect(clearButton()).toBeEnabled();

    // Open confirmation dialog.
    clearButton().focus();
    fireEvent.click(clearButton());

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const cancelBtn = within(dialog).getByTestId("temporary-chat-clear-cancel");
    const confirmBtn = within(dialog).getByTestId(
      "temporary-chat-clear-confirm",
    );

    // Default initial focus lands on safe Cancel button; voice markers are exact.
    expect(document.activeElement).toBe(cancelBtn);
    expect(cancelBtn).toHaveAttribute("data-voice-close", "");
    expect(cancelBtn).not.toHaveAttribute("data-voice-risk");
    expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");

    // Tab / Shift+Tab focus trap including dialog root container.
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(cancelBtn);
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(cancelBtn);
    dialog.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);

    // Escape respects IME / keyCode 229 and yields to a stacked top-most modal.
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    const stackedModal = document.createElement("div");
    stackedModal.setAttribute("role", "dialog");
    stackedModal.setAttribute("aria-modal", "true");
    document.body.append(stackedModal);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    stackedModal.remove();

    // Escape closes when top-most and restores focus to Clear button via queueMicrotask.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(clearButton());
    expect(screen.getByText("Reply to keep or clear")).toBeVisible();

    // Confirming clears all in-memory messages and disables Clear again.
    fireEvent.click(clearButton());
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByTestId(
        "temporary-chat-clear-confirm",
      ),
    );
    expect(screen.queryByText("Reply to keep or clear")).toBeNull();
    await screen.findByText(/using a local model/);
    expect(clearButton()).toBeDisabled();
  });
});
