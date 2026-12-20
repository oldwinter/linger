import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubAgentMemoryRevision,
  TeamHubMessage,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";

import type { TenantRunningTask } from "../../use-room-activity";
import { MessageTimeline } from "../message-timeline";
import {
  ACTIVITY_ICON_STACK_LIMIT,
  buildActivityGroups,
  classifyTimelineActivityMessage,
  computeMemoryLineDiff,
  extractActivitySubject,
  selectHeaderIconMarks,
  type AgentMemoryActivityEvent,
} from "./activity-group-model";

const TENANT_ID = "tenant-1";
const ROOM_ID = "room-1";

const HUMAN: TeamHubActorRef = {
  display_name: "Owner",
  id: "human-1",
  kind: "human",
  tenant_id: TENANT_ID,
};

const COORDINATOR: TeamHubActorRef = {
  display_name: "Neon Commander",
  id: "agent-neon",
  kind: "agent",
  tenant_id: TENANT_ID,
};

const SPECIALIST: TeamHubActorRef = {
  display_name: "Codex Builder",
  id: "agent-codex",
  kind: "agent",
  tenant_id: TENANT_ID,
};

const REVIEWER: TeamHubActorRef = {
  display_name: "Audit Scout",
  id: "agent-audit",
  kind: "agent",
  tenant_id: TENANT_ID,
};

const ACTOR_DISPLAY_NAMES: Record<string, string> = {
  [COORDINATOR.id]: COORDINATOR.display_name,
  [HUMAN.id]: HUMAN.display_name,
  [REVIEWER.id]: REVIEWER.display_name,
  [SPECIALIST.id]: SPECIALIST.display_name,
};

const ACTOR_KINDS: Record<string, "human" | "agent"> = {
  [COORDINATOR.id]: "agent",
  [HUMAN.id]: "human",
  [REVIEWER.id]: "agent",
  [SPECIALIST.id]: "agent",
};

function makeMessage(
  id: string,
  author: TeamHubActorRef,
  createdAt: string,
  raw: string,
  overrides?: Partial<TeamHubMessage>,
): TeamHubMessage {
  return {
    attachments: [],
    author,
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: raw,
    room_id: ROOM_ID,
    segments: [{ content: raw, type: "text" }],
    tenant_id: TENANT_ID,
    ...overrides,
  };
}

function makeAgentDispatch(
  id: string,
  createdAt: string,
  body: string,
  sender: TeamHubActorRef = COORDINATOR,
  target: TeamHubActorRef = SPECIALIST,
): TeamHubMessage {
  const mention = `@${target.display_name}`;
  const content = ` [Dispatched by ${sender.display_name}]\n${body}`;
  return makeMessage(id, sender, createdAt, `${mention}${content}`, {
    segments: [
      {
        content: mention,
        target: target.id,
        target_type: "agent",
        type: "reference",
      },
      { content, type: "text" },
    ],
  });
}

function makeAgentMentionMessage(
  id: string,
  sender: TeamHubActorRef,
  recipient: TeamHubActorRef,
  createdAt: string,
  body: string,
  overrides?: Partial<TeamHubMessage>,
): TeamHubMessage {
  const mention = `@${recipient.display_name}`;
  const text = ` ${body}`;
  return makeMessage(id, sender, createdAt, `${mention}${text}`, {
    segments: [
      {
        content: mention,
        target: recipient.id,
        target_type: "agent",
        type: "reference",
      },
      { content: text, type: "text" },
    ],
    ...overrides,
  });
}

function makeTask(
  id: string,
  title: string,
  startedAt: string,
  status: TenantRunningTask["status"] = "running",
  latestSummary?: string,
): TenantRunningTask {
  return {
    assignee_agent_id: SPECIALIST.id,
    assignee_name: SPECIALIST.display_name,
    origin_room_id: ROOM_ID,
    started_at: startedAt,
    status,
    task_id: id,
    title,
    work_item_id: id,
    ...(latestSummary ? { latest_summary: latestSummary } : {}),
  };
}

function makeMemoryEvent(
  id: string,
  createdAt: string,
  addedLines: number,
  removedLines: number,
  revisionOverrides?: Partial<TeamHubAgentMemoryRevision>,
): AgentMemoryActivityEvent {
  return {
    agent: SPECIALIST,
    createdAt,
    id,
    revision: {
      added_lines: addedLines,
      after_memory: "Keep CI green\nPrefer serial vitest runs",
      after_summary: "Updated CI constraints",
      before_memory: "Keep CI green",
      before_summary: "Baseline",
      created_at: createdAt,
      id,
      note: "Consolidated worker preferences",
      removed_lines: removedLines,
      revision: 4,
      source: "runtime_consolidation",
      ...revisionOverrides,
    },
  };
}

function renderTimeline(
  messages: TeamHubMessage[],
  options?: {
    backgroundTasks?: readonly TenantRunningTask[];
    directPeerId?: string;
    focusedMessageHighlight?: string | null;
    focusedMessageId?: string | null;
    focusedMessageNonce?: number | null;
    memoryRevisions?: readonly AgentMemoryActivityEvent[];
    onInspectTask?: (task: TenantRunningTask) => void;
    onInspectWorkItem?: (item: TeamHubWorkItem) => void;
    onNavigateWebSearch?: () => void;
    onOpenAgentActivity?: (actorId: string) => void;
    onOpenAgentMemory?: (actor: TeamHubActorRef) => void;
    onOpenDirectChat?: (actorId: string) => void;
    onOpenProfile?: (actorId: string) => void;
    onOpenThread?: (message: TeamHubMessage) => void;
    unreadDividerIndex?: number;
    workItems?: readonly TeamHubWorkItem[];
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <MessageTimeline
          actorDisplayNames={ACTOR_DISPLAY_NAMES}
          actorKinds={ACTOR_KINDS}
          backgroundTasks={options?.backgroundTasks}
          canLoadOlder={false}
          currentActorId={HUMAN.id}
          directPeerId={options?.directPeerId}
          focusedMessageHighlight={options?.focusedMessageHighlight}
          focusedMessageId={options?.focusedMessageId}
          focusedMessageNonce={options?.focusedMessageNonce}
          loadingOlder={false}
          memoryRevisions={options?.memoryRevisions}
          messages={messages}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onInspectTask={options?.onInspectTask}
          onInspectWorkItem={options?.onInspectWorkItem}
          onNavigateWebSearch={options?.onNavigateWebSearch}
          onOpenAgentActivity={options?.onOpenAgentActivity}
          onOpenAgentMemory={options?.onOpenAgentMemory}
          onOpenArtifact={vi.fn()}
          onOpenDirectChat={options?.onOpenDirectChat}
          onOpenMessageFile={vi.fn()}
          onOpenProfile={options?.onOpenProfile ?? vi.fn()}
          onOpenThread={options?.onOpenThread}
          onRetry={vi.fn()}
          pendingMessages={[]}
          presentations={{}}
          tenantId={TENANT_ID}
          unreadDividerIndex={options?.unreadDividerIndex}
          workItems={options?.workItems}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("activity-group-model", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("extracts concise subjects without leading mentions or dispatch boilerplate", () => {
    const dispatched = makeAgentDispatch(
      "m1",
      "2026-12-20T07:25:00Z",
      "## Phase 1 Wave 0: i18n sharded loader\nFull specification details on line two.",
    );
    expect(extractActivitySubject(dispatched, true)).toBe(
      "Phase 1 Wave 0: i18n sharded loader",
    );

    const mentionMsg = makeAgentMentionMessage(
      "m2",
      COORDINATOR,
      SPECIALIST,
      "2026-12-20T07:26:00Z",
      "Please verify PR #1849 before handoff.",
    );
    expect(extractActivitySubject(mentionMsg, false)).toBe(
      "Please verify PR #1849 before handoff.",
    );
  });

  it("classifies cross-agent dispatches and agent-to-agent comms while never hiding human replies or deliverables", () => {
    const humanAsk = makeMessage(
      "h1",
      HUMAN,
      "2026-12-20T07:20:00Z",
      "Kick off Phase 1.",
    );
    const dispatch = makeAgentDispatch(
      "d1",
      "2026-12-20T07:25:00Z",
      "Start sharded locale loader work.",
    );
    const replyToHuman = makeMessage(
      "a-human",
      SPECIALIST,
      "2026-12-20T07:26:00Z",
      "On it!",
      { reply_to_message_id: humanAsk.id },
    );
    const mentionsHuman = makeMessage(
      "a-mention-human",
      COORDINATOR,
      "2026-12-20T07:27:00Z",
      "@Owner @Codex Builder Ready for review",
      {
        segments: [
          {
            content: "@Owner",
            target: HUMAN.id,
            target_type: "user",
            type: "reference",
          },
          { content: " ", type: "text" },
          {
            content: "@Codex Builder",
            target: SPECIALIST.id,
            target_type: "agent",
            type: "reference",
          },
          { content: " Ready for review", type: "text" },
        ],
      },
    );
    const withAttachment = makeAgentMentionMessage(
      "a-deliverable",
      COORDINATOR,
      SPECIALIST,
      "2026-12-20T07:28:00Z",
      "Attached final report.",
      {
        attachments: [
          {
            available: true,
            document_id: "doc-1",
            document_version_id: "ver-1",
            filename: "report.md",
            id: "att-1",
            media_type: "text/markdown",
            sha256: "a".repeat(64),
            size_bytes: 120,
          },
        ],
      },
    );
    const all = [
      humanAsk,
      dispatch,
      replyToHuman,
      mentionsHuman,
      withAttachment,
    ];
    const messagesById = new Map(all.map((msg) => [msg.id, msg]));
    const ctx = {
      actorDisplayNames: ACTOR_DISPLAY_NAMES,
      actorKinds: ACTOR_KINDS,
      currentActorId: HUMAN.id,
      directPeerId: SPECIALIST.id,
      messagesById,
      t: translate,
    };

    expect(classifyTimelineActivityMessage(humanAsk, 0, ctx)).toBeNull();
    expect(classifyTimelineActivityMessage(dispatch, 1, ctx)?.kind).toBe(
      "agent_dispatch",
    );
    expect(classifyTimelineActivityMessage(replyToHuman, 2, ctx)).toBeNull();
    expect(classifyTimelineActivityMessage(mentionsHuman, 3, ctx)).toBeNull();
    expect(classifyTimelineActivityMessage(withAttachment, 4, ctx)).toBeNull();
  });

  it("folds consecutive agent comms, notices, tasks, and memory updates into one stable group and splits on unread dividers or day changes", () => {
    const messages: TeamHubMessage[] = [
      makeMessage("m0", HUMAN, "2026-12-20T07:20:00Z", "Hello team"),
      makeAgentMentionMessage(
        "m1",
        COORDINATOR,
        SPECIALIST,
        "2026-12-20T07:25:00Z",
        "Wave 0 dispatch: build sharded locale loader",
      ),
      makeAgentMentionMessage(
        "m2",
        SPECIALIST,
        COORDINATOR,
        "2026-12-20T07:27:00Z",
        "PR #1849 green and MERGEABLE",
      ),
      makeMessage(
        "m3",
        COORDINATOR,
        "2026-12-20T07:28:00Z",
        "Neon Commander added Audit Scout to this Room.",
        {
          message_kind: "room_notice",
          notice: { member: REVIEWER, type: "member_added" },
        },
      ),
      makeAgentMentionMessage(
        "m4",
        COORDINATOR,
        REVIEWER,
        "2026-12-20T07:31:00Z",
        "Verify release gates on PR #1849",
      ),
      makeMessage(
        "m5",
        COORDINATOR,
        "2026-12-20T07:35:00Z",
        "All checks are green and ready for your merge.",
      ),
    ];

    const layout = buildActivityGroups(messages, {
      actorDisplayNames: ACTOR_DISPLAY_NAMES,
      actorKinds: ACTOR_KINDS,
      backgroundTasks: [
        makeTask(
          "task-1",
          "Phase 1 Wave 0 sharded locale loader",
          "2026-12-20T07:26:00Z",
          "running",
        ),
      ],
      currentActorId: HUMAN.id,
      memoryRevisions: [makeMemoryEvent("mem-1", "2026-12-20T07:29:00Z", 5, 0)],
      t: translate,
    });

    const group = layout.starts.get(1);
    expect(group).toBeDefined();
    expect(group?.mode).toBe("group");
    expect(group?.key).toBe("m1");
    expect(group?.entries.map((entry) => entry.kind)).toEqual([
      "agent_comm",
      "background_task",
      "agent_comm",
      "room_notice",
      "memory_update",
      "agent_comm",
    ]);
    expect(layout.covered).toEqual(new Set([2, 3, 4]));
    expect(layout.claimed.has(0)).toBe(false);
    expect(layout.claimed.has(5)).toBe(false);

    // Header icon stack caps at 3 distinct marks.
    const marks = selectHeaderIconMarks(group!.entries);
    expect(marks.length).toBeLessThanOrEqual(ACTIVITY_ICON_STACK_LIMIT);
    expect(marks).toHaveLength(3);

    // Unread divider splits the group cleanly without crossing the boundary.
    const splitLayout = buildActivityGroups(messages, {
      actorDisplayNames: ACTOR_DISPLAY_NAMES,
      actorKinds: ACTOR_KINDS,
      breakBeforeIndex: 3,
      currentActorId: HUMAN.id,
      t: translate,
    });
    expect(splitLayout.starts.get(1)?.messageIds).toEqual(["m1", "m2"]);
    expect(splitLayout.starts.get(3)?.messageIds).toEqual(["m3", "m4"]);
  });

  it("computes clean line diffs for memory revisions", () => {
    const diff = computeMemoryLineDiff(
      "Line A\nLine B\nLine C",
      "Line A\nLine C\nLine D",
    );
    expect(diff).toEqual([
      { kind: "removed", text: "Line B" },
      { kind: "added", text: "Line D" },
    ]);
  });
});

describe("AgentActivityGroup inside MessageTimeline", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders collapsed by default, expands with vertical timeline, and supports detail drill-down and jump callbacks", async () => {
    const onOpenDirectChat = vi.fn();
    const onOpenProfile = vi.fn();
    const onOpenThread = vi.fn();
    const onOpenAgentActivity = vi.fn();
    const onOpenAgentMemory = vi.fn();
    const onInspectTask = vi.fn();

    const messages: TeamHubMessage[] = [
      makeMessage(
        "m-greeting",
        SPECIALIST,
        "2026-12-20T07:24:00Z",
        "Hi! Which slice should we polish first?",
      ),
      makeAgentDispatch(
        "m-dispatch-1",
        "2026-12-20T07:25:00Z",
        "Wave 0 forge dispatch: sharded zh-CN locale loader\n\nPlease split large catalogs cleanly.",
      ),
      makeAgentMentionMessage(
        "m-comm-2",
        SPECIALIST,
        COORDINATOR,
        "2026-12-20T07:28:00Z",
        "PR #1849 green and MERGEABLE: sharded loader complete.",
      ),
      makeMessage(
        "m-notice-quiet",
        SPECIALIST,
        "2026-12-20T07:29:00Z",
        "Codex Builder read 2 pages on github.com using your signed-in browser.",
        {
          message_kind: "room_notice",
          notice: {
            page_count: 2,
            site_domain: "github.com",
            type: "web_site_access",
          },
        },
      ),
    ];

    const task = makeTask(
      "task-wave0",
      "Phase 1 Wave 0: sharded locale loader",
      "2026-12-20T07:26:00Z",
      "running",
      "Running vitest verification",
    );
    const memory = makeMemoryEvent("mem-rev-1", "2026-12-20T07:27:00Z", 5, 1);

    const { container } = renderTimeline(messages, {
      backgroundTasks: [task],
      directPeerId: SPECIALIST.id,
      memoryRevisions: [memory],
      onInspectTask,
      onOpenAgentActivity,
      onOpenAgentMemory,
      onOpenDirectChat,
      onOpenProfile,
      onOpenThread,
    });

    // Normal conversation message stays visible in main lane.
    expect(
      screen.getByText("Hi! Which slice should we polish first?"),
    ).toBeVisible();

    // Activity group starts collapsed with count and latest preview.
    const groupEl = container.querySelector('[data-activity-group="true"]');
    expect(groupEl).not.toBeNull();
    expect(groupEl).toHaveAttribute("data-activity-group-count", "5");
    expect(groupEl).toHaveAttribute("data-activity-group-expanded", "false");

    const toggleBtn = groupEl!.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(toggleBtn).toHaveTextContent("5 updates");
    // Stacked header icons capped at 3.
    expect(
      toggleBtn.querySelectorAll("[data-activity-stack-mark]").length,
    ).toBeLessThanOrEqual(3);
    // Timeline rows are hidden while collapsed.
    expect(
      container.querySelector('[data-activity-group-timeline="true"]'),
    ).toBeNull();

    // Clicking header expands the vertical timeline.
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    const timeline = container.querySelector(
      '[data-activity-group-timeline="true"]',
    );
    expect(timeline).not.toBeNull();
    expect(timeline!.querySelectorAll('[role="listitem"]').length).toBe(5);

    // Quiet notice row stays non-interactive (no button, no open arrow).
    const quietRow = timeline!.querySelector(
      '[data-activity-entry-id="m-notice-quiet"]',
    )!;
    expect(
      quietRow.querySelector('[data-activity-row-interactive="false"]'),
    ).not.toBeNull();
    expect(
      quietRow.querySelector('[data-activity-row-open-indicator="true"]'),
    ).toBeNull();

    // Clicking the delegated task row invokes onInspectTask directly.
    const taskButton = timeline!.querySelector(
      '[data-activity-entry-kind="background_task"] button',
    ) as HTMLButtonElement;
    fireEvent.click(taskButton);
    expect(onInspectTask).toHaveBeenCalledWith(task);

    // Clicking the Agent dispatch row opens the structured detail modal with jump actions.
    const dispatchButton = timeline!.querySelector(
      '[data-activity-entry-id="m-dispatch-1"] button',
    ) as HTMLButtonElement;
    fireEvent.click(dispatchButton);

    const detailBody = await screen.findByText(
      /Please split large catalogs cleanly\./,
    );
    expect(detailBody).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Open Neon Commander chat" }),
    );
    expect(onOpenDirectChat).toHaveBeenCalledWith(COORDINATOR.id);

    // Clicking the Memory updated row opens the memory diff detail & jumps to Agent Memory tab.
    const memoryButton = timeline!.querySelector(
      '[data-activity-entry-kind="memory_update"] button',
    ) as HTMLButtonElement;
    fireEvent.click(memoryButton);
    expect(await screen.findByText(/Prefer serial vitest runs/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Memory" }));
    expect(onOpenAgentMemory).toHaveBeenCalledWith(SPECIALIST);
  });

  it("updates incrementally in place when live agent comms arrive while preserving expanded state", () => {
    const initial: TeamHubMessage[] = [
      makeMessage("h1", HUMAN, "2026-12-20T07:20:00Z", "Coordinate wave 0"),
      makeAgentMentionMessage(
        "c1",
        COORDINATOR,
        SPECIALIST,
        "2026-12-20T07:21:00Z",
        "Dispatch step 1",
      ),
      makeAgentMentionMessage(
        "c2",
        SPECIALIST,
        COORDINATOR,
        "2026-12-20T07:22:00Z",
        "Step 1 in progress",
      ),
    ];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const makeTree = (msgs: TeamHubMessage[]) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MessageTimeline
            actorDisplayNames={ACTOR_DISPLAY_NAMES}
            actorKinds={ACTOR_KINDS}
            canLoadOlder={false}
            currentActorId={HUMAN.id}
            loadingOlder={false}
            messages={msgs}
            onCancel={vi.fn()}
            onCardDecision={vi.fn()}
            onCloseLinkedSource={vi.fn()}
            onOpenArtifact={vi.fn()}
            onOpenMessageFile={vi.fn()}
            onOpenProfile={vi.fn()}
            onRetry={vi.fn()}
            pendingMessages={[]}
            presentations={{}}
            tenantId={TENANT_ID}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const { container, rerender } = render(makeTree(initial));
    const toggleBtn = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toHaveTextContent("2 updates");

    // Expand group before live update arrives.
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");

    // Live incremental message appends to the same group.
    rerender(
      makeTree([
        ...initial,
        makeAgentMentionMessage(
          "c3",
          COORDINATOR,
          REVIEWER,
          "2026-12-20T07:23:00Z",
          "Run final audit checks",
        ),
      ]),
    );

    const updatedToggle = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(updatedToggle).toHaveTextContent("3 updates");
    expect(updatedToggle).toHaveAttribute("aria-expanded", "true");
    const timeline = container.querySelector(
      '[data-activity-group-timeline="true"]',
    )!;
    expect(
      within(timeline as HTMLElement).getByText("Run final audit checks"),
    ).toBeVisible();
  });

  it("auto-expands when focusedMessageId targets a message inside a collapsed group", () => {
    const messages: TeamHubMessage[] = [
      makeAgentMentionMessage(
        "c1",
        COORDINATOR,
        SPECIALIST,
        "2026-12-20T07:21:00Z",
        "First handoff message",
      ),
      makeAgentMentionMessage(
        "c2",
        SPECIALIST,
        COORDINATOR,
        "2026-12-20T07:22:00Z",
        "Target search hit message",
      ),
    ];

    const { container } = renderTimeline(messages, {
      focusedMessageHighlight: "search hit",
      focusedMessageId: "c2",
      focusedMessageNonce: 1,
    });

    const toggleBtn = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    const focusedRow = container.querySelector('[data-message-id="c2"]');
    expect(focusedRow).toHaveAttribute("data-focused", "true");
    expect(focusedRow).toHaveClass(
      "message-row-focused",
      "agent-activity-row-focused",
    );
    expect(focusedRow).toHaveAttribute("data-focus-pulse", "odd");
  });

  it("renders Simplified Chinese copy cleanly when language is zh-CN", async () => {
    await setLanguage("zh-CN");
    const messages: TeamHubMessage[] = [
      makeAgentMentionMessage(
        "c1",
        COORDINATOR,
        SPECIALIST,
        "2026-12-20T07:21:00Z",
        "Phase 1 Wave 0 dispatch",
      ),
      makeAgentMentionMessage(
        "c2",
        SPECIALIST,
        COORDINATOR,
        "2026-12-20T07:22:00Z",
        "PR #1849 verified",
      ),
    ];

    const { container } = renderTimeline(messages, {
      memoryRevisions: [
        makeMemoryEvent("mem-zh", "2026-12-20T07:23:00Z", 5, 0),
      ],
    });

    const toggleBtn = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toHaveTextContent("3 \u6761\u52a8\u6001");
    expect(toggleBtn).toHaveTextContent("\u8bb0\u5fc6\u5df2\u66f4\u65b0");
  });

  it("renders a standalone agent-to-agent message as a compact clickable row and supports profile-change & work-item drill-down", async () => {
    const onInspectWorkItem = vi.fn();
    const onOpenProfile = vi.fn();

    const singleDispatch = makeAgentDispatch(
      "single-dispatch",
      "2026-12-20T07:25:00Z",
      "Sync latest release branch before running checks.",
    );
    const { container, unmount } = renderTimeline([singleDispatch], {
      directPeerId: SPECIALIST.id,
      onOpenProfile,
    });
    const singleWrap = container.querySelector(
      '[data-activity-single-row="true"]',
    );
    expect(singleWrap).not.toBeNull();
    const rowBtn = singleWrap!.querySelector("button") as HTMLButtonElement;
    fireEvent.click(rowBtn);
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        /Sync latest release branch before running checks\./,
      ),
    ).toBeVisible();
    unmount();

    const workItem: TeamHubWorkItem = {
      assignees: [],
      created_at: "2026-12-20T07:26:00Z",
      created_by: COORDINATOR,
      description: "Verify release gates",
      explicit_access_grants: [],
      id: "wi-1",
      kind: "task",
      number: 1,
      origin_room_id: ROOM_ID,
      priority: "medium",
      referenced_actors: [],
      state: "waiting",
      tenant_id: TENANT_ID,
      title: "Phase 1 Wave 0 Gate",
      updated_at: "2026-12-20T07:26:00Z",
      updated_by: COORDINATOR,
      version: 1,
    };
    const profileChangeNotice = makeMessage(
      "notice-profile",
      COORDINATOR,
      "2026-12-20T07:25:00Z",
      "Neon Commander updated Codex Builder: description, instructions.",
      {
        message_kind: "room_notice",
        notice: {
          agent: SPECIALIST,
          changes: [
            {
              after: "Specialist builder",
              before: "General helper",
              field: "description",
            },
          ],
          initialized: false,
          instructions_changed: true,
          type: "agent_profile_changed",
        },
      },
    );

    const view2 = renderTimeline([profileChangeNotice], {
      onInspectWorkItem,
      onOpenProfile,
      workItems: [workItem],
    });
    const toggle = view2.container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    expect(toggle).toHaveTextContent("2 updates");
    fireEvent.click(toggle);

    const wiBtn = view2.container.querySelector(
      '[data-activity-entry-kind="work_item"] button',
    ) as HTMLButtonElement;
    fireEvent.click(wiBtn);
    expect(onInspectWorkItem).toHaveBeenCalledWith(workItem);

    const noticeBtn = view2.container.querySelector(
      '[data-activity-entry-id="notice-profile"] button',
    ) as HTMLButtonElement;
    fireEvent.click(noticeBtn);
    expect(await screen.findByText("Specialist builder")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "View in Agent Info" }));
    expect(onOpenProfile).toHaveBeenCalledWith(SPECIALIST.id);
  });

  it("keeps parallel public Agent replies to a visible coordinator message unfolded in the main lane", () => {
    const humanAsk = makeMessage(
      "h-parallel",
      HUMAN,
      "2026-12-20T07:20:00Z",
      "Please review this plan from both build and audit angles.",
    );
    const coordinatorReply = makeMessage(
      "c-coord",
      COORDINATOR,
      "2026-12-20T07:21:00Z",
      "Coordinating specialist reviews now.",
      { reply_to_message_id: humanAsk.id },
    );
    const builderReply = makeMessage(
      "c-builder",
      SPECIALIST,
      "2026-12-20T07:22:00Z",
      "Build review: looks clean and minimal.",
      { reply_to_message_id: coordinatorReply.id },
    );
    const auditReply = makeMessage(
      "c-audit",
      REVIEWER,
      "2026-12-20T07:23:00Z",
      "Audit review: no security regressions found.",
      { reply_to_message_id: coordinatorReply.id },
    );

    const { container } = renderTimeline([
      humanAsk,
      coordinatorReply,
      builderReply,
      auditReply,
    ]);

    expect(container.querySelector('[data-activity-group="true"]')).toBeNull();
    expect(
      screen.getByText("Build review: looks clean and minimal."),
    ).toBeVisible();
    expect(
      screen.getByText("Audit review: no security regressions found."),
    ).toBeVisible();
  });

  it("wires aria-controls to the expanded timeline and routes Open Thread and View Run Activity actions", async () => {
    const onOpenThread = vi.fn();
    const onOpenAgentActivity = vi.fn();
    const msg1 = makeAgentMentionMessage(
      "t-1",
      COORDINATOR,
      SPECIALIST,
      "2026-12-20T07:21:00Z",
      "Check release artifact hashes before signing.",
      {
        thread: {
          latest_reply_authors: [COORDINATOR, SPECIALIST],
          reply_count: 2,
          room_id: "thread-room-t-1",
        },
      },
    );
    const msg2 = makeAgentMentionMessage(
      "t-2",
      SPECIALIST,
      COORDINATOR,
      "2026-12-20T07:22:00Z",
      "Hashes verified across all 3 platforms.",
    );

    const { container } = renderTimeline([msg1, msg2], {
      onOpenAgentActivity,
      onOpenThread,
    });

    const toggleBtn = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    const controlledId = toggleBtn.getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();

    fireEvent.click(toggleBtn);
    const timeline = container.querySelector(
      '[data-activity-group-timeline="true"]',
    );
    expect(timeline?.getAttribute("id")).toBe(controlledId);

    const rowBtn = timeline!.querySelector(
      '[data-activity-entry-id="t-1"] button',
    ) as HTMLButtonElement;
    fireEvent.click(rowBtn);
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Open Thread (2)" }),
    );
    expect(onOpenThread).toHaveBeenCalledWith(msg1);

    fireEvent.click(rowBtn);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog2).getByRole("button", { name: "View run activity" }),
    );
    expect(onOpenAgentActivity).toHaveBeenCalledWith(COORDINATOR.id);
  });
});
