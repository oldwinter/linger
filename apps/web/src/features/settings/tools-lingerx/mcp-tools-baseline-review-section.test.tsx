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
    readonly onSelectQueryComputer?: (computerId: string) => void;
    readonly queryClient?: QueryClient;
    readonly queryComputerId?: string;
  },
) {
  const queryClient =
    props?.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  return {
    ...render(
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
    ),
    queryClient,
  };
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
    expect(
      await screen.findByTestId("mcp-baseline-selected-offline"),
    ).toHaveTextContent(/is offline right now/i);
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

  it("never declares selectedComputerHealthy while Computer A is loading, unsupported, or offline when Computer B has drift", async () => {
    const makeDriftedB = () => ({
      computer_id: "comp_b",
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
          pending_digest: DIGEST_A,
          reason: "baseline_drift",
          rejected: false,
          observed_at: "2026-12-28T06:00:00Z",
          diff: {
            added: [
              {
                name: "run_shell",
                risk_level: "high",
                risk_reasons: ["exec_shell"],
              },
            ],
            high_risk_count: 1,
            exempt_claim_count: 0,
            plain_summary: "1 added",
          },
        },
      ],
    });

    // Branch 1: Computer A is still loading.
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime, [
        makeComputer("comp_a", "Office Mac", "online"),
        makeComputer("comp_b", "Lab Linux", "online"),
      ]);
      let resolveCompA!: () => void;
      const compAPromise = new Promise<void>((resolve) => {
        resolveCompA = resolve;
      });
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        async ({ params }) => {
          if (params.computerId === "comp_a") {
            await compAPromise;
            return {
              computer_id: "comp_a",
              online: true,
              fail_closed: false,
              approved: [],
              pending: [],
            };
          }
          return makeDriftedB();
        },
      );

      renderSection(runtime, { queryComputerId: "comp_a" });
      expect(
        await screen.findByTestId("mcp-baseline-selected-loading"),
      ).toBeVisible();
      expect(screen.queryByTestId("mcp-baseline-selected-healthy")).toBeNull();
      expect(
        screen.getByTestId("mcp-tools-baseline-review-section").textContent,
      ).not.toMatch(/stay paused|changed since/i);
      resolveCompA();
      expect(
        await screen.findByTestId("mcp-baseline-selected-healthy"),
      ).toBeVisible();
      // Healthy Computer A MUST NOT display contradictory "tools paused / changed" section subtitle!
      const healthySectionEn =
        screen.getByTestId("mcp-tools-baseline-review-section").textContent ??
        "";
      expect(healthySectionEn).not.toMatch(/stay paused|changed since/i);
      cleanup();
    }

    // Branch 1b: zh-CN healthy Computer A selected while Computer B has drift -> zero contradictory paused subtitle!
    {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime, [
        makeComputer("comp_a", "Office Mac", "online"),
        makeComputer("comp_b", "Lab Linux", "online"),
      ]);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        ({ params }) =>
          params.computerId === "comp_a"
            ? {
                computer_id: "comp_a",
                online: true,
                fail_closed: false,
                approved: [],
                pending: [],
              }
            : makeDriftedB(),
      );

      renderSection(runtime, { queryComputerId: "comp_a" });
      expect(
        await screen.findByTestId("mcp-baseline-selected-healthy"),
      ).toBeVisible();
      const healthySectionZh =
        screen.getByTestId("mcp-tools-baseline-review-section").textContent ??
        "";
      expect(healthySectionZh).toContain(
        zhCN.mcpToolsBaseline.selectedComputerHealthy.replace(
          "{computer}",
          "Office Mac",
        ),
      );
      expect(healthySectionZh).not.toContain(
        zhCN.mcpToolsBaseline.sectionDescription.replace(
          "{computer}",
          "Office Mac",
        ),
      );
      await setLanguage("en");
      cleanup();
    }

    // Branch 2: Computer A returns unsupported: true.
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime, [
        makeComputer("comp_a", "Old Daemon Mac", "online"),
        makeComputer("comp_b", "Lab Linux", "online"),
      ]);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        ({ params }) =>
          params.computerId === "comp_a"
            ? {
                computer_id: "comp_a",
                online: true,
                unsupported: true,
                fail_closed: false,
                approved: [],
                pending: [],
              }
            : makeDriftedB(),
      );

      renderSection(runtime, { queryComputerId: "comp_a" });
      expect(
        await screen.findByTestId("mcp-baseline-selected-unsupported"),
      ).toBeVisible();
      expect(screen.queryByTestId("mcp-baseline-selected-healthy")).toBeNull();
      expect(
        screen.getByTestId("mcp-tools-baseline-review-section").textContent,
      ).not.toMatch(/stay paused|changed since/i);
      cleanup();
    }

    // Branch 3: Computer A is listed online in inventory but GET returns online: false.
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime, [
        makeComputer("comp_a", "Sleepy Mac", "online"),
        makeComputer("comp_b", "Lab Linux", "online"),
      ]);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        ({ params }) =>
          params.computerId === "comp_a"
            ? {
                computer_id: "comp_a",
                online: false,
                fail_closed: false,
                approved: [],
                pending: [],
              }
            : makeDriftedB(),
      );

      renderSection(runtime, { queryComputerId: "comp_a" });
      expect(
        await screen.findByTestId("mcp-baseline-selected-offline"),
      ).toBeVisible();
      expect(screen.queryByTestId("mcp-baseline-selected-healthy")).toBeNull();
      expect(
        screen.getByTestId("mcp-tools-baseline-review-section").textContent,
      ).not.toMatch(/stay paused|changed since/i);
    }
  });

  it("prunes stale notices on first auto-refresh returning pending=[] across 409, state_conflict, and unknown terminal status (zero dead shell)", async () => {
    const makePendingView = () => ({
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
            added: [
              {
                name: "run_shell",
                risk_level: "high",
                risk_reasons: ["exec_shell"],
              },
            ],
            high_risk_count: 1,
            exempt_claim_count: 0,
          },
        },
      ],
    });
    const emptyView = {
      computer_id: "comp_local_1",
      online: true,
      fail_closed: false,
      approved: [],
      pending: [],
    };

    // Case (a): card creation 409 -> first auto-refresh returns pending=[] -> cleanly unmounts to null!
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      let cleared = false;
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        () => (cleared ? emptyView : makePendingView()),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
        () => {
          cleared = true;
          return teamHubErrorResponse(
            409,
            "MCP_BASELINE_DIGEST_MISMATCH",
            "Tools already reconciled",
          );
        },
      );

      renderSection(runtime);
      expect(
        await screen.findByTestId("mcp-tools-baseline-review-section"),
      ).toBeVisible();
      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
      await waitFor(() =>
        expect(
          screen.queryByTestId("mcp-tools-baseline-review-section"),
        ).toBeNull(),
      );
      cleanup();
    }

    // Case (b): card failed/state_conflict -> first auto-refresh returns pending=[] -> cleanly unmounts to null!
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      let cleared = false;
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        () => (cleared ? emptyView : makePendingView()),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
        () => makeConfirmationResponse(DIGEST_A),
      );
      runtime.server.on("POST", "/v0/decisions/{decisionId}", () => {
        cleared = true;
        return makeDecisionMessage(
          "failed",
          "state_conflict: already approved elsewhere",
        );
      });

      renderSection(runtime);
      expect(
        await screen.findByTestId("mcp-tools-baseline-review-section"),
      ).toBeVisible();
      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
      expect(
        await screen.findByTestId("mcp-baseline-confirm-panel"),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm and trust" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByTestId("mcp-tools-baseline-review-section"),
        ).toBeNull(),
      );
      cleanup();
    }

    // Case (c): card unknown terminal status -> first auto-refresh returns pending=[] -> cleanly unmounts to null!
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      let cleared = false;
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        () => (cleared ? emptyView : makePendingView()),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
        () => makeConfirmationResponse(DIGEST_A),
      );
      runtime.server.on("POST", "/v0/decisions/{decisionId}", () => {
        cleared = true;
        return makeDecisionMessage("unknown");
      });

      renderSection(runtime);
      expect(
        await screen.findByTestId("mcp-tools-baseline-review-section"),
      ).toBeVisible();
      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
      expect(
        await screen.findByTestId("mcp-baseline-confirm-panel"),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm and trust" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByTestId("mcp-tools-baseline-review-section"),
        ).toBeNull(),
      );
    }
  });

  it("keeps confirmation modal open on deny failure (never falsely claiming cancelled) and handles unknown terminal status cleanly", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);

    let denyAttempts = 0;
    let messagePollMode: "still_pending" | "unknown" = "still_pending";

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
            server_id: "github",
            display_name: "GitHub",
            transport: "streamable_http",
            endpoint_fingerprint: DIGEST_A,
            baseline_digest: DIGEST_A,
            pending_digest: DIGEST_B,
            reason: "baseline_drift",
            rejected: false,
            observed_at: "2026-12-28T06:00:00Z",
            diff: {
              added: [
                {
                  name: "run_shell",
                  risk_level: "high",
                  risk_reasons: ["exec_shell"],
                },
              ],
              high_risk_count: 1,
              exempt_claim_count: 0,
              plain_summary: "1 added",
            },
          },
        ],
      }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      () => makeConfirmationResponse(DIGEST_B),
    );

    runtime.server.on("POST", "/v0/decisions/{decisionId}", ({ body }) => {
      const payload = (body ?? {}) as { decision?: string };
      if (payload.decision === "deny") {
        denyAttempts += 1;
        if (denyAttempts === 1) {
          return teamHubErrorResponse(
            503,
            "TEMPORARY_UNAVAILABLE",
            "Network drop",
          );
        }
        return makeDecisionMessage("denied");
      }
      messagePollMode = "unknown";
      return makeDecisionMessage("executing");
    });

    runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () =>
      makeDecisionMessage(
        messagePollMode === "unknown" ? "unknown" : "pending",
      ),
    );

    renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();

    // 1. Open confirmation and click Cancel -> server fails with 503 and re-read sees "pending".
    //    Dialog MUST stay open with error and MUST NOT claim "Confirmation cancelled"!
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      await screen.findByText(/Could not cancel this confirmation/i),
    ).toBeVisible();
    expect(screen.getByTestId("mcp-baseline-confirm-panel")).toBeVisible();
    expect(screen.queryByTestId("mcp-baseline-notice-github")).toBeNull();

    // 2. Retrying Cancel succeeds and closes dialog cleanly with cancelled notice.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByTestId("mcp-baseline-confirm-panel")).toBeNull(),
    );
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent("Confirmation cancelled");

    // 3. Re-open and Confirm -> terminal "unknown" status MUST close dialog (preventing
    //    duplicate resubmission on the stale card) and show localized verification notice.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));

    await waitFor(() =>
      expect(screen.queryByTestId("mcp-baseline-confirm-panel")).toBeNull(),
    );
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent(/final result could not be confirmed yet/i);
  });

  it("clears stale conflictRefreshFailedNotice on successful Retry and returns null when pending becomes empty", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);

    let getPhase: "initial_pending" | "fail_once" | "empty_healthy" =
      "initial_pending";

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        if (getPhase === "fail_once") {
          return teamHubErrorResponse(
            502,
            "DAEMON_REQUEST_FAILED",
            "Transient network error",
          );
        }
        if (getPhase === "empty_healthy") {
          return {
            computer_id: "comp_local_1",
            online: true,
            fail_closed: false,
            approved: [],
            pending: [],
          };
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
                added: [
                  {
                    name: "run_shell",
                    risk_level: "high",
                    risk_reasons: ["exec_shell"],
                  },
                ],
                high_risk_count: 1,
                exempt_claim_count: 0,
                plain_summary: "1 added",
              },
            },
          ],
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      () => makeConfirmationResponse(DIGEST_A),
    );

    runtime.server.on("POST", "/v0/decisions/{decisionId}", () => {
      getPhase = "fail_once";
      return makeDecisionMessage(
        "failed",
        "state_conflict: tools changed again before approval",
      );
    });

    renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();

    // Trigger confirmation -> state_conflict -> subsequent GET fails -> notice + Retry shown.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));

    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent(/could not be loaded/i);
    expect(screen.getByTestId("mcp-baseline-retry-load")).toBeVisible();

    // Retry succeeds with pending=[] -> stale notice MUST clear and entire section MUST return null!
    getPhase = "empty_healthy";
    fireEvent.click(screen.getByTestId("mcp-baseline-retry-load"));

    await waitFor(() =>
      expect(
        screen.queryByTestId("mcp-tools-baseline-review-section"),
      ).toBeNull(),
    );
  });

  it("never misclassifies LOCAL_COMPUTER_OFFLINE as storage file corruption across GET, approve, and decision failure", async () => {
    // 1. GET returns 503 LOCAL_COMPUTER_OFFLINE.
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
        () =>
          teamHubErrorResponse(
            503,
            "LOCAL_COMPUTER_OFFLINE",
            "Computer disconnected",
          ),
      );

      renderSection(runtime);
      const alert = await screen.findByTestId("mcp-tools-baseline-load-error");
      expect(alert.textContent).toContain("went offline");
      expect(alert.textContent).not.toContain("local tool trust file");
      cleanup();
    }

    // 2. POST approve returns 503 LOCAL_COMPUTER_OFFLINE, and decision failure returns computer_offline:.
    {
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      let approveStep: "offline" | "create_card" = "offline";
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
                added: [
                  {
                    name: "run_shell",
                    risk_level: "high",
                    risk_reasons: ["exec_shell"],
                  },
                ],
                high_risk_count: 1,
                exempt_claim_count: 0,
              },
            },
          ],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
        () => {
          if (approveStep === "offline") {
            return teamHubErrorResponse(
              503,
              "LOCAL_COMPUTER_OFFLINE",
              "Computer disconnected",
            );
          }
          return makeConfirmationResponse(DIGEST_A);
        },
      );
      runtime.server.on("POST", "/v0/decisions/{decisionId}", () =>
        makeDecisionMessage(
          "failed",
          "computer_offline: local computer went offline",
        ),
      );

      renderSection(runtime);
      expect(
        await screen.findByTestId("mcp-tools-baseline-review-section"),
      ).toBeVisible();

      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
      const offlineNotice = await screen.findByTestId(
        "mcp-baseline-notice-github",
      );
      expect(offlineNotice.textContent).toContain("went offline");
      expect(offlineNotice.textContent).not.toContain("local tool trust file");

      approveStep = "create_card";
      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
      expect(
        await screen.findByTestId("mcp-baseline-confirm-panel"),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm and trust" }),
      );

      await waitFor(() =>
        expect(screen.queryByTestId("mcp-baseline-confirm-panel")).toBeNull(),
      );
      const decisionNotice = await screen.findByTestId(
        "mcp-baseline-notice-github",
      );
      expect(decisionNotice.textContent).toContain("went offline");
      expect(decisionNotice.textContent).not.toContain("local tool trust file");
    }
  });

  it("renders calm localized confirmation modal interior in en and zh-CN for both initial_unverified and drifted without raw sha256 or action code", async () => {
    const runModalCheck = async (
      locale: "en" | "zh-CN",
      mode: "initial" | "drifted",
    ) => {
      await setLanguage(locale);
      const runtime = createTestTeamHubRuntime();
      registerComputers(runtime);
      const isInitial = mode === "initial";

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
              server_id: "github",
              display_name: "GitHub",
              transport: "streamable_http",
              endpoint_fingerprint: DIGEST_A,
              ...(isInitial ? {} : { baseline_digest: DIGEST_A }),
              pending_digest: DIGEST_B,
              reason: isInitial ? "initial_unverified" : "baseline_drift",
              rejected: false,
              observed_at: "2026-12-28T06:00:00Z",
              diff: {
                added: [
                  {
                    name: "run_shell",
                    risk_level: "high",
                    risk_reasons: ["exec_shell"],
                  },
                ],
                high_risk_count: 1,
                exempt_claim_count: 0,
                initial_unverified: isInitial,
              },
            },
          ],
        }),
      );

      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
        () => ({
          ...makeConfirmationResponse(DIGEST_B),
          cli_action_confirmation: {
            action_code: "mcp.tools_baseline.approve",
            action_digest: ACTION_DIGEST,
            can_remember: false,
            domain: "mcp",
            risk_level: "critical",
            risk_flags: ["security_downgrade"],
            target_summary: "GitHub",
            frozen_diff: [
              {
                field: "review_type",
                after: isInitial ? "initial_unverified" : "baseline_drift",
              },
              { field: "mcp_server", after: "GitHub" },
              { field: "added_tools", after: "run_shell" },
              { field: "high_risk_tools", after: "1" },
            ],
          },
        }),
      );

      renderSection(runtime);
      expect(
        await screen.findByTestId("mcp-tools-baseline-review-section"),
      ).toBeVisible();
      fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));

      await screen.findByTestId("mcp-baseline-confirm-panel");
      const dialog = screen.getByRole("dialog");
      const text = dialog.textContent ?? "";

      // NEVER leak raw sha256: prefix or internal action code in default everyday view!
      expect(text).not.toContain("sha256:");
      expect(text).not.toContain("mcp.tools_baseline.approve");
      expect(text).not.toContain("initial_unverified");
      expect(text).not.toContain("baseline_drift");

      // Verify human owner requester label (never mislabeled as an Agent in zh-CN!).
      const requesterEl = screen.getByTestId("cli-action-requester");
      if (locale === "en") {
        expect(requesterEl.textContent).toBe(
          "Requested by You (Computer owner)",
        );
      } else {
        expect(requesterEl.textContent).toBe(
          zhCN.cliActionCards.requestedByHuman.replace(
            "{name}",
            zhCN.mcpToolsBaseline.confirmOwnerRequester,
          ),
        );
        expect(text).not.toContain(
          zhCN.cliActionCards.requestedBy.replace("{name}", ""),
        );
      }

      if (locale === "en" && isInitial) {
        expect(text).toContain("Confirm trusting new extension tools");
        expect(text).toContain("for the first time");
        expect(text).toContain("First-time review");
        expect(text).not.toContain("since you last trusted");
        expect(text).not.toContain("previously trusted");
      } else if (locale === "en" && !isInitial) {
        expect(text).toContain("Confirm trusting extension tools");
        expect(text).toContain("since you last trusted");
        expect(text).toContain("Changed since last trusted");
      } else if (locale === "zh-CN" && isInitial) {
        expect(text).toContain(zhCN.mcpToolsBaseline.confirmModalInitialTitle);
        expect(text).toContain(
          zhCN.cliActionCards.mcpToolsBaselineInitialImpact,
        );
        expect(text).toContain(zhCN.cliActionCards.diffValueInitialUnverified);
        expect(text).not.toContain(
          zhCN.cliActionCards.mcpToolsBaselineApproveImpact,
        );
      } else {
        expect(text).toContain(zhCN.mcpToolsBaseline.confirmModalTitle);
        expect(text).toContain(
          zhCN.cliActionCards.mcpToolsBaselineApproveImpact,
        );
        expect(text).toContain(zhCN.cliActionCards.diffValueBaselineDrift);
      }
      cleanup();
    };

    await runModalCheck("en", "initial");
    await runModalCheck("en", "drifted");
    await runModalCheck("zh-CN", "initial");
    await runModalCheck("zh-CN", "drifted");
  });

  it("binds row notices to pending_digest and prunes stale notices on background useQueries refetches", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);

    let livePhase: "digest_a" | "empty" | "digest_b" | "digest_a_returned" =
      "digest_a";
    const makePending = (digest: string) => ({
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
          pending_digest: digest,
          reason: "baseline_drift",
          rejected: false,
          observed_at: "2026-12-28T06:00:00Z",
          diff: {
            added: [
              {
                name: "run_shell",
                risk_level: "high",
                risk_reasons: ["exec_shell"],
              },
            ],
            high_risk_count: 1,
            exempt_claim_count: 0,
          },
        },
      ],
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => {
        if (livePhase === "empty") {
          return {
            computer_id: "comp_local_1",
            online: true,
            fail_closed: false,
            approved: [],
            pending: [],
          };
        }
        return makePending(livePhase === "digest_b" ? DIGEST_B : DIGEST_A);
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      () => makeConfirmationResponse(DIGEST_A),
    );
    runtime.server.on("POST", "/v0/decisions/{decisionId}", () =>
      makeDecisionMessage("unknown"),
    );

    const { queryClient } = renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-tools-baseline-review-section"),
    ).toBeVisible();

    // 1. Digest A enters "unknown" while A is still pending -> notice is displayed for A.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent(/final result could not be confirmed yet/i);

    // 2. Background React Query refetch returns pending=[] -> prunes notice & unmounts section to null!
    livePhase = "empty";
    await queryClient.refetchQueries();
    await waitFor(() =>
      expect(
        screen.queryByTestId("mcp-tools-baseline-review-section"),
      ).toBeNull(),
    );

    // 3. Later background refetch returns the SAME serverKey with NEW digest B -> ZERO stale notice from A!
    livePhase = "digest_b";
    await queryClient.refetchQueries();
    expect(
      await screen.findByTestId("mcp-baseline-pending-github"),
    ).toBeVisible();
    expect(screen.queryByTestId("mcp-baseline-notice-github")).toBeNull();

    // 4. Even if background refetch returned digest A again after pending=[],
    //    the pruned old notice from step 1 MUST NOT reappear!
    livePhase = "digest_a_returned";
    await queryClient.refetchQueries();
    expect(
      await screen.findByTestId("mcp-baseline-pending-github"),
    ).toBeVisible();
    expect(screen.queryByTestId("mcp-baseline-notice-github")).toBeNull();
  });

  it("preserves an unchanged sibling server unknown notice and Retry button across background refresh and another server approval", async () => {
    const runtime = createTestTeamHubRuntime();
    registerComputers(runtime);
    const serverKey2 = `mcp:${"2".repeat(64)}`;
    let server2Approved = false;

    const makeServer1 = () => ({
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
        added: [
          {
            name: "run_shell",
            risk_level: "high",
            risk_reasons: ["exec_shell"],
          },
        ],
        high_risk_count: 1,
        exempt_claim_count: 0,
      },
    });
    const makeServer2 = () => ({
      server_key: serverKey2,
      server_id: "linear",
      display_name: "Linear",
      transport: "streamable_http",
      endpoint_fingerprint: DIGEST_B,
      baseline_digest: DIGEST_B,
      pending_digest: DIGEST_B,
      reason: "baseline_drift",
      rejected: false,
      observed_at: "2026-12-28T06:01:00Z",
      diff: {
        added: [
          {
            name: "delete_issue",
            risk_level: "high",
            risk_reasons: ["destructive_hint"],
          },
        ],
        high_risk_count: 1,
        exempt_claim_count: 0,
      },
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
      () => ({
        computer_id: "comp_local_1",
        online: true,
        fail_closed: false,
        approved: [],
        pending: server2Approved
          ? [makeServer1()]
          : [makeServer1(), makeServer2()],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
      ({ body }) => {
        const req = (body ?? {}) as {
          expected_digest?: string;
          server_key?: string;
        };
        const isSecond = req.server_key === serverKey2;
        return {
          ...makeConfirmationResponse(req.expected_digest ?? DIGEST_A),
          decision_id: isSecond ? "dec_mcp_2" : "dec_mcp_1",
          message_id: isSecond ? "msg_mcp_2" : "msg_mcp_1",
          server_key: req.server_key ?? SERVER_KEY,
        };
      },
    );
    runtime.server.on("POST", "/v0/decisions/{decisionId}", ({ params }) => {
      if (params.decisionId === "dec_mcp_2") {
        server2Approved = true;
        return makeDecisionMessage("succeeded");
      }
      return makeDecisionMessage("unknown");
    });

    const { queryClient } = renderSection(runtime);
    expect(
      await screen.findByTestId("mcp-baseline-pending-github"),
    ).toBeVisible();
    expect(screen.getByTestId("mcp-baseline-pending-linear")).toBeVisible();

    // 1. Server 1 enters "unknown" -> notice + Retry button appear on Server 1.
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-github"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));
    expect(
      await screen.findByTestId("mcp-baseline-notice-github"),
    ).toHaveTextContent(/final result could not be confirmed yet/i);
    expect(screen.getByTestId("mcp-baseline-retry-github")).toBeVisible();

    // 2. Background refresh with Server 1 unchanged preserves Server 1's notice + Retry button.
    await queryClient.refetchQueries();
    expect(screen.getByTestId("mcp-baseline-notice-github")).toBeVisible();
    expect(screen.getByTestId("mcp-baseline-retry-github")).toBeVisible();

    // 3. Approving Server 2 on the SAME computer succeeds & triggers auto-refresh ->
    //    Server 2 clears while Server 1's valid unknown notice + Retry button REMAIN visible!
    fireEvent.click(screen.getByTestId("mcp-baseline-approve-linear"));
    expect(
      await screen.findByTestId("mcp-baseline-confirm-panel"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm and trust" }));

    await waitFor(() =>
      expect(screen.queryByTestId("mcp-baseline-pending-linear")).toBeNull(),
    );
    expect(screen.getByTestId("mcp-baseline-pending-github")).toBeVisible();
    expect(screen.getByTestId("mcp-baseline-notice-github")).toHaveTextContent(
      /final result could not be confirmed yet/i,
    );
    expect(screen.getByTestId("mcp-baseline-retry-github")).toBeVisible();

    // 4. Explicitly clicking Server 1's own Retry button clears Server 1's retryable notice cleanly.
    fireEvent.click(screen.getByTestId("mcp-baseline-retry-github"));
    await waitFor(() =>
      expect(screen.queryByTestId("mcp-baseline-notice-github")).toBeNull(),
    );
  });
});
