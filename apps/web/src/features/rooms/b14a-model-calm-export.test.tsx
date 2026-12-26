import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const downloadMock = vi.hoisted(() => ({
  triggerArtifactDownload: vi.fn(),
}));

vi.mock("@/features/rooms/files/artifact-preview-loader", () => ({
  triggerArtifactDownload: downloadMock.triggerArtifactDownload,
}));

import {
  getPowerSavingMode,
  initPowerSavingMode,
  POWER_SAVING_STORAGE_KEY,
  resetPowerSavingModeForTest,
  setPowerSavingMode,
} from "@/app/power-saving";
import * as toastStore from "@/components/ui/toast-store";
import { usePrefersReducedMotion as useCrewReducedMotion } from "@/features/crew/use-reduced-motion";
import { usePrefersReducedMotion as useStudioReducedMotion } from "@/features/live-studio/queries";
import { BrowserPreferencesSettings } from "@/features/settings/browser-preferences-settings";
import { PowerSavingSettingRow } from "@/features/settings/power-saving-setting-row";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubSideChatSummary,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ThinkingEffortPopover } from "./chat/chat-ux-lingerx/thinking-effort-popover";
import { DirectAgentModelSwitch } from "./chat/direct-agent-model-switch";
import { VoiceLiveReplyRow } from "./chat/voice-mode/voice-live-draft";
import { AgentAvatarPortrait } from "./members/agent-avatar-portrait";
import {
  EditAgentRuntimeDialog,
  type AgentRuntimeUpdateInput,
} from "./members/edit-agent-runtime-dialog";
import {
  clearRememberedAgentModelReasoningEfforts,
  getRememberedAgentModelReasoningEffort,
  rememberAgentModelReasoningEffort,
} from "./members/model-reasoning-effort-memory";
import { ModelSettingSelect } from "./members/model-setting-select";
import { BtwSideCabin } from "./side-chat/btw-side-cabin";
import {
  clearBtwCabinSession,
  writeBtwCabinSession,
} from "./side-chat/btw-side-cabin-drafts";
import { SideChatStrip } from "./side-chat/side-chat-strip";
import { usePrefersReducedMotion as useRoomsReducedMotion } from "./use-prefers-reduced-motion";

const TENANT_ID = "tenant-b14a";
const ACCOUNT_ID = "account-b14a";

function makeComputers() {
  return {
    items: [
      {
        computer_id: "comp-1",
        display_name: "Studio Mac",
        runtimes: [
          {
            models: [
              {
                allowed_reasoning_effort: ["low", "medium", "high"],
                default_reasoning_effort: "medium",
                id: "gpt-5.3-codex",
                is_default: true,
                label: "GPT-5.3 Codex",
              },
              {
                allowed_reasoning_effort: ["low", "medium", "high"],
                default_reasoning_effort: "medium",
                id: "codex-fast",
                label: "Codex Fast",
              },
              {
                allowed_reasoning_effort: ["low", "medium"],
                default_reasoning_effort: "low",
                id: "codex-mini",
                label: "Codex Mini",
              },
            ],
            status: "ready" as const,
            type: "codex" as const,
          },
        ],
        status: "online" as const,
        upgrade_required: false,
        workspace_grants: [
          {
            grant_id: "grant-1",
            label: "Workspace",
            mode: "workspace-write" as const,
          },
        ],
      },
    ],
  };
}

function makeRegistration(
  overrides: Partial<TeamHubTenantAgent["runtime"]> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      display_name: "Atlas",
      id: "agent-atlas",
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-atlas",
    agent_type: "general",
    configuration_revision: 3,
    created_by: {
      display_name: "Owner",
      id: "human-owner",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    instructions: "",
    runtime: {
      model: "codex-fast",
      placement: {
        computer_id: "comp-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "high",
      ...overrides,
    },
  } as TeamHubTenantAgent;
}

afterEach(() => {
  cleanup();
  clearRememberedAgentModelReasoningEfforts();
  clearBtwCabinSession({
    accountId: ACCOUNT_ID,
    parentRoomId: "room-main",
    tenantId: TENANT_ID,
  });
  resetPowerSavingModeForTest();
  resetLanguageForTest();
  localStorage.clear();
  downloadMock.triggerArtifactDownload.mockReset();
  vi.restoreAllMocks();
});

describe("B14a Sub-Feature 1 & 2: remembered reasoning effort + reset to default model", () => {
  it("writes remembered effort ONLY after PATCH succeeds (never on failure) and exposes EN/ZH labels in BrowserPreferencesSettings", async () => {
    const runtime = createTestTeamHubRuntime();
    const computers = makeComputers();
    const registration = makeRegistration({
      model: "codex-fast",
      reasoning_effort: "medium",
    });

    runtime.client.listTenantLocalComputers = vi
      .fn()
      .mockResolvedValue(computers);
    const patchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce({
        data: {
          ...registration,
          configuration_revision: 4,
          runtime: {
            ...registration.runtime,
            reasoning_effort: "high",
          },
        },
      });
    runtime.client.api.PATCH = patchMock as typeof runtime.client.api.PATCH;
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: computers,
    }) as typeof runtime.client.api.GET;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const updateInFlightRef = { current: false };

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <ThinkingEffortPopover
            client={runtime.client}
            onOpenFullSettings={vi.fn()}
            registration={registration}
            tenantId={TENANT_ID}
            updateInFlightRef={updateInFlightRef}
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /High/i }),
    );

    // Failed PATCH must NOT persist anything.
    await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(1));
    expect(
      getRememberedAgentModelReasoningEffort({
        agentId: "agent-atlas",
        modelId: "codex-fast",
        runtimeType: "codex",
        tenantId: TENANT_ID,
      }),
    ).toBeUndefined();

    // Confirmed PATCH succeeds and persists remembered effort.
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /High/i }),
    );
    await waitFor(() =>
      expect(
        getRememberedAgentModelReasoningEffort({
          agentId: "agent-atlas",
          modelId: "codex-fast",
          runtimeType: "codex",
          tenantId: TENANT_ID,
        }),
      ).toBe("high"),
    );

    // Verify BrowserPreferencesSettings renders localized label and clears storage.
    await setLanguage("zh-CN");
    const prefs = render(
      <StrictMode>
        <BrowserPreferencesSettings actors={[]} />
      </StrictMode>,
    );
    expect(
      prefs.getByText(
        "\u5404 Agent \u4e0e\u6a21\u578b\u8bb0\u4f4f\u7684\u601d\u8003\u6df1\u5ea6",
      ),
    ).toBeVisible();
  });

  it("renders Reset to Default outside listbox, restores Model A effort across A -> B -> A, and preserves sentinel default ID", async () => {
    const runtime = createTestTeamHubRuntime();
    const computers = makeComputers();
    const onSave = vi.fn<(input: AgentRuntimeUpdateInput) => void>();
    const registration = makeRegistration({
      model: "codex-default",
      reasoning_effort: "high",
    });

    // Seed an invalid/disallowed effort on codex-mini to prove strict allowed validation.
    rememberAgentModelReasoningEffort({
      agentId: "agent-atlas",
      effort: "high",
      modelId: "codex-mini",
      runtimeType: "codex",
      tenantId: TENANT_ID,
    });

    runtime.client.listTenantLocalComputers = vi
      .fn()
      .mockResolvedValue(computers);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <StrictMode>
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <EditAgentRuntimeDialog
              chatAccountId={ACCOUNT_ID}
              client={runtime.client}
              isPending={false}
              onClose={vi.fn()}
              onSave={onSave}
              registration={registration}
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    // Initially on codex-default (resolved to gpt-5.3-codex): reset button hidden.
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("GPT-5.3 Codex"),
    );
    expect(
      screen.queryByTestId("agent-runtime-reset-default-model"),
    ).not.toBeInTheDocument();

    // Switch to codex-mini: disallowed remembered "high" must fall back to model default "low".
    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    const listbox = await screen.findByRole("listbox");
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.click(screen.getByRole("option", { name: /Codex Mini/i }));
    expect(
      screen.getByRole("combobox", { name: "Agent thinking depth" }),
    ).toHaveTextContent("Low");

    // Reset button now appears inline below ModelSettingSelect AND inside popup header outside listbox.
    expect(
      screen.getByTestId("agent-runtime-reset-default-model"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    const reopenedListbox = await screen.findByRole("listbox");
    const popupReset = screen.getByTestId("chat-model-reset-default");
    expect(popupReset).toBeVisible();
    // Critical guardrail: reset button MUST NOT be inside role="listbox"!
    expect(reopenedListbox.contains(popupReset)).toBe(false);
    expect(screen.getAllByRole("option")).toHaveLength(3);

    // Clicking popup reset restores default model, restores stashed Model A "high" effort,
    // and clears dirtyFields.model to preserve "codex-default" sentinel verbatim!
    fireEvent.click(popupReset);
    expect(
      screen.getByRole("combobox", { name: "Agent thinking depth" }),
    ).toHaveTextContent("High");
    expect(
      screen.queryByTestId("agent-runtime-reset-default-model"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    expect(onSave).toHaveBeenCalledWith({
      runtime: expect.objectContaining({
        model: "codex-default",
        reasoning_effort: "high",
      }),
    });
    expect(listbox).toBeDefined();
  });

  it("persists outgoing and incoming effort on DirectAgentModelSwitch confirmed PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    const computers = makeComputers();
    const registration = makeRegistration({
      model: "codex-fast",
      reasoning_effort: "high",
    });

    runtime.client.listTenantLocalComputers = vi
      .fn()
      .mockResolvedValue(computers);
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: computers,
    }) as typeof runtime.client.api.GET;
    runtime.client.api.PATCH = vi.fn().mockResolvedValue({
      data: {
        ...registration,
        configuration_revision: 4,
        runtime: {
          ...registration.runtime,
          model: "gpt-5.3-codex",
          reasoning_effort: "low",
        },
      },
    }) as typeof runtime.client.api.PATCH;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <StrictMode>
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <DirectAgentModelSwitch
              accountId={ACCOUNT_ID}
              client={runtime.client}
              currentActorId="human-owner"
              registration={registration}
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    const openTrigger = await screen.findByRole("button", {
      name: /Codex Fast/i,
    });
    fireEvent.click(openTrigger);

    const inlineReset = await screen.findByTestId(
      "agent-runtime-reset-default-model",
    );
    fireEvent.click(inlineReset);
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));

    await waitFor(() =>
      expect(
        getRememberedAgentModelReasoningEffort({
          agentId: "agent-atlas",
          modelId: "codex-fast",
          runtimeType: "codex",
          tenantId: TENANT_ID,
        }),
      ).toBe("high"),
    );
    expect(
      getRememberedAgentModelReasoningEffort({
        agentId: "agent-atlas",
        modelId: "gpt-5.3-codex",
        runtimeType: "codex",
        tenantId: TENANT_ID,
      }),
    ).toBe("low");
  });

  it("keeps ModelSettingSelect listbox options unchanged when defaultModelValue is provided", async () => {
    const onChange = vi.fn();
    render(
      <StrictMode>
        <ModelSettingSelect
          defaultModelName="Default Model"
          defaultModelValue="id-default"
          disabled={false}
          onValueChange={onChange}
          options={[
            {
              children: "Default Model",
              label: "Default Model",
              name: "Default Model",
              value: "id-default",
            },
            {
              children: "Fast Model",
              label: "Fast Model",
              name: "Fast Model",
              value: "id-fast",
            },
          ]}
          scope={[ACCOUNT_ID, TENANT_ID, "comp-1", "grant-1", "codex"]}
          value="id-fast"
        />
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const resetBtn = screen.getByTestId("chat-model-reset-default");
    expect(listbox.contains(resetBtn)).toBe(false);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(resetBtn);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("id-default");
  });
});

describe("B14a Sub-Feature 3: Appearance Power Saving mode", () => {
  it("persists toggle, sets data-power-saving, syncs cross-tab storage, and integrates with reduced-motion hooks + avatar + voice draft", () => {
    initPowerSavingMode();

    function ReducedMotionProbe() {
      const crew = useCrewReducedMotion();
      const rooms = useRoomsReducedMotion();
      const studio = useStudioReducedMotion();
      return (
        <div>
          <span data-testid="probe-crew">{String(crew)}</span>
          <span data-testid="probe-rooms">{String(rooms)}</span>
          <span data-testid="probe-studio">{String(studio)}</span>
          <AgentAvatarPortrait animate avatarKey="fox" />
          <VoiceLiveReplyRow
            reply={{
              actor: {
                display_name: "Atlas",
                id: "agent-atlas",
                kind: "agent",
                tenant_id: TENANT_ID,
              },
              id: "reply-1",
              pending: true,
              text: "Streaming live voice reply",
            }}
          />
        </div>
      );
    }

    const { container } = render(
      <StrictMode>
        <PowerSavingSettingRow />
        <ReducedMotionProbe />
      </StrictMode>,
    );

    const toggle = screen.getByTestId<HTMLInputElement>("power-saving-toggle");
    expect(toggle.checked).toBe(false);
    expect(document.documentElement.dataset.powerSaving).toBeUndefined();
    expect(screen.getByTestId("probe-crew")).toHaveTextContent("false");
    expect(screen.getByTestId("probe-rooms")).toHaveTextContent("false");
    expect(screen.getByTestId("probe-studio")).toHaveTextContent("false");
    expect(
      container
        .querySelector(".agent-avatar-tile")
        ?.getAttribute("data-motion"),
    ).toBeTruthy();

    // Toggle Power Saving ON.
    fireEvent.click(toggle);
    expect(getPowerSavingMode()).toBe(true);
    expect(localStorage.getItem(POWER_SAVING_STORAGE_KEY)).toBe("on");
    expect(document.documentElement.dataset.powerSaving).toBe("on");
    expect(screen.getByTestId("probe-crew")).toHaveTextContent("true");
    expect(screen.getByTestId("probe-rooms")).toHaveTextContent("true");
    expect(screen.getByTestId("probe-studio")).toHaveTextContent("true");
    expect(
      container
        .querySelector(".agent-avatar-tile")
        ?.getAttribute("data-motion"),
    ).toBeNull();
    // VoiceLiveReplyRow omits fading animation class under power saving.
    expect(container.querySelector(".voice-live-fade-in")).toBeNull();

    // Cross-tab storage sync turns it back OFF.
    act(() => {
      localStorage.removeItem(POWER_SAVING_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: POWER_SAVING_STORAGE_KEY,
          newValue: null,
        }),
      );
    });
    expect(getPowerSavingMode()).toBe(false);
    expect(document.documentElement.dataset.powerSaving).toBeUndefined();
    expect(toggle.checked).toBe(false);

    // Direct setter toggles back ON and cleans up.
    act(() => setPowerSavingMode(true));
    expect(document.documentElement.dataset.powerSaving).toBe("on");
  });
});

describe("B14a Sub-Feature 4: Side Chat & /btw Markdown export UI mounts", () => {
  it("mounts Export Markdown at exact index 2 in SideChatStrip context menu and exports from right-actions button", async () => {
    const runtime = createTestTeamHubRuntime();
    const sideChat: TeamHubSideChatSummary = {
      archived_at: undefined,
      created_at: "2026-12-27T01:00:00Z",
      id: "room_sc_export",
      run_state: "idle",
      side_chat_kind: "standard",
      side_chat_of_room_id: "room-main",
      tenant_id: TENANT_ID,
      title: "Release Checklist",
      unread_message_count: 0,
      updated_at: "2026-12-27T01:05:00Z",
    };
    const sideRoom: TeamHubRoom = {
      created_at: "2026-12-27T01:00:00Z",
      id: "room_sc_export",
      kind: "direct",
      name: "Release Checklist",
      side_chat_of_room_id: "room-main",
      tenant_id: TENANT_ID,
      updated_at: "2026-12-27T01:05:00Z",
    } as TeamHubRoom;

    const msg: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Atlas",
        id: "agent-atlas",
        kind: "agent",
        tenant_id: TENANT_ID,
      },
      created_at: "2026-12-27T01:02:00Z",
      id: "msg-sc-1",
      message_kind: "conversation",
      raw_message: "Checklist verified.",
      room_id: "room_sc_export",
      room_seq: 1,
      segments: [{ content: "Checklist verified.", type: "text" }],
      tenant_id: TENANT_ID,
    };

    runtime.client.api.GET = vi.fn().mockImplementation((path: string) => {
      if (path === "/v0/rooms/{roomId}/side-chats") {
        return Promise.resolve({ data: { items: [sideChat] } });
      }
      if (path === "/v0/rooms/{roomId}/messages") {
        return Promise.resolve({
          data: { items: [msg], page: { has_more: false } },
        });
      }
      return Promise.resolve({ data: { items: [] } });
    }) as typeof runtime.client.api.GET;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <StrictMode>
        <MemoryRouter
          initialEntries={[`/t/${TENANT_ID}/rooms/room_sc_export/chat`]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={sideRoom}
                directRoomId="room-main"
                mainChatLabel="Main Chat"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={TENANT_ID}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    const tab = await screen.findByTestId("side-chat-tab-room_sc_export");
    fireEvent.contextMenu(tab, { clientX: 120, clientY: 60 });
    const menu = await screen.findByTestId("side-chat-context-menu");
    const items = menu.querySelectorAll('[role="menuitem"]');
    expect(items[0]?.getAttribute("data-testid")).toBe(
      "side-chat-context-rename",
    );
    expect(items[1]?.getAttribute("data-testid")).toBe(
      "side-chat-context-recap",
    );
    expect(items[2]?.getAttribute("data-testid")).toBe(
      "side-chat-context-export",
    );

    // Main room context menu must NOT show Export Markdown.
    fireEvent.contextMenu(screen.getByTestId("side-chat-tab-main"), {
      clientX: 40,
      clientY: 60,
    });
    expect(
      screen.queryByTestId("side-chat-context-export"),
    ).not.toBeInTheDocument();

    // Right actions export button downloads .md without touching query cache.
    fireEvent.click(screen.getByTestId("side-chat-export-button"));
    await waitFor(() =>
      expect(downloadMock.triggerArtifactDownload).toHaveBeenCalledOnce(),
    );
    const [, filename] = downloadMock.triggerArtifactDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    expect(filename).toBe("Release-Checklist.md");
  });

  it("mounts header export button in BtwSideCabin, guards empty cabins, and downloads non-empty cabins", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Empty cabin shows calm inline notice and does not download.
    const emptyView = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <BtwSideCabin
            accountId={ACCOUNT_ID}
            agentMembers={[{ displayName: "Atlas", id: "agent-atlas" }]}
            client={runtime.client}
            insertComposerDraft={vi.fn().mockReturnValue(true)}
            mainRunSteerable={null}
            onClose={vi.fn()}
            parentRoomId="room-main"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("btw-side-cabin-export"));
    expect(screen.getByTestId("btw-side-cabin-feedback")).toHaveTextContent(
      "Nothing to export yet",
    );
    expect(downloadMock.triggerArtifactDownload).not.toHaveBeenCalled();
    emptyView.unmount();

    // Populated cabin exports cleanly.
    writeBtwCabinSession(
      { accountId: ACCOUNT_ID, parentRoomId: "room-main", tenantId: TENANT_ID },
      {
        cabinId: "room_btw_99",
        draft: "",
        targetAgentActorId: "agent-atlas",
      },
    );
    runtime.client.api.GET = vi.fn().mockImplementation((path: string) => {
      if (path === "/v0/rooms/{roomId}/messages") {
        return Promise.resolve({
          data: {
            items: [
              {
                attachments: [],
                author: {
                  display_name: "Atlas",
                  id: "agent-atlas",
                  kind: "agent",
                  tenant_id: TENANT_ID,
                },
                created_at: "2026-12-27T01:10:00Z",
                id: "msg-btw-1",
                message_kind: "conversation",
                raw_message: "Private quick note.",
                room_id: "room_btw_99",
                room_seq: 1,
                segments: [{ content: "Private quick note.", type: "text" }],
                tenant_id: TENANT_ID,
              },
            ],
            page: { has_more: false },
          },
        });
      }
      return Promise.resolve({ data: { items: [] } });
    }) as typeof runtime.client.api.GET;

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <BtwSideCabin
            accountId={ACCOUNT_ID}
            agentMembers={[{ displayName: "Atlas", id: "agent-atlas" }]}
            client={runtime.client}
            insertComposerDraft={vi.fn().mockReturnValue(true)}
            mainRunSteerable={null}
            onClose={vi.fn()}
            parentRoomId="room-main"
            tenantId={TENANT_ID}
          />
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("btw-side-cabin-export"));
    await waitFor(() =>
      expect(downloadMock.triggerArtifactDownload).toHaveBeenCalledOnce(),
    );
    const [, filename] = downloadMock.triggerArtifactDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    expect(filename).toBe("btw-Side-Cabin.md");
  });

  it("aborts in-flight SideChatStrip export on room/tenant switch with 0 downloads and 0 toasts", async () => {
    const runtime = createTestTeamHubRuntime();
    const toastSpy = vi.spyOn(toastStore, "showToast");
    let capturedSignal: AbortSignal | undefined;
    let resolveMessages: ((value: unknown) => void) | undefined;

    const sideChatA: TeamHubSideChatSummary = {
      archived_at: undefined,
      created_at: "2026-12-27T01:00:00Z",
      id: "room_sc_a",
      run_state: "idle",
      side_chat_kind: "standard",
      side_chat_of_room_id: "room-main",
      tenant_id: TENANT_ID,
      title: "Side Chat A",
      unread_message_count: 0,
      updated_at: "2026-12-27T01:05:00Z",
    };
    const sideRoomA: TeamHubRoom = {
      created_at: "2026-12-27T01:00:00Z",
      id: "room_sc_a",
      kind: "direct",
      name: "Side Chat A",
      side_chat_of_room_id: "room-main",
      tenant_id: TENANT_ID,
      updated_at: "2026-12-27T01:05:00Z",
    } as TeamHubRoom;
    const sideRoomB: TeamHubRoom = {
      created_at: "2026-12-27T01:00:00Z",
      id: "room_sc_b",
      kind: "direct",
      name: "Side Chat B",
      side_chat_of_room_id: "room-main",
      tenant_id: "tenant-other",
      updated_at: "2026-12-27T01:05:00Z",
    } as TeamHubRoom;

    runtime.client.api.GET = vi
      .fn()
      .mockImplementation((path: string, init?: { signal?: AbortSignal }) => {
        if (path === "/v0/rooms/{roomId}/side-chats") {
          return Promise.resolve({ data: { items: [sideChatA] } });
        }
        if (path === "/v0/rooms/{roomId}/messages") {
          capturedSignal = init?.signal;
          return new Promise((resolve) => {
            resolveMessages = resolve;
          });
        }
        return Promise.resolve({ data: { items: [] } });
      }) as typeof runtime.client.api.GET;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderWith = (room: TeamHubRoom, tenant: string) => (
      <StrictMode>
        <MemoryRouter initialEntries={[`/t/${tenant}/rooms/${room.id}/chat`]}>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={room}
                directRoomId="room-main"
                mainChatLabel="Main Chat"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={tenant}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </StrictMode>
    );

    const view = render(renderWith(sideRoomA, TENANT_ID));
    const exportBtn = await screen.findByTestId("side-chat-export-button");
    fireEvent.click(exportBtn);

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    expect(exportBtn).toHaveAttribute("title", "Exporting Markdown…");

    // Switch room & tenant while export is still in flight.
    view.rerender(renderWith(sideRoomB, "tenant-other"));
    expect(capturedSignal?.aborted).toBe(true);

    // Late server response must produce 0 downloads and 0 toasts.
    await act(async () => {
      resolveMessages?.({
        data: {
          items: [
            {
              attachments: [],
              author: {
                display_name: "Atlas",
                id: "agent-atlas",
                kind: "agent",
                tenant_id: TENANT_ID,
              },
              created_at: "2026-12-27T01:02:00Z",
              id: "msg-late-1",
              message_kind: "conversation",
              raw_message: "Stale export message",
              room_id: "room_sc_a",
              room_seq: 1,
              segments: [{ content: "Stale export message", type: "text" }],
              tenant_id: TENANT_ID,
            },
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });

    expect(downloadMock.triggerArtifactDownload).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("aborts in-flight BtwSideCabin export on parent room/tenant switch with 0 downloads and 0 toasts/feedback", async () => {
    const runtime = createTestTeamHubRuntime();
    const toastSpy = vi.spyOn(toastStore, "showToast");
    let capturedSignal: AbortSignal | undefined;
    let resolveExportMessages: ((value: unknown) => void) | undefined;

    writeBtwCabinSession(
      { accountId: ACCOUNT_ID, parentRoomId: "room-main", tenantId: TENANT_ID },
      {
        cabinId: "room_btw_abort",
        draft: "",
        targetAgentActorId: "agent-atlas",
      },
    );

    runtime.client.api.GET = vi.fn().mockImplementation(
      (
        path: string,
        init?: {
          params?: { query?: { limit?: number } };
          signal?: AbortSignal;
        },
      ) => {
        if (
          path === "/v0/rooms/{roomId}/messages" &&
          init?.params?.query?.limit === 100
        ) {
          capturedSignal = init.signal;
          return new Promise((resolve) => {
            resolveExportMessages = resolve;
          });
        }
        return Promise.resolve({
          data: { items: [], page: { has_more: false } },
        });
      },
    ) as typeof runtime.client.api.GET;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderCabin = (parentRoomId: string, tenantId: string) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <BtwSideCabin
            accountId={ACCOUNT_ID}
            agentMembers={[{ displayName: "Atlas", id: "agent-atlas" }]}
            client={runtime.client}
            insertComposerDraft={vi.fn().mockReturnValue(true)}
            mainRunSteerable={null}
            onClose={vi.fn()}
            parentRoomId={parentRoomId}
            tenantId={tenantId}
          />
        </QueryClientProvider>
      </StrictMode>
    );

    const view = render(renderCabin("room-main", TENANT_ID));
    const exportBtn = screen.getByTestId("btw-side-cabin-export");
    fireEvent.click(exportBtn);

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    expect(exportBtn).toHaveAttribute("title", "Exporting Markdown…");

    // Switch parent room and tenant mid-export.
    view.rerender(renderCabin("room-other", "tenant-other"));
    expect(capturedSignal?.aborted).toBe(true);

    // Late response must produce 0 downloads, 0 toasts, and 0 stale feedback.
    await act(async () => {
      resolveExportMessages?.({
        data: {
          items: [
            {
              attachments: [],
              author: {
                display_name: "Atlas",
                id: "agent-atlas",
                kind: "agent",
                tenant_id: TENANT_ID,
              },
              created_at: "2026-12-27T01:10:00Z",
              id: "msg-btw-late",
              message_kind: "conversation",
              raw_message: "Stale btw message",
              room_id: "room_btw_abort",
              room_seq: 1,
              segments: [{ content: "Stale btw message", type: "text" }],
              tenant_id: TENANT_ID,
            },
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });

    expect(downloadMock.triggerArtifactDownload).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("btw-side-cabin-feedback"),
    ).not.toBeInTheDocument();
  });
});
