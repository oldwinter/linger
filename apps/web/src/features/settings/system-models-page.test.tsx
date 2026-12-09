import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubSystemModelRouteList,
  TeamHubUpdateSystemModelRouteRequest,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SystemModelsPage } from "./system-models-page";

const computersFixture: TeamHubLocalComputerPage = {
  items: [
    {
      active_operations: 0,
      computer_id: "comp_studio",
      display_name: "Mac Studio",
      runtimes: [
        {
          models: [
            {
              id: "gemini-4-neon",
              is_default: true,
              label: "Gemini 4 Neon",
            },
          ],
          status: "ready",
          type: "antigravity",
        },
        {
          models: [
            {
              id: "gpt-5.4",
              is_default: true,
              label: "GPT-5.4",
            },
            {
              id: "gpt-5.4-mini",
              label: "GPT-5.4 Mini",
            },
          ],
          status: "ready",
          type: "codex",
        },
      ],
      status: "online",
      upgrade_required: false,
      workspace_grants: [],
    },
  ],
};

function routesFixture(): TeamHubSystemModelRouteList {
  return {
    another_me: {
      agent_actor_id: "actor_another_me",
      computer_id: "comp_studio",
      computer_name: "Mac Studio",
      local_runtime_type: "antigravity",
      runtime_model: "gemini-4-neon",
    },
    items: [
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "wiki",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "wiki_lint",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "memory",
      },
      {
        configured: {
          computer_id: "comp_removed",
          local_runtime_type: "codex",
          runtime_model: "gpt-5.4",
        },
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          fallback_reason: "computer_removed",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me_fallback",
        },
        mode: "custom",
        workload_kind: "profile_insight",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "voice",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "approval",
      },
    ],
  };
}

function renderSystemModelsPage(
  onPut?: (
    workloadKind: string,
    body: TeamHubUpdateSystemModelRouteRequest,
  ) => unknown,
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers",
    () => computersFixture,
  );
  runtime.server.on("GET", "/v0/tenants/{tenantId}/system-model-routes", () =>
    routesFixture(),
  );
  if (onPut) {
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/system-model-routes/{workloadKind}",
      ({ body, params }) =>
        onPut(
          params.workloadKind ?? "",
          body as TeamHubUpdateSystemModelRouteRequest,
        ),
    );
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: <SystemModelsPage />,
        path: "/t/:tenantId/settings/system-models",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/system-models"] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, runtime };
}

async function selectOption(label: string, optionName: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  const option = await screen.findByRole("option", { name: optionName });
  fireEvent.click(option);
}

describe("SystemModelsPage", () => {
  it("lists all six system workloads, displays Another Me default and fallback state, and saves a custom Wiki route", async () => {
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
              }
            : undefined,
        effective:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                computer_name: "Mac Studio",
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
                source: "custom" as const,
              }
            : {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "antigravity" as const,
                runtime_model: "gemini-4-neon",
                source: "another_me" as const,
              },
        mode: body.mode,
        updated_at: "2026-12-09T12:30:00Z",
        workload_kind: workloadKind,
      }),
    );

    renderSystemModelsPage(putSpy);

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Background models",
      }),
    ).toBeVisible();
    expect(await screen.findByText("Wiki compiler")).toBeVisible();
    expect(screen.getByText("Wiki nightly lint")).toBeVisible();
    expect(screen.getByText("Personal Memory")).toBeVisible();
    expect(screen.getByText("Profile & insights")).toBeVisible();
    expect(screen.getByText("Voice & meeting notes")).toBeVisible();
    expect(screen.getByText("Permission review")).toBeVisible();

    // Fallback state on Profile & insights is surfaced clearly.
    expect(screen.getByText("Fallback to Another Me")).toBeVisible();
    expect(
      screen.getByText(
        "Configured Computer is no longer available; running on Another Me instead.",
      ),
    ).toBeVisible();

    // Switch Wiki compiler to a custom Codex + GPT-5.4 + Medium route.
    await selectOption(
      "Routing mode for Wiki compiler",
      "Custom Runtime & model",
    );
    await selectOption("Runtime for Wiki compiler", "Codex");
    await selectOption("Model for Wiki compiler", "GPT-5.4");
    await selectOption("Thinking effort for Wiki compiler", "Medium");

    const wikiCard = screen
      .getByText("Wiki compiler")
      .closest("article") as HTMLElement;
    fireEvent.click(within(wikiCard).getByRole("button", { name: "Save" }));

    expect(
      await within(wikiCard).findByText("Saved route for Wiki compiler."),
    ).toBeVisible();
    expect(putSpy).toHaveBeenCalledWith("wiki", {
      computer_id: "comp_studio",
      local_runtime_type: "codex",
      mode: "custom",
      runtime_model: "gpt-5.4",
      runtime_reasoning_effort: "medium",
    });
    expect(within(wikiCard).getByText("Custom route")).toBeVisible();
    expect(
      within(wikiCard).getByText("Mac Studio · Codex · gpt-5.4"),
    ).toBeVisible();

    // Reset back to Follow Another Me.
    fireEvent.click(
      within(wikiCard).getByRole("button", { name: "Follow Another Me" }),
    );
    await vi.waitFor(() =>
      expect(putSpy).toHaveBeenLastCalledWith("wiki", {
        mode: "follow_another_me",
      }),
    );
    expect(
      await within(wikiCard).findByText("Following Another Me"),
    ).toBeVisible();
  });
});
