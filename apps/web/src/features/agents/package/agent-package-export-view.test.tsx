// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentPackageExportView } from "./agent-package-export-view";

it("clears a matching Agent filter in place and retains selection", async () => {
  const runtime = createTestTeamHubRuntime();
  const base = runtime.seed.tenantAgents[0]!;
  const agents = Array.from({ length: 7 }, (_, index) => ({
    ...base,
    actor: {
      ...base.actor,
      id: `agent-${index}`,
      display_name: `Helper ${index}`,
    },
    agent_management_id: `mgmt-${index}`,
    created_by: runtime.seed.identity.actors[0],
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: agents,
  }));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AgentPackageExportView tenantId="tenant-northstar" />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  const search = await screen.findByTestId("export-agent-search");
  fireEvent.change(search, { target: { value: "Helper 2" } });
  expect(screen.getByText("Showing 1 of 7")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
  expect(screen.getAllByTestId(/^export-agent-row-/u)).toHaveLength(7);
  expect(screen.getByText("7 of 7 selected")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
  client.clear();
});

it("keeps decorative Agent avatars out of export checkbox accessible names", async () => {
  const runtime = createTestTeamHubRuntime();
  const base = runtime.seed.tenantAgents[0]!;
  const agent = {
    ...base,
    actor: {
      ...base.actor,
      id: "agent-accessible-name",
      display_name: "Linger Another Me Antigravity",
    },
    agent_management_id: "mgmt-accessible-name",
    created_by: runtime.seed.identity.actors[0],
    skill_bindings: Array.from({ length: 20 }, (_, index) => ({
      skill_id: `skill-${index}`,
    })),
  };
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: [agent],
  }));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AgentPackageExportView tenantId="tenant-northstar" />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  const row = await screen.findByTestId(
    "export-agent-row-agent-accessible-name",
  );
  const checkbox = within(row).getByRole("checkbox");
  expect(checkbox).toHaveAccessibleName(/Linger Another Me Antigravity/);
  expect(checkbox).toHaveAccessibleName(/20 Skills/);
  expect(checkbox).not.toHaveAccessibleName(/avatar/iu);
  client.clear();
});

it("keeps the Chinese export checkbox accessible name free of avatar text", async () => {
  await setLanguage("zh-CN");
  const runtime = createTestTeamHubRuntime();
  const base = runtime.seed.tenantAgents[0]!;
  const agent = {
    ...base,
    actor: {
      ...base.actor,
      id: "agent-accessible-name-zh",
      display_name: "Linger Another Me Antigravity",
    },
    agent_management_id: "mgmt-accessible-name-zh",
    created_by: runtime.seed.identity.actors[0],
    skill_bindings: Array.from({ length: 20 }, (_, index) => ({
      skill_id: `skill-${index}`,
    })),
  };
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: [agent],
  }));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <AgentPackageExportView tenantId="tenant-northstar" />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  const row = await screen.findByTestId(
    "export-agent-row-agent-accessible-name-zh",
  );
  const checkbox = within(row).getByRole("checkbox");
  expect(checkbox).toHaveAccessibleName(/Linger Another Me Antigravity/);
  expect(checkbox).toHaveAccessibleName(/20 \u4e2a Skill/);
  expect(checkbox).not.toHaveAccessibleName(/\u5934\u50cf/);
  client.clear();
  await setLanguage("en");
});
