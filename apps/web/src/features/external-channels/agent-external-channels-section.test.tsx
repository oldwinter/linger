import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentExternalChannelsSection } from "./agent-external-channels-section";

function renderSection(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentExternalChannelsSection
          agentId="agent-codex"
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime };
}

describe("AgentExternalChannelsSection", () => {
  it("grants and revokes an external asker in Who can ask", async () => {
    renderSection();

    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Allow person" }));
    fireEvent.change(screen.getByLabelText("Workspace or repository ID"), {
      target: { value: "T012345" },
    });
    fireEvent.change(screen.getByLabelText("External user ID or handle"), {
      target: { value: "U99999" },
    });
    fireEvent.change(screen.getByLabelText("Display name (optional)"), {
      target: { value: "Alice Smith" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));

    expect(await screen.findByText("Alice Smith")).toBeVisible();
    expect(screen.getByText("1 / 200 active")).toBeVisible();

    // Single click opens confirmation dialog and does not revoke immediately.
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke access for Alice Smith" }),
    );
    const cancelDialog = screen.getByRole("dialog", {
      name: "Revoke access for Alice Smith?",
    });
    expect(screen.getByText("Alice Smith")).toBeVisible();
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Alice Smith")).toBeVisible();

    // Confirming revokes the external asker and announces completion.
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke access for Alice Smith" }),
    );
    const confirmDialog = screen.getByRole("dialog", {
      name: "Revoke access for Alice Smith?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Revoke access" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Alice Smith")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Access revoked for Alice Smith.",
    );
  });

  it("connects, toggles, and disconnects an external channel binding without displaying plaintext secret", async () => {
    renderSection();

    expect(
      await screen.findByText(/No external channels connected yet/),
    ).toBeVisible();

    const syntheticSecret = "sig_" + "test_secret_9876543210";

    fireEvent.click(screen.getByRole("button", { name: "Connect channel" }));
    fireEvent.click(screen.getByLabelText("Provider"));
    fireEvent.click(await screen.findByRole("option", { name: "GitHub" }));
    fireEvent.change(screen.getByLabelText("Workspace / repo / org ID"), {
      target: { value: "acme/core" },
    });
    fireEvent.change(screen.getByLabelText("Display label (optional)"), {
      target: { value: "Acme Core" },
    });
    fireEvent.change(
      screen.getByLabelText("Webhook signing secret (optional, write-only)"),
      { target: { value: syntheticSecret } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));

    expect(await screen.findByText("Acme Core")).toBeVisible();
    expect(screen.getByText(/Signing secret saved/)).toBeVisible();
    expect(screen.queryByText(syntheticSecret)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Disable Acme Core" }));
    expect(
      await screen.findByRole("button", { name: "Enable Acme Core" }),
    ).toBeVisible();

    // Single click opens confirmation dialog and keeps binding until confirmed.
    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Acme Core" }),
    );
    const cancelBindingDialog = screen.getByRole("dialog", {
      name: "Remove Acme Core?",
    });
    fireEvent.click(
      within(cancelBindingDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.getByText("Acme Core")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect Acme Core" }),
    );
    const confirmBindingDialog = screen.getByRole("dialog", {
      name: "Remove Acme Core?",
    });
    fireEvent.click(
      within(confirmBindingDialog).getByRole("button", {
        name: "Remove connection",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Acme Core")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Removed Acme Core connection.",
    );
  });

  it("requires confirmation before leaving and muting a linked external thread", async () => {
    const runtime = createTestTeamHubRuntime();
    let muted = false;
    let leaveCalls = 0;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              channel_id: "C999",
              created_at: "2026-12-04T09:00:00Z",
              deep_link: {
                room_id: "room-ext-1",
                url: "https://linger.example.com/rooms/room-ext-1",
              },
              id: "link-thread-1",
              ...(muted ? { muted_at: "2026-12-04T10:00:00Z" } : {}),
              provider: "slack",
              room_id: "room-ext-1",
              tenant_id: "tenant-northstar",
              thread_id: "1733300000.001",
              trigger_display_name: "Alice",
              trigger_external_user_id: "U99999",
              triggered_by_owner: false,
              updated_at: "2026-12-04T09:30:00Z",
              workspace_id: "T012345",
            },
          ],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads/{linkId}/leave",
        () => {
          leaveCalls += 1;
          muted = true;
          return {
            agent_id: "agent-codex",
            channel_id: "C999",
            created_at: "2026-12-04T09:00:00Z",
            deep_link: {
              room_id: "room-ext-1",
              url: "https://linger.example.com/rooms/room-ext-1",
            },
            id: "link-thread-1",
            muted_at: "2026-12-04T10:00:00Z",
            provider: "slack",
            room_id: "room-ext-1",
            tenant_id: "tenant-northstar",
            thread_id: "1733300000.001",
            trigger_display_name: "Alice",
            trigger_external_user_id: "U99999",
            triggered_by_owner: false,
            updated_at: "2026-12-04T10:00:00Z",
            workspace_id: "T012345",
          };
        },
      );

    renderSection(runtime);

    const leaveButton = await screen.findByRole("button", {
      name: "Leave and mute thread 1733300000.001",
    });

    // Clicking Leave thread opens confirmation without calling POST immediately.
    fireEvent.click(leaveButton);
    expect(leaveCalls).toBe(0);
    const cancelDialog = screen.getByRole("dialog", {
      name: "Leave external thread?",
    });
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(leaveCalls).toBe(0);

    // Confirming calls POST /leave, updates badge to Muted, and announces status.
    fireEvent.click(leaveButton);
    const confirmDialog = screen.getByRole("dialog", {
      name: "Leave external thread?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Leave thread" }),
    );
    await waitFor(() => expect(leaveCalls).toBe(1));
    expect(await screen.findByText("Muted")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Left and muted thread 1733300000.001.",
    );
  });

  it("surfaces load errors with retry and mutation errors instead of masking them as empty states", async () => {
    const runtime = createTestTeamHubRuntime();
    let failLoad = true;
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => {
          if (failLoad) {
            return new Response(JSON.stringify({ message: "askers down" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          }
          return { items: [], active_count: 0, max_active: 200 };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () =>
          new Response(
            JSON.stringify({
              error: { code: "CONFLICT", message: "Already allowlisted" },
            }),
            {
              status: 409,
              headers: { "content-type": "application/json" },
            },
          ),
      );

    renderSection(runtime);

    expect(
      await screen.findByText("Could not load allowed askers."),
    ).toBeVisible();
    expect(
      screen.queryByText(/Only you can trigger this Agent externally/),
    ).toBeNull();

    failLoad = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    const addButton = screen.getByRole("button", { name: "Allow person" });
    expect(addButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(addButton);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.change(screen.getByLabelText("Workspace or repository ID"), {
      target: { value: "T012345" },
    });
    fireEvent.change(screen.getByLabelText("External user ID or handle"), {
      target: { value: "U99999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Already allowlisted",
    );
  });

  it("renders bindings cleanly when credentials is missing or null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
      () => ({
        items: [
          {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: null as never,
            enabled: true,
            id: "binding-null-creds",
            provider: "slack" as const,
            relay_route_id: "route-1",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: "T_NULL_CREDS",
            workspace_name: "Null Creds Workspace",
          },
        ],
      }),
    );

    renderSection(runtime);

    expect(await screen.findByText("Null Creds Workspace")).toBeVisible();
  });

  it("uses the shared Select combobox instead of native select elements in forms", async () => {
    const { container } = (() => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      return render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
    })();

    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Allow person" }));
    fireEvent.click(screen.getByRole("button", { name: "Connect channel" }));

    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getAllByRole("combobox")).toHaveLength(2);
  });

  it("handles missing deep_link and unknown providers without crashing or rendering undefined", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => ({
          active_count: 1,
          items: [
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              display_name: "Casey",
              external_user_id: "disc-1",
              granted_by_actor_id: "actor-owner",
              id: "asker-discord",
              provider: "discord" as never,
              status: "active" as const,
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "guild-42",
            },
          ],
          max_active: 200,
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: false },
              enabled: true,
              id: "binding-discord",
              provider: "discord" as never,
              relay_route_id: "route-disc",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "guild-42",
              workspace_name: "Discord Guild",
            },
          ],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              channel_id: "ch-1",
              created_at: "2026-12-04T09:00:00Z",
              deep_link: null as never,
              id: "link-null-deep",
              provider: "discord" as never,
              room_id: "room-ext-2",
              tenant_id: runtime.seed.tenant.id,
              thread_id: "th-1",
              trigger_display_name: "Casey",
              trigger_external_user_id: "disc-1",
              triggered_by_owner: false,
              updated_at: "2026-12-04T09:30:00Z",
              workspace_id: "guild-42",
            },
            {
              agent_id: "agent-codex",
              channel_id: "ch-2",
              created_at: "2026-12-04T09:00:00Z",
              deep_link: undefined as never,
              id: "link-missing-deep",
              provider: "slack" as const,
              room_id: "room-ext-3",
              tenant_id: runtime.seed.tenant.id,
              thread_id: "th-2",
              trigger_display_name: "Owner",
              trigger_external_user_id: "u-owner",
              triggered_by_owner: true,
              updated_at: "2026-12-04T09:30:00Z",
              workspace_id: "T012345",
            },
          ],
        }),
      );

    renderSection(runtime);

    expect(
      await screen.findByText("discord · guild-42 · disc-1"),
    ).toBeVisible();
    expect(
      screen.getByText(/discord · guild-42 · Relay route: route-disc/),
    ).toBeVisible();
    expect(screen.getByText("discord · ch-1 · th-1")).toBeVisible();
    expect(screen.getByText("Slack · ch-2 · th-2")).toBeVisible();
    expect(screen.queryByText(/undefined/i)).toBeNull();
    expect(screen.queryByRole("link", { name: "Open in Linger" })).toBeNull();
  });

  it("deduplicates synchronous rapid double-submits for allow-asker, create-binding, and destructive confirm (#1194)", async () => {
    const runtime = createTestTeamHubRuntime();
    let allowPosts = 0;
    let bindingPosts = 0;
    let revokeDeletes = 0;

    let resolveAllow!: () => void;
    let resolveBinding!: () => void;
    let resolveRevoke!: () => void;

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        async () => {
          allowPosts += 1;
          await new Promise<void>((resolve) => {
            resolveAllow = resolve;
          });
          return {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            display_name: "Dana",
            external_user_id: "U777",
            granted_by_actor_id: "actor-owner",
            id: "asker-dana",
            provider: "slack" as const,
            status: "active" as const,
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: "T777",
          };
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => ({
          active_count: allowPosts > 0 && revokeDeletes === 0 ? 1 : 0,
          items:
            allowPosts > 0 && revokeDeletes === 0
              ? [
                  {
                    agent_id: "agent-codex",
                    created_at: "2026-12-01T00:00:00Z",
                    display_name: "Dana",
                    external_user_id: "U777",
                    granted_by_actor_id: "actor-owner",
                    id: "asker-dana",
                    provider: "slack" as const,
                    status: "active" as const,
                    tenant_id: runtime.seed.tenant.id,
                    updated_at: "2026-12-01T00:00:00Z",
                    workspace_id: "T777",
                  },
                ]
              : [],
          max_active: 200,
        }),
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers/{askerId}",
        async () => {
          revokeDeletes += 1;
          await new Promise<void>((resolve) => {
            resolveRevoke = resolve;
          });
          return { ok: true };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        async () => {
          bindingPosts += 1;
          await new Promise<void>((resolve) => {
            resolveBinding = resolve;
          });
          return {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: { has_signing_secret: false },
            enabled: true,
            id: "binding-dana",
            provider: "slack" as const,
            relay_route_id: "route-dana",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: "T777",
            workspace_name: "Dana Team",
          };
        },
      );

    renderSection(runtime);
    expect(
      await screen.findByText(/Only you can trigger this Agent externally/),
    ).toBeVisible();

    // 1. Rapid double-submit on Allow person form fires only 1 POST.
    fireEvent.click(screen.getByRole("button", { name: "Allow person" }));
    const askerWorkspace = screen.getByLabelText("Workspace or repository ID");
    fireEvent.change(askerWorkspace, { target: { value: "T777" } });
    fireEvent.change(screen.getByLabelText("External user ID or handle"), {
      target: { value: "U777" },
    });
    const askerForm = askerWorkspace.closest("form")!;
    fireEvent.submit(askerForm);
    fireEvent.submit(askerForm);
    await waitFor(() => expect(allowPosts).toBe(1));
    resolveAllow();
    expect(await screen.findByText("Dana")).toBeVisible();

    // 2. Rapid double-submit on Connect channel form fires only 1 POST.
    fireEvent.click(screen.getByRole("button", { name: "Connect channel" }));
    const bindingWorkspace = screen.getByLabelText("Workspace / repo / org ID");
    fireEvent.change(bindingWorkspace, { target: { value: "T777" } });
    const bindingForm = bindingWorkspace.closest("form")!;
    fireEvent.submit(bindingForm);
    fireEvent.submit(bindingForm);
    await waitFor(() => expect(bindingPosts).toBe(1));
    resolveBinding();
    await waitFor(() =>
      expect(
        screen.queryByLabelText("Workspace / repo / org ID"),
      ).not.toBeInTheDocument(),
    );

    // 3. Rapid double-click on ConfirmDialog confirm button fires only 1 DELETE.
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke access for Dana" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Revoke access for Dana?",
    });
    const confirmButton = within(dialog).getByRole("button", {
      name: "Revoke access",
    });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(revokeDeletes).toBe(1));
    resolveRevoke();
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(allowPosts).toBe(1);
    expect(bindingPosts).toBe(1);
    expect(revokeDeletes).toBe(1);
  });

  it("wraps long unbreakable workspace_id descriptions and deduplicates rapid toggleBinding PATCH clicks in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const longWorkspaceId =
      "ws_extremely_long_unbreakable_workspace_identifier_9876543210abcdef";
    let enabled = false;
    let patchCalls = 0;
    let resolvePatch!: () => void;
    let failNextPatch = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: true },
              enabled,
              id: "binding-long-ws",
              provider: "slack" as const,
              relay_route_id: "route-long-ws-1234567890",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: longWorkspaceId,
              workspace_name: "Enterprise Slack",
            },
          ],
        }),
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
        async () => {
          patchCalls += 1;
          await new Promise<void>((resolve) => {
            resolvePatch = resolve;
          });
          if (failNextPatch) {
            return new Response(
              JSON.stringify({
                error: { code: "INTERNAL", message: "Toggle failed" },
              }),
              {
                status: 500,
                headers: { "content-type": "application/json" },
              },
            );
          }
          enabled = !enabled;
          return {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: { has_signing_secret: true },
            enabled,
            id: "binding-long-ws",
            provider: "slack" as const,
            relay_route_id: "route-long-ws-1234567890",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: longWorkspaceId,
            workspace_name: "Enterprise Slack",
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const description = await screen.findByText(new RegExp(longWorkspaceId));
    expect(description.className).toContain("min-w-0");
    expect(description.className).toContain("[overflow-wrap:anywhere]");

    const toggleButton = screen.getByRole("button", {
      name: "Enable Enterprise Slack",
    });
    expect(toggleButton.parentElement?.className).toContain("shrink-0");

    // Rapid double-click fires strictly 1 PATCH.
    fireEvent.click(toggleButton);
    fireEvent.click(toggleButton);
    await waitFor(() => expect(patchCalls).toBe(1));
    resolvePatch();

    const disableButton = await screen.findByRole("button", {
      name: "Disable Enterprise Slack",
    });
    expect(patchCalls).toBe(1);

    // Failed PATCH unlocks cleanly so the user can retry.
    failNextPatch = true;
    fireEvent.click(disableButton);
    fireEvent.click(disableButton);
    await waitFor(() => expect(patchCalls).toBe(2));
    resolvePatch();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Toggle failed|server/i,
    );

    failNextPatch = false;
    fireEvent.click(
      screen.getByRole("button", { name: "Disable Enterprise Slack" }),
    );
    await waitFor(() => expect(patchCalls).toBe(3));
    resolvePatch();
    expect(
      await screen.findByRole("button", { name: "Enable Enterprise Slack" }),
    ).toBeVisible();
  });

  it("keeps Binding A Toggle and Remove disabled while A PATCH is pending even after concurrent Binding B settles first (real TanStack Query + StrictMode)", async () => {
    const runtime = createTestTeamHubRuntime();
    const stateById: Record<string, boolean> = {
      "binding-a": false,
      "binding-b": false,
    };
    const resolvers = new Map<string, () => void>();
    const patchCounts: Record<string, number> = {
      "binding-a": 0,
      "binding-b": 0,
    };
    let deleteCalls = 0;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: true },
              enabled: stateById["binding-a"]!,
              id: "binding-a",
              provider: "slack" as const,
              relay_route_id: "route-a",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "T_ALPHA",
              workspace_name: "Alpha Team",
            },
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: true },
              enabled: stateById["binding-b"]!,
              id: "binding-b",
              provider: "github" as const,
              relay_route_id: "route-b",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "org/beta",
              workspace_name: "Beta Org",
            },
          ],
        }),
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
        async ({ params }) => {
          const id = params.bindingId!;
          patchCounts[id] = (patchCounts[id] ?? 0) + 1;
          await new Promise<void>((resolve) => {
            resolvers.set(id, resolve);
          });
          stateById[id] = !stateById[id];
          return {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: { has_signing_secret: true },
            enabled: stateById[id],
            id,
            provider: id === "binding-a" ? "slack" : "github",
            relay_route_id: id === "binding-a" ? "route-a" : "route-b",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: id === "binding-a" ? "T_ALPHA" : "org/beta",
            workspace_name: id === "binding-a" ? "Alpha Team" : "Beta Org",
          };
        },
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
        () => {
          deleteCalls += 1;
          return { ok: true };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const toggleA = await screen.findByRole("button", {
      name: "Enable Alpha Team",
    });
    const toggleB = screen.getByRole("button", { name: "Enable Beta Org" });
    const removeA = screen.getByRole("button", {
      name: "Disconnect Alpha Team",
    });

    // Fire toggles for both A and B in the same turn.
    fireEvent.click(toggleA);
    fireEvent.click(toggleB);
    await waitFor(() => {
      expect(patchCounts["binding-a"]).toBe(1);
      expect(patchCounts["binding-b"]).toBe(1);
    });

    // Resolve B first -> B unlocks, while A's Toggle AND Remove MUST remain disabled!
    resolvers.get("binding-b")?.();
    expect(
      await screen.findByRole("button", { name: "Disable Beta Org" }),
    ).not.toBeDisabled();
    expect(toggleA).toBeDisabled();
    expect(removeA).toBeDisabled();

    // Attempting to click Remove A while A's PATCH is pending does not open confirm or DELETE.
    fireEvent.click(removeA);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deleteCalls).toBe(0);

    // Resolve A -> A unlocks cleanly.
    resolvers.get("binding-a")?.();
    expect(
      await screen.findByRole("button", { name: "Disable Alpha Team" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Disconnect Alpha Team" }),
    ).not.toBeDisabled();
  });

  it("preserves binding A failure alert when concurrent binding B toggle succeeds in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const pending = new Map<
      string,
      { resolve: (result: "ok" | "fail") => void }
    >();
    const enabledById: Record<string, boolean> = {
      "binding-a": false,
      "binding-b": false,
    };

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          items: [
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: true },
              enabled: enabledById["binding-a"]!,
              id: "binding-a",
              provider: "slack" as const,
              relay_route_id: "route-a",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "T_ALPHA",
              workspace_name: "Alpha Team",
            },
            {
              agent_id: "agent-codex",
              created_at: "2026-12-01T00:00:00Z",
              credentials: { has_signing_secret: true },
              enabled: enabledById["binding-b"]!,
              id: "binding-b",
              provider: "github" as const,
              relay_route_id: "route-b",
              tenant_id: runtime.seed.tenant.id,
              updated_at: "2026-12-01T00:00:00Z",
              workspace_id: "org/beta",
              workspace_name: "Beta Org",
            },
          ],
        }),
      )
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
        async ({ params }) => {
          const id = params.bindingId!;
          const outcome = await new Promise<"ok" | "fail">((resolve) => {
            pending.set(id, { resolve });
          });
          if (outcome === "fail") {
            return new Response(
              JSON.stringify({
                error: {
                  code: "CONFLICT",
                  message: "Alpha toggle rejected",
                },
              }),
              {
                headers: { "content-type": "application/json" },
                status: 409,
              },
            );
          }
          enabledById[id] = !enabledById[id];
          return {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: { has_signing_secret: true },
            enabled: enabledById[id],
            id,
            provider: id === "binding-a" ? "slack" : "github",
            relay_route_id: id === "binding-a" ? "route-a" : "route-b",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: id === "binding-a" ? "T_ALPHA" : "org/beta",
            workspace_name: id === "binding-a" ? "Alpha Team" : "Beta Org",
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const toggleA = await screen.findByRole("button", {
      name: "Enable Alpha Team",
    });
    const toggleB = screen.getByRole("button", { name: "Enable Beta Org" });

    fireEvent.click(toggleA);
    fireEvent.click(toggleB);
    await waitFor(() => {
      expect(pending.has("binding-a")).toBe(true);
      expect(pending.has("binding-b")).toBe(true);
    });

    // Reject A and observe A's error alert.
    pending.get("binding-a")?.resolve("fail");
    expect(
      await screen.findByTestId("binding-error-binding-a"),
    ).toHaveTextContent("Alpha toggle rejected");

    // Resolve B -> B succeeds, and A's error alert MUST remain visible!
    pending.get("binding-b")?.resolve("ok");
    expect(
      await screen.findByRole("button", { name: "Disable Beta Org" }),
    ).toBeVisible();
    expect(screen.getByTestId("binding-error-binding-a")).toHaveTextContent(
      "Alpha toggle rejected",
    );
  });

  it("handles prototype-property binding IDs such as __proto__ safely without crashing in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
      () => ({
        items: [
          {
            agent_id: "agent-codex",
            created_at: "2026-12-01T00:00:00Z",
            credentials: { has_signing_secret: true },
            enabled: false,
            id: "__proto__",
            provider: "slack" as const,
            relay_route_id: "route-proto",
            tenant_id: runtime.seed.tenant.id,
            updated_at: "2026-12-01T00:00:00Z",
            workspace_id: "T_PROTO",
            workspace_name: "Proto Workspace",
          },
        ],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByRole("button", { name: "Enable Proto Workspace" }),
    ).toBeVisible();
    expect(screen.queryByTestId("binding-error-__proto__")).toBeNull();
  });

  it("keeps create-binding failure alert visible if the form is collapsed while POST is pending in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectCreate!: () => void;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({ items: [] }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        async () => {
          await new Promise<void>((resolve) => {
            rejectCreate = resolve;
          });
          return new Response(
            JSON.stringify({
              error: {
                code: "CONFLICT",
                message: "Workspace already connected",
              },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 409,
            },
          );
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AgentExternalChannelsSection
              agentId="agent-codex"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Connect channel" }),
    );
    const workspaceInput = screen.getByLabelText("Workspace / repo / org ID");
    fireEvent.change(workspaceInput, { target: { value: "T_COLLAPSE" } });
    fireEvent.submit(workspaceInput.closest("form")!);
    await waitFor(() => expect(rejectCreate).toBeDefined());

    // Collapse the create form while POST is still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByLabelText("Workspace / repo / org ID"),
    ).not.toBeInTheDocument();

    // Reject POST -> failure alert MUST render visibly outside the collapsed form!
    rejectCreate();
    expect(await screen.findByTestId("create-binding-error")).toHaveTextContent(
      "Workspace already connected",
    );
  });

  it("ignores null, primitive, and malformed items across external askers, bindings, and threads without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => ({
          active_count: Number.NaN,
          items: [
            null,
            undefined,
            42,
            {},
            { id: "   " },
            { id: "asker-minimal" },
          ],
          max_active: null,
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({
          items: [
            null,
            "corrupted",
            {},
            { id: "" },
            { id: "binding-minimal", credentials: null },
          ],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
        () => ({
          items: [null, {}, { id: "link-minimal", deep_link: "not-an-object" }],
        }),
      );

    renderSection(runtime);

    expect(await screen.findByText("asker-minimal")).toBeVisible();
    expect(screen.getByText("binding-minimal")).toBeVisible();
    expect(screen.getByText("link-minimal")).toBeVisible();
    expect(screen.getByText("0 / 200 active")).toBeVisible();
    expect(screen.queryByText(/undefined/i)).toBeNull();
  });

  it("rejects fractional active_count and max_active values instead of displaying decimal counts", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
        () => ({
          active_count: 0.5,
          items: [],
          max_active: 3.25,
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
        () => ({ items: [] }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
        () => ({ items: [] }),
      );

    renderSection(runtime);

    expect(await screen.findByText("0 / 200 active")).toBeVisible();
    expect(screen.queryByText(/0\.5|3\.25/)).toBeNull();
  });
});
