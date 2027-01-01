import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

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

  it("blocks same-tick double-click on Delete Skill, redacts ENOENT/socket details, and unlocks for retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const now = "2026-12-01T00:00:00Z";
    const ownerSkill = {
      access_scope: "owner" as const,
      availability: "active" as const,
      config_schema: {},
      created_at: now,
      created_by_actor_id: "actor-jenny",
      description: "Owner custom skill.",
      file_count: 1,
      manifest_version: "1.0.0",
      name: "delete-lock-skill",
      owner_actor_id: "actor-jenny",
      package_name: "delete-lock-skill",
      package_sha256: "b".repeat(64),
      size_bytes: 128,
      skill_id: "skill-delete-lock",
      tenant_id: "tenant-northstar",
      updated_at: now,
      updated_by_actor_id: "actor-jenny",
    };
    runtime.seed.skillManifests = [ownerSkill];
    let releaseFirstDelete!: () => void;
    let deleteCount = 0;
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}",
      async () => {
        deleteCount += 1;
        if (deleteCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstDelete = resolve;
          });
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            "ENOENT: open /var/run/secret.sock",
          );
        }
        runtime.seed.skillManifests = [];
        return undefined;
      },
    );

    renderSkillsPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete Skill" }),
    );
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: "Delete Skill",
    });

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteCount).toBe(1));
    releaseFirstDelete();

    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Skill could not be deleted.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
    expect(deleteCount).toBe(1);

    await waitFor(() => expect(confirmBtn).toBeEnabled());
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteCount).toBe(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("handles 200 OK null skill-bindings and redacts TypeError/errno while preserving domain errors", async () => {
    const runtime = createTestTeamHubRuntime();
    const now = "2026-12-01T00:00:00Z";
    const ownerSkill = {
      access_scope: "owner" as const,
      availability: "active" as const,
      config_schema: {},
      created_at: now,
      created_by_actor_id: "actor-jenny",
      description: "Binding null test skill.",
      file_count: 1,
      manifest_version: "1.0.0",
      name: "bind-null-skill",
      owner_actor_id: "actor-jenny",
      package_name: "bind-null-skill",
      package_sha256: "c".repeat(64),
      size_bytes: 128,
      skill_id: "skill-bind-null",
      tenant_id: "tenant-northstar",
      updated_at: now,
      updated_by_actor_id: "actor-jenny",
    };
    runtime.seed.skillManifests = [ownerSkill];
    let returnNullBindings = false;
    let putBindingsCount = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      () => {
        if (returnNullBindings) {
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return { binding_version: 3, items: [] };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      () => {
        putBindingsCount += 1;
        if (putBindingsCount === 1) {
          return teamHubErrorResponse(
            500,
            "STORAGE_UNAVAILABLE",
            "ENOENT: open /var/run/secret.sock",
          );
        }
        return teamHubErrorResponse(
          409,
          "CONFLICT",
          "Skill binding version conflict.",
        );
      },
    );

    renderSkillsPage(runtime);
    const toggle = (await screen.findAllByRole("switch"))[0]!;

    // 1st click: GET skill-bindings returns 200 OK null -> sanitized localized alert, no V8 TypeError leak.
    returnNullBindings = true;
    fireEvent.click(toggle);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Skill binding could not be updated.");
    expect(alert.textContent).not.toMatch(
      /TypeError|Cannot read properties|binding_version/i,
    );
    expect(putBindingsCount).toBe(0);

    // 2nd click: PUT fails with ENOENT socket path -> redacted to localized fallback.
    returnNullBindings = false;
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(putBindingsCount).toBe(1));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Skill binding could not be updated.",
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(
      /ENOENT|secret\.sock/i,
    );

    // 3rd click: clean domain conflict message is preserved.
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(putBindingsCount).toBe(2));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Skill binding version conflict.",
    );
  });

  it("renders Library and By Agent tabs cleanly when actor.display_name is null and runtime_type is an object", async () => {
    const runtime = createTestTeamHubRuntime();
    const now = "2026-12-01T00:00:00Z";
    runtime.seed.skillManifests = [
      {
        access_scope: "owner" as const,
        availability: "active" as const,
        config_schema: {},
        created_at: now,
        created_by_actor_id: "actor-jenny",
        description: "Crash guard check.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "avatar-guard-skill",
        owner_actor_id: "actor-jenny",
        package_name: "avatar-guard-skill",
        package_sha256: "d".repeat(64),
        size_bytes: 128,
        skill_id: "skill-avatar-guard",
        tenant_id: "tenant-northstar",
        updated_at: now,
        updated_by_actor_id: "actor-jenny",
      },
    ];
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        null,
        {
          ...runtime.seed.tenantAgents[0]!,
          actor: {
            ...runtime.seed.tenantAgents[0]!.actor,
            display_name: null,
            id: "actor-malformed-1",
          },
          runtime: {
            model: "model-1",
            placement: {
              computer_id: "comp-1",
              runtime_type: { bad: true },
              type: "local",
            },
          },
        },
        {
          ...runtime.seed.tenantAgents[0]!,
          actor: {
            ...runtime.seed.tenantAgents[0]!.actor,
            display_name: { bad: true },
            id: "actor-malformed-2",
          },
          runtime: {
            model: "model-1",
            placement: {
              computer_id: "comp-1",
              runtime_type: 999,
              type: "local",
            },
          },
        },
      ],
      page: { has_more: false },
    }));

    renderSkillsPage(runtime);
    expect(await screen.findByText("actor-malformed-1")).toBeVisible();
    expect(screen.getByText("actor-malformed-2")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "By Agent" }));
    expect(
      await screen.findByRole("button", { name: /actor-malformed-1/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /actor-malformed-2/ }),
    ).toBeVisible();
  });
});
