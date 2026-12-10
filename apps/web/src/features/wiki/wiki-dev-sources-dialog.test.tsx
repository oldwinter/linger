import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { translate } from "@/i18n/language";
import { WikiDevSourcesDialog } from "./wiki-dev-sources-dialog";
import { wikiMessages as m } from "./wiki.messages";

describe("WikiDevSourcesDialog", () => {
  it("loads the current whitelist policy and saves updated fields", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/dev-sources/policy",
      () => ({
        allowed_github_repos: ["oldwinter/linger"],
        allowed_web_domains: ["postgresql.org"],
        blocked_extensions: ["snap"],
        enabled_kinds: ["agent_report", "github_pr", "web_clip"],
        max_content_bytes: 524288,
        min_prose_bytes: 40,
        owner_actor_id: "actor-human",
        require_finalized_reports: true,
        tenant_id: "tenant-northstar",
        updated_at: "2026-12-09T00:00:00Z",
      }),
    );

    const putBodies: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/dev-sources/policy",
      ({ body }) => {
        putBodies.push(body);
        return {
          ...(body as Record<string, unknown>),
          owner_actor_id: "actor-human",
          tenant_id: "tenant-northstar",
          updated_at: "2026-12-09T01:00:00Z",
        };
      },
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              queries: { retry: false },
              mutations: { retry: false },
            },
          })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiDevSourcesDialog onClose={onClose} tenantId="tenant-northstar" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const agentCheckbox = await screen.findByLabelText(
      translate(m.devSourcesKindAgentReport),
    );
    expect(agentCheckbox).toBeChecked();

    const issueCheckbox = screen.getByLabelText(
      translate(m.devSourcesKindGithubIssue),
    );
    expect(issueCheckbox).not.toBeChecked();
    fireEvent.click(issueCheckbox);
    expect(issueCheckbox).toBeChecked();

    const reposInput = screen.getByLabelText(
      new RegExp(translate(m.devSourcesAllowedRepos), "u"),
    );
    fireEvent.change(reposInput, {
      target: { value: "oldwinter/linger\noldwinter/herdr" },
    });

    const saveButton = screen.getByRole("button", {
      name: translate(m.devSourcesSave),
    });
    expect(saveButton).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        translate(m.devSourcesSaved),
      ),
    );
    expect(putBodies).toEqual([
      {
        allowed_github_repos: ["oldwinter/linger", "oldwinter/herdr"],
        allowed_web_domains: ["postgresql.org"],
        blocked_extensions: ["snap"],
        enabled_kinds: [
          "agent_report",
          "github_pr",
          "web_clip",
          "github_issue",
        ],
        max_content_bytes: 524288,
        min_prose_bytes: 40,
        require_finalized_reports: true,
      },
    ]);
  });
});
