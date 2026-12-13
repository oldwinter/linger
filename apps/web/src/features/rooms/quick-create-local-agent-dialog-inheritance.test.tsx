import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { beforeEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgentCreateInput } from "@/features/teamhub/teamhub-types";
import {
  acceptDirectRooms,
  acceptTenantAgentCreation,
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { QuickCreateLocalAgentDialog } from "./quick-create-local-agent-dialog";

const AGENTS = "/v0/tenants/{tenantId}/agents";

beforeEach(() => sessionStorage.clear());

function setting(label: string) {
  return screen.getByRole("combobox", { name: label });
}

async function openSetting(label: string) {
  await waitFor(() => expect(setting(label)).toBeEnabled());
  fireEvent.click(setting(label));
  return screen.findByRole("listbox");
}

async function choose(label: string, name: string, status?: string) {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const list = await openSetting(label);
  fireEvent.click(
    await within(list).findByRole("option", {
      name: new RegExp(
        `^${escape(name)}${status ? `\\s*${escape(status)}` : ""}$`,
      ),
    }),
  );
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

function renderDialog(runtime: TestTeamHubRuntime) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <QuickCreateLocalAgentDialog
            tenantId="tenant-northstar"
            onClose={() => {}}
          />
        ),
        path: "/create-agent",
      },
      {
        element: <p>Agent chat ready</p>,
        path: "/t/:tenantId/rooms/:roomId/chat",
      },
    ],
    { initialEntries: ["/create-agent"] },
  );
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function runtimeWithLingerAndLocalPi() {
  const runtime = createTestTeamHubRuntime();
  acceptTenantAgentCreation(runtime);
  acceptDirectRooms(runtime);

  const baseComputer = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...baseComputer,
      computer_id: "computer-pi-first",
      display_name: "Fallback Pi Mac",
      status: "online",
      runtimes: [
        {
          type: "pi",
          status: "ready",
          models: [
            {
              id: "Spark-X2.6-4B",
              label: "Spark X2.6 4B",
              is_default: true,
              allowed_reasoning_effort: ["low", "medium"],
            },
          ],
        },
      ],
      workspace_grants: [
        {
          grant_id: "grant-pi-first",
          label: "Pi Workspace",
          mode: "workspace-write",
        },
      ],
    },
    {
      ...baseComputer,
      computer_id: "computer-linger-mac",
      display_name: "Linger Mac",
      status: "online",
      runtimes: [
        {
          type: "pi",
          status: "ready",
          models: [
            {
              id: "Spark-X2.6-4B",
              label: "Spark X2.6 4B",
              is_default: true,
              allowed_reasoning_effort: ["low", "medium"],
            },
          ],
        },
        {
          type: "antigravity",
          status: "ready",
          models: [
            {
              id: "gemini-3-flash",
              label: "Gemini 3 Flash",
              is_default: true,
              allowed_reasoning_effort: ["low", "medium", "high"],
            },
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              allowed_reasoning_effort: ["low", "medium", "high", "xhigh"],
            },
          ],
        },
      ],
      workspace_grants: [
        {
          grant_id: "grant-linger-primary",
          label: "Primary Workspace",
          mode: "workspace-write",
        },
        {
          grant_id: "grant-linger-custom",
          label: "Custom Workspace",
          mode: "workspace-write",
        },
      ],
    },
  ];

  const baseAgent = runtime.seed.tenantAgents[0]!;
  runtime.seed.tenantAgents = [
    {
      ...baseAgent,
      actor: {
        ...baseAgent.actor,
        id: "actor-linger-anotherme",
        display_name: "Linger",
      },
      agent_type: "anotherme",
      runtime: {
        model: "gemini-4-neon",
        reasoning_effort: "xhigh",
        placement: {
          type: "local",
          computer_id: "computer-linger-mac",
          runtime_type: "antigravity",
          workspace_grant_id: "grant-linger-custom",
        },
      },
    },
  ];

  return runtime;
}

describe("QuickCreateLocalAgentDialog runtime inheritance", () => {
  it("pre-selects Another Me (Linger) computer, runtime, model, effort, and grant over the default pi runtime", async () => {
    const runtime = runtimeWithLingerAndLocalPi();
    renderDialog(runtime);

    await waitFor(() => {
      expect(setting("Local Computer")).toHaveTextContent("Linger Mac");
      expect(setting("Runtime")).toHaveTextContent("Antigravity");
      expect(setting("Model")).toHaveTextContent("Gemini 4 Neon");
      expect(setting("Thinking effort")).toHaveTextContent("Extra");
    });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Agent chat ready")).toBeVisible();

    const requests = runtime.server.requestsTo("POST", AGENTS);
    expect(requests).toHaveLength(1);
    const body = (await requests[0]!
      .clone()
      .json()) as TeamHubTenantAgentCreateInput;
    expect(body.runtime).toEqual({
      model: "gemini-4-neon",
      reasoning_effort: "xhigh",
      placement: {
        type: "local",
        computer_id: "computer-linger-mac",
        runtime_type: "antigravity",
        workspace_grant_id: "grant-linger-custom",
      },
    });
  });

  it("honors explicit user overrides instead of forcing Linger defaults", async () => {
    const runtime = runtimeWithLingerAndLocalPi();
    renderDialog(runtime);

    await waitFor(() => {
      expect(setting("Runtime")).toHaveTextContent("Antigravity");
    });

    await choose("Runtime", "Pi", "Ready");
    await waitFor(() => {
      expect(setting("Model")).toHaveTextContent("Spark X2.6 4B");
    });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Agent chat ready")).toBeVisible();

    const requests = runtime.server.requestsTo("POST", AGENTS);
    expect(requests).toHaveLength(1);
    const body = (await requests[0]!
      .clone()
      .json()) as TeamHubTenantAgentCreateInput;
    expect(body.runtime).toEqual({
      model: "Spark-X2.6-4B",
      reasoning_effort: "low",
      placement: {
        type: "local",
        computer_id: "computer-linger-mac",
        runtime_type: "pi",
        workspace_grant_id: "grant-linger-custom",
      },
    });
  });
});
