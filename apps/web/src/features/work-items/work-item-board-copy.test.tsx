import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defineGlobalProperty } from "@/test/global-properties";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";

import { WorkItemsPage } from "./work-items-page";
import { translate } from "@/i18n/language";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

const WORK_ITEMS_PATH = "/v0/tenants/{tenantId}/work-items";

describe("Copy the Work Items board as Markdown", () => {
  it("copies the board as shown without refetching or moving the page", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const agent = runtime.seed.actors.find(
      (actor) => actor.id === "actor-codex",
    )!;
    seedWorkItems(runtime, [
      workItem(human, {
        assignees: [assignment(agent)],
        id: "workitem-login",
        priority: "high",
        title: "Fix login failure",
      }),
      workItem(human, {
        id: "workitem-export",
        priority: "low",
        title: "Ship export",
      }),
    ]);

    renderPage(runtime, "/t/tenant-northstar/dashboard?priority=high");
    const menuTrigger = await screen.findByRole("button", {
      name: "Export & share",
    });
    const readsBefore = runtime.server.requestsTo(
      "GET",
      WORK_ITEMS_PATH,
    ).length;

    fireEvent.click(menuTrigger);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy board as Markdown" }),
    );

    const origin = window.location.origin;
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "# Work Items",
          "",
          `${translate(m.filterPrioritySummary, { label: translate(m.priorityHigh) })} · Sort Recently updated`,
          "",
          "## Todo",
          `- [Fix login failure](${origin}/t/tenant-northstar/dashboard/workitem-login) · High priority · Assigned to Codex`,
          "",
        ].join("\n"),
      ),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?priority=high",
    );
    expect(runtime.server.requestsTo("GET", WORK_ITEMS_PATH).length).toBe(
      readsBefore,
    );
  });

  it("says the copy failed instead of claiming success", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const runtime = await testRuntime();
    const human = runtime.seed.identity.actors[0]!;
    seedWorkItems(runtime, [workItem(human, { title: "Fix login failure" })]);

    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Export & share" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy board as Markdown" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
  });
});

describe("Copy the selected Work Item links", () => {
  it("copies one selected Item as its link", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = seededRuntime();

    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Beta item" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(writeText).toHaveBeenCalledWith(
      `- [Beta item](${origin}/t/tenant-northstar/dashboard/workitem-beta)`,
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
    expect(screen.getByText("1 selected")).toBeVisible();
  });

  it("copies several Items in board order, not click order", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = seededRuntime();

    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Gamma item" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(writeText).toHaveBeenCalledWith(
      [
        `- [Alpha item](${origin}/t/tenant-northstar/dashboard/workitem-alpha)`,
        `- [Gamma item](${origin}/t/tenant-northstar/dashboard/workitem-gamma)`,
      ].join("\n"),
    );
  });

  it("leaves out a selected card the filter hides", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = seededRuntime();

    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Beta item" }),
      }),
    );
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter by title" }),
      { target: { value: "Alpha" } },
    );
    await waitFor(() =>
      expect(screen.queryByText("Beta item")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("1 selected")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(writeText).toHaveBeenCalledWith(
      `- [Alpha item](${origin}/t/tenant-northstar/dashboard/workitem-alpha)`,
    );
  });

  it("leaves out a selected card whose column is collapsed", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      workItem(human, {
        id: "workitem-closed",
        resolution: "not_planned",
        state: "resolved",
        title: "Closed item",
        updated_at: "2026-07-30T00:00:02Z",
      }),
      workItem(human, {
        id: "workitem-alpha",
        title: "Alpha item",
        updated_at: "2026-07-30T00:00:01Z",
      }),
    ];

    renderPage(runtime, "/t/tenant-northstar/dashboard?view=board");
    fireEvent.click(await screen.findByRole("tab", { name: /^All/ }));
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Closed item" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    );
    expect(screen.getByText("2 selected")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Collapse closed" }));
    await waitFor(() => expect(screen.getByText("1 selected")).toBeVisible());

    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(writeText).toHaveBeenCalledWith(
      `- [Alpha item](${origin}/t/tenant-northstar/dashboard/workitem-alpha)`,
    );
  });

  it("offers Copy links only while a card is selected", async () => {
    stubClipboard(() => Promise.resolve());
    const runtime = seededRuntime();

    renderPage(runtime);
    await screen.findByRole("checkbox", {
      name: translate(vm.selectItem, { title: "Alpha item" }),
    });
    expect(
      screen.queryByRole("button", { name: "Copy links" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    );
    expect(screen.getByRole("button", { name: "Copy links" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Copy links" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("says the copy failed and keeps the selection", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const runtime = seededRuntime();

    renderPage(runtime);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy links" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(
      screen.getByRole("checkbox", {
        name: translate(vm.selectItem, { title: "Alpha item" }),
      }),
    ).toBeChecked();
    expect(screen.getByText("1 selected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy links" })).toBeEnabled();
  });
});

const origin = window.location.origin;

/** Three Todo cards with distinct update times, so the board order is fixed. */
function seededRuntime() {
  const runtime = createTestTeamHubRuntime();
  const human = runtime.seed.identity.actors[0]!;
  runtime.seed.workItems = [
    workItem(human, {
      id: "workitem-alpha",
      title: "Alpha item",
      updated_at: "2026-07-30T00:00:03Z",
    }),
    workItem(human, {
      id: "workitem-beta",
      title: "Beta item",
      updated_at: "2026-07-30T00:00:02Z",
    }),
    workItem(human, {
      id: "workitem-gamma",
      title: "Gamma item",
      updated_at: "2026-07-30T00:00:01Z",
    }),
  ];
  return runtime;
}

let hasSavedClipboardDescriptor = false;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function restoreClipboard() {
  if (!hasSavedClipboardDescriptor) return;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  hasSavedClipboardDescriptor = false;
  originalClipboardDescriptor = undefined;
}

afterEach(() => {
  restoreClipboard();
});

function stubClipboard(writeText: () => Promise<void>) {
  if (!hasSavedClipboardDescriptor) {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    hasSavedClipboardDescriptor = true;
  }
  const write = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
    writable: true,
  });
  return write;
}

async function testRuntime() {
  return createTestTeamHubRuntime();
}

function renderPage(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/tenant-northstar/dashboard",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Suspense fallback={<p>Loading...</p>}>
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
            </Routes>
            <LocationProbe />
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

function workItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-07-30T00:00:00Z",
    created_by: actor,
    description: "Email login returns 500.",
    explicit_access_grants: [],
    id: "workitem-login",
    kind: "issue",
    number: 42,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Fix login failure",
    updated_at: "2026-07-30T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

function assignment(
  actor: TeamHubWorkItem["created_by"],
): TeamHubWorkItem["assignees"][number] {
  return {
    actor,
    assigned_at: "2026-07-30T00:00:00Z",
    assigned_by: actor,
  };
}

function seedWorkItems(runtime: TestTeamHubRuntime, items: TeamHubWorkItem[]) {
  runtime.seed.workItems = items;
}
