import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { WorkItemsPage } from "../work-items-page";
import { storageKey, readPlan } from "./saved-plan";
import { instant } from "./schedule";

const date = "2099-10-15";
const route =
  "/v0/external-connections/{externalConnectionId}/google-calendar/busy-times";
async function start() {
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
  fireEvent.click(await screen.findByLabelText("Select all visible items"));
  fireEvent.click(await screen.findByRole("button", { name: "Plan my day" }));
  const dialog = within(
    await screen.findByRole("dialog", { name: "Day planner" }),
  );
  fireEvent.change(dialog.getByLabelText("Date"), { target: { value: date } });
  fireEvent.click(dialog.getByText("Google Calendar"));
  fireEvent.click(await dialog.findByRole("radio", { name: /Example/ }));
  const key = storageKey(
    runtime.seed.identity.account.id,
    actor.tenant_id,
    actor.id,
  );
  return { runtime, dialog, key, original };
}

describe("Tasks selection to day plan", () => {
  afterEach(() => window.localStorage.clear());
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
