// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";

import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import {
  clearRoomSidebarOrganization,
  writeRoomSidebarOrganization,
} from "../sidebar-organization/sidebar-organization-storage";
import {
  clearFolderNeedsYouCursors,
  pickNextFolderPendingTarget,
} from "./folder-needs-you";
import { clearSidebarStreamPreferences } from "./sidebar-stream-storage";

function makeOfflineRuntime(): TeamHubRuntime {
  return {
    client: {} as TeamHubRuntime["client"],
    events: {} as TeamHubRuntime["events"],
    runStatuses: {} as TeamHubRuntime["runStatuses"],
  };
}

function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );
  const [runtime] = useState(() => makeOfflineRuntime());
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {children}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

function LocationProbe() {
  const location = useLocation();
  const state = location.state as { sourceJumpNonce?: number } | null;
  return (
    <output data-testid="router-location-probe">
      {`${location.pathname}${location.search}|nonce:${state?.sourceJumpNonce ?? ""}`}
    </output>
  );
}

function makeRoom(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-20T09:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name,
    read_through_room_seq: 4,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

function makeAgent(
  id: string,
  name: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return makeRoom(id, name, {
    direct_peer: {
      display_name: name,
      id: `actor-${id}`,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    kind: "direct",
    ...overrides,
  });
}

function makeDecisionItem({
  createdAt = "2026-12-20T10:00:00Z",
  decisionId,
  messageId,
  requesterName,
  roomId,
  roomName,
  snoozed = false,
}: {
  createdAt?: string;
  decisionId: string;
  messageId: string;
  requesterName: string;
  roomId: string;
  roomName: string;
  snoozed?: boolean;
}): TeamHubNeedsYouDecisionItem {
  return {
    card: {
      card_type: "personal_notice",
      decision_id: decisionId,
      decision_owner: {
        display_name: "Alice",
        id: "actor-alice",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "q1",
            input: "radio",
            options: [{ id: "yes", label: "Proceed" }],
            prompt: "Ready to proceed?",
          },
        ],
      },
      requester: {
        display_name: requesterName,
        id: `actor-${requesterName.toLowerCase().replaceAll(/\s+/gu, "-")}`,
        kind: "agent",
      },
      status: "pending",
      title: "Quick confirmation",
      version: 1,
    },
    created_at: createdAt,
    decision_id: decisionId,
    message_id: messageId,
    room_id: roomId,
    room_kind: "direct",
    room_member_decision_allowed: false,
    room_name: roomName,
    snoozed,
  };
}

const JARGON_PATTERN = /\b(?:git|worktree|schema|dispatch)\b/iu;

describe("Module B: Custom folder orange Needs You badge & direct jump without expanding", () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    clearSidebarStreamPreferences();
    clearRoomSidebarOrganization();
    clearFolderNeedsYouCursors();
    await act(() => setLanguage("en"));
  });

  afterEach(async () => {
    await act(() => setLanguage("en"));
  });

  it("hides the badge at 0 pending, keeps member count visible, and maintains identical alignment classes in collapsed and expanded states", () => {
    const helperA = makeAgent("room-a", "Design Helper");
    const helperB = makeAgent("room-b", "Writing Helper");

    writeRoomSidebarOrganization("acct-1", {
      collapsedSections: { "custom:sec_ops": true },
      customSections: [
        {
          id: "sec_ops",
          name: "Design Studio",
          roomIds: [helperA.id, helperB.id],
        },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });

    const { rerender } = render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-1"
            activeNeedsYouDecisions={[]}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[helperA, helperB]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    // Member count stays visible; badge is hidden at 0 pending.
    expect(
      screen.getByTestId("custom-folder-member-count-sec_ops"),
    ).toHaveTextContent("2");
    expect(
      screen.queryByTestId("custom-folder-needs-you-badge-sec_ops"),
    ).not.toBeInTheDocument();

    // Add 1 pending decision -> warning/amber pill appears at trailing edge with 0 animate-pulse.
    const decision1 = makeDecisionItem({
      decisionId: "dec-1",
      messageId: "msg-1",
      requesterName: "Design Helper",
      roomId: helperA.id,
      roomName: "Design Helper",
    });

    rerender(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-1"
            activeNeedsYouDecisions={[decision1]}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[helperA, helperB]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    const header = document.querySelector(
      '[data-section-header="custom:sec_ops"]',
    ) as HTMLElement;
    const badge = screen.getByTestId("custom-folder-needs-you-badge-sec_ops");
    const menuSlot = screen.getByTestId("custom-folder-menu-slot-sec_ops");
    const badgeSlot = screen.getByTestId(
      "custom-folder-needs-you-slot-sec_ops",
    );

    expect(badge).toHaveTextContent("1");
    expect(badge).toHaveAttribute(
      "aria-label",
      "Review 1 item needing you in folder Design Studio",
    );
    expect(badge).not.toHaveAttribute("data-voice-risk");
    expect(badge.className).toContain("tabular-nums");
    expect(badge.className).toContain("border-(--app-status-warning-border)");
    expect(badge.className).toContain("bg-(--app-status-warning-surface)");
    expect(badge.className).toContain("text-(--app-status-warning-text)");
    expect(header.innerHTML).not.toContain("animate-pulse");
    expect(header.innerHTML).not.toContain("animate-ping");
    expect(header.innerHTML).not.toContain("animate-bounce");

    // Capture collapsed DOM order & slot classes.
    const collapsedChildTags = Array.from(header.children).map((el) => ({
      className: el.className,
      testId: el.getAttribute("data-testid"),
    }));
    const collapsedMenuClass = menuSlot.className;
    const collapsedBadgeSlotClass = badgeSlot.className;

    // Expand the folder -> alignment classes and child slot structure remain 100% identical (0 geometry jump!).
    const collapseButton = within(header).getByRole("button", {
      name: "Design Studio",
    });
    expect(collapseButton).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(collapseButton);
    expect(collapseButton).toHaveAttribute("aria-expanded", "true");

    const expandedChildTags = Array.from(header.children).map((el) => ({
      className: el.className,
      testId: el.getAttribute("data-testid"),
    }));
    expect(expandedChildTags).toEqual(collapsedChildTags);
    expect(menuSlot.className).toBe(collapsedMenuClass);
    expect(badgeSlot.className).toBe(collapsedBadgeSlotClass);
    expect(
      screen.getByTestId("custom-folder-member-count-sec_ops"),
    ).toHaveTextContent("2");
  });

  it("shows plain-language hover and focus tooltips naming waiting helpers without dev jargon in EN and zh-CN", async () => {
    const helperA = makeAgent("room-a", "Travel Helper");
    const helperB = makeAgent("room-b", "Budget Helper");

    writeRoomSidebarOrganization("acct-tooltip", {
      collapsedSections: { "custom:sec_life": true },
      customSections: [
        {
          id: "sec_life",
          name: "Daily Planning",
          roomIds: [helperA.id, helperB.id],
        },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });

    const decisions = [
      makeDecisionItem({
        decisionId: "dec-a",
        messageId: "msg-a",
        requesterName: "Travel Helper",
        roomId: helperA.id,
        roomName: "Travel Helper",
      }),
      makeDecisionItem({
        decisionId: "dec-b",
        messageId: "msg-b",
        requesterName: "Budget Helper",
        roomId: helperB.id,
        roomName: "Budget Helper",
      }),
    ];

    render(
      <Providers>
        <MemoryRouter>
          <RoomSecondaryNavigation
            accountId="acct-tooltip"
            activeNeedsYouDecisions={decisions}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[helperA, helperB]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    const badge = screen.getByTestId("custom-folder-needs-you-badge-sec_life");
    expect(badge).toHaveAttribute(
      "aria-label",
      "Review 2 items needing you in folder Daily Planning",
    );

    // Hover opens plain-language tooltip listing waiting helpers.
    fireEvent.mouseEnter(badge);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toBeVisible();
    expect(tooltip).toHaveTextContent("2 items need your reply");
    expect(tooltip).toHaveTextContent(
      "Travel Helper is waiting for your reply",
    );
    expect(tooltip).toHaveTextContent(
      "Budget Helper is waiting for your reply",
    );
    expect(tooltip.textContent).not.toMatch(JARGON_PATTERN);
    fireEvent.mouseLeave(badge);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Keyboard focus also opens tooltip and zh-CN renders natural plain Chinese copy.
    await act(() => setLanguage("zh-CN"));
    expect(badge).toHaveAttribute(
      "aria-label",
      "\u67e5\u770b\u5206\u7ec4\u300cDaily Planning\u300d\u4e2d 2 \u9879\u5f85\u4f60\u5904\u7406\u8bf7\u6c42",
    );
    fireEvent.focus(badge);
    const zhTooltip = screen.getByRole("tooltip");
    expect(zhTooltip).toHaveTextContent(
      "2 \u9879\u6b63\u5728\u7b49\u5f85\u4f60\u56de\u590d",
    );
    expect(zhTooltip).toHaveTextContent(
      "Travel Helper \u6b63\u5728\u7b49\u5f85\u4f60\u56de\u590d",
    );
    expect(zhTooltip.textContent).not.toMatch(JARGON_PATTERN);
    fireEvent.blur(badge);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Capture-phase scroll on a nested container and window resize both auto-close an open focused tooltip.
    fireEvent.focus(badge);
    expect(screen.getByRole("tooltip")).toBeVisible();
    const nestedScroller = document.createElement("div");
    document.body.appendChild(nestedScroller);
    try {
      fireEvent.scroll(nestedScroller);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      fireEvent.focus(badge);
      expect(screen.getByRole("tooltip")).toBeVisible();
      fireEvent(window, new Event("resize"));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    } finally {
      nestedScroller.remove();
    }
  });

  it("clicks directly to pending decision messages without ever expanding a collapsed folder and cycles round-robin across multiple pending items", () => {
    const helperA = makeAgent("room-a", "Release Helper");
    const helperB = makeAgent("room-b", "QA Helper");
    const helperC = makeAgent("room-c", "Docs Helper");

    writeRoomSidebarOrganization("acct-jump", {
      collapsedSections: { "custom:sec_ship": true },
      customSections: [
        {
          id: "sec_ship",
          name: "Launch Crew",
          roomIds: [helperA.id, helperB.id, helperC.id],
        },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });

    const decisions = [
      makeDecisionItem({
        createdAt: "2026-12-20T10:01:00Z",
        decisionId: "dec-1",
        messageId: "msg-101",
        requesterName: "Release Helper",
        roomId: helperA.id,
        roomName: "Release Helper",
      }),
      makeDecisionItem({
        createdAt: "2026-12-20T10:02:00Z",
        decisionId: "dec-2",
        messageId: "msg-202",
        requesterName: "QA Helper",
        roomId: helperB.id,
        roomName: "QA Helper",
      }),
    ];

    render(
      <Providers>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-c/chat"]}>
          <LocationProbe />
          <RoomSecondaryNavigation
            accountId="acct-jump"
            activeNeedsYouDecisions={decisions}
            activeRoomId={helperC.id}
            onCloseMobile={() => undefined}
            onCreateRoom={() => undefined}
            rooms={[helperA, helperB, helperC]}
            tenant={{
              created_at: "2026-12-20T09:00:00Z",
              id: "tenant-a",
              name: "Northstar",
            }}
          />
        </MemoryRouter>
      </Providers>,
    );

    const header = document.querySelector(
      '[data-section-header="custom:sec_ship"]',
    ) as HTMLElement;
    const collapseButton = within(header).getByRole("button", {
      name: "Launch Crew",
    });
    const badge = screen.getByTestId("custom-folder-needs-you-badge-sec_ship");
    const probe = screen.getByTestId("router-location-probe");

    // Folder starts collapsed.
    expect(collapseButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Release Helper" })).toBeNull();

    // Click 1 -> jumps to Release Helper's pending decision message, folder stays collapsed!
    fireEvent.click(badge);
    expect(collapseButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Release Helper" })).toBeNull();
    expect(probe.textContent).toMatch(
      /^\/t\/tenant-a\/rooms\/room-a\/chat\?message=msg-101\|nonce:\d+$/u,
    );

    // Click 2 -> round-robin advances to QA Helper's pending decision message, folder STILL collapsed!
    fireEvent.click(badge);
    expect(collapseButton).toHaveAttribute("aria-expanded", "false");
    expect(probe.textContent).toMatch(
      /^\/t\/tenant-a\/rooms\/room-b\/chat\?message=msg-202\|nonce:\d+$/u,
    );

    // Click 3 -> wraps cleanly back to Release Helper!
    fireEvent.click(badge);
    expect(collapseButton).toHaveAttribute("aria-expanded", "false");
    expect(probe.textContent).toMatch(
      /^\/t\/tenant-a\/rooms\/room-a\/chat\?message=msg-101\|nonce:\d+$/u,
    );
  });

  it("isolates round-robin cursors by tenant, clears them on logout, and safely handles prototype property keys", () => {
    const targets = [
      {
        createdAtMs: 100,
        decisionId: "d1",
        helperName: "Helper One",
        href: "/t/t1/rooms/r1/chat?message=m1",
        key: "decision:d1",
        messageId: "m1",
        roomId: "r1",
        roomOrder: 0,
      },
      {
        createdAtMs: 200,
        decisionId: "d2",
        helperName: "Helper Two",
        href: "/t/t1/rooms/r2/chat?message=m2",
        key: "decision:d2",
        messageId: "m2",
        roomId: "r2",
        roomOrder: 1,
      },
    ];

    // Prototype keys ("__proto__", "constructor", "prototype") must never crash or collide.
    for (const protoKey of ["__proto__", "constructor", "prototype"]) {
      expect(
        pickNextFolderPendingTarget({
          accountId: "acct-1",
          folderId: protoKey,
          targets,
          tenantId: "tenant-a",
        })?.key,
      ).toBe("decision:d1");
      expect(
        pickNextFolderPendingTarget({
          accountId: "acct-1",
          folderId: protoKey,
          targets,
          tenantId: "tenant-a",
        })?.key,
      ).toBe("decision:d2");
    }

    // Tenant isolation: advancing tenant-a does not affect tenant-b.
    expect(
      pickNextFolderPendingTarget({
        accountId: "acct-1",
        folderId: "folder-shared",
        targets,
        tenantId: "tenant-a",
      })?.key,
    ).toBe("decision:d1");
    expect(
      pickNextFolderPendingTarget({
        accountId: "acct-1",
        folderId: "folder-shared",
        targets,
        tenantId: "tenant-b",
      })?.key,
    ).toBe("decision:d1");

    // Logout cleanup via clearSidebarStreamPreferences resets all cursors back to index 0.
    clearSidebarStreamPreferences();
    expect(
      pickNextFolderPendingTarget({
        accountId: "acct-1",
        folderId: "folder-shared",
        targets,
        tenantId: "tenant-a",
      })?.key,
    ).toBe("decision:d1");
  });
});
