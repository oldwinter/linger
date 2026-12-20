import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { buildAgentIdentityMenuSections } from "@/features/helpers/room-helper-host";
import { translate } from "@/i18n/language";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { RoomHeaderIdentityPill } from "./room-header-identity";

const STUDIO_COMPUTER: AgentComputerIdentity = {
  computer: {
    computerId: "comp-studio",
    displayName: "Studio M4 Max",
    isRemoteTeammate: false,
    isThisComputer: false,
    online: true,
    shortLabel: "Studio M4 Max",
    tone: "rain",
  },
  runtimeType: "codex",
};

describe("RoomHeaderIdentityPill mobile layout (#1443) and Wave 2 Agent menu", () => {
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

  it("renders sectioned Agent lifecycle actions inside the identity capsule menu with voiceRisk and danger sink", () => {
    const onEditHelper = vi.fn();
    const onTeachTask = vi.fn();
    const onExportAgent = vi.fn();
    const onArchiveHelper = vi.fn();
    const onDeleteAgent = vi.fn();

    const sections = buildAgentIdentityMenuSections({
      canDeleteAgent: true,
      canExportAgent: true,
      helperCanArchive: true,
      helperCanEdit: true,
      onArchiveHelper,
      onDeleteAgent,
      onEditHelper,
      onExportAgent,
      onTeachTask,
      roomName: "Codex Builder",
      t: translate,
    });

    render(
      <RoomHeaderIdentityPill
        agentMenuSections={sections}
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

    const trigger = screen.getByTestId("room-header-identity-menu-trigger");
    expect(trigger).toHaveClass("size-8");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", {
      name: "Assistant actions for Codex Builder",
    });
    expect(
      within(menu).getByRole("group", { name: "Assistant “Codex Builder”" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("group", { name: "Lifecycle" }),
    ).toBeVisible();
    expect(menu.querySelector('[role="separator"]')).toHaveClass("border-t");

    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item).toHaveClass("min-h-9");
    }

    const teachItem = within(menu).getByRole("menuitem", {
      name: /Show Assistant How/,
    });
    expect(teachItem.querySelector("kbd")).toHaveTextContent("/teach");

    const archiveItem = within(menu).getByRole("menuitem", {
      name: /Archive this assistant…/,
    });
    expect(archiveItem).toHaveAttribute("data-voice-risk", "never");
    expect(archiveItem).toHaveTextContent(
      "Pause Automations and remove from active list; history stays readable",
    );

    const exportItem = within(menu).getByRole("menuitem", {
      name: "Export assistant config…",
    });
    expect(exportItem).toHaveAttribute("data-voice-risk", "never");

    const deleteItem = within(menu).getByRole("menuitem", {
      name: "Delete this assistant…",
    });
    expect(deleteItem).toHaveAttribute("data-voice-risk", "never");
    expect(deleteItem).toHaveClass("text-destructive");
    expect(items[items.length - 1]).toBe(deleteItem);

    fireEvent.click(deleteItem);
    expect(onDeleteAgent).toHaveBeenCalledOnce();
  });
});
