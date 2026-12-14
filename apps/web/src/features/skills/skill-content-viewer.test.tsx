import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SkillContentViewer } from "./skill-content-viewer";
import { skillManifestContentQueryKey } from "./skills-queries";

afterEach(cleanup);

describe("SkillContentViewer Go null-slice resilience (#1278)", () => {
  it("renders SKILL.md cleanly when TeamHub returns files: null", async () => {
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
        skill_md: "---\nname: builtin-reviewer\n---\n\n# Reviewer\n",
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

    expect(await screen.findByText(/# Reviewer/)).toBeVisible();
    expect(screen.queryByText(/Package files/i)).toBeNull();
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
