import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { EnterpriseAuditTab } from "./enterprise-audit-tab";
import type { EnterpriseStatusResponse } from "./enterprise-queries";
import { EnterpriseSettingsPage } from "./enterprise-settings-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeStatus(
  overrides: Partial<EnterpriseStatusResponse> = {},
): EnterpriseStatusResponse {
  return {
    enterprise_mode: true,
    strict_airgap: true,
    caller_role: "owner",
    occupied_seats: 2,
    organization: {
      id: "org-northstar",
      tenant_id: "tenant-northstar",
      slug: "northstar-sec",
      display_name: "Northstar Defense Labs",
      deployment_fingerprint: "fp-airgap-01",
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
    license: {
      state: "active",
      edition: "airgap_enterprise",
      effective_seat_cap: 50,
      effective_max_inference_nodes: 8,
      effective_modules: {
        sso: true,
        rbac: true,
        policy_lock: true,
        audit_export: true,
        shared_inference_pool: true,
        ldap: false,
      },
      license_id: "lic-airgap-2026",
      customer_name: "Northstar Defense Labs",
      key_id: "ed25519-key-2026",
      not_before: "2026-01-01T00:00:00Z",
      expires_at: "2027-01-01T00:00:00Z",
      grace_days_remaining: 0,
      allow_historical_read: true,
      allow_admin_write: true,
      allow_shared_inference: true,
      allow_audit_export: true,
      enforce_security_policy_lock: true,
      allow_license_install: true,
      observed_at: "2026-12-13T00:00:00Z",
      next_high_water_mark: "2026-12-13T00:00:00Z",
      clock_rollback_detected: false,
      clock_rollback_seconds: 0,
      warnings: [],
    },
    ...overrides,
  };
}

describe("Enterprise console resilience (#1465)", () => {
  it("handles unknown forward enums neutrally, null audit fields, and single-flight invite/token/export locks", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makeStatus();

    let invitePosts = 0;
    const inviteGate: { resolve?: () => void } = {};
    let tokenPosts = 0;
    const tokenGate: { resolve?: () => void } = {};
    let exportPosts = 0;
    const exportGate: { resolve?: () => void } = {};

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/enterprise/status", () =>
        makeStatus({
          license: {
            ...base.license,
            edition: "sovereign_enterprise" as never,
            state: "suspended_audit" as never,
          },
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/enterprise/sso/providers", () => ({
        providers: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/enterprise/members", () => ({
        members: [
          {
            account_id: "acc-locked",
            created_at: "2026-01-01T00:00:00Z",
            email: "locked@northstar.corp",
            id: "mem-locked",
            role: "compliance_officer" as never,
            seat_occupied: false,
            status: "locked_security_review" as never,
            updated_at: "2026-12-15T00:00:00Z",
          },
        ],
        occupied_seats: 1,
        seat_cap: 50,
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/members/invitations",
        () => ({
          invitations: [
            {
              created_at: "2026-12-15T00:00:00Z",
              email: "new.hire@northstar.corp",
              expires_at: "2026-12-22T00:00:00Z",
              id: "inv-pending-1",
              role: "member",
              status: "pending",
            },
          ],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/enterprise/members/invitations",
        async () => {
          invitePosts += 1;
          await new Promise<void>((resolve) => {
            inviteGate.resolve = resolve;
          });
          return {
            invitation: {
              created_at: "2026-12-15T00:00:00Z",
              email: "dup@northstar.corp",
              expires_at: "2026-12-22T00:00:00Z",
              id: "inv-new-1",
              role: "member",
              status: "pending",
            },
            invite_token: "lxinv_once_secret",
          };
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
        () => ({
          max_inference_nodes: 8,
          nodes: [],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
        () => ({
          quotas: [
            {
              daily_request_limit: 100,
              daily_token_limit: 50000,
              enabled: true,
              id: "quota-dept",
              max_concurrent_requests: 4,
              monthly_token_limit: 1000000,
              scope_id: "dept-rd",
              scope_type: "department" as never,
            },
          ],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
        () => ({
          tokens: [],
        }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
        async () => {
          tokenPosts += 1;
          await new Promise<void>((resolve) => {
            tokenGate.resolve = resolve;
          });
          return {
            raw_token: "lxpool_first_only_secret",
            token: {
              created_at: "2026-12-15T00:00:00Z",
              id: "tok-101",
              label: "CI Runner",
              revoked: false,
              token_prefix: "lxpool_first",
            },
          };
        },
      )
      .on("GET", "/v0/tenants/{tenantId}/enterprise/audit-events", () => ({
        events: [
          null as never,
          {
            action: null as never,
            actor_email: "sec@northstar.corp",
            category: "quantum_dlp" as never,
            chain_seq: 1,
            event_hash: "a".repeat(64),
            id: "ev-null-action",
            metadata: {},
            occurred_at: "2026-12-15T00:00:00Z",
            outcome: "success",
            prev_hash: "0".repeat(64),
            severity: "info",
          },
        ],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/enterprise/audit-events/export",
        async () => {
          exportPosts += 1;
          await new Promise<void>((resolve) => {
            exportGate.resolve = resolve;
          });
          return {
            event_count: 1,
            events: [],
            exported_at: "2026-12-15T00:00:00Z",
            from_seq: 1,
            head_event_hash: "a".repeat(64),
            org_id: "org-1",
            report_sha256: undefined as never,
            schema: "lingerx.audit.export/v1",
            start_prev_hash: "0".repeat(64),
            tenant_id: "tenant-northstar",
            to_seq: 1,
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MemoryRouter
        initialEntries={["/t/tenant-northstar/settings/enterprise"]}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<EnterpriseSettingsPage />}
                path="/t/:tenantId/settings/enterprise"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // License tab: unknown edition/state must NOT fall back to Community or Unlicensed.
    expect(await screen.findByText("Other edition")).toBeVisible();
    expect(screen.getByText("Unknown status")).toBeVisible();
    expect(screen.queryByText("Community")).toBeNull();

    // Identity tab: unknown member status must NOT show Active; invite double-click fires once.
    fireEvent.click(screen.getByRole("tab", { name: "SSO & Members" }));
    expect(await screen.findByText("locked@northstar.corp")).toBeVisible();
    expect(screen.getByText("Unknown status")).toBeVisible();
    expect(screen.getByText("Pending")).toBeVisible();

    // Long unknown forward role selector must stay constrained inside w-40 and never occlude Offboard (#1465).
    const unknownRoleSelect = screen.getByRole("combobox", {
      name: /Role for locked@northstar\.corp/i,
    });
    expect(unknownRoleSelect).toHaveTextContent(
      "Custom role (compliance_officer)",
    );
    expect(unknownRoleSelect).toHaveClass(
      "w-full",
      "max-w-full",
      "min-w-0",
      "overflow-hidden",
    );
    expect(unknownRoleSelect.parentElement).toHaveClass(
      "w-40",
      "max-w-full",
      "min-w-0",
      "overflow-hidden",
    );
    expect(unknownRoleSelect.parentElement).toHaveAttribute(
      "title",
      "Custom role (compliance_officer)",
    );
    const offboardButton = screen.getByRole("button", { name: "Offboard" });
    expect(offboardButton).toBeVisible();
    expect(offboardButton).toBeEnabled();

    fireEvent.click(
      screen.getByRole("button", { name: "Generate Invite Link" }),
    );
    fireEvent.change(screen.getByLabelText("Member email"), {
      target: { value: "dup@northstar.corp" },
    });
    const submitInvite = screen.getByRole("button", {
      name: "Create Invitation",
    });
    fireEvent.click(submitInvite);
    fireEvent.click(submitInvite);
    await waitFor(() => expect(invitePosts).toBe(1));
    inviteGate.resolve?.();
    expect(await screen.findByText("lxinv_once_secret")).toBeVisible();

    // Inference Pool tab: unknown scope must NOT show Organization; token double-click fires once.
    fireEvent.click(screen.getByRole("tab", { name: "Inference Pool" }));
    expect(await screen.findByText("Other scope")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Issue Pool Token" }));
    fireEvent.change(screen.getByLabelText("Token label"), {
      target: { value: "CI Runner" },
    });
    const genToken = screen.getByRole("button", { name: "Generate Token" });
    fireEvent.click(genToken);
    fireEvent.click(genToken);
    await waitFor(() => expect(tokenPosts).toBe(1));
    tokenGate.resolve?.();
    expect(await screen.findByText("lxpool_first_only_secret")).toBeVisible();

    // Audit tab: null event + null action + unknown category + missing report_sha256 + export lock.
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:audit-export");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    try {
      fireEvent.click(screen.getByRole("tab", { name: "Compliance Audit" }));
      expect(await screen.findByText("sec@northstar.corp")).toBeVisible();
      expect(screen.getByText("Other")).toBeVisible();

      const exportJson = screen.getByRole("button", { name: "Export JSON" });
      fireEvent.click(exportJson);
      fireEvent.click(exportJson);
      await waitFor(() => expect(exportPosts).toBe(1));
      exportGate.resolve?.();
      expect(
        await screen.findByText(/Exported 1 hash-chained events/),
      ).toBeVisible();
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
      clickSpy.mockRestore();
    }
  });

  it("formats EnterpriseAuditTab timestamps adaptively in en and zh-CN and fails closed on invalid occurred_at (#2171)", async () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-12-26T08:30:00.000Z"));
    const RealDate = Date;
    const FixedDate = class extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) {
          super("2026-12-26T08:30:00.000Z");
        } else {
          // @ts-expect-error Forwarding variadic Date constructor args in test.
          super(...args);
        }
      }
    };
    vi.stubGlobal("Date", FixedDate);

    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/enterprise/audit-events",
        () => ({
          events: [
            {
              action: "inference.local.complete",
              actor_email: "alice@example.com",
              category: "inference",
              chain_seq: 1,
              event_hash: "1".repeat(64),
              id: "ev-same",
              metadata: {},
              occurred_at: "2026-12-26T06:15:09.000Z",
              outcome: "success",
              prev_hash: "0".repeat(64),
              severity: "info",
            },
            {
              action: "egress.blocked",
              actor_email: "bob@example.com",
              category: "policy",
              chain_seq: 2,
              event_hash: "2".repeat(64),
              id: "ev-prior-day",
              metadata: {},
              occurred_at: "2026-12-20T06:15:09.000Z",
              outcome: "denied",
              prev_hash: "1".repeat(64),
              severity: "high",
            },
            {
              action: "session.verified",
              actor_email: "carol@example.com",
              category: "auth",
              chain_seq: 3,
              event_hash: "3".repeat(64),
              id: "ev-prior-year",
              metadata: {},
              occurred_at: "2025-11-15T06:15:09.000Z",
              outcome: "success",
              prev_hash: "2".repeat(64),
              severity: "info",
            },
            {
              action: "clock.check",
              actor_email: "sys@example.com",
              category: "system",
              chain_seq: 4,
              event_hash: "4".repeat(64),
              id: "ev-invalid",
              metadata: {},
              occurred_at: "2026-02-30T01:02:03Z",
              outcome: "warning",
              prev_hash: "3".repeat(64),
              severity: "info",
            },
            {
              action: "clock.null",
              actor_email: "sys@example.com",
              category: "system",
              chain_seq: 5,
              event_hash: "5".repeat(64),
              id: "ev-null",
              metadata: {},
              occurred_at: null as unknown as string,
              outcome: "warning",
              prev_hash: "4".repeat(64),
              severity: "info",
            },
          ],
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { container, rerender } = render(
        <QueryClientProvider client={queryClient}>
          <EnterpriseAuditTab
            client={runtime.client}
            status={makeStatus()}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByText("alice@example.com")).toBeVisible();

      const getTimeCells = () =>
        Array.from(container.querySelectorAll("tbody tr td:nth-child(2)")).map(
          (cell) => cell.textContent?.trim() ?? "",
        );

      expect(getTimeCells()).toEqual([
        "14:15:09",
        "Dec 20, 14:15:09",
        "Nov 15, 2025, 14:15:09",
        "\u2014",
        "\u2014",
      ]);

      await setLanguage("zh-CN");
      rerender(
        <QueryClientProvider client={queryClient}>
          <EnterpriseAuditTab
            client={runtime.client}
            status={makeStatus()}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>,
      );

      expect(getTimeCells()).toEqual([
        "14:15:09",
        "12\u670820\u65e5 14:15:09",
        "2025\u5e7411\u670815\u65e5 14:15:09",
        "\u2014",
        "\u2014",
      ]);
    } finally {
      vi.unstubAllGlobals();
      nowSpy.mockRestore();
      dtfSpy.mockRestore();
    }
  });
});
