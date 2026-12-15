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

import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";

import { createHerdrCoreClient, HerdrCoreApiError } from "./api";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { TerminalConversation } from "./terminal-conversation";
import { TerminalLightView } from "./terminal-light-view";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "./terminal-test-fixtures";
import type { HerdrCoreConversation, HerdrCoreTerminal } from "./types";
import { reportsCodingAssistant } from "./tree";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetLanguageForTest();
});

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
  it("uses the relay hint or the OSC app without requiring process arguments", () => {
    const terminal = sampleTerminal({ address: "t3", argv: undefined });
    expect(reportsCodingAssistant(terminal)).toBe(false);
    expect(
      reportsCodingAssistant({ ...terminal, coding_assistant: true }),
    ).toBe(true);
    expect(
      reportsCodingAssistant({
        ...terminal,
        coding_assistant: false,
        status: { app: "Claude Code" },
      }),
    ).toBe(true);
    expect(
      reportsCodingAssistant({
        ...terminal,
        foreground: { name: "Claude.EXE" },
      }),
    ).toBe(true);
  });

  it("skips conversation lookups for a known shell and resumes on assistant status", async () => {
    const { client, rerender, terminal } = mount();
    await screen.findByRole("list");
    vi.mocked(client.readTerminal).mockResolvedValue({
      text: "shell",
      complete: true,
    });
    const shell = { ...terminal, coding_assistant: false, status: null };
    rerender(shell);
    await screen.findByText("shell");
    expect(client.readTerminal).toHaveBeenLastCalledWith(
      "t4",
      120,
      expect.any(AbortSignal),
      undefined,
    );
    rerender({ ...shell, status: { app: "pi", state: "working" } });
    await waitFor(() =>
      expect(client.readTerminal).toHaveBeenLastCalledWith(
        "t4",
        120,
        expect.any(AbortSignal),
        1000,
      ),
    );
  });

  it("spaces out Codex background probes while keeping manual refresh immediate", async () => {
    const { client, rerender, terminal } = mount();
    await screen.findByRole("list");
    vi.useFakeTimers();
    const working = { ...terminal, status: { app: "Codex", state: "working" } };
    rerender(working);
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    expect(client.readTerminal).toHaveBeenCalledTimes(1);
    rerender(working);
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    expect(client.readTerminal).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(client.readTerminal).toHaveBeenCalledTimes(3);
  });

  it("localizes common tools, preserves unknown names and labels shortened cards and output", async () => {
    await setLanguage("zh-CN");
    const names = [
      "MultiEdit",
      "edit",
      "exec_command",
      "apply_patch",
      "write",
      "read",
      "write_stdin",
      "custom_tool",
    ];
    render(
      <TerminalConversation
        conversation={{
          agent: "pi",
          entries: [
            ...names.map((name) => ({
              id: name,
              kind: "tool" as const,
              name,
              text: "file",
              truncated: name === "read",
            })),
            {
              id: "diff",
              kind: "diff",
              name: "a.ts",
              text: "-old\n+new\n-old2\n+new2",
              truncated: true,
            },
            { id: "answer", kind: "assistant", text: "tail", truncated: true },
          ],
        }}
      />,
    );
    const list = screen.getByRole("list");
    expect(list).not.toHaveTextContent("MultiEdit");
    expect(list).not.toHaveTextContent("exec_command");
    expect(list).toHaveTextContent("custom_tool");
    expect(list.querySelectorAll("figure code span")).toHaveLength(4);
    expect(list.querySelector("figcaption")).toHaveTextContent("a.ts");
    expect(list.querySelectorAll("summary")).toHaveLength(names.length);
    for (const name of names.slice(0, -1))
      expect(list).not.toHaveTextContent(name);
    const { t } = getTranslation();
    expect(screen.getAllByText(t(m.conversationTruncated))).toHaveLength(3);
    expect(screen.getAllByText(t(m.conversationToolEdit))).toHaveLength(2);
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
    const summary = screen.getByText("Read file");
    fireEvent.click(summary);
    expect(summary.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("first line")).toBeVisible();
    rerender();
    expect(client.readTerminal).toHaveBeenCalledTimes(1);
    vi.mocked(client.readTerminal).mockResolvedValue({
      text: "changed",
      complete: true,
      conversation: {
        ...conversation,
        entries: conversation.entries
          .slice(1)
          .map((entry) =>
            entry.id === "b" ? { ...entry, result: "new output" } : entry,
          ),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("new output")).toBeVisible();
    expect(screen.getByText("Read file")).toBe(summary);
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
      expect(action).toHaveAttribute("data-voice-risk", "never");
      vi.useFakeTimers();
      await act(async () => {
        action.click();
        action.click();
      });
      expect(client.sendKeys).toHaveBeenCalledTimes(1);
      expect(client.sendKeys).toHaveBeenCalledWith({
        address: "t4",
        keys: [choice],
        blocked: { turn: 3, status_ms: 9000, created_ms: 1000 },
      });
      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(action).toBeDisabled();
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(action).toBeEnabled();
      expect(screen.getByRole("textbox")).toBeEnabled();
      await act(async () => action.click());
      expect(client.sendKeys).toHaveBeenCalledTimes(2);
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
    const { client, rerender, terminal, onRefreshList } = mount();
    const request = deferred<{ terminal: HerdrCoreTerminal }>();
    vi.mocked(client.getTerminal).mockReturnValue(request.promise);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    rerender(terminal, false);
    await act(async () => request.resolve({ terminal }));
    expect(client.sendKeys).not.toHaveBeenCalled();
    expect(screen.getByTestId("herdr-action-feedback")).toHaveTextContent(
      /already moved on/,
    );
    expect(onRefreshList).toHaveBeenCalledOnce();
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
        blocked: { turn: 3, status_ms: 9000, created_ms: 1000 },
        if: "blocked",
        turn: 3,
      }),
    );
  });
  it.each([null, 0])(
    "never sends an unguarded assistant answer when status_ms is %s",
    async (stamp) => {
      const { client, terminal, rerender } = mount("question");
      await screen.findByRole("list");
      const missing = { ...terminal, status_ms: stamp };
      rerender(missing);
      vi.mocked(client.getTerminal).mockResolvedValue({ terminal: missing });
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "No" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      expect(
        await screen.findByText(/Cannot verify this prompt/),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm selection" }),
      );
      expect(
        await screen.findByText(/Cannot verify this prompt/),
      ).toBeVisible();
      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(client.sendKeys).not.toHaveBeenCalled();
    },
  );

  it.each(["aborted", "replaced", "conflict"])(
    "keeps an unsent answer and refreshes on %s",
    async (failure) => {
      const { client, terminal, onRefreshList, rerender } = mount("question");
      await screen.findByRole("list");
      if (failure === "aborted") {
        vi.mocked(client.getTerminal).mockImplementationOnce(
          (_address, signal) =>
            new Promise((_resolve, reject) =>
              signal?.addEventListener("abort", () =>
                reject(new DOMException("Stopped", "AbortError")),
              ),
            ),
        );
      } else if (failure === "replaced") {
        vi.mocked(client.getTerminal).mockResolvedValueOnce({
          terminal: { ...terminal, status_ms: 9001 },
        });
      } else {
        vi.mocked(client.sendPrompt).mockRejectedValueOnce(
          new HerdrCoreApiError({
            status: 409,
            kind: "conflict",
            message: "prompt changed",
          }),
        );
      }
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Keep my answer" } });
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      if (failure === "aborted") rerender({ ...terminal, status_ms: 9001 });
      expect(await screen.findByText(/already moved on/)).toBeVisible();
      expect(screen.getByTestId("herdr-action-feedback")).toHaveAttribute(
        "role",
        "status",
      );
      expect(input).toHaveValue("Keep my answer");
      expect(onRefreshList).toHaveBeenCalledOnce();
      expect(client.sendPrompt).toHaveBeenCalledTimes(
        failure === "conflict" ? 1 : 0,
      );
    },
  );

  it.each([true, false])(
    "shows the full scrollable screen in the prompt preview (conversation=%s)",
    async (structured) => {
      const { client } = mount("question");
      await screen.findByRole("list");
      vi.mocked(client.readTerminal).mockResolvedValue({
        text: "First choice\n" + "Line\n".repeat(70) + "Last choice",
        complete: true,
        conversation: structured ? conversation : undefined,
      });
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      const summary = screen.getByText("View prompt and choices");
      fireEvent.click(summary);
      const preview = summary.closest("details")!;
      await waitFor(() => expect(preview).toHaveTextContent("First choice"));
      expect(preview).toHaveTextContent("Last choice");
    },
  );

  it("forwards the full text guard over the TeamHub transport", async () => {
    const post = vi.fn(async () => ({ data: { status: "ok" } }));
    const client = createHerdrCoreClient({
      computerId: "demo",
      teamHubApi: { POST: post } as never,
    });
    const request = {
      address: "t4",
      text: "yes",
      if: "blocked" as const,
      turn: 3,
      blocked: { turn: 3, status_ms: 9000, created_ms: 1000 },
    };
    await client.sendPrompt(request);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/terminal/send",
      expect.objectContaining({ body: expect.objectContaining(request) }),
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
    await waitFor(() =>
      expect(screen.getByTestId("herdr-transcript")).toHaveTextContent(
        "regular output",
      ),
    );
    expect(screen.getByTestId("herdr-transcript")).toBeVisible();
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
