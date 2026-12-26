// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  collectVoiceElements,
  offeredVoiceElement,
  voiceRiskyTarget,
} from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhA11yShard from "@/i18n/locales/lingerx/automations-a11y-labels-lingerx.zh-CN.json";
import zhDiagShard from "@/i18n/locales/lingerx/automation-source-diagnostics.zh-CN.json";
import zhBase from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { automationsA11yLabelsMessages as a11y } from "./automations-a11y-labels.messages";
import { automationSourceDiagnosticsMessages as dm } from "./automation-source-diagnostics.messages";
import { RoutineListRow } from "./routine-list-row";
import { RoutineSourceDiagnosticAlert } from "./routine-source-diagnostic-alert";
import { routinesHubMessages as m } from "./routines-page.messages";
import { RoutinesPage } from "./routines-page";
import { routinesMessages as rm } from "./routines-shared";

const TENANT_ID = "tenant-a11y";
const NOW = "2026-12-25T16:00:00Z";

const zhA11y = zhA11yShard.automationsA11yLabels;
const zhDiag = zhDiagShard.automationSourceDiagnostics;

const LOCALE_EXPECTATIONS = [
  {
    language: "en" as const,
    newAgentLabel: "New Agent",
    wechatLabel: "WeChat",
    plainWechatRoomName: "WeChat",
    wechatChannelDisambiguated: "WeChat (Channel)",
    wechatRoomDisambiguated: "WeChat (Room)",
    newAgentFirst: "New Agent #1",
    newAgentSecond: "New Agent #2",
    filterToolbarLabel: a11y.filterToolbarLabel.source,
    filterStatusLabel: m.filterStatusLabel.source,
    filterTargetLabel: m.filterTargetLabel.source,
    openChatVisible: m.groupOpenRoom.source,
    addRoutineVisible: m.groupAddRoutine.source,
    openRoomFor: (target: string) =>
      a11y.groupOpenRoomInTarget.source.replace("{target}", target),
    addRoutineFor: (target: string) =>
      a11y.groupAddRoutineInTarget.source.replace("{target}", target),
    showDetailsVisible: dm.showDetails.source,
    hideDetailsVisible: dm.hideDetails.source,
    reconnectVisible: rm.sourceReconnectAction.source,
    showDetailsFor: (target: string) =>
      a11y.showSourceDetailsForTarget.source.replace("{target}", target),
    hideDetailsFor: (target: string) =>
      a11y.hideSourceDetailsForTarget.source.replace("{target}", target),
    reconnectFor: (target: string) =>
      a11y.reconnectSourceForTarget.source.replace("{target}", target),
    untitledAutomation: m.untitledAutomation.source,
  },
  {
    language: "zh-CN" as const,
    newAgentLabel: "\u65b0 Agent",
    wechatLabel: "\u5fae\u4fe1",
    plainWechatRoomName: "\u5fae\u4fe1",
    wechatChannelDisambiguated: "\u5fae\u4fe1\uff08\u6e20\u9053\uff09",
    wechatRoomDisambiguated: "\u5fae\u4fe1\uff08\u5bf9\u8bdd\uff09",
    newAgentFirst: "\u65b0 Agent #1",
    newAgentSecond: "\u65b0 Agent #2",
    filterToolbarLabel: zhA11y.filterToolbarLabel,
    filterStatusLabel: zhBase.routinesHub.filterStatusLabel,
    filterTargetLabel: zhBase.routinesHub.filterTargetLabel,
    openChatVisible: zhBase.routinesHub.groupOpenRoom,
    addRoutineVisible: zhBase.routinesHub.groupAddRoutine,
    openRoomFor: (target: string) =>
      zhA11y.groupOpenRoomInTarget.replace("{target}", target),
    addRoutineFor: (target: string) =>
      zhA11y.groupAddRoutineInTarget.replace("{target}", target),
    showDetailsVisible: zhDiag.showDetails,
    hideDetailsVisible: zhDiag.hideDetails,
    reconnectVisible: zhBase.routines.sourceReconnectAction,
    showDetailsFor: (target: string) =>
      zhA11y.showSourceDetailsForTarget.replace("{target}", target),
    hideDetailsFor: (target: string) =>
      zhA11y.hideSourceDetailsForTarget.replace("{target}", target),
    reconnectFor: (target: string) =>
      zhA11y.reconnectSourceForTarget.replace("{target}", target),
    untitledAutomation: zhBase.routinesHub.untitledAutomation,
  },
] as const;

function buildRooms(): TeamHubRoomListItem[] {
  const human = {
    id: "actor-human",
    tenant_id: TENANT_ID,
    kind: "human" as const,
    display_name: "Owner",
  };
  return [
    {
      id: "room-new-agent",
      tenant_id: TENANT_ID,
      name: "Direct",
      description: "",
      kind: "direct",
      direct_peer: {
        id: "actor-new-agent",
        tenant_id: TENANT_ID,
        kind: "agent",
        display_name: "New Agent",
      },
      direct_peer_active: true,
      created_by: human,
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: NOW,
    },
    {
      id: "room-wechat",
      tenant_id: TENANT_ID,
      name: "WeChat",
      channel: "wechat",
      description: "",
      kind: "room",
      created_by: human,
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: NOW,
    },
    {
      id: "room-release-ops",
      tenant_id: TENANT_ID,
      name: "Release Ops",
      description: "Release coordination",
      kind: "room",
      created_by: human,
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: NOW,
    },
  ];
}

function buildRoutines(): TeamHubRoutine[] {
  return [
    {
      id: "rt-agent-brief",
      room_id: "room-new-agent",
      created_by_actor_id: "actor-human",
      mention_actor_id: "actor-new-agent",
      name: "Morning Standup Digest",
      instruction: "Summarize open milestones",
      cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      last_fire_status: "fired",
      last_fire_at: "2026-12-25T09:00:00Z",
      enabled: true,
      revision: 1,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: NOW,
    },
    {
      id: "rt-wechat-digest",
      room_id: "room-wechat",
      created_by_actor_id: "actor-human",
      name: "Daily Highlights",
      instruction: "Collect key updates",
      cadence: { kind: "daily", timezone: "UTC", hour: 20, minute: 0 },
      last_fire_status: "fired",
      last_fire_at: "2026-12-24T20:00:00Z",
      enabled: true,
      revision: 1,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: NOW,
    },
    {
      id: "rt-gh-auth",
      room_id: "room-release-ops",
      created_by_actor_id: "actor-human",
      name: "GitHub PR Watch",
      instruction: "Check open pull requests",
      cadence: {
        kind: "every_n_minutes",
        interval_minutes: 30,
        timezone: "UTC",
      },
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-25T15:10:00Z",
      last_fire_detail: 'source "GitHub" failed: HTTP 401 Unauthorized',
      enabled: true,
      revision: 2,
      created_at: "2026-12-03T00:00:00Z",
      updated_at: NOW,
    },
    {
      id: "rt-gh-ci",
      room_id: "room-release-ops",
      created_by_actor_id: "actor-human",
      name: "GitHub CI Status Sync",
      instruction: "Sync nightly CI checks",
      cadence: {
        kind: "every_n_minutes",
        interval_minutes: 20,
        timezone: "UTC",
      },
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-25T15:20:00Z",
      last_fire_detail:
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
      enabled: true,
      revision: 3,
      created_at: "2026-12-04T00:00:00Z",
      updated_at: NOW,
    },
  ];
}

function renderRoutinesPage(
  rooms: TeamHubRoomListItem[] = buildRooms(),
  routines: TeamHubRoutine[] = buildRoutines(),
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: routines,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: rooms,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [],
      page: { has_more: false },
    }));

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[`/t/${TENANT_ID}/automations`]}>
          <Routes>
            <Route element={<RoutinesPage />} path="/t/:tenantId/automations" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  clearToasts();
  resetLanguageForTest();
});

describe.each(LOCALE_EXPECTATIONS)(
  "Global Automations a11y labels in $language (#2227)",
  (expected) => {
    it("gives each group header Open chat link a unique localized target name and avoids raw default English names", async () => {
      await setLanguage(expected.language);
      renderRoutinesPage();

      await screen.findByTestId("routines-grouped-view");

      const expectedTargets = [
        {
          testId: "routines-group-room-new-agent",
          name: expected.newAgentLabel,
        },
        { testId: "routines-group-room-wechat", name: expected.wechatLabel },
        { testId: "routines-group-room-release-ops", name: "Release Ops" },
      ];

      const seenLinkNames = new Set<string>();
      for (const { testId, name } of expectedTargets) {
        const groupSection = screen.getByTestId(testId);
        expect(groupSection).toHaveAttribute("aria-label", name);
        expect(
          within(groupSection).getByRole("heading", { level: 2, name }),
        ).toBeVisible();
        const addButton = within(groupSection).getByRole("button", {
          name: expected.addRoutineFor(name),
        });
        expect(addButton).toBeVisible();
        expect(addButton.textContent?.trim()).toBe(expected.addRoutineVisible);
        // WCAG 2.5.3 Label in Name: accessible name begins with continuous visible label.
        expect(
          addButton
            .getAttribute("aria-label")
            ?.startsWith(expected.addRoutineVisible),
        ).toBe(true);

        const openLink = within(groupSection).getByRole("link", {
          name: expected.openRoomFor(name),
        });
        expect(openLink).toBeVisible();
        expect(openLink.textContent?.trim()).toBe(expected.openChatVisible);
        expect(
          openLink
            .getAttribute("aria-label")
            ?.startsWith(expected.openChatVisible),
        ).toBe(true);
        seenLinkNames.add(openLink.getAttribute("aria-label") ?? "");
      }
      expect(seenLinkNames.size).toBe(expectedTargets.length);

      const newAgentGroup = screen.getByTestId("routines-group-room-new-agent");
      expect(
        within(newAgentGroup).getByRole("img", {
          name: new RegExp(expected.newAgentLabel),
        }),
      ).toBeVisible();
      if (expected.language === "zh-CN") {
        expect(newAgentGroup.textContent).not.toContain("New Agent");
        expect(
          screen.getByTestId("routines-group-room-wechat").textContent,
        ).not.toContain("WeChat");
      }

      // Switching to Next run view also displays localized room badges.
      fireEvent.click(screen.getByTestId("routines-view-upcoming"));
      const upcomingView = await screen.findByTestId("routines-upcoming-view");
      expect(
        within(upcomingView).getByText(expected.newAgentLabel),
      ).toBeVisible();
      expect(
        within(upcomingView).getByText(expected.wechatLabel),
      ).toBeVisible();
    });

    it("separates the outer filter toolbar accessible name from the inner status filter group", async () => {
      await setLanguage(expected.language);
      renderRoutinesPage();

      await screen.findByTestId("routines-grouped-view");

      expect(expected.filterToolbarLabel).not.toBe(expected.filterStatusLabel);

      const outerToolbar = screen.getByRole("region", {
        name: expected.filterToolbarLabel,
      });
      expect(outerToolbar).toBeVisible();

      const statusGroup = within(outerToolbar).getByRole("group", {
        name: expected.filterStatusLabel,
      });
      expect(statusGroup).toBeVisible();
      expect(
        screen.queryAllByLabelText(expected.filterStatusLabel),
      ).toHaveLength(1);
      expect(
        screen.queryAllByLabelText(expected.filterToolbarLabel),
      ).toHaveLength(1);
    });

    it("names each source-disconnect diagnostic toggle and reconnect link with its automation target", async () => {
      await setLanguage(expected.language);
      renderRoutinesPage();

      await screen.findByTestId("global-routine-missing-source-rt-gh-auth");
      await screen.findByTestId("global-routine-missing-source-rt-gh-ci");

      const authShowButton = screen.getByRole("button", {
        name: expected.showDetailsFor("GitHub PR Watch"),
      });
      const ciShowButton = screen.getByRole("button", {
        name: expected.showDetailsFor("GitHub CI Status Sync"),
      });
      expect(authShowButton.textContent?.trim()).toBe(
        expected.showDetailsVisible,
      );
      expect(
        authShowButton
          .getAttribute("aria-label")
          ?.startsWith(expected.showDetailsVisible),
      ).toBe(true);
      expect(ciShowButton.textContent?.trim()).toBe(
        expected.showDetailsVisible,
      );

      const authReconnect = screen.getByRole("link", {
        name: expected.reconnectFor("GitHub PR Watch"),
      });
      const ciReconnect = screen.getByRole("link", {
        name: expected.reconnectFor("GitHub CI Status Sync"),
      });
      expect(authReconnect.textContent?.trim()).toBe(expected.reconnectVisible);
      expect(
        authReconnect
          .getAttribute("aria-label")
          ?.startsWith(expected.reconnectVisible),
      ).toBe(true);
      expect(ciReconnect.textContent?.trim()).toBe(expected.reconnectVisible);

      // Expanding one alert updates its accessible name to the Hide details target label
      // while leaving the sibling alert's Show details target label untouched.
      fireEvent.click(authShowButton);
      const authHideButton = screen.getByRole("button", {
        name: expected.hideDetailsFor("GitHub PR Watch"),
      });
      expect(authHideButton.textContent?.trim()).toBe(
        expected.hideDetailsVisible,
      );
      expect(
        authHideButton
          .getAttribute("aria-label")
          ?.startsWith(expected.hideDetailsVisible),
      ).toBe(true);
      expect(
        screen.getByRole("button", {
          name: expected.showDetailsFor("GitHub CI Status Sync"),
        }),
      ).toBeVisible();
    });

    it("falls back gracefully when RoutineSourceDiagnosticAlert receives an empty or missing routineName", async () => {
      await setLanguage(expected.language);

      for (const routineName of [undefined, "", "   "]) {
        cleanup();
        render(
          <MemoryRouter>
            <RoutineSourceDiagnosticAlert
              appsSettingsHref={`/t/${TENANT_ID}/settings/apps`}
              diagnostic={{
                kind: "auth_credential",
                sourceName: "GitHub",
                sanitizedDetail: "HTTP 401 Unauthorized",
              }}
              routineId="rt-empty-name"
              routineName={routineName}
            />
          </MemoryRouter>,
        );

        const toggle = screen.getByRole("button", {
          name: expected.showDetailsVisible,
        });
        expect(toggle).not.toHaveAttribute("aria-label");
        expect(toggle.textContent?.trim()).toBe(expected.showDetailsVisible);

        fireEvent.click(toggle);
        const collapse = screen.getByRole("button", {
          name: expected.hideDetailsVisible,
        });
        expect(collapse).not.toHaveAttribute("aria-label");

        const reconnect = screen.getByRole("link", {
          name: expected.reconnectVisible,
        });
        expect(reconnect).not.toHaveAttribute("aria-label");
        expect(reconnect.textContent).not.toContain("undefined");
      }
    });

    it("passes a localized untitled fallback from RoutineListRow to RoutineSourceDiagnosticAlert when routine.name is blank", async () => {
      await setLanguage(expected.language);
      render(
        <MemoryRouter>
          <RoutineListRow
            context={{
              roomId: "room-release-ops",
              roomName: "Release Ops",
              isArchived: false,
              isDirect: false,
            }}
            deleting={false}
            nowMs={Date.parse(NOW)}
            onDelete={vi.fn()}
            onEdit={vi.fn()}
            onOpenHistory={vi.fn()}
            onRunNow={vi.fn()}
            onToggle={vi.fn()}
            routine={{
              id: "rt-unnamed",
              room_id: "room-release-ops",
              created_by_actor_id: "actor-human",
              name: "   ",
              instruction: "Check private repo tokens",
              cadence: { kind: "daily", hour: 8, minute: 0, timezone: "UTC" },
              last_fire_status: "failed_missing_source",
              last_fire_at: "2026-12-25T08:00:00Z",
              last_fire_detail: 'source "GitHub" failed: HTTP 401 Unauthorized',
              enabled: true,
              revision: 1,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: NOW,
            }}
            running={false}
            showRoomBadge={false}
            tenantId={TENANT_ID}
            toggling={false}
          />
        </MemoryRouter>,
      );

      expect(
        screen.getByRole("button", {
          name: expected.showDetailsFor(expected.untitledAutomation),
        }),
      ).toBeVisible();
      expect(
        screen.getByRole("link", {
          name: expected.reconnectFor(expected.untitledAutomation),
        }),
      ).toBeVisible();
    });

    it("falls back to bare Open chat and Add automation labels without trailing separators when a group target name is blank", async () => {
      await setLanguage(expected.language);
      const rooms = buildRooms();
      const blankRoom: TeamHubRoomListItem = {
        ...rooms[2]!,
        id: "   ",
        name: "   ",
      };
      const blankRoutine: TeamHubRoutine = {
        ...buildRoutines()[0]!,
        id: "rt-blank-room",
        room_id: "   ",
        name: "Orphan Automation",
      };

      renderRoutinesPage([blankRoom], [blankRoutine]);
      const groupedView = await screen.findByTestId("routines-grouped-view");
      const groupSection = groupedView.querySelector("section");
      expect(groupSection).not.toBeNull();
      expect(groupSection!).not.toHaveAttribute("aria-label");

      const openLink = within(groupSection!).getByRole("link", {
        name: expected.openChatVisible,
      });
      expect(openLink).not.toHaveAttribute("aria-label");

      const addButton = within(groupSection!).getByRole("button", {
        name: expected.addRoutineVisible,
      });
      expect(addButton).not.toHaveAttribute("aria-label");
    });

    it("disambiguates colliding localized targets (WeChat channel vs plain Room, dual New Agents) stably across filter changes", async () => {
      await setLanguage(expected.language);
      const baseRooms = buildRooms();
      const baseRoutines = buildRoutines();

      const rooms: TeamHubRoomListItem[] = [
        {
          ...baseRooms[0]!,
          id: "room-new-agent-a",
        },
        {
          ...baseRooms[0]!,
          id: "room-new-agent-b",
          direct_peer: {
            ...baseRooms[0]!.direct_peer!,
            id: "actor-new-agent-b",
          },
        },
        {
          ...baseRooms[1]!,
          id: "room-wechat-channel",
        },
        {
          ...baseRooms[2]!,
          id: "room-wechat-plain",
          name: expected.plainWechatRoomName,
        },
        baseRooms[2]!,
      ];

      const routines: TeamHubRoutine[] = [
        {
          ...baseRoutines[0]!,
          id: "rt-agent-a",
          room_id: "room-new-agent-a",
          name: "Alpha Agent Check",
        },
        {
          ...baseRoutines[0]!,
          id: "rt-agent-b",
          room_id: "room-new-agent-b",
          mention_actor_id: "actor-new-agent-b",
          name: "Beta Agent Check",
        },
        {
          ...baseRoutines[1]!,
          id: "rt-wechat-ch",
          room_id: "room-wechat-channel",
          name: "Channel Digest",
        },
        {
          ...baseRoutines[1]!,
          id: "rt-wechat-plain",
          room_id: "room-wechat-plain",
          name: "Room Digest",
        },
        {
          ...baseRoutines[2]!,
          id: "rt-release-ops",
          room_id: "room-release-ops",
        },
      ];

      renderRoutinesPage(rooms, routines);
      await screen.findByTestId("routines-grouped-view");

      // Target filter dropdown options must all be uniquely disambiguated.
      const targetTrigger = screen.getByRole("combobox", {
        name: expected.filterTargetLabel,
      });
      fireEvent.click(targetTrigger);
      const listbox = await screen.findByRole("listbox");
      const optionTexts = within(listbox)
        .getAllByRole("option")
        .map((option) => option.textContent?.trim() ?? "");

      expect(optionTexts).toContain(
        `${expected.wechatChannelDisambiguated} (1)`,
      );
      expect(optionTexts).toContain(`${expected.wechatRoomDisambiguated} (1)`);
      expect(optionTexts).toContain(`${expected.newAgentFirst} (1)`);
      expect(optionTexts).toContain(`${expected.newAgentSecond} (1)`);
      expect(optionTexts).toContain("Release Ops (1)");
      expect(new Set(optionTexts).size).toBe(optionTexts.length);

      // Close dropdown before inspecting groups.
      fireEvent.keyDown(document, { key: "Escape" });

      const expectedGroups = [
        {
          testId: "routines-group-room-wechat-channel",
          label: expected.wechatChannelDisambiguated,
        },
        {
          testId: "routines-group-room-wechat-plain",
          label: expected.wechatRoomDisambiguated,
        },
        {
          testId: "routines-group-room-new-agent-a",
          label: expected.newAgentFirst,
        },
        {
          testId: "routines-group-room-new-agent-b",
          label: expected.newAgentSecond,
        },
        {
          testId: "routines-group-room-release-ops",
          label: "Release Ops",
        },
      ];

      const openLinkLabels = new Set<string>();
      const addButtonLabels = new Set<string>();
      for (const { testId, label } of expectedGroups) {
        const groupSection = screen.getByTestId(testId);
        expect(groupSection).toHaveAttribute("aria-label", label);
        expect(
          within(groupSection).getByRole("heading", { level: 2, name: label }),
        ).toBeVisible();

        const openLink = within(groupSection).getByRole("link", {
          name: expected.openRoomFor(label),
        });
        expect(
          openLink
            .getAttribute("aria-label")
            ?.startsWith(expected.openChatVisible),
        ).toBe(true);
        openLinkLabels.add(openLink.getAttribute("aria-label") ?? "");

        const addButton = within(groupSection).getByRole("button", {
          name: expected.addRoutineFor(label),
        });
        expect(
          addButton
            .getAttribute("aria-label")
            ?.startsWith(expected.addRoutineVisible),
        ).toBe(true);
        addButtonLabels.add(addButton.getAttribute("aria-label") ?? "");
      }
      expect(openLinkLabels.size).toBe(expectedGroups.length);
      expect(addButtonLabels.size).toBe(expectedGroups.length);

      // Filtering down to a single colliding item must NOT cause its disambiguated label to jump.
      const searchInput = screen.getByTestId("routines-search-input");
      fireEvent.change(searchInput, { target: { value: "Channel Digest" } });

      expect(
        screen.queryByTestId("routines-group-room-wechat-plain"),
      ).toBeNull();
      const channelOnlyGroup = screen.getByTestId(
        "routines-group-room-wechat-channel",
      );
      expect(channelOnlyGroup).toHaveAttribute(
        "aria-label",
        expected.wechatChannelDisambiguated,
      );
      expect(
        within(channelOnlyGroup).getByRole("link", {
          name: expected.openRoomFor(expected.wechatChannelDisambiguated),
        }),
      ).toBeVisible();

      fireEvent.change(searchInput, { target: { value: "Beta Agent Check" } });
      expect(
        screen.queryByTestId("routines-group-room-new-agent-a"),
      ).toBeNull();
      const secondAgentGroup = screen.getByTestId(
        "routines-group-room-new-agent-b",
      );
      expect(secondAgentGroup).toHaveAttribute(
        "aria-label",
        expected.newAgentSecond,
      );
      expect(
        within(secondAgentGroup).getByRole("link", {
          name: expected.openRoomFor(expected.newAgentSecond),
        }),
      ).toBeVisible();
    });

    it("offers view and picker controls without offering automation writes", async () => {
      await setLanguage(expected.language);
      const name =
        expected.language === "en" ? "Send draft" : "\u53d1\u9001\u8349\u7a3f";
      const room = { ...buildRooms()[2]!, name };
      const routine = { ...buildRoutines()[1]!, name, room_id: room.id };
      renderRoutinesPage([room], [routine]);
      await screen.findByTestId("routines-grouped-view");
      fireEvent.click(screen.getByTestId("routines-view-upcoming"));
      const row = within(
        screen.getByTestId("global-routine-row-" + routine.id),
      );
      const title = row.getByRole("button", { name });
      fireEvent.click(title);
      const links = row.getAllByRole("link", {
        name: translate(m.openSourceRoom, { name }),
      });
      expect(links).toHaveLength(2);
      const views = [
        title,
        row.getByTitle(translate(m.collapseAction)),
        row.getByTitle(translate(rm.historyAction)),
        row.getByTitle(translate(m.editAction)),
        ...links,
      ];
      const writes = [
        row.getByTitle(translate(m.runNowAction)),
        row.getByTitle(translate(rm.deleteRoutine)),
        row.getByRole("switch"),
      ];
      for (const control of [...views, ...writes]) {
        control.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      }
      const offered = collectVoiceElements().map(({ id }) =>
        offeredVoiceElement(id),
      );
      for (const view of views) {
        expect(offered).toContain(view);
        expect(voiceRiskyTarget(view, name)).toBe(false);
      }
      for (const write of writes) {
        expect(write).toHaveAttribute("data-voice-risk", "never");
        expect(offered).not.toContain(write);
        expect(voiceRiskyTarget(write, "Weekly review")).toBe(true);
      }
      fireEvent.click(screen.getByTestId("global-new-routine-button"));
      const option = await screen.findByTestId(
        "routine-target-room-" + room.id,
      );
      option.getBoundingClientRect = () => new DOMRect(10, 10, 100, 30);
      expect(
        collectVoiceElements().some(
          ({ id }) => offeredVoiceElement(id) === option,
        ),
      ).toBe(true);
      expect(voiceRiskyTarget(option, name)).toBe(false);
    });

    it("matches both localized display names and raw English target names in search", async () => {
      await setLanguage(expected.language);
      renderRoutinesPage();

      await screen.findByTestId("routines-grouped-view");
      const searchInput = screen.getByTestId("routines-search-input");

      // Localized display names (case-insensitive)
      fireEvent.change(searchInput, {
        target: { value: expected.newAgentLabel.toLowerCase() },
      });
      expect(screen.getByTestId("routines-group-room-new-agent")).toBeVisible();
      expect(screen.queryByTestId("routines-group-room-wechat")).toBeNull();
      expect(
        screen.queryByTestId("routines-group-room-release-ops"),
      ).toBeNull();

      fireEvent.change(searchInput, {
        target: { value: expected.wechatLabel },
      });
      expect(screen.getByTestId("routines-group-room-wechat")).toBeVisible();
      expect(screen.queryByTestId("routines-group-room-new-agent")).toBeNull();

      // Raw English source names continue to match even in zh-CN
      fireEvent.change(searchInput, { target: { value: "New Agent" } });
      expect(screen.getByTestId("routines-group-room-new-agent")).toBeVisible();
      expect(screen.queryByTestId("routines-group-room-wechat")).toBeNull();

      fireEvent.change(searchInput, { target: { value: "wechat" } });
      expect(screen.getByTestId("routines-group-room-wechat")).toBeVisible();
      expect(screen.queryByTestId("routines-group-room-new-agent")).toBeNull();
    });
  },
);
