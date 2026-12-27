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

import { LocalSkillsPanel } from "./local-skills-panel";
import { SkillReferenceModal } from "./skill-reference-modal";
import { SkillsSettingsPage } from "./skills-settings-page";

function renderSkillsHub(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  initialEntry = "/t/tenant-northstar/settings/skills",
) {
  const router = createMemoryRouter(
    [
      {
        element: <SkillsSettingsPage />,
        path: "/t/:tenantId/settings/skills",
      },
    ],
    { initialEntries: [initialEntry] },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    router,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("Phase 2B Skills standalone lifecycle, local import, and fallback preview", () => {
  it("creates a standalone Skill with 0 Agents in the tenant and selects it in the Library", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.tenantAgents = [];
    runtime.seed.skillManifests = [];

    let publishCalls = 0;
    runtime.server.on("POST", "/v0/tenants/{tenantId}/skill-manifests", () => {
      publishCalls += 1;
      const created = {
        access_scope: "owner" as const,
        availability: "active" as const,
        config_schema: {},
        created_at: "2026-12-20T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Zero-agent standalone audit checklist.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "zero-agent-audit",
        owner_actor_id: "actor-jenny",
        package_name: "zero-agent-audit",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-zero-agent",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-20T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      };
      runtime.seed.skillManifests = [created];
      return created;
    });

    renderSkillsHub(runtime);
    fireEvent.click(await screen.findByRole("button", { name: "New Skill" }));

    const dialog = await screen.findByRole("dialog", { name: "New Skill" });
    expect(
      within(dialog).getByText(
        /this Skill will be saved directly to your Library/i,
      ),
    ).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText("Skill name (slash slug)"), {
      target: { value: "zero-agent-audit" },
    });
    fireEvent.change(within(dialog).getByLabelText("Description"), {
      target: { value: "Zero-agent standalone audit checklist." },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create Skill" }),
    );

    await waitFor(() => expect(publishCalls).toBe(1));
    expect(
      await screen.findByText(
        'Skill "/zero-agent-audit" published to your Skill Library.',
      ),
    ).toBeVisible();
  });

  it("deletes a custom Skill with ConfirmDialog showing bound Agent count and hides Delete on platform Skills", async () => {
    const runtime = createTestTeamHubRuntime();
    const agent = runtime.seed.tenantAgents[0]!;
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-18T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Personal custom checklist.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "my-checklist",
        owner_actor_id: "actor-jenny",
        package_name: "my-checklist",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-custom-delete",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-18T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
      {
        access_scope: "platform",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Optional platform library Skill.",
        file_count: 2,
        manifest_version: "1.0.0",
        name: "superpowers",
        owner_actor_id: undefined,
        package_name: "superpowers",
        package_sha256: "b".repeat(64),
        size_bytes: 512,
        skill_id: "platform_superpowers",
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
        binding_version: 2,
        items:
          params.agentId === agent.actor.id
            ? [
                {
                  agent_actor_id: agent.actor.id,
                  binding_version: 2,
                  config: {},
                  enabled: true,
                  id: "bind-custom-1",
                  skill: {
                    manifest_version: "1.0.0",
                    skill_id: "skill-custom-delete",
                  },
                  tenant_id: "tenant-northstar",
                  updated_at: "2026-12-18T00:00:00Z",
                  updated_by_actor_id: "actor-jenny",
                },
              ]
            : [],
      }),
    );

    const deletedIds: string[] = [];
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}",
      ({ params }) => {
        deletedIds.push(params.skillId!);
        runtime.seed.skillManifests = runtime.seed.skillManifests.filter(
          (item) => item.skill_id !== params.skillId,
        );
        return new Response(null, { status: 204 });
      },
    );

    renderSkillsHub(
      runtime,
      "/t/tenant-northstar/settings/skills?tab=library&skill=platform_superpowers",
    );
    await screen.findByRole("heading", { name: "/superpowers" });
    expect(screen.queryByRole("button", { name: "Delete Skill" })).toBeNull();

    // Switch to personal custom Skill and delete it via ConfirmDialog.
    fireEvent.click(screen.getByRole("button", { name: /\/my-checklist/i }));
    const deleteBtn = await screen.findByRole("button", {
      name: "Delete Skill",
    });
    expect(deleteBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(deleteBtn);

    const confirm = await screen.findByRole("dialog", {
      name: "Delete /my-checklist?",
    });
    expect(
      within(confirm).getByText(
        /currently bound to 1 Agent\. Deleting it removes that binding/i,
      ),
    ).toBeVisible();
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Delete Skill" }),
    );

    await waitFor(() => expect(deletedIds).toEqual(["skill-custom-delete"]));
    expect(
      await screen.findByText("Deleted /my-checklist from your Skill Library."),
    ).toBeVisible();
  });

  it("imports ready local Skills, confirms script risk, keeps binaries read-only, and offers 1-click Agent binding", async () => {
    const runtime = createTestTeamHubRuntime();
    const agent = runtime.seed.tenantAgents[0]!;
    runtime.seed.localComputers = [
      {
        ...runtime.seed.localComputers[0]!,
        computer_id: "comp-1",
        display_name: "Studio Mac",
        runtimes: [{ models: [], status: "ready", type: "codex" }],
        status: "online",
      },
    ];
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Already imported.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "existing-local",
        owner_actor_id: "actor-jenny",
        package_name: "existing-local",
        package_sha256: "a".repeat(64),
        size_bytes: 128,
        skill_id: "skill-existing-local",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      () => ({
        computer_id: "comp-1",
        expires_at: "2026-12-20T12:00:00Z",
        items: [
          {
            candidate_ref: "cand-1",
            description: "Plain local Skill ready to import.",
            file_count: 1,
            importability: "ready",
            name: "clean-notes",
            native_enabled: true,
            native_source: "user",
            normalizations: [],
            package_sha256: "1".repeat(64),
            risk_flags: [],
            size_bytes: 256,
          },
          {
            candidate_ref: "cand-2",
            description: "Local Skill with helper scripts.",
            file_count: 2,
            importability: "ready",
            name: "script-runner",
            native_enabled: true,
            native_source: "user",
            normalizations: [],
            package_sha256: "2".repeat(64),
            risk_flags: ["contains_scripts"],
            size_bytes: 512,
          },
          {
            candidate_ref: "cand-3",
            description: "Already in library.",
            file_count: 1,
            importability: "ready",
            name: "existing-local",
            native_enabled: true,
            native_source: "user",
            normalizations: [],
            package_sha256: "a".repeat(64),
            risk_flags: [],
            size_bytes: 128,
          },
          {
            candidate_ref: "cand-4",
            description: "This local Skill cannot be imported safely.",
            error_code: "LOCAL_SKILL_BINARY_UNSUPPORTED",
            error_detail: "Compiled binary detected",
            file_count: 2,
            importability: "unsupported",
            name: "binary-tool",
            native_enabled: true,
            native_source: "user",
            normalizations: [],
            package_sha256: "0".repeat(64),
            risk_flags: ["contains_executables"],
            size_bytes: 4096,
          },
        ],
        runtime_type: "codex",
        scan_id: "scan-1",
      }),
    );

    const importPayloads: Array<Record<string, unknown>> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-imports",
      ({ body }) => {
        const payload = body as Record<string, unknown>;
        importPayloads.push(payload);
        const skillName = String(payload.skill_name);
        const manifest = {
          access_scope: "owner" as const,
          availability: "active" as const,
          config_schema: {},
          created_at: "2026-12-20T01:00:00Z",
          created_by_actor_id: "actor-jenny",
          description: "Imported.",
          file_count: 1,
          manifest_version: "1.0.0",
          name: skillName,
          owner_actor_id: "actor-jenny",
          package_name: skillName,
          package_sha256: "1".repeat(64),
          size_bytes: 256,
          skill_id: `skill-imported-${skillName}`,
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-20T01:00:00Z",
          updated_by_actor_id: "actor-jenny",
        };
        runtime.seed.skillManifests = [
          manifest,
          ...runtime.seed.skillManifests,
        ];
        return { manifest, updated_existing: false };
      },
    );

    const boundSkillIds: string[] = [];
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
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      ({ body, params }) => {
        boundSkillIds.push(params.skillId!);
        const req = body as { manifest_version: string };
        return {
          agent_actor_id: params.agentId!,
          binding_version: 2,
          config: {},
          enabled: true,
          id: "bind-imported-1",
          skill: {
            manifest_version: req.manifest_version,
            skill_id: params.skillId!,
          },
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-20T01:00:00Z",
          updated_by_actor_id: "actor-jenny",
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LocalSkillsPanel
            fixedComputerId="comp-1"
            fixedRuntimeType="codex"
            targetAgentId={agent.actor.id}
            targetAgentName={agent.actor.display_name}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Existing owned Skill shows "In Library" + "Update version".
    const existingRow = (await screen.findByText("/existing-local")).closest(
      "li",
    )!;
    expect(within(existingRow).getByText("In Library")).toBeVisible();
    expect(
      within(existingRow).getByRole("button", {
        name: "Update version: /existing-local",
      }),
    ).toBeVisible();

    // Unsupported binary Skill stays read-only with clear reason and no import button.
    const binaryRow = screen.getByText("/binary-tool").closest("li")!;
    expect(
      within(binaryRow).getByText(/compiled binary executable/i),
    ).toBeVisible();
    expect(
      within(binaryRow).queryByRole("button", { name: /^Import to Library/ }),
    ).toBeNull();

    // Script-bearing Skill opens ConfirmDialog before importing.
    const scriptRow = screen.getByText("/script-runner").closest("li")!;
    fireEvent.click(
      within(scriptRow).getByRole("button", {
        name: "Import to Library: /script-runner",
      }),
    );
    const scriptDialog = await screen.findByRole("dialog", {
      name: "Import /script-runner with scripts?",
    });
    fireEvent.click(
      within(scriptDialog).getByRole("button", { name: "Import to Library" }),
    );
    await waitFor(() =>
      expect(importPayloads).toContainEqual(
        expect.objectContaining({
          confirm_scripts: true,
          skill_name: "script-runner",
        }),
      ),
    );

    // Clean ready Skill imports immediately, shows readable name + 1-click Bind to Agent.
    const cleanRow = screen.getByText("/clean-notes").closest("li")!;
    fireEvent.click(
      within(cleanRow).getByRole("button", {
        name: "Import to Library: /clean-notes",
      }),
    );
    expect(
      await screen.findByText(
        'Imported "/clean-notes" (v1.0.0) to your Skill Library.',
      ),
    ).toBeVisible();

    const bindBtn = screen.getByRole("button", {
      name: `Bind to ${agent.actor.display_name}`,
    });
    fireEvent.click(bindBtn);
    await waitFor(() =>
      expect(boundSkillIds).toEqual(["skill-imported-clean-notes"]),
    );
    expect(
      await screen.findByText(
        `Bound "/clean-notes" to ${agent.actor.display_name}.`,
      ),
    ).toBeVisible();
  });

  it("resolves /skill chip preview via tenant Skill Library slug fallback when binding metadata is missing or local", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-19T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Fallback Skill from library.",
        file_count: 1,
        manifest_version: "2.0.0",
        name: "release-checklist",
        owner_actor_id: "actor-jenny",
        package_name: "release-checklist",
        package_sha256: "e".repeat(64),
        size_bytes: 256,
        skill_id: "skill-lib-release",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-19T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      ({ params }) => ({
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        description: "Fallback Skill from library.",
        file_count: 1,
        files: [
          {
            media_type: "text/markdown; charset=utf-8",
            path: "SKILL.md",
            sha256: "e".repeat(64),
            size_bytes: 256,
          },
        ],
        is_default: false,
        manifest_version: params.manifestVersion!,
        name: "release-checklist",
        package_name: "release-checklist",
        package_sha256: "e".repeat(64),
        size_bytes: 256,
        skill_id: params.skillId!,
        skill_md:
          "---\nname: release-checklist\ndescription: Fallback Skill from library.\n---\n\n# Fallback Release Guide\n",
        tenant_id: "tenant-northstar",
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillReferenceModal
            onClose={() => undefined}
            skill={{
              label: "/release-checklist",
              manifestVersion: "",
              skillId: "local:codex:release-checklist",
            }}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Fallback Release Guide")).toBeVisible();
  });
});
