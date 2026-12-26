// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { getTranslation, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import AutomationsLookAroundTab from "./automations-look-around-tab";
import { CreateRoutineTargetDialog } from "./create-routine-target-dialog";
import { buildRoutineRoomLabels } from "./routines-model";

function creationLabels(rooms: readonly TeamHubRoomListItem[]) {
  return buildRoutineRoomLabels(
    [],
    new Map(rooms.map((room) => [room.id, room])),
    getTranslation().t,
    rooms,
  );
}

function targets() {
  const runtime = createTestTeamHubRuntime();
  const sample = runtime.seed.tenantAgents[0]!;
  const agent = {
    ...sample,
    actor: { ...sample.actor, display_name: "New Agent" },
  };
  const room = runtime.seed.rooms[0]!;
  const direct = {
    ...room,
    id: "dm",
    kind: "direct" as const,
    direct_peer: agent.actor,
  };
  const channel = { ...room, channel: "wechat" as const, name: "WeChat" };
  return { runtime, agent, direct, channel };
}

afterEach(async () => {
  cleanup();
  await setLanguage("en");
});

describe.each([
  ["en", "New Agent", "WeChat"],
  ["zh-CN", "\u65b0 Agent", "\u5fae\u4fe1"],
] as const)("Automation targets in %s", (language, name, provider) => {
  it("names the Look Around heading, avatar and all five actions consistently", async () => {
    await setLanguage(language);
    const { runtime, agent, direct } = targets();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
      () => ({
        enabled: false,
        cadence_preset: "daily",
      }),
    );
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AutomationsLookAroundTab
              agents={[agent]}
              rooms={[direct]}
              tenantId={runtime.seed.tenant.id}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const target = new RegExp(name);
    expect(await screen.findByRole("switch", { name: target })).toBeVisible();
    expect(screen.getByRole("heading", { name })).toHaveAttribute(
      "title",
      name,
    );
    expect(screen.getByRole("img", { name: target })).toBeVisible();
    expect(screen.getByRole("link", { name: target })).toBeVisible();
    expect(screen.getByRole("textbox", { name: target })).toBeVisible();
    expect(screen.getAllByRole("button", { name: target })).toHaveLength(2);
  });

  it("filters by the displayed target and selects the original Room", async () => {
    await setLanguage(language);
    const { direct, channel } = targets();
    const rooms = [direct, channel];
    const onSelect = vi.fn();
    render(
      <CreateRoutineTargetDialog
        labelsById={creationLabels(rooms)}
        onClose={vi.fn()}
        onSelect={onSelect}
        rooms={rooms}
      />,
    );
    const dialog = within(screen.getByRole("dialog"));
    const search = dialog.getByRole("textbox");
    expect(dialog.getByText(name)).toBeVisible();
    expect(dialog.getByText(provider)).toBeVisible();
    expect(dialog.getByRole("img", { name: new RegExp(name) })).toBeVisible();
    fireEvent.change(search, { target: { value: name.toLowerCase() } });
    expect(dialog.getByText(name)).toBeVisible();
    expect(dialog.queryByText(provider)).toBeNull();
    fireEvent.change(search, { target: { value: provider } });
    expect(dialog.queryByText(name)).toBeNull();
    fireEvent.click(dialog.getByText(provider));
    expect(onSelect).toHaveBeenCalledWith(channel);
    fireEvent.change(search, { target: { value: "new agent" } });
    fireEvent.click(dialog.getByText(name));
    expect(onSelect).toHaveBeenLastCalledWith(direct);
  });
});

it("keeps localized name collisions distinct through picker search and selection", async () => {
  await setLanguage("zh-CN");
  const { direct } = targets();
  const other = {
    ...direct,
    id: "dm-2",
    direct_peer: {
      ...direct.direct_peer,
      id: "peer-2",
      display_name: "\u65b0 Agent",
    },
  };
  const rooms = [other, direct];
  const onSelect = vi.fn();
  render(
    <CreateRoutineTargetDialog
      labelsById={creationLabels(rooms)}
      onClose={vi.fn()}
      onSelect={onSelect}
      rooms={rooms}
    />,
  );
  const dialog = within(screen.getByRole("dialog"));
  const search = dialog.getByRole("textbox");
  expect(dialog.getByText("\u65b0 Agent #1")).toBeVisible();
  expect(dialog.getByText("\u65b0 Agent #2")).toBeVisible();
  fireEvent.change(search, { target: { value: "new agent" } });
  expect(dialog.getByText("\u65b0 Agent #1")).toBeVisible();
  expect(dialog.queryByText("\u65b0 Agent #2")).toBeNull();
  fireEvent.change(search, { target: { value: "#2" } });
  fireEvent.click(dialog.getByRole("button", { name: /Agent #2/ }));
  expect(onSelect.mock.calls[0]?.[0]).toBe(other);
});
