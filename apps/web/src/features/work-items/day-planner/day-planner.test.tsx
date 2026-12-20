import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import { afterEach, describe, expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { WorkItemsPage } from "../work-items-page";
import { dayPlannerMessages } from "./day-planner.messages";
import { formatPlanDate } from "./day-planner-date";
import { readPlan, savePlan, storageKey } from "./saved-plan";
import { instant } from "./schedule";
import { workItemsViewMessages } from "../work-items-view.messages";

const date = "2099-10-15";
const route =
  "/v0/external-connections/{externalConnectionId}/google-calendar/busy-times";
async function start(saved = false) {
  const runtime = createTestTeamHubRuntime();
  const actor = runtime.seed.identity.actors[0]!;
  runtime.seed.workItems = ["Agenda", "Notes", "Proposal"].map(
    (title, index) => ({
      assignees: [],
      created_at: "2026-07-30T00:00:00Z",
      created_by: actor,
      description: "",
      explicit_access_grants: [],
      id: "task-" + index,
      kind: "issue",
      number: index + 1,
      priority: "medium",
      referenced_actors: [],
      state: "open",
      tenant_id: actor.tenant_id,
      title,
      updated_at: "2026-07-30T00:00:00Z",
      updated_by: actor,
      version: 1,
    }),
  );
  runtime.server.on("GET", "/v0/external-connections", () => ({
    connections: [
      {
        id: "calendar-1",
        status: "active",
        provider: "google_calendar",
        identity_label: "Example",
      },
    ],
  }));
  const original = structuredClone(runtime.seed.workItems);
  const key = storageKey(
    runtime.seed.identity.account.id,
    actor.tenant_id,
    actor.id,
  );
  if (saved) {
    savePlan(key, {
      day: {
        date,
        from: "09:00",
        until: "17:00",
        lunch: true,
        pause: "12:00",
        resume: "13:00",
      },
      tasks: runtime.seed.workItems.map((item, index) => ({
        id: item.id,
        minutes: 30,
        deadline: "",
        locked: false,
        start: instant(date, "09:00") + index * 30 * 60_000,
      })),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      uid: crypto.randomUUID(),
    });
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[`/t/${actor.tenant_id}/dashboard?view=list`]}
        >
          <Routes>
            <Route path="/t/:tenantId/dashboard" element={<WorkItemsPage />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    await screen.findByLabelText(
      translate(workItemsViewMessages.selectAllItems),
    ),
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: translate(dayPlannerMessages.open),
    }),
  );
  const dialog = within(
    await screen.findByRole("dialog", {
      name: translate(dayPlannerMessages.title),
    }),
  );
  fireEvent.change(dialog.getByLabelText(translate(dayPlannerMessages.date)), {
    target: { value: date },
  });
  fireEvent.click(dialog.getByText(translate(dayPlannerMessages.google)));
  fireEvent.click(await dialog.findByRole("radio", { name: /Example/ }));
  return { runtime, dialog, key, original };
}

describe("Tasks selection to day plan", () => {
  afterEach(() => {
    window.localStorage.clear();
    resetLanguageForTest();
  });

  it("localizes saved status and load dates in English without changing the stored day", async () => {
    const { dialog, key } = await start(true);
    const formatted = formatPlanDate(date, "en-US");
    expect(
      dialog.getByRole("button", {
        name: translate(dayPlannerMessages.load, { date: formatted }),
      }),
    ).toBeVisible();

    fireEvent.click(
      dialog.getByRole("button", {
        name: translate(dayPlannerMessages.load, { date: formatted }),
      }),
    );
    expect(dialog.getByRole("status")).toHaveTextContent(
      translate(dayPlannerMessages.saved, { date: formatted }),
    );
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({
      day: { date },
    });
  });

  it("localizes saved status and load dates in Chinese without crossing a timezone boundary", async () => {
    await setLanguage("zh-CN");
    const { dialog, key } = await start(true);
    const formatted = formatPlanDate(date, "zh-CN");
    const loadLabel = translate(dayPlannerMessages.load, { date: formatted });
    fireEvent.click(dialog.getByRole("button", { name: loadLabel }));

    expect(dialog.getByRole("status")).toHaveTextContent(
      translate(dayPlannerMessages.saved, { date: formatted }),
    );
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject({
      day: { date },
    });
  });
  it("reads only on demand and checks for meetings again before saving", async () => {
    const { runtime, dialog, key, original } = await start();
    let reads = 0;
    runtime.server.on("GET", route, ({ params, query }) => {
      expect(params.externalConnectionId).toBe("calendar-1");
      expect(query.get("start")).toBe(
        new Date(instant(date, "09:00")).toISOString(),
      );
      const start = new Date(instant(date, "09:00")).toISOString();
      const end = new Date(instant(date, "09:30")).toISOString();
      return { busy: ++reads === 1 ? [] : [{ start, end }] };
    });
    fireEvent.change(dialog.getByLabelText("Due time for Agenda"), {
      target: { value: "09:30" },
    });
    fireEvent.click(dialog.getByText("Generate draft"));
    fireEvent.click(await dialog.findByLabelText("Lock Agenda"));
    fireEvent.click(dialog.getByText("Confirm & save"));
    expect(
      await dialog.findByText(/conflicts with the calendar/),
    ).toBeVisible();
    expect(dialog.getByText("Confirm & save")).toBeDisabled();
    expect(window.localStorage.getItem(key)).toBeNull();
    fireEvent.click(dialog.getByLabelText("Unlock Agenda"));
    fireEvent.click(dialog.getByText("Replan"));
    expect(await dialog.findByText(/before the deadline/)).toBeVisible();
    fireEvent.click(dialog.getByText("Confirm & save"));
    expect(await dialog.findByText("Export ICS")).toBeVisible();
    expect(
      readPlan(key)?.tasks.filter((task) => task.start !== undefined),
    ).toHaveLength(2);
    expect(window.localStorage.getItem(key)).not.toMatch(
      /Agenda|calendar-1|Example/,
    );
    expect(runtime.seed.workItems).toEqual(original);
    expect(
      runtime.server.requests.every((request) => request.method === "GET"),
    ).toBe(true);
  });
  it("discards availability on revocation and supports retry without a connection", async () => {
    const { runtime, dialog, key } = await start();
    runtime.server.on("GET", route, () => ({ busy: [] }));
    fireEvent.click(dialog.getByText("Generate draft"));
    await dialog.findByLabelText("Lock Agenda");
    runtime.server.on("GET", route, () =>
      teamHubErrorResponse(409, "EXTERNAL_CONNECTION_NOT_ACTIVE"),
    );
    fireEvent.click(dialog.getByText("Confirm & save"));
    expect(
      await dialog.findByText(/Could not verify calendar access/),
    ).toBeVisible();
    expect(dialog.queryByText("Confirm & save")).toBeNull();
    expect(window.localStorage.getItem(key)).toBeNull();
    fireEvent.click(dialog.getByText("Remove calendar"));
    fireEvent.click(dialog.getByText("Replan"));
    expect(await dialog.findByText("Confirm & save")).toBeEnabled();
  });

  it("cancels a pending confirmation and ignores its late result", async () => {
    const { runtime, dialog, key } = await start();
    runtime.server.on("GET", route, () => ({ busy: [] }));
    fireEvent.click(dialog.getByText("Generate draft"));
    const save = await dialog.findByText("Confirm & save");
    let finish!: () => void;
    const late = new Promise<{ busy: never[] }>((resolve) => {
      finish = () => resolve({ busy: [] });
    });
    runtime.server.on("GET", route, () => late);
    fireEvent.click(save);
    fireEvent.click(await dialog.findByText("Cancel"));
    await act(async () => {
      finish();
      await late;
    });
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(dialog.queryByText("Export ICS")).toBeNull();
    expect(dialog.getByText("Confirm & save")).toBeEnabled();
  });
});
