import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import { AwayRecapCard } from "./away-recap-card";
import { roomListMessages as m } from "./room-list.messages";

function stripSummary(messageCount: number, mentionCount: number) {
  const messages = translate(m.awayRecapNewMessages, { count: messageCount });
  if (mentionCount === 0) {
    return translate(m.awayRecapStripSummary, { messages });
  }
  return translate(m.awayRecapStripSummaryWithMentions, {
    mentions: translate(m.awayRecapMentions, { count: mentionCount }),
    messages,
  });
}

const DAY = "2026-07-24T";
const DISMISSAL_KEY = "away-recap-dismissed.v1:account-a:tenant-a";

function room(
  id: string,
  unreadMessages: number,
  unreadMentions = 0,
  latest: { at: string; text: string } | null = null,
): TeamHubRoomListItem {
  return {
    created_at: `${DAY}09:00:00Z`,
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_message: latest
      ? {
          author: {
            display_name: "Sam",
            id: "actor-sam",
            kind: "human",
            tenant_id: "tenant-a",
          },
          created_at: latest.at,
          id: `message-${id}`,
          raw_message: latest.text,
          room_seq: 4,
        }
      : undefined,
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: unreadMessages > 0 ? 1 : 4,
    tenant_id: "tenant-a",
    unread_mention_count: unreadMentions,
    unread_message_count: unreadMessages,
    updated_at: `${DAY}10:00:00Z`,
  };
}

function AwayRecapRoute({
  accountId,
  rooms,
}: {
  accountId: string;
  rooms: TeamHubRoomListItem[];
}) {
  const location = useLocation();
  const activeRoomId = /^\/t\/tenant-a\/rooms\/([^/]+)\/chat$/.exec(
    location.pathname,
  )?.[1];
  return (
    <>
      <AwayRecapCard
        accountId={accountId}
        activeRoomId={activeRoomId}
        rooms={rooms}
        tenantId="tenant-a"
      />
      <output data-testid="location">{location.pathname}</output>
    </>
  );
}

function renderCard(
  rooms: TeamHubRoomListItem[],
  { accountId = "account-a" }: { accountId?: string } = {},
) {
  return render(
    <MemoryRouter initialEntries={["/t/tenant-a/rooms"]}>
      <Routes>
        <Route
          element={<AwayRecapRoute accountId={accountId} rooms={rooms} />}
          path="*"
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
});

describe("AwayRecapCard", () => {
  it("renders a single compact Catch-Up strip without duplicating unread Room preview rows", () => {
    renderCard([
      room("room-design", 2, 1, {
        at: `${DAY}11:00:00Z`,
        text: "**Ship** the draft",
      }),
      room("room-release", 3, 0, {
        at: `${DAY}10:00:00Z`,
        text: "Ready to go",
      }),
      room("room-ops", 1, 0, {
        at: `${DAY}09:30:00Z`,
        text: "Restarted the worker",
      }),
      room("room-old", 6, 0, { at: `${DAY}08:00:00Z`, text: "Old news" }),
    ]);

    const strip = screen.getByRole("region", {
      name: translate(m.awayRecapTitle),
    });
    expect(strip).toHaveTextContent(stripSummary(12, 1));
    expect(strip).toHaveTextContent(translate(m.catchUp));
    expect(within(strip).queryByRole("list")).toBeNull();
    expect(screen.queryByText("Ship the draft")).not.toBeInTheDocument();
    expect(screen.queryByText("Ready to go")).not.toBeInTheDocument();
    expect(screen.queryByText("Restarted the worker")).not.toBeInTheDocument();
    expect(
      within(strip).getByRole("button", { name: translate(m.dismissRecap) }),
    ).toHaveClass("focus-visible:ring-app-focus");

    const catchUpLink = within(strip).getByRole("link", {
      name: translate(m.catchUpChats, { count: 4 }),
    });
    expect(catchUpLink).toHaveAttribute("href", "/t/tenant-a/rooms/catch-up");
    fireEvent.click(catchUpLink);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-a/rooms/catch-up",
    );
  });

  it("omits mention count text when there are no unread mentions", () => {
    renderCard([
      room("room-release", 3, 0, {
        at: `${DAY}10:00:00Z`,
        text: "Ready to go",
      }),
    ]);

    const strip = screen.getByRole("region", {
      name: translate(m.awayRecapTitle),
    });
    expect(strip).toHaveTextContent(stripSummary(3, 0));
    expect(strip).not.toHaveTextContent("mention");
  });

  it("dismisses until a Room has newer activity, per Account", () => {
    const rooms = [
      room("room-design", 2, 1, {
        at: `${DAY}11:00:00Z`,
        text: "Ship the draft",
      }),
    ];
    const first = renderCard(rooms);
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.dismissRecap) }),
    );

    expect(
      screen.queryByRole("region", { name: translate(m.awayRecapTitle) }),
    ).not.toBeInTheDocument();
    expect(localStorage.getItem(DISMISSAL_KEY)).toBe(`${DAY}11:00:00Z`);
    first.unmount();

    const again = renderCard(rooms);
    expect(
      screen.queryByRole("region", { name: translate(m.awayRecapTitle) }),
    ).not.toBeInTheDocument();
    again.unmount();

    const otherAccount = renderCard(rooms, { accountId: "account-b" });
    expect(
      screen.getByRole("region", { name: translate(m.awayRecapTitle) }),
    ).toBeVisible();
    otherAccount.unmount();

    renderCard([
      ...rooms,
      room("room-release", 4, 0, {
        at: `${DAY}12:00:00Z`,
        text: "Ready to go",
      }),
    ]);
    const refreshed = screen.getByRole("region", {
      name: translate(m.awayRecapTitle),
    });
    expect(refreshed).toBeVisible();
    expect(refreshed).toHaveTextContent(stripSummary(6, 1));
  });

  it("shows nothing when no Room has unread Messages", () => {
    renderCard([
      room("room-read", 0, 0),
      { ...room("room-thread", 3, 0), kind: "thread" },
    ]);

    expect(
      screen.queryByRole("region", { name: translate(m.awayRecapTitle) }),
    ).not.toBeInTheDocument();
  });
});
