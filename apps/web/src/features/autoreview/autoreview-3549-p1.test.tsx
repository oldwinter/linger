import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { resetLanguageForTest, translate } from "@/i18n/language";

import {
  AutoReviewInvalidResponseError,
  createAutoReviewClient,
  normalizeAutoReviewEvaluateResponse,
  normalizeAutoReviewOverview,
  type AutoReviewClient,
  type AutoReviewOverviewResponse,
} from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";
import { AutoreviewConsoleSection } from "./autoreview-console-section";
import { OutboundBreakerAlertHost } from "./outbound-breaker-alert-host";
import { formatAutoReviewError } from "./queries";

const RAW_SOCKET_ENOENT =
  "dial unix /Users/victim/.lingerx/run/daemon.sock: connect: ENOENT";
const RAW_HTML_SYNTAX_ERROR =
  "Unexpected token '<', \"<html>502 \"... is not valid JSON";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeBaseOverview(
  overrides: Partial<AutoReviewOverviewResponse> = {},
): AutoReviewOverviewResponse {
  return {
    autonomy_categories: [
      {
        auto_allowed: false,
        category: "shell:git_status",
        clean_approval_streak: 2,
        locked_ask_first: false,
        required_streak: 3,
        risk_tier: "low",
        suggest_auto_allow: false,
      },
    ],
    circuit_breaker_alerts: [],
    circuit_breaker_targets: [],
    computer_id: "comp-alpha",
    config: {
      circuit_breaker: {
        base_cooldown_seconds: 900,
        consecutive_error_threshold: 3,
        enabled: true,
        max_cooldown_seconds: 7200,
        max_requests_per_hour: 80,
        max_requests_per_minute: 15,
      },
      enabled: true,
      local_model: {
        endpoint_url: "http://127.0.0.1:11434",
        model_id: "qwen2.5:3b",
        prefer_local_model: true,
        timeout_ms: 2500,
      },
    },
    enterprise_lock: {
      disable_graduated_autonomy: false,
      locked: false,
      policy_version: "",
    },
    irreversible_boundaries: ["outbound_send", "destructive_delete"],
    local_model_status: {
      endpoint_url: "http://127.0.0.1:11434",
      model_id: "qwen2.5:3b",
      provider: "ollama",
      ready: true,
      zero_egress_verified: true,
    },
    online: true,
    personal_rules: [],
    recent_audits: [],
    supported: true,
    ...overrides,
  };
}

function makeClient(
  overview: AutoReviewOverviewResponse = makeBaseOverview(),
): AutoReviewClient {
  return {
    deleteRule: vi
      .fn()
      .mockResolvedValue({ deleted: true, personal_rules: [] }),
    evaluateDryRun: vi.fn().mockResolvedValue({
      action_category: "shell:read",
      can_remember: false,
      clean_approval_streak: 0,
      decision: "allow",
      engine: "deterministic_fallback",
      injection_detected: false,
      latency_ms: 1,
      local_zero_egress: true,
      rationale: "Read-only command",
      reason_code: "low_risk_read",
      risk_tier: "low",
      suggest_auto_allow: false,
    }),
    getOverview: vi.fn().mockResolvedValue(overview),
    resetBreaker: vi.fn().mockResolvedValue({
      circuit_breaker_alerts: [],
      circuit_breaker_targets: [],
      cleared: 1,
      target: "api.example.test",
    }),
    revokeAutonomy: vi.fn().mockResolvedValue({
      autonomy_categories: [],
      category: "shell:git_status",
      revoked: true,
    }),
    updateConfig: vi.fn().mockResolvedValue(overview),
    upsertRule: vi.fn().mockResolvedValue({ personal_rules: [] }),
  };
}

function assertSanitizedText(text: string) {
  expect(text).not.toContain("/Users/victim");
  expect(text).not.toContain("daemon.sock");
  expect(text).not.toContain("ENOENT");
  expect(text).not.toContain("Unexpected token");
  expect(text).not.toContain("is not valid JSON");
  expect(text).not.toContain("SyntaxError");
  expect(text).not.toContain("<html>");
}

describe("autoreview #3549 P1-1 & P1-2 resilience", () => {
  it("P1-1: rejects null, primitives, arrays, and object-typed personal_rules fields in normalizeAutoReviewOverview", () => {
    const normalized = normalizeAutoReviewOverview({
      ...makeBaseOverview(),
      autonomy_categories: [
        null,
        123,
        [],
        { category: { bad: true }, clean_approval_streak: { bad: true } },
        {
          auto_allowed: false,
          category: "shell:git_status",
          clean_approval_streak: 2,
          locked_ask_first: false,
          required_streak: 3,
        },
      ],
      enterprise_lock: {
        disable_graduated_autonomy: false,
        locked: true,
        policy_version: { bad: true },
      },
      local_model_status: {
        model_id: { bad: true },
        provider: { bad: true },
        ready: true,
      },
      personal_rules: [
        null,
        123,
        "bad-primitive",
        ["nested-array"],
        { id: { bad: true }, action: "ask_first", instruction: "Valid text" },
        {
          id: "r-bad",
          action: "ask_first",
          instruction: { bad: true },
          domains: [null, "ok.com"],
        },
        {
          id: "r-good",
          action: "ask_first",
          instruction: "Always confirm before posting",
          domains: [null, 42, "ok.com", ""],
          enabled: true,
          source: "user",
        },
      ],
    } as unknown as AutoReviewOverviewResponse);

    expect(normalized.personal_rules).toHaveLength(1);
    expect(normalized.personal_rules[0]?.id).toBe("r-good");
    expect(normalized.personal_rules[0]?.instruction).toBe(
      "Always confirm before posting",
    );
    expect(normalized.personal_rules[0]?.domains).toEqual(["ok.com"]);
    expect(normalized.autonomy_categories).toHaveLength(1);
    expect(normalized.local_model_status.model_id).toBeUndefined();
    expect(normalized.local_model_status.provider).toBeUndefined();
    expect(normalized.enterprise_lock.policy_version).toBeUndefined();
  });

  it("P1-1: renders AutoreviewConsoleSection safely with malformed personal_rules and object-typed/null evaluateDryRun", async () => {
    const client = makeClient({
      ...makeBaseOverview(),
      personal_rules: [
        null,
        123,
        {
          id: "r-bad",
          action: "ask_first",
          instruction: { bad: true },
          domains: [null, "ok.com"],
        },
        {
          id: "r-ok",
          action: "ask_first",
          instruction: "Confirm before sending externally",
          domains: [null, "ok.com"],
          enabled: true,
          source: "user",
        },
      ],
    } as unknown as AutoReviewOverviewResponse);

    client.evaluateDryRun = vi
      .fn()
      .mockResolvedValueOnce({
        action_category: { bad: true },
        decision: "ask",
        injection_detected: false,
        rationale: { bad: true },
      })
      .mockResolvedValueOnce(null);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AutoreviewConsoleSection
          client={client}
          computerId="comp-alpha"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("autoreview-rule-r-ok")).toHaveTextContent(
      "Confirm before sending externally",
    );
    expect(screen.queryByTestId("autoreview-rule-r-bad")).toBeNull();

    // 1. Dry-run with object-typed rationale & action_category renders cleanly without crashing
    const card = screen.getByTestId("autoreview-dry-run-card");
    const input = within(card).getByRole("textbox");
    fireEvent.change(input, { target: { value: "ls -la" } });
    fireEvent.click(within(card).getByTestId("autoreview-dry-run-button"));
    expect(
      await within(card).findByTestId("autoreview-dry-run-result"),
    ).toBeVisible();

    // 2. Dry-run returning 200 OK null shows localized error instead of crashing
    fireEvent.click(within(card).getByTestId("autoreview-dry-run-button"));
    const errBox = await within(card).findByTestId("autoreview-dry-run-error");
    expect(errBox).toHaveTextContent(translate(m.errorEvaluateFailed));
    assertSanitizedText(errBox.textContent ?? "");
  });

  it("P1-1: normalizeAutoReviewEvaluateResponse rejects null/arrays/primitives and coerces malformed fields", () => {
    expect(normalizeAutoReviewEvaluateResponse(null)).toBeNull();
    expect(normalizeAutoReviewEvaluateResponse("<html>502</html>")).toBeNull();
    expect(normalizeAutoReviewEvaluateResponse([])).toBeNull();

    const normalized = normalizeAutoReviewEvaluateResponse({
      action_category: { bad: true },
      decision: { bad: true },
      rationale: { bad: true },
    });
    expect(normalized).not.toBeNull();
    expect(normalized?.decision).toBe("ask");
    expect(normalized?.action_category).toBe("");
    expect(normalized?.rationale).toBe("");
  });

  it("P1-1/P1-2: createAutoReviewClient rejects 200 OK null/HTML non-object payloads with AutoReviewInvalidResponseError", async () => {
    const fakeApi = {
      DELETE: vi.fn().mockResolvedValue({ data: null }),
      GET: vi.fn().mockResolvedValue({ data: "<html>502 Bad Gateway</html>" }),
      PATCH: vi.fn().mockResolvedValue({ data: null }),
      POST: vi.fn().mockResolvedValue({ data: null }),
      PUT: vi.fn().mockResolvedValue({ data: null }),
    };
    const client = createAutoReviewClient(
      { api: fakeApi as never },
      "tenant-1",
      "comp-alpha",
    );

    await expect(client.getOverview()).rejects.toBeInstanceOf(
      AutoReviewInvalidResponseError,
    );
    await expect(client.updateConfig({ enabled: true })).rejects.toBeInstanceOf(
      AutoReviewInvalidResponseError,
    );
    await expect(
      client.evaluateDryRun({ command: "ls", surface: "shell", tool: "Bash" }),
    ).rejects.toBeInstanceOf(AutoReviewInvalidResponseError);
    await expect(
      client.resetBreaker("api.example.test"),
    ).rejects.toBeInstanceOf(AutoReviewInvalidResponseError);
  });

  it("P1-2: formatAutoReviewError sanitizes DAEMON_PROXY_FAILED Unix socket ENOENT and native V8 SyntaxError", () => {
    const proxyErr = new TeamHubError({
      code: "DAEMON_PROXY_FAILED",
      message: RAW_SOCKET_ENOENT,
      status: 500,
    });
    const unknownCodeSocketErr = new TeamHubError({
      code: "UPSTREAM_CUSTOM_ERROR",
      message: RAW_SOCKET_ENOENT,
      status: 502,
    });
    const nativeSyntaxErr = new SyntaxError(RAW_HTML_SYNTAX_ERROR);
    const wrappedSyntaxErr = new Error(RAW_HTML_SYNTAX_ERROR);
    const invalidRespErr = new AutoReviewInvalidResponseError();

    for (const err of [
      proxyErr,
      unknownCodeSocketErr,
      nativeSyntaxErr,
      wrappedSyntaxErr,
      invalidRespErr,
    ]) {
      const overviewMsg = formatAutoReviewError(err, translate, "overview");
      expect(overviewMsg).toBe(translate(m.loadFailed));
      assertSanitizedText(overviewMsg);

      const dryRunMsg = formatAutoReviewError(err, translate, "dry_run");
      expect(dryRunMsg).toBe(translate(m.errorEvaluateFailed));
      assertSanitizedText(dryRunMsg);

      const resetMsg = formatAutoReviewError(err, translate, "reset");
      expect(resetMsg).toBe(translate(m.errorGeneric));
      assertSanitizedText(resetMsg);
    }

    // Clean domain messages on unrecognized TeamHubError codes are still preserved.
    const cleanDomainErr = new TeamHubError({
      code: "CUSTOM_DOMAIN_DENIAL",
      message: "Approval rule already exists for this domain.",
      status: 409,
    });
    expect(formatAutoReviewError(cleanDomainErr, translate)).toBe(
      "Approval rule already exists for this domain.",
    );
  });

  it("P1-2: OutboundBreakerAlertHost and AutoreviewConsoleSection alerts never leak Unix socket ENOENT or V8 SyntaxError", async () => {
    const overviewFailClient = makeClient();
    overviewFailClient.getOverview = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "DAEMON_PROXY_FAILED",
          message: RAW_SOCKET_ENOENT,
          status: 500,
        }),
      )
      .mockRejectedValueOnce(new SyntaxError(RAW_HTML_SYNTAX_ERROR));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <OutboundBreakerAlertHost
          client={overviewFailClient}
          computerId="comp-alpha"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    const loadAlert = await screen.findByTestId("outbound-breaker-load-error");
    assertSanitizedText(loadAlert.textContent ?? "");

    fireEvent.click(screen.getByTestId("outbound-breaker-retry-button"));
    await waitFor(() => {
      expect(overviewFailClient.getOverview).toHaveBeenCalledTimes(2);
    });
    assertSanitizedText(
      screen.getByTestId("outbound-breaker-load-error").textContent ?? "",
    );

    cleanup();

    const writeFailOverview = makeBaseOverview({
      circuit_breaker_alerts: [
        {
          can_manual_reset: true,
          consecutive_errors: 3,
          cooldown_until: "2026-12-31T20:00:00Z",
          kind: "transient_halt",
          limit_per_hour: 80,
          limit_per_minute: 15,
          manual_resume_required: true,
          reason: "consecutive_429_403",
          requests_last_hour: 81,
          requests_last_minute: 16,
          retry_after_until: "2026-12-31T20:00:00Z",
          source: "local_daemon",
          state: "halted",
          target: "api.example.test",
          tripped_at: "2026-12-31T16:00:00Z",
        },
      ],
    });
    const writeFailClient = makeClient(writeFailOverview);
    writeFailClient.resetBreaker = vi.fn().mockRejectedValue(
      new TeamHubError({
        code: "DAEMON_PROXY_FAILED",
        message: RAW_SOCKET_ENOENT,
        status: 502,
      }),
    );
    writeFailClient.updateConfig = vi
      .fn()
      .mockRejectedValue(new SyntaxError(RAW_HTML_SYNTAX_ERROR));
    writeFailClient.evaluateDryRun = vi.fn().mockRejectedValue(
      new TeamHubError({
        code: "DAEMON_PROXY_FAILED",
        message: RAW_SOCKET_ENOENT,
        status: 500,
      }),
    );

    const queryClient2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient2}>
        <AutoreviewConsoleSection
          client={writeFailClient}
          computerId="comp-alpha"
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByTestId("breaker-reset-api.example.test"),
    );
    const resetErr = await screen.findByTestId("breaker-reset-error");
    assertSanitizedText(resetErr.textContent ?? "");

    fireEvent.click(screen.getByTestId("autoreview-save-config-button"));
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
      for (const alert of alerts) {
        assertSanitizedText(alert.textContent ?? "");
      }
    });

    const dryRunCard = screen.getByTestId("autoreview-dry-run-card");
    fireEvent.change(within(dryRunCard).getByRole("textbox"), {
      target: { value: "ls -la" },
    });
    fireEvent.click(
      within(dryRunCard).getByTestId("autoreview-dry-run-button"),
    );
    const dryRunErr = await within(dryRunCard).findByTestId(
      "autoreview-dry-run-error",
    );
    assertSanitizedText(dryRunErr.textContent ?? "");
  });
});
