// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubScheduledRoutine } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import RoutineDialogContent from "./routine-dialog-content";
import { readRoutineDraft, routineDraftKey } from "./routine-local-draft";
import {
  installRoutineComputer,
  submitWhenReady,
} from "./routine-preflight-test-runtime";

const agent = {
  id: "agent",
  kind: "agent" as const,
  display_name: "Studio Assistant",
  tenant_id: "tenant",
};
const instruction = "Summarize the design review";
const existing: TeamHubScheduledRoutine = {
  id: "saved",
  name: "Weekly review",
  revision: 4,
  enabled: false,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  room_id: "room",
  created_by_actor_id: "human",
  mention_actor_id: agent.id,
  instruction,
  cadence: {
    kind: "weekly",
    hour: 14,
    minute: 30,
    weekdays: ["friday"],
    timezone: "UTC",
  },
};

function setup(routine?: TeamHubScheduledRoutine) {
  const key = routineDraftKey(
    "account",
    "tenant",
    "room",
    routine?.id,
    agent.id,
  )!;
  const runtime = createTestTeamHubRuntime();
  const computer = installRoutineComputer(runtime, agent.id);
  computer.status = "offline";
  const app = {
    id: "slack",
    provider: "slack",
    status: "expired",
    connect_url: "https://invalid.test/private",
    identity_label: "private",
  };
  runtime.server.on("GET", "/v0/external-connections", () => ({
    connections: [app],
  }));
  const createRoutineMock = vi.fn<TestRouteHandler>(({ body }) => ({
    ...existing,
    ...(body as object),
    enabled: true,
  }));
  const updateRoutineMock = vi.fn<TestRouteHandler>(({ body }) => ({
    ...existing,
    ...(body as object),
  }));
  runtime.server.on("POST", "/v0/rooms/{roomId}/routines", createRoutineMock);
  runtime.server.on("PATCH", "/v0/routines/{routineId}", updateRoutineMock);
  const onClose = vi.fn();
  const onSaved = vi.fn().mockResolvedValue(undefined);
  function open(prefill = false) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <RoutineDialogContent
          accountId="account"
          client={runtime.client}
          roomId="room"
          tenantId="tenant"
          agentScoped
          mentionActorId={agent.id}
          mentionOptions={[agent]}
          routine={routine}
          onClose={onClose}
          onSaved={onSaved}
          initialPrefill={
            prefill ? { mode: "event_listener", instruction } : undefined
          }
        />
      </QueryClientProvider>,
    );
  }
  function expectNoWrites() {
    expect(createRoutineMock).not.toHaveBeenCalled();
    expect(updateRoutineMock).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  }
  async function saveLocal() {
    fireEvent.click(
      await screen.findByRole("button", { name: "Save local draft" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(readRoutineDraft(key)).toMatchObject({
      enabled: false,
      draft: { instruction },
    });
    expectNoWrites();
  }
  return {
    key,
    runtime,
    app,
    computer,
    open,
    saveLocal,
    expectNoWrites,
    createRoutineMock,
    updateRoutineMock,
    onSaved,
  };
}

const button = (name: string) => screen.getByRole("button", { name });
afterEach(() => {
  for (const id of [undefined, existing.id])
    localStorage.removeItem(
      routineDraftKey("account", "tenant", "room", id, agent.id)!,
    );
});

describe("Automation editor preflight", () => {
  it("separates a disconnected app and the assigned offline computer and saves only a disabled local draft", async () => {
    const test = setup();
    const view = test.open(true);
    const apps = await screen.findByRole("region", { name: "Missing apps" });
    const computers = screen.getByRole("region", { name: "Missing computers" });
    expect(apps).toHaveTextContent("Slack · Authorization required");
    expect(computers).toHaveTextContent("Studio Mac · Offline");
    expect(
      within(apps).getByRole("link", { name: "Manage apps" }),
    ).toHaveAttribute("href", "/t/tenant/apps");
    expect(
      within(computers).getByRole("link", { name: "Manage computers" }),
    ).toHaveAttribute("href", "/t/tenant/settings/computers");
    expect(button("Create")).toBeDisabled();
    fireEvent.submit(screen.getByLabelText("Instruction").closest("form")!);
    await test.saveLocal();
    expect(localStorage.getItem(test.key)).not.toContain("private");
    view.unmount();
    test.open();
    expect(screen.getByText("Local draft · Disabled")).toBeVisible();
    expect(button("Create")).toBeDisabled();
    fireEvent.click(button("Resume draft"));
    expect(screen.getByLabelText("Instruction")).toHaveValue(instruction);
    expect(
      await screen.findByRole("region", { name: "Missing apps" }),
    ).toBeVisible();
    expect(button("Enable automation")).toBeDisabled();
    test.app.status = "active";
    fireEvent.click(button("Recheck"));
    expect(
      await screen.findByRole("region", { name: "Missing computers" }),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing apps" })).toBeNull();
    expect(button("Enable automation")).toBeDisabled();
    test.computer.status = "online";
    fireEvent.click(button("Recheck"));
    expect(await screen.findByText(/Connections ready/)).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Missing computers" }),
    ).toBeNull();
    expect(screen.getByLabelText("Instruction")).toHaveValue(instruction);
    test.expectNoWrites();
    const enable = button("Enable automation");
    fireEvent.click(enable);
    fireEvent.click(enable);
    await waitFor(() => expect(test.onSaved).toHaveBeenCalledOnce());
    expect(test.createRoutineMock).toHaveBeenCalledOnce();
    expect(test.createRoutineMock.mock.calls[0]?.[0].body).toMatchObject({
      instruction,
      mention_actor_id: agent.id,
      cadence: {
        kind: "event_listener",
        event_rules: [{ source: "slack", event: "message" }],
      },
    });
    expect(test.updateRoutineMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(test.key)).toBeNull();
  });

  it("keeps a paused schedule local through a failed PATCH, then enables it with its frozen revision", async () => {
    const test = setup(existing);
    const view = test.open();
    await test.saveLocal();
    expect(readRoutineDraft(test.key)?.draft).toMatchObject({
      time: "14:30",
      weekdays: ["friday"],
      timezone: "UTC",
    });
    view.unmount();
    test.computer.status = "online";
    test.open();
    fireEvent.click(button("Resume draft"));
    await screen.findByText(/Connections ready/);
    test.expectNoWrites();
    test.updateRoutineMock.mockImplementationOnce(() =>
      teamHubErrorResponse(409, "CONFLICT", "Revision conflict"),
    );
    fireEvent.click(button("Enable automation"));
    expect(await screen.findByText("Revision conflict")).toBeVisible();
    expect(readRoutineDraft(test.key)).not.toBeNull();
    await submitWhenReady(button("Enable automation"));
    await waitFor(() => expect(test.onSaved).toHaveBeenCalledOnce());
    expect(test.createRoutineMock).not.toHaveBeenCalled();
    expect(test.updateRoutineMock).toHaveBeenCalledTimes(2);
    expect(test.updateRoutineMock.mock.calls[1]?.[0].body).toMatchObject({
      expected_revision: 4,
      enabled: true,
      instruction,
    });
    expect(localStorage.getItem(test.key)).toBeNull();
  });

  it.each(["Discard draft", "Cancel"])(
    "removes the draft on %s with zero mutations",
    async (action) => {
      const test = setup();
      const view = test.open(true);
      await test.saveLocal();
      view.unmount();
      test.open();
      if (action === "Cancel") fireEvent.click(button("Resume draft"));
      fireEvent.click(button(action));
      expect(localStorage.getItem(test.key)).toBeNull();
      test.expectNoWrites();
    },
  );

  it("rechecks at submit and refuses a stale ready result when the assigned computer disappears", async () => {
    const test = setup();
    test.app.status = "active";
    test.computer.status = "online";
    test.open(true);
    await waitFor(() => expect(button("Create")).toBeEnabled());
    test.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      () => ({ items: [] }),
    );
    fireEvent.click(button("Create"));
    expect(
      await screen.findByRole("region", { name: "Missing computers" }),
    ).toHaveTextContent("Studio Assistant · No computer connected");
    expect(button("Create")).toBeDisabled();
    test.expectNoWrites();
  });

  it("checks the selected channel and refreshes on return without submitting", async () => {
    const test = setup({
      ...existing,
      results_to_mode: "external_channel",
      results_to_target: "channel:ops",
    });
    test.computer.status = "online";
    const channel = {
      id: "ops",
      provider: "telegram",
      enabled: true,
      runtime_status: "auth_expired",
    };
    test.runtime.server.on("GET", "/v0/channels", () => ({
      bindings: [channel],
    }));
    test.open();
    expect(
      await screen.findByRole("region", { name: "Missing apps" }),
    ).toHaveTextContent("Telegram · Authorization required");
    expect(button("Save")).toBeDisabled();
    channel.runtime_status = "connected";
    fireEvent(document, new Event("visibilitychange", { bubbles: true }));
    await waitFor(() => expect(button("Save")).toBeEnabled());
    test.expectNoWrites();
  });

  it("fails closed on unavailable status and keeps the local option", async () => {
    const test = setup();
    test.computer.status = "online";
    test.runtime.server.on("GET", "/v0/external-connections", () =>
      teamHubErrorResponse(503, "UNAVAILABLE"),
    );
    test.open(true);
    expect(
      await screen.findByRole("region", { name: "Missing apps" }),
    ).toHaveTextContent("Slack · Status unavailable");
    expect(button("Create")).toBeDisabled();
    await test.saveLocal();
  });

  it("keeps entered text on storage failure and does not send it to the server", async () => {
    const test = setup();
    test.open(true);
    const prompt = "Bearer test_demo_secret";
    fireEvent.change(screen.getByLabelText("Instruction"), {
      target: { value: prompt },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Save local draft" }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/save locally/);
    expect(screen.getByLabelText("Instruction")).toHaveValue(prompt);
    expect(localStorage.getItem(test.key)).toBeNull();
    test.expectNoWrites();
  });
});
