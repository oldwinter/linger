import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import {
  readRoomComposerDraft,
  type RoomDraftScope,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import {
  type TeamHubRuntime,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import {
  defineGlobalProperty,
  restoreGlobalProperties,
} from "@/test/global-properties";

import { MessageComposer } from "../message-composer";
import type { MessageDocumentOption } from "../message-composer-references";

const SAMPLE_APPS: TeamHubExternalApp[] = [
  {
    allows_multiple_connections: false,
    availability: "available",
    capabilities: ["connect", "agent_tools"],
    description: "Repositories, issues, and PRs",
    display_name: "GitHub",
    key: "github",
  },
  {
    allows_multiple_connections: false,
    availability: "available",
    capabilities: ["connect", "agent_tools"],
    description: "Pages and databases",
    display_name: "Notion",
    key: "notion",
  },
  {
    allows_multiple_connections: false,
    availability: "available",
    capabilities: ["connect", "agent_tools"],
    description: "Issues and projects",
    display_name: "Linear",
    key: "linear",
  },
  {
    allows_multiple_connections: false,
    availability: "available",
    capabilities: ["connect", "agent_tools"],
    description: "Workspaces and channels",
    display_name: "Slack",
    key: "slack",
  },
];

function makeConnection(
  provider: TeamHubExternalConnection["provider"],
  status: TeamHubExternalConnection["status"] = "active",
): TeamHubExternalConnection {
  return {
    auto_reminders: false,
    created_at: "2026-12-01T00:00:00Z",
    id: `conn-${provider}`,
    provider,
    revision: 1,
    status,
    updated_at: "2026-12-01T00:00:00Z",
  };
}

const ALICE: TeamHubActorRef = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human",
  tenant_id: "tenant-1",
};

const LAUNCH_DOC: MessageDocumentOption = {
  documentId: "doc-launch",
  name: "Launch plan",
  updatedAt: "2026-12-20T10:00:00Z",
};

function makeRuntime(options: {
  apps?: TeamHubExternalApp[];
  connections?: TeamHubExternalConnection[];
  getConnections?: () => TeamHubExternalConnection[];
}) {
  const listExternalApps = vi.fn(async () => ({
    apps: options.apps ?? SAMPLE_APPS,
    provider_configured: true,
    provider_key: { can_save: true, source: "stored" as const },
  }));
  const listExternalConnections = vi.fn(async () => ({
    connections: options.getConnections
      ? options.getConnections()
      : (options.connections ?? []),
  }));
  const runtime = {
    client: {
      listExternalApps,
      listExternalConnections,
    },
    events: {},
    runStatuses: {},
  } as unknown as TeamHubRuntime;
  return { listExternalApps, listExternalConnections, runtime };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false } },
  });
}

function ConnectedAppsDestination() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <div data-testid="connected-apps-route">
        {location.pathname}
        {location.search}
      </div>
      <button onClick={() => void navigate(-1)} type="button">
        Back to room
      </button>
    </div>
  );
}

function RoomRouteHarness({
  draftScope,
  documentMentionsEnabled = true,
  everyoneMentionEnabled = false,
  mentionOptions = [ALICE],
  documentOptions = [LAUNCH_DOC],
  onLoadMoreDocuments,
}: {
  draftScope: RoomDraftScope;
  documentMentionsEnabled?: boolean;
  everyoneMentionEnabled?: boolean;
  mentionOptions?: TeamHubActorRef[];
  documentOptions?: MessageDocumentOption[];
  onLoadMoreDocuments?: () => void;
}) {
  const initialDraft = readRoomComposerDraft(draftScope);
  return (
    <MessageComposer
      documentMentionsEnabled={documentMentionsEnabled}
      documentOptions={documentOptions}
      everyoneMentionAgentCount={2}
      everyoneMentionEnabled={everyoneMentionEnabled}
      historyScope={draftScope}
      initialDocumentContexts={initialDraft.documentContexts}
      initialDocumentReferences={initialDraft.documentReferences}
      initialMentions={initialDraft.mentions}
      initialMentionTokens={initialDraft.mentionTokens}
      initialSkillReferences={initialDraft.skillReferences}
      initialValue={initialDraft.body}
      mentionOptions={mentionOptions}
      onDraftStateChange={(next) => {
        const stored = readRoomComposerDraft(draftScope);
        writeRoomComposerDraft(draftScope, {
          ...next,
          blockQuote: stored.blockQuote,
          contextMessages: stored.contextMessages,
          voiceMaterials: stored.voiceMaterials,
        });
      }}
      onLoadMoreDocuments={onLoadMoreDocuments}
      onSend={vi.fn()}
    />
  );
}

describe("F8C: Composer @ unconnected app discovery", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it.each(["apps", "all"])(
    "keeps Enter in the %s tab until app results arrive",
    async (tab) => {
      const { listExternalApps, runtime } = makeRuntime({});
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const list = listExternalApps.getMockImplementation()!;
      listExternalApps.mockImplementationOnce(async () => {
        await pending;
        return list();
      });
      const onSend = vi.fn();
      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-1/r/room-1"]}>
              <Routes>
                <Route
                  path="/t/:tenantId/r/:roomId"
                  element={
                    <MessageComposer
                      historyScope={{
                        accountId: "acc",
                        tenantId: "tenant-1",
                        roomId: "room-1",
                      }}
                      mentionOptions={[ALICE]}
                      onSend={onSend}
                    />
                  }
                />
                <Route
                  path="/t/:tenantId/apps"
                  element={<ConnectedAppsDestination />}
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
      const value = "Draft for next week @git";
      fireEvent.change(editor, {
        target: { value, selectionStart: value.length },
      });
      if (tab === "apps")
        fireEvent.click(screen.getByRole("tab", { name: "apps" }));
      expect(listExternalApps).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 })).toBe(
        true,
      );
      expect(fireEvent.keyDown(editor, { key: "Enter", shiftKey: true })).toBe(
        true,
      );
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(onSend).not.toHaveBeenCalled();
      expect(editor).toHaveValue(value);
      finish();
      await screen.findByTestId("at-app-discovery-option-github");
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(
        await screen.findByTestId("connected-apps-route"),
      ).toHaveTextContent("/t/tenant-1/apps?app=github");
      expect(onSend).not.toHaveBeenCalled();
    },
  );

  it("keeps an empty Apps tab from sending until Escape dismisses the picker", async () => {
    const { runtime } = makeRuntime({ apps: [] });
    const onSend = vi.fn();
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <MessageComposer
              historyScope={{
                accountId: "acc",
                tenantId: "tenant-1",
                roomId: "room-1",
              }}
              mentionOptions={[ALICE]}
              onSend={onSend}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    const value = "Draft for next week @git";
    fireEvent.change(editor, {
      target: { value, selectionStart: value.length },
    });
    fireEvent.click(screen.getByRole("tab", { name: "apps" }));
    await screen.findByText("No unconnected apps match");
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(editor).toHaveValue(value);
    fireEvent.keyDown(editor, { key: "Escape" });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({ body: value }),
    );
  });

  it("triggers 0 external app or connection requests while the @ picker is closed, then fetches lazily on open", async () => {
    const { listExternalApps, listExternalConnections, runtime } = makeRuntime({
      connections: [makeConnection("slack", "active")],
    });
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-1"]}>
            <RoomRouteHarness draftScope={scope} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editor, {
      target: { selectionStart: 12, value: "Hello world!" },
    });

    expect(listExternalApps).not.toHaveBeenCalled();
    expect(listExternalConnections).not.toHaveBeenCalled();

    fireEvent.change(editor, {
      target: { selectionStart: 14, value: "Hello world! @" },
    });

    await waitFor(() => {
      expect(listExternalApps).toHaveBeenCalledTimes(1);
      expect(listExternalConnections).toHaveBeenCalledTimes(1);
    });
    expect(listExternalConnections).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    });
    expect(
      await screen.findByTestId("at-app-discovery-option-github"),
    ).toBeVisible();
    // Already-connected Slack must not appear in unconnected discovery.
    expect(
      screen.queryByTestId("at-app-discovery-option-slack"),
    ).not.toBeInTheDocument();
  });

  it("matches @git, @not, @lin, and Chinese app keywords, excludes connected apps, and isolates tenants", async () => {
    let activeTenant = "tenant-a";
    const connectionsByTenant: Record<string, TeamHubExternalConnection[]> = {
      "tenant-a": [makeConnection("github", "active")],
      "tenant-b": [makeConnection("notion", "active")],
    };
    const { runtime } = makeRuntime({
      getConnections: () => connectionsByTenant[activeTenant] ?? [],
    });
    const queryClient = makeQueryClient();

    function TenantSwitcherHarness() {
      const [tenantId, setTenantId] = useState("tenant-a");
      const scope: RoomDraftScope = {
        accountId: "acc-1",
        roomId: `room-${tenantId}`,
        tenantId,
      };
      return (
        <div>
          <button
            onClick={() => {
              activeTenant = "tenant-b";
              setTenantId("tenant-b");
            }}
            type="button"
          >
            Switch to tenant B
          </button>
          <RoomRouteHarness draftScope={scope} />
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/r/room-tenant-a"]}>
            <TenantSwitcherHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");

    // In tenant-a, GitHub is connected, while Notion and Linear are unconnected.
    fireEvent.change(editor, { target: { selectionStart: 4, value: "@not" } });
    expect(
      await screen.findByTestId("at-app-discovery-option-notion"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("at-app-discovery-option-github"),
    ).not.toBeInTheDocument();

    fireEvent.change(editor, { target: { selectionStart: 4, value: "@lin" } });
    expect(
      await screen.findByTestId("at-app-discovery-option-linear"),
    ).toBeVisible();

    // Chinese keyword: notes (\u7b14\u8bb0) matches Notion.
    fireEvent.change(editor, {
      target: { selectionStart: 3, value: "@\u7b14\u8bb0" },
    });
    expect(
      await screen.findByTestId("at-app-discovery-option-notion"),
    ).toBeVisible();

    // GitHub is connected in tenant-a -> @git must not suggest GitHub here.
    fireEvent.change(editor, { target: { selectionStart: 4, value: "@git" } });
    expect(
      screen.queryByTestId("at-app-discovery-option-github"),
    ).not.toBeInTheDocument();

    // Switch to tenant-b where GitHub is unconnected and Notion is connected.
    fireEvent.click(screen.getByRole("button", { name: "Switch to tenant B" }));
    const editorB = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editorB, { target: { selectionStart: 4, value: "@git" } });
    expect(
      await screen.findByTestId("at-app-discovery-option-github"),
    ).toBeVisible();

    // Chinese keyword: code (\u4ee3\u7801) matches GitHub in tenant-b.
    fireEvent.change(editorB, {
      target: { selectionStart: 3, value: "@\u4ee3\u7801" },
    });
    expect(
      await screen.findByTestId("at-app-discovery-option-github"),
    ).toBeVisible();

    // Notion is connected in tenant-b -> must not bleed from tenant-a.
    fireEvent.change(editorB, { target: { selectionStart: 4, value: "@not" } });
    expect(
      screen.queryByTestId("at-app-discovery-option-notion"),
    ).not.toBeInTheDocument();
  });

  it("supports keyboard ArrowDown/ArrowUp + Enter/Tab without disturbing @everyone/@person/@doc ordering or selection", async () => {
    const { runtime } = makeRuntime({
      connections: [
        makeConnection("linear", "active"),
        makeConnection("slack", "active"),
      ],
    });
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-kbd",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-kbd"]}>
            <Routes>
              <Route
                element={
                  <RoomRouteHarness draftScope={scope} everyoneMentionEnabled />
                }
                path="/t/:tenantId/r/:roomId"
              />
              <Route
                element={<ConnectedAppsDestination />}
                path="/t/:tenantId/apps"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

    await screen.findByTestId("at-app-discovery-option-github");
    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");

    // Existing ordering preserved: @everyone (0), Alice (1), Launch plan (2), then GitHub (3), Notion (4).
    expect(options).toHaveLength(5);
    expect(options[0]).toHaveAttribute(
      "data-testid",
      "mention-option-everyone",
    );
    expect(options[1]).toHaveTextContent("Alice");
    expect(options[2]).toHaveTextContent("Launch plan");
    expect(options[3]).toHaveAttribute(
      "data-testid",
      "at-app-discovery-option-github",
    );
    expect(options[4]).toHaveAttribute(
      "data-testid",
      "at-app-discovery-option-notion",
    );

    // Move down to GitHub (index 3), down to Notion (index 4), back up to GitHub (index 3).
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    expect(options[3]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    expect(options[4]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(editor, { key: "ArrowUp" });
    expect(options[3]).toHaveAttribute("aria-selected", "true");

    // Verify existing @person selection still works cleanly via Enter.
    fireEvent.keyDown(editor, { key: "ArrowUp" });
    fireEvent.keyDown(editor, { key: "ArrowUp" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveValue("@Alice ");

    // Now type an app query and select Notion via Tab inside the Apps tab.
    fireEvent.change(editor, {
      target: { selectionStart: 17, value: "@Alice check @not" },
    });
    const appsTab = screen.getByRole("tab", { name: "apps" });
    fireEvent.click(appsTab);
    expect(appsTab).toHaveAttribute("aria-selected", "true");
    const notionOption = await screen.findByTestId(
      "at-app-discovery-option-notion",
    );
    expect(notionOption).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(editor, { key: "Tab" });

    expect(await screen.findByTestId("connected-apps-route")).toHaveTextContent(
      "/t/tenant-1/apps?app=notion",
    );
  });

  it("losslessly preserves the unsent room draft before connect navigation and restores it upon return", async () => {
    const { runtime } = makeRuntime({
      connections: [makeConnection("slack", "active")],
    });
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-draft",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-draft"]}>
            <Routes>
              <Route
                element={<RoomRouteHarness draftScope={scope} />}
                path="/t/:tenantId/r/:roomId"
              />
              <Route
                element={<ConnectedAppsDestination />}
                path="/t/:tenantId/apps"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    // Insert a real mention first, then continue with an unfinished @git query.
    fireEvent.change(editor, { target: { selectionStart: 3, value: "@Al" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveValue("@Alice ");

    const draftText = "@Alice please check our release PR in @git";
    fireEvent.change(editor, {
      target: { selectionStart: draftText.length, value: draftText },
    });

    const githubOption = await screen.findByTestId(
      "at-app-discovery-option-github",
    );
    fireEvent.click(githubOption);

    // Navigated to Connectors deep-link for GitHub.
    expect(await screen.findByTestId("connected-apps-route")).toHaveTextContent(
      "/t/tenant-1/apps?app=github",
    );

    // Draft persisted in room storage losslessly (body + structured Alice mention).
    const persisted = readRoomComposerDraft(scope);
    expect(persisted.body).toBe(draftText);
    expect(persisted.mentions.map((actor) => actor.id)).toEqual([
      "actor-alice",
    ]);

    // Returning to the room restores the exact unsent composer draft.
    fireEvent.click(screen.getByRole("button", { name: "Back to room" }));
    const restoredEditor =
      await screen.findByLabelText<HTMLTextAreaElement>("Message Room");
    expect(restoredEditor).toHaveValue(draftText);
  });

  it("degrades calmly in Offline and Airgap modes with 0 requests while keeping @person/@doc/@everyone usable", async () => {
    defineGlobalProperty(navigator, "onLine", { value: false });
    try {
      const { listExternalApps, listExternalConnections, runtime } =
        makeRuntime({ connections: [] });
      const scope: RoomDraftScope = {
        accountId: "acc-1",
        roomId: "room-offline",
        tenantId: "tenant-1",
      };

      const { unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-1/r/room-offline"]}>
              <Routes>
                <Route
                  element={
                    <RoomRouteHarness
                      draftScope={scope}
                      everyoneMentionEnabled
                    />
                  }
                  path="/t/:tenantId/r/:roomId"
                />
                <Route
                  element={<ConnectedAppsDestination />}
                  path="/t/:tenantId/apps"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
      fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

      expect(listExternalApps).not.toHaveBeenCalled();
      expect(listExternalConnections).not.toHaveBeenCalled();
      expect(
        screen.getByTestId("at-app-discovery-offline-notice"),
      ).toHaveTextContent("Cloud apps can't be connected while offline");

      // Apps tab shows the calm offline notice with no clickable connect rows.
      fireEvent.click(screen.getByRole("tab", { name: "apps" }));
      expect(
        screen.getByTestId("at-app-discovery-offline-notice"),
      ).toHaveTextContent("Cloud apps can't be connected while offline");
      expect(screen.queryAllByRole("option")).toHaveLength(0);

      // Switching back to All keeps @everyone, @person, and @doc 100% functional.
      fireEvent.click(screen.getByRole("tab", { name: "all" }));
      expect(screen.getByTestId("mention-option-everyone")).toBeVisible();
      // Typing a person query while offline must NOT append an unrelated cloud-app
      // offline notice below matching people.
      fireEvent.change(editor, { target: { selectionStart: 3, value: "@Al" } });
      expect(
        screen.queryByTestId("at-app-discovery-offline-notice"),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("option", { name: /Alice/ }));
      expect(editor).toHaveValue("@Alice ");

      unmount();
    } finally {
      restoreGlobalProperties();
    }

    // Now verify Airgap mode even while navigator.onLine === true.
    const { listExternalApps, listExternalConnections, runtime } = makeRuntime({
      connections: [],
    });
    const airgapScope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-airgap",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <AirgapProvider initialState={{ available: true, enabled: true }}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-1/r/room-airgap"]}>
              <RoomRouteHarness
                draftScope={airgapScope}
                everyoneMentionEnabled
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </AirgapProvider>
      </QueryClientProvider>,
    );

    const airgapEditor =
      screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(airgapEditor, {
      target: { selectionStart: 4, value: "@git" },
    });

    expect(listExternalApps).not.toHaveBeenCalled();
    expect(listExternalConnections).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("at-app-discovery-offline-notice"),
    ).toHaveTextContent("Cloud apps can't be connected while offline");
    expect(
      screen.queryByTestId("at-app-discovery-option-github"),
    ).not.toBeInTheDocument();

    // Documents remain fully selectable under Airgap mode.
    fireEvent.change(airgapEditor, {
      target: { selectionStart: 3, value: "@La" },
    });
    fireEvent.click(screen.getByRole("option", { name: /Launch plan/ }));
    expect(airgapEditor).toHaveValue("@Launch_plan ");
  });

  it("exposes accessible roles/labels and zero inverted data-voice-risk markers on tabs and app options", async () => {
    const { runtime } = makeRuntime({ connections: [] });
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-a11y",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-a11y"]}>
            <RoomRouteHarness draftScope={scope} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 4, value: "@git" } });

    const githubOption = await screen.findByTestId(
      "at-app-discovery-option-github",
    );
    const appsTab = screen.getByRole("tab", { name: "apps" });

    expect(appsTab).not.toHaveAttribute("data-voice-risk");
    expect(githubOption).not.toHaveAttribute("data-voice-risk");
    expect(githubOption).toHaveAttribute("role", "option");
    expect(githubOption).toHaveAttribute("aria-selected", "true");
    expect(githubOption).toHaveAttribute(
      "aria-label",
      "GitHub, unconnected app, open Connectors to connect",
    );
    expect(editor).toHaveAttribute("aria-activedescendant", githubOption.id);

    // Ensure React StrictMode / browser offline event updates without throwing.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
  });

  it("keeps the first unconnected app scrolled in view without parent MentionMenu overwriting scrollTop to the container bottom", async () => {
    const { runtime } = makeRuntime({ connections: [] });
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-scroll",
      tenantId: "tenant-1",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-scroll"]}>
            <RoomRouteHarness draftScope={scope} />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });

    const githubOption = await screen.findByTestId(
      "at-app-discovery-option-github",
    );
    const listbox = screen.getByRole("listbox");
    const appContainer = githubOption.parentElement!;

    // Simulate a 200px viewport where the whole multi-row AtAppDiscoveryList
    // container extends down to 500px, while the first app row (GitHub) ends at
    // 230px (just 30px past viewport bottom).
    listbox.scrollTop = 0;
    vi.spyOn(listbox, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 360, 200),
    );
    vi.spyOn(appContainer, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 180, 360, 320),
    );
    vi.spyOn(githubOption, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 186, 360, 44),
    );

    // items.length === 2 (Alice + Launch plan). Move to index 2 (GitHub).
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    fireEvent.keyDown(editor, { key: "ArrowDown" });

    expect(githubOption).toHaveAttribute("aria-selected", "true");
    // Child scrolls just 30px (230 - 200) to reveal GitHub; parent must NOT
    // overwrite scrollTop to 300px (500 - 200) using the entire container!
    expect(listbox.scrollTop).toBe(30);
  });

  it("normalizes docs tab to all when documentMentionsEnabled turns false and suppresses document pagination on apps tab", async () => {
    const { runtime } = makeRuntime({
      connections: [makeConnection("slack", "active")],
    });
    const onLoadMoreDocuments = vi.fn();
    const scope: RoomDraftScope = {
      accountId: "acc-1",
      roomId: "room-tabs",
      tenantId: "tenant-1",
    };

    function ToggleDocsHarness() {
      const [docsEnabled, setDocsEnabled] = useState(true);
      return (
        <div>
          <button onClick={() => setDocsEnabled(false)} type="button">
            Disable docs
          </button>
          <RoomRouteHarness
            documentMentionsEnabled={docsEnabled}
            draftScope={scope}
            onLoadMoreDocuments={onLoadMoreDocuments}
          />
        </div>
      );
    }

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/r/room-tabs"]}>
            <ToggleDocsHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editor = screen.getByLabelText<HTMLTextAreaElement>("Message Room");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "@" } });
    await screen.findByTestId("at-app-discovery-option-github");

    // Scrolling to the bottom on the Apps tab must NOT call onLoadMoreDocuments.
    fireEvent.click(screen.getByRole("tab", { name: "apps" }));
    const listbox = screen.getByRole("listbox");
    Object.defineProperties(listbox, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 2000 },
    });
    listbox.scrollTop = 1600;
    fireEvent.scroll(listbox);
    expect(onLoadMoreDocuments).not.toHaveBeenCalled();

    // Switch to Docs tab, then disable documentMentionsEnabled -> effective tab
    // normalizes to All in both picker and useAtAppDiscovery so apps reappear.
    fireEvent.click(screen.getByRole("tab", { name: "docs" }));
    expect(
      screen.queryByTestId("at-app-discovery-option-github"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Disable docs" }));
    expect(screen.getByRole("tab", { name: "all" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await screen.findByTestId("at-app-discovery-option-github"),
    ).toBeVisible();
  });
});
