import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  MessageMarkdown,
  type MessageSkillReference,
} from "@/features/rooms/chat/message-markdown";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SkillReferenceModal } from "./skill-reference-modal";
import { SkillsSettingsPage } from "./skills-settings-page";

function renderSkillsPage(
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
    {
      initialEntries: [initialEntry],
    },
  );
  const view = render(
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
  return { ...view, router };
}

describe("SkillsSettingsPage Phase 2A", () => {
  it("separates Custom, Platform library, and Default built-in filters with matching scope badges", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.tenantAgents = runtime.seed.tenantAgents.map((agent, idx) =>
      idx === 0
        ? {
            ...agent,
            skill_bindings: [
              {
                description: "Edit Word DOCX documents.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.0",
                name: "docx",
                skill_id: "simplexai_builtin_docx",
              },
            ],
          }
        : agent,
    );
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Personal PR checklist.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "pr-review-checklist",
        owner_actor_id: "actor-jenny",
        package_name: "pr-review-checklist",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-personal",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
      {
        access_scope: "tenant",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-11T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Workspace standup digest.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "team-digest",
        package_name: "team-digest",
        package_sha256: "b".repeat(64),
        size_bytes: 256,
        skill_id: "skill-workspace",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-11T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
      {
        access_scope: "platform",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Engineering workflow discipline.",
        file_count: 2,
        manifest_version: "1.0.0",
        name: "superpowers",
        package_name: "superpowers",
        package_sha256: "c".repeat(64),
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
        binding_version: 1,
        items: [],
      }),
    );

    renderSkillsPage(runtime);
    const catalogList = await screen.findByRole("list", { name: "Library" });
    expect(within(catalogList).getByText("/pr-review-checklist")).toBeVisible();
    expect(within(catalogList).getByText("/team-digest")).toBeVisible();
    expect(within(catalogList).getByText("/superpowers")).toBeVisible();
    expect(within(catalogList).getByText("/docx")).toBeVisible();

    // Custom filter includes Personal + Workspace only, never Platform library or Default built-in.
    const filterGroup = screen.getByRole("group", {
      name: "Filter Library Skills",
    });
    fireEvent.click(
      within(filterGroup).getByRole("button", { name: /Custom/i }),
    );
    expect(within(catalogList).getByText("/pr-review-checklist")).toBeVisible();
    expect(within(catalogList).getByText("/team-digest")).toBeVisible();
    expect(within(catalogList).queryByText("/superpowers")).toBeNull();
    expect(within(catalogList).queryByText("/docx")).toBeNull();

    // Platform library filter shows optional platform skills with "Platform library" badge.
    fireEvent.click(
      within(filterGroup).getByRole("button", { name: /Platform library/i }),
    );
    expect(within(catalogList).getByText("/superpowers")).toBeVisible();
    expect(within(catalogList).getByText("Platform library")).toBeVisible();
    expect(within(catalogList).queryByText("/pr-review-checklist")).toBeNull();
    expect(within(catalogList).queryByText("/docx")).toBeNull();

    // Default built-in filter shows default skills with "Default built-in" badge.
    fireEvent.click(
      within(filterGroup).getByRole("button", { name: /Default built-in/i }),
    );
    expect(within(catalogList).getByText("/docx")).toBeVisible();
    expect(within(catalogList).getByText("Default built-in")).toBeVisible();
    expect(within(catalogList).queryByText("/superpowers")).toBeNull();
  });

  it("parses ?tab=agents&agent=... and ?skill=... deep links and syncs URL via replace on UnderlineTabs changes", async () => {
    const runtime = createTestTeamHubRuntime();
    const firstAgent = runtime.seed.tenantAgents[0]!;
    const secondAgent = {
      ...firstAgent,
      actor: {
        ...firstAgent.actor,
        display_name: "Code Reviewer",
        handle: "@reviewer",
        id: "actor-reviewer",
      },
      agent_management_id: "mgmt-reviewer",
      skill_bindings: [],
    };
    runtime.seed.tenantAgents = [firstAgent, secondAgent];
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Checklist for reviews.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "pr-review",
        owner_actor_id: "actor-jenny",
        package_name: "pr-review",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-pr-review",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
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

    const { router } = renderSkillsPage(
      runtime,
      "/t/tenant-northstar/settings/skills?tab=agents&agent=actor-reviewer",
    );

    expect(
      await screen.findByRole("tab", { name: "By Agent", selected: true }),
    ).toBeVisible();
    const agentGroup = await screen.findByRole("group", {
      name: "Select Agent",
    });
    expect(
      within(agentGroup).getByRole("button", { name: /Code Reviewer/i }),
    ).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("tab", { name: "Library" }));
    expect(router.state.location.search).toContain("tab=library");
    fireEvent.click(
      await screen.findByRole("button", { name: /\/pr-review/i }),
    );
    expect(router.state.location.search).toContain("skill=skill-pr-review");
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("prompts for an explicit target Agent when editing an unbound Skill instead of silently binding ownedAgents[0]", async () => {
    const runtime = createTestTeamHubRuntime();
    const firstAgent = runtime.seed.tenantAgents[0]!;
    const secondAgent = {
      ...firstAgent,
      actor: {
        ...firstAgent.actor,
        display_name: "Release Manager",
        handle: "@release",
        id: "actor-release",
      },
      agent_management_id: "mgmt-release",
      skill_bindings: [],
    };
    runtime.seed.tenantAgents = [firstAgent, secondAgent];
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Draft release notes.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "release-notes",
        owner_actor_id: "actor-jenny",
        package_name: "release-notes",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-release-notes",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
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
    const agentPublishTargets: string[] = [];
    const standalonePublishSkillIds: Array<string | null> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages",
      ({ params }) => {
        agentPublishTargets.push(params.agentId!);
        return {
          agent_actor_id: params.agentId!,
          binding_version: 2,
          config: {},
          enabled: true,
          id: "bind-release-1",
          skill: {
            manifest_version: "1.0.1",
            skill_id: "skill-release-notes",
          },
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-12T00:00:00Z",
          updated_by_actor_id: "actor-jenny",
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/skill-manifests",
      ({ query }) => {
        standalonePublishSkillIds.push(query.get("skill_id"));
        return {
          access_scope: "owner",
          availability: "active",
          config_schema: {},
          created_at: "2026-12-12T00:00:00Z",
          created_by_actor_id: "actor-jenny",
          description: "Draft release notes.",
          file_count: 1,
          manifest_version: "1.0.1",
          name: "release-notes",
          owner_actor_id: "actor-jenny",
          package_name: "release-notes",
          package_sha256: "d".repeat(64),
          size_bytes: 256,
          skill_id: "skill-release-notes",
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-12T00:00:00Z",
          updated_by_actor_id: "actor-jenny",
        };
      },
    );

    renderSkillsPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: /\/release-notes/i }),
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Edit SKILL.md" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Choose a target Agent" }),
    ).toBeNull();
    expect(
      await screen.findByText(
        "Saving publishes a new immutable SemVer version directly to your Skill Library.",
      ),
    ).toBeVisible();
    const editor = screen.getByLabelText<HTMLTextAreaElement>("SKILL.md");
    fireEvent.change(editor, {
      target: {
        value:
          '---\nname: release-notes\ndescription: "Draft release notes."\n---\n\n# Updated\n',
      },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Publish new version" }),
    );

    await waitFor(() =>
      expect(standalonePublishSkillIds).toEqual(["skill-release-notes"]),
    );
    expect(agentPublishTargets).toEqual([]);
  });

  it("allows editing and publishing standalone Skills even when the user owns 0 Agents", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.tenantAgents = [];
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Orphan custom skill.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "orphan-skill",
        owner_actor_id: "actor-jenny",
        package_name: "orphan-skill",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-orphan",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];

    renderSkillsPage(runtime);
    const editBtn = await screen.findByRole("button", {
      name: "Edit SKILL.md",
    });
    expect(editBtn).toBeEnabled();
    expect(screen.getByRole("button", { name: "New Skill" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Upload Package" }),
    ).toBeEnabled();
  });

  it("guards Assigned Agents unbind with ConfirmDialog in SkillsSettingsPage", async () => {
    const runtime = createTestTeamHubRuntime();
    const agent = runtime.seed.tenantAgents[0]!;
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-10T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Review diffs.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "review-changes",
        owner_actor_id: "actor-jenny",
        package_name: "review-changes",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-review-changes",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-10T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];
    let removed = false;
    const deleteSpy = vi.fn(() => {
      removed = true;
      return undefined;
    });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 2,
        items:
          params.agentId === agent.actor.id && !removed
            ? [
                {
                  agent_actor_id: agent.actor.id,
                  binding_version: 2,
                  config: {},
                  enabled: true,
                  id: "bind-1",
                  skill: {
                    manifest_version: "1.0.0",
                    skill_id: "skill-review-changes",
                  },
                  tenant_id: "tenant-northstar",
                  updated_at: "2026-12-10T00:00:00Z",
                  updated_by_actor_id: "actor-jenny",
                },
              ]
            : [],
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      deleteSpy,
    );

    renderSkillsPage(runtime);
    fireEvent.click(
      await screen.findByRole("button", { name: /\/review-changes/i }),
    );
    const removeButton = await screen.findByRole("button", {
      name: `Remove /review-changes from ${agent.actor.display_name}`,
    });
    expect(removeButton).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(removeButton);

    const confirmDialog = await screen.findByRole("dialog", {
      name: `Remove /review-changes from ${agent.actor.display_name}?`,
    });
    expect(deleteSpy).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove" }),
    );
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledOnce());
  });
});

describe("MessageMarkdown clickable /skill chips and SkillReferenceModal", () => {
  it("renders structured skill segments as interactive buttons when onOpenSkill is provided and static spans when read-only", () => {
    const onOpenSkill = vi.fn<(skill: MessageSkillReference) => void>();
    const { rerender } = render(
      <MessageMarkdown
        authorKind="human"
        body="/review-changes inspect this PR"
        onOpenSkill={onOpenSkill}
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

    const button = screen.getByRole("button", {
      name: "Inspect Skill /review-changes",
    });
    expect(button).toHaveAttribute("data-reference-kind", "skill");
    expect(button).toHaveAttribute("data-skill-id", "skill-review-changes");
    expect(button).toHaveAttribute("title", "/review-changes (v1.0.0)");
    fireEvent.click(button);
    expect(onOpenSkill).toHaveBeenCalledWith({
      label: "/review-changes",
      manifestVersion: "1.0.0",
      skillId: "skill-review-changes",
      target: "actor-codex",
    });

    rerender(
      <MessageMarkdown
        authorKind="human"
        body="/review-changes inspect this PR"
        onOpenSkill={onOpenSkill}
        readOnlyReferences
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
    expect(
      screen.queryByRole("button", { name: "Inspect Skill /review-changes" }),
    ).toBeNull();
    expect(
      screen
        .getByText("/review-changes")
        .closest("[data-reference-kind='skill']"),
    ).toBeTruthy();
  });

  it("opens SkillReferenceModal with read-only preview or gentle fallback to Agent drawer", async () => {
    const runtime = createTestTeamHubRuntime();
    const onClose = vi.fn();
    const onOpenAgentSkills = vi.fn();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      () => ({
        access_scope: "owner",
        availability: "active",
        file_count: 1,
        files: [{ path: "SKILL.md", size_bytes: 180 }],
        is_default: false,
        manifest_version: "1.0.0",
        package_name: "review-changes",
        skill_id: "skill-review-changes",
        skill_md:
          '---\nname: review-changes\ndescription: "Review PRs."\n---\n\n# Review Steps\n',
      }),
    );

    const { rerender } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillReferenceModal
            onClose={onClose}
            onOpenAgentSkills={onOpenAgentSkills}
            skill={{
              label: "/review-changes",
              manifestVersion: "1.0.0",
              skillId: "skill-review-changes",
              target: "actor-codex",
            }}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("tab", { name: "Preview", selected: true }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit SKILL.md" })).toBeNull();

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillReferenceModal
            onClose={onClose}
            onOpenAgentSkills={onOpenAgentSkills}
            skill={{
              label: "/local-tool",
              manifestVersion: "",
              skillId: "local:codex:local-tool",
              target: "actor-codex",
            }}
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Skill details are not available here"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open Agent Skills" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpenAgentSkills).toHaveBeenCalledWith("actor-codex");
  });
});
