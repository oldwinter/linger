import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/lingerx/chat-dividers.zh-CN.json";
import { formatAdaptiveTimestamp } from "@/lib/date-format";

import {
  formatDividerTokens,
  formatRuntimeSwitchEndpoint,
} from "./chat-timeline-divider-notice";
import { isRoomNotice } from "./message-grouping";
import {
  RoomNoticeRow,
  setDividerNoticeLoaderForTest,
} from "./room-notice-row";

const agentActor: TeamHubActorRef = {
  display_name: "Linger",
  id: "actor_agent",
  kind: "agent",
  tenant_id: "tenant-1",
};

const humanActor: TeamHubActorRef = {
  display_name: "Alex",
  id: "actor_alex",
  kind: "human",
  tenant_id: "tenant-1",
};

const FIXED_CREATED_AT = "2026-12-20T08:20:00.000Z";

function makeNoticeMessage(
  author: TeamHubActorRef,
  notice: NonNullable<TeamHubMessage["notice"]>,
  rawMessage = "Fallback notice",
): TeamHubMessage {
  return {
    attachments: [],
    author,
    created_at: FIXED_CREATED_AT,
    id: "msg-divider-1",
    message_kind: "room_notice",
    notice,
    raw_message: rawMessage,
    room_id: "room-1",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
  };
}

async function renderNotice(message: TeamHubMessage) {
  const testId =
    message.notice?.type === "runtime_switched"
      ? "chat-divider-runtime-switched"
      : "chat-divider-context-compacted";
  const beforeCount = screen.queryAllByTestId(testId).length;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RoomNoticeRow message={message} onOpenProfile={vi.fn()} />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.queryAllByTestId(testId).length).toBeGreaterThan(beforeCount),
  );
  return screen.getAllByTestId(testId).at(-1)!;
}

describe("ChatTimelineDividerNotice", () => {
  afterEach(() => {
    setDividerNoticeLoaderForTest(null);
    resetLanguageForTest();
  });

  it("formats compact token counts accurately without fabricating precision", () => {
    expect(formatDividerTokens(0)).toBe("0");
    expect(formatDividerTokens(850)).toBe("850");
    expect(formatDividerTokens(1_000)).toBe("1k");
    expect(formatDividerTokens(51_300)).toBe("51.3k");
    expect(formatDividerTokens(195_100)).toBe("195.1k");
    expect(formatDividerTokens(1_200_000)).toBe("1.2M");
    expect(formatDividerTokens(2_000_000)).toBe("2M");
  });

  it("renders context compaction divider with before/after tokens, exact tooltip, and localization", async () => {
    const msg = makeNoticeMessage(agentActor, {
      agent: agentActor,
      model: "gpt-5.4",
      runtime_type: "codex",
      tokens_after: 51_300,
      tokens_before: 195_100,
      trigger: "auto",
      type: "context_compacted",
    });

    expect(isRoomNotice(msg)).toBe(true);
    const row = await renderNotice(msg);

    expect(row).toHaveAttribute("data-notice-type", "context_compacted");
    expect(row).toHaveTextContent("Context compacted");
    expect(row).toHaveTextContent("195.1k → 51.3k tokens");
    expect(row).toHaveTextContent(
      formatAdaptiveTimestamp(FIXED_CREATED_AT, { locale: "en-US" }),
    );

    const titled = row.querySelector("[title]");
    expect(titled?.getAttribute("title")).toContain("195,100 → 51,300 tokens");
    expect(titled?.getAttribute("title")).toContain("-73.7%");
    expect(titled?.getAttribute("title")).toContain("GPT-5.4");
    expect(titled?.getAttribute("title")).toContain("Codex");

    await act(() => setLanguage("zh-CN"));
    expect(row).toHaveTextContent(zhCN.chatDividers.noticeContextCompacted);
    expect(row).toHaveTextContent("195.1k → 51.3k tokens");
  });

  it("gracefully degrades context compaction divider when token counts are partial or absent", async () => {
    const beforeOnly = await renderNotice(
      makeNoticeMessage(agentActor, {
        runtime_type: "claude",
        tokens_before: 142_600,
        trigger: "periodic",
        type: "context_compacted",
      }),
    );
    expect(beforeOnly).toHaveTextContent("Context compacted");
    expect(beforeOnly).toHaveTextContent("142.6k tokens before");
    expect(beforeOnly.textContent).not.toContain("→");

    await act(() => setLanguage("zh-CN"));
    expect(beforeOnly).toHaveTextContent(
      zhCN.chatDividers.noticeContextCompacted,
    );
    expect(beforeOnly).toHaveTextContent(
      zhCN.chatDividers.noticeContextCompactedBefore.replace(
        "{before}",
        "142.6k",
      ),
    );

    await act(() => setLanguage("en"));
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <RoomNoticeRow
          message={makeNoticeMessage(agentActor, {
            runtime_type: "antigravity",
            trigger: "periodic",
            type: "context_compacted",
          })}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const notes = await screen.findAllByTestId(
      "chat-divider-context-compacted",
    );
    const degraded = notes.at(-1)!;
    expect(degraded).toHaveTextContent("Context compacted");
    expect(degraded.textContent).not.toContain("tokens");
    expect(degraded.textContent).not.toContain("→");
    unmount();
  });

  it("only shows the busy fallback copy when fallback_model is explicit", async () => {
    const normal = await renderNotice(
      makeNoticeMessage(agentActor, {
        model: "gpt-5.4",
        runtime_type: "codex",
        type: "context_compacted",
      }),
    );
    expect(normal).toHaveTextContent("Context compacted");
    expect(normal).not.toHaveTextContent("primary model is busy");
    const latest = await renderNotice(
      makeNoticeMessage(agentActor, {
        fallback_model: "gpt-5.4-mini",
        model: "gpt-5.4",
        runtime_type: "codex",
        type: "context_compacted",
      }),
    );
    expect(latest).toHaveTextContent("primary model is busy");
    expect(latest).toHaveTextContent("GPT-5.4 Mini");
  });

  it("renders runtime switch divider with before/after icons, model labels, scope, and localization", async () => {
    const row = await renderNotice(
      makeNoticeMessage(humanActor, {
        agent: agentActor,
        from_model: "gpt-5.4",
        from_model_label: "GPT-5.4",
        from_runtime_type: "codex",
        scope: "agent",
        to_model: "gemini-4-neon",
        to_model_label: "Gemini 4 Neon",
        to_runtime_type: "antigravity",
        type: "runtime_switched",
      }),
    );

    expect(row).toHaveAttribute("data-notice-type", "runtime_switched");
    expect(row).toHaveTextContent("GPT-5.4");
    expect(row).toHaveTextContent("Codex");
    expect(row).toHaveTextContent("→");
    expect(row).toHaveTextContent("Gemini 4 Neon");
    expect(row).toHaveTextContent("Antigravity");
    expect(row).toHaveTextContent("Agent default");
    expect(row).toHaveTextContent(
      formatAdaptiveTimestamp(FIXED_CREATED_AT, { locale: "en-US" }),
    );

    // Previous runtime icon is softly dimmed; new runtime icon stays active.
    const logos = [...row.querySelectorAll("svg[data-runtime-logo]")];
    expect(logos).toHaveLength(2);
    expect(logos[0]!.getAttribute("class")).toContain("grayscale");
    expect(logos[1]!.getAttribute("class")).not.toContain("grayscale");

    await act(() => setLanguage("zh-CN"));
    expect(row).toHaveTextContent(zhCN.chatDividers.noticeRuntimeScopeAgent);
  });

  it("deduplicates redundant model and runtime names and humanizes raw slugs", () => {
    const { t } = getTranslation();
    const hostDefault = formatRuntimeSwitchEndpoint(
      {
        model: "codex-default",
        modelLabel: "Codex default",
        runtimeType: "codex",
      },
      {},
      t,
    );
    expect(hostDefault).toEqual({
      primary: "Codex default",
      runtimeType: "codex",
    });

    const localSlug = formatRuntimeSwitchEndpoint(
      {
        model: "localmodels-lib-qwen3-32b-q4_k_m/qwen3-32b",
        runtimeType: "pi",
      },
      {},
      t,
    );
    expect(localSlug?.primary).toBe("Qwen 3 32B");
    expect(localSlug?.secondary).toBe("Pi");
  });

  it("surfaces reasoning effort when only effort changes on the same model and supports all scopes", async () => {
    const row = await renderNotice(
      makeNoticeMessage(humanActor, {
        agent: agentActor,
        from_model: "gpt-5.4",
        from_model_label: "GPT-5.4",
        from_reasoning_effort: "medium",
        from_runtime_type: "codex",
        scope: "chat",
        to_model: "gpt-5.4",
        to_model_label: "GPT-5.4",
        to_reasoning_effort: "high",
        to_runtime_type: "codex",
        type: "runtime_switched",
      }),
    );

    expect(row).toHaveTextContent("Medium");
    expect(row).toHaveTextContent("High");
    expect(row).toHaveTextContent("This chat only");

    await act(() => setLanguage("zh-CN"));
    expect(row).toHaveTextContent(zhCN.chatDividers.noticeRuntimeScopeChat);
  });

  it("renders computer and deferred scopes cleanly in both English and Chinese", async () => {
    const { rerender } = render(
      <QueryClientProvider client={new QueryClient()}>
        <RoomNoticeRow
          message={makeNoticeMessage(humanActor, {
            from_model: "gpt-5.4",
            from_runtime_type: "codex",
            scope: "computer",
            to_model: "claude-sonnet-4-6",
            to_runtime_type: "claude",
            type: "runtime_switched",
          })}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByTestId("chat-divider-runtime-switched"),
    ).toHaveTextContent("Computer default");
    await act(() => setLanguage("zh-CN"));
    expect(screen.getByRole("note")).toHaveTextContent(
      zhCN.chatDividers.noticeRuntimeScopeComputer,
    );

    await act(() => setLanguage("en"));
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <RoomNoticeRow
          message={makeNoticeMessage(humanActor, {
            from_model: "gpt-5.4",
            from_runtime_type: "codex",
            scope: "deferred",
            to_model: "claude-sonnet-4-6",
            to_runtime_type: "claude",
            type: "runtime_switched",
          })}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("note")).toHaveTextContent("After run");
    await act(() => setLanguage("zh-CN"));
    expect(screen.getByRole("note")).toHaveTextContent(
      zhCN.chatDividers.noticeRuntimeScopeDeferred,
    );
  });

  it("formats same-day, prior-day, prior-year, and invalid divider timestamps in en and zh-CN (#2171)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T08:30:00.000Z"));
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });
    try {
      const makeAt = (created_at: string) => ({
        ...makeNoticeMessage(agentActor, {
          agent: agentActor,
          tokens_after: 51_300,
          tokens_before: 195_100,
          trigger: "auto",
          type: "context_compacted",
        }),
        created_at,
      });

      const { rerender } = render(
        <QueryClientProvider client={new QueryClient()}>
          <RoomNoticeRow
            message={makeAt("2026-12-26T06:15:09.000Z")}
            onOpenProfile={vi.fn()}
          />
        </QueryClientProvider>,
      );
      expect(
        (
          await screen.findByTestId("chat-divider-context-compacted")
        ).querySelector("time")?.textContent,
      ).toBe("2:15 PM");

      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <RoomNoticeRow
            message={makeAt("2026-12-20T06:15:09.000Z")}
            onOpenProfile={vi.fn()}
          />
        </QueryClientProvider>,
      );
      expect(screen.getByRole("note").querySelector("time")?.textContent).toBe(
        "Dec 20, 02:15 PM",
      );

      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <RoomNoticeRow
            message={makeAt("2025-11-15T06:15:09.000Z")}
            onOpenProfile={vi.fn()}
          />
        </QueryClientProvider>,
      );
      expect(screen.getByRole("note").querySelector("time")?.textContent).toBe(
        "Nov 15, 2025, 02:15 PM",
      );

      await act(() => setLanguage("zh-CN"));
      expect(screen.getByRole("note").querySelector("time")?.textContent).toBe(
        "2025\u5e7411\u670815\u65e5 14:15",
      );

      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <RoomNoticeRow
            message={makeAt("2026-12-20T06:15:09.000Z")}
            onOpenProfile={vi.fn()}
          />
        </QueryClientProvider>,
      );
      expect(screen.getByRole("note").querySelector("time")?.textContent).toBe(
        "12\u670820\u65e5 14:15",
      );

      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <RoomNoticeRow
            message={makeAt("2026-12-26T06:15:09.000Z")}
            onOpenProfile={vi.fn()}
          />
        </QueryClientProvider>,
      );
      expect(screen.getByRole("note").querySelector("time")?.textContent).toBe(
        "14:15",
      );

      for (const invalid of ["", "not-a-date", "2026-02-30T01:02:03Z"]) {
        rerender(
          <QueryClientProvider client={new QueryClient()}>
            <RoomNoticeRow message={makeAt(invalid)} onOpenProfile={vi.fn()} />
          </QueryClientProvider>,
        );
        expect(screen.getByRole("note").querySelector("time")).toBeNull();
      }
    } finally {
      vi.useRealTimers();
      dtfSpy.mockRestore();
    }
  });

  it("renders an aria-hidden hairline shell while pending and localized role=note fallback without raw_message on chunk failure", async () => {
    let rejectChunk!: (reason?: unknown) => void;
    setDividerNoticeLoaderForTest(
      () =>
        new Promise((_, reject) => {
          rejectChunk = reject;
        }),
    );

    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <RoomNoticeRow
          message={makeNoticeMessage(
            agentActor,
            {
              runtime_type: "codex",
              trigger: "auto",
              type: "context_compacted",
            },
            "Unlocalized raw compaction text",
          )}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const pendingRow = container.querySelector(
      '[data-divider-state="loading"]',
    );
    expect(pendingRow).not.toBeNull();
    expect(pendingRow).toHaveAttribute("aria-hidden", "true");
    expect(pendingRow).toHaveAttribute("data-notice-type", "context_compacted");
    expect(screen.queryByRole("note")).toBeNull();

    await act(async () => {
      rejectChunk(new Error("offline"));
      await Promise.resolve();
    });

    const fallbackRow = await screen.findByRole("note");
    expect(fallbackRow).toHaveAttribute("data-divider-state", "fallback");
    expect(fallbackRow).toHaveTextContent("Context compacted");
    expect(fallbackRow).not.toHaveTextContent(
      "Unlocalized raw compaction text",
    );

    await act(() => setLanguage("zh-CN"));
    expect(fallbackRow).toHaveTextContent(
      zhCN.chatDividers.noticeContextCompacted,
    );
  });
});
