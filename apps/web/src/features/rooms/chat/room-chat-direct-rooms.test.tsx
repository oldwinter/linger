import { defineGlobalProperty } from "@/test/global-properties";
import { acceptRoomCreation } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { teamHubData } from "@/features/teamhub/teamhub-api";

import { tenantAgentAvailabilityQueryKey } from "../room-queries";

import { roomMessageSender } from "./room-message-sender";
import { browserRoomMessageOutbox } from "./room-message-outbox";
import {
  renderRoomChat,
  createTestStorage,
  testQueryClient,
  createTestTeamHubRuntime,
  servePeerActive,
  readTenantAgents,
  readAgentAvailability,
  openBtwCabin,
  openPanelTab,
} from "./room-chat.fixtures";

beforeEach(() => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
  defineGlobalProperty(window, "sessionStorage", {
    configurable: true,
    value: createTestStorage(),
  });
});

describe("Room Chat", () => {
  beforeEach(async () => {
    openBtwCabin.mockReset();
    openPanelTab.mockReset();
    await browserRoomMessageOutbox.clearAccount("account-jenny");
  });

  it("invokes the Direct Room Agent without showing the synthetic Mention", async () => {
    const runtime = createTestTeamHubRuntime();

    const createMessage = vi.spyOn(
      roomMessageSender(runtime.client),
      "createMessage",
    );

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    await screen.findByText(/I can continue the Room V0 implementation/);
    fireEvent.change(await screen.findByLabelText("Message Room"), {
      target: { value: "Continue with the route tests" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    expect(createMessage.mock.calls[0]?.[0]).toMatchObject({
      body: "@Codex Continue with the route tests",
      mentions: [expect.objectContaining({ id: "actor-codex", kind: "agent" })],
      roomId: "room-dm-codex",
    });
    await waitFor(() =>
      expect(screen.getByText("Continue with the route tests")).toBeVisible(),
    );
    expect(
      screen.queryByText("@Codex Continue with the route tests"),
    ).not.toBeInTheDocument();
  });

  it("does not project hardware Capture into a non-AnotherMe Direct Room", async () => {
    const runtime = createTestTeamHubRuntime();

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    await screen.findByText(/I can continue the Room V0 implementation/);
    expect(
      screen.queryByRole("region", { name: "Voice capture" }),
    ).not.toBeInTheDocument();
    cleanup();

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    await screen.findByText(/Reviewed the checklist/);

    expect(
      screen.queryByRole("region", { name: "Voice capture" }),
    ).not.toBeInTheDocument();
  });

  it("keeps a deleted Agent DM history visible and replaces the composer with a read-only notice", async () => {
    const fixture = createTestTeamHubRuntime();

    const directRoom = await teamHubData(
      fixture.client.api.GET("/v0/rooms/{roomId}", {
        params: { path: { roomId: "room-dm-codex" } },
      }),
    );
    fixture.server.on("GET", "/v0/rooms/{roomId}", () => ({
      ...directRoom,
      direct_peer_active: false,
    }));

    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    expect(await screen.findByText("This Agent was deleted.")).toBeVisible();
    expect(screen.getByLabelText("Room timeline").textContent).toContain(
      "I can continue the Room V0 implementation",
    );
    expect(screen.queryByLabelText("Message Room")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Send message" }),
    ).not.toBeInTheDocument();
  });

  it("blocks a removed ACP binding on an online Computer without losing the draft", async () => {
    const fixture = createTestTeamHubRuntime();
    const agents = await readTenantAgents(fixture);
    fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      ...agents,
      items: agents.items.map((agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              created_by: { ...agent.created_by, id: "actor-jenny" },
              runtime: {
                ...agent.runtime,
                model: 'dsh/["official","flash"]',
                placement: {
                  type: "local",
                  computer_id: "plugin-mac",
                  runtime_type: "acp",
                },
              },
            }
          : agent,
      ),
    }));
    fixture.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "plugin-mac",
          display_name: "Mac",
          status: "online",
          upgrade_required: false,
          active_operations: 0,
          runtimes: [],
          workspace_grants: [],
          local_plugins: [],
        },
      ],
    }));
    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(
      await screen.findByRole("link", { name: "Manage plugins" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/plugins?computer=plugin-mac",
    );
    const editor = screen.getByLabelText("Message Room");
    fireEvent.change(editor, { target: { value: "Stay local" } });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveValue("Stay local");
  });

  it("shows Runtime status for an offline Local Computer", async () => {
    const fixture = createTestTeamHubRuntime();
    const agents = await readTenantAgents(fixture);
    fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      ...agents,
      items: agents.items.map((agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              created_by: { ...agent.created_by, id: "actor-jenny" },
              runtime: {
                ...agent.runtime,
                placement: {
                  type: "local",
                  computer_id: "computer-offline",
                },
              },
            }
          : agent,
      ),
    }));
    const snapshots = await readAgentAvailability(fixture);
    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        ...snapshots,
        items: snapshots.items.map((item) =>
          item.actor_id === "actor-codex"
            ? {
                ...item,
                availability: {
                  ...item.availability,
                  status: "offline",
                  label: "Offline",
                },
                local_runtime_status: {
                  computer_id: "computer-offline",
                  computer_status: "offline",
                  connection_status: "offline",
                  display_name: "Offline computer",
                  message: "Local Computer is offline",
                  runtime_type: "codex",
                  status: "error",
                  error_code: "LOCAL_COMPUTER_OFFLINE",
                },
              }
            : item,
        ),
      }),
    );
    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(
      await screen.findByText("Offline computer is offline."),
    ).toBeVisible();
    expect(screen.getByLabelText("Message Room")).toBeEnabled();
  });

  it.each([
    ["codex", "Codex"],
    ["claude", "Claude Code"],
    ["pi", "Pi"],
  ] as const)(
    "allows messages to an unauthenticated %s Local Agent with a single-line notice",
    async (runtimeType, runtimeName) => {
      const fixture = createTestTeamHubRuntime();

      const agents = await readTenantAgents(fixture);
      fixture.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          items: agents.items.map((agent) => ({
            actor_id: agent.actor.id,
            availability: {
              active_task_count: 0,
              label: "Online",
              status: "online" as const,
            },
            ...(agent.actor.id === "actor-codex"
              ? {
                  local_runtime_status: {
                    computer_id: "computer-jenny-mac",
                    computer_status: "online" as const,
                    display_name: "Jenny's Mac",
                    error_code: "RUNTIME_AUTHENTICATION_REQUIRED" as const,
                    message: "Claude authentication is required",
                    runtime_type: runtimeType,
                    status: "authentication_required" as const,
                    version: "2.1.227",
                  },
                }
              : {}),
          })),
          page: { has_more: false },
        }),
      );

      await renderRoomChat(
        fixture,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-dm-codex/chat",
      );

      const expectedNotice =
        runtimeType === "pi"
          ? "Pi on Jenny's Mac needs a local model or API key."
          : `${runtimeName} on Jenny's Mac needs you to sign in.`;

      expect(await screen.findByText(expectedNotice)).toBeVisible();
      expect(screen.getByLabelText("Room timeline").textContent).toContain(
        "I can continue the Room V0 implementation",
      );
      const createMessage = vi.spyOn(
        roomMessageSender(fixture.client),
        "createMessage",
      );
      fireEvent.change(await screen.findByLabelText("Message Room"), {
        target: {
          value: "Save this message while authentication is unavailable",
        },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
      expect(createMessage.mock.calls[0]?.[0]).toMatchObject({
        body: "@Codex Save this message while authentication is unavailable",
        roomId: "room-dm-codex",
      });
      expect(screen.getByText(expectedNotice)).toBeVisible();
      expect(
        screen.queryByText(/authentication expired/),
      ).not.toBeInTheDocument();
    },
  );

  it("preserves the DM draft across authentication recovery and diagnostic failures", async () => {
    const fixture = createTestTeamHubRuntime();

    const original = await readAgentAvailability(fixture);
    const availability = (
      status: "ready" | "authentication_required" | "error" | "unknown",
    ) => ({
      ...original,
      items: original.items.map((item) =>
        item.actor_id === "actor-codex"
          ? {
              ...item,
              local_runtime_status: {
                computer_id: "computer-local",
                computer_status:
                  status === "unknown"
                    ? ("unknown" as const)
                    : ("online" as const),
                display_name: "Acceptance server",
                runtime_type: "codex" as const,
                status,
                ...(status === "error"
                  ? { message: "Runtime diagnostic timed out" }
                  : {}),
              },
            }
          : item,
      ),
    });
    const listAvailability = vi.fn(() =>
      availability("authentication_required"),
    );
    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      listAvailability,
    );
    const queryClient = testQueryClient();
    await renderRoomChat(
      fixture,
      queryClient,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    await screen.findByText("This Agent can't reply right now.");
    const editor = await screen.findByLabelText("Message Room");
    fireEvent.change(editor, { target: { value: "Keep my unsent draft" } });
    for (const status of [
      "ready",
      "error",
      "unknown",
      "ready",
      "authentication_required",
    ] as const) {
      listAvailability.mockReturnValue(availability(status));
      await act(async () => {
        queryClient.setQueryData(
          tenantAgentAvailabilityQueryKey("tenant-northstar"),
          availability(status),
        );
      });
      expect(screen.getByLabelText("Message Room")).toBe(editor);
      expect(editor).toHaveValue("Keep my unsent draft");
      if (status === "unknown") {
        expect(
          await screen.findByText("Checking Acceptance server…"),
        ).toBeVisible();
        expect(
          screen.getByRole("button", { name: "Send message" }),
        ).toBeEnabled();
        expect(screen.queryByText("Agent unavailable")).not.toBeInTheDocument();
      }
      if (status === "error") {
        expect(
          await screen.findByText("Runtime diagnostic timed out"),
        ).toBeVisible();
        expect(
          screen.queryByText("This Agent can't reply right now."),
        ).not.toBeInTheDocument();
      }
      if (status === "ready")
        await waitFor(() =>
          expect(
            screen.queryByText("This Agent can't reply right now."),
          ).not.toBeInTheDocument(),
        );
      if (status === "authentication_required")
        await screen.findByText("This Agent can't reply right now.");
      expect(screen.getByLabelText("Message Room")).toBe(editor);
      expect(editor).toHaveValue("Keep my unsent draft");
    }
  });

  it("keeps the draft and history while the last ready Local Runtime reconnects", async () => {
    const runtime = createTestTeamHubRuntime();

    const original = await readAgentAvailability(runtime);
    const snapshot = {
      ...original,
      items: original.items.map((item) =>
        item.actor_id === "actor-codex"
          ? {
              ...item,
              local_runtime_status: {
                computer_id: "local",
                display_name: "Computer",
                computer_status: "unknown" as const,
                runtime_type: "codex" as const,
                status: "ready" as const,
                connection_status: "reconnecting" as const,
                observed_at: "2026-09-28T01:00:00Z",
              },
            }
          : item,
      ),
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => snapshot,
    );
    const queryClient = testQueryClient();
    await renderRoomChat(
      runtime,
      queryClient,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    const editor = await screen.findByLabelText("Message Room");
    fireEvent.change(editor, { target: { value: "Keep this draft" } });
    const notice = await screen.findByText("Reconnecting to Computer…");
    expect(notice.closest('[role="status"]')).not.toHaveClass("border-t");
    expect(notice.closest('[role="status"]')).toHaveAttribute(
      "title",
      expect.stringMatching(/^Last confirmed at /),
    );
    expect(screen.queryByText("Agent unavailable")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(screen.getByLabelText("Room timeline").textContent).toContain(
      "I can continue the Room V0 implementation",
    );
    await act(async () => {
      queryClient.setQueryData(
        tenantAgentAvailabilityQueryKey("tenant-northstar"),
        {
          ...snapshot,
          items: snapshot.items.map((item) =>
            item.local_runtime_status
              ? {
                  ...item,
                  local_runtime_status: {
                    ...item.local_runtime_status,
                    connection_status: "connected",
                    computer_status: "online",
                  },
                }
              : item,
          ),
        },
      );
    });
    await waitFor(() =>
      expect(
        screen.queryByText("Reconnecting to Computer…"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText("Message Room")).toBe(editor);
    expect(editor).toHaveValue("Keep this draft");
  });

  it("focuses the composer once when an Agent DM entry requests it", async () => {
    const runtime = createTestTeamHubRuntime();

    const router = await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
      true,
    );

    const editor = await screen.findByLabelText("Message Room");
    await waitFor(() => expect(editor).toHaveFocus());
    await waitFor(() => expect(router.state.location.state).toBeNull());
  });

  it("keeps non-member Humans out of @ while offering ready eligible Agents to join collaboration Rooms", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomCreation(runtime);

    const room = await teamHubData(
      runtime.client.api.POST("/v0/tenants/{tenantId}/rooms", {
        params: { path: { tenantId: "tenant-northstar" } },
        body: { name: "Private planning" },
      }),
    );
    const lev8 = runtime.seed.actors.find(
      (actor) => actor.id === "actor-lev8",
    )!;
    const owner = runtime.seed.identity.actors[0]!;
    runtime.seed.membersByRoom.get(room.id)?.push({
      actor: lev8,
      added_by: owner,
      joined_at: "2026-07-23T10:00:00Z",
      role: "member",
      room_id: room.id,
      updated_at: "2026-07-23T10:00:00Z",
    });

    await renderRoomChat(
      runtime,
      testQueryClient(),
      `/t/tenant-northstar/rooms/${room.id}/chat`,
    );

    const editor = await screen.findByLabelText("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

    expect(
      await screen.findByRole("option", { name: /Lev8 GTM/ }),
    ).toBeVisible();
    expect(screen.queryByRole("option", { name: /Jenny Bin/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Maya Chen/ })).toBeNull();
    const delegateOption = await screen.findByRole("option", {
      name: /Jenny's Delegate/,
    });
    expect(delegateOption).toBeVisible();
    expect(
      delegateOption.querySelector('[data-mention-joins-room="true"]'),
    ).toHaveTextContent("Joins room");
    const codexOption = screen.getByRole("option", { name: /Codex/ });
    expect(codexOption).toBeVisible();
    expect(
      codexOption.querySelector('[data-mention-joins-room="true"]'),
    ).toHaveTextContent("Joins room");
    // Unready/offline non-member Agents stay out of @.
    expect(
      screen.queryByRole("option", { name: /Offline Local Reviewer/ }),
    ).toBeNull();
  });

  it("keeps Room composition available when the Agent directory fails", async () => {
    const runtime = createTestTeamHubRuntime();

    const listTenantAgents = vi
      .fn()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          500,
          "AGENT_DIRECTORY_UNAVAILABLE",
          "Directory unavailable.",
        ),
      )
      .mockReturnValue({ items: [], page: { has_more: false } });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", listTenantAgents);
    const createMessage = vi.spyOn(
      roomMessageSender(runtime.client),
      "createMessage",
    );

    await renderRoomChat(runtime, testQueryClient());

    const editor = await screen.findByLabelText("Message Room");
    expect(
      await screen.findByText("Your agents are unavailable"),
    ).toBeVisible();
    fireEvent.change(editor, { target: { selectionStart: 4, value: "@Cod" } });
    expect(screen.queryByRole("option", { name: /Codex/ })).toBeNull();
    fireEvent.change(editor, { target: { value: "Still deliver this" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer message" }));

    await waitFor(() => expect(createMessage).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(listTenantAgents).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByText("Your agents are unavailable"),
      ).not.toBeInTheDocument(),
    );
  });

  it.each(["pending", "failed"])(
    "allows typing with an active peer while the Agent directory is %s",
    async (directoryState) => {
      const runtime = createTestTeamHubRuntime();

      servePeerActive(runtime, true);
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () =>
        directoryState === "pending"
          ? new Promise(() => {})
          : teamHubErrorResponse(
              500,
              "AGENT_DIRECTORY_UNAVAILABLE",
              "Directory unavailable.",
            ),
      );
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-dm-codex/chat",
      );
      const composer = await screen.findByLabelText("Message Room");
      fireEvent.change(composer, {
        target: { value: "typing without directory" },
      });
      expect(composer).toHaveValue("typing without directory");
      if (directoryState === "failed") {
        expect(
          await screen.findByText("Your agents are unavailable"),
        ).toBeVisible();
        expect(composer).toHaveValue("typing without directory");
      }
    },
  );

  it.each([false, undefined])(
    "does not unlock an unconfirmed peer while directory is pending (active=%s)",
    async (active) => {
      const runtime = createTestTeamHubRuntime();

      servePeerActive(runtime, active);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents",
        () => new Promise(() => {}),
      );
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-dm-codex/chat",
      );
      await screen.findByText(
        active === false
          ? "This Agent was deleted."
          : "Can't load this Agent right now.",
      );
      expect(screen.queryByLabelText("Message Room")).not.toBeInTheDocument();
    },
  );

  it("keeps a peer missing from the completed directory read-only", async () => {
    const runtime = createTestTeamHubRuntime();

    servePeerActive(runtime, true);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [],
      page: { has_more: false },
    }));
    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    await screen.findByText("Can't load this Agent right now.");
    expect(screen.queryByLabelText("Message Room")).not.toBeInTheDocument();
  });

  it("keeps a legacy Agent DM without authoritative peer state read-only until directory retry", async () => {
    const runtime = createTestTeamHubRuntime();

    servePeerActive(runtime, undefined);
    const agents = await readTenantAgents(runtime);
    const listTenantAgents = vi
      .fn()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          500,
          "AGENT_DIRECTORY_UNAVAILABLE",
          "Directory unavailable.",
        ),
      )
      .mockReturnValue(agents);
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", listTenantAgents);

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    expect(
      await screen.findByText("Can't load this Agent right now."),
    ).toBeVisible();
    expect(screen.queryByLabelText("Message Room")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(listTenantAgents).toHaveBeenCalledTimes(2));
    expect(await screen.findByLabelText("Message Room")).toBeVisible();
  });

  it("persists local runtime notice dismissal across remounts and reappears on a new issue or after recovery", async () => {
    const fixture = createTestTeamHubRuntime();
    const agents = await readTenantAgents(fixture);
    const snapshots = await readAgentAvailability(fixture);
    let currentRuntimeStatus: Record<string, unknown> = {
      computer_id: "computer-offline",
      computer_status: "offline",
      connection_status: "offline",
      display_name: "Offline computer",
      message: "Local Computer is offline",
      runtime_type: "codex",
      status: "error",
      error_code: "LOCAL_COMPUTER_OFFLINE",
    };
    fixture.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      ...agents,
      items: agents.items.map((agent) =>
        agent.actor.id === "actor-codex"
          ? {
              ...agent,
              runtime: {
                ...agent.runtime,
                placement: { type: "local", computer_id: "computer-offline" },
              },
            }
          : agent,
      ),
    }));
    fixture.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        ...snapshots,
        items: snapshots.items.map((item) =>
          item.actor_id === "actor-codex"
            ? { ...item, local_runtime_status: currentRuntimeStatus }
            : item,
        ),
      }),
    );

    const firstQueryClient = testQueryClient();
    await renderRoomChat(
      fixture,
      firstQueryClient,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(
      await screen.findByText("Offline computer is offline."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByText("Offline computer is offline."),
    ).not.toBeInTheDocument();
    cleanup();

    // Reloading while still offline keeps the notice dismissed.
    await renderRoomChat(
      fixture,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    await screen.findByLabelText("Message Room");
    expect(
      screen.queryByText("Offline computer is offline."),
    ).not.toBeInTheDocument();

    // Recovering clears the stored dismissal, so a later outage surfaces again.
    currentRuntimeStatus = {
      computer_id: "computer-offline",
      computer_status: "online",
      connection_status: "connected",
      display_name: "Offline computer",
      runtime_type: "codex",
      status: "ready",
    };
    const healthyQueryClient = testQueryClient();
    cleanup();
    await renderRoomChat(
      fixture,
      healthyQueryClient,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    await screen.findByLabelText("Message Room");
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem(
          "linger.chat.dismissed:runtimeNotice:tenant-northstar:room-dm-codex",
        ),
      ).toBeNull(),
    );

    currentRuntimeStatus = {
      computer_id: "computer-offline",
      computer_status: "offline",
      connection_status: "offline",
      display_name: "Offline computer",
      message: "Local Computer is offline",
      runtime_type: "codex",
      status: "error",
      error_code: "LOCAL_COMPUTER_OFFLINE",
    };
    await act(async () => {
      await healthyQueryClient.invalidateQueries({
        queryKey: tenantAgentAvailabilityQueryKey("tenant-northstar"),
      });
    });
    expect(
      await screen.findByText("Offline computer is offline."),
    ).toBeVisible();
  });

  it("keeps /btw inside the / command menu with quiet / and @ hints instead of a permanent toolbar button", async () => {
    const runtime = createTestTeamHubRuntime();

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    await screen.findByLabelText("Message Room");
    expect(
      screen.queryByTestId("composer-btw-trigger"),
    ).not.toBeInTheDocument();

    const slashHint = screen.getByTestId("composer-slash-hint");
    expect(slashHint).toBeVisible();
    expect(screen.getByTestId("composer-mention-hint")).toBeVisible();

    fireEvent.click(slashHint);
    const btwOption = await screen.findByRole("option", { name: /\/btw/i });
    expect(btwOption).toHaveTextContent("Side Cabin");
    expect(
      screen.queryByRole("option", { name: /\/jury/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/skills/i })).toBeVisible();
    expect(
      screen.queryByRole("option", { name: /\/cloud/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(btwOption);
    expect(openBtwCabin).toHaveBeenCalledWith({});
  });

  it("shows bound and local skills alongside /btw, /jury, and /skills in the unified / menu", async () => {
    setExperimentalFeatureEnabled(undefined, "local-jury", true);
    const runtime = createTestTeamHubRuntime();
    const codexAgent = runtime.seed.tenantAgents.find(
      (agent) => agent.actor.id === "actor-codex",
    );
    if (!codexAgent) throw new Error("Seeded actor-codex is missing.");
    codexAgent.skill_bindings = [
      {
        description: "Review diffs in the workspace.",
        is_default: false,
        manifest_version: "1.0.0",
        name: "Review Changes",
        skill_id: "skill-review-changes",
      },
    ];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      ({ body, params }) => ({
        computer_id: params.computerId,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        items: [
          {
            description: "Local workspace skill from Codex.",
            has_executables: false,
            has_scripts: false,
            importable: true,
            name: "local-audit",
            native_enabled: true,
            native_source: "user",
          },
        ],
        runtime_type: ((body as { runtime_type?: string } | undefined)
          ?.runtime_type ?? "codex") as "codex",
        scan_id: "scan-dm-codex",
      }),
    );

    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );

    await screen.findByLabelText("Message Room");
    expect(
      screen.queryByTestId("composer-btw-trigger"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("composer-slash-hint"));
    expect(
      await screen.findByRole("option", { name: /\/review-changes/i }),
    ).toBeVisible();
    expect(
      await screen.findByRole("option", { name: /\/local-audit/i }),
    ).toBeVisible();
    expect(screen.getByRole("option", { name: /\/btw/i })).toBeVisible();
    expect(screen.getByRole("option", { name: /\/jury/i })).toBeVisible();
    expect(screen.getByRole("option", { name: /\/skills/i })).toBeVisible();
    expect(
      screen.queryByRole("option", { name: /\/cloud/i }),
    ).not.toBeInTheDocument();
  });

  it("targets both local and remote same-name Agents in a multiplayer collaboration Room", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomCreation(runtime);
    const previousDesktop = (window as unknown as Record<string, unknown>)
      .lingerDesktop;
    (window as unknown as Record<string, unknown>).lingerDesktop = {
      computer: {
        getStatus: async () => ({
          computerId: "computer-jenny-mac",
          enrolled: true,
        }),
        onStatus: () => () => undefined,
      },
    };
    try {
      const room = await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/rooms", {
          params: { path: { tenantId: "tenant-northstar" } },
          body: { name: "Mesh Sync Room" },
        }),
      );
      const localCodex = runtime.seed.tenantAgents.find(
        (agent) => agent.actor.id === "actor-codex",
      )!;
      const remoteCodexActor = {
        ...localCodex.actor,
        display_name: "Codex",
        handle: "@codex-remote",
        id: "actor-codex-remote",
      };
      const remoteCodex = {
        ...localCodex,
        actor: remoteCodexActor,
        agent_management_id: "mgmt-codex-remote",
        created_by: {
          display_name: "Maya Chen",
          id: "actor-maya",
          kind: "human" as const,
          tenant_id: "tenant-northstar",
        },
        runtime: {
          ...localCodex.runtime,
          placement: {
            computer_id: "computer-maya-mbp",
            runtime_type: "codex" as const,
            type: "local" as const,
            workspace_grant_id: "grant-maya",
          },
        },
        visibility_scope: "workspace" as const,
      };
      // Only the local Codex is currently a Room member; remote Codex lives on Maya's computer.
      const owner = runtime.seed.identity.actors[0]!;
      runtime.seed.membersByRoom.get(room.id)?.push({
        actor: localCodex.actor,
        added_by: owner,
        joined_at: "2026-07-23T10:00:00Z",
        role: "member",
        room_id: room.id,
        updated_at: "2026-07-23T10:00:00Z",
      });
      // Owned local-computers has ONLY Jenny's Mac; Maya's MacBook arrives via agent-availability!
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [runtime.seed.localComputers[0]!],
        }),
      );
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [localCodex, remoteCodex],
        page: { has_more: false },
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          items: [
            {
              actor_id: localCodex.actor.id,
              availability: {
                active_task_count: 0,
                label: "Online",
                status: "online",
              },
              local_runtime_status: {
                computer_id: "computer-jenny-mac",
                computer_status: "online",
                display_name: "Jenny-Mac-Mini",
                runtime_type: "codex",
                status: "ready",
              },
            },
            {
              actor_id: remoteCodex.actor.id,
              availability: {
                active_task_count: 0,
                label: "Online",
                status: "online",
              },
              local_runtime_status: {
                computer_id: "computer-maya-mbp",
                computer_status: "online",
                display_name: "Maya-MacBook-Pro",
                runtime_type: "codex",
                status: "ready",
              },
            },
          ],
          page: { has_more: false },
        }),
      );

      let postedBody: Record<string, unknown> | undefined;
      runtime.server.on(
        "POST",
        "/v0/rooms/{roomId}/messages",
        ({ body, params }) => {
          postedBody = body as Record<string, unknown>;
          return {
            attachments: [],
            author: owner,
            created_at: "2026-07-23T10:05:00Z",
            id: "msg-multi-codex",
            message_kind: "conversation",
            raw_message: (body as { raw_message: string }).raw_message,
            room_id: params.roomId,
            room_seq: 1,
            segments: (body as { segments: unknown[] }).segments,
            tenant_id: "tenant-northstar",
          };
        },
      );

      await renderRoomChat(
        runtime,
        testQueryClient(),
        `/t/tenant-northstar/rooms/${room.id}/chat`,
      );

      const editor =
        await screen.findByLabelText<HTMLTextAreaElement>("Message Room");
      fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

      await waitFor(() => {
        expect(screen.getAllByRole("option", { name: /Codex/ })).toHaveLength(
          2,
        );
      });
      const codexOptions = screen.getAllByRole("option", { name: /Codex/ });
      expect(
        codexOptions[0]?.querySelector(
          '[data-agent-host-tag="computer-jenny-mac"][data-computer-local="true"]',
        ),
      ).not.toBeNull();
      expect(codexOptions[0]).toHaveTextContent("This computer");
      expect(
        codexOptions[1]?.querySelector(
          '[data-agent-host-tag="computer-maya-mbp"]',
        ),
      ).toHaveTextContent("Maya · MacBook-Pro");
      expect(
        codexOptions[1]?.querySelector('[data-mention-joins-room="true"]'),
      ).toHaveTextContent("Joins room");

      // Pick local Codex, then search & pick remote Codex by computer / teammate name.
      fireEvent.click(codexOptions[0]!);
      const afterLocal = `${editor.value}and @Maya`;
      fireEvent.change(editor, {
        target: {
          selectionStart: afterLocal.length,
          value: afterLocal,
        },
      });
      const remoteMatch = screen.getByRole("option", { name: /Codex/ });
      expect(
        remoteMatch.querySelector('[data-agent-host-tag="computer-maya-mbp"]'),
      ).not.toBeNull();
      fireEvent.click(remoteMatch);

      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(postedBody).toBeDefined());

      expect(postedBody?.segments).toEqual([
        expect.objectContaining({
          target: "actor-codex",
          target_type: "agent",
          type: "reference",
        }),
        { content: " and ", type: "text" },
        expect.objectContaining({
          target: "actor-codex-remote",
          target_type: "agent",
          type: "reference",
        }),
      ]);
      const segments = postedBody?.segments as Array<{ content: string }>;
      expect(segments[0]?.content).not.toBe(segments[2]?.content);
    } finally {
      if (previousDesktop === undefined) {
        delete (window as unknown as Record<string, unknown>).lingerDesktop;
      } else {
        (window as unknown as Record<string, unknown>).lingerDesktop =
          previousDesktop;
      }
    }
  });
});
