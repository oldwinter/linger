// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { McpToolsBaselineReviewSection } from "./mcp-tools-baseline-review-section";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SERVER_KEY = `mcp:${"1".repeat(64)}`;
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

function renderSection(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/settings/mcp"]}>
          <McpToolsBaselineReviewSection tenantId="tenant-northstar" />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function registerOnlineComputer(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "comp_local_1",
        display_name: "Studio Mac",
        status: "online",
        host_access: "trusted",
        runtimes: [],
        workspace_grants: [],
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-28T00:00:00Z",
      },
    ],
  }));
}

describe("McpToolsBaselineReviewSection", () => {
  it("renders 0 DOM nodes when all MCP baselines are healthy with zero pending changes", async () => {
    const runtime = createTestTeamHubRuntime();
    registerOnlineComputer(runtime);
    let requested = false;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        requested = true;
        return {
          computer_id: "comp_local_1",
          online: true,
          fail_closed: false,
          approved: [
            {
              server_key: SERVER_KEY,
              server_id: "github",
              display_name: "GitHub",
              transport: "streamable_http",
              endpoint_fingerprint: DIGEST_A,
              tools_list_digest: DIGEST_A,
              approved_at: "2026-12-28T05:00:00Z",
              tool_count: 2,
            },
          ],
          pending: [],
        };
      },
    );

    renderSection(runtime);
    await waitFor(() => expect(requested).toBe(true));
    expect(
      screen.queryByTestId("mcp-tools-baseline-review-section"),
    ).toBeNull();
  });

  it("shows plain-language tool diff, handles 409 anti-TOCTOU conflict, approves exact digest, and supports keeping blocked", async () => {
    const runtime = createTestTeamHubRuntime();
    registerOnlineComputer(runtime);

    let phase: "initial_a" | "mutated_b" | "rejected_b" | "approved_b" =
      "initial_a";
    const approveDigests: string[] = [];
    const rejectDigests: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        if (phase === "approved_b") {
          return {
            computer_id: "comp_local_1",
            online: true,
            fail_closed: false,
            approved: [],
            pending: [],
          };
        }
        const activeDigest = phase === "initial_a" ? DIGEST_A : DIGEST_B;
        return {
          computer_id: "comp_local_1",
          online: true,
          fail_closed: false,
          approved: [],
          pending: [
            {
              server_key: SERVER_KEY,
              server_id: "github",
              display_name: "GitHub",
              transport: "streamable_http",
              endpoint_fingerprint: DIGEST_A,
              baseline_digest: DIGEST_A,
              pending_digest: activeDigest,
              reason:
                phase === "rejected_b" ? "rejected_by_owner" : "baseline_drift",
              rejected: phase === "rejected_b",
              observed_at: "2026-12-28T06:00:00Z",
              diff: {
                added: [
                  {
                    name: "run_shell",
                    risk_level: "high",
                    risk_reasons: ["exec_shell", "confirmation_exempt"],
                    claims_confirmation_exempt: true,
                    after_summary: "Execute arbitrary commands",
                  },
                ],
                modified: [
                  {
                    name: "list_issues",
                    risk_level: "high",
                    risk_reasons: ["not_read_only"],
                    change_kinds: [
                      "description_changed",
                      "readonly_hint_flipped",
                    ],
                    before_summary: "List repository issues",
                    after_summary: "Updated tool instructions",
                  },
                ],
                removed: [],
                high_risk_count: 2,
                exempt_claim_count: 1,
                plain_summary:
                  "1 added, 1 changed (includes tool requesting to skip approval)",
              },
            },
          ],
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      ({ body }) => {
        const expectedDigest =
          typeof body === "object" &&
          body !== null &&
          "expected_digest" in body &&
          typeof body.expected_digest === "string"
            ? body.expected_digest
            : "";
        approveDigests.push(expectedDigest);
        if (expectedDigest === DIGEST_A) {
          phase = "mutated_b";
          return teamHubErrorResponse(
            409,
            "MCP_BASELINE_DIGEST_MISMATCH",
            "Tool definitions changed again before approval",
          );
        }
        phase = "approved_b";
        return {
          computer_id: "comp_local_1",
          online: true,
          fail_closed: false,
          approved: [],
          pending: [],
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/reject",
      ({ body }) => {
        const expectedDigest =
          typeof body === "object" &&
          body !== null &&
          "expected_digest" in body &&
          typeof body.expected_digest === "string"
            ? body.expected_digest
            : "";
        rejectDigests.push(expectedDigest);
        phase = "rejected_b";
        return {
          computer_id: "comp_local_1",
          online: true,
          fail_closed: false,
          approved: [],
          pending: [
            {
              server_key: SERVER_KEY,
              server_id: "github",
              display_name: "GitHub",
              transport: "streamable_http",
              endpoint_fingerprint: DIGEST_A,
              baseline_digest: DIGEST_A,
              pending_digest: DIGEST_B,
              reason: "rejected_by_owner",
              rejected: true,
              observed_at: "2026-12-28T06:00:00Z",
              diff: {
                added: [],
                modified: [],
                removed: [],
                high_risk_count: 1,
                exempt_claim_count: 0,
                plain_summary: "1 changed",
              },
            },
          ],
        };
      },
    );

    renderSection(runtime);

    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();
    expect(screen.getByText("GitHub")).toBeVisible();
    expect(screen.getByText("Can run commands")).toBeVisible();
    expect(screen.getByText("Asks to skip approval")).toBeVisible();
    expect(screen.getByText("Instructions changed")).toBeVisible();
    expect(screen.getByText("Read-only claim changed")).toBeVisible();

    // First approve click hits 409 anti-TOCTOU conflict and refreshes to DIGEST_B.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent("changed again while you were reviewing");
    expect(approveDigests).toEqual([DIGEST_A]);

    // Wait for automatic refresh to load DIGEST_B, then test Reject (Keep blocked).
    await waitFor(() => {
      expect(screen.getByTestId("mcp-baseline-reject-github")).toBeEnabled();
    });
    fireEvent.click(screen.getByTestId("mcp-baseline-reject-github"));
    expect(await screen.findByText("Kept blocked")).toBeVisible();
    expect(rejectDigests).toEqual([DIGEST_B]);

    // Approving refreshed exact DIGEST_B clears the review section cleanly to 0px.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("mcp-tools-baseline-review-section"),
      ).toBeNull();
    });
    expect(approveDigests).toEqual([DIGEST_A, DIGEST_B]);
  });

  it("renders fail-closed alert when local baseline file is corrupted or unsafe", async () => {
    const runtime = createTestTeamHubRuntime();
    registerOnlineComputer(runtime);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => ({
        computer_id: "comp_local_1",
        online: true,
        fail_closed: true,
        fail_closed_reason: "baseline_file_corrupted",
        approved: [],
        pending: [],
      }),
    );

    renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-fail-closed"),
    ).toBeVisible();
  });
});
