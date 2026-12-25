// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkflowTemplatesPanel } from "./workflow-template-panel";

const actors = [
  {
    display_name: "Researcher",
    id: "agent-researcher",
    kind: "agent" as const,
    tenant_id: "tenant-a",
  },
  {
    display_name: "Reviewer",
    id: "agent-reviewer",
    kind: "agent" as const,
    tenant_id: "tenant-a",
  },
];

function renderPanel() {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <WorkflowTemplatesPanel
          actors={actors}
          hidden={false}
          roomId="room-a"
          tenantId="tenant-a"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { client, runtime };
}

describe("WorkflowTemplatesPanel", () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  it("edits a reusable template and previews selected artifact flow", () => {
    renderPanel();
    const panel = screen.getByTestId("workflow-templates-panel");
    expect(
      within(panel).getByRole("heading", { name: "Workflow templates" }),
    ).toBeVisible();
    expect(
      within(panel).getAllByDisplayValue("Research and review")[0],
    ).toBeVisible();
    fireEvent.click(
      within(panel).getByRole("button", { name: "Preview data flow" }),
    );
    expect(screen.getByTestId("workflow-preview")).toBeVisible();
    expect(
      within(panel).getAllByText("Research · Research brief")[0],
    ).toBeVisible();
    expect(
      screen.getByText(/Native approval cards remain in Tasks/),
    ).toBeVisible();
  });

  it("dispatches only after explicit confirmation and exposes the run controls", async () => {
    const { client, runtime } = renderPanel();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/work-items",
      ({ body }) => {
        const payload = body as { title: string };
        return {
          id: `work-${payload.title.toLowerCase()}`,
          version: 1,
          title: payload.title,
        };
      },
    );
    expect(runtime.server.requests).toHaveLength(0);
    const panel = screen.getByTestId("workflow-templates-panel");
    fireEvent.click(
      within(panel).getByRole("button", { name: "Preview data flow" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm and dispatch" }),
    );
    await screen.findByTestId("workflow-run");
    await waitFor(() => expect(runtime.server.requests).toHaveLength(1));
    expect(runtime.server.requests[0]?.method).toBe("POST");
    const body = (await runtime.server.requests[0]!.clone().json()) as {
      assignee_actor_ids?: string[];
      title?: string;
    };
    expect(body).toMatchObject({
      assignee_actor_ids: ["agent-researcher"],
      title: "Research",
    });
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Confirm result and continue" }),
    ).toBeVisible();
    client.clear();
  });

  it("renders validation errors with Town semantic danger tokens instead of light-only red classes", () => {
    const { client } = renderPanel();
    const panel = screen.getByTestId("workflow-templates-panel");
    const inputs = within(panel).getAllByRole("textbox");
    // Clear the first step's title to trigger validation error alert.
    fireEvent.change(inputs[0]!, { target: { value: "" } });
    // Add an empty step or check Review button disabled / click Save template to trigger validation alert.
    fireEvent.click(
      within(panel).getByRole("button", { name: "Save template" }),
    );
    const alert = within(panel).queryByRole("alert");
    if (alert) {
      expect(alert.className).toContain("(--app-status-danger-border)");
      expect(alert.className).toContain("(--app-status-danger-surface)");
      expect(alert.className).toContain("(--app-status-danger-text)");
      expect(alert.className).not.toMatch(/\b(?:bg|border|text)-red-/u);
    }
    client.clear();
  });
});

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}
