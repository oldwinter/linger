import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import readingFlowZhCnShard from "@/i18n/locales/lingerx/reading-flow-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ActivityThoughtBlock } from "../../runtime-status/activity-thought-block";
import { RuntimeActivityEntries } from "../../runtime-status/runtime-activity-entries";
import { RuntimeActivityPath } from "../../runtime-status/runtime-activity-path-view";
import { TaskActivityBlock } from "../../runtime-status/task-activity-block";
import { AgentActivityGroup } from "../activity-group/agent-activity-group";
import type { ActivityEntry } from "../activity-group/activity-group-model";
import { RoomExecutionDock } from "../agent-streaming-status-dock";
import { MessageRow } from "../message-row";
import { CollapsibleUserPrompt } from "./collapsible-user-prompt";

beforeAll(async () => {
  // Pre-warm lazy fold chunk so Suspense resolves synchronously inside jsdom tests.
  await import("./collapsible-user-prompt-body");
});
import { resolvePromptFoldHeightPx } from "./collapsible-user-prompt-body";
import {
  getThreadTailActivitySnapshot,
  isDockRunRepresentedInThread,
  makeLiveNarrationRoomKey,
  resetLiveNarrationSyncForTest,
  resolveMessageReadingMode,
  setThreadTailActivityGroup,
  shouldFoldUserPromptByText,
} from "./reading-flow-mode";
import { readingFlowMessages } from "./reading-flow.messages";

const TENANT_ID = "tenant-pkg-c";
const ROOM_ID = "room-pkg-c";

const HUMAN = {
  display_name: "Alex",
  id: "actor-human-1",
  kind: "human" as const,
  tenant_id: TENANT_ID,
} satisfies TeamHubActorRef;

const AGENT = {
  display_name: "Nova",
  id: "actor-agent-1",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
} satisfies TeamHubActorRef;

const SECOND_AGENT = {
  display_name: "Atlas",
  id: "actor-agent-2",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
} satisfies TeamHubActorRef;

function makeMessage(
  overrides: Partial<TeamHubMessage> & { id: string; raw_message: string },
): TeamHubMessage {
  return {
    attachments: [],
    author: AGENT,
    created_at: "2026-12-20T10:00:00Z",
    message_kind: "conversation",
    room_id: ROOM_ID,
    segments: [{ content: overrides.raw_message, type: "text" }],
    tenant_id: TENANT_ID,
    ...overrides,
  };
}

function renderMessageRow(
  message: TeamHubMessage,
  options?: { directAgentPeer?: TeamHubActorRef },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <MessageRow
          actorDisplayNames={{
            [AGENT.id]: AGENT.display_name,
            [HUMAN.id]: HUMAN.display_name,
            [SECOND_AGENT.id]: SECOND_AGENT.display_name,
          }}
          currentActorId={HUMAN.id}
          directAgentPeer={options?.directAgentPeer}
          documentMetadata={{}}
          documentTitles={{}}
          message={message}
          onCardDecision={vi.fn()}
          onOpenArtifact={vi.fn()}
          onOpenMessageFile={vi.fn()}
          onOpenProfile={vi.fn()}
          tenantId={TENANT_ID}
          workspaceAgentIds={new Set([AGENT.id, SECOND_AGENT.id])}
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  resetLanguageForTest();
  resetLiveNarrationSyncForTest();
});

describe("Package C: 1:1 Direct Room borderless vs Group Room bubble reading mode", () => {
  it("resolves direct-borderless strictly for the 1:1 direct assistant peer's prose replies", () => {
    expect(
      resolveMessageReadingMode({
        authorId: AGENT.id,
        authorKind: "agent",
        directAgentPeer: AGENT,
        hasCard: false,
        isOwn: false,
      }),
    ).toBe("direct-borderless");

    // Secondary/mentioned agents in a direct room keep distinct speaker bubbles.
    expect(
      resolveMessageReadingMode({
        authorId: SECOND_AGENT.id,
        authorKind: "agent",
        directAgentPeer: AGENT,
        hasCard: false,
        isOwn: false,
      }),
    ).toBe("group-bubble");

    // Multi-participant group rooms preserve distinct speaker bubbles.
    expect(
      resolveMessageReadingMode({
        authorId: AGENT.id,
        authorKind: "agent",
        directAgentPeer: undefined,
        hasCard: false,
        isOwn: false,
      }),
    ).toBe("group-bubble");

    // Messages without an author ID never borrow the direct peer's layout.
    expect(
      resolveMessageReadingMode({
        authorId: "",
        authorKind: "agent",
        directAgentPeer: AGENT,
        hasCard: false,
        isOwn: false,
      }),
    ).toBe("group-bubble");

    // Own messages and cards keep their dedicated bubble/card containers.
    expect(
      resolveMessageReadingMode({
        authorKind: "human",
        directAgentPeer: AGENT,
        hasCard: false,
        isOwn: true,
      }),
    ).toBe("group-bubble");
    expect(
      resolveMessageReadingMode({
        authorKind: "agent",
        directAgentPeer: AGENT,
        hasCard: true,
        isOwn: false,
      }),
    ).toBe("group-bubble");
  });

  it("renders borderless AI replies in a 1:1 Direct Room and keeps speaker bubbles in a Group Room", () => {
    const aiMessage = makeMessage({
      author: AGENT,
      id: "msg-ai-1",
      raw_message: "Here is a clean structured summary for your release.",
    });

    const directRender = renderMessageRow(aiMessage, {
      directAgentPeer: AGENT,
    });
    const directRow = directRender.container.querySelector(
      "article.room-message-card",
    );
    const directBubble = directRender.container.querySelector(
      ".room-message-bubble",
    );
    expect(directRow).toHaveAttribute("data-reading-mode", "direct-borderless");
    expect(directBubble).toHaveAttribute("data-borderless", "true");
    directRender.unmount();

    const groupRender = renderMessageRow(aiMessage, {
      directAgentPeer: undefined,
    });
    const groupRow = groupRender.container.querySelector(
      "article.room-message-card",
    );
    const groupBubble = groupRender.container.querySelector(
      ".room-message-bubble",
    );
    expect(groupRow).toHaveAttribute("data-reading-mode", "group-bubble");
    expect(groupBubble).not.toHaveAttribute("data-borderless");
  });
});

describe("Package C: Long user prompt auto-fold", () => {
  const LONG_PROMPT = [
    "Line 1: Please audit the entire chat reading flow across desktop and mobile.",
    "Line 2: Remove the 142px permanent action gutter that squeezes long Markdown tables.",
    "Line 3: Render 1:1 direct assistant prose borderless directly on var(--app-canvas).",
    "Line 4: Keep Group Room bubbles crisp so multiple speakers stay easy to distinguish.",
    "Line 5: Unify collapsed thinking and tool activity into a single 13px quiet row.",
    "Line 6: Connect expanded thought, tool call, and task nodes along a 1px vertical rail.",
    "Line 7: Dock a single actionable approval card above the composer with Enter/Esc/Space hints.",
    "Line 8: Verify EN and zh-CN parity and keep initial bundle closure clean.",
  ].join("\n");

  it("detects long prompts exceeding 6 lines while keeping short prompts unfolded", () => {
    expect(shouldFoldUserPromptByText("Short question?")).toBe(false);
    expect(shouldFoldUserPromptByText(LONG_PROMPT)).toBe(true);
  });

  it("folds long user messages by default and toggles Show more / Show less in EN and zh-CN", async () => {
    const shortMsg = makeMessage({
      author: HUMAN,
      id: "msg-user-short",
      raw_message: "Summarize today's commits.",
    });
    const shortView = renderMessageRow(shortMsg, { directAgentPeer: AGENT });
    expect(
      shortView.container.querySelector('[data-prompt-fold-toggle="true"]'),
    ).toBeNull();
    shortView.unmount();

    const longMsg = makeMessage({
      author: HUMAN,
      id: "msg-user-long",
      raw_message: LONG_PROMPT,
    });
    const { container } = renderMessageRow(longMsg, { directAgentPeer: AGENT });
    const toggle = await screen.findByRole("button", {
      name: "Expand full message",
    });
    expect(toggle).not.toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("Show more");
    const clampedViewport = container.querySelector(
      '.reading-flow-prompt-root [data-clamped="true"]',
    );
    expect(clampedViewport).not.toBeNull();
    // The visible preview stays selectable, clickable, and readable.
    expect(clampedViewport).not.toHaveAttribute("inert");
    expect(clampedViewport?.closest("[inert]")).toBeNull();
    expect(clampedViewport).toHaveClass("overflow-hidden");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Show less");
    const expandedViewport = container.querySelector(
      '.reading-flow-prompt-root [data-clamped="false"]',
    );
    expect(expandedViewport).not.toBeNull();
    expect(expandedViewport).not.toHaveClass("overflow-hidden");

    const scaledNode = document.createElement("div");
    scaledNode.style.lineHeight = "30px";
    document.body.append(scaledNode);
    expect(resolvePromptFoldHeightPx(scaledNode, 6)).toBe(192);
    scaledNode.remove();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("Show more");
  });

  it("keeps plain Group Room own messages unfolded while still folding @Agent prompts", async () => {
    const plainGroupMsg = makeMessage({
      author: HUMAN,
      id: "msg-group-plain-long",
      raw_message: LONG_PROMPT,
    });
    const plainGroupView = renderMessageRow(plainGroupMsg, {
      directAgentPeer: undefined,
    });
    expect(
      plainGroupView.container.querySelector(
        '[data-prompt-fold-toggle="true"]',
      ),
    ).toBeNull();
    expect(plainGroupView.container.querySelector("[data-clamped]")).toBeNull();
    plainGroupView.unmount();

    const mentionedGroupMsg = makeMessage({
      author: HUMAN,
      id: "msg-group-agent-long",
      raw_message: `@Nova ${LONG_PROMPT}`,
      segments: [
        {
          content: "@Nova",
          target: AGENT.id,
          target_type: "agent",
          type: "reference",
        },
        { content: ` ${LONG_PROMPT}`, type: "text" },
      ],
    });
    renderMessageRow(mentionedGroupMsg, { directAgentPeer: undefined });
    const toggle = await screen.findByRole("button", {
      name: "Expand full message",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("renders Chinese Show more / Show less labels when zh-CN locale is active", async () => {
    await setLanguage("zh-CN");
    render(
      <CollapsibleUserPrompt plainText={LONG_PROMPT}>
        <div className="message-row-body">{LONG_PROMPT}</div>
      </CollapsibleUserPrompt>,
    );
    const toggle = await screen.findByRole("button", {
      name: readingFlowZhCnShard.readingFlowLingerx.expandPromptAria,
    });
    expect(toggle).toHaveTextContent(
      readingFlowZhCnShard.readingFlowLingerx.showMore,
    );
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent(
      readingFlowZhCnShard.readingFlowLingerx.showLess,
    );
    expect(toggle).toHaveAttribute(
      "aria-label",
      readingFlowZhCnShard.readingFlowLingerx.collapsePromptAria,
    );
  });

  it("renders long prompts pre-folded while the lazy fold chunk loads and leaves short prompts untouched", async () => {
    vi.resetModules();
    vi.doMock("./collapsible-user-prompt-body", () => new Promise(() => {}));
    try {
      const { CollapsibleUserPrompt: PendingCollapsibleUserPrompt } =
        await import("./collapsible-user-prompt");
      const firstPaintPrompt = Array.from(
        { length: 9 },
        (_, index) => `Line ${index + 1}: keep the first paint folded.`,
      ).join("\n");

      const longView = render(
        <PendingCollapsibleUserPrompt plainText={firstPaintPrompt}>
          <div className="message-row-body">{firstPaintPrompt}</div>
        </PendingCollapsibleUserPrompt>,
      );
      const viewport = longView.container.querySelector(
        '[data-clamped="true"]',
      );
      expect(viewport).not.toBeNull();
      expect(viewport).toHaveClass("overflow-hidden");
      expect(viewport).not.toHaveAttribute("inert");
      expect(screen.getByText(/Line 1: keep the first paint folded\./)).toBe(
        longView.container.querySelector(".message-row-body"),
      );
      longView.unmount();

      const shortView = render(
        <PendingCollapsibleUserPrompt plainText="Summarize today's commits.">
          <div className="message-row-body">Summarize today's commits.</div>
        </PendingCollapsibleUserPrompt>,
      );
      expect(shortView.container.querySelector("[data-clamped]")).toBeNull();
    } finally {
      vi.doUnmock("./collapsible-user-prompt-body");
      vi.resetModules();
    }
  });
});

describe("Package C: Unified 1px continuous activity timeline & narration sync", () => {
  it("renders unified collapsed quiet row, calm progress ring (no animate-pulse), and 1px expanded rail", () => {
    const entries: ActivityEntry[] = [
      {
        clickable: true,
        createdAt: "2026-12-20T10:00:01Z",
        id: "entry-1",
        kind: "agent_progress",
        message: makeMessage({
          author: AGENT,
          id: "msg-prog-1",
          raw_message: "Reading workspace layout",
        }),
        messageIndex: 0,
        recipients: [],
        sender: AGENT,
        subject: "Reading workspace layout",
      },
      {
        clickable: true,
        createdAt: "2026-12-20T10:00:03Z",
        id: "entry-2",
        kind: "agent_progress",
        message: makeMessage({
          author: AGENT,
          id: "msg-prog-2",
          raw_message: "Inspecting styles",
        }),
        messageIndex: 1,
        recipients: [],
        sender: AGENT,
        subject: "Inspecting styles",
      },
    ];

    const { container } = render(
      <AgentActivityGroup
        actorDisplayNames={{ [AGENT.id]: AGENT.display_name }}
        currentActorId={HUMAN.id}
        entries={entries}
        groupKey="grp-1"
        onInspectEntry={vi.fn()}
        onOpenProfile={vi.fn()}
        roomId={ROOM_ID}
        settled={false}
        tenantId={TENANT_ID}
      />,
    );

    expect(
      container.querySelector('[data-unified-timeline="true"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-calm-progress-ring="true"]'),
    ).not.toBeNull();
    expect(container.innerHTML).not.toContain("animate-pulse");

    const toggle = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(toggle);

    const rail = container.querySelector(
      '[data-activity-group-timeline="true"][data-unified-rail="true"]',
    );
    expect(rail).not.toBeNull();
    expect(rail).toHaveClass("border-l", "border-app-border");
  });

  it("unifies Thought, Tool Call, and Task nodes along one continuous rail with payload cards strictly for structured output", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const records: TeamHubRuntimePresentationEventRecord[] = [
      {
        created_at: "2026-12-20T10:00:00Z",
        event: {
          status: "thinking",
          title: "Evaluating column width and timeline alignment.",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg-1",
      },
      {
        created_at: "2026-12-20T10:00:02Z",
        event: {
          activity_id: "tool-1",
          kind: "command",
          title: "pnpm --filter @linger/web typecheck",
          type: "activity.started",
        },
        event_ordinal: "2",
        segment_id: "seg-1",
      },
      {
        created_at: "2026-12-20T10:00:04Z",
        event: {
          activity_id: "tool-1",
          outcome: "succeeded",
          type: "activity.finished",
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];

    const { container } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <div>
            <RuntimeActivityPath
              embedded
              lifecycle="ended"
              records={records}
              startedAt="2026-12-20T10:00:00Z"
              updatedAt="2026-12-20T10:00:04Z"
            />
            <ol
              className="reading-flow-timeline-list"
              data-unified-activity-rail="true"
            >
              <ActivityThoughtBlock text="Checking typography contrast" />
              <TaskActivityBlock
                command={{ name: "Run web verification", operation: "create" }}
              />
            </ol>
            <RuntimeActivityEntries
              entries={[
                {
                  block: {
                    content: "- old line\n+ new line",
                    format: "code",
                  },
                  type: "content",
                },
              ]}
              kind="file_change"
              title="Patch stylesheet"
              tool="edit"
            />
          </div>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    expect(
      container.querySelector('[data-unified-activity-rail="true"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-timeline-node="thought"]').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      container.querySelectorAll('[data-timeline-node="tool"]').length,
    ).toBeGreaterThanOrEqual(1);
    const taskNode = container.querySelector('[data-timeline-node="task"]');
    expect(taskNode).not.toBeNull();
    // Simple task row without subtitle must stay borderless (no outer card).
    expect(
      taskNode!.querySelector('[data-timeline-payload-card="true"]'),
    ).toBeNull();
    // Elapsed summary includes settled tool call count.
    expect(screen.getByTestId("activity-elapsed-bar")).toHaveTextContent(
      "1 tool call",
    );
    // Structured diff payload uses lightweight 10px payload card.
    expect(
      container.querySelector('[data-timeline-payload-card="true"]'),
    ).not.toBeNull();
    expect(container.innerHTML).not.toContain("animate-pulse");
  });

  it("deduplicates live streaming status in RoomExecutionDock by structured agent/run ID without overwriting sibling group agents", () => {
    const key = makeLiveNarrationRoomKey(TENANT_ID, ROOM_ID);
    setThreadTailActivityGroup(key, "group-nova", {
      agentIds: [AGENT.id],
      runIds: ["run-live-1"],
    });
    setThreadTailActivityGroup(key, "group-atlas", {
      agentIds: [SECOND_AGENT.id],
      runIds: ["run-live-2"],
    });

    const both = getThreadTailActivitySnapshot(key);
    expect(
      isDockRunRepresentedInThread(both, {
        agentId: AGENT.id,
        runId: "run-live-1",
      }),
    ).toBe(true);
    expect(
      isDockRunRepresentedInThread(both, {
        agentId: SECOND_AGENT.id,
        runId: "run-live-2",
      }),
    ).toBe(true);

    // A run-scoped dock never matches by agent alone, and agent fallback only
    // applies when neither side carries a run ID.
    expect(
      isDockRunRepresentedInThread(both, {
        agentId: AGENT.id,
        runId: "run-other",
      }),
    ).toBe(false);
    expect(isDockRunRepresentedInThread(both, { agentId: AGENT.id })).toBe(
      false,
    );
    setThreadTailActivityGroup(key, "group-agent-only", {
      agentIds: ["actor-runless"],
      runIds: [],
    });
    const withRunless = getThreadTailActivitySnapshot(key);
    expect(
      isDockRunRepresentedInThread(withRunless, { agentId: "actor-runless" }),
    ).toBe(true);
    expect(
      isDockRunRepresentedInThread(withRunless, {
        agentId: "actor-runless",
        runId: "run-live-9",
      }),
    ).toBe(false);
    setThreadTailActivityGroup(key, "group-agent-only", null);

    // Clearing group-atlas must NOT clear group-nova in multi-agent Group Rooms.
    setThreadTailActivityGroup(key, "group-atlas", null);
    const afterAtlasSettled = getThreadTailActivitySnapshot(key);
    expect(
      isDockRunRepresentedInThread(afterAtlasSettled, {
        agentId: AGENT.id,
        runId: "run-live-1",
      }),
    ).toBe(true);
    expect(
      isDockRunRepresentedInThread(afterAtlasSettled, {
        agentId: SECOND_AGENT.id,
        runId: "run-live-2",
      }),
    ).toBe(false);

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const activeRun: TeamHubRunStatus = {
      agent: AGENT,
      created_at: "2026-12-20T10:00:00Z",
      id: "rs-live-1",
      replied: false,
      revision: 1,
      room_id: ROOM_ID,
      run_id: "run-live-1",
      status: "active",
      updated_at: "2026-12-20T10:00:01Z",
    };
    const thinkingEvents: TeamHubRuntimePresentationEventRecord[] = [
      {
        created_at: "2026-12-20T10:00:00Z",
        event: {
          status: "thinking",
          type: "status.changed",
        },
        event_ordinal: "1",
        segment_id: "seg-live-1",
      },
    ];

    const { container } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <RoomExecutionDock
            liveRunControls={{
              client: runtime.client,
              onSendSteer: vi.fn(),
              roomId: ROOM_ID,
              roomKind: "direct",
              tenantId: TENANT_ID,
            }}
            runStatuses={[activeRun]}
            runtimePresentationEventsByRunStatusId={{
              [activeRun.id]: thinkingEvents,
            }}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    expect(
      container.querySelector('[data-narration-deduplicated="true"]'),
    ).not.toBeNull();
    expect(screen.getByTestId("dock-compact-agent-label")).toHaveTextContent(
      AGENT.display_name,
    );
  });
});

describe("Package C: EN + zh-CN i18n shard parity", () => {
  it("provides non-empty zh-CN translations for every readingFlowMessages key", () => {
    const zhNamespace = readingFlowZhCnShard.readingFlowLingerx as Record<
      string,
      unknown
    >;
    for (const [key, entry] of Object.entries(readingFlowMessages)) {
      expect(
        zhNamespace[key],
        `Missing zh-CN translation for ${key}`,
      ).toBeDefined();
      if (typeof entry.source === "string") {
        expect(typeof zhNamespace[key]).toBe("string");
        expect((zhNamespace[key] as string).trim().length).toBeGreaterThan(0);
      } else {
        expect(typeof zhNamespace[key]).toBe("object");
        expect(
          Object.keys(zhNamespace[key] as Record<string, unknown>),
        ).toEqual(["other"]);
      }
    }
  });
});
