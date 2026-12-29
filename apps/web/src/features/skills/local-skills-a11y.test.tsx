import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW2ZhCN from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentSkillsManager } from "./agent-skills-manager";
import { LocalSkillsPanel } from "./local-skills-panel";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function buildLocalSkillsRuntime() {
  const runtime = createTestTeamHubRuntime();
  runtime.seed.localComputers = [
    {
      ...runtime.seed.localComputers[0]!,
      computer_id: "comp-studio-mac",
      display_name: "Studio Mac",
      runtimes: [{ models: [], status: "ready", type: "antigravity" }],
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
              computer_id: "comp-studio-mac",
              runtime_type: "antigravity" as const,
              type: "local" as const,
            },
          },
          skill_bindings: [],
        }
      : agent,
  );
  runtime.seed.skillManifests = [
    {
      access_scope: "platform",
      availability: "active",
      config_schema: {},
      created_at: "2026-12-20T00:00:00Z",
      created_by_actor_id: "actor-jenny",
      description: "Polish UI hierarchy and accessibility.",
      file_count: 2,
      manifest_version: "1.2.0",
      name: "impeccable",
      package_name: "impeccable",
      package_sha256: "a".repeat(64),
      size_bytes: 2048,
      skill_id: "skill-impeccable",
      tenant_id: "tenant-northstar",
      updated_at: "2026-12-20T00:00:00Z",
      updated_by_actor_id: "actor-jenny",
    },
    {
      access_scope: "tenant",
      availability: "active",
      config_schema: {},
      created_at: "2026-12-21T00:00:00Z",
      created_by_actor_id: "actor-jenny",
      description: "Summarize merged pull requests.",
      file_count: 1,
      manifest_version: "1.0.0",
      name: "release-notes",
      package_name: "release-notes",
      package_sha256: "b".repeat(64),
      size_bytes: 1024,
      skill_id: "skill-release-notes",
      tenant_id: "tenant-northstar",
      updated_at: "2026-12-21T00:00:00Z",
      updated_by_actor_id: "actor-jenny",
    },
    {
      access_scope: "owner",
      availability: "active",
      config_schema: {},
      created_at: "2026-12-22T00:00:00Z",
      created_by_actor_id: "actor-jenny",
      description: "Review SQL migrations before deploy.",
      file_count: 1,
      manifest_version: "2.1.0",
      name: "sql-review",
      owner_actor_id: "actor-jenny",
      package_name: "sql-review",
      package_sha256: "c".repeat(64),
      size_bytes: 1536,
      skill_id: "skill-sql-review",
      tenant_id: "tenant-northstar",
      updated_at: "2026-12-22T00:00:00Z",
      updated_by_actor_id: "actor-jenny",
    },
  ];
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
    ({ params }) => ({
      agent_actor_id: params.agentId,
      binding_version: 2,
      items: [],
    }),
  );
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
    ({ params }) => ({
      computer_id: params.computerId,
      expires_at: "2026-12-27T00:00:00Z",
      items: [
        {
          candidate_ref: "cand-user-unsupported",
          description: "Hidden secret file makes this Skill read-only.",
          error_code: "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
          error_detail: "Contains hidden files",
          file_count: 1,
          importability: "unsupported" as const,
          manifest_excerpt: "---\nname: secret-local\n---\n",
          name: "secret-local",
          native_enabled: true,
          native_source: " USER ",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-repo-unsupported",
          description: "Inherited directly from repository Skill directory.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "repo-guide",
          native_enabled: true,
          native_source: "repo",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-repository-unsupported",
          description: "Long repository source enum alias.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "repository-audit",
          native_enabled: true,
          native_source: "Repository",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-projected-unsupported",
          description: "Projected workspace Skill.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "projected-sync",
          native_enabled: true,
          native_source: "Projected",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-runtime-source",
          description: "Inherited from another known harness.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "cross-harness",
          native_enabled: true,
          native_source: "claude",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-unknown-source",
          description: "Inherited from a custom marketplace plugin.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "acme-plugin-skill",
          native_enabled: true,
          native_source: "acme-plugin",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-same-runtime-empty-meta",
          description: "Same runtime source with no ready package size.",
          error_code: "LOCAL_SKILL_NATIVE_ONLY",
          error_detail: "Native only",
          file_count: 1,
          importability: "unsupported" as const,
          name: "native-antigravity-only",
          native_enabled: true,
          native_source: "antigravity",
          normalizations: [],
          package_sha256: "0".repeat(64),
          risk_flags: [],
          size_bytes: 1,
        },
        {
          candidate_ref: "cand-ready-user",
          description: "Clean local Skill ready for Library import.",
          file_count: 3,
          importability: "ready" as const,
          name: "clean-notes",
          native_enabled: true,
          native_source: "user",
          normalizations: [],
          package_sha256: "e".repeat(64),
          risk_flags: [],
          size_bytes: 4300,
        },
      ],
      runtime_type: "antigravity" as const,
      scan_id: "scan-antigravity",
    }),
  );
  return runtime;
}

describe("LocalSkillsPanel metadata honesty, source localization, and Library picker a11y (#2402)", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it.each(["en", "zh-CN"] as const)(
    "hides placeholder size on unsupported Skills, omits empty metadata containers, and keeps ready Skill counts in %s",
    async (language) => {
      await setLanguage(language);
      const runtime = buildLocalSkillsRuntime();

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LocalSkillsPanel
              compact
              embedded
              fixedComputerId="comp-studio-mac"
              fixedRuntimeType="antigravity"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const unsupportedRow = (await screen.findByText("/secret-local")).closest(
        "li",
      )!;
      const expectedUserSource =
        language === "zh-CN"
          ? "\u6765\u6e90\uff1a\u7528\u6237\u76ee\u5f55"
          : "Source: User";
      expect(
        within(unsupportedRow).getByText(expectedUserSource),
      ).toBeVisible();
      expect(unsupportedRow.textContent).not.toContain("1 B");
      expect(unsupportedRow.textContent).not.toContain("1 file");
      expect(unsupportedRow.textContent).not.toContain("1 \u4e2a\u6587\u4ef6");
      expect(unsupportedRow.textContent).not.toContain("\u00b7");
      expect(unsupportedRow.textContent).not.toMatch(
        /Source:\s*(?:USER|user)|\u6765\u6e90\uff1a\s*(?:USER|user)/u,
      );

      // Unsupported row whose native_source matches runtimeType renders no metadata container or middot.
      const emptyMetaRow = screen
        .getByText("/native-antigravity-only")
        .closest("li")!;
      expect(emptyMetaRow.textContent).not.toContain("1 B");
      expect(emptyMetaRow.textContent).not.toContain("1 file");
      expect(emptyMetaRow.textContent).not.toContain("1 \u4e2a\u6587\u4ef6");
      expect(emptyMetaRow.textContent).not.toContain("\u00b7");
      expect(emptyMetaRow.querySelector(".tabular-nums")).toBeNull();

      // Ready row keeps localized source + real file count + formatted bytes with clean middots.
      const readyRow = screen.getByText("/clean-notes").closest("li")!;
      const expectedFiles =
        language === "zh-CN" ? "3 \u4e2a\u6587\u4ef6" : "3 files";
      expect(within(readyRow).getByText(expectedUserSource)).toBeVisible();
      expect(within(readyRow).getByText(expectedFiles)).toBeVisible();
      expect(within(readyRow).getByText("4.2 KB")).toBeVisible();
      const readyMeta = readyRow.querySelector(".tabular-nums")!;
      const middots = readyMeta.querySelectorAll('[aria-hidden="true"]');
      expect(middots).toHaveLength(2);
      expect(readyMeta.textContent).not.toMatch(
        /^\s*\u00b7|\u00b7\s*$|\u00b7\s*\u00b7/u,
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "renders clean separators in standalone (non-embedded) LocalSkillsPanel without placeholder sizes in %s",
    async (language) => {
      await setLanguage(language);
      const runtime = buildLocalSkillsRuntime();

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LocalSkillsPanel
              fixedComputerId="comp-studio-mac"
              fixedRuntimeType="antigravity"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const expectedNativeOnly =
        language === "zh-CN"
          ? "\u672c\u673a\u539f\u751f\u7ee7\u627f\uff08\u53ea\u8bfb\uff09"
          : "Inherited natively (read-only)";

      const userRow = (await screen.findByText("/secret-local")).closest("li")!;
      const userMeta = userRow.querySelector(".tabular-nums")!;
      expect(within(userRow).getByText(expectedNativeOnly)).toBeVisible();
      expect(userRow.textContent).not.toContain("1 B");
      expect(userRow.textContent).not.toContain("1 file");
      expect(userRow.textContent).not.toContain("1 \u4e2a\u6587\u4ef6");
      expect(userMeta.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1);

      // When source equals runtimeType in standalone mode, only native-only shows with zero middots.
      const sameRuntimeRow = screen
        .getByText("/native-antigravity-only")
        .closest("li")!;
      const sameRuntimeMeta = sameRuntimeRow.querySelector(".tabular-nums")!;
      expect(
        within(sameRuntimeRow).getByText(expectedNativeOnly),
      ).toBeVisible();
      expect(
        sameRuntimeMeta.querySelectorAll('[aria-hidden="true"]'),
      ).toHaveLength(0);
      // Standalone LocalSkillsPanel internal search box also matches localized and raw source terms.
      const searchPlaceholder =
        language === "zh-CN"
          ? "\u6309\u540d\u79f0\u3001Harness \u6216\u6765\u6e90\u7b5b\u9009\u672c\u673a Skill\u2026"
          : "Filter local Skills by name, harness, or source\u2026";
      const searchInput = screen.getByPlaceholderText(searchPlaceholder);
      const projectedLabel =
        language === "zh-CN" ? "\u6295\u5f71\u76ee\u5f55" : "Projected";
      fireEvent.change(searchInput, { target: { value: projectedLabel } });
      expect(screen.getByText("/projected-sync")).toBeVisible();
      expect(screen.queryByText("/secret-local")).toBeNull();
      fireEvent.change(searchInput, { target: { value: "repo" } });
      expect(screen.getByText("/repo-guide")).toBeVisible();
      expect(screen.getByText("/repository-audit")).toBeVisible();
      expect(screen.queryByText("/projected-sync")).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "localizes native_source values and matches both raw and localized source queries in LocalSkillsPanel and AgentSkillsManager (%s)",
    async (language) => {
      await setLanguage(language);
      const runtime = buildLocalSkillsRuntime();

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
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const filterLabel =
        language === "zh-CN" ? "\u7b5b\u9009 Skill" : "Filter Skills";
      const filterInput = await screen.findByRole("searchbox", {
        name: filterLabel,
      });

      // Wait for local summary scan to finish before expanding.
      const expandButton = await screen.findByRole("button", {
        name: /Studio Mac/,
      });
      await waitFor(() => expect(expandButton.textContent).toMatch(/8/));
      fireEvent.click(expandButton);

      expect(await screen.findByText("/secret-local")).toBeVisible();

      const sourcePrefix =
        language === "zh-CN" ? "\u6765\u6e90\uff1a" : "Source: ";
      const userLabel =
        language === "zh-CN" ? "\u7528\u6237\u76ee\u5f55" : "User";
      const repoLabel = language === "zh-CN" ? "\u4ed3\u5e93" : "Repository";
      const projectedLabel =
        language === "zh-CN" ? "\u6295\u5f71\u76ee\u5f55" : "Projected";

      expect(
        within(screen.getByText("/secret-local").closest("li")!).getByText(
          `${sourcePrefix}${userLabel}`,
        ),
      ).toBeVisible();
      expect(
        within(screen.getByText("/repo-guide").closest("li")!).getByText(
          `${sourcePrefix}${repoLabel}`,
        ),
      ).toBeVisible();
      expect(
        within(screen.getByText("/repository-audit").closest("li")!).getByText(
          `${sourcePrefix}${repoLabel}`,
        ),
      ).toBeVisible();
      expect(
        within(screen.getByText("/projected-sync").closest("li")!).getByText(
          `${sourcePrefix}${projectedLabel}`,
        ),
      ).toBeVisible();
      expect(
        within(screen.getByText("/cross-harness").closest("li")!).getByText(
          `${sourcePrefix}Claude Code`,
        ),
      ).toBeVisible();
      expect(
        within(screen.getByText("/acme-plugin-skill").closest("li")!).getByText(
          `${sourcePrefix}acme-plugin`,
        ),
      ).toBeVisible();

      // Collapse again, then filter by localized source term via AgentSkillsManager toolbar.
      fireEvent.click(expandButton);
      expect(screen.queryByText("/projected-sync")).toBeNull();

      fireEvent.change(filterInput, { target: { value: projectedLabel } });
      expect(await screen.findByText("/projected-sync")).toBeVisible();
      expect(screen.queryByText("/repo-guide")).toBeNull();
      expect(screen.getByText("1 / 8")).toBeVisible();

      // Localized user source query matches both ready and unsupported user-sourced skills.
      fireEvent.change(filterInput, { target: { value: userLabel } });
      expect(await screen.findByText("/secret-local")).toBeVisible();
      expect(screen.getByText("/clean-notes")).toBeVisible();
      expect(screen.queryByText("/projected-sync")).toBeNull();
      expect(screen.getByText("2 / 8")).toBeVisible();

      // Search owns disclosure while filtering. Clearing restores the prior choice.
      expect(screen.queryByRole("button", { name: /Studio Mac/ })).toBeNull();
      fireEvent.change(filterInput, { target: { value: "" } });
      expect(
        screen.getByRole("button", { name: /Studio Mac/ }),
      ).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByText("/secret-local")).toBeNull();

      // Raw backend source tokens still match when filtering.
      fireEvent.change(filterInput, { target: { value: "repo" } });
      expect(await screen.findByText("/repo-guide")).toBeVisible();
      expect(screen.getByText("/repository-audit")).toBeVisible();
      expect(screen.queryByText("/projected-sync")).toBeNull();

      // Localized runtime label ("Claude Code") also matches cross-harness source.
      fireEvent.change(filterInput, { target: { value: "Claude Code" } });
      expect(await screen.findByText("/cross-harness")).toBeVisible();
      expect(screen.queryByText("/repo-guide")).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "gives each Library picker Bind button a unique WCAG 2.5.3 aria-label while preserving compact visible text in %s",
    async (language) => {
      await setLanguage(language);
      const runtime = buildLocalSkillsRuntime();
      let resolvePut!: () => void;
      const putSpy = vi.fn(
        ({ body, params }) =>
          new Promise((resolve) => {
            const payload = body as {
              config: Record<string, unknown>;
              enabled: boolean;
              manifest_version: string;
            };
            resolvePut = () =>
              resolve({
                agent_actor_id: params.agentId,
                binding_version: 3,
                config: payload.config,
                enabled: payload.enabled,
                id: `binding-${params.skillId}`,
                skill: {
                  manifest_version: payload.manifest_version,
                  skill_id: params.skillId,
                },
                tenant_id: "tenant-northstar",
                updated_at: "2026-12-23T00:00:00Z",
                updated_by_actor_id: "actor-jenny",
              });
          }),
      );
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
        putSpy,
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
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const fromLibraryButtonText =
        language === "zh-CN" ? "\u4ece\u5e93\u6dfb\u52a0" : "From Library";
      fireEvent.click(
        await screen.findByRole("button", { name: fromLibraryButtonText }),
      );

      const dialog = await screen.findByRole("dialog");
      const visibleBindText = language === "zh-CN" ? "\u7ed1\u5b9a" : "Bind";
      const expectedNames = [
        `${visibleBindText} /impeccable`,
        `${visibleBindText} /release-notes`,
        `${visibleBindText} /sql-review`,
      ];

      const rowButtons = within(dialog)
        .getAllByRole("button")
        .filter((btn) => btn.textContent?.trim() === visibleBindText);
      expect(rowButtons).toHaveLength(3);
      expect(rowButtons.map((btn) => btn.getAttribute("aria-label"))).toEqual(
        expectedNames,
      );

      // WCAG 2.5.3 Label in Name: every accessible name starts with the visible button label.
      for (const button of rowButtons) {
        expect(button.textContent?.trim()).toBe(visibleBindText);
        expect(
          button.getAttribute("aria-label")?.startsWith(visibleBindText),
        ).toBe(true);
      }

      // Clicking a targeted button binds that exact Skill and keeps its scoped aria-label while disabled.
      const impeccableButton = within(dialog).getByRole("button", {
        name: `${visibleBindText} /impeccable`,
      });
      fireEvent.click(impeccableButton);
      await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
      expect(impeccableButton).toBeDisabled();
      expect(impeccableButton).toHaveAttribute(
        "aria-label",
        `${visibleBindText} /impeccable`,
      );
      resolvePut();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "gives repeated LocalSkillsPanel Import/Update and Preview SKILL.md buttons unique target-scoped aria-labels with safe blank-name fallbacks (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const runtime = createTestTeamHubRuntime();
      runtime.seed.localComputers = [
        {
          ...runtime.seed.localComputers[0]!,
          computer_id: "comp-studio-mac",
          display_name: "Studio Mac",
          runtimes: [{ models: [], status: "ready", type: "antigravity" }],
          status: "online",
        },
      ];
      runtime.seed.skillManifests = [
        {
          access_scope: "owner",
          availability: "active",
          config_schema: {},
          created_at: "2026-12-22T00:00:00Z",
          created_by_actor_id: "actor-jenny",
          description: "Owned skill.",
          file_count: 1,
          manifest_version: "1.0.0",
          name: "owned-skill",
          owner_actor_id: "actor-jenny",
          package_name: "owned-skill",
          package_sha256: "a".repeat(64),
          size_bytes: 1024,
          skill_id: "skill-owned",
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-22T00:00:00Z",
          updated_by_actor_id: "actor-jenny",
        },
      ];
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
        ({ params }) => ({
          computer_id: params.computerId,
          expires_at: "2026-12-27T00:00:00Z",
          items: [
            {
              candidate_ref: "cand-alpha",
              description: "Alpha skill",
              file_count: 2,
              importability: "ready" as const,
              manifest_excerpt: "---\nname: alpha-skill\n---",
              name: "alpha-skill",
              native_enabled: true,
              native_source: "user",
              normalizations: [],
              package_sha256: "1".repeat(64),
              risk_flags: [],
              size_bytes: 1200,
            },
            {
              candidate_ref: "cand-owned",
              description: "Owned update skill",
              file_count: 2,
              importability: "ready" as const,
              manifest_excerpt: "---\nname: owned-skill\n---",
              name: "owned-skill",
              native_enabled: true,
              native_source: "user",
              normalizations: [],
              package_sha256: "2".repeat(64),
              risk_flags: [],
              size_bytes: 1400,
            },
            {
              candidate_ref: "cand-blank",
              description: "Unnamed fallback skill",
              file_count: 1,
              importability: "ready" as const,
              manifest_excerpt: "---\nname: blank\n---",
              name: "   ",
              native_enabled: true,
              native_source: "user",
              normalizations: [],
              package_sha256: "3".repeat(64),
              risk_flags: [],
              size_bytes: 800,
            },
          ],
          runtime_type: "antigravity" as const,
          scan_id: "scan-a11y",
        }),
      );

      render(
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LocalSkillsPanel
              fixedComputerId="comp-studio-mac"
              fixedRuntimeType="antigravity"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const alphaRow = (await screen.findByText("/alpha-skill")).closest("li")!;
      const ownedRow = screen.getByText("/owned-skill").closest("li")!;
      const blankRow = screen
        .getByText("Unnamed fallback skill")
        .closest("li")!;

      const visibleImport = zh
        ? zhCN.skills.localImportButton
        : "Import to Library";
      const visibleUpdate = zh
        ? zhCN.skills.localUpdateLibraryButton
        : "Update version";
      const visibleShow = zh ? zhCN.skills.showExcerpt : "Preview SKILL.md";
      const visibleHide = zh ? zhCN.skills.hideExcerpt : "Hide preview";

      const formatActionTarget = (action: string, target: string) =>
        zh
          ? uxA11yW2ZhCN.uxA11yW2.actionOnTarget
              .replace("{action}", action)
              .replace("{target}", target)
          : `${action}: ${target}`;

      const alphaImport = within(alphaRow).getByRole("button", {
        name: formatActionTarget(visibleImport, "/alpha-skill"),
      });
      const alphaPreview = within(alphaRow).getByRole("button", {
        name: formatActionTarget(visibleShow, "/alpha-skill"),
      });
      expect(alphaImport.textContent?.trim()).toBe(visibleImport);
      expect(alphaPreview.textContent?.trim()).toBe(visibleShow);

      // Toggling preview updates aria-label to Hide preview scoped to /alpha-skill.
      fireEvent.click(alphaPreview);
      expect(alphaPreview).toHaveAttribute(
        "aria-label",
        formatActionTarget(visibleHide, "/alpha-skill"),
      );
      expect(alphaPreview.textContent?.trim()).toBe(visibleHide);

      const ownedUpdate = within(ownedRow).getByRole("button", {
        name: formatActionTarget(visibleUpdate, "/owned-skill"),
      });
      const ownedPreview = within(ownedRow).getByRole("button", {
        name: formatActionTarget(visibleShow, "/owned-skill"),
      });
      expect(ownedUpdate.textContent?.trim()).toBe(visibleUpdate);
      expect(ownedPreview.textContent?.trim()).toBe(visibleShow);

      // Blank skill name falls back safely to base button label without dangling "/" or ": ".
      const blankImport = within(blankRow).getByRole("button", {
        name: visibleImport,
      });
      const blankPreview = within(blankRow).getByRole("button", {
        name: visibleShow,
      });
      expect(blankImport.getAttribute("aria-label")).toBeNull();
      expect(blankPreview.getAttribute("aria-label")).toBeNull();
    },
  );
});
