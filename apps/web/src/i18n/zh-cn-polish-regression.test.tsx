import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OAuthCompletePage } from "@/features/apps/oauth-complete-page";
import {
  buildCoreProductPlaces,
  buildJumpPlaces,
  filterJumpPlaces,
} from "@/features/jump/jump-places";
import { MeetingOutcomes } from "@/features/memory/meeting-overview-card";
import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";
import { quietLabel, writeQuietUntil } from "@/features/rooms/another-me-quiet";
import { QuietRemindersControl } from "@/features/rooms/another-me-quiet-control";
import { roomDocumentTextCountLabel } from "@/features/rooms/documents/room-document-text-count";
import {
  buildSearchPlaces,
  buildStartViewQuickCommands,
  SCOPES,
  scopeText,
} from "@/features/search/global-search-model";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { WikiCollectionCopyList } from "@/features/wiki/wiki-collection-copy-list";
import { WikiCopyLink } from "@/features/wiki/wiki-copy-link";
import { WikiReachNote } from "@/features/wiki/wiki-reach-note";
import { workItemStateLabel } from "@/features/work-items/work-item-labels";
import { setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

function makeDirectRoom(id: string, name: string): TeamHubRoomListItem {
  return {
    created_at: "2026-11-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "t1",
    },
    direct_peer: {
      display_name: name,
      id: "actor-peer",
      kind: "agent",
      tenant_id: "t1",
    },
    id,
    kind: "direct",
    latest_room_seq: 1,
    name,
    read_through_room_seq: 1,
    tenant_id: "t1",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-01T00:00:00Z",
  };
}

function makeWikiNode(id: string, title: string): WikiGraphNode {
  return {
    backlinks: [],
    body: "",
    category: "topic",
    description: "",
    id,
    links: [],
    size: 1,
    tags: [],
    title,
  };
}

describe("zh-CN i18n polish regressions", () => {
  afterEach(async () => {
    vi.useRealTimers();
    writeQuietUntil("account-zh-test", undefined);
    globalThis.localStorage?.clear();
    await setLanguage("en");
  });

  it("localizes OAuthCompletePage pending and timeout states in zh-CN", async () => {
    await setLanguage("zh-CN");
    vi.useFakeTimers();
    const closeSpy = vi.spyOn(window, "close").mockImplementation(() => {});
    const runtime = createTestTeamHubRuntime();
    runtime.client.completeExternalConnectionAuthorization = vi.fn(
      () => new Promise<void>(() => {}),
    );

    const { unmount } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <OAuthCompletePage />
      </TeamHubRuntimeProvider>,
    );

    try {
      expect(
        screen.getByText(zhCN.connectors.finishingAuthorization),
      ).toBeVisible();
      expect(
        screen.getByText(zhCN.connectors.confirmingConnection),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(
        screen.getByText(zhCN.connectors.stillVerifyingAuthorization),
      ).toBeVisible();
      expect(
        screen.getByText(zhCN.connectors.returnToCheckConnection),
      ).toBeVisible();
      expect(closeSpy).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: zhCN.common.retry }),
      ).toBeVisible();
      const closeButton = screen.getByRole("button", {
        name: zhCN.connectors.closeWindow,
      });
      expect(closeButton).toBeVisible();
      closeButton.click();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      closeSpy.mockRestore();
    }
  });

  it("localizes Jump and Global Search places while preserving English keyword matching", async () => {
    await setLanguage("zh-CN");

    expect(scopeText(SCOPES.places.label, translate)).toBe(
      zhCN.search.placesLabel,
    );
    expect(scopeText(SCOPES.places.hint, translate)).toBe(
      zhCN.search.placesHint,
    );
    expect(scopeText(SCOPES.places.placeholder, translate)).toBe(
      zhCN.search.placesPlaceholder,
    );

    const core = buildCoreProductPlaces("t1", translate);
    const models = core.find((p) => p.id === "models");
    expect(models?.title).toBe(zhCN.jump.placeModelsTitle);
    expect(models?.detail).toBe(zhCN.jump.placeSettingsTitle);

    const jumpPlaces = buildJumpPlaces({
      anotherMeRoomId: "r-me",
      meetings: [],
      rooms: [makeDirectRoom("r-me", "Another Me")],
      t: translate,
      tenantId: "t1",
    });
    expect(jumpPlaces[0]?.detail).toBe(zhCN.jump.placeAnotherMeDetail);
    // English keywords still find localized entries when typing in English.
    expect(
      filterJumpPlaces(jumpPlaces, "models").some((p) => p.id === "models"),
    ).toBe(true);

    const searchPlaces = buildSearchPlaces("t1", [], translate);
    expect(searchPlaces.find((p) => p.id === "shortcuts")?.title).toBe(
      zhCN.search.placeShortcutsTitle,
    );
    const startView = buildStartViewQuickCommands("t1", translate);
    expect(startView.navigation.find((n) => n.id === "library")?.detail).toBe(
      zhCN.jump.placeLibraryDetail,
    );
  });

  it("localizes document text count, Wiki copy/reach chrome, and Meeting overview action controls in zh-CN", async () => {
    await setLanguage("zh-CN");

    expect(
      roomDocumentTextCountLabel({ characters: 24, words: 3 }, translate),
    ).toBe(
      `${zhCN.documentEditor.wordCount.other.replace("{count}", "3")} · ${zhCN.documentEditor.characterCount.other.replace("{count}", "24")}`,
    );

    render(
      <MemoryRouter>
        <WikiCopyLink documentId="doc-1" tenantId="t1" />
        <WikiCollectionCopyList
          label="Projects"
          pages={[{ path: "/t/t1/wiki/roadmap", title: "Roadmap" }]}
        />
        <WikiReachNote
          hrefs={
            new Map([
              ["a", "/a"],
              ["b", "/b"],
              ["c", "/c"],
            ])
          }
          path={[
            makeWikiNode("a", "Alpha"),
            makeWikiNode("b", "Beta"),
            makeWikiNode("c", "Gamma"),
          ]}
        />
        <MeetingOutcomes
          checks={{
            checked: new Set(["Ship release"]),
            onToggle: vi.fn(),
            ready: true,
          }}
          onCopyActions={vi.fn()}
          outcomes={[{ children: [], label: "Action", text: "Ship release" }]}
          title="Action items"
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("button", { name: zhCN.wiki.copyLink }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.wiki.copyList }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.meetings.copyActions }),
    ).toBeVisible();
    expect(
      screen.getByText(
        zhCN.meetings.outcomesProgress
          .replace("{done}", "1")
          .replace("{total}", "1"),
      ),
    ).toBeVisible();
    // WikiReachNote uses the localized Chinese connector phrase instead of English prose.
    expect(screen.queryByText(/reaches this page through/i)).toBeNull();
  });

  it("localizes QuietRemindersControl and aligns WorkItem open state in zh-CN", async () => {
    await setLanguage("zh-CN");
    vi.useFakeTimers();
    const now = new Date(2026, 10, 14, 7, 30);
    vi.setSystemTime(now);

    render(
      <>
        <QuietRemindersControl accountId="account-zh-test" variant="settings" />
        <QuietRemindersControl accountId="account-zh-test" variant="toolbar" />
      </>,
    );

    expect(
      screen.getByRole("button", { name: zhCN.roomList.quietReminders }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: zhCN.roomList.quietUntilMorning }),
    );
    const morningExpected = quietLabel(
      new Date(2026, 10, 14, 8, 0).getTime(),
      now,
    );
    expect(screen.getByText(morningExpected)).toBeVisible();
    expect(screen.getByRole("button", { name: morningExpected })).toBeVisible();
    expect(screen.queryByText(/Quiet until/i)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: zhCN.roomList.quietForHour }),
    );
    const hourExpected = quietLabel(
      new Date(2026, 10, 14, 8, 30).getTime(),
      now,
    );
    expect(screen.getByText(hourExpected)).toBeVisible();
    expect(screen.getByRole("button", { name: hourExpected })).toBeVisible();
    expect(screen.queryByText(/Quiet until/i)).toBeNull();

    expect(workItemStateLabel({ state: "open" }, translate)).toBe(
      zhCN.workItems.columnTodo,
    );
    expect(workItemStateLabel({ state: "open" }, translate)).toBe(
      zhCN.workItemsView.statusTodo,
    );
  });
});
