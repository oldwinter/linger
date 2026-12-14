import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
  type TestRouteRequest,
} from "@/test/teamhub-test-server";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { formatTimeOfDay } from "./routine-cadence";
import { routinesMessages } from "./routines.messages";
import { RemindersPanel } from "./reminders-panel";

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

/** The TeamHub Routine routes one test answers, by the call they serve. */
interface RoutineRoutes {
  createRoomRoutine?: TestRouteHandler;
  deleteRoutine?: TestRouteHandler;
  listRoomRoutines: TestRouteHandler;
  runRoutine?: TestRouteHandler;
  updateRoutine?: TestRouteHandler;
  upsertWatchPr?: TestRouteHandler;
}

function renderPanel(
  routes: RoutineRoutes,
  agentScoped = true,
  options: {
    includeMessageOnly?: boolean;
    mentionOptions?: {
      display_name: string;
      id: string;
      kind: "agent" | "human";
      tenant_id: string;
    }[];
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/routines",
    routes.listRoomRoutines,
  );
  if (routes.createRoomRoutine)
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/routines",
      routes.createRoomRoutine,
    );
  if (routes.updateRoutine)
    runtime.server.on(
      "PATCH",
      "/v0/routines/{routineId}",
      routes.updateRoutine,
    );
  if (routes.deleteRoutine)
    runtime.server.on(
      "DELETE",
      "/v0/routines/{routineId}",
      routes.deleteRoutine,
    );
  if (routes.runRoutine)
    runtime.server.on(
      "POST",
      "/v0/routines/{routineId}/run",
      routes.runRoutine,
    );
  if (routes.upsertWatchPr)
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/routines/watch-pr",
      routes.upsertWatchPr,
    );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RemindersPanel
          agentActorId={agentScoped ? AGENT : undefined}
          includeMessageOnly={options.includeMessageOnly}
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

/** The Routine ID and expected revision each delete request carried. */
function deletedRoutines(handler: ReturnType<typeof vi.fn<TestRouteHandler>>) {
  return handler.mock.calls.map(([request]: [TestRouteRequest]) => [
    request.params.routineId,
    Number(request.query.get("expected_revision")),
  ]);
}

/** The JSON body of one recorded route request. */
function sentBody(
  handler: ReturnType<typeof vi.fn<TestRouteHandler>>,
  call: number,
) {
  return handler.mock.calls[call]?.[0].body;
}

async function chooseWhen(
  dialog: HTMLElement,
  label: string,
  comboboxName = "When",
) {
  fireEvent.click(within(dialog).getByRole("combobox", { name: comboboxName }));
  fireEvent.click(await within(dialog).findByRole("option", { name: label }));
}

async function openRoutine(name: string | RegExp) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name: "Edit automation" });
}

async function openNewAutomationDialog(label = "New automation") {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  return screen.findByRole("dialog", { name: label });
}

describe("RemindersPanel", () => {
  it("never automatically modifies or deletes same-minute routines on render", async () => {
    const at = inDays(1, 9);
    const daily: TeamHubRoutine = {
      ...createReminder(),
      created_at: "2026-09-01T00:00:00Z",
      id: "routine_daily",
      instruction: "Write the daily brief",
      mention_actor_id: AGENT,
      name: "Daily brief",
      next_run_at: at,
    };
    const onceOtherAgent: TeamHubRoutine = {
      ...createReminder(),
      cadence: { kind: "once", timezone: "UTC", run_at: at },
      created_at: "2026-09-02T00:00:00Z",
      id: "routine_once_other",
      instruction: "Remind Agent B once",
      mention_actor_id: "agent-2",
      name: "One-off follow up",
      next_run_at: at,
      revision: 2,
    };
    const updateRoutine = vi.fn<TestRouteHandler>();
    const deleteRoutine = vi.fn<TestRouteHandler>();
    renderPanel(
      {
        deleteRoutine,
        listRoomRoutines: list([daily, onceOtherAgent]),
        updateRoutine,
      },
      false,
    );
    expect(await screen.findByText("Daily brief")).toBeVisible();
    expect(screen.getByText("One-off follow up")).toBeVisible();
    // Different cadence and target must not even offer a merge prompt.
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    expect(updateRoutine).not.toHaveBeenCalled();
    expect(deleteRoutine).not.toHaveBeenCalled();
  });

  it("offers an explicit dismissible merge for identical same-minute schedules without mutating on render", async () => {
    const at = inDays(1, 9);
    const older: TeamHubRoutine = {
      ...createReminder(),
      created_at: "2026-09-01T00:00:00Z",
      id: "routine_older",
      instruction: "Write the brief",
      name: "Brief",
      next_run_at: at,
    };
    const newer: TeamHubRoutine = {
      ...createReminder(),
      created_at: "2026-09-02T00:00:00Z",
      id: "routine_newer",
      instruction: "Send the notes",
      name: "Notes",
      next_run_at: at,
      revision: 2,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...older,
      instruction: "Write the brief\n\nSend the notes",
      revision: 2,
    }));
    const deleteRoutine = vi.fn<TestRouteHandler>();
    renderPanel({
      deleteRoutine,
      listRoomRoutines: list([newer, older]),
      updateRoutine,
    });
    expect(await screen.findByText("Brief")).toBeVisible();
    expect(screen.getByText("Notes")).toBeVisible();
    expect(updateRoutine).not.toHaveBeenCalled();
    expect(deleteRoutine).not.toHaveBeenCalled();

    const mergeButton = screen.getByRole("button", { name: "Merge" });
    expect(mergeButton).toBeVisible();
    fireEvent.click(mergeButton);

    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toMatchObject({
      expected_revision: 1,
      instruction: "Write the brief\n\nSend the notes",
    });
    await waitFor(() =>
      expect(deletedRoutines(deleteRoutine)).toEqual([["routine_newer", 2]]),
    );
  });

  it("lets the user dismiss the same-minute merge notice without any server writes", async () => {
    const at = inDays(1, 9);
    const first: TeamHubRoutine = {
      ...createReminder(),
      cadence: { kind: "once", timezone: "UTC", run_at: at },
      created_at: "2026-09-01T00:00:00Z",
      id: "routine_m1",
      instruction: "Follow up on design",
      name: "Meeting item 1",
      next_run_at: at,
    };
    const second: TeamHubRoutine = {
      ...createReminder(),
      cadence: { kind: "once", timezone: "UTC", run_at: at },
      created_at: "2026-09-02T00:00:00Z",
      id: "routine_m2",
      instruction: "Send contract",
      name: "Meeting item 2",
      next_run_at: at,
      revision: 2,
    };
    const updateRoutine = vi.fn<TestRouteHandler>();
    const deleteRoutine = vi.fn<TestRouteHandler>();
    renderPanel({
      deleteRoutine,
      listRoomRoutines: list([first, second]),
      updateRoutine,
    });
    expect(await screen.findByText("Meeting item 1")).toBeVisible();
    expect(screen.getByText("Meeting item 2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Keep separate" }));
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    expect(screen.getByText("Meeting item 1")).toBeVisible();
    expect(screen.getByText("Meeting item 2")).toBeVisible();
    expect(updateRoutine).not.toHaveBeenCalled();
    expect(deleteRoutine).not.toHaveBeenCalled();
  });

  it("names each routine and says when it only posts a message", async () => {
    renderPanel({ listRoomRoutines: list([createReminder()]) });
    expect(
      await screen.findByRole("button", { name: /^Daily brief/ }),
    ).toBeVisible();
    expect(screen.getByText(/Message only$/)).toBeVisible();
    // The long instruction stays in the dialog, and deleting happens there.
    expect(screen.queryByText("Write the daily brief")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Delete automation" }),
    ).toBeNull();
  });
  it("shows the empty state when the Room has no routines", async () => {
    renderPanel({ listRoomRoutines: list([]) });
    expect(
      await screen.findByText("No automations in this room yet."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New automation" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Paused" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Done/ })).toBeNull();
  });

  it("lays one-time reminders out by day and keeps recurring, paused and done apart", async () => {
    const once = (days: number) => ({
      kind: "once" as const,
      timezone: "UTC",
      run_at: inDays(days),
    });
    renderPanel({
      listRoomRoutines: list([
        {
          ...createReminder(),
          id: "r1",
          name: "Pay the bill",
          instruction: "Pay the bill",
          cadence: once(4),
          next_run_at: inDays(4),
        },
        {
          ...createReminder(),
          id: "r2",
          name: "Vote",
          instruction: "Vote",
          cadence: once(1),
          next_run_at: inDays(1),
        },
        {
          ...createReminder(),
          id: "r3",
          name: "Inbox sweep",
          instruction: "Inbox sweep",
          cadence: {
            kind: "weekly",
            timezone: "UTC",
            hour: 0,
            minute: 0,
            weekdays: ["monday"],
          },
          next_run_at: undefined,
        },
        {
          ...createReminder(),
          id: "r4",
          name: "On hold",
          instruction: "On hold",
          enabled: false,
        },
        {
          ...createReminder(),
          id: "r5",
          name: "Old check",
          instruction: "Old check",
          enabled: false,
          next_run_at: undefined,
          cadence: once(-3),
        },
      ]),
    });
    const upcoming = await screen.findByRole("region", { name: "Upcoming" });
    const vote = within(upcoming).getByText("Vote");
    const bill = within(upcoming).getByText("Pay the bill");
    expect(within(upcoming).getByText(/^Tomorrow · /)).toBeVisible();
    expect(within(upcoming).getByText(/ · in 4 days/)).toBeVisible();
    expect(within(upcoming).queryByText(/Once/)).not.toBeInTheDocument();
    // The sooner run comes first.
    expect(
      vote.compareDocumentPosition(bill) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // A repeating Routine is recurring, whether or not it has a next run yet.
    const recurring = screen.getByRole("region", { name: "Recurring" });
    expect(within(recurring).getByText("Inbox sweep")).toBeVisible();
    expect(within(recurring).getByText(/^Monday · /)).toBeVisible();
    expect(within(upcoming).queryByText("Inbox sweep")).toBeNull();
    const paused = screen.getByRole("region", { name: "Paused" });
    const pausedSwitch = within(paused).getByRole("switch", {
      name: "Enable automation",
    });
    expect(pausedSwitch).not.toBeChecked();
    expect(pausedSwitch).toHaveClass("h-10", "min-w-11", "md:h-9");
    expect(pausedSwitch).not.toHaveClass("h-4", "w-7");
    // Done one-shot Routines stay folded away until asked for.
    expect(screen.queryByText("Old check")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Done/ }));
    expect(screen.getByText("Old check")).toBeVisible();
  });

  it("holds a one-time reminder until later today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 14, 10, 0, 0));
    const runAt = new Date(2026, 10, 14, 11, 0, 0).toISOString();
    const held = new Date(2026, 10, 14, 14, 0, 0).toISOString();
    let current: TeamHubRoutine = {
      ...createReminder(),
      name: "Call Mom",
      instruction: "Call Mom",
      cadence: { kind: "once", timezone: "UTC", run_at: runAt },
      next_run_at: runAt,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(({ body }) => {
      const cadence = (body as { cadence: { run_at: string } }).cadence;
      expect(cadence.run_at).toBe(held);
      current = {
        ...current,
        cadence: { kind: "once", timezone: "UTC", run_at: cadence.run_at },
        next_run_at: cadence.run_at,
        revision: 2,
      };
      return current;
    });
    renderPanel({
      listRoomRoutines: vi.fn<TestRouteHandler>(() => ({
        items: [current],
        page: { has_more: false },
      })),
      updateRoutine,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Later today" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledOnce());
    expect(
      await screen.findByText(formatTimeOfDay(held), { exact: false }),
    ).toBeVisible();
    vi.useRealTimers();
  });

  it("opens a routine in a dialog to edit, run or delete it", async () => {
    const deleteRoutine = vi.fn<TestRouteHandler>();
    renderPanel({ listRoomRoutines: list([createReminder()]), deleteRoutine });
    const dialog = await openRoutine(/Daily brief/);
    expect(within(dialog).queryByLabelText("Name (optional)")).toBeNull();
    expect(
      within(dialog).queryByRole("combobox", { name: "Mention" }),
    ).toBeNull();
    expect(within(dialog).getByLabelText("Instruction")).toHaveValue(
      "Write the daily brief",
    );
    expect(
      within(dialog).getByRole("button", { name: "Run now" }),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("combobox", { name: "Mention" }),
    ).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(deleteRoutine).not.toHaveBeenCalled();
    expect(
      within(dialog).getByText(translate(routinesMessages.deleteQuestion)),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deleteRoutine).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: translate(routinesMessages.confirmDeleteRoutine),
      }),
    );
    await waitFor(() =>
      expect(deletedRoutines(deleteRoutine)).toContainEqual(["routine_1", 1]),
    );
  });

  it("can rename a routine and remove its Agent target", async () => {
    const reminder = createReminder();
    const updateRoutine = vi.fn<TestRouteHandler>(() => createReminder());
    renderPanel(
      {
        listRoomRoutines: list([
          { ...createReminder(), mention_actor_id: AGENT },
        ]),
        updateRoutine,
      },
      false,
    );
    const dialog = await openRoutine(/Daily brief/);
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Morning update" },
    });
    fireEvent.click(within(dialog).getByRole("combobox", { name: "Mention" }));
    fireEvent.click(await screen.findByRole("option", { name: "None" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateRoutine).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            name: "Morning update",
            mention_actor_id: null,
          }),
          params: { routineId: reminder.id },
        }),
      ),
    );
  });

  it.each(["Save", "Run now", "Delete"] as const)(
    "protects edits and other commands while %s is pending",
    async (action) => {
      let finish!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const pending = vi.fn<TestRouteHandler>(() => response);
      renderPanel(
        {
          listRoomRoutines: list([
            { ...createReminder(), mention_actor_id: AGENT },
          ]),
          updateRoutine: pending,
          runRoutine: pending,
          deleteRoutine: pending,
        },
        false,
      );
      const dialog = await openRoutine(/Daily brief/);
      const instruction = within(dialog).getByLabelText("Instruction");
      if (action === "Save") {
        fireEvent.change(instruction, {
          target: { value: "Prepare the updated brief" },
        });
        await chooseWhen(dialog, "Weekdays");
        expect(
          within(dialog).getByRole("button", { name: "Run now" }),
        ).toBeDisabled();
      }
      if (action === "Delete") {
        fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
        fireEvent.click(
          within(dialog).getByRole("button", {
            name: translate(routinesMessages.confirmDeleteRoutine),
          }),
        );
      } else {
        fireEvent.click(within(dialog).getByRole("button", { name: action }));
      }
      await waitFor(() => expect(pending).toHaveBeenCalledOnce());

      for (const label of [
        "Instruction",
        "Name (optional)",
        "Hour",
        "Minute",
      ]) {
        expect(within(dialog).getByLabelText(label)).toBeDisabled();
      }
      for (const name of ["When", "Mention"]) {
        expect(within(dialog).getByRole("combobox", { name })).toBeDisabled();
      }
      if (action === "Save") {
        expect(
          within(dialog).getByRole("checkbox", { name: "Friday" }),
        ).toBeDisabled();
      }
      expect(
        within(dialog).getByRole("button", { name: "9 AM" }),
      ).toBeDisabled();
      for (const button of within(dialog).getAllByRole("button")) {
        if (button.getAttribute("aria-label") === "Close") continue;
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      fireEvent(
        dialog,
        new Event("cancel", { bubbles: true, cancelable: true }),
      );
      fireEvent.click(dialog);
      fireEvent.submit(instruction.closest("form")!);
      expect(dialog).toBeInTheDocument();
      expect(pending).toHaveBeenCalledOnce();

      finish(
        teamHubErrorResponse(
          409,
          "ROUTINE_CONFLICT",
          "This routine changed. Try again.",
        ),
      );
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        "This routine changed. Try again.",
      );
      expect(instruction).toHaveValue(
        action === "Save"
          ? "Prepare the updated brief"
          : "Write the daily brief",
      );
      expect(instruction).toBeEnabled();
      expect(within(dialog).getByLabelText("Hour")).toBeEnabled();
      expect(
        within(dialog).getByRole("button", { name: "Save" }),
      ).toBeEnabled();
      expect(
        within(dialog).getByRole("button", { name: "Delete" }),
      ).toBeEnabled();
      if (action === "Save") {
        expect(
          within(dialog).getByRole("button", { name: "Run now" }),
        ).toBeDisabled();
      } else {
        expect(
          within(dialog).getByRole("button", { name: "Run now" }),
        ).toBeEnabled();
      }
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(dialog).not.toBeInTheDocument();
    },
  );

  it("preserves the name and target when editing an Agent's routine", async () => {
    const reminder = createReminder();
    const updateRoutine = vi.fn<TestRouteHandler>(() => createReminder());
    renderPanel({
      listRoomRoutines: list([
        { ...createReminder(), mention_actor_id: AGENT },
      ]),
      updateRoutine,
    });
    const dialog = await openRoutine(/Daily brief/);
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Write the updated brief" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateRoutine).toHaveBeenCalledWith(
        expect.objectContaining({
          body: {
            expected_revision: 1,
            instruction: "Write the updated brief",
          },
          params: { routineId: reminder.id },
        }),
      ),
    );
  });

  it("creates a weekday routine, named after its instruction and waking the Agent", async () => {
    const createRoomRoutine = vi.fn<TestRouteHandler>(() => createReminder());
    renderPanel({ listRoomRoutines: list([]), createRoomRoutine });
    const dialog = await openNewAutomationDialog();
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Remind me to leave work.\nBring the laptop." },
    });
    await chooseWhen(dialog, "Weekdays");
    expect(
      within(dialog).getByRole("checkbox", { name: "Friday" }),
    ).toBeChecked();
    expect(
      within(dialog).getByRole("button", { name: "9 AM" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText("Mon–Fri · 9:00 AM")).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createRoomRoutine).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sentBody(createRoomRoutine, 0)).toMatchObject({
      name: "Remind me to leave work.",
      mention_actor_id: AGENT,
      cadence: {
        kind: "weekly",
        hour: 9,
        minute: 0,
        weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
      },
    });
  });

  it("keeps a new routine editable after a failed creation", async () => {
    let finish!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const create = vi.fn<TestRouteHandler>().mockReturnValueOnce(response);
    create.mockReturnValue(createReminder());
    renderPanel({
      listRoomRoutines: list([]),
      createRoomRoutine: create,
    });
    const dialog = await openNewAutomationDialog();
    const instruction = within(dialog).getByLabelText("Instruction");
    fireEvent.change(instruction, {
      target: { value: "Review the launch brief tomorrow." },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());

    expect(
      within(dialog).getByRole("button", { name: "Creating…" }),
    ).toBeDisabled();
    expect(instruction).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(dialog).toBeInTheDocument();

    finish(
      teamHubErrorResponse(
        503,
        "SERVICE_UNAVAILABLE",
        "Routines are unavailable. Try again.",
      ),
    );
    await within(dialog).findByRole("alert");
    expect(instruction).toBeEnabled();
    expect(instruction).toHaveValue("Review the launch brief tomorrow.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(create).toHaveBeenCalledTimes(2);
    expect(sentBody(create, 1)).toEqual(sentBody(create, 0));
  });

  it("lets an app listener only pause and resume", async () => {
    const reminder = createReminder();
    const updateRoutine = vi.fn<TestRouteHandler>(() => createReminder());
    const { cadence: _cadence, next_run_at: _next, ...base } = reminder;
    renderPanel(
      {
        listRoomRoutines: () => ({
          items: [
            { ...base, name: "Watch my inbox", listener: { app: "gmail" } },
          ],
          page: { has_more: false },
        }),
        updateRoutine,
      },
      false,
    );
    expect(await screen.findByText("Watching Gmail")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Edit automation" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete automation" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Watch my inbox"));
    expect(
      screen.queryByRole("heading", { name: "Edit automation" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Pause automation" }));
    await waitFor(() =>
      expect(updateRoutine).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { expected_revision: 1, enabled: false },
          params: { routineId: "routine_1" },
        }),
      ),
    );
  });

  it("hides automatically managed listeners in an Agent's routines", async () => {
    const { cadence: _cadence, next_run_at: _next, ...base } = createReminder();
    renderPanel({
      listRoomRoutines: list([
        { ...base, name: "Watch my inbox", listener: { app: "gmail" } },
      ]),
    });
    expect(
      await screen.findByText("No automations in this room yet."),
    ).toBeVisible();
    expect(screen.queryByText("Watching Gmail")).toBeNull();
  });

  it("lists only this Agent's routines", async () => {
    renderPanel({
      listRoomRoutines: list([
        {
          ...createReminder(),
          id: "r1",
          instruction: "Created",
          name: "Created",
          next_run_at: inDays(1, 9),
        },
        {
          ...createReminder(),
          created_by_actor_id: "human-1",
          id: "r2",
          instruction: "Mentioned",
          mention_actor_id: AGENT,
          name: "Mentioned",
          next_run_at: inDays(1, 10),
        },
        {
          ...createReminder(),
          id: "r3",
          name: "Other",
          instruction: "Other",
          created_by_actor_id: "human-1",
        },
      ]),
    });
    expect(await screen.findByText("Created")).toBeVisible();
    expect(screen.getByText("Mentioned")).toBeVisible();
    expect(screen.queryByText("Other")).toBeNull();
  });

  it("offers to undo a pause for a few seconds", async () => {
    const paused = { ...createReminder(), enabled: false, revision: 2 };
    const updateRoutine = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(paused)
      .mockReturnValueOnce({ ...createReminder(), revision: 3 });
    renderPanel({ listRoomRoutines: list([createReminder()]), updateRoutine });
    fireEvent.click(
      await screen.findByRole("switch", { name: "Pause automation" }),
    );
    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent("Paused “Daily brief”");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(2));
    expect(sentBody(updateRoutine, 1)).toEqual({
      expected_revision: 2,
      enabled: true,
    });
  });

  it("opens the time menu from the field and accepts typed times", async () => {
    renderPanel({ listRoomRoutines: list([]) });
    await openNewAutomationDialog();
    const hour = screen.getByRole("textbox", { name: "Hour" });
    const minute = screen.getByRole("textbox", { name: "Minute" });
    fireEvent.focus(hour);
    expect(screen.getByRole("listbox", { name: "Hours" })).toBeVisible();
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Hours" })).getByRole(
        "option",
        { name: "14" },
      ),
    );
    fireEvent.click(
      within(screen.getByRole("listbox", { name: "Minutes" })).getByRole(
        "option",
        { name: "05" },
      ),
    );
    expect(hour).toHaveValue("14");
    expect(minute).toHaveValue("05");
    fireEvent.focus(hour);
    fireEvent.change(hour, { target: { value: "08" } });
    fireEvent.change(minute, { target: { value: "30" } });
    expect(hour).toHaveValue("08");
    expect(minute).toHaveValue("30");
    fireEvent.focus(hour);
    expect(screen.getByRole("listbox", { name: "Hours" })).toBeVisible();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox", { name: "Hours" })).toBeNull();
  });
});

describe("weekly routine editing", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { timezone: "UTC", label: "Every day", kind: "daily" },
    { timezone: "UTC", label: "Every week", kind: "weekly" },
    { timezone: "America/New_York", label: "Every day", kind: "daily" },
    { timezone: "America/New_York", label: "Every week", kind: "weekly" },
  ])(
    "uses browser time when changing a $timezone interval to $kind",
    async ({ timezone, label, kind }) => {
      vi.spyOn(
        Intl.DateTimeFormat.prototype,
        "resolvedOptions",
      ).mockReturnValue({
        ...Intl.DateTimeFormat().resolvedOptions(),
        timeZone: "Asia/Shanghai",
      });
      const saved: TeamHubRoutine = {
        ...createReminder(),
        cadence: { kind: "every_n_hours", timezone, interval_hours: 4 },
      };
      const updateRoutine = vi.fn<TestRouteHandler>(() => saved);
      renderPanel({ listRoomRoutines: list([saved]), updateRoutine });
      const dialog = await openRoutine(/Daily brief/);
      await chooseWhen(dialog, label);
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
      expect(sentBody(updateRoutine, 0)).toMatchObject({
        cadence: {
          kind,
          timezone: "Asia/Shanghai",
          hour: 9,
          minute: 0,
        },
      });
    },
  );

  it("keeps saved weekdays and timezone when editing", async () => {
    const saved: TeamHubRoutine = {
      ...createReminder(),
      cadence: {
        kind: "weekly",
        timezone: "Pacific/Auckland",
        hour: 21,
        minute: 0,
        weekdays: ["monday", "wednesday", "friday"],
      },
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => saved);
    renderPanel({ listRoomRoutines: list([saved]), updateRoutine });
    await screen.findByText(/^Mon, Wed, Fri/);
    const dialog = await openRoutine(/Daily brief/);
    expect(
      within(dialog).getByRole("checkbox", { name: "Wednesday" }),
    ).toBeChecked();
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: "Wednesday" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toMatchObject({
      cadence: { weekdays: ["monday", "friday"], timezone: "Pacific/Auckland" },
    });
  });

  it("refuses to save a weekly routine with no weekday", async () => {
    const saved: TeamHubRoutine = {
      ...createReminder(),
      cadence: {
        kind: "weekly",
        timezone: "UTC",
        hour: 21,
        minute: 0,
        weekdays: ["friday"],
      },
    };
    const updateRoutine = vi.fn<TestRouteHandler>();
    renderPanel({ listRoomRoutines: list([saved]), updateRoutine });
    const dialog = await openRoutine(/Daily brief/);
    expect(
      within(dialog).getByRole("checkbox", { name: "Friday" }),
    ).toBeChecked();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "Friday" }));
    expect(within(dialog).getByText("Choose a time")).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Choose at least one weekday.",
    );
    expect(updateRoutine).not.toHaveBeenCalled();
  });
});

describe("minute-interval routines", () => {
  it("displays Every N min, opens RoutineDialog with prefilled interval, and allows pause, resume, and delete", async () => {
    const minuteRoutine: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_min_10",
      name: "Check build",
      instruction: "Check CI status",
      mention_actor_id: AGENT,
      cadence: {
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 10,
      },
      enabled: true,
      revision: 3,
    };
    const pausedRoutine: TeamHubRoutine = {
      ...minuteRoutine,
      enabled: false,
      revision: 4,
    };
    const resumedRoutine: TeamHubRoutine = {
      ...minuteRoutine,
      enabled: true,
      revision: 5,
    };
    let current = minuteRoutine;
    const updateRoutine = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(() => {
        current = pausedRoutine;
        return pausedRoutine;
      })
      .mockImplementationOnce(() => {
        current = resumedRoutine;
        return resumedRoutine;
      });
    const deleteRoutine = vi.fn<TestRouteHandler>();
    renderPanel({
      listRoomRoutines: () => ({ items: [current], page: { has_more: false } }),
      updateRoutine,
      deleteRoutine,
    });
    expect(await screen.findByText("Check build")).toBeVisible();
    expect(screen.getByText("Every 10 min")).toBeVisible();
    // Pause sends only expected_revision and enabled (never alters cadence).
    fireEvent.click(screen.getByRole("switch", { name: "Pause automation" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 3,
      enabled: false,
    });
    // Resume sends only expected_revision and enabled.
    fireEvent.click(
      await screen.findByRole("switch", { name: "Enable automation" }),
    );
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(2));
    expect(sentBody(updateRoutine, 1)).toEqual({
      expected_revision: 4,
      enabled: true,
    });
    expect(await screen.findByText("Every 10 min")).toBeVisible();
    // Clicking the minute routine row opens RoutineDialog prefilled with 10 min and supports delete.
    const dialog = await openRoutine(/Check build/);
    expect(
      within(dialog).getByLabelText("Custom interval (minutes)"),
    ).toHaveValue(10);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(deleteRoutine).not.toHaveBeenCalled();
    expect(
      within(dialog).getByText(translate(routinesMessages.deleteQuestion)),
    ).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: translate(routinesMessages.confirmDeleteRoutine),
      }),
    );
    await waitFor(() =>
      expect(deletedRoutines(deleteRoutine)).toContainEqual([
        "routine_min_10",
        5,
      ]),
    );
  });

  it("shows an error alert when deleting a minute-interval routine fails", async () => {
    const minuteRoutine: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_min_conflict",
      name: "Check build",
      cadence: {
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 10,
      },
      revision: 3,
    };
    const deleteRoutine = vi.fn<TestRouteHandler>(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: "CONFLICT",
              message: "Routine revision is out of date.",
              request_id: "req-conflict",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
    );
    renderPanel({
      listRoomRoutines: list([minuteRoutine]),
      deleteRoutine,
    });
    const dialog = await openRoutine(/Check build/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: translate(routinesMessages.confirmDeleteRoutine),
      }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /revision is out of date/i,
    );
  });

  it("keeps creating and editing hourly routines unchanged without minute options", async () => {
    const createRoomRoutine = vi.fn<TestRouteHandler>(() => createReminder());
    renderPanel({ listRoomRoutines: list([]), createRoomRoutine });
    const dialog = await openNewAutomationDialog();
    fireEvent.change(within(dialog).getByLabelText("Instruction"), {
      target: { value: "Hourly status check" },
    });
    await chooseWhen(dialog, "Every few hours");
    for (const label of ["1h", "2h", "3h", "4h", "6h", "12h"]) {
      expect(within(dialog).getByRole("button", { name: label })).toBeVisible();
    }
    expect(within(dialog).queryByRole("button", { name: /min/i })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createRoomRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(createRoomRoutine, 0)).toMatchObject({
      cadence: { kind: "every_n_hours", interval_hours: 2 },
    });
  });

  it("shows an error alert when toggling a routine switch fails", async () => {
    renderPanel({
      listRoomRoutines: list([createReminder()]),
      updateRoutine: vi.fn<TestRouteHandler>(() =>
        teamHubErrorResponse(
          503,
          "ROUTINE_UNAVAILABLE",
          "Could not pause this routine.",
        ),
      ),
    });
    const toggle = await screen.findByRole("switch", {
      name: "Pause automation",
    });
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not pause this routine.",
    );
  });

  it("shows all room routines with clear audience labels when not scoped to one agent", async () => {
    renderPanel(
      {
        listRoomRoutines: list([
          {
            ...createReminder(),
            id: "r-agent",
            name: "Standup summary",
            created_by_actor_id: "human-1",
            mention_actor_id: AGENT,
            next_run_at: inDays(1, 9),
          },
          {
            ...createReminder(),
            id: "r-message-only",
            name: "Water the plants",
            created_by_actor_id: "human-1",
            mention_actor_id: undefined,
            next_run_at: inDays(1, 10),
          },
        ]),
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
    expect(await screen.findByText("Standup summary")).toBeVisible();
    expect(screen.getByText(/Wakes Codex$/)).toBeVisible();
    expect(screen.getByText("Water the plants")).toBeVisible();
    expect(screen.getByText(/Message only$/)).toBeVisible();
  });

  it("includes message-only routines for an Agent when includeMessageOnly is set", async () => {
    renderPanel(
      {
        listRoomRoutines: list([
          {
            ...createReminder(),
            id: "r-dm-msg",
            name: "Stretch break",
            created_by_actor_id: "human-1",
            mention_actor_id: undefined,
            next_run_at: inDays(1, 9),
          },
          {
            ...createReminder(),
            id: "r-other-agent",
            name: "Other agent work",
            created_by_actor_id: "human-1",
            mention_actor_id: "agent-other",
            next_run_at: inDays(1, 10),
          },
        ]),
      },
      true,
      { includeMessageOnly: true },
    );
    expect(await screen.findByText("Stretch break")).toBeVisible();
    expect(screen.getByText(/Message only$/)).toBeVisible();
    expect(screen.queryByText("Other agent work")).toBeNull();
  });

  it("supports Today and Pick a date defaulting to today with past-time validation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 14, 14, 30, 0));
    try {
      const createRoomRoutine = vi.fn<TestRouteHandler>(() => createReminder());
      renderPanel({ listRoomRoutines: list([]), createRoomRoutine });
      const dialog = await openNewAutomationDialog();
      fireEvent.click(within(dialog).getByRole("tab", { name: "One-time" }));
      fireEvent.change(within(dialog).getByLabelText("Instruction"), {
        target: { value: "Check evening deploy" },
      });

      // Pick a date defaults to today's local date.
      await chooseWhen(dialog, "Pick a date");
      expect(within(dialog).getByLabelText("Date")).toHaveValue("2026-11-14");

      // Choosing Today at 9:00 AM (already passed at 2:30 PM) warns and prevents submission.
      await chooseWhen(dialog, "Today");
      expect(
        within(dialog).getByText(
          "That time has already passed today. Choose a later time or another day.",
        ),
      ).toBeVisible();
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        "That time has already passed today.",
      );
      expect(createRoomRoutine).not.toHaveBeenCalled();

      // Choosing a later time today clears the hint and allows creating.
      fireEvent.click(within(dialog).getByRole("button", { name: "6 PM" }));
      expect(
        within(dialog).queryByText(/already passed today/i),
      ).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
      await waitFor(() => expect(createRoomRoutine).toHaveBeenCalledTimes(1));
      const body = sentBody(createRoomRoutine, 0) as {
        cadence: { kind: string; run_at: string };
      };
      expect(body.cadence.kind).toBe("once");
      expect(new Date(body.cadence.run_at).getTime()).toBe(
        new Date(2026, 10, 14, 18, 0, 0).getTime(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables Run now while edits are unsaved and explains why", async () => {
    const runRoutine = vi.fn<TestRouteHandler>(() => ({ ok: true }));
    renderPanel({ listRoomRoutines: list([createReminder()]), runRoutine });
    const dialog = await openRoutine(/Daily brief/);
    const runNow = within(dialog).getByRole("button", { name: "Run now" });
    expect(runNow).toBeEnabled();
    expect(
      within(dialog).queryByText(
        translate(routinesMessages.saveChangesBeforeRunningNowHint),
      ),
    ).toBeNull();

    const instruction = within(dialog).getByLabelText("Instruction");
    fireEvent.change(instruction, {
      target: { value: "Write a shorter brief" },
    });
    expect(runNow).toBeDisabled();
    expect(
      within(dialog).getByText(
        translate(routinesMessages.saveChangesBeforeRunningNowHint),
      ),
    ).toBeVisible();
    fireEvent.click(runNow);
    expect(runRoutine).not.toHaveBeenCalled();

    // Reverting to the original value re-enables Run now.
    fireEvent.change(instruction, {
      target: { value: "Write the daily brief" },
    });
    expect(runNow).toBeEnabled();
    expect(
      within(dialog).queryByText(
        translate(routinesMessages.saveChangesBeforeRunningNowHint),
      ),
    ).toBeNull();
  });

  it("offers Retry when routines fail to load", async () => {
    let fail = true;
    renderPanel({
      listRoomRoutines: () => {
        if (fail) {
          fail = false;
          return teamHubErrorResponse(503, "ROUTINES_UNAVAILABLE");
        }
        return { items: [createReminder()], page: { has_more: false } };
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Automations could not be loaded.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Daily brief")).toBeVisible();
  });

  it("localizes past-time validation messages in RoutineDialog when zh-CN is active", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 14, 14, 30, 0));
    await setLanguage("zh-CN");
    try {
      const createRoomRoutine = vi.fn<TestRouteHandler>(() => createReminder());
      renderPanel({ listRoomRoutines: list([]), createRoomRoutine });
      const dialog = await openNewAutomationDialog(zhCN.routines.newRoutine);
      fireEvent.click(
        within(dialog).getByRole("tab", { name: zhCN.routines.modeOnce }),
      );
      fireEvent.change(
        within(dialog).getByLabelText(zhCN.routines.instruction),
        {
          target: { value: "Check evening deploy" },
        },
      );

      await chooseWhen(dialog, zhCN.routines.today, zhCN.routines.when);
      expect(
        within(dialog).getByText(zhCN.routines.pastTimeToday),
      ).toBeVisible();
      fireEvent.click(
        within(dialog).getByRole("button", { name: zhCN.routines.create }),
      );
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        zhCN.routines.pastTimeToday,
      );

      await chooseWhen(dialog, zhCN.routines.whenDate, zhCN.routines.when);
      fireEvent.change(within(dialog).getByLabelText(zhCN.routines.date), {
        target: { value: "2026-11-13" },
      });
      expect(
        within(dialog).getByText(zhCN.routines.pastDateTime),
      ).toBeVisible();
      expect(createRoomRoutine).not.toHaveBeenCalled();
    } finally {
      resetLanguageForTest();
      vi.useRealTimers();
    }
  });

  it("groups once_wait routines under Waiting for event instead of Recurring and expands event trigger details", async () => {
    const deadline = inDays(2, 15);
    const onceWaitRoutine: TeamHubRoutine = {
      ...createReminder(),
      id: "routine_wait_pr",
      name: "Watch PR #402 CI",
      instruction: "Summarize CI results and merge when green.",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#402",
        wait_event_kinds: ["ci_finished", "pr_merged"],
        run_at: deadline,
      },
      precheck_command: "gh pr checks 402",
      enabled: true,
      revision: 2,
      next_run_at: deadline,
    };
    const updateRoutine = vi.fn<TestRouteHandler>(() => ({
      ...onceWaitRoutine,
      enabled: false,
      revision: 3,
    }));

    renderPanel({
      listRoomRoutines: list([createReminder(), onceWaitRoutine]),
      updateRoutine,
    });

    const waitingSection = await screen.findByRole("region", {
      name: "Waiting for event",
    });
    const recurringSection = screen.getByRole("region", { name: "Recurring" });

    expect(within(waitingSection).getByText("Watch PR #402 CI")).toBeVisible();
    expect(within(waitingSection).getByText("Event wait")).toBeVisible();
    expect(within(recurringSection).queryByText("Watch PR #402 CI")).toBeNull();
    expect(within(recurringSection).getByText("Daily brief")).toBeVisible();

    // Clicking the once_wait row expands inline trigger, filter, quiet precheck, and instruction details.
    const toggleRow = within(waitingSection).getByRole("button", {
      name: /Watch PR #402 CI/,
    });
    expect(toggleRow).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggleRow);
    expect(toggleRow).toHaveAttribute("aria-expanded", "true");
    expect(within(waitingSection).getByText("GitHub")).toBeVisible();
    expect(
      within(waitingSection).getByText("oldwinter/linger#402"),
    ).toBeVisible();
    expect(within(waitingSection).getByText("ci_finished")).toBeVisible();
    expect(within(waitingSection).getByText("pr_merged")).toBeVisible();
    expect(within(waitingSection).getByText("Quiet precheck")).toBeVisible();
    expect(within(waitingSection).getByText("gh pr checks 402")).toBeVisible();
    expect(
      within(waitingSection).getByText(
        "Summarize CI results and merge when green.",
      ),
    ).toBeVisible();

    // Enable/disable switch remains directly accessible on the row.
    fireEvent.click(
      within(waitingSection).getByRole("switch", { name: "Pause automation" }),
    );
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledOnce());
  });

  it("expands cron routines into an inspectable disclosure panel with readable schedule and copyable expression", async () => {
    const previousClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });

    try {
      const cronRoutine: TeamHubRoutine = {
        ...createReminder(),
        id: "routine_cron_1",
        name: "Weekday release triage",
        instruction: "Check release blockers before standup.",
        cadence: {
          kind: "cron",
          timezone: "America/New_York",
          cron_expression: "30 9 * * 1-5",
        },
        model_override: "sonnet",
        last_fire_status: "skipped_precheck",
        enabled: true,
        revision: 4,
        next_run_at: inDays(1, 9),
      };

      renderPanel({
        listRoomRoutines: list([cronRoutine]),
      });

      const recurringSection = await screen.findByRole("region", {
        name: "Recurring",
      });
      expect(
        within(recurringSection).getByText("Weekday release triage"),
      ).toBeVisible();
      expect(within(recurringSection).getByText("Cron")).toBeVisible();

      const rowButton = within(recurringSection).getByRole("button", {
        name: /Weekday release triage/,
      });
      expect(rowButton).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(rowButton);
      expect(rowButton).toHaveAttribute("aria-expanded", "true");

      expect(within(recurringSection).getByText("30 9 * * 1-5")).toBeVisible();
      expect(
        within(recurringSection).getByText(/Mon–Fri · 9:30/),
      ).toBeVisible();
      expect(
        within(recurringSection).getByText("America/New_York"),
      ).toBeVisible();
      expect(within(recurringSection).getByText("sonnet")).toBeVisible();
      expect(
        within(recurringSection).getByText("Skipped (precheck)"),
      ).toBeVisible();
      expect(
        within(recurringSection).getByText(
          "Check release blockers before standup.",
        ),
      ).toBeVisible();

      fireEvent.click(
        within(recurringSection).getByRole("button", {
          name: "Copy cron expression",
        }),
      );
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("30 9 * * 1-5"),
      );
      expect(await within(recurringSection).findByText("Copied")).toBeVisible();
    } finally {
      if (previousClipboard) {
        Object.defineProperty(navigator, "clipboard", previousClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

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

    // P2-11: New automation dialog shows strictly 3 top-level tabs without PR watch jargon on first screen.
    const createDialog = await openNewAutomationDialog();
    const topTabs = within(createDialog).getAllByRole("tab");
    expect(topTabs.map((tab) => tab.textContent)).toEqual([
      "Recurring",
      "One-time",
      "Event wait",
    ]);
    expect(within(createDialog).queryByText("PR watch")).toBeNull();

    // P1-1: Event wait exposes canonical GitHub & Linear event chips (no mismatched legacy names).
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

    // P1-2: Editing workflow_finished:failure keeps workflow_finished selected and restores bare workflow_finished when cleared.
    const waitingSection = screen.getByRole("region", {
      name: "Waiting for event",
    });
    fireEvent.click(
      within(waitingSection).getByRole("button", { name: "Edit automation" }),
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
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 2,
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

    // P1-4: Creating new watch-pr exposes only POST-native advanced fields and performs 1 single atomic POST (0 follow-up PATCH).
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
    fireEvent.click(
      within(createDialog).getByRole("button", { name: "Create" }),
    );
    await waitFor(() => expect(upsertWatchPr).toHaveBeenCalledTimes(1));
    expect(updateRoutine).not.toHaveBeenCalled();

    // P1-3: Editing existing normal routine does NOT allow switching to watch-pr.
    const normalEdit = await openRoutine(/Daily brief/);
    fireEvent.click(
      within(normalEdit).getByRole("tab", { name: "Event wait" }),
    );
    expect(
      within(normalEdit).queryByTestId("routine-wait-type-watch-pr"),
    ).toBeNull();
    fireEvent.click(within(normalEdit).getByRole("button", { name: "Close" }));

    // P1-3 + P1-5: Editing existing watch-pr locks mode, PR input, max attempts, and target Agent; renaming sends atomic diff-only PATCH (no cadence/enabled/POST upsert).
    const waitingSection = screen.getByRole("region", {
      name: "Waiting for event",
    });
    fireEvent.click(
      within(waitingSection).getByRole("button", { name: "Edit automation" }),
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
    fireEvent.click(within(watchEdit).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(upsertWatchPr).toHaveBeenCalledTimes(1);
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 4,
      name: "Renamed PR watch",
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
    const dialog = await openRoutine(/Original hourly/);
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Renamed hourly" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateRoutine).toHaveBeenCalledTimes(1));
    expect(sentBody(updateRoutine, 0)).toEqual({
      expected_revision: 7,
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
});
