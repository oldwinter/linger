import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { BlockQuoteSource, MessageMarkdown } from "../message-markdown";
import {
  clearCodeWrapPreference,
  CODE_WRAP_STORAGE_KEY,
  hasCodeWrapPreference,
  readCodeWrapPreference,
  subscribeCodeWrapPreference,
  writeCodeWrapPreference,
} from "./code-wrap-preference";
import * as tableClipboard from "./table-clipboard";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearCodeWrapPreference();
  window.localStorage.clear();
});

const ALIGNED_TABLE_MD = [
  "| Service | Status | Latency |",
  "| :--- | :---: | ---: |",
  "| Gateway | Ready | `18 ms` |",
].join("\n");

describe("Rich-text chat table copy & alignment", () => {
  it("copies rendered formulas as TeX once in both clipboard formats", async () => {
    const formulas = "$x^2 < 5$ and $\\frac{1}{2}$";
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={`| Formula |\n| --- |\n| ${formulas} |`}
      />,
    );
    await waitFor(() =>
      expect(container.querySelectorAll(".katex")).toHaveLength(2),
    );
    const table = screen.getByRole<HTMLTableElement>("table");
    const { html, tsv } = tableClipboard.serializeTableElement(table);
    expect(tsv).toBe(`Formula\n${formulas}`);
    expect(html).toContain(">$x^2 &lt; 5$ and $\\frac{1}{2}$</td>");
  });

  it("forwards whitelisted remark-gfm textAlign onto th and td", () => {
    render(<MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />);

    expect(
      screen.getByRole("columnheader", { name: "Service" }).style.textAlign,
    ).toBe("left");
    expect(
      screen.getByRole("columnheader", { name: "Status" }).style.textAlign,
    ).toBe("center");
    expect(
      screen.getByRole("columnheader", { name: "Latency" }).style.textAlign,
    ).toBe("right");

    expect(screen.getByRole("cell", { name: "Gateway" }).style.textAlign).toBe(
      "left",
    );
    expect(screen.getByRole("cell", { name: "Ready" }).style.textAlign).toBe(
      "center",
    );
    expect(screen.getByRole("cell", { name: "18 ms" }).style.textAlign).toBe(
      "right",
    );
  });

  it("copies rich HTML + TSV on click, shows 1.5s copied feedback, cleans up timer on unmount, and omits data-voice-risk", async () => {
    vi.useFakeTimers();
    const copySpy = vi
      .spyOn(tableClipboard, "copyTableElementToClipboard")
      .mockResolvedValue({
        html: "<table></table>",
        mode: "rich",
        tsv: "Service\tStatus\tLatency",
      });

    const { unmount } = render(
      <MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />,
    );

    const button = screen.getByRole("button", {
      name: "Copy table as rich text",
    });
    expect(button).not.toHaveAttribute("data-voice-risk");
    expect(button).toHaveTextContent("Copy table");

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(copySpy.mock.calls[0]?.[0]).toBeInstanceOf(HTMLTableElement);
    expect(button).toHaveAttribute("data-copied", "true");
    expect(button).toHaveAccessibleName("Table copied");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(button).not.toHaveAttribute("data-copied");
    expect(button).toHaveAccessibleName("Copy table as rich text");

    // Re-trigger copy and unmount before timer fires to ensure clean timer teardown.
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
      await Promise.resolve();
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
  });

  it("reports copy failure via role=alert and allows retry", async () => {
    const copySpy = vi
      .spyOn(tableClipboard, "copyTableElementToClipboard")
      .mockRejectedValueOnce(new Error("blocked"))
      .mockResolvedValueOnce({
        html: "<table></table>",
        mode: "plain",
        tsv: "ok",
      });

    render(<MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />);
    const button = screen.getByRole("button", {
      name: "Copy table as rich text",
    });

    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not copy table",
    );

    fireEvent.click(button);
    await waitFor(() => {
      expect(button).toHaveAttribute("data-copied", "true");
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(copySpy).toHaveBeenCalledTimes(2);
  });

  it("offsets the table copy toolbar beside BlockQuoteButton when table quoting is active", () => {
    const message: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: "tenant-a",
      },
      created_at: "2026-12-25T00:00:00Z",
      id: "msg-1",
      message_kind: "conversation",
      raw_message: ALIGNED_TABLE_MD,
      room_id: "room-a",
      segments: [{ content: ALIGNED_TABLE_MD, type: "text" }],
      tenant_id: "tenant-a",
    };

    const { container } = render(
      <BlockQuoteSource.Provider
        value={{ body: ALIGNED_TABLE_MD, message, stage: vi.fn() }}
      >
        <MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />
      </BlockQuoteSource.Provider>,
    );

    expect(
      screen.getByRole("button", { name: "Quote this table" }),
    ).toBeInTheDocument();
    const toolbar = container.querySelector('[data-table-copy-toolbar="true"]');
    expect(toolbar).toHaveAttribute("data-has-quote-action", "true");
    expect(
      container.querySelector(".tiptap-table-scroll-viewport"),
    ).toHaveClass("col-span-full");
  });

  it("invokes navigator.clipboard.write and LAN HTTP execCommand fallback synchronously inside onClick", () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalClipboardItem = Object.getOwnPropertyDescriptor(
      globalThis,
      "ClipboardItem",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );

    class FakeClipboardItem {
      constructor(public readonly payloads: Record<string, Blob>) {}
    }

    try {
      const writeSpy = vi.fn(() => Promise.resolve());
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: FakeClipboardItem,
        writable: true,
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { write: writeSpy },
        writable: true,
      });

      const { unmount } = render(
        <MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />,
      );
      const button = screen.getByRole("button", {
        name: "Copy table as rich text",
      });

      // Must fire synchronously inside click before any microtask/await.
      fireEvent.click(button);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      unmount();

      // LAN HTTP non-secure context: navigator.clipboard is undefined, so
      // document.execCommand("copy") must run synchronously inside onClick.
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
        writable: true,
      });
      const execCopy = vi.fn(() => true);
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execCopy,
      });

      render(<MessageMarkdown authorKind="agent" body={ALIGNED_TABLE_MD} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Copy table as rich text" }),
      );
      expect(execCopy).toHaveBeenCalledWith("copy");
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalClipboardItem) {
        Object.defineProperty(
          globalThis,
          "ClipboardItem",
          originalClipboardItem,
        );
      } else {
        delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
      }
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });
});

describe("Long code block word-wrap toggle & preference store", () => {
  it("reads global lingerx.chat-ux.code-wrap.v1 via useSyncExternalStore and updates across subscribers", () => {
    const listener = vi.fn();
    const stop = subscribeCodeWrapPreference(listener);
    try {
      const { container } = render(
        <MessageMarkdown
          authorKind="agent"
          body={
            "```ts\nconst longLine = 1;\n```\n\n```ts\nconst secondLine = 2;\n```"
          }
        />,
      );

      const pres = [...container.querySelectorAll("pre")];
      expect(pres).toHaveLength(2);
      expect(pres[0]).toHaveAttribute("data-code-wrap", "false");
      expect(pres[1]).toHaveAttribute("data-code-wrap", "false");

      act(() => {
        writeCodeWrapPreference(true);
      });
      expect(window.localStorage.getItem(CODE_WRAP_STORAGE_KEY)).toBe("true");
      expect(hasCodeWrapPreference()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(pres[0]).toHaveAttribute("data-code-wrap", "true");
      expect(pres[1]).toHaveAttribute("data-code-wrap", "true");

      act(() => {
        clearCodeWrapPreference();
      });
      expect(window.localStorage.getItem(CODE_WRAP_STORAGE_KEY)).toBeNull();
      expect(hasCodeWrapPreference()).toBe(false);
      expect(pres[0]).toHaveAttribute("data-code-wrap", "false");
      expect(pres[1]).toHaveAttribute("data-code-wrap", "false");
    } finally {
      stop();
    }
  });

  it("survives localStorage SecurityError in memory without dropping consecutive toggles", () => {
    const securityError = new DOMException("Storage blocked", "SecurityError");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw securityError;
    });

    const listener = vi.fn();
    const stop = subscribeCodeWrapPreference(listener);
    try {
      const { container } = render(
        <MessageMarkdown
          authorKind="agent"
          body={"```ts\nconst value = 42;\n```"}
        />,
      );

      const toggle = screen.getByRole("button", {
        name: "Wrap long code lines",
      });
      const pre = container.querySelector("pre")!;
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(toggle).not.toHaveAttribute("data-voice-risk");
      expect(pre).toHaveAttribute("data-code-wrap", "false");

      fireEvent.click(toggle);
      expect(readCodeWrapPreference()).toBe(true);
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(toggle).toHaveAccessibleName("Scroll code horizontally");
      expect(pre).toHaveAttribute("data-code-wrap", "true");

      fireEvent.click(toggle);
      expect(readCodeWrapPreference()).toBe(false);
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(pre).toHaveAttribute("data-code-wrap", "false");

      fireEvent.click(toggle);
      expect(readCodeWrapPreference()).toBe(true);
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(pre).toHaveAttribute("data-code-wrap", "true");
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      stop();
    }
  });

  it("survives setItem-only SecurityError when getItem still returns null", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "SecurityError");
    });

    writeCodeWrapPreference(true);
    expect(readCodeWrapPreference()).toBe(true);
    expect(hasCodeWrapPreference()).toBe(true);

    writeCodeWrapPreference(false);
    expect(readCodeWrapPreference()).toBe(false);
  });

  it("keeps cleared state in memory when removeItem throws on read-only storage", () => {
    window.localStorage.setItem(CODE_WRAP_STORAGE_KEY, "true");
    expect(readCodeWrapPreference()).toBe(true);

    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Read-only storage", "SecurityError");
    });

    clearCodeWrapPreference();
    expect(readCodeWrapPreference()).toBe(false);
    expect(hasCodeWrapPreference()).toBe(false);
  });

  it("supports per-block override while honoring global default and resets on clear", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"```ts\nconst a = 1;\n```\n\n```ts\nconst b = 2;\n```"}
      />,
    );

    const buttons = screen.getAllByRole("button", {
      name: "Wrap long code lines",
    });
    const pres = [...container.querySelectorAll("pre")];
    expect(buttons).toHaveLength(2);

    // Toggle block 0 -> wraps and sets global preference to true
    fireEvent.click(buttons[0]!);
    expect(pres[0]).toHaveAttribute("data-code-wrap", "true");
    expect(pres[1]).toHaveAttribute("data-code-wrap", "true");

    // Toggle block 1 -> unwraps ONLY block 1; block 0 preserves its explicit override
    fireEvent.click(buttons[1]!);
    expect(pres[0]).toHaveAttribute("data-code-wrap", "true");
    expect(pres[1]).toHaveAttribute("data-code-wrap", "false");

    // Clearing browser preferences resets overridden blocks back to default
    act(() => {
      clearCodeWrapPreference();
    });
    expect(pres[0]).toHaveAttribute("data-code-wrap", "false");
    expect(pres[1]).toHaveAttribute("data-code-wrap", "false");
  });

  it("skips the wrap toggle on Mermaid code blocks", () => {
    render(
      <MessageMarkdown
        authorKind="agent"
        body={"```mermaid\nflowchart LR\n  A --> B\n```"}
      />,
    );

    expect(
      screen.queryByRole("button", {
        name: /Wrap long code lines|Scroll code horizontally/i,
      }),
    ).toBeNull();
  });

  it("preserves syntax highlighting and long-block collapse across wrap toggles", async () => {
    const lines = Array.from(
      { length: 28 },
      (_, idx) => `const item_${idx + 1}: number = ${idx + 1};`,
    ).join("\n");

    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={`\`\`\`ts\n${lines}\n\`\`\``}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelector(".chat-code-tok-keyword"),
      ).toHaveTextContent("const");
    });

    const toggle = screen.getByRole("button", { name: "Wrap long code lines" });
    const expand = screen.getByRole("button", { name: "Expand" });
    const pre = container.querySelector("pre")!;
    const code = container.querySelector("code")!;

    expect(container.querySelector(".message-code-meta")).toHaveClass(
      "overflow-hidden",
      "whitespace-nowrap",
    );
    expect(toggle).toHaveTextContent("Wrap");
    expect(toggle).toHaveAttribute("title", "Wrap long code lines");
    expect(toggle.querySelector("span")).toHaveClass("max-[420px]:sr-only");

    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(code).not.toHaveTextContent("item_28");

    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("No wrap");
    expect(toggle).toHaveAttribute("title", "Scroll code horizontally");
    expect(toggle).not.toHaveClass("text-app-ink");
    expect(pre).toHaveAttribute("data-code-wrap", "true");
    expect(pre).toHaveClass("whitespace-pre-wrap", "break-words");
    expect(code).toHaveAttribute("data-code-wrap", "true");
    expect(container.querySelector(".chat-code-tok-keyword")).toHaveTextContent(
      "const",
    );
    expect(expand).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(expand);
    await waitFor(() => {
      expect(code).toHaveTextContent("item_28");
    });
    expect(pre).toHaveAttribute("data-code-wrap", "true");
  });
});
