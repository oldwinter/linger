import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { starterAgentMessages } from "@/features/teamhub/starter-agent.messages";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  acceptRoomMembers,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { writeClipboardText } from "@/lib/clipboard";

import {
  roomMembersQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
} from "../room-queries";

import { roomSettingsMessages } from "../room-settings.messages";
import { RoomMembersSection } from "./room-members-section";

vi.mock("@/lib/clipboard", () => ({ writeClipboardText: vi.fn() }));

const copy = vi.mocked(writeClipboardText);

describe("RoomMembersSection", () => {
  beforeEach(() => {
    copy.mockReset();
    copy.mockResolvedValue(undefined);
  });

  afterEach(() => {
    onlineManager.setOnline(true);
    resetLanguageForTest();
  });

  it("issues Add member when the browser connectivity manager reports offline", async () => {
    const runtime = await runtimeWithOnlyCurrentMember();

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    window.dispatchEvent(new Event("offline"));

    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Maya Chen/ }));

    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "PUT",
          "/v0/rooms/{roomId}/members/{actorId}",
        ),
      ).toHaveLength(1),
    );
  });

  it("keeps an Add member failure visible inside the open dialog", async () => {
    const runtime = await runtimeWithOnlyCurrentMember();
    runtime.server.on("PUT", "/v0/rooms/{roomId}/members/{actorId}", () =>
      teamHubErrorResponse(
        409,
        "MEMBER_REJECTED",
        "TeamHub rejected this membership.",
      ),
    );

    await renderPanel(runtime);

    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Maya Chen/ }));

    expect(
      await screen.findByText("TeamHub rejected this membership."),
    ).toBeVisible();
    expect(
      screen.getByRole("dialog", { name: "Add Room member" }),
    ).toBeVisible();
  });

  it("keeps Human additions available when the Agent directory fails", async () => {
    const runtime = await runtimeWithOnlyCurrentMember();
    const listTenantAgents = vi
      .fn()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          503,
          "AGENT_DIRECTORY_UNAVAILABLE",
          "Directory unavailable.",
        ),
      )
      .mockReturnValue({ items: [], page: { has_more: false } });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", listTenantAgents);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });

    expect(
      within(dialog).getByRole("button", { name: /Maya Chen/ }),
    ).toBeVisible();
    expect(
      await within(dialog).findByText("Your agents are unavailable"),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(listTenantAgents).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        within(dialog).queryByText("Your agents are unavailable"),
      ).not.toBeInTheDocument(),
    );
  });

  it("keeps Agents listed without a status when Agent availability fails", async () => {
    const runtime = await runtimeWithOnlyCurrentMember();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agent-availability", () =>
      teamHubErrorResponse(
        503,
        "AGENT_AVAILABILITY_UNAVAILABLE",
        "Availability unavailable.",
      ),
    );

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });

    expect(
      await within(dialog).findByRole("button", { name: /Lev8 GTM/ }),
    ).toBeVisible();
    expect(
      within(dialog).queryByText("Your agents are unavailable"),
    ).not.toBeInTheDocument();
  });

  it("lets a non-owner add eligible members without exposing removal", async () => {
    const runtime = await runtimeWithOnlyCurrentMember("member");

    await renderPanel(runtime);

    await screen.findByRole("region", { name: "Room members" });
    expect(screen.getByRole("button", { name: "Add member" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Remove/ }),
    ).not.toBeInTheDocument();
  });

  it("requires owner confirmation before removing a Room member", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    const deleteRoomMember = () =>
      runtime.server.requestsTo(
        "DELETE",
        "/v0/rooms/{roomId}/members/{actorId}",
      );

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Codex" }),
    );

    const confirmation = screen.getByRole("dialog", {
      name: "Remove Codex?",
    });
    expect(
      within(confirmation).getByText("They will lose access to this Room."),
    ).toBeVisible();
    fireEvent.click(
      within(confirmation).getByRole("button", { name: "Cancel" }),
    );
    expect(deleteRoomMember()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Remove Codex" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Remove Codex?" })).getByRole(
        "button",
        { name: "Remove" },
      ),
    );

    await waitFor(() => expect(deleteRoomMember()).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Open Codex profile" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("keeps a failed removal visible and prevents duplicate pending commands", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    let failRemoval!: (response: Response) => void;
    const deleteRoomMember = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          failRemoval = resolve;
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/rooms/{roomId}/members/{actorId}",
      deleteRoomMember,
    );

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Codex" }),
    );
    const confirmation = screen.getByRole("dialog", {
      name: "Remove Codex?",
    });
    const remove = within(confirmation).getByRole("button", { name: "Remove" });
    fireEvent.click(remove);

    await waitFor(() => expect(deleteRoomMember).toHaveBeenCalledOnce());
    await waitFor(() => expect(remove).toBeDisabled());
    fireEvent.click(remove);
    expect(deleteRoomMember).toHaveBeenCalledOnce();
    failRemoval(teamHubErrorResponse(500, "REMOVAL_FAILED", "Removal failed."));
    expect(
      await within(confirmation).findByText("Removal failed."),
    ).toBeVisible();
    expect(remove).toBeEnabled();
  });

  it("hands the selected Actor to the shared Room Profile surface", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    const onOpenProfile = vi.fn();

    await renderPanel(runtime, { onOpenProfile });

    fireEvent.click(
      await screen.findByRole("button", { name: "Open Codex profile" }),
    );
    expect(onOpenProfile).toHaveBeenCalledWith("actor-codex");
  });

  it("offers Tenant Humans, Workspace Agents whatever their availability, and the current Human's private Agents", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    const { unmount } = await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const fullRoomDialog = screen.getByRole("dialog", {
      name: "Add Room member",
    });
    expect(
      await within(fullRoomDialog).findByRole("button", {
        name: /Offline Local Reviewer.*Agent.*Offline/,
      }),
    ).toBeVisible();
    expect(
      within(fullRoomDialog).queryByText(
        "Everyone in this space is already in this Room.",
      ),
    ).not.toBeInTheDocument();

    unmount();
    await renderPanel(runtime, { roomId: "room-dm-codex" });
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    expect(
      within(dialog).getByRole("button", { name: /Maya Chen.*Human/ }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: /Jenny's Delegate.*Agent/ }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: /Lev8 GTM.*Agent/ }),
    ).toBeVisible();
    expect(
      await within(dialog).findByRole("button", {
        name: /Offline Local Reviewer.*Agent.*Offline/,
      }),
    ).toBeVisible();
    expect(
      within(dialog).queryByText("@jenny_delegate"),
    ).not.toBeInTheDocument();
  });

  it("copies the Room's members as Markdown in the order shown", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy members" }),
    );

    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
    expect(copy).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledWith(
      [
        "# Design",
        "",
        "- Jenny Bin (Human)",
        "- Maya Chen (Human)",
        "- Codex (Agent)",
        "- Lev8 GTM (Agent)",
        "- Jenny's Delegate (Agent)",
      ].join("\n"),
    );
  });

  it("keeps Copy members disabled while the member list loads", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/members",
      () => new Promise(() => undefined),
    );

    await renderPanel(runtime, { preload: false });

    expect(
      await screen.findByRole("button", { name: "Copy members" }),
    ).toBeDisabled();
    expect(copy).not.toHaveBeenCalled();
  });

  it("keeps Copy members disabled when the Room has no members", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [],
      page: { has_more: false },
    }));

    await renderPanel(runtime);
    const control = await screen.findByRole("button", {
      name: "Copy members",
    });

    await waitFor(() =>
      expect(screen.queryByText("Loading members...")).not.toBeInTheDocument(),
    );
    expect(control).toBeDisabled();
    expect(copy).not.toHaveBeenCalled();
  });

  it("reports a refused clipboard write instead of Copied", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);
    copy.mockRejectedValue(new Error("Clipboard is unavailable"));

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy members" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(screen.queryByText("Copied")).toBeNull();
  });

  it("narrows the list to matching names and counts the matches", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });

    expect(
      screen.getByRole("button", { name: "Open Maya Chen profile" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open Codex profile" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        translate(roomSettingsMessages.membersFilteredCount, {
          count: 1,
          n: 5,
        }),
      ),
    ).toBeVisible();
  });

  it("highlights the matched part of a name", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });

    expect(screen.getByText("Maya", { selector: "mark" })).toBeVisible();
  });

  it("says when no member matches and clears back to the full list", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "zzz" } });

    expect(
      screen.getByText(
        translate(roomSettingsMessages.noMembersMatch, { query: "zzz" }),
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        translate(roomSettingsMessages.membersFilteredCount, {
          count: 0,
          n: 5,
        }),
      ),
    ).toBeVisible();
    const clear = screen.getByRole("button", {
      name: translate(roomSettingsMessages.clearMemberSearch),
    });
    expect(clear).toHaveClass("size-8");
    fireEvent.click(clear);

    expect(await searchMembers()).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Open Codex profile" }),
    ).toBeVisible();
    expect(
      screen.queryByText(
        translate(roomSettingsMessages.membersFilteredCount, {
          count: 0,
          n: 5,
        }),
      ),
    ).not.toBeInTheDocument();
  });

  it("starts the search over when the panel opens again", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    const { unmount } = await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });
    unmount();

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });

    expect(await searchMembers()).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Open Codex profile" }),
    ).toBeVisible();
  });

  it("starts the search over when the Room changes", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    const { rerenderPanel } = await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });
    expect(
      screen.getByText(
        translate(roomSettingsMessages.membersFilteredCount, {
          count: 1,
          n: 5,
        }),
      ),
    ).toBeVisible();

    rerenderPanel({ roomId: "room-dm-codex" });

    expect(
      await screen.findByRole("button", { name: "Open Codex profile" }),
    ).toBeVisible();
    expect(await searchMembers()).toHaveValue("");
    expect(
      screen.queryByRole("button", { name: "Open Maya Chen profile" }),
    ).not.toBeInTheDocument();
  });

  it("removes a member while a filter is active", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Maya Chen" }));
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Remove Maya Chen?" }),
      ).getByRole("button", { name: "Remove" }),
    );

    expect(
      await screen.findByText(
        translate(roomSettingsMessages.noMembersMatch, { query: "maya" }),
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        translate(roomSettingsMessages.membersFilteredCount, {
          count: 0,
          n: 4,
        }),
      ),
    ).toBeVisible();
  });

  it("copies the Room's members while a filter is active", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.change(await searchMembers(), { target: { value: "maya" } });
    fireEvent.click(screen.getByRole("button", { name: "Copy members" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
    expect(copy).toHaveBeenCalledWith(
      [
        "# Design",
        "",
        "- Jenny Bin (Human)",
        "- Maya Chen (Human)",
        "- Codex (Agent)",
        "- Lev8 GTM (Agent)",
        "- Jenny's Delegate (Agent)",
      ].join("\n"),
    );
  });

  it("filters without asking TeamHub for the members again", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime);
    const search = await searchMembers();
    const before = runtime.server.requestsTo(
      "GET",
      "/v0/rooms/{roomId}/members",
    ).length;

    fireEvent.change(search, { target: { value: "maya" } });
    fireEvent.change(search, { target: { value: "" } });

    expect(
      runtime.server.requestsTo("GET", "/v0/rooms/{roomId}/members"),
    ).toHaveLength(before);
  });

  it("filters candidates in AddMemberDialog and adds multiple members before clicking Done", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);

    await renderPanel(runtime, { roomId: "room-dm-codex" });
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));

    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    const search = within(dialog).getByRole("searchbox", {
      name: "Search people and agents",
    });

    fireEvent.change(search, { target: { value: "maya" } });
    expect(
      within(dialog).getByRole("button", { name: /Maya Chen/ }),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("button", { name: /Lev8 GTM/ }),
    ).not.toBeInTheDocument();

    // Add first member -> dialog stays open with status feedback.
    fireEvent.click(within(dialog).getByRole("button", { name: /Maya Chen/ }));
    expect(await within(dialog).findByText("Added Maya Chen.")).toBeVisible();
    expect(
      screen.getByRole("dialog", { name: "Add Room member" }),
    ).toBeVisible();

    // Filter to second member and add without reopening the dialog.
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(
      within(dialog).getByText(
        translate(roomSettingsMessages.noMembersMatch, { query: "zzz" }),
      ),
    ).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Clear search" }),
    );
    expect(search).toHaveValue("");

    fireEvent.click(within(dialog).getByRole("button", { name: /Lev8 GTM/ }));
    expect(await within(dialog).findByText("2 members added.")).toBeVisible();
    expect(
      runtime.server.requestsTo("PUT", "/v0/rooms/{roomId}/members/{actorId}"),
    ).toHaveLength(2);

    // Explicit Done button closes the dialog.
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(
      screen.queryByRole("dialog", { name: "Add Room member" }),
    ).not.toBeInTheDocument();
  });

  it("localizes starter Agent member rows in zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);
    const members = runtime.seed.membersByRoom.get("room-all")!;
    const agentMember = members.find((item) => item.actor.kind === "agent")!;
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      items: [
        members[0]!,
        {
          ...agentMember,
          actor: {
            ...agentMember.actor,
            display_name: starterAgentMessages.researchName.source,
          },
        },
      ],
      page: { has_more: false },
    }));

    await renderPanel(runtime);
    await screen.findByText(starterAgentMessages.researchName.source);
    await act(() => setLanguage("zh-CN"));
    expect(screen.getByText(zhCN.starterAgent.researchName)).toBeVisible();
    expect(
      screen.queryByText(starterAgentMessages.researchName.source),
    ).not.toBeInTheDocument();
  });

  it("deduplicates same-tick double clicks on adding and removing Room members (#1444)", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMembers(runtime);
    let resolvePut!: (value: unknown) => void;
    const putSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePut = resolve;
        }),
    );
    runtime.server.on("PUT", "/v0/rooms/{roomId}/members/{actorId}", putSpy);

    await renderPanel(runtime, { roomId: "room-dm-codex" });
    await screen.findByRole("region", { name: "Room members" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    const dialog = screen.getByRole("dialog", { name: "Add Room member" });
    const mayaButton = within(dialog).getByRole("button", {
      name: /Maya Chen/,
    });

    fireEvent.click(mayaButton);
    fireEvent.click(mayaButton);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    resolvePut({
      actor: runtime.seed.actors.find((actor) => actor.id === "actor-maya")!,
      joined_at: "2026-12-15T00:00:00Z",
      role: "member",
    });
  });
});

async function runtimeWithOnlyCurrentMember(
  role: "member" | "owner" = "owner",
) {
  const runtime = createTestTeamHubRuntime();
  acceptRoomMembers(runtime);

  const members = runtime.seed.membersByRoom.get("room-all")!;
  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
    items: [{ ...members[0]!, role }],
    page: { has_more: false },
  }));
  return runtime;
}

interface PanelCallbacks {
  onOpenProfile?: (actorId: string) => void;
  preload?: boolean;
  roomId?: string;
}

async function searchMembers() {
  return screen.findByRole("searchbox", { name: "Search members" });
}

// Loading the suspending queries first skips React's Suspense reveal
// throttle, which otherwise costs every test a fixed delay.
async function renderPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  callbacks: PanelCallbacks = {},
) {
  const queryClient = createAppQueryClient();
  const roomId = callbacks.roomId ?? "room-all";
  if (callbacks.preload !== false) {
    await Promise.all([
      queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
      queryClient.ensureQueryData(
        roomMembersQueryOptions(runtime.client, "tenant-northstar", roomId),
      ),
      queryClient.ensureQueryData(
        tenantActorsQueryOptions(runtime.client, "tenant-northstar"),
      ),
    ]);
  }
  function panel(next: PanelCallbacks) {
    return (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading members</p>}>
            <RoomMembersSection
              onOpenProfile={next.onOpenProfile}
              roomId={next.roomId ?? "room-all"}
              roomName="Design"
              tenantId="tenant-northstar"
            />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  }
  const result = render(panel(callbacks));
  return Object.assign(result, {
    rerenderPanel: (next: PanelCallbacks) => result.rerender(panel(next)),
  });
}
