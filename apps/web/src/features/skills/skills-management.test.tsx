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

import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubRoomMember,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentSkillsManager } from "./agent-skills-manager";
import {
  readRecentSkillKeys,
  recordRecentSkillKey,
} from "./skill-recent-storage";

import { useRoomLocalSkillOptions } from "./skills-queries";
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

    // Inspects verified SKILL.md content (Preview by default, Source on tab switch).
    expect(
      await screen.findByText("review-changes", undefined, {
        timeout: 5_000,
      }),
    ).toBeVisible();
    expect(screen.getByText("Package files")).toBeVisible();
    expect(screen.getByText("(1)")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.getByText(/# review-changes/i)).toBeVisible();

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
    fireEvent.click(
      screen.getByRole("button", { name: "Preview SKILL.md: /architect" }),
    );
    expect(screen.getByText(/name: architect/)).toBeVisible();
  });

  it("renders Skills Hub and binds safely when skill-bindings returns Go null items (#1214)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Review pull requests carefully.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "review-changes",
        owner_actor_id: "actor-jenny",
        package_name: "review-changes",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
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
        binding_version: 1,
        items: null as unknown as [],
      }),
    );
    const putSpy = vi.fn(({ params }) => ({
      agent_actor_id: params.agentId,
      binding_version: 2,
      config: {},
      enabled: true,
      id: "binding-1",
      skill: {
        manifest_version: "1.0.0",
        skill_id: "skill-review-changes",
      },
      tenant_id: "tenant-northstar",
      updated_at: "2026-12-02T00:00:00Z",
      updated_by_actor_id: "actor-jenny",
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      putSpy,
    );

    renderSkillsPage(runtime);

    const reviewBtn = await screen.findByRole("button", {
      name: /\/review-changes/i,
    });
    expect(reviewBtn).toBeVisible();
    fireEvent.click(reviewBtn);
    const bindSwitches = await screen.findAllByRole("switch", {
      name: /Enable \/review-changes for/i,
    });
    expect(bindSwitches.length).toBeGreaterThan(0);
    fireEvent.click(bindSwitches[0]!);
    await waitFor(() => expect(putSpy).toHaveBeenCalledOnce());
  });

  it("handles Go null items from local computer skill-scans without crashing Room Chat (#1214)", async () => {
    const runtime = createTestTeamHubRuntime();
    const scanSpy = vi.fn(({ params }) => ({
      computer_id: params.computerId,
      expires_at: "2026-12-10T00:00:00Z",
      items: null as unknown as [],
      runtime_type: "codex" as const,
      scan_id: "scan-null",
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      scanSpy,
    );

    const agents: readonly TeamHubTenantAgent[] = [
      {
        actor: {
          display_name: "Codex Helper",
          id: "actor-local-1",
          kind: "agent",
        },
        runtime: {
          placement: {
            computer_id: "comp-1",
            runtime_type: "codex",
            type: "local",
          },
        },
        skill_bindings: null as unknown as [],
      } as unknown as TeamHubTenantAgent,
    ];
    const computers: readonly TeamHubLocalComputerPage["items"][number][] = [
      {
        active_operations: 0,
        computer_id: "comp-1",
        display_name: "Studio Mac",
        runtimes: [],
        status: "online",
        upgrade_required: false,
        workspace_grants: [],
      },
    ];
    const members: readonly TeamHubRoomMember[] = [
      {
        actor: {
          display_name: "Codex Helper",
          id: "actor-local-1",
          kind: "agent",
        },
      } as unknown as TeamHubRoomMember,
    ];

    function Probe() {
      const options = useRoomLocalSkillOptions({
        agents,
        client: runtime.client,
        computers,
        members,
        tenantId: "tenant-northstar",
      });
      return <output data-testid="local-skill-count">{options.length}</output>;
    }

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(scanSpy).toHaveBeenCalledOnce());
    expect(screen.getByTestId("local-skill-count")).toHaveTextContent("0");
  });

  it("blocks same-frame double-clicks on AgentSkillsManager toggle, bind, save config, and unbind without stale-version 409 (#1334)", async () => {
    const runtime = createTestTeamHubRuntime();
    const agentId = "actor-codex";
    let bindingVersion = 4;
    let enabled = true;
    let boundLibrary = false;
    let removed = false;

    runtime.seed.skillManifests = [
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {
          properties: { strict: { type: "boolean" } },
          type: "object",
        },
        created_at: "2026-12-01T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Audit code thoroughly.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "code-audit",
        owner_actor_id: "actor-jenny",
        package_name: "code-audit",
        package_sha256: "a".repeat(64),
        size_bytes: 256,
        skill_id: "skill-code-audit",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-01T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
      {
        access_scope: "owner",
        availability: "active",
        config_schema: {},
        created_at: "2026-12-02T00:00:00Z",
        created_by_actor_id: "actor-jenny",
        description: "Format release notes.",
        file_count: 1,
        manifest_version: "1.0.0",
        name: "release-notes",
        owner_actor_id: "actor-jenny",
        package_name: "release-notes",
        package_sha256: "b".repeat(64),
        size_bytes: 256,
        skill_id: "skill-release-notes",
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-02T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      },
    ];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: bindingVersion,
        items: [
          ...(!removed
            ? [
                {
                  agent_actor_id: params.agentId,
                  binding_version: bindingVersion,
                  config: { strict: false },
                  enabled,
                  id: "binding-code-audit",
                  skill: {
                    manifest_version: "1.0.0",
                    skill_id: "skill-code-audit",
                  },
                  tenant_id: "tenant-northstar",
                  updated_at: "2026-12-03T00:00:00Z",
                  updated_by_actor_id: "actor-jenny",
                },
              ]
            : []),
          ...(boundLibrary
            ? [
                {
                  agent_actor_id: params.agentId,
                  binding_version: bindingVersion,
                  config: {},
                  enabled: true,
                  id: "binding-release-notes",
                  skill: {
                    manifest_version: "1.0.0",
                    skill_id: "skill-release-notes",
                  },
                  tenant_id: "tenant-northstar",
                  updated_at: "2026-12-03T00:00:00Z",
                  updated_by_actor_id: "actor-jenny",
                },
              ]
            : []),
        ],
      }),
    );

    let releasePut!: () => void;
    const putSpy = vi.fn(({ body, params }) => {
      const payload = body as {
        config: Record<string, unknown>;
        enabled: boolean;
        expected_binding_version: number;
        manifest_version: string;
      };
      return new Promise((resolve) => {
        releasePut = () => {
          expect(payload.expected_binding_version).toBe(bindingVersion);
          bindingVersion += 1;
          if (params.skillId === "skill-code-audit") {
            enabled = payload.enabled;
          }
          if (params.skillId === "skill-release-notes") {
            boundLibrary = true;
          }
          resolve({
            agent_actor_id: params.agentId,
            binding_version: bindingVersion,
            config: payload.config,
            enabled: payload.enabled,
            id: `binding-${params.skillId}`,
            skill: {
              manifest_version: payload.manifest_version,
              skill_id: params.skillId,
            },
            tenant_id: "tenant-northstar",
            updated_at: "2026-12-04T00:00:00Z",
            updated_by_actor_id: "actor-jenny",
          });
        };
      });
    });

    let releaseDelete!: () => void;
    const deleteSpy = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          releaseDelete = () => {
            bindingVersion += 1;
            removed = true;
            resolve(undefined);
          };
        }),
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      putSpy,
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      deleteSpy,
    );

    const router = createMemoryRouter(
      [
        {
          element: (
            <AgentSkillsManager agentId={agentId} tenantId="tenant-northstar" />
          ),
          path: "/t/:tenantId/agents/:agentId/can-do",
        },
      ],
      { initialEntries: [`/t/tenant-northstar/agents/${agentId}/can-do`] },
    );

    render(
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

    // 1. Rapid double-click on Disable switch fires only one PUT.
    const disableSwitch = await screen.findByRole("switch", {
      name: "Disable /code-audit",
    });
    fireEvent.click(disableSwitch);
    fireEvent.click(disableSwitch);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    releasePut();
    expect(
      await screen.findByRole("switch", { name: "Enable /code-audit" }),
    ).not.toBeChecked();
    expect(putSpy).toHaveBeenCalledTimes(1);

    // 2. Rapid double-click on Save config inside JSON config modal fires only one PUT.
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for /code-audit" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "JSON config" }));
    const configTextarea = screen.getByLabelText("Non-secret JSON config");
    fireEvent.change(configTextarea, {
      target: { value: '{"strict": true}' },
    });
    const saveConfigButton = screen.getByRole("button", {
      name: "Save config",
    });
    fireEvent.click(saveConfigButton);
    fireEvent.click(saveConfigButton);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    releasePut();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save config" })).toBeNull(),
    );
    expect(putSpy).toHaveBeenCalledTimes(2);

    // 3. Rapid double-click on Bind inside Library picker modal fires only one PUT.
    fireEvent.click(screen.getByRole("button", { name: "Add Skill" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Add from Skill Library" }),
    );
    const bindButton = await screen.findByRole("button", {
      name: "Bind /release-notes",
    });
    fireEvent.click(bindButton);
    fireEvent.click(bindButton);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(3));
    releasePut();
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Custom Skills" })).getByText(
          "/release-notes",
        ),
      ).toBeVisible(),
    );
    expect(putSpy).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // 4. Rapid double-click on Remove inside ConfirmDialog fires only one DELETE.
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for /code-audit" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Remove from Agent" }),
    );
    const confirmRemove = await screen.findByRole("button", { name: "Remove" });
    fireEvent.click(confirmRemove);
    fireEvent.click(confirmRemove);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledTimes(1));
    releaseDelete();
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Custom Skills" })).queryByText(
          "/code-audit",
        ),
      ).toBeNull(),
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
  });

  it("collapses built-in Skills into domain summary, auto-expands on filter with descriptions in compact mode, and opens wide ModalDialog on click", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.tenantAgents = runtime.seed.tenantAgents.map((agent) =>
      agent.actor.id === "actor-codex"
        ? {
            ...agent,
            skill_bindings: [
              {
                description: "Create or edit Word DOCX files.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.0",
                name: "docx",
                skill_id: "simplexai_builtin_docx",
              },
              {
                description: "Design multi-Agent room protocols.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.2",
                name: "collaborate",
                skill_id: "simplexai_collaborate",
              },
            ],
          }
        : agent,
    );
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
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      () => ({
        access_scope: "platform",
        availability: "active",
        file_count: 1,
        files: [{ path: "SKILL.md", size_bytes: 220 }],
        is_default: true,
        manifest_version: "1.0.0",
        package_name: "docx",
        skill_id: "simplexai_builtin_docx",
        skill_md:
          '---\nname: docx\ndescription: "Create or edit Word DOCX files."\n---\n\n# Word Documents\n\nInspect styles first.\n',
      }),
    );

    const router = createMemoryRouter(
      [
        {
          element: (
            <AgentSkillsManager
              agentId="actor-codex"
              compact
              tenantId="tenant-northstar"
            />
          ),
          path: "/t/:tenantId/rooms/r1",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/r1"] },
    );

    render(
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

    // Collapsed by default with domain summary and deep link to Skills Hub.
    expect(
      await screen.findByText("Documents & media (1) · Collaboration (1)"),
    ).toBeVisible();
    expect(screen.queryByText("/docx")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Open Skills Hub" }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/skills?tab=agents&agent=actor-codex",
    );

    // Filtering auto-expands matching built-in Skills and shows their descriptions even when compact=true.
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter Skills" }), {
      target: { value: "word" },
    });
    expect(screen.getByText("/docx")).toBeVisible();
    expect(screen.getByText("Create or edit Word DOCX files.")).toBeVisible();
    expect(screen.queryByText("/collaborate")).toBeNull();

    // Clicking the row opens the wide ModalDialog with Preview / Source tabs.
    fireEvent.click(screen.getByRole("button", { name: /\/docx/i }));
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(await screen.findByRole("tab", { name: "Preview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Source" })).toBeVisible();
  });

  it("guides Chinese name input and empty description cleanly in SkillUploadDialog and uses readable name after publish", async () => {
    const runtime = createTestTeamHubRuntime();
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
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 2,
        config: {},
        enabled: true,
        id: "binding-new",
        skill: {
          manifest_version: "1.0.0",
          skill_id: "skill_01opaqueid",
        },
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-20T00:00:00Z",
        updated_by_actor_id: "actor-jenny",
      }),
    );

    const router = createMemoryRouter(
      [
        {
          element: (
            <AgentSkillsManager
              agentId="actor-codex"
              compact
              tenantId="tenant-northstar"
            />
          ),
          path: "/t/:tenantId/rooms/r1",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/r1"] },
    );

    render(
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

    fireEvent.click(await screen.findByRole("button", { name: "Add Skill" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New SKILL.md" }));

    // Body starts empty so localized placeholder shows instead of hardcoded English template.
    const bodyInput = screen.getByLabelText<HTMLTextAreaElement>(
      "Instructions (Markdown)",
    );
    expect(bodyInput.value).toBe("");

    // Typing non-ASCII name surfaces a helpful ASCII slug hint.
    const nameInput = screen.getByLabelText("Skill name (slash slug)");
    fireEvent.change(nameInput, {
      target: { value: "\u4ee3\u7801\u5ba1\u67e5" },
    });
    expect(
      screen.getByText(/Slash slugs require lowercase ASCII letters/i),
    ).toBeVisible();

    // Valid name with empty description shows clear field validation instead of YAML error.
    fireEvent.change(nameInput, { target: { value: "code-review" } });
    fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
    expect(
      await screen.findByText(
        "Enter a short description explaining when and how Agents should apply this Skill.",
      ),
    ).toBeVisible();

    // Filling description and publishing reports readable slug instead of raw skill_id.
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Review pull requests thoroughly." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
    expect(
      await screen.findByText('Skill "code-review" published and bound.'),
    ).toBeVisible();
  });

  it("hides duplicate harness badge and misleading import label in fixedRuntimeType LocalSkillsPanel and shows filtered m / n count", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.localComputers = [
      {
        ...runtime.seed.localComputers[0]!,
        computer_id: "computer-jenny-mac",
        display_name: "Jenny Mac",
        runtimes: [{ models: [], status: "ready", type: "codex" }],
        status: "online",
      },
    ];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      ({ params }) => ({
        computer_id: params.computerId,
        expires_at: "2026-12-20T00:00:00Z",
        items: [
          {
            candidate_ref: "c1",
            description: "Sketch interfaces first.",
            file_count: 1,
            importability: "ready" as const,
            name: "architect",
            native_enabled: true,
            native_source: "codex",
            normalizations: [],
            package_sha256: "1".repeat(64),
            risk_flags: [],
            size_bytes: 512,
          },
          {
            candidate_ref: "c2",
            description: "Check blast radius.",
            file_count: 2,
            importability: "ready" as const,
            name: "blast-radius",
            native_enabled: true,
            native_source: "agents",
            normalizations: [],
            package_sha256: "2".repeat(64),
            risk_flags: ["contains_scripts"],
            size_bytes: 1024,
          },
        ],
        runtime_type: "codex" as const,
        scan_id: "scan-codex",
      }),
    );

    const { LocalSkillsPanel } = await import("./local-skills-panel");
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <LocalSkillsPanel
            fixedComputerId="computer-jenny-mac"
            fixedRuntimeType="codex"
            tenantId="tenant-northstar"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("/architect")).toBeVisible();
    expect(screen.getByText("/blast-radius")).toBeVisible();
    // Duplicate harness badge and misleading Package-ready copy are gone, and
    // ready local Skills expose direct Import to Library actions.
    expect(screen.queryByText("Codex")).toBeNull();
    expect(screen.queryByText("Package-ready")).toBeNull();
    expect(
      screen.getAllByRole("button", { name: /^Import to Library: \// }),
    ).toHaveLength(2);

    // Filtering displays m / n count.
    fireEvent.change(
      screen.getByPlaceholderText(
        "Filter local Skills by name, harness, or source…",
      ),
      { target: { value: "blast" } },
    );
    expect(screen.getByText("Showing 1 / 2 local Skills")).toBeVisible();
    expect(screen.queryByText("/architect")).toBeNull();

    // Leading-slash display name filter matches local Skills, while bare "/" does not falsely match.
    fireEvent.change(
      screen.getByPlaceholderText(
        "Filter local Skills by name, harness, or source…",
      ),
      { target: { value: "/architect" } },
    );
    expect(screen.getByText("Showing 1 / 2 local Skills")).toBeVisible();
    expect(screen.getByText("/architect")).toBeVisible();
    expect(screen.queryByText("/blast-radius")).toBeNull();

    fireEvent.change(
      screen.getByPlaceholderText(
        "Filter local Skills by name, harness, or source…",
      ),
      { target: { value: "/" } },
    );
    expect(
      screen.getByText(
        "No local Skills were found for the selected harness directories.",
      ),
    ).toBeVisible();
  });

  it("filters built-in, custom, and inherited local Skills by leading-slash display name in sidebar compact mode (#2023)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.localComputers = [
      {
        ...runtime.seed.localComputers[0]!,
        computer_id: "computer-jenny-mac",
        display_name: "Jenny Mac",
        runtimes: [{ models: [], status: "ready", type: "codex" }],
        status: "online",
      },
    ];
    runtime.seed.tenantAgents = runtime.seed.tenantAgents.map((agent) =>
      agent.actor.id === "actor-codex"
        ? {
            ...agent,
            runtime: {
              ...agent.runtime,
              placement: {
                computer_id: "computer-jenny-mac",
                runtime_type: "codex" as const,
                type: "local" as const,
              },
            },
            skill_bindings: [
              {
                description: "Review diffs for correctness.",
                enabled: true,
                is_default: false,
                manifest_version: "1.0.0",
                name: "code-audit",
                skill_id: "skill-code-audit",
              },
              {
                description: "Read, create, or change PDF files with Python.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.1",
                name: "pdf",
                skill_id: "simplexai_builtin_pdf",
              },
              {
                description: "Create, inspect, or edit Word DOCX files.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.0",
                name: "docx",
                skill_id: "simplexai_builtin_docx",
              },
              {
                description: "Review queued papers, PDFs, and notes overnight.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.0",
                name: "magi-reading-club",
                skill_id: "simplexai_magi_reading_club",
              },
              {
                description:
                  "Entity search and social/GitHub/web extraction pipelines.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.1",
                name: "lev8-search",
                skill_id: "simplexai_lev8_search",
              },
            ],
          }
        : agent,
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 2,
        items: [
          {
            agent_actor_id: params.agentId,
            binding_version: 2,
            config: {},
            enabled: true,
            id: "binding-code-audit",
            skill: {
              manifest_version: "1.0.0",
              skill_id: "skill-code-audit",
            },
            tenant_id: "tenant-northstar",
            updated_at: "2026-12-20T00:00:00Z",
            updated_by_actor_id: "actor-jenny",
          },
        ],
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/skill-manifests", () => ({
      items: [
        {
          access_scope: "owner" as const,
          availability: "active" as const,
          created_at: "2026-12-20T00:00:00Z",
          description: "Review diffs for correctness.",
          file_count: 1,
          is_default: false,
          manifest_version: "1.0.0",
          name: "code-audit",
          package_name: "code-audit",
          package_sha256: "a".repeat(64),
          skill_id: "skill-code-audit",
          tenant_id: "tenant-northstar",
        },
        {
          access_scope: "platform" as const,
          availability: "active" as const,
          created_at: "2026-12-20T00:00:00Z",
          description: "Generate structured release notes.",
          file_count: 1,
          is_default: false,
          manifest_version: "1.0.0",
          name: "release-notes",
          package_name: "release-notes",
          package_sha256: "b".repeat(64),
          skill_id: "skill-release-notes",
          tenant_id: "tenant-northstar",
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
      ({ params }) => ({
        computer_id: params.computerId,
        expires_at: "2026-12-22T00:00:00Z",
        items: [
          {
            candidate_ref: "c1",
            description: "Sketch interfaces before coding.",
            file_count: 1,
            importability: "ready" as const,
            name: "architect",
            native_enabled: true,
            native_source: "codex",
            normalizations: [],
            package_sha256: "1".repeat(64),
            risk_flags: [],
            size_bytes: 512,
          },
        ],
        runtime_type: "codex" as const,
        scan_id: "scan-codex",
      }),
    );

    const router = createMemoryRouter(
      [
        {
          element: (
            <AgentSkillsManager
              agentId="actor-codex"
              compact
              tenantId="tenant-northstar"
            />
          ),
          path: "/t/:tenantId/rooms/r1",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/r1"] },
    );

    render(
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

    const filterInput = await screen.findByRole("searchbox", {
      name: "Filter Skills",
    });
    expect(await screen.findByText("/code-audit")).toBeVisible();
    await screen.findByText(/1 read-only Skill inherited from Jenny Mac/);

    // Leading-slash "/pdf" matches /pdf without falsely matching descriptions mentioning PDF.
    fireEvent.change(filterInput, { target: { value: "/pdf" } });
    expect(screen.getByText("/pdf")).toBeVisible();
    expect(screen.getByText("1 / 4")).toBeVisible();
    expect(screen.queryByText("/magi-reading-club")).toBeNull();
    expect(screen.queryByText("/docx")).toBeNull();
    expect(screen.queryByText("/code-audit")).toBeNull();

    // Mixed case and surrounding whitespace " /PDF " still matches /pdf.
    fireEvent.change(filterInput, { target: { value: " /PDF " } });
    expect(screen.getByText("/pdf")).toBeVisible();
    expect(screen.getByText("1 / 4")).toBeVisible();

    // Leading-slash "/docx" matches /docx.
    fireEvent.change(filterInput, { target: { value: "/docx" } });
    expect(screen.getByText("/docx")).toBeVisible();
    expect(screen.queryByText("/pdf")).toBeNull();

    // Plain "pdf" keeps matching both /pdf and descriptions mentioning PDFs.
    fireEvent.change(filterInput, { target: { value: "pdf" } });
    expect(screen.getByText("/pdf")).toBeVisible();
    expect(screen.getByText("/magi-reading-club")).toBeVisible();
    expect(screen.getByText("2 / 4")).toBeVisible();

    // Non-prefix slash in descriptions ("social/github") still matches; "/github" does not.
    fireEvent.change(filterInput, { target: { value: "social/github" } });
    expect(screen.getByText("/lev8-search")).toBeVisible();
    fireEvent.change(filterInput, { target: { value: "/github" } });
    expect(screen.getByText('No Skills match "/github".')).toBeVisible();

    // Custom and inherited local Skills also match leading-slash queries.
    fireEvent.change(filterInput, { target: { value: "/code-audit" } });
    expect(screen.getByText("/code-audit")).toBeVisible();
    fireEvent.change(filterInput, { target: { value: "/architect" } });
    expect(screen.getByText("/architect")).toBeVisible();
    expect(screen.getByText("Showing 1 / 1 local Skills")).toBeVisible();

    // Bare "/" and "/nonexistent" show empty-match notice without false hits.
    fireEvent.change(filterInput, { target: { value: "/" } });
    expect(screen.getByText('No Skills match "/".')).toBeVisible();
    expect(screen.queryByText("/pdf")).toBeNull();
    expect(screen.queryByText("/lev8-search")).toBeNull();

    fireEvent.change(filterInput, { target: { value: "/nonexistent" } });
    expect(screen.getByText('No Skills match "/nonexistent".')).toBeVisible();

    // Clear filter restores full list.
    fireEvent.click(
      screen.getAllByRole("button", { name: "Clear filter" })[1]!,
    );
    expect(filterInput).toHaveValue("");
    expect(screen.getByText("/code-audit")).toBeVisible();
    expect(screen.queryByText(/No Skills match/)).toBeNull();

    // Whitespace-only input stays unfiltered.
    fireEvent.change(filterInput, { target: { value: "   " } });
    expect(screen.getByText("/code-audit")).toBeVisible();
    expect(screen.queryByText(/No Skills match/)).toBeNull();

    // Library picker modal also supports leading-slash display names and rejects bare "/".
    fireEvent.click(screen.getByRole("button", { name: "Add Skill" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Add from Skill Library" }),
    );
    const libraryInput = await screen.findByRole("searchbox", {
      name: "Search Library Skills…",
    });
    fireEvent.change(libraryInput, { target: { value: "/release-notes" } });
    expect(screen.getByText("/release-notes")).toBeVisible();
    fireEvent.change(libraryInput, { target: { value: "/" } });
    expect(screen.getByText('No Library Skills match "/".')).toBeVisible();
  });

  it("matches leading-slash built-in Skill names in Settings -> Skills -> By Agent (#2023)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.seed.tenantAgents = runtime.seed.tenantAgents.map((agent) =>
      agent.actor.id === "actor-codex"
        ? {
            ...agent,
            skill_bindings: [
              {
                description: "Read, create, or change PDF files with Python.",
                enabled: true,
                is_default: true,
                manifest_version: "1.0.1",
                name: "pdf",
                skill_id: "simplexai_builtin_pdf",
              },
              {
                description: "Create, inspect, or edit Word DOCX files.",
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
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
      ({ params }) => ({
        agent_actor_id: params.agentId,
        binding_version: 1,
        items: [],
      }),
    );

    const router = createMemoryRouter(
      [
        {
          element: <SkillsSettingsPage />,
          path: "/t/:tenantId/settings/skills",
        },
      ],
      {
        initialEntries: [
          "/t/tenant-northstar/settings/skills?tab=agents&agent=actor-codex",
        ],
      },
    );

    render(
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

    const filterInput = await screen.findByRole("searchbox", {
      name: "Filter Skills",
    });

    fireEvent.change(filterInput, { target: { value: "/docx" } });
    expect(screen.getByText("/docx")).toBeVisible();
    expect(screen.queryByText("/pdf")).toBeNull();

    fireEvent.change(filterInput, { target: { value: " /PDF " } });
    expect(screen.getByText("/pdf")).toBeVisible();
    expect(screen.queryByText("/docx")).toBeNull();

    fireEvent.change(filterInput, { target: { value: "/nonexistent" } });
    expect(screen.getByText('No Skills match "/nonexistent".')).toBeVisible();

    fireEvent.change(filterInput, { target: { value: "/" } });
    expect(screen.getByText('No Skills match "/".')).toBeVisible();

    fireEvent.click(
      screen.getAllByRole("button", { name: "Clear filter" })[1]!,
    );
    expect(filterInput).toHaveValue("");
    expect(screen.queryByText(/No Skills match/)).toBeNull();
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
