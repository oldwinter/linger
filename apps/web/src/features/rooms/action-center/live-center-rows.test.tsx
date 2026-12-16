import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { LiveCenterWorkItemRow } from "./live-center-rows";

it("uses the available metadata width and exposes full Agent and Room names", () => {
  const agentName = "LingerX Performance and Stability Engineer";
  const roomName = "Engineering quarterly planning and review";
  const actor = {
    id: "agent",
    tenant_id: "tenant",
    kind: "agent" as const,
    display_name: agentName,
  };
  const timestamp = "2026-12-12T12:00:00Z";
  render(
    <LiveCenterWorkItemRow
      entry={{
        agentActor: actor,
        decisions: [],
        group: "in_progress",
        id: "item",
        item: {
          id: "item",
          number: 1,
          state: "in_progress",
          title: "Review",
          assignees: [],
          updated_at: timestamp,
          created_at: timestamp,
          created_by: actor,
          updated_by: actor,
          version: 1,
          kind: "task",
          priority: "medium",
          description: "",
          tenant_id: "tenant",
          explicit_access_grants: [],
          referenced_actors: [],
          external_links: [],
        },
        roomName,
        snoozed: false,
        snoozedUntil: null,
      }}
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
