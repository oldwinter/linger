import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { LiveCenterWorkItemRow } from "./live-center-rows";

function createTestWorkItemEntry(
  overrides: {
    group?: "in_progress" | "closed";
    id?: string;
    roomId?: string;
    roomName?: string;
    state?: "in_progress" | "resolved";
    title?: string;
  } = {},
) {
  const agentName = "LingerX Performance and Stability Engineer";
  const roomName =
    overrides.roomName ?? "Engineering quarterly planning and review";
  const actor = {
    id: "agent",
    tenant_id: "tenant",
    kind: "agent" as const,
    display_name: agentName,
  };
  const timestamp = "2026-12-12T12:00:00Z";
  return {
    agentActor: actor,
    agentName,
    entry: {
      agentActor: actor,
      decisions: [],
      group: overrides.group ?? ("in_progress" as const),
      id: overrides.id ?? "item",
      item: {
        id: overrides.id ?? "item",
        number: 1,
        state: overrides.state ?? ("in_progress" as const),
        title: overrides.title ?? "Review",
        assignees: [],
        updated_at: timestamp,
        created_at: timestamp,
        created_by: actor,
        updated_by: actor,
        version: 1,
        kind: "task" as const,
        priority: "medium" as const,
        description: "",
        tenant_id: "tenant",
        explicit_access_grants: [],
        referenced_actors: [],
        external_links: [],
      },
      roomId: overrides.roomId,
      roomName,
      snoozed: false,
      snoozedUntil: null,
    },
    roomName,
  };
}

it("uses the available metadata width and exposes full Agent and Room names", () => {
  const { agentName, entry, roomName } = createTestWorkItemEntry();
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:05:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );
  for (const name of [agentName, roomName]) {
    const label = screen.getByTitle(name);
    expect(label).toHaveTextContent(name);
    expect(label).toHaveClass("min-w-0", "truncate");
    expect(label).not.toHaveClass("max-w-28");
  }
});

it("renders an opaque hover quick-action tray without translucent --app-hover bleed-through", () => {
  const { entry } = createTestWorkItemEntry({
    id: "wi-637",
    roomId: "room-perf",
    title: "Raise per-agent parallel task limit (10-30 configurable)",
  });
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:08:00Z")}
      onCloseItem={vi.fn()}
      onDoneItem={vi.fn()}
      onJumpToRoom={vi.fn()}
      onOpen={vi.fn()}
      onSnooze={vi.fn()}
      tenantId="tenant"
    />,
  );

  const row = screen.getByTestId("live-center-work-item-wi-637");
  expect(row.className).toContain("hover:bg-accent");
  expect(row.className).toContain("focus-within:bg-accent");
  expect(row.className).not.toContain("hover:bg-accent/70");

  const actions = screen.getByTestId("live-center-work-item-actions-wi-637");
  expect(actions.className).toContain("hsl(var(--town-accent))");
  expect(actions.className).not.toContain("var(--app-hover)");
  expect(actions.firstElementChild?.className).toContain("bg-popover");
  expect(within(actions).getAllByRole("button")).toHaveLength(4);
});

it("omits the hover action overlay and keeps the timestamp visible when a closed row has no actions", () => {
  const { entry } = createTestWorkItemEntry({
    group: "closed",
    id: "wi-closed",
    state: "resolved",
  });
  render(
    <LiveCenterWorkItemRow
      entry={entry}
      locale="en-US"
      nowMs={Date.parse("2026-12-12T12:08:00Z")}
      onOpen={vi.fn()}
      tenantId="tenant"
    />,
  );

  expect(
    screen.queryByTestId("live-center-work-item-actions-wi-closed"),
  ).toBeNull();
  const timestamp = screen.getByText("8m");
  expect(timestamp.className).not.toContain("group-hover/item:invisible");
});
