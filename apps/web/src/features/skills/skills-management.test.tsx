import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";

import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  readRecentSkillKeys,
  recordRecentSkillKey,
} from "./skill-recent-storage";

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

describe("SkillsSettingsPage", () => {
  it("inspects verified SKILL.md content, edits inline, and publishes a new version", async () => {
    const runtime = createTestTeamHubRuntime();
    let bindingVersion = 1;
    let currentManifestVersion = "1.0.0";
    const uploadedPayloads: unknown[] = [];

    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Review pull requests carefully.",
        file_count: 2,
        manifest_version: "1.0.0",
        name: "review-changes",
        owner_actor_id: "actor-jenny",
        package_name: "review-changes",
        package_sha256: "a".repeat(64),
        size_bytes: 512,
        skill_id: "skill-review-changes",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-01T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: bindingVersion,
        items:
          params.agentId === "actor-codex"
            ? [
                {
                  agent_actor_id: "actor-codex",
                  binding_version: bindingVersion,
                  config: {},
                  enabled: true,
                  id: "binding-review",
                  skill: {
                    manifest_version: currentManifestVersion,
                    skill_id: "skill-review-changes",
                  },
                  tenant_id: "tenant-northstar",
                  updated_at: "2026-12-01T00:00:00Z",
                  updated_by_actor_id: "actor-jenny",
                },
              ]
            : [],
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages",
      ({ body, params }) => {
        uploadedPayloads.push({ agentId: params.agentId, body });
        bindingVersion += 1;
        currentManifestVersion = "1.0.1";
        runtime.seed.skillManifests = [
          ...runtime.seed.skillManifests,
          {
            access_scope: "owner",
            availability: "active",
            config_schema: {},
            created_at: "2026-12-02T00:00:00Z",
            created_by_actor_id: "actor-jenny",
            description: "Updated review instructions.",
            file_count: 1,
            manifest_version: "1.0.1",
            name: "review-changes",
            owner_actor_id: "actor-jenny",
            package_name: "review-changes",
            package_sha256: "b".repeat(64),
            size_bytes: 256,
            skill_id: "skill-review-changes",
            tenant_id: "tenant-northstar",
            updated_at: "2026-12-02T00:00:00Z",
            updated_by_actor_id: "actor-jenny",
          },
        ];
        return {
          agent_actor_id: params.agentId,
          binding_version: bindingVersion,
          config: {},
          enabled: true,
          id: "binding-review",
          skill: {
            manifest_version: currentManifestVersion,
            skill_id: "skill-review-changes",
          },
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-02T00:00:00Z",
          updated_by_actor_id: "actor-jenny",
        };
      },
    );

    renderSkillsPage(runtime);

    // Select /review-changes from the Library list.
    fireEvent.click(
      await screen.findByRole("button", { name: /\/review-changes/i }),
    );

    // Inspects verified SKILL.md content from the new endpoint.
    expect(
      await screen.findByText(/# review-changes/i, undefined, {
        timeout: 5_000,
      }),
    ).toBeVisible();
    expect(screen.getByText("Package files (1)")).toBeVisible();

    // Edits SKILL.md inline and publishes v1.0.1.
    fireEvent.click(screen.getByRole("button", { name: "Edit SKILL.md" }));
    const editor = screen.getByLabelText<HTMLTextAreaElement>("SKILL.md");
    fireEvent.change(editor, {
      target: {
        value:
          '---\nname: review-changes\ndescription: "Updated review instructions."\n---\n\n# Updated\n',
      },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );

    expect(
      await screen.findByText("Published v1.0.1.", undefined, {
        timeout: 5_000,
      }),
    ).toBeVisible();
    expect(uploadedPayloads).toHaveLength(1);
  });

  it("scans inherited local Computer Skills across Codex, Claude Code, Pi, and Antigravity", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.localComputers = [
      {
        ...runtime.seed.localComputers[0]!,
        computer_id: "computer-jenny-mac",
        display_name: "Jenny Mac",
        runtimes: [
          {
            models: [],
            status: "ready",
            type: "codex",
          },
          {
            models: [],
            status: "ready",
            type: "claude",
          },
          {
            models: [],
            status: "ready",
            type: "pi",
          },
          {
            models: [],
            status: "ready",
            type: "antigravity",
          },
        ],
        status: "online",
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 1,
        items: [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      ({ body, params }) => {
        const runtimeType = (body as { runtime_type: string }).runtime_type;
        return {
          computer_id: params.computerId,
          expires_at: "2026-12-10T00:00:00Z",
          items:
            runtimeType === "antigravity"
              ? [
                  {
                    candidate_ref: "cand-agy-1",
                    description: "Sketch types before code.",
                    file_count: 2,
                    importability: "unsupported" as const,
                    manifest_excerpt:
                      "---\nname: architect\ndescription: Sketch types before code.\n---\n",
                    name: "architect",
                    native_enabled: true,
                    native_source: "antigravity",
                    normalizations: [],
                    package_sha256: "c".repeat(64),
                    risk_flags: ["contains_scripts"],
                    size_bytes: 1200,
                  },
                ]
              : runtimeType === "pi"
                ? [
                    {
                      candidate_ref: "cand-pi-1",
                      description: "Pi local workflow helper.",
                      file_count: 1,
                      importability: "ready" as const,
                      name: "pi-helper",
                      native_enabled: true,
                      native_source: "pi",
                      normalizations: [],
                      package_sha256: "d".repeat(64),
                      risk_flags: [],
                      size_bytes: 600,
                    },
                  ]
                : [],
          runtime_type: runtimeType as "antigravity",
          scan_id: `scan-${runtimeType}`,
        };
      },
    );

    renderSkillsPage(runtime);
    fireEvent.click(
      await screen.findByRole("tab", { name: "Local Computers" }),
    );

    expect(await screen.findByText("/architect")).toBeVisible();
    expect(screen.getByText("/pi-helper")).toBeVisible();
    expect(screen.getByText("Contains scripts")).toBeVisible();

    // Filter down to Antigravity harness only.
    const harnessFilters = screen.getByRole("group", { name: "All harnesses" });
    fireEvent.click(
      within(harnessFilters).getByRole("button", { name: "Antigravity" }),
    );
    expect(screen.getByText("/architect")).toBeVisible();
    expect(screen.queryByText("/pi-helper")).not.toBeInTheDocument();

    // Preview SKILL.md excerpt on the scanned Antigravity skill.
    fireEvent.click(screen.getByRole("button", { name: "Preview SKILL.md" }));
    expect(screen.getByText(/name: architect/)).toBeVisible();
  });
});

describe("MessageMarkdown skill segment pills", () => {
  it("renders structured skill segments as styled inline Skill pills", () => {
    render(
      <MessageMarkdown
        authorKind="human"
        body="/review-changes inspect this PR"
        segments={[
          {
            content: "/review-changes",
            manifest_version: "1.0.0",
            skill_id: "skill-review-changes",
            target: "actor-codex",
            type: "skill",
          },
          {
            content: " inspect this PR",
            type: "text",
          },
        ]}
      />,
    );

    const pill = screen
      .getByText("/review-changes")
      .closest("[data-reference-kind='skill']");
    expect(pill).toBeTruthy();
    expect(pill).toHaveAttribute("data-skill-id", "skill-review-changes");
    expect(pill).toHaveAttribute("title", "/review-changes (v1.0.0)");
  });
});

describe("skill-recent-storage", () => {
  it("persists, deduplicates, moves to front, and caps recent skill keys per tenant", () => {
    window.localStorage.clear();
    expect(readRecentSkillKeys("tenant-a")).toEqual([]);

    for (let i = 1; i <= 14; i += 1) {
      recordRecentSkillKey("tenant-a", `skill-${i}\u00001.0.0`);
    }
    const afterMany = readRecentSkillKeys("tenant-a");
    expect(afterMany).toHaveLength(12);
    expect(afterMany[0]).toBe("skill-14\u00001.0.0");

    // Recording an older key moves it to the front without duplicates.
    const moved = recordRecentSkillKey("tenant-a", "skill-10\u00001.0.0");
    expect(moved[0]).toBe("skill-10\u00001.0.0");
    expect(moved.filter((key) => key === "skill-10\u00001.0.0")).toHaveLength(
      1,
    );
    // Tenant storage is isolated.
    expect(readRecentSkillKeys("tenant-b")).toEqual([]);
  });
});
