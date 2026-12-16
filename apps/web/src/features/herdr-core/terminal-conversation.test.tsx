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
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import { TerminalConversation } from "./terminal-conversation";
import { TerminalLightView } from "./terminal-light-view";
import {
  createMockClient,
  deferred,
  sampleTerminal,
} from "./terminal-test-fixtures";
import type { HerdrCoreConversation, HerdrCoreTerminal } from "./types";
import { reportsCodingAssistant, supportsConversationView } from "./tree";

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

  it("excludes remote machine/id coding assistants from conversation view support (#1627)", () => {
    const localCodex = sampleTerminal({
      address: "t-local",
      argv: ["codex"],
      status: { app: "codex" },
    });
    const remoteCodex = sampleTerminal({
      address: "vps/t-remote",
      argv: ["codex"],
      status: { app: "codex" },
    });
    const localShell = sampleTerminal({
      address: "t-shell",
      argv: ["zsh"],
      coding_assistant: false,
      status: null,
    });
    expect(supportsConversationView(localCodex)).toBe(true);
    expect(supportsConversationView(remoteCodex)).toBe(false);
    expect(supportsConversationView(localShell)).toBe(false);
    expect(supportsConversationView(undefined)).toBe(false);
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

  describe("#1626 malformed Go JSON conversation payloads", () => {
    it("renders safely when entries contains null, text is null/non-string, or tool.name is numeric", () => {
      const malformed = {
        agent: "claude",
        entries: [
          null,
          { id: "a1", kind: "assistant", text: null },
          { id: "u1", kind: "user", text: 42 },
          { id: "d1", kind: "diff", name: 99, text: null },
          { id: "c1", kind: "code", name: null, text: undefined },
          { id: "t1", kind: "tool", name: 123, text: "ls -la", result: null },
          { id: "t2", kind: "tool", name: { bad: true }, text: null },
          { id: "ok", kind: "assistant", text: "Still rendered cleanly" },
        ],
      } as unknown as HerdrCoreConversation;

      expect(() =>
        render(<TerminalConversation conversation={malformed} />),
      ).not.toThrow();

      const list = screen.getByRole("list", { name: "Conversation" });
      expect(list.querySelectorAll("li")).toHaveLength(7);
      expect(list).toHaveTextContent("Still rendered cleanly");
      expect(list).toHaveTextContent("ls -la");
    });

    it("renders an empty conversation safely when entries is [null]", () => {
      const onlyNull = {
        agent: "claude",
        entries: [null],
      } as unknown as HerdrCoreConversation;

      expect(() =>
        render(<TerminalConversation conversation={onlyNull} />),
      ).not.toThrow();

      expect(screen.getByRole("list").querySelectorAll("li")).toHaveLength(0);
    });
  });

  describe("#1627 conversation view stability, layout, forward enums, and keyboard a11y", () => {
    it("pauses auto-polling on HTTP 429 and resumes after manual retry succeeds", async () => {
      vi.useFakeTimers();
      const terminal = sampleTerminal({
        address: "t4",
        pid: 182,
        turn: 3,
        status: { state: "working", app: "Claude Code" },
      });
      const readTerminal = vi
        .fn()
        .mockRejectedValueOnce(
          new HerdrCoreApiError({
            status: 429,
            kind: "error",
            message: "Too Many Requests",
          }),
        )
        .mockResolvedValue({
          conversation,
          text: "recovered",
          complete: true,
        });
      const client = createMockClient({ readTerminal });
      const query = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      render(
        <QueryClientProvider client={query}>
          <TerminalLightView
            canWrite={false}
            client={client}
            onRefreshList={vi.fn()}
            onToggleWrite={vi.fn()}
            terminal={terminal}
          />
        </QueryClientProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(readTerminal).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("herdr-transcript-error")).toHaveTextContent(
        "Too Many Requests",
      );

      // Advance well past multiple 2.5s intervals: 429 must not trigger polling storm.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(readTerminal).toHaveBeenCalledTimes(1);

      // Manual retry works immediately and resumes live polling once healthy.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(readTerminal).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("list", { name: "Conversation" })).toBeVisible();
    });

    it("surfaces localized stale conflict instead of raw JS TypeError when getTerminal returns { terminal: null }", async () => {
      const { client, onRefreshList } = mount("question");
      await screen.findByRole("list");
      vi.mocked(client.getTerminal).mockResolvedValueOnce({
        terminal: null as unknown as HerdrCoreTerminal,
      });

      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "Keep draft on null" } });
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));

      const feedback = await screen.findByTestId("herdr-action-feedback");
      expect(feedback).toHaveAttribute("role", "status");
      expect(feedback).toHaveTextContent(/already moved on/);
      expect(feedback.textContent).not.toMatch(
        /Cannot read properties|TypeError/,
      );
      expect(input).toHaveValue("Keep draft on null");
      expect(onRefreshList).toHaveBeenCalledOnce();
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("labels remote coding assistants as Light/Live PTY in workbench and preserves Conversation mode on empty Take Over", async () => {
      const remoteAssistant = sampleTerminal({
        address: "vps/t-remote",
        name: "remote-claude",
        coding_assistant: true,
        status: { state: "working", app: "Claude Code" },
      });
      const localAssistant = sampleTerminal({
        address: "t-local",
        name: "local-claude",
        coding_assistant: true,
        status: { state: "working", app: "Claude Code" },
      });
      const workbenchClient = createMockClient({
        listTerminals: vi.fn(async () => ({
          terminals: [remoteAssistant, localAssistant],
          machines: [{ name: "vps", online: true, connected: true }],
        })),
        readTerminal: vi.fn(async () => ({
          text: "raw pty output",
          complete: true,
        })),
      });
      const query = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      render(
        <QueryClientProvider client={query}>
          <HerdrCoreWorkbench
            client={workbenchClient}
            computerId="comp-1"
            initialAddress="vps/t-remote"
          />
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("button", { name: "Light" }),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "Conversation" })).toBeNull();
      expect(screen.getByRole("button", { name: "Live PTY" })).toBeVisible();

      cleanup();

      // Empty conversation on a coding assistant keeps Conversation mode on Take Over.
      const onToggleWriteAssistant = vi.fn();
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: 0 } },
            })
          }
        >
          <TerminalLightView
            canWrite={false}
            client={createMockClient({
              readTerminal: vi.fn(async () => ({
                text: "starting up...",
                complete: true,
              })),
            })}
            onRefreshList={vi.fn()}
            onToggleWrite={onToggleWriteAssistant}
            terminal={localAssistant}
          />
        </QueryClientProvider>,
      );
      await screen.findByText("starting up...");
      fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
      expect(onToggleWriteAssistant).toHaveBeenCalledWith(true);

      cleanup();

      // Plain shell still switches back to terminal on Take Over.
      const onToggleWriteShell = vi.fn();
      const plainShell = sampleTerminal({
        address: "t-shell",
        name: "zsh",
        coding_assistant: false,
      });
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false, gcTime: 0 } },
            })
          }
        >
          <TerminalLightView
            canWrite={false}
            client={createMockClient({
              readTerminal: vi.fn(async () => ({
                text: "$ echo ok",
                complete: true,
              })),
            })}
            onRefreshList={vi.fn()}
            onToggleWrite={onToggleWriteShell}
            terminal={plainShell}
          />
        </QueryClientProvider>,
      );
      await screen.findByText("$ echo ok");
      fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
      expect(onToggleWriteShell).toHaveBeenCalledWith(false);
    });

    it("constrains blocked banner height on compact viewports and preserves scroll when expanding details across polls", async () => {
      const { client } = mount("permission");
      await screen.findByRole("list");

      const banner = screen.getByTestId("herdr-blocked-banner");
      expect(banner.className).toContain("max-h-36");
      expect(banner.className).toContain("overflow-y-auto");
      expect(banner.className).toContain("sm:max-h-[40%]");

      const transcript = screen.getByTestId("herdr-transcript");
      expect(transcript.parentElement?.className).toContain("min-h-[120px]");

      // Simulate a long transcript pinned at the bottom before expanding a tool card.
      let mockScrollHeight = 10_652;
      let mockScrollTop = 10_238;
      Object.defineProperty(transcript, "clientHeight", {
        configurable: true,
        get: () => 414,
      });
      Object.defineProperty(transcript, "scrollHeight", {
        configurable: true,
        get: () => mockScrollHeight,
      });
      Object.defineProperty(transcript, "scrollTop", {
        configurable: true,
        get: () => mockScrollTop,
        set: (value: number) => {
          mockScrollTop = value;
        },
      });

      // Expand the tool <details> card: content grows by 256px without user scrolling.
      const details = screen.getByText("Read file").closest("details")!;
      details.open = true;
      mockScrollHeight = 10_908;
      fireEvent(details, new Event("toggle"));

      // Poll 1: identical conversation payload (new object reference) must not yank scrollTop.
      vi.mocked(client.readTerminal).mockResolvedValueOnce({
        conversation: {
          agent: conversation.agent,
          entries: conversation.entries.map((entry) => ({ ...entry })),
        },
        text: "screen output",
        complete: false,
        why: "blocked",
      });
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(client.readTerminal).toHaveBeenCalledTimes(2));
      expect(mockScrollTop).toBe(10_238);

      // Poll 2: a brand-new entry arrives while details is expanded — still no yank, shows Jump to latest.
      vi.mocked(client.readTerminal).mockResolvedValueOnce({
        conversation: {
          agent: conversation.agent,
          entries: [
            ...conversation.entries,
            { id: "f", kind: "assistant", text: "New reply arrived" },
          ],
        },
        text: "screen output",
        complete: false,
        why: "blocked",
      });
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await screen.findByText("New reply arrived");
      expect(mockScrollTop).toBe(10_238);
      expect(
        screen.getByRole("button", { name: "Jump to latest" }),
      ).toBeVisible();
    });

    it("renders forward-compatible agent names, unknown entry kinds, and avoids inverting prose on truncated fences", async () => {
      const forwardConversation = {
        agent: "gemini",
        entries: [
          {
            id: "1",
            kind: "thinking",
            text: "Inspecting workspace diff before answering.",
          },
          {
            id: "2",
            kind: "assistant",
            truncated: true,
            text: [
              "const leftover = 1;",
              "```",
              "Normal explanation prose that must not become a code card.",
              "```ts",
              "const realCode = 2;",
              "```",
              "All done.",
            ].join("\n"),
          },
          {
            id: "3",
            kind: "assistant",
            truncated: true,
            text: [
              "tailLine();",
              "```",
              "Plain prose between untagged fences.",
              "```",
              "secondBlock();",
              "```",
            ].join("\n"),
          },
        ],
      } as unknown as HerdrCoreConversation;

      render(<TerminalConversation conversation={forwardConversation} />);
      const list = screen.getByRole("list");
      expect(list.querySelectorAll("li")).toHaveLength(3);
      expect(screen.getAllByText("Gemini")).toHaveLength(2);
      expect(screen.getByText("thinking")).toBeVisible();
      expect(
        screen.getByText("Inspecting workspace diff before answering."),
      ).toBeVisible();

      const proseParagraph = screen.getByText(
        "Normal explanation prose that must not become a code card.",
      );
      expect(proseParagraph.tagName).toBe("P");
      expect(proseParagraph.closest("figure")).toBeNull();

      const untaggedProse = screen.getByText(
        "Plain prose between untagged fences.",
      );
      expect(untaggedProse.tagName).toBe("P");
      expect(untaggedProse.closest("figure")).toBeNull();

      const figures = Array.from(list.querySelectorAll("figure"));
      expect(figures).toHaveLength(4);
      expect(figures[1]?.querySelector("figcaption")).toHaveTextContent("ts");
      expect(figures[1]).toHaveTextContent("const realCode = 2;");
      expect(figures[3]).toHaveTextContent("secondBlock();");

      // Empty/missing agent falls back to localized Assistant label.
      cleanup();
      await setLanguage("zh-CN");
      render(
        <TerminalConversation
          conversation={
            {
              agent: "",
              entries: [{ id: "x", kind: "assistant", text: "Hello" }],
            } as unknown as HerdrCoreConversation
          }
        />,
      );
      const { t } = getTranslation();
      expect(screen.getByText(t(m.conversationAssistant))).toBeVisible();
    });

    it("guards IME Enter/Escape, stops Escape from closing parent dialog while keeping draft, and styles summary focus ring", async () => {
      const parentKeyDown = vi.fn();
      const terminal = sampleTerminal({
        address: "t4",
        pid: 182,
        turn: 3,
        status_ms: 9000,
        status: {
          state: "blocked",
          kind: "question",
          app: "Codex",
          msg: "Go?",
        },
      });
      const client = createMockClient({
        getTerminal: vi.fn(async () => ({ terminal })),
        readTerminal: vi.fn(async () => ({
          conversation,
          text: "Choose an option",
          complete: true,
        })),
      });
      const query = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      const { unmount } = render(
        <QueryClientProvider client={query}>
          <TerminalLightView
            canWrite
            client={client}
            onRefreshList={vi.fn()}
            onToggleWrite={vi.fn()}
            terminal={terminal}
          />
        </QueryClientProvider>,
      );
      document.addEventListener("keydown", parentKeyDown);
      try {
        await screen.findByRole("list");
        const summary = screen.getByText("View prompt and choices");
        expect(summary.className).toContain("focus-visible:outline-none");
        expect(summary.className).toContain("focus-visible:ring-2");
        expect(summary.className).toContain("focus-visible:ring-ring");

        const input = screen.getByRole("textbox");
        input.focus();
        fireEvent.change(input, { target: { value: "Unsent draft reply" } });

        // IME composition Enter (isComposing=true) must preventDefault and not submit.
        const imeComposingEnter = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        });
        fireEvent(input, imeComposingEnter);
        expect(imeComposingEnter.defaultPrevented).toBe(true);
        expect(client.sendPrompt).not.toHaveBeenCalled();

        // IME composition Enter (keyCode=229) must preventDefault and not submit.
        const imeKeyCodeEnter = new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        });
        fireEvent(input, imeKeyCodeEnter);
        expect(imeKeyCodeEnter.defaultPrevented).toBe(true);
        expect(client.sendPrompt).not.toHaveBeenCalled();

        // Escape inside reply input prevents parent dialog closure, blurs input, and keeps draft.
        const escEvent = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        });
        fireEvent(input, escEvent);
        expect(escEvent.defaultPrevented).toBe(true);
        expect(parentKeyDown).not.toHaveBeenCalled();
        expect(input).toHaveValue("Unsent draft reply");
        expect(input).not.toHaveFocus();
      } finally {
        document.removeEventListener("keydown", parentKeyDown);
        unmount();
      }
    });
  });
});
