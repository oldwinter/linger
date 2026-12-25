import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActor,
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubRoom,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import archivedZhCN from "@/i18n/locales/lingerx/agent-task-sidebar-archived.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { applyTeamHubEventSignal } from "../../event-sync";
import { starterAgentInstructionsMessages } from "../../members/starter-agent-instructions.messages";
import {
  type AgentSettingsDestination,
  AgentTaskSidebarPanel,
} from "./agent-task-sidebar-panel";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-dm-codex";
const HUMAN_ID = "actor-jenny";
const AGENT_ID = "actor-codex";

const AGENT_ACTOR: TeamHubActor = {
  created_at: "2026-12-01T00:00:00Z",
  display_name: "Codex",
  handle: "codex",
  id: AGENT_ID,
  kind: "agent",
  tenant_id: TENANT_ID,
};

function makeItem(
  overrides: Partial<TeamHubWorkItem> & {
    id: string;
    number: number;
    title: string;
  },
): TeamHubWorkItem {
  const now = "2026-12-12T09:26:00Z";
  return {
    assignees: [
      {
        actor: {
          display_name: "Codex",
          id: AGENT_ID,
          kind: "agent",
          tenant_id: TENANT_ID,
        },
        assigned_at: now,
        assigned_by: {
          display_name: "Jenny",
          id: HUMAN_ID,
          kind: "human",
          tenant_id: TENANT_ID,
        },
      },
    ],
    created_at: "2026-12-12T08:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Ship the verified rollout safely.",
    explicit_access_grants: [],
    kind: "issue",
    origin_room_id: ROOM_ID,
    origin_room_name: "Codex",
    priority: "medium",
    referenced_actors: [],
    state: "in_progress",
    tenant_id: TENANT_ID,
    updated_at: now,
    updated_by: {
      display_name: "Codex",
      id: AGENT_ID,
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    version: 1,
    ...overrides,
  };
}

function makeDecision(
  overrides: Partial<TeamHubNeedsYouDecisionItem> = {},
): TeamHubNeedsYouDecisionItem {
  return {
    alter_ego_task_id: "wi-needs",
    card: {
      card_type: "personal_notice",
      decision_id: "dec-1",
      decision_owner: {
        display_name: "Jenny",
        id: HUMAN_ID,
        kind: "human",
      },
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "q-deploy",
            input: "radio",
            options: [
              { id: "canary", label: "Deploy to canary first" },
              { id: "full", label: "Roll out to 100% now" },
            ],
            prompt: "Should we start with canary rollout?",
          },
        ],
      },
      requester: {
        display_name: "Codex",
        id: AGENT_ID,
        kind: "agent",
      },
      status: "pending",
      title: "Confirm canary rollout",
      version: 1,
    },
    created_at: "2026-12-12T09:20:00Z",
    decision_id: "dec-1",
    message_id: "msg-dec-1",
    room_id: ROOM_ID,
    room_kind: "direct",
    room_member_decision_allowed: false,
    room_name: "Codex",
    snoozed: false,
    ...overrides,
  };
}

function setupRuntime(options?: {
  blockCloseWithOpenWork?: boolean;
  decisions?: TeamHubNeedsYouDecisionItem[];
  items?: TeamHubWorkItem[];
  lookAroundEnabled?: boolean;
  memoryUpdatedAt?: string | null;
  room?: Partial<TeamHubRoom>;
  routines?: TeamHubRoutine[];
  suggestions?: {
    id: string;
    summary: string;
    title: string;
  }[];
}) {
  const runtime = createTestTeamHubRuntime();
  const state = {
    comments: new Map<string, { body: string; id: string }[]>(),
    decisions: [...(options?.decisions ?? [makeDecision()])],
    items: [
      ...(options?.items ?? [
        makeItem({
          goal_id: "goal-1",
          goal_title: "Zero-regression v0.5 release",
          id: "wi-needs",
          number: 69,
          state: "in_progress",
          title: "Confirm canary rollout",
          updated_at: "2026-12-12T09:26:00Z",
        }),
        makeItem({
          external_links: [
            {
              kind: "pr",
              label: "oldwinter/linger#826",
              status: "open",
              url: "https://github.com/oldwinter/linger/pull/826",
            },
          ],
          id: "wi-progress",
          number: 71,
          state: "in_progress",
          title: "Sync upstream fixes and verify checks",
          updated_at: "2026-12-12T09:25:00Z",
        }),
        makeItem({
          id: "wi-waiting",
          number: 74,
          state: "waiting",
          title: "Wait for mobile QA emulator pass",
          updated_at: "2026-12-12T09:23:00Z",
          wait_reason: "Emulator smoke test",
          wake_source: "github:pr#826",
        }),
        makeItem({
          id: "wi-planned",
          number: 76,
          state: "open",
          title: "Draft changelog highlights",
          updated_at: "2026-12-12T09:15:00Z",
        }),
        makeItem({
          id: "wi-closed",
          number: 68,
          resolution: "completed",
          state: "resolved",
          title: "Repair Pi models.json schema",
          updated_at: "2026-12-12T09:00:00Z",
        }),
      ]),
    ],
    routines: [...(options?.routines ?? [])],
    suggestions: (options?.suggestions ?? []).map((entry) => ({
      agent_actor_id: AGENT_ID,
      category: "pr_review" as const,
      created_at: "2026-12-12T09:00:00Z",
      dedupe_key: `key-${entry.id}`,
      id: entry.id,
      priority: "medium" as const,
      status: "open" as const,
      summary: entry.summary,
      tenant_id: TENANT_ID,
      title: entry.title,
      updated_at: "2026-12-12T09:00:00Z",
    })),
  };

  const spies = {
    commentBodies: [] as string[],
    decisionSubmissions: [] as unknown[],
    dismissedSuggestions: [] as string[],
    lookAroundTriggered: 0,
    promotedSuggestions: [] as string[],
    routineToggles: [] as { enabled: boolean; id: string }[],
    snoozePatches: [] as unknown[],
    transitions: [] as unknown[],
  };

  runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: HUMAN_ID,
      kind: "human" as const,
      tenant_id: TENANT_ID,
    },
    direct_peer: AGENT_ACTOR,
    direct_peer_active: true,
    direct_peer_archived: false,
    id: ROOM_ID,
    kind: "direct" as const,
    latest_room_seq: 0,
    name: "Codex",
    read_through_room_seq: 0,
    tenant_id: TENANT_ID,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T09:00:00Z",
    ...options?.room,
  }));

  runtime.server.on("GET", "/v0/rooms/{roomId}/work-items", () => ({
    items: state.items,
    page: { has_more: false },
  }));

  runtime.server.on("GET", "/v0/work-items/{workItemId}", ({ params }) => {
    const found = state.items.find((item) => item.id === params.workItemId);
    return found ?? state.items[0];
  });

  runtime.server.on(
    "GET",
    "/v0/work-items/{workItemId}/timeline",
    ({ params }) => ({
      items: (state.comments.get(params.workItemId!) ?? []).map((comment) => ({
        comment: {
          author: {
            display_name: "Jenny",
            id: HUMAN_ID,
            kind: "human",
            tenant_id: TENANT_ID,
          },
          body: comment.body,
          created_at: "2026-12-12T09:28:00Z",
          id: comment.id,
          segments: [{ content: comment.body, type: "text" }],
          tenant_id: TENANT_ID,
          updated_at: "2026-12-12T09:28:00Z",
          version: 1,
          work_item_id: params.workItemId,
        },
        type: "comment",
      })),
      page: { has_more: false },
    }),
  );

  runtime.server.on(
    "POST",
    "/v0/work-items/{workItemId}/comments",
    ({ body, params }) => {
      const payload = body as { body: string };
      spies.commentBodies.push(payload.body);
      const id = `cmt-${spies.commentBodies.length}`;
      const list = state.comments.get(params.workItemId!) ?? [];
      list.push({ body: payload.body, id });
      state.comments.set(params.workItemId!, list);
      return {
        author: {
          display_name: "Jenny",
          id: HUMAN_ID,
          kind: "human",
          tenant_id: TENANT_ID,
        },
        body: payload.body,
        created_at: "2026-12-12T09:29:00Z",
        id,
        segments: [{ content: payload.body, type: "text" }],
        tenant_id: TENANT_ID,
        updated_at: "2026-12-12T09:29:00Z",
        version: 1,
        work_item_id: params.workItemId,
      };
    },
  );

  runtime.server.on(
    "POST",
    "/v0/work-items/{workItemId}/transitions",
    ({ body, params }) => {
      const payload = body as {
        force?: boolean;
        force_reason?: string;
        resolution?: TeamHubWorkItem["resolution"];
        state: TeamHubWorkItem["state"];
      };
      if (
        options?.blockCloseWithOpenWork &&
        payload.state === "resolved" &&
        !payload.force
      ) {
        return new Response(
          JSON.stringify({
            error: {
              code: "WORK_ITEM_HAS_OPEN_WORK",
              details: [
                {
                  code: "pending_decision",
                  field: "decisions",
                  reason: "dec-1",
                },
                {
                  code: "open_child_work_item",
                  field: "children",
                  reason: "#78 Verify child task [in_progress] (wi-child)",
                },
              ],
              message: "work item has open work blocking close",
              request_id: "req-close-guard",
            },
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 409,
          },
        );
      }
      spies.transitions.push({ id: params.workItemId, ...payload });
      const idx = state.items.findIndex(
        (item) => item.id === params.workItemId,
      );
      const current = state.items[idx]!;
      const updated: TeamHubWorkItem = {
        ...current,
        resolution:
          payload.state === "resolved" ? payload.resolution : undefined,
        state: payload.state,
        version: current.version + 1,
      };
      state.items[idx] = updated;
      return updated;
    },
  );

  runtime.server.on(
    "PATCH",
    "/v0/work-items/{workItemId}",
    ({ body, params }) => {
      const payload = body as {
        clear_snooze?: boolean;
        snoozed_until?: string;
      };
      spies.snoozePatches.push({ id: params.workItemId, ...payload });
      const idx = state.items.findIndex(
        (item) => item.id === params.workItemId,
      );
      const current = state.items[idx]!;
      const updated: TeamHubWorkItem = {
        ...current,
        snoozed_until: payload.clear_snooze
          ? undefined
          : (payload.snoozed_until ?? current.snoozed_until),
        version: current.version + 1,
      };
      state.items[idx] = updated;
      return updated;
    },
  );

  runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => {
    const inbox: TeamHubNeedsYouInbox = {
      counts: {
        needs_you: state.decisions.filter((d) => d.card.status === "pending")
          .length,
        snoozed: 0,
        waiting: 0,
      },
      decisions: state.decisions,
      generated_at: "2026-12-12T09:30:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };
    return inbox;
  });

  runtime.server.on(
    "POST",
    "/v0/decisions/{decisionId}",
    ({ body, params }) => {
      spies.decisionSubmissions.push({ body, id: params.decisionId });
      const target = state.decisions.find(
        (d) => d.decision_id === params.decisionId,
      )!;
      state.decisions = state.decisions.filter(
        (d) => d.decision_id !== params.decisionId,
      );
      return {
        author: {
          display_name: "Codex",
          id: AGENT_ID,
          kind: "agent",
          tenant_id: TENANT_ID,
        },
        card: {
          ...target.card,
          status: "answered",
          version: target.card.version + 1,
        },
        created_at: "2026-12-12T09:20:00Z",
        id: target.message_id,
        raw_message: "Answered",
        room_id: target.room_id,
        segments: [{ content: "Answered", type: "text" }],
        tenant_id: TENANT_ID,
      };
    },
  );

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/memory",
    () => ({
      agent_actor_id: AGENT_ID,
      journal_months: [],
      memory: "- Release cadence is weekly.",
      revision: 3,
      summary: "Release notes",
      updated_at:
        options?.memoryUpdatedAt === undefined
          ? "2026-12-12T08:30:00Z"
          : (options.memoryUpdatedAt ?? ""),
    }),
  );

  runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
    items: state.routines,
    page: { has_more: false },
  }));

  runtime.server.on("PATCH", "/v0/routines/{routineId}", ({ body, params }) => {
    const payload = body as { enabled: boolean };
    spies.routineToggles.push({
      enabled: payload.enabled,
      id: params.routineId!,
    });
    const idx = state.routines.findIndex((r) => r.id === params.routineId);
    const current = state.routines[idx]!;
    const updated = {
      ...current,
      enabled: payload.enabled,
      revision: current.revision + 1,
    };
    state.routines[idx] = updated;
    return updated;
  });

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
    () => ({
      active_hours_end: 20,
      active_hours_start: 8,
      agent_actor_id: AGENT_ID,
      cadence_preset: "weekdays_4h",
      consecutive_failures: 0,
      created_at: "2026-12-01T00:00:00Z",
      enabled: options?.lookAroundEnabled ?? true,
      interval_hours: 4,
      last_status: "succeeded",
      max_duration_sec: 600,
      scope_channels: [],
      scope_repos: [],
      tenant_id: TENANT_ID,
      timezone: "UTC",
      updated_at: "2026-12-12T09:00:00Z",
    }),
  );

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
    () => ({
      items: state.suggestions,
    }),
  );

  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around/run",
    () => {
      spies.lookAroundTriggered += 1;
      return {
        accepted: true,
        config: {
          active_hours_end: 20,
          active_hours_start: 8,
          agent_actor_id: AGENT_ID,
          cadence_preset: "weekdays_4h",
          consecutive_failures: 0,
          created_at: "2026-12-01T00:00:00Z",
          enabled: true,
          interval_hours: 4,
          last_status: "queued",
          max_duration_sec: 600,
          scope_channels: [],
          scope_repos: [],
          tenant_id: TENANT_ID,
          timezone: "UTC",
          updated_at: "2026-12-12T09:30:00Z",
        },
      };
    },
  );

  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
    ({ params }) => {
      const suggestionId = params.suggestionId!;
      spies.promotedSuggestions.push(suggestionId);
      const found = state.suggestions.find((s) => s.id === suggestionId)!;
      state.suggestions = state.suggestions.filter(
        (s) => s.id !== suggestionId,
      );
      const created = makeItem({
        id: `wi-promoted-${suggestionId}`,
        number: 80,
        state: "open",
        title: found.title,
      });
      state.items.unshift(created);
      return {
        suggestion: { ...found, status: "promoted" },
        work_item_id: created.id,
        work_item_number: created.number,
      };
    },
  );

  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/dismiss",
    ({ params }) => {
      const suggestionId = params.suggestionId!;
      spies.dismissedSuggestions.push(suggestionId);
      const found = state.suggestions.find((s) => s.id === suggestionId)!;
      state.suggestions = state.suggestions.filter(
        (s) => s.id !== suggestionId,
      );
      return { ...found, status: "dismissed" };
    },
  );

  return { runtime, spies, state };
}

function renderPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  props?: {
    onOpenAgentSettings?: (tab?: AgentSettingsDestination) => void;
    groupRoom?: boolean;
    queryClient?: QueryClient;
    roomArchived?: boolean;
  },
) {
  const queryClient =
    props?.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const onOpenAgentSettings =
    props?.onOpenAgentSettings ??
    vi.fn<(tab?: AgentSettingsDestination) => void>();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AgentTaskSidebarPanel
            agentActor={props?.groupRoom ? undefined : AGENT_ACTOR}
            currentActorId={HUMAN_ID}
            isDirectRoom={!props?.groupRoom}
            mentionOptions={[AGENT_ACTOR]}
            onOpenAgentSettings={onOpenAgentSettings}
            roomArchived={props?.roomArchived}
            roomId={ROOM_ID}
            roomName={props?.groupRoom ? "Planning" : "Codex"}
            tenantId={TENANT_ID}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...result, onOpenAgentSettings, queryClient };
}

describe("AgentTaskSidebarPanel", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it.each(["en", "zh-CN"] as const)(
    "shows an archived subtitle in %s even without an active registration",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({ decisions: [], items: [] });
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }));
      renderPanel(runtime, { roomArchived: true });
      const subtitle = language === "en" ? "Archived" : zhCN.chat.roomArchived;
      expect(await screen.findByTitle(subtitle)).toHaveTextContent(subtitle);
    },
  );

  it("renders status groups in priority order and hides empty groups", async () => {
    const { runtime } = setupRuntime();
    renderPanel(runtime);

    expect(
      await screen.findByTestId("agent-task-group-needs_you"),
    ).toBeVisible();

    const groupElements = screen
      .getByTestId("agent-task-sidebar-list")
      .querySelectorAll<HTMLElement>("[data-group]");
    expect([...groupElements].map((el) => el.dataset.group)).toEqual([
      "needs_you",
      "in_progress",
      "waiting",
      "planned",
      "closed",
    ]);

    expect(screen.getByText("#69")).toBeVisible();
    expect(screen.getByText("#71")).toBeVisible();
    expect(screen.getByText("#74")).toBeVisible();
    expect(screen.getByText("#76")).toBeVisible();
    expect(screen.getByText("#68")).toBeVisible();
  });

  it.each(["en", "zh-CN"] as const)(
    "names same-title row actions by work item and guards resolution from voice commands (%s)",
    async (language) => {
      await setLanguage(language);
      const items = [
        makeItem({ id: "wi-first", number: 71, title: "Review notes" }),
        makeItem({ id: "wi-second", number: 72, title: "Review notes" }),
      ];
      const { runtime } = setupRuntime({ decisions: [], items });
      renderPanel(runtime);
      await screen.findByTestId("agent-task-group-in_progress");

      const actions =
        language === "en"
          ? {
              rowActionDone: "Mark completed",
              rowActionSnooze: "Snooze",
              rowActionClose: "Close as not planned",
            }
          : zhCN.agentTaskSidebar;
      for (const item of items) {
        const row = screen.getByTestId(`agent-task-row-${item.id}`);
        const button = (action: string) =>
          screen.getByRole("button", {
            name: `${action} #${item.number} · ${item.title}`,
          });
        const done = button(actions.rowActionDone);
        const close = button(actions.rowActionClose);
        expect(row).toContainElement(done);
        expect(row).toContainElement(button(actions.rowActionSnooze));
        expect(row).toContainElement(close);
        expect(done).toHaveAttribute("title", actions.rowActionDone);
        expect(close).toHaveAttribute("title", actions.rowActionClose);
        expect(done).toHaveAttribute("data-voice-risk", "never");
        expect(close).toHaveAttribute("data-voice-risk", "never");
        expect(close).not.toHaveAttribute("data-voice-close");
      }
    },
  );

  it("hides groups that have no items", async () => {
    const { runtime } = setupRuntime({
      decisions: [],
      items: [
        makeItem({
          id: "wi-only-progress",
          number: 71,
          state: "in_progress",
          title: "Active work only",
        }),
      ],
    });
    renderPanel(runtime);

    expect(
      await screen.findByTestId("agent-task-group-in_progress"),
    ).toBeVisible();
    expect(screen.queryByTestId("agent-task-group-needs_you")).toBeNull();
    expect(screen.queryByTestId("agent-task-group-waiting")).toBeNull();
    expect(screen.queryByTestId("agent-task-group-planned")).toBeNull();
    expect(screen.queryByTestId("agent-task-group-closed")).toBeNull();
  });

  it("filters items by status and #number search inside the filter popover", async () => {
    const { runtime } = setupRuntime();
    renderPanel(runtime);

    await screen.findByTestId("agent-task-row-wi-progress");

    fireEvent.click(screen.getByTestId("agent-task-filter-button"));
    const popover = screen.getByTestId("agent-task-filter-popover");

    fireEvent.click(within(popover).getByRole("button", { name: /Waiting/i }));
    expect(screen.getByTestId("agent-task-row-wi-waiting")).toBeVisible();
    expect(screen.queryByTestId("agent-task-row-wi-progress")).toBeNull();

    // Clear filter and search by #number
    fireEvent.click(
      within(popover).getByRole("button", { name: "Clear filters" }),
    );
    const search = within(popover).getByRole("textbox", {
      name: "Search items by title or number",
    });
    fireEvent.change(search, { target: { value: "#68" } });
    expect(screen.getByTestId("agent-task-row-wi-closed")).toBeVisible();
    expect(screen.queryByTestId("agent-task-row-wi-progress")).toBeNull();
  });

  it("opens inline Detail View, submits a Needs You quick-reply decision, transitions status, snoozes, comments, and returns to list", async () => {
    const { runtime, spies } = setupRuntime();
    renderPanel(runtime);

    const row = await screen.findByTestId("agent-task-row-wi-needs");
    fireEvent.click(within(row).getByRole("button", { name: /^Open #69 / }));

    const detail = await screen.findByTestId("agent-task-item-detail");
    expect(
      within(detail).getByText("Zero-regression v0.5 release"),
    ).toBeVisible();
    expect(
      within(detail).getByText("Should we start with canary rollout?"),
    ).toBeVisible();

    // 1-click quick-reply submission on the structured question card
    fireEvent.click(
      within(detail).getByRole("button", { name: /Deploy to canary first/ }),
    );
    await waitFor(() => expect(spies.decisionSubmissions).toHaveLength(1));

    // Snooze via Snooze preset menu
    fireEvent.click(within(detail).getByRole("button", { name: "Snooze" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Tomorrow" }));
    await waitFor(() => expect(spies.snoozePatches).toHaveLength(1));

    // Post comment
    const commentInput = within(detail).getByLabelText("Add a comment");
    fireEvent.change(commentInput, {
      target: { value: "Proceed once canary metrics stabilize." },
    });
    fireEvent.click(within(detail).getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(spies.commentBodies).toEqual([
        "Proceed once canary metrics stabilize.",
      ]),
    );

    // Close item
    fireEvent.click(within(detail).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(spies.transitions).toContainEqual(
        expect.objectContaining({
          id: "wi-needs",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );

    // Return to list
    fireEvent.click(within(detail).getByRole("button", { name: "Back" }));
    expect(await screen.findByTestId("agent-task-sidebar-list")).toBeVisible();
  });

  it.each(["en", "zh-CN"] as const)(
    "uses Room copy and exposes creation without hover in empty group chats (%s)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        items: [],
        decisions: [],
        routines: [],
      });
      renderPanel(runtime, { groupRoom: true });
      expect(
        await screen.findByText(
          language === "en"
            ? "Nothing is happening in this room."
            : zhCN.roomActions.roomWorkIdle,
        ),
      ).toBeVisible();
      expect(screen.queryByTestId("agent-tidy-memory-row")).toBeNull();
      const prompt = screen.getByTestId("agent-automations-empty-prompt");
      expect(prompt).toHaveClass("px-2");
      expect(prompt).not.toHaveClass("pl-8");
      expect(prompt).toHaveTextContent(
        language === "en"
          ? "No automations in this room yet."
          : zhCN.routines.emptyTitle,
      );
      const button = screen.getByRole("button", {
        name:
          language === "en"
            ? "New Automation"
            : zhCN.agentTaskSidebar.newRoutine,
      });
      expect(button).toBeVisible();
      expect(button).not.toHaveClass("opacity-0");
      fireEvent.click(button);
      expect(await screen.findByRole("dialog")).toBeVisible();
    },
  );

  it("renders bottom Automations (Tidy memory + empty prompt / routines) and Up Next (Start, Dismiss, Look now)", async () => {
    const { runtime, spies } = setupRuntime({
      routines: [],
      suggestions: [
        {
          id: "sug-1",
          summary: "PR #826 has new review comments waiting.",
          title: "Review PR #826 feedback",
        },
        {
          id: "sug-2",
          summary: "Nightly test flake detected.",
          title: "Investigate flaky mobile sync test",
        },
      ],
    });
    const onOpenAgentSettings =
      vi.fn<(tab?: AgentSettingsDestination) => void>();
    renderPanel(runtime, { onOpenAgentSettings });

    // Tidy memory row + empty Automations helper prompt
    const tidyRow = await screen.findByTestId("agent-tidy-memory-row");
    expect(tidyRow).toHaveTextContent("Tidy memory");
    expect(
      screen.getByTestId("agent-automations-empty-prompt"),
    ).toHaveTextContent(
      "Ask Codex in chat to run something on a schedule or when something happens.",
    );

    fireEvent.click(tidyRow);
    expect(onOpenAgentSettings).toHaveBeenCalledWith("memory");

    // Settings gear button in header opens basic Agent settings
    fireEvent.click(screen.getByTestId("agent-task-settings-button"));
    expect(onOpenAgentSettings).toHaveBeenCalledWith("basic");

    // Up Next suggestions: Start, Dismiss, Look now
    const upNext = await screen.findByTestId("agent-task-up-next-section");
    expect(within(upNext).getByText("Review PR #826 feedback")).toBeVisible();

    fireEvent.click(within(upNext).getByRole("button", { name: "Look now" }));
    await waitFor(() => expect(spies.lookAroundTriggered).toBe(1));

    const sug2 = within(upNext).getByTestId("up-next-suggestion-sug-2");
    fireEvent.click(within(sug2).getByRole("button", { name: /Dismiss/ }));
    await waitFor(() => expect(spies.dismissedSuggestions).toEqual(["sug-2"]));

    const sug1 = within(upNext).getByTestId("up-next-suggestion-sug-1");
    fireEvent.click(within(sug1).getByRole("button", { name: "Start" }));
    await waitFor(() => expect(spies.promotedSuggestions).toEqual(["sug-1"]));
  });

  it("refreshes the sidebar live when a work_item.changed SSE event arrives", async () => {
    const { runtime, state } = setupRuntime({ decisions: [], items: [] });
    const { queryClient } = renderPanel(runtime);

    expect(await screen.findByText("No items yet")).toBeVisible();

    state.items.push(
      makeItem({
        id: "wi-live",
        number: 99,
        state: "in_progress",
        title: "Live SSE work item",
      }),
    );

    await applyTeamHubEventSignal(queryClient, {
      event: {
        occurred_at: "2026-12-12T09:31:00Z",
        event_id: "evt-1",
        event_type: "work_item.changed",
        payload: {
          kind: "work_item.changed",
          version: state.items[0]!.version,
          work_item_id: state.items[0]!.id,
        },
        room_id: ROOM_ID,
        room_seq: 10,
        tenant_id: TENANT_ID,
      },
      type: "room.event",
    });

    const liveRow = await screen.findByTestId("agent-task-row-wi-live");
    expect(liveRow).toBeVisible();
    expect(within(liveRow).getByText("Live SSE work item")).toBeVisible();
    expect(within(liveRow).getByText("#99")).toBeVisible();
  });

  it("renders active routines in Automations and toggles pause/resume", async () => {
    const routine: TeamHubRoutine = {
      cadence: {
        hour: 9,
        kind: "daily",
        minute: 0,
        timezone: "UTC",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: HUMAN_ID,
      enabled: true,
      id: "routine-morning",
      instruction: "Summarize overnight CI and PR reviews",
      mention_actor_id: AGENT_ID,
      name: "Morning CI digest",
      next_run_at: "2026-12-13T09:00:00Z",
      revision: 1,
      room_id: ROOM_ID,
      updated_at: "2026-12-01T00:00:00Z",
    };
    const { runtime, spies } = setupRuntime({ routines: [routine] });
    renderPanel(runtime);

    const row = await screen.findByTestId("agent-routine-row-routine-morning");
    expect(row).toHaveTextContent("Morning CI digest");
    expect(screen.queryByTestId("agent-automations-empty-prompt")).toBeNull();

    fireEvent.click(
      within(row).getByRole("button", {
        name: "Pause automation: Morning CI digest",
      }),
    );
    await waitFor(() =>
      expect(spies.routineToggles).toEqual([
        { enabled: false, id: "routine-morning" },
      ]),
    );
  });

  it("displays parent/child hierarchy, deliverables, and handles Close Guard force-close with reason", async () => {
    const parent = makeItem({
      child_work_items: [
        {
          id: "wi-child",
          number: 78,
          state: "in_progress",
          title: "Verify child task",
        },
        {
          id: "wi-child-done",
          number: 79,
          resolution: "completed",
          state: "resolved",
          title: "Shipped subtask",
        },
      ],
      deliverables: [
        {
          kind: "pr",
          label: "PR #850",
          ref: "https://github.com/oldwinter/linger/pull/850",
          summary: "Main rollout PR",
        },
        {
          kind: "report",
          label: "Audit report",
          ref: "docs/audit.md",
        },
      ],
      id: "wi-parent",
      number: 77,
      state: "in_progress",
      title: "Coordinate Phase 3A",
    });
    const child = makeItem({
      id: "wi-child",
      number: 78,
      parent_work_item: {
        id: "wi-parent",
        number: 77,
        state: "in_progress",
        title: "Coordinate Phase 3A",
      },
      parent_work_item_id: "wi-parent",
      state: "in_progress",
      title: "Verify child task",
    });

    const { runtime, spies } = setupRuntime({
      blockCloseWithOpenWork: true,
      decisions: [],
      items: [parent, child],
    });
    renderPanel(runtime);

    const parentRow = await screen.findByTestId("agent-task-row-wi-parent");
    fireEvent.click(
      within(parentRow).getByRole("button", { name: /^Open #77 / }),
    );
    const detail = await screen.findByTestId("agent-task-item-detail");

    // Hierarchy and deliverables render cleanly.
    const hierarchy = within(detail).getByTestId(
      "agent-task-hierarchy-section",
    );
    expect(within(hierarchy).getByText("1 / 2 done")).toBeVisible();
    expect(within(hierarchy).getByText("Verify child task")).toBeVisible();

    const deliverables = within(detail).getByTestId(
      "agent-task-deliverables-section",
    );
    expect(within(deliverables).getByText("PR #850")).toBeVisible();
    expect(within(deliverables).getByText("docs/audit.md")).toBeVisible();

    // Clicking Close triggers WORK_ITEM_HAS_OPEN_WORK Close Guard banner.
    fireEvent.click(within(detail).getByRole("button", { name: "Close" }));
    const banner = await within(detail).findByTestId("close-guard-banner");
    expect(banner).toHaveTextContent("Open work is blocking close");
    expect(banner).toHaveTextContent("Pending decision (dec-1)");
    expect(banner).toHaveTextContent("#78 Verify child task");

    // Expand Force close with reason form and submit.
    fireEvent.click(
      within(banner).getByRole("button", { name: "Force close with reason" }),
    );
    const confirmBtn = within(banner).getByRole("button", {
      name: "Confirm force close",
    });
    expect(confirmBtn).toBeDisabled();
    fireEvent.change(within(banner).getByLabelText("Force close reason"), {
      target: { value: "Verified out of band" },
    });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(spies.transitions).toContainEqual(
        expect.objectContaining({
          force: true,
          force_reason: "Verified out of band",
          id: "wi-parent",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );
    await waitFor(() =>
      expect(within(detail).queryByTestId("close-guard-banner")).toBeNull(),
    );

    // Click child sub-item to navigate to child detail and confirm parent link.
    fireEvent.click(
      within(
        within(detail).getByTestId("agent-task-hierarchy-section"),
      ).getByRole("button", { name: /Verify child task/ }),
    );
    await waitFor(() => expect(within(detail).getByText("#78")).toBeVisible());
    expect(
      within(
        within(detail).getByTestId("agent-task-hierarchy-section"),
      ).getByRole("button", { name: /Coordinate Phase 3A/ }),
    ).toBeVisible();
  });

  it("shows App Listeners in AgentTaskAutomationsSection and active_automations wake pills on Waiting items", async () => {
    const listenerRoutine: TeamHubRoutine = {
      created_at: "2026-12-02T00:00:00Z",
      created_by_actor_id: AGENT_ID,
      enabled: true,
      id: "routine-gmail-listener",
      instruction: "Triage incoming Gmail threads",
      listener: { app: "gmail" },
      mention_actor_id: AGENT_ID,
      name: "Gmail Inbox Watch",
      revision: 2,
      room_id: ROOM_ID,
      updated_at: "2026-12-02T00:00:00Z",
    };

    const waitingWithAuto = makeItem({
      active_automations: [
        {
          cadence_kind: "once_wait",
          enabled: true,
          id: "auto-pr-wake",
          name: "PR #826 CI Check",
          next_run_at: "2026-12-12T12:00:00Z",
          room_id: ROOM_ID,
        },
      ],
      id: "wi-waiting-auto",
      number: 91,
      state: "waiting",
      title: "Await release CI sign-off",
      wait_reason: "Waiting for GitHub workflow",
    });

    const { runtime, spies } = setupRuntime({
      decisions: [],
      items: [waitingWithAuto],
      routines: [listenerRoutine],
    });
    renderPanel(runtime);

    // App Listener is visible (no longer silently filtered out) and can be paused
    const listenerRow = await screen.findByTestId(
      "agent-routine-row-routine-gmail-listener",
    );
    expect(listenerRow).toHaveTextContent("Gmail Inbox Watch");
    expect(listenerRow).toHaveTextContent("Listening");
    fireEvent.click(
      within(listenerRow).getByRole("button", {
        name: "Pause automation: Gmail Inbox Watch",
      }),
    );
    await waitFor(() =>
      expect(spies.routineToggles).toEqual([
        { enabled: false, id: "routine-gmail-listener" },
      ]),
    );

    // Open Waiting work item and verify active_automations wake dependency pill renders
    const waitingRow = await screen.findByTestId(
      "agent-task-row-wi-waiting-auto",
    );
    fireEvent.click(
      within(waitingRow).getByRole("button", { name: /^Open #91 / }),
    );
    const detail = await screen.findByTestId("agent-task-item-detail");
    const wakeBox = within(detail).getByTestId("work-item-active-automations");
    expect(wakeBox).toHaveTextContent("Wake automations");
    expect(
      within(wakeBox).getByTestId("work-item-active-automation-auto-pr-wake"),
    ).toHaveTextContent("PR #826 CI Check");
  });

  it("hides early-matched once_wait routines (enabled=false, event_triggered, future run_at) as completed instead of paused", async () => {
    const earlyMatchedWait: TeamHubRoutine = {
      cadence: {
        kind: "once_wait",
        run_at: "2027-01-10T12:00:00Z",
        timezone: "UTC",
        wait_event_key: "oldwinter/linger#77",
        wait_event_source: "github",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: AGENT_ID,
      enabled: false,
      id: "routine-early-matched",
      instruction: "Report PR merge",
      last_fire_status: "event_triggered",
      mention_actor_id: AGENT_ID,
      name: "Early matched wait",
      revision: 2,
      room_id: ROOM_ID,
      updated_at: "2026-12-12T10:00:00Z",
    };
    const manuallyPausedWait: TeamHubRoutine = {
      ...earlyMatchedWait,
      id: "routine-paused-wait",
      last_fire_status: undefined,
      name: "Manually paused wait",
    };
    const { runtime } = setupRuntime({
      decisions: [],
      items: [],
      routines: [earlyMatchedWait, manuallyPausedWait],
    });
    renderPanel(runtime);

    expect(
      await screen.findByTestId("agent-routine-row-routine-paused-wait"),
    ).toHaveTextContent("Paused");
    expect(
      screen.queryByTestId("agent-routine-row-routine-early-matched"),
    ).toBeNull();
  });

  it("renders routines with Go null name and instruction without throwing TypeError (#1353)", async () => {
    const nullFieldsRoutine: TeamHubRoutine = {
      cadence: {
        kind: "daily",
        hour: 9,
        minute: 0,
        timezone: "UTC",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: AGENT_ID,
      enabled: true,
      id: "routine-null-fields",
      instruction: null as unknown as string,
      mention_actor_id: AGENT_ID,
      name: null as unknown as string,
      revision: 1,
      room_id: ROOM_ID,
      updated_at: "2026-12-12T10:00:00Z",
    };
    const { runtime } = setupRuntime({
      decisions: [],
      items: [],
      routines: [nullFieldsRoutine],
    });
    renderPanel(runtime);

    expect(
      await screen.findByTestId("agent-routine-row-routine-null-fields"),
    ).toHaveTextContent("daily");
  });

  it("localizes built-in Another Me system prompt in header subtitle in zh-CN instead of leaking raw English prompt (#1536)", async () => {
    await setLanguage("zh-CN");
    const { runtime } = setupRuntime({ decisions: [], items: [] });
    const target = runtime.seed.tenantAgents.find(
      (reg) => reg.actor.id === AGENT_ID,
    );
    if (target) {
      target.instructions = starterAgentInstructionsMessages.anotherMe.source;
    }

    renderPanel(runtime);

    expect(
      await screen.findByText(zhCN.agentInfo.builtInSummaryAnotherMe),
    ).toBeVisible();
    expect(
      screen.queryByText(/You are a private delegate for the Human/i),
    ).toBeNull();
  });

  it("renders room work-items containing null entries without crashing (#1732)", async () => {
    const activeItem = makeItem({
      id: "wi-null-safe",
      number: 91,
      state: "in_progress",
      title: "Keep sidebar alive on null work item",
    });
    const { runtime } = setupRuntime({
      decisions: [],
      items: [null as unknown as TeamHubWorkItem, activeItem],
    });
    renderPanel(runtime);

    expect(
      await screen.findByText("Keep sidebar alive on null work item"),
    ).toBeVisible();
  });

  it.each(["en", "zh-CN"] as const)(
    "shows archived read-only empty guidance and hides active triggers for archived direct assistants (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        decisions: [],
        items: [],
        lookAroundEnabled: true,
        memoryUpdatedAt: null,
        room: {
          direct_peer_active: false,
          direct_peer_archived: true,
        },
        routines: [],
        suggestions: [
          {
            id: "sug-archived",
            summary: "Should stay hidden while archived.",
            title: "Archived look-around suggestion",
          },
        ],
      });
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          items: [
            {
              actor_id: AGENT_ID,
              availability: {
                active_task_count: 0,
                label: "Online",
                status: "online",
              },
            },
          ],
          page: { has_more: false },
        }),
      );

      const onOpenAgentSettings =
        vi.fn<(tab?: AgentSettingsDestination) => void>();
      renderPanel(runtime, { onOpenAgentSettings, roomArchived: true });

      const workItemsEmpty = await screen.findByTestId(
        "agent-work-items-empty-state",
      );
      const expectedTitle =
        language === "en"
          ? "No work items"
          : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedTitle;
      const expectedWorkBody =
        language === "en"
          ? "Codex is archived and read-only, so it won't take on new work. Restore this assistant first to assign new tasks."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedAssistantBody.replace(
              "{name}",
              "Codex",
            );
      await waitFor(() =>
        expect(workItemsEmpty).toHaveTextContent(expectedWorkBody),
      );
      expect(workItemsEmpty).toHaveTextContent(expectedTitle);
      expect(workItemsEmpty).not.toHaveTextContent(
        language === "en"
          ? "When Codex takes on work"
          : zhCN.agentTaskSidebar.emptyNoItemsBody.replace("{name}", "Codex"),
      );

      const automationsPrompt = screen.getByTestId(
        "agent-automations-empty-prompt",
      );
      const expectedAutomationsBody =
        language === "en"
          ? "Automations are paused while Codex is archived. Restore this assistant first to set up new automations."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.automationsArchivedAssistantEmptyPrompt.replace(
              "{name}",
              "Codex",
            );
      expect(automationsPrompt).toHaveTextContent(expectedAutomationsBody);
      expect(automationsPrompt).not.toHaveTextContent(
        language === "en"
          ? "Ask Codex in chat"
          : zhCN.agentTaskSidebar.automationsEmptyPrompt.replace(
              "{name}",
              "Codex",
            ),
      );

      // Tidy memory shows Paused instead of Auto when never updated, and remains readable.
      const tidyRow = screen.getByTestId("agent-tidy-memory-row");
      expect(tidyRow).toHaveTextContent(
        language === "en" ? "Paused" : zhCN.agentTaskSidebar.routinePaused,
      );
      expect(tidyRow).not.toHaveTextContent(
        language === "en" ? "Auto" : zhCN.agentTaskSidebar.tidyMemoryAutoBadge,
      );
      expect(tidyRow).toHaveAttribute(
        "title",
        language === "en"
          ? "Paused while this assistant is archived. Click to view saved working memory."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.tidyMemoryArchivedHint,
      );
      fireEvent.click(tidyRow);
      expect(onOpenAgentSettings).toHaveBeenCalledWith("memory");

      // New Automation button and Up Next suggestions are hidden while archived.
      expect(
        screen.queryByRole("button", {
          name:
            language === "en"
              ? "New Automation"
              : zhCN.agentTaskSidebar.newRoutine,
        }),
      ).toBeNull();
      expect(screen.queryByTestId("agent-task-up-next-section")).toBeNull();

      // Avatar online status dot is hidden while archived.
      const header = screen.getByRole("banner");
      expect(header.querySelector(".rounded-full.ring-2")).toBeNull();

      // More menu disables New work item and omits Look around now.
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "en"
              ? "More actions"
              : zhCN.agentTaskSidebar.moreActions,
        }),
      );
      expect(
        screen.getByRole("menuitem", {
          name:
            language === "en"
              ? "New work item"
              : zhCN.agentTaskSidebar.newWorkItem,
        }),
      ).toBeDisabled();
      expect(
        screen.queryByRole("menuitem", {
          name:
            language === "en"
              ? "Look around now"
              : zhCN.agentTaskSidebar.triggerLookAround,
        }),
      ).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "uses conversation-archived copy without claiming assistant or memory is paused in an active assistant's archived side chat (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        decisions: [],
        items: [],
        lookAroundEnabled: true,
        memoryUpdatedAt: null,
        room: {
          archived_at: "2026-12-12T08:00:00Z",
          direct_peer_active: true,
          direct_peer_archived: false,
          side_chat_of_room_id: "room-dm-parent",
        },
        routines: [],
        suggestions: [
          {
            id: "sug-side-chat",
            summary: "Write restrictions still apply in archived side chat.",
            title: "Side chat suggestion",
          },
        ],
      });
      renderPanel(runtime, { roomArchived: true });

      const workItemsEmpty = await screen.findByTestId(
        "agent-work-items-empty-state",
      );
      const expectedWorkBody =
        language === "en"
          ? "This conversation is archived and read-only. Restore this conversation first to add new work items."
          : archivedZhCN.agentTaskSidebarArchivedLingerx
              .emptyArchivedConversationBody;
      expect(workItemsEmpty).toHaveTextContent(expectedWorkBody);
      expect(workItemsEmpty).not.toHaveTextContent(
        language === "en"
          ? "Restore this assistant"
          : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedAssistantBody.replace(
              "{name}",
              "Codex",
            ),
      );

      const automationsPrompt = screen.getByTestId(
        "agent-automations-empty-prompt",
      );
      expect(automationsPrompt).toHaveTextContent(
        language === "en"
          ? "Automations in this conversation are paused while it is archived. Restore this conversation first to set up new automations."
          : archivedZhCN.agentTaskSidebarArchivedLingerx
              .automationsArchivedConversationEmptyPrompt,
      );
      expect(automationsPrompt).not.toHaveTextContent(
        language === "en"
          ? "Restore this assistant"
          : archivedZhCN.agentTaskSidebarArchivedLingerx.automationsArchivedAssistantEmptyPrompt.replace(
              "{name}",
              "Codex",
            ),
      );

      // Active assistant's Tidy memory is NOT falsely reported as paused.
      const tidyRow = screen.getByTestId("agent-tidy-memory-row");
      expect(tidyRow).toHaveTextContent(
        language === "en" ? "Auto" : zhCN.agentTaskSidebar.tidyMemoryAutoBadge,
      );
      expect(tidyRow).not.toHaveTextContent(
        language === "en" ? "Paused" : zhCN.agentTaskSidebar.routinePaused,
      );
      expect(tidyRow).toHaveAttribute(
        "title",
        language === "en"
          ? "Auto-consolidates working memory in the background (or when requested by the Agent)"
          : zhCN.agentTaskSidebar.tidyMemoryNightly,
      );

      // Active assistant keeps its online dot while conversation write controls stay blocked.
      await waitFor(() =>
        expect(
          screen.getByRole("banner").querySelector(".rounded-full.ring-2"),
        ).not.toBeNull(),
      );
      expect(
        screen.queryByRole("button", {
          name:
            language === "en"
              ? "New Automation"
              : zhCN.agentTaskSidebar.newRoutine,
        }),
      ).toBeNull();
      expect(screen.queryByTestId("agent-task-up-next-section")).toBeNull();
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "en"
              ? "More actions"
              : zhCN.agentTaskSidebar.moreActions,
        }),
      );
      expect(
        screen.getByRole("menuitem", {
          name:
            language === "en"
              ? "New work item"
              : zhCN.agentTaskSidebar.newWorkItem,
        }),
      ).toBeDisabled();
      expect(
        screen.queryByRole("menuitem", {
          name:
            language === "en"
              ? "Look around now"
              : zhCN.agentTaskSidebar.triggerLookAround,
        }),
      ).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "uses conversation-archived copy without prompting to restore an assistant in a deleted assistant's archived direct chat (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        decisions: [],
        items: [],
        memoryUpdatedAt: null,
        room: {
          archived_at: "2026-12-12T08:00:00Z",
          direct_peer_active: false,
          direct_peer_archived: false,
        },
        routines: [],
      });
      renderPanel(runtime, { roomArchived: true });

      const workItemsEmpty = await screen.findByTestId(
        "agent-work-items-empty-state",
      );
      expect(workItemsEmpty).toHaveTextContent(
        language === "en"
          ? "This conversation is archived and read-only. Restore this conversation first to add new work items."
          : archivedZhCN.agentTaskSidebarArchivedLingerx
              .emptyArchivedConversationBody,
      );
      expect(workItemsEmpty).not.toHaveTextContent(
        language === "en"
          ? "Restore this assistant"
          : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedAssistantBody.replace(
              "{name}",
              "Codex",
            ),
      );

      const automationsPrompt = screen.getByTestId(
        "agent-automations-empty-prompt",
      );
      expect(automationsPrompt).toHaveTextContent(
        language === "en"
          ? "Automations in this conversation are paused while it is archived. Restore this conversation first to set up new automations."
          : archivedZhCN.agentTaskSidebarArchivedLingerx
              .automationsArchivedConversationEmptyPrompt,
      );

      // Deleted assistant does not show an online status dot or archived-assistant memory copy.
      await waitFor(() =>
        expect(
          screen.getByRole("banner").querySelector(".rounded-full.ring-2"),
        ).toBeNull(),
      );
      expect(screen.getByTestId("agent-tidy-memory-row")).not.toHaveAttribute(
        "title",
        language === "en"
          ? "Paused while this assistant is archived. Click to view saved working memory."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.tidyMemoryArchivedHint,
      );
      expect(
        screen.queryByRole("button", {
          name:
            language === "en"
              ? "New Automation"
              : zhCN.agentTaskSidebar.newRoutine,
        }),
      ).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "shows archived read-only empty guidance for archived group Rooms (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        decisions: [],
        items: [],
        room: {
          archived_at: "2026-12-12T08:00:00Z",
          direct_peer: undefined,
          direct_peer_active: undefined,
          direct_peer_archived: false,
          kind: "room",
          name: "Planning",
        },
        routines: [],
      });
      renderPanel(runtime, { groupRoom: true, roomArchived: true });

      const workItemsEmpty = await screen.findByTestId(
        "agent-work-items-empty-state",
      );
      expect(workItemsEmpty).toHaveTextContent(
        language === "en"
          ? "This Room is archived and read-only. Restore this Room first to add new work items."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedRoomBody,
      );

      const automationsPrompt = screen.getByTestId(
        "agent-automations-empty-prompt",
      );
      expect(automationsPrompt).toHaveTextContent(
        language === "en"
          ? "Automations are paused while this Room is archived. Restore this Room first to set up new automations."
          : archivedZhCN.agentTaskSidebarArchivedLingerx
              .automationsArchivedRoomEmptyPrompt,
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps historical work items and automations viewable on archived assistants while showing automations as paused (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const historicalItem = makeItem({
        description: "Historical verification report.",
        id: "wi-archived-history",
        number: 42,
        resolution: "completed",
        state: "resolved",
        title: "Compile quarterly recap",
      });
      const historicalRoutine: TeamHubRoutine = {
        cadence: {
          hour: 17,
          kind: "weekly",
          minute: 0,
          timezone: "UTC",
          weekdays: ["friday"],
        },
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: HUMAN_ID,
        enabled: true,
        id: "routine-archived-history",
        instruction: "Send weekly progress recap",
        mention_actor_id: AGENT_ID,
        name: "Friday progress digest",
        next_run_at: "2026-12-25T17:00:00Z",
        revision: 1,
        room_id: ROOM_ID,
        updated_at: "2026-12-01T00:00:00Z",
      };
      const { runtime } = setupRuntime({
        decisions: [],
        items: [historicalItem],
        memoryUpdatedAt: "2026-12-10T08:30:00Z",
        room: {
          direct_peer_active: false,
          direct_peer_archived: true,
        },
        routines: [historicalRoutine],
      });
      renderPanel(runtime, { roomArchived: true });

      const itemRow = await screen.findByTestId(
        "agent-task-row-wi-archived-history",
      );
      expect(itemRow).toBeVisible();
      expect(itemRow).toHaveTextContent("Compile quarterly recap");

      // Historical routine stays visible, shows Paused even when enabled=true, and cannot be toggled/edited.
      const routineRow = await screen.findByTestId(
        "agent-routine-row-routine-archived-history",
      );
      expect(routineRow).toHaveTextContent("Friday progress digest");
      expect(routineRow).toHaveTextContent(
        language === "en" ? "Paused" : zhCN.agentTaskSidebar.routinePaused,
      );
      expect(
        within(routineRow).queryByRole("button", {
          name:
            language === "en" ? "Pause" : zhCN.agentTaskSidebar.routinePause,
        }),
      ).toBeNull();
      expect(within(routineRow).getByRole("button")).toBeDisabled();

      // Tidy memory preserves its historical Updated timestamp.
      const tidyRow = screen.getByTestId("agent-tidy-memory-row");
      expect(tidyRow).not.toHaveTextContent(
        language === "en" ? "Auto" : zhCN.agentTaskSidebar.tidyMemoryAutoBadge,
      );

      // Historical work item detail remains viewable on click.
      fireEvent.click(within(itemRow).getByRole("button", { name: /#42/ }));
      const detail = await screen.findByTestId("agent-task-item-detail");
      expect(
        within(detail).getByText("Historical verification report."),
      ).toBeVisible();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "updates guidance, subtitle, and triggers immediately when an archived assistant is restored (%s) (#1972)",
    async (language) => {
      await setLanguage(language);
      const { runtime } = setupRuntime({
        decisions: [],
        items: [],
        lookAroundEnabled: true,
        memoryUpdatedAt: null,
        room: {
          direct_peer_active: false,
          direct_peer_archived: true,
        },
        routines: [],
        suggestions: [
          {
            id: "sug-restored",
            summary: "Ready after restore.",
            title: "Follow up on launch checklist",
          },
        ],
      });
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }));

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onOpenAgentSettings =
        vi.fn<(tab?: AgentSettingsDestination) => void>();
      const renderTree = (roomArchived: boolean) => (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <AgentTaskSidebarPanel
                agentActor={AGENT_ACTOR}
                currentActorId={HUMAN_ID}
                isDirectRoom
                mentionOptions={[AGENT_ACTOR]}
                onOpenAgentSettings={onOpenAgentSettings}
                roomArchived={roomArchived}
                roomId={ROOM_ID}
                roomName="Codex"
                tenantId={TENANT_ID}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );

      const { rerender } = render(renderTree(true));

      const archivedSubtitle =
        language === "en" ? "Archived" : zhCN.chat.roomArchived;
      expect(await screen.findByTitle(archivedSubtitle)).toHaveTextContent(
        archivedSubtitle,
      );
      const archivedWorkItemsEmpty = await screen.findByTestId(
        "agent-work-items-empty-state",
      );
      await waitFor(() =>
        expect(archivedWorkItemsEmpty).toHaveTextContent(
          language === "en"
            ? "Restore this assistant first to assign new tasks."
            : archivedZhCN.agentTaskSidebarArchivedLingerx.emptyArchivedAssistantBody.replace(
                "{name}",
                "Codex",
              ),
        ),
      );
      expect(
        screen.getByTestId("agent-automations-empty-prompt"),
      ).toHaveTextContent(
        language === "en"
          ? "Restore this assistant first to set up new automations."
          : archivedZhCN.agentTaskSidebarArchivedLingerx.automationsArchivedAssistantEmptyPrompt.replace(
              "{name}",
              "Codex",
            ),
      );
      expect(screen.queryByTestId("agent-task-up-next-section")).toBeNull();

      // Simulate immediate restore (roomArchived flips true -> false on the same panel instance).
      rerender(renderTree(false));

      expect(screen.queryByTitle(archivedSubtitle)).toBeNull();
      expect(await screen.findByTitle("Online")).toHaveTextContent("Online");
      expect(
        screen.getByRole("banner").querySelector(".rounded-full.ring-2"),
      ).not.toBeNull();
      expect(
        await screen.findByTestId("agent-work-items-empty-state"),
      ).toHaveTextContent(
        language === "en"
          ? "When Codex takes on work or you add an item, it shows up here."
          : zhCN.agentTaskSidebar.emptyNoItemsBody.replace("{name}", "Codex"),
      );
      expect(
        screen.getByTestId("agent-automations-empty-prompt"),
      ).toHaveTextContent(
        language === "en"
          ? "Ask Codex in chat to run something on a schedule or when something happens."
          : zhCN.agentTaskSidebar.automationsEmptyPrompt.replace(
              "{name}",
              "Codex",
            ),
      );
      expect(screen.getByTestId("agent-tidy-memory-row")).toHaveTextContent(
        language === "en" ? "Auto" : zhCN.agentTaskSidebar.tidyMemoryAutoBadge,
      );
      expect(
        screen.getByRole("button", {
          name:
            language === "en"
              ? "New Automation"
              : zhCN.agentTaskSidebar.newRoutine,
        }),
      ).toBeVisible();
      expect(
        await screen.findByTestId("agent-task-up-next-section"),
      ).toHaveTextContent("Follow up on launch checklist");
    },
  );

  it("resets open work-item and automation dialog state on active -> archived -> restored transitions (#1972)", async () => {
    const editableRoutine: TeamHubRoutine = {
      cadence: {
        hour: 9,
        kind: "daily",
        minute: 0,
        timezone: "UTC",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: HUMAN_ID,
      enabled: true,
      id: "routine-editable",
      instruction: "Morning digest",
      mention_actor_id: AGENT_ID,
      name: "Morning digest",
      next_run_at: "2026-12-13T09:00:00Z",
      revision: 1,
      room_id: ROOM_ID,
      updated_at: "2026-12-01T00:00:00Z",
    };
    const { runtime } = setupRuntime({
      decisions: [],
      items: [],
      room: {
        direct_peer_active: true,
        direct_peer_archived: false,
      },
      routines: [editableRoutine],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderTree = (roomArchived: boolean) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentTaskSidebarPanel
              agentActor={AGENT_ACTOR}
              currentActorId={HUMAN_ID}
              isDirectRoom
              mentionOptions={[AGENT_ACTOR]}
              roomArchived={roomArchived}
              roomId={ROOM_ID}
              roomName="Codex"
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(renderTree(false));
    await screen.findByTestId("agent-routine-row-routine-editable");

    // 1. Open WorkItemCreateDialog -> archive -> restore -> stays closed.
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New work item" }));
    expect(await screen.findByRole("dialog")).toBeVisible();

    rerender(renderTree(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    rerender(renderTree(false));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 2. Open new RoutineDialog -> archive -> restore -> stays closed.
    fireEvent.click(screen.getByRole("button", { name: "New Automation" }));
    expect(await screen.findByRole("dialog")).toBeVisible();

    rerender(renderTree(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    rerender(renderTree(false));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 3. Open edit RoutineDialog on an existing routine -> archive -> restore -> stays closed.
    const routineRow = await screen.findByTestId(
      "agent-routine-row-routine-editable",
    );
    fireEvent.click(within(routineRow).getAllByRole("button")[0]!);
    expect(await screen.findByRole("dialog")).toBeVisible();

    rerender(renderTree(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    rerender(renderTree(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses Town semantic tokens without hardcoded amber/emerald/dark utilities across status icons, close-guard banner, decision card, and panel empty state", async () => {
    const { AgentTaskCloseGuardBanner } =
      await import("./agent-task-close-guard-banner");
    const { AgentTaskStatusIcon } = await import("./agent-task-status-icon");
    const { PanelEmptyState } = await import("../panel-empty-state");
    const { TeamHubError } = await import("@/features/teamhub/teamhub-error");

    const { container } = render(
      <>
        <AgentTaskStatusIcon group="in_progress" />
        <AgentTaskStatusIcon group="closed" />
        <AgentTaskCloseGuardBanner
          error={
            new TeamHubError({
              code: "WORK_ITEM_HAS_OPEN_WORK",
              details: [
                {
                  code: "pending_decision",
                  field: "decisions",
                  reason: "dec-1",
                },
              ],
              message: "Open work blocks closing",
              status: 409,
            })
          }
          isSubmitting={false}
          onDismiss={vi.fn()}
          onForceClose={vi.fn()}
        />
        <PanelEmptyState
          documentCount={0}
          onCreate={vi.fn()}
          onOpenAgentInfo={vi.fn()}
        />
      </>,
    );

    const html = container.innerHTML;
    expect(html).not.toMatch(/\b(?:text|bg|border)-(?:amber|emerald|red)-/u);
    expect(html).not.toContain("dark:");
    expect(
      container.querySelector('[data-status-icon="in_progress"]'),
    ).toHaveClass("text-app-warning");
    expect(container.querySelector('[data-status-icon="closed"]')).toHaveClass(
      "text-app-success",
    );
    const banner = screen.getByTestId("close-guard-banner");
    expect(banner.className).toContain("(--app-status-warning-border)");
    expect(banner.className).toContain("(--app-status-warning-surface)");
  });
});
