import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { RoutineListRow } from "./routine-list-row";

afterEach(cleanup);

it.each([
  [
    false,
    "# Run **checks for `oldwinter/linger`** and [report](https://example.org)",
    "Run checks for oldwinter/linger and report",
  ],
  [
    true,
    "- Review __releases__ and *publish* `release_tag`",
    "Review releases and publish release_tag",
  ],
  [
    true,
    "* Verify `__init__` in snake_case_names",
    "Verify __init__ in snake_case_names",
  ],
] as const)(
  "shows a plain first line and preserves the full instruction (room badge %s, %s)",
  (showRoomBadge, firstLine, preview) => {
    const instruction = `\n  ${firstLine}\nSecond line`;
    const created = "2026-12-10T00:00:00Z";
    render(
      <MemoryRouter>
        <RoutineListRow
          context={{
            roomId: "ops",
            roomName: "Ops",
            isArchived: false,
            isDirect: false,
          }}
          deleting={false}
          nowMs={Date.parse(created)}
          onDelete={vi.fn()}
          onEdit={vi.fn()}
          onOpenHistory={vi.fn()}
          onRunNow={vi.fn()}
          onToggle={vi.fn()}
          routine={{
            id: "daily",
            name: "Daily check",
            room_id: "ops",
            instruction,
            enabled: true,
            revision: 1,
            created_by_actor_id: "owner",
            created_at: created,
            updated_at: created,
            cadence: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
          }}
          running={false}
          showRoomBadge={showRoomBadge}
          tenantId="tenant"
          toggling={false}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(preview)).toBeVisible();
    expect(screen.queryByText(/Second line/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Daily check" }));
    expect(screen.getByText(/Second line/).textContent).toBe(instruction);
  },
);
