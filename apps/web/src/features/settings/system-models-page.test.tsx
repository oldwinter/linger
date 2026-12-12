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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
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

    // Default target summary card shows the shared Another Me route once.
    const defaultSection = screen.getByRole("region", {
      name: "Default target (Another Me)",
    });
    expect(
      within(defaultSection).getByText(
        "Mac Studio · Antigravity · gemini-4-neon",
      ),
    ).toBeVisible();

    // Inherited rows omit the redundant badge and repeated Active target line.
    const wikiCard = screen
      .getByText("Wiki compiler")
      .closest("article") as HTMLElement;
    expect(within(wikiCard).queryByText("Following Another Me")).toBeNull();
    expect(within(wikiCard).queryByText("Active target:")).toBeNull();
    expect(
      within(wikiCard).queryByText("Mac Studio · Antigravity · gemini-4-neon"),
    ).toBeNull();
    expect(wikiCard).not.toHaveClass("bg-muted/20");

    // Fallback state on Profile & insights is surfaced clearly with explicit target and accent tint.
    const profileCard = screen
      .getByText("Profile & insights")
      .closest("article") as HTMLElement;
    expect(profileCard).toHaveClass("bg-muted/20");
    expect(
      within(profileCard).getByText("Fallback to Another Me"),
    ).toBeVisible();
    expect(within(profileCard).getByText("Active target:")).toBeVisible();
    expect(
      within(profileCard).getByText("Mac Studio · Antigravity · gemini-4-neon"),
    ).toBeVisible();
    expect(
      within(profileCard).getByText(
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
    expect(wikiCard).toHaveClass("bg-muted/20");
    expect(within(wikiCard).getByText("Custom route")).toBeVisible();
    expect(within(wikiCard).getByText("Active target:")).toBeVisible();
    expect(
      within(wikiCard).getByText("Mac Studio · Codex · gpt-5.4"),
    ).toBeVisible();

    // Reset back to Follow Another Me: redundant badge, Active target, and accent tint disappear.
    fireEvent.click(
      within(wikiCard).getByRole("button", { name: "Follow Another Me" }),
    );
    await vi.waitFor(() =>
      expect(putSpy).toHaveBeenLastCalledWith("wiki", {
        mode: "follow_another_me",
      }),
    );
    await vi.waitFor(() =>
      expect(
        within(wikiCard).getByRole("combobox", {
          name: "Routing mode for Wiki compiler",
        }),
      ).toHaveValue("follow_another_me"),
    );
    expect(within(wikiCard).queryByText("Custom route")).toBeNull();
    expect(within(wikiCard).queryByText("Following Another Me")).toBeNull();
    expect(within(wikiCard).queryByText("Active target:")).toBeNull();
    expect(wikiCard).not.toHaveClass("bg-muted/20");
  });

  it("rolls back to server state without wedging when resetting a custom route to Follow Another Me fails, and allows immediate retry", async () => {
    let attempts = 0;
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL", message: "boom" },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 500,
            },
          );
        }
        return {
          effective: {
            computer_id: "comp_studio",
            computer_name: "Mac Studio",
            local_runtime_type: "antigravity" as const,
            runtime_model: "gemini-4-neon",
            source: "another_me" as const,
          },
          mode: body.mode,
          updated_at: "2026-12-10T02:20:00Z",
          workload_kind: workloadKind,
        };
      },
    );

    renderSystemModelsPage(putSpy);

    const profileCard = (await screen.findByText("Profile & insights")).closest(
      "article",
    ) as HTMLElement;
    const modeSelect = within(profileCard).getByRole("combobox", {
      name: "Routing mode for Profile & insights",
    });
    expect(modeSelect).toHaveValue("custom");

    // Attempt reset via the mode dropdown -> server fails with HTTP 500.
    await selectOption(
      "Routing mode for Profile & insights",
      "Follow Another Me",
    );

    expect(await within(profileCard).findByRole("alert")).toHaveTextContent(
      "Couldn't save route. Check the selected Computer and try again.",
    );
    // Card must roll back to confirmed server state instead of wedging.
    expect(modeSelect).toHaveValue("custom");
    expect(
      within(profileCard).getByRole("button", { name: "Follow Another Me" }),
    ).toBeEnabled();
    expect(
      within(profileCard).getByRole("combobox", {
        name: "Computer for Profile & insights",
      }),
    ).toBeVisible();

    // Retry immediately via the mode dropdown and confirm recovery.
    await selectOption(
      "Routing mode for Profile & insights",
      "Follow Another Me",
    );

    await vi.waitFor(() => expect(modeSelect).toHaveValue("follow_another_me"));
    expect(
      within(profileCard).queryByText("Fallback to Another Me"),
    ).toBeNull();
    expect(within(profileCard).queryByText("Following Another Me")).toBeNull();
    expect(within(profileCard).queryByText("Active target:")).toBeNull();
    expect(profileCard).not.toHaveClass("bg-muted/20");
    expect(putSpy).toHaveBeenCalledTimes(2);
  });

  it("renders associated visible field labels in a 2-column grid and uses localized punctuation in EN and zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          ...computersFixture.items[0]!,
          display_name: "E2E Computer",
          runtimes: [
            {
              models: [],
              status: "not_installed" as const,
              type: "codex" as const,
            },
          ],
          status: "offline" as const,
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/system-model-routes", () =>
      routesFixture(),
    );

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

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const profileCard = (await screen.findByText("Profile & insights")).closest(
      "article",
    ) as HTMLElement;
    expect(within(profileCard).getByText("Active target:")).toBeVisible();

    for (const labelText of [
      "Computer",
      "Runtime",
      "Model",
      "Thinking effort",
    ]) {
      const label = within(profileCard).getByText(labelText, {
        selector: "label",
      });
      const htmlFor = label.getAttribute("for");
      expect(htmlFor).toBeTruthy();
      expect(profileCard.querySelector(`#${CSS.escape(htmlFor!)}`)).toHaveRole(
        "combobox",
      );
    }

    const customGrid = profileCard.querySelector(".sm\\:grid-cols-2");
    expect(customGrid).not.toBeNull();
    expect(customGrid).not.toHaveClass("lg:grid-cols-4");

    expect(
      within(profileCard).getByRole("combobox", {
        name: "Computer for Profile & insights",
      }),
    ).toHaveTextContent("E2E Computer (offline)");
    expect(
      within(profileCard).getByRole("combobox", {
        name: "Runtime for Profile & insights",
      }),
    ).toHaveTextContent("Codex (not ready)");

    unmount();

    await setLanguage("zh-CN");
    try {
      const zhQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const zhRouter = createMemoryRouter(
        [
          {
            element: <SystemModelsPage />,
            path: "/t/:tenantId/settings/system-models",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/settings/system-models"] },
      );
      render(
        <QueryClientProvider client={zhQueryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={zhRouter} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const zhCard = (
        await screen.findByText(zhCN.systemModels.workloadProfileInsightTitle)
      ).closest("article") as HTMLElement;
      expect(
        within(zhCard).getByText(zhCN.systemModels.effectiveTargetLabel),
      ).toBeVisible();
      expect(zhCN.systemModels.effectiveTargetLabel).toContain("\uff1a");
      expect(zhCN.systemModels.effectiveTargetLabel).not.toContain(":");
      expect(
        within(zhCard).getByText(zhCN.systemModels.computerFieldLabel, {
          selector: "label",
        }),
      ).toBeVisible();
      expect(
        within(zhCard).getByText(zhCN.systemModels.effortFieldLabel, {
          selector: "label",
        }),
      ).toBeVisible();

      const computerSelect = within(zhCard).getByRole("combobox", {
        name: zhCN.systemModels.computerLabel.replace(
          "{workload}",
          zhCN.systemModels.workloadProfileInsightTitle,
        ),
      });
      expect(computerSelect).toHaveTextContent(
        "E2E Computer\uff08\u79bb\u7ebf\uff09",
      );
      expect(computerSelect.textContent).not.toContain(" \uff08");
    } finally {
      resetLanguageForTest();
    }
  });
});
