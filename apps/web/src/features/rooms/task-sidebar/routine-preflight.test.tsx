// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  renderHook,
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

import { emptyRoutineDraft, type RoutineDraft } from "./routine-cadence";
import RoutineDialogContent from "./routine-dialog-content";
import { useRoutinePreflight } from "./routine-preflight";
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

const agentBindingsPath =
  "/v0/tenants/{tenantId}/agents/{agentId}/external-channels";
const availabilityPath = "/v0/tenants/{tenantId}/agent-availability";
const appsPath = "/v0/external-connections";
const channelsPath = "/v0/channels";

function channelWait(key: string): TeamHubScheduledRoutine {
  return {
    ...existing,
    cadence: {
      kind: "once_wait",
      timezone: "UTC",
      run_at: "2099-09-21T13:00:00Z",
      wait_event_source: "channel",
      wait_event_key: key,
    },
  };
}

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
  runtime.server.on("GET", appsPath, () => ({ connections: [app] }));
  runtime.server.on("GET", channelsPath, () => ({ bindings: [] }));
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
    onClose,
    onSaved,
  };
}

function deliverySetup(
  mode: "external_channel" | "linear_issue",
  target: string,
  routine = existing,
) {
  const test = setup({
    ...routine,
    results_to_mode: mode,
    results_to_target: target,
  });
  test.computer.status = "online";
  const connections: { id: string; provider: string; status: string }[] = [];
  const bindings: {
    id: string;
    workspace_id: string;
    provider: string;
    enabled: boolean;
  }[] = [];
  test.runtime.server.on("GET", appsPath, () => ({ connections }));
  test.runtime.server.on("GET", agentBindingsPath, () => ({ items: bindings }));
  return { ...test, connections, bindings };
}

const button = (name: string) => screen.getByRole("button", { name });
const missingApps = () => screen.findByRole("region", { name: "Missing apps" });
afterEach(() => {
  for (const id of [undefined, existing.id])
    localStorage.removeItem(
      routineDraftKey("account", "tenant", "room", id, agent.id)!,
    );
});

describe("Automation editor preflight", () => {
  it.each(["initial load", "submit"])(
    "keeps draft saving available when the connections body is null on %s",
    async (phase) => {
      const test = setup();
      test.app.status = "active";
      test.computer.status = "online";
      if (phase === "initial load")
        test.runtime.server.on("GET", appsPath, () => null);
      test.open(true);
      if (phase === "submit") {
        await waitFor(() => expect(button("Create")).toBeEnabled());
        test.runtime.server.on("GET", appsPath, () => null);
        fireEvent.click(button("Create"));
      }
      expect(await missingApps()).toHaveTextContent(
        "Slack · Status unavailable",
      );
      expect(button("Create")).toBeDisabled();
      expect(button("Save local draft")).toBeEnabled();
      await test.saveLocal();
    },
  );

  it.each([
    {
      response: "null body",
      value: undefined,
      app: "Status unavailable",
      computer: "Status unavailable",
    },
    {
      response: "malformed slices",
      value: "invalid",
      app: "Status unavailable",
      computer: "Status unavailable",
    },
    {
      response: "null slices",
      value: null,
      app: "Not connected",
      computer: "No computer connected",
    },
    {
      response: "invalid rows",
      value: [null, false],
      app: "Not connected",
      computer: "No computer connected",
    },
  ])(
    "distinguishes $response on render and recheck",
    async ({ value, app, computer }) => {
      const { runtime } = setup();
      const data = (field: string) =>
        value === undefined ? null : { [field]: value };
      runtime.server
        .on("GET", appsPath, () => data("connections"))
        .on("GET", channelsPath, () => data("bindings"))
        .on("GET", agentBindingsPath, () => data("items"))
        .on("GET", "/v0/tenants/{tenantId}/webhooks", () => data("items"))
        .on("GET", "/v0/tenants/{tenantId}/agents", () => data("items"))
        .on("GET", availabilityPath, () => data("items"))
        .on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
          data("items"),
        );
      const draft: RoutineDraft = {
        ...emptyRoutineDraft(),
        mode: "event_listener",
        eventRules: [
          { source: "github", event: "ci_failed" },
          { source: "webhook", event: "call", webhook_id: "wh_test" },
        ],
        resultsToMode: "external_channel",
        resultsToTarget: "C0123456",
      };
      const client = new QueryClient();
      const { result } = renderHook(
        () =>
          useRoutinePreflight(runtime.client, "tenant", agent.id, draft, false),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>
              {children}
            </QueryClientProvider>
          ),
        },
      );
      await waitFor(() => expect(result.current.checking).toBe(false));
      const expected = {
        blocked: true,
        missingApps: [{ reason: app }, { reason: app }, { reason: app }],
        missingComputers: [{ reason: computer }],
      };
      expect(result.current).toMatchObject({
        ...expected,
        connections: [],
        webhooks: [],
      });
      await expect(result.current.recheck()).resolves.toMatchObject(expected);
      expect(
        client.getQueryState([
          "teamhub",
          "tenant",
          "webhooks",
          "routine-trigger-options",
        ])?.status,
      ).toBe("success");
    },
  );

  it("reports an unavailable inventory when only the computer response is null", async () => {
    const test = setup(existing);
    test.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      () => null,
    );
    test.open();
    expect(
      await screen.findByRole("region", { name: "Missing computers" }),
    ).toHaveTextContent("Status unavailable");
    expect(button("Save local draft")).toBeEnabled();
  });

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

  it.each([false, true])(
    "explicit discard removes the draft without writes (resumed %s)",
    async (resumed) => {
      const test = setup();
      const view = test.open(true);
      await test.saveLocal();
      view.unmount();
      test.open();
      if (resumed) fireEvent.click(button("Resume draft"));
      fireEvent.click(button("Discard draft"));
      expect(localStorage.getItem(test.key)).toBeNull();
      test.expectNoWrites();
    },
  );

  describe.each([false, true])(
    "closing a resumed draft (changed in another tab %s)",
    (changed) => {
      it.each(["Close", "Escape", "backdrop", "Cancel"])(
        "preserves saved bytes and closes via %s",
        async (action) => {
          const test = setup();
          const view = test.open(true);
          await test.saveLocal();
          view.unmount();
          const resumed = test.open();
          test.onClose
            .mockClear()
            .mockImplementationOnce(() => resumed.unmount());
          fireEvent.click(button("Resume draft"));
          await missingApps();
          if (changed) {
            const other = { ...readRoutineDraft(test.key)!, name: "Other tab" };
            localStorage.setItem(test.key, JSON.stringify(other));
          }
          const saved = localStorage.getItem(test.key);
          expect(saved).not.toBeNull();
          const dialog = screen.getByRole("dialog");
          // Native dialogs dispatch cancel on Escape.
          if (action === "Escape")
            fireEvent(dialog, new Event("cancel", { cancelable: true }));
          else if (action === "backdrop") fireEvent.click(dialog);
          else fireEvent.click(button(action));
          expect(test.onClose).toHaveBeenCalledOnce();
          expect(screen.queryByRole("dialog")).toBeNull();
          expect(localStorage.getItem(test.key)).toBe(saved);
          test.expectNoWrites();
        },
      );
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

  it.each(["online", "offline", "unavailable", "unknown", "moved"])(
    "checks the shared Agent computer beyond the owner's inventory (%s)",
    async (status) => {
      const test = setup(existing);
      test.runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "other",
              display_name: "Personal Mac",
              status: "online",
            },
          ],
        }),
      );
      const snapshot = {
        actor_id: agent.id,
        local_runtime_status: {
          computer_id: status === "moved" ? "old" : "studio",
          computer_status: status === "moved" ? "online" : status,
          display_name: "Shared Mac",
        },
      };
      const availability = vi.fn(() =>
        status === "unavailable"
          ? teamHubErrorResponse(503, "UNAVAILABLE")
          : {
              items: [
                {
                  actor_id: "other",
                  local_runtime_status: {
                    computer_id: "studio",
                    computer_status: "online",
                  },
                },
                snapshot,
              ],
              page: { has_more: false },
            },
      );
      test.runtime.server.on("GET", availabilityPath, availability);
      test.open();
      if (status === "online") {
        await submitWhenReady(button("Save"));
        await waitFor(() =>
          expect(test.updateRoutineMock).toHaveBeenCalledOnce(),
        );
        expect(availability).toHaveBeenCalledTimes(2);
      } else {
        const computers = await screen.findByRole("region", {
          name: "Missing computers",
        });
        const expected =
          status === "offline"
            ? "Shared Mac · Offline"
            : status === "unavailable"
              ? "Studio Assistant · Status unavailable"
              : status === "moved"
                ? "Studio Assistant · No computer connected"
                : "Shared Mac · Status unavailable";
        expect(computers).toHaveTextContent(expected);
        expect(button("Save")).toBeDisabled();
        test.expectNoWrites();
      }
    },
  );

  it("rechecks shared availability and blocks a computer that went offline before submit", async () => {
    const test = setup(existing);
    test.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers",
      () => ({ items: [] }),
    );
    const shared = {
      computer_id: "studio",
      computer_status: "online",
      display_name: "Shared Mac",
    };
    test.runtime.server.on("GET", availabilityPath, () => ({
      items: [{ actor_id: agent.id, local_runtime_status: shared }],
      page: { has_more: false },
    }));
    test.open();
    await waitFor(() => expect(button("Save")).toBeEnabled());
    shared.computer_status = "offline";
    fireEvent.click(button("Save"));
    expect(
      await screen.findByRole("region", { name: "Missing computers" }),
    ).toHaveTextContent("Shared Mac · Offline");
    expect(button("Save")).toBeDisabled();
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
    expect(
      screen.getByRole("link", { name: "Channel settings" }),
    ).toHaveAttribute("href", "/t/tenant/settings/channels");
    expect(button("Save")).toBeDisabled();
    channel.runtime_status = "connected";
    fireEvent(document, new Event("visibilitychange", { bubbles: true }));
    await waitFor(() => expect(button("Save")).toBeEnabled());
    test.expectNoWrites();
  });

  it.each([
    ["external_channel", "C0123456", "slack", "oauth", "other"],
    ["external_channel", "C0123456", "slack", "binding", "other"],
    ["external_channel", "T_ACME:C0123456", "slack", "oauth", "other"],
    ["external_channel", "T_ACME:C0123456", "slack", "binding", "t_acme"],
    ["external_channel", "bot:C0123456", "slack", "binding", "other"],
    ["linear_issue", "acme-ws:ENG-123", "linear", "oauth", "other"],
    ["linear_issue", "acme-ws:ENG-123", "linear", "binding", "ACME-WS"],
    ["linear_issue", "bot:ENG-123", "linear", "binding", "other"],
    ["linear_issue", "ENG-123", "linear", "binding", "other"],
  ] as const)(
    "accepts %s %s via %s %s",
    async (mode, target, provider, route, workspace) => {
      const test = deliverySetup(mode, target);
      if (route === "oauth")
        test.connections.push({ id: "oauth", provider, status: "active" });
      else
        test.bindings.push({
          id: "bot",
          provider,
          workspace_id: workspace,
          enabled: true,
        });
      test.open();
      await submitWhenReady(button("Save"));
      await waitFor(() =>
        expect(test.updateRoutineMock).toHaveBeenCalledOnce(),
      );
      expect(test.createRoutineMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["external_channel", "T_ACME:C0123456", "Slack"],
    ["linear_issue", "T_ACME:ENG-123", "Linear"],
  ] as const)(
    "rejects other providers, disabled and wrong workspace bindings for %s",
    async (mode, target, name) => {
      const test = deliverySetup(mode, target);
      const provider = name.toLowerCase();
      test.bindings.push(
        {
          id: "T_ACME",
          workspace_id: "T_ACME",
          provider: "github",
          enabled: true,
        },
        { id: "other", workspace_id: "other", provider, enabled: true },
        { id: "disabled", workspace_id: "T_ACME", provider, enabled: false },
      );
      test.open();
      expect(await missingApps()).toHaveTextContent(`${name} · Not connected`);
      expect(button("Save")).toBeDisabled();
      test.expectNoWrites();
    },
  );

  it.each([
    ["external_channel", "expired:C0123456", "Slack"],
    ["linear_issue", "expired:ENG-123", "Linear"],
  ] as const)(
    "does not substitute unrelated active OAuth for an expired explicit %s connection",
    async (mode, target, name) => {
      const test = deliverySetup(mode, target);
      const provider = name.toLowerCase();
      test.connections.push(
        { id: "expired", provider, status: "expired" },
        { id: "other", provider, status: "active" },
      );
      test.open();
      expect(await missingApps()).toHaveTextContent(
        `${name} · Authorization required`,
      );
      expect(button("Save")).toBeDisabled();
      test.expectNoWrites();
    },
  );

  it.each([
    ["delivery", channelsPath],
    ["delivery", appsPath],
    ["delivery", agentBindingsPath],
    ["wait", channelsPath],
    ["wait", appsPath],
  ] as const)(
    "reports unavailable for %s when %s fails without a working alternative",
    async (kind, route) => {
      const test =
        kind === "wait"
          ? setup(channelWait("CHANNEL:slack"))
          : deliverySetup("external_channel", "C0123456");
      test.computer.status = "online";
      test.runtime.server.on("GET", route, () =>
        teamHubErrorResponse(503, "UNAVAILABLE"),
      );
      test.open();
      expect(await missingApps()).toHaveTextContent(
        "Slack · Status unavailable",
      );
      expect(button("Save")).toBeDisabled();
      test.expectNoWrites();
    },
  );

  it.each(["delivery", "wait"])(
    "attributes expired Slack OAuth and accepts restored OAuth during a channel outage for %s",
    async (kind) => {
      const test = setup(
        kind === "wait"
          ? channelWait("CHANNEL:slack")
          : {
              ...existing,
              results_to_mode: "external_channel",
              results_to_target: "C0123456",
            },
      );
      test.computer.status = "online";
      test.open();
      expect(await missingApps()).toHaveTextContent(
        "Slack · Authorization required",
      );
      expect(button("Save")).toBeDisabled();
      test.app.status = "active";
      test.runtime.server.on("GET", channelsPath, () =>
        teamHubErrorResponse(503, "UNAVAILABLE"),
      );
      fireEvent.click(button("Recheck"));
      await waitFor(() => expect(button("Save")).toBeEnabled());
      test.expectNoWrites();
    },
  );

  it.each(["telegram", "wechat", "feishu"])(
    "routes missing %s to channel settings",
    async (provider) => {
      const test = setup(channelWait("CHANNEL:" + provider));
      test.computer.status = "online";
      test.open();
      const apps = await missingApps();
      expect(
        within(apps).getByRole("link", { name: "Channel settings" }),
      ).toHaveAttribute("href", "/t/tenant/settings/channels");
      expect(
        within(apps).queryByRole("link", { name: "Manage apps" }),
      ).toBeNull();
      expect(button("Save")).toBeDisabled();
    },
  );

  it.each([
    ["external_channel", "T_ACME:C0123456", "Slack"],
    ["linear_issue", "acme-ws:ENG-123", "Linear"],
  ] as const)(
    "gates %s delivery when editing a PR watch and rechecks before saving",
    async (mode, target, name) => {
      const test = deliverySetup(mode, target, {
        ...existing,
        cadence: {
          kind: "once_wait",
          timezone: "UTC",
          run_at: "2099-09-21T13:00:00Z",
          wait_event_source: "github",
          wait_event_key: "example/studio#42",
        },
        watch_pr: {
          pr_subject: "example/studio#42",
          attempt: 1,
          max_attempts: 2,
          awaiting_push: true,
        },
      });
      test.connections.push({ id: "gh", provider: "github", status: "active" });
      test.open();
      expect(await missingApps()).toHaveTextContent(`${name} · Not connected`);
      expect(button("Save")).toBeDisabled();
      expect(button("Save local draft")).toBeEnabled();
      fireEvent.click(screen.getByTestId("routine-advanced-toggle"));
      const linear = mode === "linear_issue";
      const next = linear ? "acme-ws:ENG-456" : "T_ACME:C0987654";
      fireEvent.change(
        screen.getByTestId(
          linear
            ? "routine-linear-issue-input"
            : "routine-external-channel-input",
        ),
        { target: { value: next } },
      );
      test.connections.push({
        id: "new",
        provider: name.toLowerCase(),
        status: "active",
      });
      fireEvent.click(button("Recheck"));
      await waitFor(() => expect(button("Save")).toBeEnabled());
      test.expectNoWrites();
      fireEvent.click(button("Save"));
      await waitFor(() =>
        expect(test.updateRoutineMock).toHaveBeenCalledOnce(),
      );
      expect(test.updateRoutineMock.mock.calls[0]?.[0].body).toEqual({
        expected_revision: existing.revision,
        results_to_target: (linear ? "linear:" : "channel:") + next,
      });
    },
  );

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
