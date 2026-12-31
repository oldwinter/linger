import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SkillsSettingsPage } from "./skills-settings-page";

function renderSkillsPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const router = createMemoryRouter(
    [
      {
        element: <SkillsSettingsPage />,
        path: "/t/:tenantId/settings/skills",
      },
    ],
    {
      initialEntries: ["/t/tenant-northstar/settings/skills"],
    },
  );
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("SkillsSettingsPage resilience against malformed manifests and bindings", () => {
  it("renders healthy skills sorted and usable when manifests contain null, missing name/version, and non-string fields", async () => {
    const runtime = createTestTeamHubRuntime();
    const now = "2026-12-01T00:00:00Z";
    const healthyAlpha = {
      access_scope: "owner" as const,
      availability: "active" as const,
      config_schema: {},
      created_at: now,
      created_by_actor_id: "actor-jenny",
      description: "Alpha workflow helper.",
      file_count: 1,
      manifest_version: "1.0.0",
      name: "alpha-check",
      owner_actor_id: "actor-jenny",
      package_name: "alpha-check",
      package_sha256: "a".repeat(64),
      size_bytes: 256,
      skill_id: "skill-alpha",
      tenant_id: "tenant-northstar",
      updated_at: now,
      updated_by_actor_id: "actor-jenny",
    };
    const healthyZulu = {
      ...healthyAlpha,
      description: "Zulu deployment verifier.",
      manifest_version: "2.1.0",
      name: "zulu-deploy",
      package_name: "zulu-deploy",
      skill_id: "skill-zulu",
    };

    runtime.seed.skillManifests = [healthyAlpha, healthyZulu];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
      items: [
        null,
        "bad-entry",
        [],
        { skill_id: 123, name: "non-string-id", manifest_version: "1.0.0" },
        {
          access_scope: "tenant",
          availability: "active",
          created_at: null,
          description: { bad: true },
          file_count: "two",
          package_sha256: 42,
          size_bytes: Number.NaN,
          skill_id: "skill-missing-name-and-version",
        },
        {
          access_scope: "tenant",
          availability: "active",
          manifest_version: 999,
          name: null,
          package_name: null,
          skill_id: "skill-nonstring-name-and-version",
        },
        {
          ...healthyAlpha,
          created_at: "not-a-date",
          manifest_version: undefined,
        },
        healthyZulu,
        healthyAlpha,
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          ...runtime.seed.tenantAgents[0]!,
          skill_bindings: [
            null,
            { skill_id: null, name: null, manifest_version: null },
            {
              description: null,
              is_default: true,
              manifest_version: undefined,
              name: undefined,
              skill_id: "builtin-missing-fields",
            },
          ],
        },
      ],
      page: { has_more: false },
    }));

    renderSkillsPage(runtime);

    const list = await screen.findByRole("list", { name: "Library" });
    expect(await within(list).findByText("/alpha-check")).toBeVisible();
    expect(within(list).getByText("/zulu-deploy")).toBeVisible();
    expect(
      within(list).getByText("/skill-missing-name-and-version"),
    ).toBeVisible();

    // Selecting and searching healthy skills continues to work without crashing.
    fireEvent.click(within(list).getByText("/zulu-deploy"));
    expect(
      await screen.findByRole("heading", { name: "/zulu-deploy" }),
    ).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search Skills" });
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(within(list).getByText("/alpha-check")).toBeVisible();
    expect(within(list).queryByText("/zulu-deploy")).toBeNull();
  });
});
