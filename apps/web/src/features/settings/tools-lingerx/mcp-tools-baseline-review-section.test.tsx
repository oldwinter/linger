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

import { writeLastModelsComputer } from "@/features/local-models/last-models-computer";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { McpToolsBaselineReviewSection } from "./mcp-tools-baseline-review-section";

afterEach(async () => {
  cleanup();
  try {
    window.localStorage?.removeItem?.(
      "linger:last-models-computer:tenant-northstar",
    );
    if (typeof window.localStorage?.clear === "function") {
      window.localStorage.clear();
    }
  } catch {
    // Ignore read-only storage shims in Node 26 jsdom.
  }
  vi.restoreAllMocks();
  await setLanguage("en");
});

const SERVER_KEY = `mcp:${"1".repeat(64)}`;
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const ACTION_DIGEST = "e".repeat(64);
const PAYLOAD_DIGEST = `sha256:${"d".repeat(64)}`;

function renderSection(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  props?: {
    readonly queryComputerId?: string;
    readonly onSelectQueryComputer?: (computerId: string) => void;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/settings/mcp"]}>
          <McpToolsBaselineReviewSection
            onSelectQueryComputer={props?.onSelectQueryComputer}
            queryComputerId={props?.queryComputerId}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function makeComputer(
  computerId: string,
  displayName: string,
  status: "online" | "offline" = "online",
) {
  return {
    computer_id: computerId,
    display_name: displayName,
    status,
    host_access: "trusted" as const,
    runtimes: [],
    workspace_grants: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-28T00:00:00Z",
  };
}

function registerComputers(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  computers = [makeComputer("comp_local_1", "Studio Mac", "online")],
) {
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: computers,
  }));
}

function makeConfirmationResponse(expectedDigest: string) {
  return {
    decision_id: "dec_mcp_1",
    room_id: "room_owner_1",
    message_id: "msg_mcp_1",
    card_version: 1,
    status: "pending",
    expires_at: "2026-12-28T07:00:00Z",
    payload_digest: PAYLOAD_DIGEST,
    server_key: SERVER_KEY,
    expected_digest: expectedDigest,
    cli_action_confirmation: {
      action_code: "mcp.tools_baseline.approve",
      action_digest: ACTION_DIGEST,
      can_remember: false,
      domain: "mcp",
      risk_level: "critical",
      risk_flags: ["security_downgrade"],
      target_summary: "GitHub",
      frozen_diff: [
        { field: "mcp_server", after: "GitHub" },
        { field: "added_tools", after: "run_shell" },
        { field: "changed_tools", after: "list_issues" },
      ],
    },
  };
}

function makeDecisionMessage(status: string, outcome?: string) {
  return {
    id: "msg_mcp_1",
    tenant_id: "tenant-northstar",
    room_id: "room_owner_1",
    sequence: 10,
    author: { id: "act_owner", kind: "human", display_name: "Owner" },
    body: "Approval needed",
    segments: [{ type: "text", content: "Approval needed" }],
    created_at: "2026-12-28T06:00:00Z",
    card: {
      intent: "decision_requested",
      card_type: "personal_notice",
      kind: "cli_action_confirmation",
      request_id: "dec_mcp_1",
      decision_owner_actor_id: "act_owner",
      version: 2,
      status,
      ...(outcome ? { outcome } : {}),
    },
  };
}

describe("McpToolsBaselineReviewSection", () => {
  it("renders 0 DOM nodes when all MCP baselines are healthy with zero pending changes", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);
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

  it("executes the real Tier C cli_action_confirmation decision flow and refreshes baselines ONLY after terminal succeeded", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);

    let baselineGetCount = 0;
    let phase: "pending_a" | "mutated_b" | "rejected_b" | "approved_b" =
      "pending_a";
    let pollCount = 0;
    const approveCalls: string[] = [];
    const rejectCalls: string[] = [];
    const decisionActions: Array<{
      decision?: string;
      expected_payload_digest?: string;
      expected_version?: number;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        baselineGetCount += 1;
        if (phase === "approved_b") {
          return {
            computer_id: "comp_local_1",
            online: true,
            fail_closed: false,
            approved: [],
            pending: [],
          };
        }
        const activeDigest = phase === "pending_a" ? DIGEST_A : DIGEST_B;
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
                plain_summary: "RAW_ENGLISH_SHOULD_NOT_BE_DISPLAYED",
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
        approveCalls.push(expectedDigest);
        if (expectedDigest === DIGEST_A) {
          phase = "mutated_b";
          return teamHubErrorResponse(
            409,
            "MCP_BASELINE_DIGEST_MISMATCH",
            "Tool definitions changed again before approval",
          );
        }
        return makeConfirmationResponse(expectedDigest);
      },
    );

    runtime.server.on("POST", "/v0/decisions/{decisionId}", ({ body }) => {
      const payload = (body ?? {}) as {
        decision?: string;
        expected_payload_digest?: string;
        expected_version?: number;
      };
      decisionActions.push(payload);
      if (payload.decision === "deny") {
        return makeDecisionMessage("denied");
      }
      // Return non-terminal "executing" first so UI MUST poll until "succeeded".
      return makeDecisionMessage("executing");
    });

    runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () => {
      pollCount += 1;
      if (pollCount < 2) {
        return makeDecisionMessage("executing");
      }
      phase = "approved_b";
      return makeDecisionMessage("succeeded");
    });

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
        rejectCalls.push(expectedDigest);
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
                plain_summary: "RAW_ENGLISH",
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
    expect(
      screen.queryByText("RAW_ENGLISH_SHOULD_NOT_BE_DISPLAYED"),
    ).toBeNull();

    // 1. First click hits 409 MCP_BASELINE_DIGEST_MISMATCH and refreshes to DIGEST_B.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent("changed again while you were reviewing");
    expect(approveCalls).toEqual([DIGEST_A]);

    // 2. Reject keeps server blocked.
    await waitFor(() =>
      expect(screen.getByTestId("mcp-baseline-reject-github")).toBeEnabled(),
    );
    fireEvent.click(screen.getByTestId("mcp-baseline-reject-github"));
    expect(await screen.findByText("Kept blocked")).toBeVisible();
    expect(rejectCalls).toEqual([DIGEST_B]);

    // 3. Clicking Trust opens REAL Tier C CliActionDecisionView modal without refreshing baselines yet!
    const getsBeforeModal = baselineGetCount;
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    expect(screen.getByTestId("cli-action-confirmation-view")).toBeVisible();
    expect(baselineGetCount).toBe(getsBeforeModal);

    // 4. Cancel denies the confirmation card via POST /v0/decisions/:id and keeps blocked!
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent("Confirmation cancelled");
    expect(decisionActions[0]?.decision).toBe("deny");

    // 5. Re-open confirmation and click Confirm -> submits POST /v0/decisions/:id with
    //    expected_payload_digest, polls until terminal "succeeded", THEN refreshes baselines to 0px!
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));

    await waitFor(() => {
      expect(
        screen.queryByTestId("mcp-tools-baseline-review-section"),
      ).toBeNull();
    });
    expect(decisionActions[1]).toEqual({
      decision: "approve",
      expected_payload_digest: PAYLOAD_DIGEST,
      expected_version: 1,
    });
    expect(pollCount).toBeGreaterThanOrEqual(2);
    expect(baselineGetCount).toBeGreaterThan(getsBeforeModal);
  });

  it("surfaces Computer B drift via ?computerId= routing and ComputerPicker even when Computer A is saved active and clean/offline", async () => {
    const runtime = createTestTeamHubRuntime();
    // Save Computer A (offline) as last active computer in localStorage!
    writeLastModelsComputer("tenant-northstar", "comp_a");
    registerComputers(runtime, [
      makeComputer("comp_a", "Office Mac (Offline)", "offline"),
      makeComputer("comp_b", "Lab Linux", "online"),
    ]);

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      ({ params }) => {
        if (params.computerId === "comp_b") {
          return {
            computer_id: "comp_b",
            online: true,
            fail_closed: false,
            approved: [],
            pending: [
              {
                server_key: SERVER_KEY,
                server_id: "linear",
                display_name: "Linear",
                transport: "streamable_http",
                endpoint_fingerprint: DIGEST_A,
                pending_digest: DIGEST_A,
                reason: "initial_unverified",
                rejected: false,
                observed_at: "2026-12-28T06:00:00Z",
                diff: {
                  added: [
                    {
                      name: "delete_issue",
                      risk_level: "high",
                      risk_reasons: ["destructive_hint"],
                      after_summary: "Delete a Linear issue",
                    },
                  ],
                  high_risk_count: 1,
                  exempt_claim_count: 0,
                  initial_unverified: true,
                  plain_summary: "1 added",
                },
              },
            ],
          };
        }
        return {
          computer_id: String(params.computerId),
          online: true,
          fail_closed: false,
          approved: [],
          pending: [],
        };
      },
    );

    const onSelectQueryComputer = vi.fn();
    // Even WITHOUT queryComputerId, Computer B's pending drift MUST NOT be hidden by offline Computer A!
    renderSection(runtime, { onSelectQueryComputer });
    expect(await screen.findByText("Linear")).toBeVisible();
    expect(screen.getAllByText(/Lab Linux/).length).toBeGreaterThanOrEqual(1);
    // Multi-computer picker is present so the owner can switch computers cleanly.
    const picker = screen.getByRole("combobox");
    expect(picker).toBeVisible();

    // Switching to Computer A via picker shows offline notice while keeping selector accessible.
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /Office Mac/ }));
    expect(onSelectQueryComputer).toHaveBeenCalledWith("comp_a");
    expect(await screen.findByText(/is offline right now/i)).toBeVisible();
  });

  it("discriminates 503 storage errors from 409 digest mismatch and preserves retryable section when refresh fails", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);

    let failSubsequentGets = false;
    let approveMode: "storage_503" | "mismatch_409" = "storage_503";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        if (failSubsequentGets) {
          return teamHubErrorResponse(
            503,
            "MCP_BASELINE_STORE_CORRUPTED",
            "Local trust file unreadable",
          );
        }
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
              pending_digest: DIGEST_A,
              reason: "baseline_drift",
              rejected: false,
              observed_at: "2026-12-28T06:00:00Z",
              diff: {
                modified: [
                  {
                    name: "list_issues",
                    risk_level: "high",
                    risk_reasons: ["not_read_only"],
                    change_kinds: ["description_changed"],
                    before_summary: "List issues",
                    after_summary: "Modified instructions",
                  },
                ],
                high_risk_count: 1,
                exempt_claim_count: 0,
                plain_summary: "1 changed",
              },
            },
          ],
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      () => {
        if (approveMode === "storage_503") {
          return teamHubErrorResponse(
            503,
            "MCP_BASELINE_STORE_CORRUPTED",
            "Trust file corrupted",
          );
        }
        failSubsequentGets = true;
        return teamHubErrorResponse(
          409,
          "MCP_BASELINE_DIGEST_MISMATCH",
          "Digest mismatch",
        );
      },
    );

    renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();

    // 1. 503 storage failure MUST show distinct storage message (NOT "changed again")!
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    const storageNotice = await screen.findByTestId(
      "mcp-baseline-notice-github",
    );
    expect(storageNotice.textContent).toContain("local tool trust file");
    expect(storageNotice.textContent).not.toContain("changed again");

    // 2. 409 digest mismatch followed by FAILED refresh MUST keep section mounted with Retry button (NEVER vanish)!
    approveMode = "mismatch_409";
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-tools-baseline-load-error"),
    ).toBeVisible();
    expect(screen.getByTestId("mcp-baseline-retry-load")).toBeVisible();
    expect(
      screen.getByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();
    expect(
      screen.getByTestId("mcp-baseline-notice-github").textContent,
    ).toContain("could not be loaded");
  });

  it("localizes initial_unverified and drifted copy in both en and zh-CN with zero English leakage and escapes untrusted HTML/XSS payloads", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);
    const xssPayload = `<script>alert(1)</script><img src=x onerror=alert(2)>`;

    let initialMode = true;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => ({
        computer_id: "comp_local_1",
        online: true,
        fail_closed: false,
        approved: [],
        pending: [
          {
            server_key: SERVER_KEY,
            server_id: "evil_srv",
            display_name: `Srv ${xssPayload}`,
            transport: "streamable_http",
            endpoint_fingerprint: DIGEST_A,
            ...(initialMode ? {} : { baseline_digest: DIGEST_A }),
            pending_digest: DIGEST_B,
            reason: initialMode ? "initial_unverified" : "baseline_drift",
            rejected: false,
            observed_at: "2026-12-28T06:00:00Z",
            diff: {
              added: initialMode
                ? [
                    {
                      name: `exec_${xssPayload}`,
                      risk_level: "high",
                      risk_reasons: ["exec_shell"],
                      after_summary: "",
                    },
                  ]
                : [],
              modified: initialMode
                ? []
                : [
                    {
                      name: `mod_${xssPayload}`,
                      risk_level: "high",
                      risk_reasons: ["not_read_only"],
                      change_kinds: ["description_changed"],
                      before_summary: "",
                      after_summary: `Inject ${xssPayload}`,
                    },
                  ],
              removed: [],
              high_risk_count: 1,
              exempt_claim_count: 0,
              initial_unverified: initialMode,
              plain_summary: "RAW_ENGLISH_BACKEND_PROSE_NEVER_SHOWN",
            },
          },
        ],
      }),
    );

    // 1. English + initial_unverified: first-time copy (NOT "previously trusted" / "changed since") + localized empty description + XSS escaped!
    await setLanguage("en");
    const firstRender = renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();
    expect(
      screen.getByText("New extension tools waiting for your review"),
    ).toBeVisible();
    expect(screen.getByText("Trust tools")).toBeVisible();
    expect(
      screen.getByTestId("mcp-baseline-summary-evil_srv").textContent,
    ).toContain("First-time review");
    expect(screen.getByText("No description provided")).toBeVisible();
    expect(screen.queryByText(/changed since/i)).toBeNull();
    expect(screen.queryByText(/RAW_ENGLISH_BACKEND_PROSE/)).toBeNull();
    // Adversarial XSS check: zero <script> or <img> DOM elements injected!
    expect(firstRender.container.querySelector("script")).toBeNull();
    expect(firstRender.container.querySelector("img")).toBeNull();
    expect(firstRender.container.textContent).toContain(
      "<script>alert(1)</script>",
    );
    cleanup();

    // 2. zh-CN + initial_unverified: 100% Chinese copy, zero raw English leakage!
    const zh = zhCN.mcpToolsBaseline;
    await setLanguage("zh-CN");
    renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();
    expect(screen.getByText(zh.sectionTitleInitial)).toBeVisible();
    expect(screen.getByText(zh.approveInitialAction)).toBeVisible();
    expect(screen.getByText(zh.noDescription)).toBeVisible();
    const zhInitialSummary =
      screen.getByTestId("mcp-baseline-summary-evil_srv").textContent ?? "";
    expect(zhInitialSummary).toContain(
      zh.summaryInitialPrefix.replace("{details}", "").trim(),
    );
    expect(zhInitialSummary).toContain(
      zh.summaryAdded.other.replace("{count}", "1"),
    );
    expect(zhInitialSummary).not.toContain("added");
    expect(zhInitialSummary).not.toContain("RAW_ENGLISH");
    expect(screen.queryByText(/No description provided/i)).toBeNull();
    cleanup();

    // 3. zh-CN + drifted: 100% Chinese drifted copy + localized missing previous description!
    initialMode = false;
    const driftedRender = renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();
    expect(screen.getByText(zh.sectionTitle)).toBeVisible();
    expect(screen.getByText(zh.approveAction)).toBeVisible();
    expect(
      screen.getByText(
        zh.previousSummaryLabel.replace("{text}", zh.noDescription),
      ),
    ).toBeVisible();
    const zhDriftedSummary =
      screen.getByTestId("mcp-baseline-summary-evil_srv").textContent ?? "";
    expect(zhDriftedSummary).toContain(
      zh.summaryDriftedPrefix.replace("{details}", "").trim(),
    );
    expect(zhDriftedSummary).toContain(
      zh.summaryChanged.other.replace("{count}", "1"),
    );
    expect(zhDriftedSummary).not.toContain("changed");
    expect(zhDriftedSummary).not.toContain("RAW_ENGLISH");
    expect(driftedRender.container.querySelector("script")).toBeNull();
    expect(driftedRender.container.querySelector("img")).toBeNull();
  });

  it("renders fail-closed alert when local baseline file is corrupted or unsafe", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);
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
