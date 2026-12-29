import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  installRoutineComputer,
  submitWhenReady,
} from "./routine-preflight-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";

import { RemindersPanel } from "./reminders-panel";
import { validRoutinePrecheck } from "./routine-precheck";

const AGENT = "agent-1";

function inDays(days: number, hour = 10) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
}

function createReminder(): TeamHubRoutine {
  return {
    id: "routine_1",
    room_id: "room-1",
    created_by_actor_id: AGENT,
    name: "Daily brief",
    instruction: "Write the daily brief",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 1,
    created_at: "2026-09-21T00:00:00Z",
    updated_at: "2026-09-21T00:00:00Z",
    next_run_at: inDays(1, 9),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

interface RoutineRoutes {
  listRoomRoutines: TestRouteHandler;
  updateRoutine?: TestRouteHandler;
  upsertWatchPr?: TestRouteHandler;
}

function renderPanel(
  routes: RoutineRoutes,
  agentScoped = true,
  options: {
    mentionOptions?: {
      display_name: string;
      id: string;
      kind: "agent" | "human";
      tenant_id: string;
    }[];
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  installRoutineComputer(runtime, AGENT);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
    () => ({
      items: [{ id: "T_ACME", enabled: true, provider: "slack" }],
    }),
  );
  runtime.server.on("GET", "/v0/external-connections", () => ({
    connections: [{ id: "github", provider: "github", status: "active" }],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
    items: [
      {
        id: "wh_0123456789abcdef0123456789abcdef",
        enabled: true,
        adapter: "generic",
      },
    ],
  }));
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/routines",
    routes.listRoomRoutines,
  );
  if (routes.updateRoutine) {
    runtime.server.on(
      "PATCH",
      "/v0/routines/{routineId}",
      routes.updateRoutine,
    );
  }
  if (routes.upsertWatchPr) {
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/routines/watch-pr",
      routes.upsertWatchPr,
    );
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RemindersPanel
          agentActorId={agentScoped ? AGENT : undefined}
          mentionOptions={options.mentionOptions ?? []}
          roomId="room-1"
          tenantId="tenant-1"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

const list = (items: TeamHubRoutine[]) =>
  vi.fn<TestRouteHandler>(() => ({ items, page: { has_more: false } }));

function sentBody(
  handler: ReturnType<typeof vi.fn<TestRouteHandler>>,
  call: number,
) {
  return handler.mock.calls[call]?.[0].body;
}

async function openRoutine(name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name: "Edit automation" });
}

async function openNewAutomationDialog(label = "New automation") {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  return screen.findByRole("dialog", { name: label });
}

describe("RemindersPanel dialog and classification regressions", () => {
  it("keeps first screen novice-friendly (3 tabs), aligns GitHub/Linear event chips, and restores bare workflow_finished when clearing conclusion", async () => {
    const deadline = inDays(2, 15);
    const workflowWait: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_wf_wait",
      name: "Watch CI failure",
      instruction: "Diagnose failed workflow",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#run:555",
        wait_event_kinds: ["comment", "workflow_finished:failure"],
        run_at: deadline,
      },
      enabled: true,
      revision: 2,
      next_run_at: deadline,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => workflowWait);

    renderPanel(
      { listRoomRoutines: list([workflowWait]), updateRoutine },
      false,
    );

    const createDialog = await openNewAutomationDialog();
    const topTabs = within(createDialog).getAllByRole("tab");
    expect(topTabs.map((tab) => tab.textContent)).toEqual([
      "Recurring",
      "One-time",
      "Event wait",
    ]);
    expect(within(createDialog).queryByText("PR watch")).toBeNull();

    fireEvent.click(
      within(createDialog).getByRole("tab", { name: "Event wait" }),
    );
    for (const kind of [
      "workflow_finished",
      "ci_finished",
      "ci_passed",
      "ci_failed",
      "pr_opened",
      "pr_merged",
      "review",
    ]) {
      expect(
        within(createDialog).getByRole("button", { name: kind }),
      ).toBeVisible();
    }
    for (const legacy of ["merged", "review_submitted", "checks_completed"]) {
      expect(
        within(createDialog).queryByRole("button", { name: legacy }),
      ).toBeNull();
    }
    fireEvent.click(
      within(createDialog).getByRole("combobox", { name: "Event source" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Linear" }));
    expect(
      within(createDialog).getByRole("button", { name: "issue.update" }),
    ).toBeVisible();
    expect(
      within(createDialog).getByRole("button", { name: "comment.create" }),
    ).toBeVisible();
    expect(
      within(createDialog).queryByRole("button", { name: "issue_updated" }),
    ).toBeNull();
    expect(
      within(createDialog).queryByRole("button", { name: "comment_created" }),
    ).toBeNull();
    fireEvent.click(
      within(createDialog).getByRole("button", { name: "Close" }),
    );

    const waitingSection = screen.getByRole("region", {
      name: "Waiting for event",
    });
    fireEvent.click(
      within(waitingSection).getByRole("button", {
        name: /^Edit automation:/,
      }),
    );
    const editDialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(
      within(editDialog).getByRole("button", { name: "workflow_finished" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(editDialog).getByRole("button", { name: "Failure" }),
    ).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(
      within(editDialog).getByRole("button", { name: "Any conclusion" }),
    );
    await submitWhenReady(
      within(editDialog).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 2,
      instruction: "Diagnose failed workflow",
      mention_actor_id: null,
      name: "Watch CI failure",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: deadline,
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#run:555",
        wait_event_kinds: ["comment", "workflow_finished"],
      },
    });
  });

  it("creates new watch-pr atomically in one POST and locks mode/PR/attempts/target Agent when editing existing watch-pr", async () => {
    const deadline = inDays(2, 15);
    const createdWatchPr: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_watch_new",
      name: "Watch PR oldwinter/linger#88",
      instruction: "Follow CI",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: deadline,
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#88",
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#88",
        attempt: 1,
        max_attempts: 2,
        awaiting_push: true,
        last_head_sha: "abcdef1234567",
      },
      mention_actor_id: AGENT,
      enabled: true,
      revision: 4,
      next_run_at: deadline,
    };
    const upsertWatchPr = vi.fn<TestRouteHandler>(() => createdWatchPr);
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...createdWatchPr,
      name: "Renamed PR watch",
      revision: 5,
    }));

    renderPanel(
      {
        listRoomRoutines: list([createReminder(), createdWatchPr]),
        upsertWatchPr,
        updateRoutine,
      },
      false,
      {
        mentionOptions: [
          {
            display_name: "Codex",
            id: AGENT,
            kind: "agent",
            tenant_id: "tenant-1",
          },
        ],
      },
    );

    const createDialog = await openNewAutomationDialog();
    fireEvent.click(
      within(createDialog).getByRole("tab", { name: "Event wait" }),
    );
    fireEvent.click(
      within(createDialog).getByTestId("routine-wait-type-watch-pr"),
    );
    fireEvent.change(within(createDialog).getByLabelText("GitHub PR"), {
      target: { value: "oldwinter/linger#88" },
    });
    fireEvent.click(
      within(createDialog).getByTestId("routine-advanced-toggle"),
    );
    expect(
      within(createDialog).queryByLabelText("Precheck command"),
    ).toBeNull();
    expect(
      within(createDialog).queryByRole("combobox", { name: "Run in" }),
    ).toBeNull();
    await submitWhenReady(
      within(createDialog).getByRole("button", { name: "Create" }),
    );
    await waitFor(() => expect(upsertWatchPr).toHaveBeenCalledTimes(1));
    expect(updateRoutine).not.toHaveBeenCalled();

    const normalEdit = await openRoutine(/^Daily brief/);
    fireEvent.click(
      within(normalEdit).getByRole("tab", { name: "Event wait" }),
    );
    expect(
      within(normalEdit).queryByTestId("routine-wait-type-watch-pr"),
    ).toBeNull();
    fireEvent.click(within(normalEdit).getByRole("button", { name: "Close" }));

    const waitingSection = screen.getByRole("region", {
      name: "Waiting for event",
    });
    fireEvent.click(
      within(waitingSection).getByRole("button", {
        name: /^Edit automation:/,
      }),
    );
    const watchEdit = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(
      within(watchEdit).getByTestId("routine-watch-pr-mode-locked"),
    ).toBeVisible();
    expect(within(watchEdit).getByLabelText("GitHub PR")).toBeDisabled();
    expect(
      within(watchEdit).getByRole("button", { name: "3 attempts" }),
    ).toBeDisabled();
    expect(
      within(watchEdit).getByRole("combobox", { name: "Mention" }),
    ).toBeDisabled();
    fireEvent.change(within(watchEdit).getByLabelText("Name (optional)"), {
      target: { value: "Renamed PR watch" },
    });
    await submitWhenReady(
      within(watchEdit).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(upsertWatchPr).toHaveBeenCalledTimes(1);
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 4,
      name: "Renamed PR watch",
    });
  });

  it.each([
    'gh pr list --jq "length"',
    "git status | jq .",
    "ls $(pwd)",
    "gh pr merge 42",
    "git push",
    "ls > out",
    "echo ok",
    "test $HOME",
    "gh pr list \u201clength\u201d",
  ])("rejects an unsupported precheck %s", (cmd) => {
    expect(validRoutinePrecheck(cmd)).toBe(false);
  });

  it("explains the precheck policy, blocks invalid edits and saves a literal jq filter", async () => {
    const existing = createReminder();
    const updateRoutine = vi.fn<TestRouteHandler>(() => existing);
    renderPanel({ listRoomRoutines: list([existing]), updateRoutine }, false);
    const dialog = await openRoutine(/^Daily brief/);
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));
    const input = within(dialog).getByLabelText("Precheck command");
    expect(
      within(dialog).getByText(/Double quotes, pipes and variable expansion/),
    ).toBeVisible();
    fireEvent.change(input, { target: { value: 'gh pr list --jq "length"' } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    const save = within(dialog).getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    expect(updateRoutine).not.toHaveBeenCalled();
    const valid =
      "gh pr list --json number --jq 'if length > 0 then length else halt_error(1) end'";
    fireEvent.change(input, { target: { value: valid } });
    expect(input).toHaveAttribute("aria-invalid", "false");
    fireEvent.click(save);
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toMatchObject({
      precheck_command: valid,
    });
  });

  it("omits unchanged cadence, enabled, and unknown enum fields when renaming a routine", async () => {
    const futureEnumRoutine = {
      ...createReminder(),
      id: "routine_lossless",
      name: "Original hourly",
      instruction: "Check metrics",
      cadence: {
        kind: "every_n_hours" as const,
        timezone: "America/New_York",
        interval_hours: 3,
      },
      runs_in_mode:
        "ephemeral_sandbox" as unknown as TeamHubRoutine["runs_in_mode"],
      results_to_mode:
        "slack_dm" as unknown as TeamHubRoutine["results_to_mode"],
      enabled: true,
      revision: 7,
    } as TeamHubRoutine;
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...futureEnumRoutine,
      name: "Renamed hourly",
      revision: 8,
    }));

    renderPanel(
      { listRoomRoutines: list([futureEnumRoutine]), updateRoutine },
      false,
    );
    const dialog = await openRoutine(/^Original hourly/);
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Renamed hourly" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 7,
      instruction: "Check metrics",
      mention_actor_id: null,
      name: "Renamed hourly",
    });
  });

  it("classifies early-matched once_wait (enabled=false, event_triggered, future run_at) under Done rather than Paused", async () => {
    const futureDeadline = inDays(10, 12);
    const earlyFinishedWait: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_early_done",
      name: "Matched CI wait",
      instruction: "Report CI outcome",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: futureDeadline,
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#999",
      },
      enabled: false,
      last_fire_status: "event_triggered",
      next_run_at: undefined,
      revision: 3,
    };

    renderPanel({ listRoomRoutines: list([earlyFinishedWait]) });
    expect(await screen.findByRole("button", { name: /Done/ })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Paused" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Done/ }));
    expect(screen.getByText("Matched CI wait")).toBeVisible();
  });

  it("renders event_listener rules with redaction and preserves event_rules losslessly on rename", async () => {
    const eventListenerRoutine: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_evt_listener",
      name: "CI & Webhook Listener",
      instruction: "Investigate failures immediately",
      cadence: {
        kind: "event_listener",
        timezone: "UTC",
        event_rules: [
          {
            source: "github",
            event: "ci_failed",
            in: ["oldwinter/linger"],
            contains: "secret-keyword-never-render",
          },
          {
            source: "webhook",
            event: "call",
            webhook_id: "wh_0123456789abcdef0123456789abcdef",
          },
        ],
      },
      enabled: true,
      next_run_at: undefined,
      revision: 9,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...eventListenerRoutine,
      name: "Renamed Listener",
      revision: 10,
    }));

    renderPanel(
      { listRoomRoutines: list([eventListenerRoutine]), updateRoutine },
      false,
    );

    const section = await screen.findByRole("region", {
      name: "Event listeners",
    });
    expect(within(section).getByText("CI & Webhook Listener")).toBeVisible();
    expect(within(section).getByText("Event listener")).toBeVisible();
    expect(screen.queryByText(/secret-keyword-never-render/)).toBeNull();
    expect(
      screen.queryByText(/wh_0123456789abcdef0123456789abcdef/),
    ).toBeNull();

    fireEvent.click(
      within(section).getByRole("button", { name: /^Edit automation:/ }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(
      within(dialog).getByTestId("routine-event-listener-mode-locked"),
    ).toBeVisible();
    const summaryChips = within(dialog).getByTestId(
      "routine-event-listener-summary-chips",
    );
    expect(summaryChips).toHaveTextContent(
      "github.ci_failed in=oldwinter/linger contains=•••",
    );
    expect(summaryChips).toHaveTextContent("webhook.call webhook_id=•••");
    expect(dialog).not.toHaveTextContent("secret-keyword-never-render");
    expect(dialog).not.toHaveTextContent("wh_0123456789abcdef0123456789abcdef");
    expect(dialog.innerHTML).not.toContain("secret-keyword-never-render");
    expect(dialog.innerHTML).not.toContain(
      "wh_0123456789abcdef0123456789abcdef",
    );

    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Renamed Listener" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 9,
      instruction: "Investigate failures immediately",
      mention_actor_id: null,
      name: "Renamed Listener",
    });
  });

  it("hides precheck on event_listener and ignores stale watch_pr metadata instead of submitting once_wait", async () => {
    const staleEventListener = {
      ...createReminder(),
      id: "routine_evt_stale_watch",
      missed_run_grace_minutes: 15,
      name: "Stale Watch Listener",
      instruction: "Inspect CI",
      cadence: {
        kind: "event_listener" as const,
        timezone: "UTC",
        event_rules: [
          {
            source: "github" as const,
            event: "ci_failed",
            in: ["oldwinter/linger"],
          },
          {
            source: "webhook" as const,
            event: "call",
            webhook_id: "[redacted]",
            contains: "token=[redacted]",
          },
        ],
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#99",
        max_attempts: 2,
      },
      enabled: true,
      next_run_at: undefined,
      revision: 5,
    } as unknown as TeamHubRoutine;
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...staleEventListener,
      name: "Updated Listener",
      revision: 6,
    }));

    renderPanel(
      { listRoomRoutines: list([staleEventListener]), updateRoutine },
      false,
    );

    const section = await screen.findByRole("region", {
      name: "Event listeners",
    });
    fireEvent.click(
      within(section).getByRole("button", { name: /^Edit automation:/ }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(
      within(dialog).getByTestId("routine-event-listener-mode-locked"),
    ).toBeVisible();
    expect(
      within(dialog).queryByTestId("routine-watch-pr-mode-locked"),
    ).toBeNull();

    // Open Advanced options and verify precheck command input is hidden for event_listener.
    fireEvent.click(within(dialog).getByTestId("routine-advanced-toggle"));
    const advancedSection = within(dialog).getByTestId(
      "routine-advanced-section",
    );
    expect(
      within(advancedSection).queryByLabelText(
        /Precheck command|time ?zone|missed-run grace/i,
      ),
    ).toBeNull();

    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Updated Listener" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    const body = sentBody(updateRoutine, 0);
    expect(body).toEqual({
      expected_revision: 5,
      instruction: "Inspect CI",
      mention_actor_id: null,
      name: "Updated Listener",
    });
    expect(body).not.toHaveProperty("cadence");
    expect(body).not.toHaveProperty("precheck_command");
    expect(JSON.stringify(body)).not.toContain("[redacted]");
  });

  it("allows lossless metadata-only edits on RRULE routines without overwriting cadence or external targets (P2-10)", async () => {
    const rruleRoutine: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_rrule_edit",
      name: "Monthly Digest",
      instruction: "Summarize key metrics",
      mention_actor_id: "agent-1",
      cadence: {
        kind: "rrule",
        timezone: "America/New_York",
        rrule: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
      },
      results_to_mode: "external_channel",
      results_to_target: "channel:T_ACME:C_OPS",
      enabled: true,
      revision: 9,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...rruleRoutine,
      name: "Renamed Monthly Digest",
      revision: 10,
    }));

    renderPanel(
      { listRoomRoutines: list([rruleRoutine]), updateRoutine },
      false,
    );

    const section = await screen.findByRole("region", { name: "Recurring" });
    expect(within(section).getByText("RRULE")).toBeVisible();
    fireEvent.click(
      within(section).getByRole("button", { name: /^Edit automation:/ }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Edit automation",
    });
    expect(
      within(dialog).getByTestId("routine-rrule-mode-locked"),
    ).toBeVisible();
    expect(within(dialog).getByTestId("routine-rrule-editor")).toBeVisible();
    fireEvent.click(within(dialog).getByTestId("rrule-raw-toggle"));
    expect(within(dialog).getByTestId("rrule-raw-input")).toHaveValue(
      "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
    );

    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Renamed Monthly Digest" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    const body = sentBody(updateRoutine, 0);
    expect(body).toEqual({
      expected_revision: 9,
      instruction: "Summarize key metrics",
      mention_actor_id: "agent-1",
      name: "Renamed Monthly Digest",
    });
    expect(body).not.toHaveProperty("cadence");
    expect(body).not.toHaveProperty("results_to_mode");
    expect(body).not.toHaveProperty("results_to_target");
  });
});
