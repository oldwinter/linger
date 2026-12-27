import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ContextType } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { BackgroundCardSlot } from "./background-card-slot";

afterEach(cleanup);
const route = "/v0/tenants/{tenantId}/agents/{agentId}/background-card";
function mount(helper: boolean, sponsor: boolean, kind = "direct") {
  const runtime = createTestTeamHubRuntime();
  const read = vi.fn(() => ({
    content: "Weekly brief",
    source_id: "note",
    can_edit: sponsor,
  }));
  const write = vi.fn(() => ({
    content: "Updated brief",
    source_id: "next",
    can_edit: true,
  }));
  runtime.server.on("GET", route, read).on("PUT", route, write);
  const agent = {
    actor: { id: "assistant" },
    created_by: { id: "owner" },
    status: "active",
    agent_type: "general",
    helper_purpose: helper ? "on_demand_qa" : undefined,
  } as TeamHubTenantAgent;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <BackgroundCardSlot
          accountId="account"
          tenantId="tenant"
          currentActorId={sponsor ? "owner" : "peer"}
          directAgent={agent}
          room={{ kind } as TeamHubRoom}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { read, write, runtime };
}
it.each([false, true])(
  "shows a collapsed background card and saves only its note (Helper %s)",
  async (helper) => {
    const { read, runtime } = mount(helper, true);
    const toggle = await screen.findByRole(
      "button",
      { name: "Background card" },
      { timeout: 5000 },
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit background" }),
    );
    const area = screen.getByRole("textbox");
    expect(area).toHaveValue("Weekly brief");
    fireEvent.change(area, { target: { value: "\u{1F33F}".repeat(2401) } });
    expect(
      screen.getByRole("button", { name: "Save background" }),
    ).toBeDisabled();
    fireEvent.change(area, { target: { value: "Updated brief" } });
    fireEvent.click(screen.getByRole("button", { name: "Save background" }));
    expect(
      await screen.findByText("Updated brief", { selector: "p" }),
    ).toBeVisible();
    expect(await runtime.server.requestsTo("PUT", route)[0]!.json()).toEqual({
      expected_source_id: "note",
      content: "Updated brief",
    });
    fireEvent.click(toggle);
    expect(screen.queryByText("Updated brief")).toBeNull();
  },
);
it("does not offer edits to a direct peer", async () => {
  const { write } = mount(true, false);
  fireEvent.click(
    await screen.findByRole("button", { name: /Background card/ }),
  );
  expect(await screen.findByText("Weekly brief")).toBeVisible();
  expect(screen.getByText("Read only")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Edit background" })).toBeNull();
  expect(write).not.toHaveBeenCalled();
});
it("does not mount for a group room", () => {
  const { read } = mount(false, true, "room");
  expect(screen.queryByText("Background card")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("does not mount above direct chats in Everyday Mode", () => {
  const runtime = createTestTeamHubRuntime();
  const read = vi.fn(() => ({
    content: "Weekly brief",
    source_id: "note",
    can_edit: false,
  }));
  runtime.server.on("GET", route, read);
  const agent = {
    actor: { id: "assistant" },
    created_by: { id: "owner" },
    status: "active",
    agent_type: "general",
  } as TeamHubTenantAgent;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext.Provider
          value={
            { simple: true } as unknown as ContextType<typeof InterfaceContext>
          }
        >
          <BackgroundCardSlot
            accountId="account"
            tenantId="tenant"
            currentActorId="peer"
            directAgent={agent}
            room={{ kind: "direct" } as TeamHubRoom}
          />
        </InterfaceContext.Provider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("button", { name: /Background card/ })).toBeNull();
  expect(read).not.toHaveBeenCalled();
});
