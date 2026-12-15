import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHerdrCoreClient } from "./api";
import { TerminalLightView } from "./terminal-light-view";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "./terminal-test-fixtures";
import type { HerdrCoreConversation, HerdrCoreTerminal } from "./types";
import { reportsCodingAssistant } from "./tree";

afterEach(cleanup);

const conversation: HerdrCoreConversation = {
  agent: "codex",
  entries: [
    { id: "a", kind: "user", text: "Show changes" },
    {
      id: "b",
      kind: "tool",
      name: "read_file",
      text: "app.ts",
      result: "first line",
    },
    {
      id: "c",
      kind: "assistant",
      text: "Updated.\n```ts\nprint(1)\n```\n```diff\n-old\n+new\n```",
    },
    { id: "d", kind: "diff", name: "entry.ts", text: "-bad\n+good" },
    { id: "e", kind: "code", text: "<script>display()</script>" },
  ],
};
function mount(kind = "permission", write = true) {
  const terminal = sampleTerminal({
    address: "t4",
    pid: 182,
    turn: 3,
    status_ms: 9000,
    status: { state: "blocked", kind, app: "Codex", msg: "Continue?" },
  });
  const client = createMockClient({
    getTerminal: vi.fn(async () => ({ terminal })),
    readTerminal: vi.fn(async () => ({
      conversation,
      text: "screen output",
      complete: false,
      why: "blocked",
    })),
  });
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const onToggleWrite = vi.fn();
  const onRefreshList = vi.fn();
  const view = (term: HerdrCoreTerminal, canWrite: boolean) => (
    <QueryClientProvider client={query}>
      <TerminalLightView
        terminal={term}
        client={client}
        canWrite={canWrite}
        onRefreshList={onRefreshList}
        onToggleWrite={onToggleWrite}
      />
    </QueryClientProvider>
  );
  const result = render(view(terminal, write));
  return {
    client,
    terminal,
    onToggleWrite,
    onRefreshList,
    unmount: result.unmount,
    rerender: (term = terminal, writable = write) =>
      result.rerender(view(term, writable)),
  };
}

describe("terminal coding assistant conversations", () => {
  it("recognizes the running launcher before the first status without relying on a pane title", () => {
    const terminal = sampleTerminal({
      address: "t2",
      pid: 123,
      name: "Claude Code",
      argv: [
        "sh",
        "-c",
        "claude --session-id 1c53c11d-af66-4edb-9293-01f40dc8f341",
      ],
      foreground: { pid: 123, name: "2.1.347" },
    });
    expect(reportsCodingAssistant(terminal)).toBe(true);
    expect(
      reportsCodingAssistant({
        ...terminal,
        foreground: { pid: 222, name: "zsh" },
      }),
    ).toBe(false);
    expect(
      reportsCodingAssistant({
        ...terminal,
        foreground: { pid: 222, name: "codex" },
      }),
    ).toBe(true);
  });
  it("shows only projected content, formats cards and preserves open tools during refresh", async () => {
    const { client, rerender } = mount();
    const list = await screen.findByRole("list", { name: "Conversation" });
    expect(list).toHaveTextContent("Show changes");
    expect(list).not.toHaveTextContent("screen output");
    expect(client.readTerminal).toHaveBeenCalledWith(
      "t4",
      120,
      expect.any(AbortSignal),
      1000,
    );
    expect(list.querySelectorAll("figure")).toHaveLength(4);
    expect(list.querySelector("script")).toBeNull();
    expect(list).toHaveTextContent("<script>display()</script>");
    const summary = screen.getByText("read_file");
    fireEvent.click(summary);
    expect(summary.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("first line")).toBeVisible();
    rerender();
    expect(client.readTerminal).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(client.readTerminal).toHaveBeenCalledTimes(2));
    expect(summary.closest("details")).toHaveAttribute("open");
    expect(screen.getByText(/stay out of Room Chat/)).toBeVisible();
  });
  it.each(["enter", "esc"])(
    "delivers %s once to the current blocked turn without a bypass",
    async (choice) => {
      const { client } = mount();
      const action = await screen.findByRole("button", {
        name: choice === "enter" ? "Confirm selection" : "Cancel",
      });
      expect(screen.queryByText("Bypass turn check")).toBeNull();
      act(() => {
        action.click();
        action.click();
      });
      await waitFor(() => expect(client.sendKeys).toHaveBeenCalledTimes(1));
      expect(client.sendKeys).toHaveBeenCalledWith({
        address: "t4",
        keys: [choice],
        blocked: { turn: 3, status_ms: 9000, created_ms: 1000 },
      });
      expect(client.sendPrompt).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Confirm selection" }),
        ).toBeNull(),
      );
    },
  );
  it("rechecks the prompt even if the turn did not change", async () => {
    const { client, terminal, onRefreshList } = mount();
    vi.mocked(client.getTerminal).mockResolvedValue({
      terminal: { ...terminal, status_ms: 9001 },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Confirm selection" }),
    );
    expect(await screen.findByText(/already moved on/)).toBeVisible();
    expect(onRefreshList).toHaveBeenCalled();
    expect(client.sendKeys).not.toHaveBeenCalled();
  });
  it("cancels a pending answer if write access is released", async () => {
    const { client, rerender, terminal } = mount();
    const request = deferred<{ terminal: HerdrCoreTerminal }>();
    vi.mocked(client.getTerminal).mockReturnValue(request.promise);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    rerender(terminal, false);
    await act(async () => request.resolve({ terminal }));
    expect(client.sendKeys).not.toHaveBeenCalled();
  });
  it("offers a focused free-form reply for questions, without guessing choices from prose", async () => {
    const { client } = mount("question");
    fireEvent.click(
      await screen.findByRole("button", { name: "Write an answer" }),
    );
    expect(
      screen.getByRole("button", { name: "Confirm selection" }),
    ).toBeVisible();
    const input = screen.getByRole("textbox");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Use the first one" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() =>
      expect(client.sendPrompt).toHaveBeenCalledWith({
        address: "t4",
        text: "Use the first one",
        if: "blocked",
        turn: 3,
      }),
    );
  });
  it("leaves observe and sign-in prompts free of approval actions", async () => {
    const { terminal, rerender, onToggleWrite } = mount("permission", false);
    await screen.findByRole("list");
    expect(
      screen.queryByRole("button", { name: "Confirm selection" }),
    ).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    expect(onToggleWrite).toHaveBeenCalledWith(true);
    rerender({ ...terminal, status: { state: "blocked", kind: "auth" } }, true);
    expect(
      screen.queryByRole("button", { name: "Confirm selection" }),
    ).toBeNull();
    expect(screen.getByText("Sign-in required")).toBeVisible();
  });
  it("returns to the plain transcript if the next snapshot has no conversation", async () => {
    const { client } = mount();
    await screen.findByRole("list");
    vi.mocked(client.readTerminal).mockResolvedValue({
      text: "regular output",
      complete: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("regular output")).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });
  it("opts in by terminal creation time and leaves legacy callers unchanged", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ text: "ok", complete: true })),
    );
    const client = createHerdrCoreClient({
      computerId: "demo",
      baseOrigin: "https://example.test",
      fetchImpl,
    });
    await client.readTerminal("t1", 60, undefined, 123);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      expect.stringContaining("conversation_for=123"),
      expect.anything(),
    );
    await client.readTerminal("t1");
    expect(fetchImpl).toHaveBeenLastCalledWith(
      expect.not.stringContaining("conversation_for"),
      expect.anything(),
    );
  });
});
