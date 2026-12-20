import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SkillContentViewer } from "./skill-content-viewer";
import { skillManifestContentQueryKey } from "./skills-queries";

afterEach(cleanup);

describe("SkillContentViewer Go null-slice resilience & preview/source modes (#1278)", () => {
  it("renders Markdown preview by default and switches to raw SKILL.md source when files is null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      () => ({
        files: null,
        is_default: true,
        manifest_version: "1.0.0",
        package_name: "builtin-reviewer",
        skill_id: "skill-1",
        skill_md:
          '---\nname: builtin-reviewer\ndescription: "Review diffs carefully."\n---\n\n# Reviewer\n\nCheck edge cases.\n',
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillContentViewer
            manifestVersion="1.0.0"
            skillId="skill-1"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Preview mode renders frontmatter description and Markdown body cleanly.
    expect(await screen.findByText("Reviewer")).toBeVisible();
    expect(screen.getByText("Review diffs carefully.")).toBeVisible();
    expect(screen.queryByText(/Package files/i)).toBeNull();

    // Switching to Source exposes raw frontmatter and Markdown heading syntax.
    fireEvent.click(screen.getByRole("tab", { name: "Source" }));
    expect(screen.getByText(/# Reviewer/)).toBeVisible();
    expect(screen.getByText(/name: builtin-reviewer/)).toBeVisible();
  });

  it("shows a private-fork notice when editing a shared platform or workspace Skill", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
      () => ({
        access_scope: "platform",
        availability: "active",
        file_count: 1,
        files: [{ path: "SKILL.md", size_bytes: 120 }],
        is_default: false,
        manifest_version: "1.0.0",
        package_name: "superpowers",
        skill_id: "simplexai_superpowers",
        skill_md:
          '---\nname: superpowers\ndescription: "Structured engineering workflow."\n---\n\n# Superpowers\n',
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillContentViewer
            editableAgentId="actor-codex"
            manifestVersion="1.0.0"
            skillId="simplexai_superpowers"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Edit SKILL.md" }),
    );
    expect(
      screen.getByText(
        "Saving creates and binds a private version for you without changing the shared original.",
      ),
    ).toBeVisible();
  });

  it("survives cached payloads with null files, null file elements, or null skill_md", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      skillManifestContentQueryKey("tenant-1", "skill-2", "2.0.0"),
      {
        files: [null, { path: "scripts/run.sh", size_bytes: 512 }],
        is_default: false,
        manifest_version: "2.0.0",
        package_name: "custom-runner",
        skill_id: "skill-2",
        skill_md: null,
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SkillContentViewer
            manifestVersion="2.0.0"
            skillId="skill-2"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("scripts/run.sh")).toBeVisible();
    expect(screen.getByText(/v2\.0\.0/)).toBeVisible();
  });
});
