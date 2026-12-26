// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComposerTools } from "@/features/rooms/interface-mode/mode-controls";
import { useInterfacePreferences } from "@/features/rooms/interface-mode/use-interface-preferences";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { UrlPreviewPanel } from "@/features/rooms/task-sidebar/url-preview-panel";
import { RoutinesPage } from "@/features/routines/routines-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { buildAgentIdentityMenuSections } from "@/features/helpers/room-helper-host";
import { RoomHeaderIdentityPill } from "@/features/rooms/room-header-identity";
import { RoomHeaderMenu } from "@/features/rooms/room-header-menu";
import { translate } from "@/i18n/language";
import { useRoomTeachTask } from "./entry";
import {
  TeachTaskContext,
  useOptionalTeachTask,
} from "./teach-task-context-value";
import { TeachTaskProvider } from "./teach-task-context";
import * as dryRunService from "./dry-run-service";
import { setTeachTaskPollIntervalMsForTest } from "./side-chat-bridge";
import { TeachTaskBrowserSandbox } from "./teach-task-browser-sandbox";
import { TeachTaskStudioModal } from "./teach-task-studio";
import { clearAllTeachTaskStorage } from "./teach-task-storage";

beforeEach(() => {
  setTeachTaskPollIntervalMsForTest(0);
});
import { TEACH_TASK_MASK_PLACEHOLDER } from "./types";

const TENANT_ID = "tenant-1";

function sampleRooms(): TeamHubRoomListItem[] {
  return [
    {
      id: "room-dm",
      tenant_id: TENANT_ID,
      name: "Direct",
      description: "",
      kind: "direct",
      direct_peer: {
        id: "actor-anotherme",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "Another Me",
      },
      direct_peer_active: true,
      created_by: {
        id: "actor-human",
        tenant_id: TENANT_ID,
        kind: "human",
        display_name: "Alice",
      },
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
  ];
}

function setupTeamHubMocks(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const uploadedSkillMarkdowns: string[] = [];
  let vaultMirrorSyncCount = 0;

  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: [
      {
        actor: {
          id: "actor-anotherme",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Another Me",
        },
        status: "active",
        agent_type: "anotherme",
      },
    ],
  }));

  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
    items: sampleRooms(),
  }));

  runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
    items: [],
  }));

  runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
    items: [
      {
        actor: {
          id: "actor-anotherme",
          tenant_id: TENANT_ID,
          kind: "agent",
          display_name: "Another Me",
        },
        role: "member",
      },
    ],
  }));

  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages",
    async (routeReq) => {
      const rawText = await routeReq.request.text().catch(() => "");
      uploadedSkillMarkdowns.push(rawText);
      return {
        binding_version: 1,
        enabled: true,
        config: {},
        skill: {
          skill_id: "skill-guided-1",
          manifest_version: "1.0.0",
          name: "workspace-example-com-workflow",
        },
      };
    },
  );

  runtime.server.on("POST", "/v0/rooms/{roomId}/side-chats", () => ({
    id: "side-chat-dry-1",
    parent_room_id: "room-dm",
    kind: "btw",
    memory_excluded: true,
  }));

  runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
    items: [
      {
        id: "msg-dry-1",
        author: {
          id: "actor-anotherme",
          kind: "agent",
          display_name: "Another Me",
        },
        raw_message:
          "Safe dry run succeeded. Credentials stayed masked and approval redlines paused before submit.",
      },
    ],
  }));

  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes(`/v0/tenants/${TENANT_ID}/vault-mirror/sync`)) {
      vaultMirrorSyncCount += 1;
      return new Response(
        JSON.stringify({
          synced_files: 1,
          mirrored_at: new Date().toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes(`/v0/tenants/${TENANT_ID}/vault-mirror/tree`)) {
      return new Response(
        JSON.stringify({
          entries: [
            {
              relative_path:
                "agents/another-me/skills/workspace-example-com-workflow/SKILL.md",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return originalFetch(input, init);
  });

  return {
    uploadedSkillMarkdowns,
    getVaultMirrorSyncCount: () => vaultMirrorSyncCount,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { lingerDesktop?: unknown }).lingerDesktop;
  clearAllTeachTaskStorage();
});

describe("Teach-a-Task accessibility state", () => {
  it("exposes pressed capture modes and focus-visible stage tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    setupTeamHubMocks(runtime);
    const desktopTeachTask = {
      getState: vi.fn(async () => ({
        status: "idle" as const,
        elapsedMs: 0,
        steps: [],
      })),
      startSession: vi.fn(async () => ({
        ok: true as const,
        snapshot: { status: "recording" as const, elapsedMs: 0, steps: [] },
      })),
      stopSession: vi.fn(async () => ({
        ok: true as const,
        snapshot: { status: "stopped" as const, elapsedMs: 0, steps: [] },
      })),
      onState: vi.fn(() => () => undefined),
    };
    Object.defineProperty(window, "lingerDesktop", {
      configurable: true,
      value: { teachTask: desktopTeachTask },
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TeachTaskStudioModal
              accountId="acc-1"
              anotherMeActorId="actor-anotherme"
              anotherMeRoomId="room-dm"
              onClose={vi.fn()}
              request={{ entry: "isolated_browser" }}
              rooms={sampleRooms()}
              tenantId={TENANT_ID}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const modeGroup = screen.getByRole("group", {
      name: "Where to demonstrate",
    });
    const isolatedMode = within(modeGroup).getByRole("button", {
      name: "Isolated Browser",
    });
    const desktopMode = within(modeGroup).getByRole("button", {
      name: "Desktop & Browser",
    });
    expect(isolatedMode).toHaveAttribute("aria-pressed", "true");
    expect(desktopMode).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(desktopMode);
    expect(isolatedMode).toHaveAttribute("aria-pressed", "false");
    expect(desktopMode).toHaveAttribute("aria-pressed", "true");

    const tablist = screen.getByRole("tablist", { name: "Show Assistant How" });
    for (const tab of within(tablist).getAllByRole("tab")) {
      expect(tab.className).toContain("focus-visible:ring-2");
      expect(tab.className).toContain("focus-visible:ring-ring");
    }
    expect(screen.getByTestId("teach-task-stage-draft")).toBeDisabled();
    expect(screen.getByTestId("teach-task-stage-verify")).toBeDisabled();

    fireEvent.click(screen.getByTestId("teach-task-start-button"));
    fireEvent.click(screen.getByTestId("teach-task-stop-generate-button"));
    expect(await screen.findByTestId("teach-task-draft-editor")).toBeVisible();
    fireEvent.click(screen.getByTestId("teach-task-stage-draft"));
    expect(screen.getByTestId("teach-task-stage-draft")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("keeps sandbox preset pressed state synchronized with navigation", () => {
    render(
      <TeachTaskBrowserSandbox
        initialUrl="https://workspace.example.com/finance/expenses"
        isRecording={false}
        onStepCaptured={vi.fn()}
      />,
    );

    const presetGroup = screen.getByRole("group", {
      name: "Isolated Demonstration Browser",
    });
    const expense = within(presetGroup).getByRole("button", {
      name: "Expense Report Demo",
    });
    const support = within(presetGroup).getByRole("button", {
      name: "Customer Reply Demo",
    });
    const order = within(presetGroup).getByRole("button", {
      name: "Order Check Demo",
    });
    expect(expense).toHaveAttribute("aria-pressed", "true");
    expect(support).toHaveAttribute("aria-pressed", "false");
    expect(order).toHaveAttribute("aria-pressed", "false");
    for (const preset of [expense, support, order]) {
      expect(preset.className).toContain("focus-visible:ring-2");
      expect(preset.className).toContain("focus-visible:ring-ring");
    }

    fireEvent.click(support);
    expect(expense).toHaveAttribute("aria-pressed", "false");
    expect(support).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(order);
    expect(support).toHaveAttribute("aria-pressed", "false");
    expect(order).toHaveAttribute("aria-pressed", "true");

    const address = screen.getByTestId("teach-task-sandbox-url-input");
    fireEvent.change(address, {
      target: { value: "https://workspace.example.com/custom" },
    });
    fireEvent.submit(address.closest("form")!);
    expect(order).toHaveAttribute("aria-pressed", "false");
    expect(expense).toHaveAttribute("aria-pressed", "false");
    expect(support).toHaveAttribute("aria-pressed", "false");
  });
});

describe("Local Teach-a-Task Studio and all 3 entry points", () => {
  it("keeps the Expert teaching target tied to the selected room across switches", async () => {
    const runtime = createTestTeamHubRuntime();
    setupTeamHubMocks(runtime);
    const assistant = {
      id: "actor-codex",
      tenant_id: TENANT_ID,
      kind: "agent" as const,
      display_name: "Codex",
    };
    const rooms = [
      ...sampleRooms(),
      { ...sampleRooms()[0]!, id: "room-codex", direct_peer: assistant },
    ];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      page: { has_more: false },
      items: rooms.map((room) => ({
        actor: room.direct_peer,
        created_by: room.created_by,
        status: "active",
      })),
    }));
    const openStudio = vi.fn();
    const preview = dryRunService.executeSafeSampleDryRun;
    const dryRun = vi
      .spyOn(dryRunService, "executeSafeSampleDryRun")
      .mockImplementation((input) => preview({ ...input, client: undefined }));
    function HeaderControls({
      roomId,
      agentId,
    }: {
      roomId: string;
      agentId?: string;
    }) {
      const openDirectTeach = useRoomTeachTask(roomId, agentId);
      const agentMenuSections =
        agentId && openDirectTeach
          ? buildAgentIdentityMenuSections({
              onTeachTask: () => openDirectTeach("composer_menu"),
              roomName: "Current",
              t: translate,
            })
          : undefined;
      return (
        <>
          <RoomHeaderIdentityPill
            agentMenuSections={agentMenuSections}
            detailsOpen={false}
            headerPeer={
              agentId
                ? {
                    display_name: "Current",
                    id: agentId,
                    kind: "agent",
                    tenant_id: TENANT_ID,
                  }
                : undefined
            }
            members={[]}
            onOpenAgent={vi.fn()}
            onOpenSettings={vi.fn()}
            onTogglePanel={vi.fn()}
            roomName="Current"
          />
          <RoomHeaderMenu
            roomId={roomId}
            directAgentActorId={agentId}
            tenantId={TENANT_ID}
            name="Current"
          />
        </>
      );
    }
    function Header({ roomId, agentId }: { roomId: string; agentId?: string }) {
      const preferences = useInterfacePreferences("acc-1");
      const studio = useOptionalTeachTask()!;
      return (
        <InterfaceContext
          value={{
            ...preferences,
            simple: false,
            ComposerTools,
            Invitation: () => null,
            rooms,
            pending: 0,
            openSearch: vi.fn(),
            openActions: vi.fn(),
            openSettings: vi.fn(),
            createRoom: vi.fn(),
            direct: Boolean(agentId),
            inChat: true,
            busy: false,
          }}
        >
          <TeachTaskContext
            value={{
              ...studio,
              openStudio: (request) => {
                openStudio(request);
                studio.openStudio(request);
              },
            }}
          >
            <HeaderControls agentId={agentId} roomId={roomId} />
          </TeachTaskContext>
        </InterfaceContext>
      );
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (roomId: string, agentId?: string) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TeachTaskProvider
              accountId="acc-1"
              anotherMeActorId="actor-anotherme"
              anotherMeRoomId="room-dm"
              rooms={rooms}
              tenantId={TENANT_ID}
            >
              <Header roomId={roomId} agentId={agentId} />
            </TeachTaskProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(view("room-dm", "actor-anotherme"));
    for (const [roomId, agentId] of [
      ["room-dm", "actor-anotherme"],
      ["room-codex", "actor-codex"],
      ["room-group", undefined],
    ] as const) {
      rerender(view(roomId, agentId));
      if (agentId) {
        // Direct Agent rooms host "Show Assistant How" in the topbar identity capsule, not "...".
        fireEvent.click(
          screen.getByRole("button", { name: "More actions for Current" }),
        );
        expect(
          screen.queryByRole("menuitem", { name: /Show Assistant How/ }),
        ).toBeNull();
        fireEvent.keyDown(
          screen.getByRole("menu", { name: "More actions for Current" }),
          { key: "Escape" },
        );
        fireEvent.click(
          screen.getByTestId("room-header-identity-menu-trigger"),
        );
        fireEvent.click(
          screen.getByRole("menuitem", { name: /Show Assistant How/ }),
        );
      } else {
        fireEvent.click(
          screen.getByRole("button", { name: "More actions for Current" }),
        );
        fireEvent.click(
          screen.getByRole("menuitem", { name: "Show Assistant How" }),
        );
      }
      expect(openStudio).toHaveBeenLastCalledWith({
        entry: "composer_menu",
        roomId,
        ...(agentId ? { targetAgentActorId: agentId } : {}),
      });
      const studio = await screen.findByTestId("teach-task-studio");
      if (agentId !== "actor-anotherme") {
        fireEvent.click(within(studio).getByTestId("teach-task-start-button"));
        fireEvent.click(within(studio).getByTestId("teach-task-demo-export"));
        fireEvent.click(
          within(studio).getByTestId("teach-task-stop-generate-button"),
        );
        const target = await screen.findByLabelText("Save for Assistant");
        expect(target).toHaveAttribute("value", agentId ?? "");
        await waitFor(() => expect(target).toBeEnabled());
        if (agentId) {
          expect(target).toHaveTextContent("Codex");
          fireEvent.click(screen.getByTestId("teach-task-next-verify-button"));
          fireEvent.click(
            await screen.findByTestId("teach-task-dry-run-button"),
          );
          await waitFor(() =>
            expect(dryRun).toHaveBeenCalledWith(
              expect.objectContaining({
                roomId: "room-codex",
                draft: expect.objectContaining({
                  targetAgentActorId: "actor-codex",
                }),
              }),
            ),
          );
        } else {
          expect(target).not.toHaveTextContent(/Codex|Another Me/);
          expect(
            screen.getByTestId("teach-task-save-skill-button"),
          ).toBeDisabled();
        }
      }
      fireEvent(
        screen.getByRole("dialog"),
        new Event("cancel", { cancelable: true }),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("teach-task-studio")).toBeNull(),
      );
    }
    expect(
      runtime.server.requests.filter((request) => request.method === "POST"),
    ).toHaveLength(0);
  });

  it("exposes Show Assistant How in composer quick menu and isolated browser toolbar", async () => {
    const runtime = createTestTeamHubRuntime();
    setupTeamHubMocks(runtime);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function EntryHarness() {
      const preferences = useInterfacePreferences("acc-1");
      return (
        <InterfaceContext
          value={{
            ...preferences,
            ComposerTools,
            Invitation: () => null,
            rooms: sampleRooms(),
            pending: 0,
            openSearch: vi.fn(),
            openActions: vi.fn(),
            openSettings: vi.fn(),
            createRoom: vi.fn(),
            direct: true,
            inChat: true,
            busy: false,
          }}
        >
          <ComposerTools attach={vi.fn()} />
          <UrlPreviewPanel url="https://reports.example.com/weekly" />
        </InterfaceContext>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <TeachTaskProvider
              accountId="acc-1"
              activeRoomId="room-dm"
              anotherMeActorId="actor-anotherme"
              anotherMeRoomId="room-dm"
              rooms={sampleRooms()}
              tenantId={TENANT_ID}
            >
              <EntryHarness />
            </TeachTaskProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Composer `+` quick menu exposes "Show Assistant How"
    fireEvent.click(
      screen.getByRole("button", { name: "Add a file or use a tool" }),
    );
    expect(
      screen.getByRole("menuitem", { name: /Show Assistant How/ }),
    ).toBeVisible();

    // 2. Isolated browser toolbar exposes "Show Assistant How" and opens Studio with its URL
    const browserEntry = screen.getByTestId("teach-task-browser-entry");
    fireEvent.click(browserEntry);

    expect(await screen.findByTestId("teach-task-studio")).toBeVisible();
    expect(screen.getByTestId("teach-task-sandbox-url-input")).toHaveValue(
      "https://reports.example.com/weekly",
    );
  });

  it("completes the full Teach-a-Task loop from /automations: record with privacy mask -> 6-section Skill save + Vault Mirror -> safe dry run -> prefilled Automation", async () => {
    const runtime = createTestTeamHubRuntime();
    const { uploadedSkillMarkdowns, getVaultMirrorSyncCount } =
      setupTeamHubMocks(runtime);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
            <Routes>
              <Route
                element={
                  <TeachTaskProvider
                    accountId="acc-1"
                    activeRoomId="room-dm"
                    anotherMeActorId="actor-anotherme"
                    anotherMeRoomId="room-dm"
                    rooms={sampleRooms()}
                    tenantId={TENANT_ID}
                  >
                    <RoutinesPage />
                  </TeachTaskProvider>
                }
                path="/t/:tenantId/automations"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 3. Entry from /automations header
    const automationsEntry = await screen.findByTestId(
      "teach-task-automations-entry",
    );
    fireEvent.click(automationsEntry);

    const studio = await screen.findByTestId("teach-task-studio");
    expect(
      within(studio).getByTestId("teach-task-privacy-banner"),
    ).toHaveTextContent("Mic off");
    expect(
      within(studio).getByTestId("teach-task-privacy-banner"),
    ).toHaveTextContent("10 min max");

    // Stage 1: Start recording and interact with password, OTP, export, and submit
    fireEvent.click(screen.getByTestId("teach-task-start-button"));

    fireEvent.change(screen.getByTestId("teach-task-demo-password"), {
      target: { value: "UltraSecretPassword!88" },
    });
    fireEvent.change(screen.getByTestId("teach-task-demo-otp"), {
      target: { value: "592014" },
    });
    fireEvent.click(screen.getByTestId("teach-task-demo-export"));
    fireEvent.submit(
      screen.getByTestId("teach-task-demo-submit").closest("form")!,
    );

    const feed = screen.getByTestId("teach-task-recorded-feed");
    expect(feed).toHaveTextContent(TEACH_TASK_MASK_PLACEHOLDER);
    expect(feed.textContent).not.toContain("UltraSecretPassword!88");
    expect(feed.textContent).not.toContain("592014");
    expect(screen.getByTestId("teach-task-masked-count")).toHaveTextContent(
      "2 sensitive input(s) hidden",
    );

    // Stage 2: Stop & generate 6-section Skill Card
    fireEvent.click(screen.getByTestId("teach-task-stop-generate-button"));

    expect(await screen.findByTestId("teach-task-draft-editor")).toBeVisible();
    for (let i = 1; i <= 6; i += 1) {
      expect(screen.getByTestId(`teach-task-section-${i}`)).toBeVisible();
    }
    // External send, form submit, and payment redlines default checked ON.
    expect(
      screen.getByTestId("teach-task-redline-confirmExternalSend"),
    ).toBeChecked();
    expect(
      screen.getByTestId("teach-task-redline-confirmFormSubmit"),
    ).toBeChecked();
    expect(
      screen.getByTestId("teach-task-redline-confirmPayment"),
    ).toBeChecked();

    // Inspect generated SKILL.md preview before saving
    fireEvent.click(
      screen.getByRole("button", { name: "View Full Skill Document" }),
    );
    const mdPreview = screen.getByTestId("teach-task-markdown-preview");
    expect(mdPreview).toHaveTextContent(TEACH_TASK_MASK_PLACEHOLDER);
    expect(mdPreview).toHaveTextContent("## 1. Scenario & Preconditions");
    expect(mdPreview).toHaveTextContent("## 6. Approval Redlines");
    expect(mdPreview.textContent).not.toContain("UltraSecretPassword!88");
    expect(mdPreview.textContent).not.toContain("592014");

    // IME Enter during Chinese composition must NOT submit raw pinyin into draft items (#1529).
    const successInput = screen.getByPlaceholderText(
      "Example: Confirmation banner appears and file is saved",
    );
    fireEvent.change(successInput, { target: { value: "dian ji bao cun" } });
    fireEvent.keyDown(successInput, { isComposing: true, key: "Enter" });
    expect(successInput).toHaveValue("dian ji bao cun");

    // Save as personal Skill + mirror to Agent Vault (same-tick double-click locked by useRef, #1529)
    const saveSkillBtn = screen.getByTestId("teach-task-save-skill-button");
    fireEvent.click(saveSkillBtn);
    fireEvent.click(saveSkillBtn);
    await waitFor(() => {
      expect(
        screen.getByTestId("teach-task-saved-skill-status"),
      ).toHaveTextContent("Mirrored to Agent Vault");
    });
    expect(uploadedSkillMarkdowns).toHaveLength(1);
    expect(uploadedSkillMarkdowns[0]).toContain('name="package"');
    expect(getVaultMirrorSyncCount()).toBe(1);

    // Stage 3: Safe sample dry run -> promote to /automations (same-tick double-click locked, #1529)
    fireEvent.click(screen.getByTestId("teach-task-next-verify-button"));
    expect(await screen.findByTestId("teach-task-dry-run-panel")).toBeVisible();

    fireEvent.change(screen.getByTestId("teach-task-sample-input"), {
      target: { value: "Sample expense batch #DEMO-101" },
    });
    const dryRunBtn = screen.getByTestId("teach-task-dry-run-button");
    fireEvent.click(dryRunBtn);
    fireEvent.click(dryRunBtn);

    await waitFor(() => {
      expect(screen.getByTestId("teach-task-pass-count")).toHaveTextContent(
        "1 verified safe run(s)",
      );
    });
    expect(screen.getByTestId("teach-task-dry-run-history")).toHaveTextContent(
      "Safe dry run succeeded",
    );

    // Click "Turn into Scheduled / Event Automation" -> prefilled RoutineDialog opens on /automations
    fireEvent.click(screen.getByTestId("teach-task-promote-automation-button"));

    expect(
      await screen.findByTestId("routine-teach-task-prefill-banner"),
    ).toHaveTextContent("1 verified safe test run(s)");
  });
});
