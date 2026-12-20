import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { teamHubIdentityQueryKey } from "@/features/rooms/bootstrap-queries";
import { workItemStatusDotClassName } from "@/features/rooms/chat/direct-room-work-item-inspector";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWorkItem,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemAcceptance } from "../work-item-acceptance";
import { WorkItemClarityTimeline } from "./work-item-clarity-timeline";
import { WorkItemLifecycleStrip } from "./work-item-lifecycle-strip";
import {
  WorkItemWaitingBasisCard,
  WorkItemWaitingInlineBasis,
} from "./work-item-waiting-basis-card";

const ACCEPTANCE_PATH = "/v0/work-items/{workItemId}/acceptance";
const TRANSITION_PATH = "/v0/work-items/{workItemId}/transitions";

function makeItem(
  actor: TeamHubWorkItem["created_by"],
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assigned_externally: false,
    assignees: [],
    created_at: "2026-12-18T08:00:00Z",
    created_by: actor,
    description: "",
    explicit_access_grants: [],
    id: "wi-ui-1",
    kind: "issue",
    number: 48,
    priority: "high",
    referenced_actors: [],
    state: "waiting",
    tenant_id: actor.tenant_id,
    title: "Database cutover",
    updated_at: "2026-12-20T09:00:00Z",
    updated_by: actor,
    version: 3,
    ...overrides,
  };
}

function renderWithProviders(
  node: ReactNode,
  options: {
    queryClient?: QueryClient;
    runtime?: ReturnType<typeof createTestTeamHubRuntime>;
    simple?: boolean;
  } = {},
) {
  const runtime = options.runtime ?? createTestTeamHubRuntime();
  const queryClient =
    options.queryClient ??
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const wrapped =
    options.simple === undefined ? (
      node
    ) : (
      <InterfaceContext.Provider
        value={
          {
            choose: vi.fn(),
            simple: options.simple,
          } as never
        }
      >
        {node}
      </InterfaceContext.Provider>
    );

  const result = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {wrapped}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

  return { ...result, queryClient, runtime };
}

afterEach(() => {
  cleanup();
});

describe("WorkItemLifecycleStrip", () => {
  it("renders 4 stages, transitions on click with voice-risk=never, and deduplicates double clicks", async () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const item = makeItem(actor, { state: "waiting", version: 3 });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transitionBodies: unknown[] = [];

    runtime.server.on("POST", TRANSITION_PATH, async ({ body }) => {
      transitionBodies.push(body);
      await gate;
      return { ...item, state: "in_progress", version: 4 };
    });

    const { container } = renderWithProviders(
      <WorkItemLifecycleStrip item={item} tenantId={actor.tenant_id} />,
      { runtime, simple: false },
    );

    const waitingStage = screen.getByTestId(
      "work-item-lifecycle-stage-waiting",
    );
    expect(waitingStage).toHaveAttribute("aria-current", "step");

    const inProgressBtn = screen.getByTestId(
      "work-item-lifecycle-stage-in-progress",
    );
    expect(inProgressBtn).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByTestId("work-item-lifecycle-stage-done"),
    ).toHaveAttribute("data-voice-risk", "never");

    // Zero animate-pulse / animate-ping anywhere.
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);

    fireEvent.click(inProgressBtn);
    fireEvent.click(inProgressBtn);

    await waitFor(() => expect(transitionBodies).toHaveLength(1));
    expect(transitionBodies[0]).toEqual({
      expected_version: 3,
      state: "in_progress",
    });

    release();
    await waitFor(() => expect(inProgressBtn).not.toBeDisabled());
  });

  it("shows AgentTaskCloseGuardBanner on WORK_ITEM_HAS_OPEN_WORK and supports force close", async () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const item = makeItem(actor, { state: "in_progress", version: 5 });

    const bodies: unknown[] = [];
    runtime.server.on("POST", TRANSITION_PATH, ({ body }) => {
      bodies.push(body);
      const payload = body as { force?: boolean };
      if (!payload.force) {
        return Response.json(
          {
            error: {
              code: "WORK_ITEM_HAS_OPEN_WORK",
              details: [
                {
                  code: "open_child_work_item",
                  reason: "Verify staging metrics (child-1)",
                },
              ],
              message: "Open child work remains",
              request_id: "test-close-guard",
            },
          },
          { status: 409 },
        );
      }
      return {
        ...item,
        resolution: "completed",
        state: "resolved",
        version: 6,
      };
    });

    renderWithProviders(
      <WorkItemLifecycleStrip item={item} tenantId={actor.tenant_id} />,
      { runtime, simple: false },
    );

    fireEvent.click(screen.getByTestId("work-item-lifecycle-stage-done"));
    const banner = await screen.findByTestId("close-guard-banner");
    expect(banner).toBeVisible();

    fireEvent.click(
      within(banner).getByRole("button", { name: /Force close/i }),
    );
    const reasonInput = within(banner).getByRole("textbox");
    fireEvent.change(reasonInput, {
      target: { value: "Child verified manually" },
    });
    fireEvent.submit(reasonInput.closest("form")!);

    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({
      expected_version: 5,
      force: true,
      force_reason: "Child verified manually",
      resolution: "completed",
      state: "resolved",
    });
  });

  it("disables transitions for running managed tasks and shows single next action in Simple mode", () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const runningTask = makeItem(actor, {
      kind: "task",
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 1,
        execution_updated_at: "2026-12-20T10:00:00Z",
        generation: 1,
        pending_control: false,
        status: "running",
      },
    });

    const { rerender } = renderWithProviders(
      <WorkItemLifecycleStrip item={runningTask} tenantId={actor.tenant_id} />,
      { runtime, simple: false },
    );

    expect(screen.getByText("Managed by the running Agent")).toBeVisible();
    expect(screen.queryAllByRole("button")).toHaveLength(0);

    const openIssue = makeItem(actor, { state: "open" });
    rerender(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={{ choose: vi.fn(), simple: true } as never}
            >
              <WorkItemLifecycleStrip
                item={openIssue}
                tenantId={actor.tenant_id}
              />
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const nextBtn = screen.getByTestId("work-item-lifecycle-next-action");
    expect(nextBtn).toHaveAttribute("data-voice-risk", "never");
    expect(nextBtn).toHaveTextContent("Next: In progress");
  });

  it("isolates closeGuard, transitionError, and in-flight lock across item.id switches without unmounting", async () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const itemA = makeItem(actor, {
      id: "wi-parent-a",
      state: "in_progress",
      version: 5,
    });
    const itemB = makeItem(actor, {
      id: "wi-child-b",
      state: "open",
      version: 2,
    });

    let rejectStaleA!: (reason?: unknown) => void;
    let staleAttemptA = 0;
    const calls: Array<{ body: unknown; workItemId: string }> = [];

    runtime.server.on("POST", TRANSITION_PATH, async ({ body, params }) => {
      const workItemId = params.workItemId!;
      calls.push({ body, workItemId });
      if (workItemId === itemA.id) {
        staleAttemptA += 1;
        if (staleAttemptA === 1) {
          return Response.json(
            {
              error: {
                code: "WORK_ITEM_HAS_OPEN_WORK",
                details: [
                  {
                    code: "open_child_work_item",
                    reason: "Blocking child task (wi-child-b)",
                  },
                ],
                message: "Open child work remains",
                request_id: "test-leak-guard",
              },
            },
            { status: 409 },
          );
        }
        await new Promise<void>((_resolve, reject) => {
          rejectStaleA = reject;
        });
      }
      return { ...itemB, state: "in_progress", version: 3 };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderStrip = (currentItem: TeamHubWorkItem) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={{ choose: vi.fn(), simple: false } as never}
            >
              <WorkItemLifecycleStrip
                item={currentItem}
                tenantId={actor.tenant_id}
              />
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );

    const { rerender } = render(renderStrip(itemA));

    // 1. Trigger 409 WORK_ITEM_HAS_OPEN_WORK on itemA.
    fireEvent.click(screen.getByTestId("work-item-lifecycle-stage-done"));
    expect(await screen.findByTestId("close-guard-banner")).toBeVisible();

    // 2. Switch to itemB on the exact same component instance (no key change).
    rerender(renderStrip(itemB));
    expect(screen.queryByTestId("close-guard-banner")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // 3. Switch back to itemA, trigger an in-flight transition, then switch to itemB
    // while itemA's request is still pending.
    rerender(renderStrip(itemA));
    fireEvent.click(screen.getByTestId("work-item-lifecycle-stage-waiting"));
    await waitFor(() => expect(calls).toHaveLength(2));

    rerender(renderStrip(itemB));
    const itemBInProgress = screen.getByTestId(
      "work-item-lifecycle-stage-in-progress",
    );
    expect(itemBInProgress).toBeEnabled();

    // Reject stale itemA request while itemB is active; itemB must not show error or banner.
    rejectStaleA(new Error("Stale A failure"));
    await Promise.resolve();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("close-guard-banner")).toBeNull();

    // Clicking itemB's transition works cleanly and never sends force-close.
    fireEvent.click(itemBInProgress);
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual({
      body: { expected_version: 2, state: "in_progress" },
      workItemId: itemB.id,
    });
  });
});

describe("WorkItemWaitingBasisCard & WorkItemWaitingInlineBasis", () => {
  const fixedNow = Date.parse("2026-12-20T12:00:00Z");

  it("renders nothing for non-waiting items", () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const activeItem = makeItem(actor, { state: "in_progress" });

    renderWithProviders(
      <>
        <WorkItemWaitingBasisCard
          item={activeItem}
          nowMs={fixedNow}
          tenantId={actor.tenant_id}
        />
        <WorkItemWaitingInlineBasis
          item={activeItem}
          locale="en-US"
          nowMs={fixedNow}
        />
      </>,
      { runtime, simple: false },
    );

    expect(screen.queryByTestId("work-item-waiting-basis-card")).toBeNull();
    expect(screen.queryByTestId("work-item-waiting-inline-basis")).toBeNull();
  });

  it("renders structured waiting basis, wake source, snooze date, and watcher links in Expert mode", () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const waitingItem = makeItem(actor, {
      active_automations: [
        {
          enabled: true,
          id: "auto-1",
          name: "PR Checks Watcher",
          room_id: "room-all",
        },
        {
          enabled: false,
          id: "auto-2",
          name: "Staging Sweep",
          room_id: "room-all",
        },
      ],
      snoozed_until: "2026-12-23T09:00:00Z",
      state: "waiting",
      wait_reason: "Pending security sign-off",
      wake_source: "github:pr#402",
    });

    const { container } = renderWithProviders(
      <>
        <WorkItemWaitingBasisCard
          item={waitingItem}
          nowMs={fixedNow}
          tenantId={actor.tenant_id}
        />
        <WorkItemWaitingInlineBasis
          item={waitingItem}
          locale="en-US"
          nowMs={fixedNow}
        />
      </>,
      { runtime, simple: false },
    );

    const card = screen.getByTestId("work-item-waiting-basis-card");
    expect(within(card).getByText("Pending security sign-off")).toBeVisible();
    expect(within(card).getByText("GitHub · PR #402")).toBeVisible();
    const watcherLink = within(card).getByRole("link", {
      name: /PR Checks Watcher/,
    });
    expect(watcherLink).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(actor.tenant_id)}/automations`,
    );

    const inline = screen.getByTestId("work-item-waiting-inline-basis");
    expect(inline).toHaveTextContent("Pending security sign-off");
    expect(inline).toHaveTextContent("GitHub · PR #402");
    expect(inline).toHaveTextContent("1 automation watching");

    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });
});

describe("WorkItemDoneMeansCard via WorkItemAcceptance", () => {
  it("keeps zero GET requests while collapsed, omits data-voice-risk, and shows cached progress passively", async () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const item = makeItem(actor, { state: "open" });

    runtime.server.on("GET", ACCEPTANCE_PATH, () => ({
      evidence: [
        {
          item_number: 48,
          key: "proof-1",
          kind: "document",
          label: "Soak report",
          reference: "doc-1",
        },
      ],
      history: [],
      item_version: 3,
      open_rework: false,
      revision: 1,
      rows: [
        {
          evidence_key: "proof-1",
          id: "r1",
          label: "Zero lock errors",
          status: "passed",
        },
        { id: "r2", label: "Security sign-off", status: "pending" },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
    queryClient.setQueryData(
      [
        "teamhub",
        item.tenant_id,
        "work-items",
        "acceptance",
        runtime.seed.identity.account.id,
        item.id,
      ],
      {
        evidence: [
          {
            item_number: 48,
            key: "proof-1",
            kind: "document",
            label: "Soak report",
            reference: "doc-1",
          },
        ],
        history: [],
        item_version: 3,
        open_rework: false,
        revision: 1,
        rows: [
          {
            evidence_key: "proof-1",
            id: "r1",
            label: "Zero lock errors",
            status: "passed",
          },
          { id: "r2", label: "Security sign-off", status: "pending" },
        ],
      },
    );

    renderWithProviders(<WorkItemAcceptance item={item} />, {
      queryClient,
      runtime,
    });

    expect(runtime.server.requestsTo("GET", ACCEPTANCE_PATH)).toHaveLength(0);

    const toggle = screen.getByTestId("work-item-done-means-toggle");
    expect(toggle).not.toHaveAttribute("data-voice-risk");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByTestId("work-item-done-means-progress"),
    ).toHaveTextContent("1/2 passed");

    fireEvent.click(screen.getByText("Acceptance checklist"));
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Zero lock errors")).toBeVisible();
  });

  it("auto-collapses on item.id switch without unmounting and triggers zero GET requests for itemB", async () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const itemA = makeItem(actor, { id: "wi-accept-a", state: "open" });
    const itemB = makeItem(actor, { id: "wi-accept-b", state: "open" });

    const fetchedIds: string[] = [];
    runtime.server.on("GET", ACCEPTANCE_PATH, ({ params }) => {
      fetchedIds.push(params.workItemId!);
      return {
        evidence: [],
        history: [],
        item_version: 3,
        open_rework: false,
        revision: 1,
        rows: [
          {
            id: `row-${params.workItemId}`,
            label: `Criteria for ${params.workItemId}`,
            status: "pending",
          },
        ],
      };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderAcceptance = (currentItem: TeamHubWorkItem) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkItemAcceptance item={currentItem} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );

    const { rerender } = render(renderAcceptance(itemA));

    // Expand itemA and wait for its acceptance GET.
    fireEvent.click(screen.getByTestId("work-item-done-means-toggle"));
    expect(screen.getByTestId("work-item-done-means-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(await screen.findByText("Criteria for wi-accept-a")).toBeVisible();
    expect(fetchedIds).toEqual(["wi-accept-a"]);

    // Switch same WorkItemAcceptance / WorkItemDoneMeansCard instance to itemB (no key change).
    rerender(renderAcceptance(itemB));

    expect(screen.getByTestId("work-item-done-means-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByTestId("work-item-done-means-body")).toBeNull();
    expect(fetchedIds).toEqual(["wi-accept-a"]);
  });
});

describe("WorkItemClarityTimeline & Direct Room calm status dots", () => {
  it("renders vertical rail nodes with semantic categories and zero pulse classes", () => {
    const runtime = createTestTeamHubRuntime();
    const actor = runtime.seed.identity.actors[0]!;
    const entries: TeamHubWorkItemTimelineEntry[] = [
      {
        activity: {
          actor,
          details: {},
          id: "act-1",
          kind: "state_transitioned",
          occurred_at: "2026-12-19T10:00:00Z",
          to_state: "waiting",
          work_item_id: "wi-ui-1",
        },
        type: "activity",
      },
      {
        comment: {
          author: actor,
          body: "Waiting for nightly soak completion.",
          created_at: "2026-12-20T08:00:00Z",
          id: "cmt-1",
          segments: [
            { content: "Waiting for nightly soak completion.", type: "text" },
          ],
          tenant_id: actor.tenant_id,
          updated_at: "2026-12-20T08:00:00Z",
          version: 1,
          work_item_id: "wi-ui-1",
        },
        type: "comment",
      },
    ];

    const { container } = renderWithProviders(
      <WorkItemClarityTimeline entries={entries} locale="en-US" />,
      { runtime, simple: false },
    );

    const list = screen.getByTestId("work-item-clarity-timeline");
    expect(list).toHaveClass("border-l");
    expect(screen.getByText("Status change")).toBeVisible();
    expect(screen.getByText("Comment")).toBeVisible();
    expect(
      screen.queryByText("Waiting for nightly soak completion."),
    ).toBeNull();
    expect(
      container.querySelectorAll(
        '[class*="animate-pulse"], [class*="animate-ping"]',
      ),
    ).toHaveLength(0);
  });

  it("removes animate-pulse from Direct Room inspector running and waiting_for_approval dots", () => {
    const runningClass = workItemStatusDotClassName("running");
    const waitingClass = workItemStatusDotClassName("waiting_for_approval");

    expect(runningClass).not.toContain("animate-pulse");
    expect(runningClass).not.toContain("animate-ping");
    expect(runningClass).toContain("ring-2");

    expect(waitingClass).not.toContain("animate-pulse");
    expect(waitingClass).not.toContain("animate-ping");
    expect(waitingClass).toContain("ring-2");
  });
});
