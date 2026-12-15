import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { AgentComputerIdentity } from "./agent-computer-identity";
import { RoomHeaderIdentityPill } from "./room-header-identity";

const STUDIO_COMPUTER: AgentComputerIdentity = {
  computer: {
    computerId: "comp-studio",
    displayName: "Studio M4 Max",
    isRemoteTeammate: false,
    isThisComputer: false,
    online: true,
    paletteTone: "rain",
    shortLabel: "Studio M4 Max",
  },
  runtimeType: "codex",
};

describe("RoomHeaderIdentityPill mobile layout (#1443)", () => {
  it("clips the identity capsule and hides AgentHostTag below the sm breakpoint so the Agent name stays visible", () => {
    const { container } = render(
      <RoomHeaderIdentityPill
        detailsOpen={false}
        directAgentComputer={STUDIO_COMPUTER}
        headerPeer={{
          display_name: "Codex Builder",
          id: "actor-codex",
          kind: "agent",
          tenant_id: "tenant-1",
        }}
        members={[]}
        onOpenAgent={vi.fn()}
        onOpenSettings={vi.fn()}
        onTogglePanel={vi.fn()}
        roomName="Codex Builder"
      />,
    );

    const heading = screen.getByRole("heading", { name: "Codex Builder" });
    expect(heading).toBeVisible();
    const capsule = heading.parentElement;
    expect(capsule).toHaveClass("overflow-hidden");

    const hostTag = container.querySelector(
      '[data-agent-host-tag="comp-studio"]',
    );
    expect(hostTag).toBeTruthy();
    expect(hostTag).toHaveClass("hidden", "sm:inline-flex");
  });
});
