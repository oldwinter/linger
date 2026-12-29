// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import AutomationsLookAroundTab from "./automations-look-around-tab";

it("reserves space for the agent name before wrapping the Look Around controls", async () => {
  const runtime = createTestTeamHubRuntime();
  const sample = runtime.seed.tenantAgents[0]!;
  const name = "Release Auditor";
  const agent = {
    ...sample,
    actor: { ...sample.actor, display_name: name },
  };
  const direct = {
    ...runtime.seed.rooms[0]!,
    kind: "direct" as const,
    direct_peer: agent.actor,
  };
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/look-around",
    () => ({ enabled: true, cadence_preset: "daily" }),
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

  const toggle = await screen.findByRole("switch", { name: /Release Auditor/ });
  const actions = toggle.parentElement!;
  const header = actions.parentElement!;
  const heading = within(header).getByRole("heading", { name });
  // jsdom has no layout engine. Check both wrap points and the name's
  // preferred width, since a zero flex basis lets controls take the whole row.
  expect(header).toHaveClass("flex", "flex-wrap");
  expect(heading.closest(".basis-64")?.parentElement).toBe(header);
  expect(heading).toHaveAttribute("title", name);
  expect(actions).toHaveClass("flex-wrap", "max-w-full");
  expect(within(actions).getByRole("button")).toHaveAccessibleName(
    /Release Auditor/,
  );
  expect(within(actions).getByRole("link")).toHaveAccessibleName(
    /Release Auditor/,
  );
});
