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

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { TeamHubLoginPage } from "@/features/auth/teamhub-login-page";
import type {
  PrivacyRouterClient,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { PrivacyRouterPage } from "@/features/privacy-router/privacy-router-page";
import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GENESIS_PREV_HASH } from "./enterprise-audit-utils";
import type {
  EnterpriseAuditEvent,
  EnterpriseAuditExportReport,
  EnterpriseInferenceNode,
  EnterpriseInferenceQuota,
  EnterpriseInferenceToken,
  EnterpriseMember,
  EnterpriseMemberInvitation,
  EnterpriseSSOProvider,
  EnterpriseSecurityPolicy,
  EnterpriseStatusResponse,
} from "./enterprise-queries";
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
    occupied_seats: 18,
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

function makePolicy(): EnterpriseSecurityPolicy {
  return {
    org_id: "org-northstar",
    tenant_id: "tenant-northstar",
    policy_version: 3,
    airgap_zero_egress: true,
    block_public_cloud_models: true,
    allowed_model_providers: ["omlx", "vllm"],
    allowed_egress_cidrs: [],
    allow_external_mcp: false,
    allowed_mcp_servers: [],
    allow_web_search: false,
    allow_mobile_relay: false,
    allow_skill_external_install: false,
    require_sso_login: true,
    max_session_ttl_hours: 24,
    audit_retention_days: 365,
    dlp_redact_secrets: true,
    locked_fields: [
      "network_mode",
      "airgap_zero_egress",
      "privacy_airlock_locked",
      "privacy_min_mode",
    ],
    custom_rules: {
      network_mode: "strict_airgap",
      allowed_egress_domains: [],
      privacy_airlock_locked: true,
      privacy_min_mode: "strict",
      privacy_required_block_categories: ["PRIVATE_KEY", "CONTRACT"],
      privacy_org_glossary: [
        { term: "Project Helios", category: "COMPANY", whole_word: true },
      ],
      privacy_org_regex_rules: [
        {
          id: "re2-1",
          name: "Contract Serial",
          pattern: "CNTR-[0-9]{4}",
          category: "CONTRACT",
        },
      ],
      privacy_disallow_cloud_override: true,
      mcp_policy_mode: "disabled",
      allow_external_apps: false,
      allow_external_channels: false,
      allow_local_vault_mounts: false,
      model_source_policy: "pool_only",
    },
    updated_at: "2026-12-13T00:00:00Z",
  };
}

function makeMembers(): EnterpriseMember[] {
  return [
    {
      id: "mem-1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      account_id: "acc-alice",
      email: "alice@corp.internal",
      role: "owner",
      status: "active",
      seat_occupied: true,
      department: "Security",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
    {
      id: "mem-2",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      account_id: "acc-bob",
      email: "bob@corp.internal",
      role: "member",
      status: "active",
      seat_occupied: true,
      department: "Engineering",
      created_at: "2026-02-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
  ];
}

function makeSSOProviders(): EnterpriseSSOProvider[] {
  return [
    {
      id: "sso-kc",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      slug: "keycloak-intranet",
      display_name: "Keycloak Intranet",
      protocol: "oidc",
      enabled: true,
      issuer_url: "https://idp.internal.corp/realms/sec",
      authorization_endpoint: "",
      token_endpoint: "",
      userinfo_endpoint: "",
      jwks_uri: "",
      client_id: "lingerx-web",
      has_client_secret: true,
      scopes: ["openid", "profile", "email"],
      allowed_email_domains: ["corp.internal"],
      default_role: "member",
      role_claim_name: "realm_access.roles",
      role_mapping: {},
      jit_provisioning_enabled: true,
      enforce_sso_only: false,
      extra_config: {
        preset: "keycloak",
        static_jwks_json: '{"keys":[{"kty":"RSA","kid":"k1"}]}',
      },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
  ];
}

function makeAuditEvents(): EnterpriseAuditEvent[] {
  return [
    {
      id: "evt-1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      chain_seq: 1,
      occurred_at: "2026-12-13T09:00:00Z",
      category: "inference",
      action: "inference.pool.complete",
      outcome: "success",
      severity: "info",
      actor_email: "alice@corp.internal",
      actor_role: "owner",
      prev_hash: GENESIS_PREV_HASH,
      event_hash: "1".repeat(64),
      metadata: {
        domain_class: "private_lan",
        bytes_sent: 0,
        local_tokens: 1500,
        pool_tokens: 3500,
        cloud_tokens: 0,
        airgap_locked: true,
      },
    },
    {
      id: "evt-2",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      chain_seq: 2,
      occurred_at: "2026-12-13T09:05:00Z",
      category: "policy",
      action: "egress.blocked",
      outcome: "denied",
      severity: "high",
      actor_email: "bob@corp.internal",
      actor_role: "member",
      prev_hash: "1".repeat(64),
      event_hash: "2".repeat(64),
      metadata: {
        domain_class: "internet",
        bytes_sent: 0,
        local_tokens: 0,
        pool_tokens: 0,
        cloud_tokens: 0,
        airgap_locked: true,
      },
    },
  ];
}

function makeInferenceNodes(): EnterpriseInferenceNode[] {
  return [
    {
      id: "node-1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      name: "mac-studio-ultra-01",
      endpoint_url: "http://10.0.10.25:11434/v1",
      provider_kind: "omlx",
      has_api_key: true,
      models: ["qwen3-32b-mlx", "deepseek-r1-70b"],
      weight: 100,
      max_concurrency: 16,
      status: "active",
      health_status: "healthy",
      last_latency_ms: 42,
      last_error: "",
      hardware_info: {},
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
  ];
}

function makeInferenceQuotas(): EnterpriseInferenceQuota[] {
  return [
    {
      id: "quota-1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      scope_type: "org",
      scope_id: "org-northstar",
      daily_token_limit: 5_000_000,
      monthly_token_limit: 0,
      daily_request_limit: 1000,
      max_concurrent_requests: 12,
      allowed_models: [],
      enabled: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    },
  ];
}

function makeInferenceTokens(): EnterpriseInferenceToken[] {
  return [
    {
      id: "tok-1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      account_id: "acc-alice",
      label: "MacBook Pro · Engineering",
      token_prefix: "lxpool_ab12cd",
      allowed_models: [],
      created_at: "2026-12-01T00:00:00Z",
    },
  ];
}

function seedEnterpriseServer(
  runtime: TestTeamHubRuntime,
  options: {
    status?: EnterpriseStatusResponse;
    policy?: EnterpriseSecurityPolicy;
    members?: EnterpriseMember[];
    invitations?: EnterpriseMemberInvitation[];
    ssoProviders?: EnterpriseSSOProvider[];
    auditEvents?: EnterpriseAuditEvent[];
    nodes?: EnterpriseInferenceNode[];
    quotas?: EnterpriseInferenceQuota[];
    tokens?: EnterpriseInferenceToken[];
  } = {},
) {
  const status = options.status ?? makeStatus();
  const policy = options.policy ?? makePolicy();
  const members = options.members ?? makeMembers();
  const invitations = options.invitations ?? [];
  const ssoProviders = options.ssoProviders ?? makeSSOProviders();
  const auditEvents = options.auditEvents ?? makeAuditEvents();
  const nodes = options.nodes ?? makeInferenceNodes();
  const quotas = options.quotas ?? makeInferenceQuotas();
  const tokens = options.tokens ?? makeInferenceTokens();

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => status)
    .on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => policy,
    )
    .on("GET", "/v0/tenants/{tenantId}/enterprise/members", () => ({
      members,
      occupied_seats: status.occupied_seats,
      seat_cap: status.license?.effective_seat_cap ?? 1,
    }))
    .on("GET", "/v0/tenants/{tenantId}/enterprise/members/invitations", () => ({
      invitations,
    }))
    .on("GET", "/v0/tenants/{tenantId}/enterprise/sso/providers", () => ({
      providers: ssoProviders,
    }))
    .on("GET", "/v0/tenants/{tenantId}/enterprise/audit-events", () => ({
      events: auditEvents,
      has_more: false,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
      () => ({
        nodes,
        max_inference_nodes: status.license?.effective_max_inference_nodes ?? 0,
      }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
      () => ({ quotas }),
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
      () => ({ tokens }),
    );
}

function renderConsole(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/tenant-northstar/settings/enterprise",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route
              element={<EnterpriseSettingsPage />}
              path="/t/:tenantId/settings/enterprise"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("EnterpriseSettingsPage", () => {
  it("renders all 5 enterprise console tabs and supports offline license activation", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    const installHandler = vi.fn(() => ({
      occupied_seats: 18,
      decision: makeStatus().license,
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/enterprise/license",
      installHandler,
    );

    renderConsole(runtime);

    expect(
      await screen.findByRole("heading", {
        name: "Enterprise Security Console",
      }),
    ).toBeVisible();
    expect(screen.getByText("18 / 50 seats occupied")).toBeVisible();
    expect(screen.getByText("Airgap Enterprise")).toBeVisible();

    // Activate offline license via pasted lingerx.license/v1 envelope
    const envelopeJson = JSON.stringify({
      envelope_version: "lingerx.license/v1",
      key_id: "ed25519-2026",
      payload_b64: btoa(
        JSON.stringify({
          customer_name: "Northstar Defense Labs",
          edition: "airgap_enterprise",
        }),
      ),
      signature_b64: "c2lnbmF0dXJl",
    });
    fireEvent.change(screen.getByLabelText("Or paste license envelope JSON"), {
      target: { value: envelopeJson },
    });
    expect(
      document.querySelector('[data-enterprise-license-preview="true"]'),
    ).not.toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Verify & Activate Offline" }),
    );
    await waitFor(() => expect(installHandler).toHaveBeenCalledTimes(1));

    // Switch through remaining 4 tabs
    fireEvent.click(screen.getByRole("tab", { name: "SSO & Members" }));
    expect(await screen.findByText("Keycloak Intranet")).toBeVisible();
    expect(screen.getByText("bob@corp.internal")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Security Policy Lock" }));
    expect(
      await screen.findByRole("heading", {
        name: "Organization Security Policy Lock",
      }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Compliance Audit" }));
    expect(await screen.findByText("ZERO_EXFILTRATION_VERIFIED")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Inference Pool" }));
    expect(await screen.findByText("mac-studio-ultra-01")).toBeVisible();
    expect(screen.getByText("qwen3-32b-mlx")).toBeVisible();
  });

  it("hides all admin write controls for auditor role while preserving audit verification and export", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime, {
      status: makeStatus({ caller_role: "auditor" }),
    });

    renderConsole(runtime);

    expect(await screen.findByText("Auditor · Read-only")).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-auditor-banner="true"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-enterprise-install-license="true"]'),
    ).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "SSO & Members" }));
    expect(await screen.findByText("Keycloak Intranet")).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-add-sso="true"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-enterprise-offboard-member="mem-2"]'),
    ).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Security Policy Lock" }));
    expect(await screen.findByText("Policy v3")).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-save-policy="true"]'),
    ).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Inference Pool" }));
    expect(await screen.findByText("mac-studio-ultra-01")).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-add-node="true"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-enterprise-issue-token="true"]'),
    ).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Compliance Audit" }));
    expect(await screen.findByText("ZERO_EXFILTRATION_VERIFIED")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Verify SHA-256 Chain" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "Export JSON" })).toBeEnabled();
  });

  it("shows grace, expired_readonly, and clock rollback banners while keeping license renewal accessible", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makeStatus();
    seedEnterpriseServer(runtime, {
      status: makeStatus({
        license: {
          ...base.license,
          state: "expired_readonly",
          allow_admin_write: false,
          allow_license_install: true,
          clock_rollback_detected: true,
          clock_rollback_seconds: 1200,
        },
      }),
    });

    renderConsole(runtime);

    expect(
      await screen.findByText(/License expired — read-only mode active/),
    ).toBeVisible();
    expect(
      screen.getByText(/System clock rollback detected \(1,200 s\)/),
    ).toBeVisible();
    // Offline license renewal remains available in expired_readonly
    expect(
      screen.getByRole("button", { name: "Verify & Activate Offline" }),
    ).toBeInTheDocument();

    // Policy write button is hidden while expired_readonly
    fireEvent.click(screen.getByRole("tab", { name: "Security Policy Lock" }));
    expect(await screen.findByText("Policy v3")).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-save-policy="true"]'),
    ).toBeNull();
  });

  it("shows grace period countdown banner during grace license state", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makeStatus();
    seedEnterpriseServer(runtime, {
      status: makeStatus({
        license: {
          ...base.license,
          state: "grace",
          grace_days_remaining: 9,
          grace_ends_at: "2027-01-15T00:00:00Z",
        },
      }),
    });

    renderConsole(runtime);

    expect(
      await screen.findByText(/License grace period active \(9 days remaining/),
    ).toBeVisible();
  });

  it("executes member offboarding confirmation flow and reports revoked sessions/tokens", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    const offboardHandler = vi.fn(() => ({
      member: {
        ...makeMembers()[1]!,
        status: "offboarded",
        seat_occupied: false,
      },
      revoked_sessions_count: 3,
      revoked_inference_tokens_count: 2,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/enterprise/members/{memberId}/offboard",
      offboardHandler,
    );

    renderConsole(
      runtime,
      "/t/tenant-northstar/settings/enterprise?tab=identity",
    );

    const offboardBtns = await screen.findAllByRole("button", {
      name: "Offboard",
    });
    expect(offboardBtns.length).toBeGreaterThan(0);
    const bobOffboard = document.querySelector<HTMLButtonElement>(
      '[data-enterprise-offboard-member="mem-2"]',
    );
    fireEvent.click(bobOffboard!);

    expect(
      await screen.findByText("Offboard member and reclaim seat?"),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText("Offboarding reason (optional)"), {
      target: { value: "Left company" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Offboard" }));

    await waitFor(() => expect(offboardHandler).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "Offboarded bob@corp.internal. Revoked 3 sessions and 2 inference tokens.",
      ),
    ).toBeVisible();
  });

  it("validates custom RE2 regex live and submits updated Security Policy Lock", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    const savePolicyHandler = vi.fn(({ body }) => ({
      ...makePolicy(),
      ...(body as Record<string, unknown>),
      policy_version: 4,
    }));
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      savePolicyHandler,
    );

    renderConsole(
      runtime,
      "/t/tenant-northstar/settings/enterprise?tab=policy",
    );

    expect(await screen.findByText("Policy v3")).toBeVisible();

    // Test invalid lookahead RE2 pattern
    const patternInput = screen.getByLabelText("RE2 pattern");
    fireEvent.change(patternInput, { target: { value: "(?=secret)" } });
    expect(screen.getByText(/Unsupported by Go RE2/)).toBeVisible();

    // Test valid RE2 pattern + live sample match
    fireEvent.change(screen.getByLabelText("Rule name"), {
      target: { value: "Deal ID" },
    });
    fireEvent.change(patternInput, {
      target: { value: "DEAL-[0-9]{4}" },
    });
    fireEvent.change(screen.getByLabelText("Live verification sample"), {
      target: { value: "Review DEAL-9021 and DEAL-9022 now." },
    });
    expect(screen.getByText("Valid RE2 · 2 match(es) in sample")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Add Regex Rule" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Save Security Policy" }),
    );

    await waitFor(() => expect(savePolicyHandler).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText("Organization security policy saved and locked."),
    ).toBeVisible();
  });

  it("triggers compliance audit JSON/CSV/HTML exports and displays offline verifier command", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    const exportReport: EnterpriseAuditExportReport = {
      schema: "lingerx.audit.export/v1",
      org_id: "org-northstar",
      tenant_id: "tenant-northstar",
      exported_at: "2026-12-13T10:00:00Z",
      from_seq: 1,
      to_seq: 2,
      event_count: 2,
      start_prev_hash: GENESIS_PREV_HASH,
      head_event_hash: "2".repeat(64),
      report_sha256: "a".repeat(64),
      events: makeAuditEvents(),
    };
    const exportHandler = vi.fn(() => exportReport);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/enterprise/audit-events/export",
      exportHandler,
    );

    const createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:enterprise-export");
    const revokeObjectURLSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    renderConsole(runtime, "/t/tenant-northstar/settings/enterprise?tab=audit");

    expect(await screen.findByText("ZERO_EXFILTRATION_VERIFIED")).toBeVisible();
    expect(
      screen.getByText(
        "lingerx-license-tool verify-audit --file lingerx-audit-tenant-northstar.json",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));
    await waitFor(() => expect(exportHandler).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportHandler).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "Export Signed HTML" }));
    await waitFor(() => expect(exportHandler).toHaveBeenCalledTimes(3));

    expect(createObjectURLSpy).toHaveBeenCalledTimes(3);
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
  });

  it("issues one-time lxpool_ inference pool token and revokes tokens with confirmation", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    const createTokenHandler = vi.fn(() => ({
      token: {
        ...makeInferenceTokens()[0]!,
        id: "tok-new",
        label: "CI Runner",
        token_prefix: "lxpool_ff9900",
      },
      raw_token: "lxpool_ff9900_secret_plaintext_value_1234",
    }));
    const revokeTokenHandler = vi.fn(() => undefined);
    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
        createTokenHandler,
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens/{tokenId}",
        revokeTokenHandler,
      );

    renderConsole(
      runtime,
      "/t/tenant-northstar/settings/enterprise?tab=inference",
    );

    expect(await screen.findByText("mac-studio-ultra-01")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Issue Pool Token" }));
    fireEvent.change(screen.getByLabelText("Token label"), {
      target: { value: "CI Runner" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate Token" }));

    expect(
      await screen.findByText("lxpool_ff9900_secret_plaintext_value_1234"),
    ).toBeVisible();
    expect(createTokenHandler).toHaveBeenCalledTimes(1);

    // Revoke existing token
    fireEvent.click(screen.getByRole("button", { name: /^Revoke token / }));
    expect(
      await screen.findByText("Revoke inference pool token?"),
    ).toBeVisible();
    const confirmButtons = screen.getAllByRole("button", {
      name: "Revoke Token",
    });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    await waitFor(() => expect(revokeTokenHandler).toHaveBeenCalledTimes(1));
  });
});

describe("Enterprise low-intrusion integration points", () => {
  it("hides Enterprise nav in SettingsLayout on personal edition and shows it for authorized enterprise roles", async () => {
    const personalRuntime = createTestTeamHubRuntime();
    const personalQc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const first = render(
      <QueryClientProvider client={personalQc}>
        <TeamHubRuntimeProvider runtime={personalRuntime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/general"]}
          >
            <Routes>
              <Route
                element={<SettingsLayout />}
                path="/t/:tenantId/settings/*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.getByText("General")).toBeVisible();
    });
    expect(
      document.querySelector('[data-settings-enterprise-group="true"]'),
    ).toBeNull();
    expect(screen.queryByText("Enterprise")).not.toBeInTheDocument();
    first.unmount();

    const enterpriseRuntime = createTestTeamHubRuntime();
    seedEnterpriseServer(enterpriseRuntime, {
      status: makeStatus({ caller_role: "security_admin" }),
    });
    const enterpriseQc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={enterpriseQc}>
        <TeamHubRuntimeProvider runtime={enterpriseRuntime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/general"]}
          >
            <Routes>
              <Route
                element={<SettingsLayout />}
                path="/t/:tenantId/settings/*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Enterprise")).toBeVisible();
  });

  it("hides SSO buttons on TeamHubLoginPage in personal mode and shows them when OIDC providers are enabled", async () => {
    const personalRuntime = createTestTeamHubRuntime();
    const first = render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={personalRuntime}>
          <MemoryRouter initialEntries={["/login"]}>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Log in" })).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-sso-section="true"]'),
    ).toBeNull();
    first.unmount();

    const ssoRuntime = createTestTeamHubRuntime();
    const startHandler = vi.fn(() => ({
      authorization_url: "",
      state: "state-1234567890abcdef",
      expires_at: "2026-12-13T12:00:00Z",
    }));
    ssoRuntime.server
      .on("GET", "/v0/enterprise/sso/providers", () => ({
        enterprise_mode: true,
        providers: [
          {
            id: "sso-kc",
            slug: "keycloak-intranet",
            display_name: "Corp Keycloak",
            protocol: "oidc",
            enforce_sso_only: false,
          },
        ],
      }))
      .on("POST", "/v0/enterprise/sso/{providerSlug}/start", startHandler);

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={ssoRuntime}>
          <MemoryRouter initialEntries={["/login"]}>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const ssoButton = await screen.findByRole("button", {
      name: "Sign in with Corp Keycloak",
    });
    expect(ssoButton).toBeVisible();
    fireEvent.click(ssoButton);
    await waitFor(() => expect(startHandler).toHaveBeenCalledTimes(1));
  });

  it("renders Town organization lock badges and read-only locked state on PrivacyRouterPage", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => makePolicy(),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
      () => ({
        autonomy_categories: [],
        circuit_breaker_alerts: [],
        circuit_breaker_targets: [],
        computer_id: "comp-1",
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
          local_model: { prefer_local_model: true },
        },
        enterprise_lock: { locked: true, policy_version: "pol-v1" },
        irreversible_boundaries: [
          "outbound_send",
          "destructive_delete",
          "payment_spend",
          "security_policy_mutation",
        ],
        local_model_status: { ready: false, zero_egress_verified: true },
        online: true,
        personal_rules: [],
        recent_audits: [],
        supported: true,
      }),
    );

    const overview: PrivacyRouterOverview = {
      computer_id: "comp-1",
      policy: {
        mode: "strict",
        block_categories: ["PRIVATE_KEY", "CONTRACT"],
        max_high_risk_before_block: 0,
        local_classifier_enabled: true,
        classifier_engine: "hot_llm",
      },
      glossary: [
        { term: "Project Helios", category: "COMPANY", whole_word: true },
      ],
      session_audit: {
        session_id: "sess-1",
        total_requests: 1,
        pseudonymized_count: 1,
        blocked_count: 0,
        allowed_count: 0,
        total_masked: 1,
        total_rehydrated: 1,
        entity_counts: {},
        last_activity: "2026-12-13T09:00:00Z",
      },
      pending_decisions: [],
      savings: {
        monthKey: "2026-12",
        referenceModelId: "claude-sonnet-4-5",
        month_saved_usd: 0,
        total_saved_tokens: 0,
        local_offload_ratio_pct: 100,
        month_cloud_spent_usd: 0,
        total_local_calls: 0,
        total_cloud_calls: 0,
        total_escalated_calls: 0,
        per_task: [],
        updated_at: "2026-12-13T09:00:00Z",
      },
      pricing_models: [],
    };
    const privacyClient: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
    };

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[
              "/t/tenant-northstar/settings/privacy-router?computer=comp-1",
            ]}
          >
            <Routes>
              <Route
                element={
                  <PrivacyRouterPage
                    client={privacyClient}
                    computerId="comp-1"
                    tenantId="tenant-northstar"
                  />
                }
                path="/t/:tenantId/settings/privacy-router"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Locked by organization security policy"),
    ).toBeVisible();
    expect(
      document.querySelector('[data-enterprise-policy-lock-card="true"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-enterprise-locked-mode="strict"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-enterprise-locked-glossary="true"]'),
    ).toHaveTextContent("Project Helios");
    expect(
      screen.getByRole("combobox", {
        name: "Select privacy airlock policy mode",
      }),
    ).toBeDisabled();
  });

  it("renders disabled enterprise notice when enterprise mode is inactive", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/enterprise/status", () =>
      teamHubErrorResponse(
        404,
        "ENTERPRISE_MODE_DISABLED",
        "enterprise mode is not enabled on this deployment",
      ),
    );
    renderConsole(runtime);
    expect(
      await screen.findByText("Enterprise mode is not active"),
    ).toBeVisible();
  });

  it("survives Go null models slice and unknown enum statuses on Inference Pool tab (#1097)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime, {
      nodes: [
        {
          ...makeInferenceNodes()[0]!,
          name: "future-node-01",
          models: null as unknown as string[],
          status: "warming_up" as EnterpriseInferenceNode["status"],
          health_status:
            "initializing" as EnterpriseInferenceNode["health_status"],
          provider_kind:
            "future_engine" as EnterpriseInferenceNode["provider_kind"],
        },
      ],
    });

    renderConsole(
      runtime,
      "/t/tenant-northstar/settings/enterprise?tab=inference",
    );

    expect(await screen.findByText("future-node-01")).toBeVisible();
    expect(screen.getAllByText("Unknown").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Custom")).toBeVisible();
  });

  it("keeps hash-chain verification on the unfiltered chain when audit category filter is active and localizes boundary labels (#1097)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const threeEvents: EnterpriseAuditEvent[] = [
      {
        ...makeAuditEvents()[0]!,
        id: "evt-1",
        chain_seq: 1,
        category: "inference",
        prev_hash: GENESIS_PREV_HASH,
        event_hash: "1".repeat(64),
        metadata: {
          domain_class: "private_lan",
          bytes_sent: 0,
          local_tokens: 1000,
          pool_tokens: 0,
          cloud_tokens: 0,
          airgap_locked: true,
        },
      },
      {
        ...makeAuditEvents()[1]!,
        id: "evt-2",
        chain_seq: 2,
        category: "policy",
        prev_hash: "1".repeat(64),
        event_hash: "2".repeat(64),
        metadata: {
          domain_class: "loopback",
          bytes_sent: 0,
          local_tokens: 0,
          pool_tokens: 0,
          cloud_tokens: 0,
          airgap_locked: true,
        },
      },
      {
        ...makeAuditEvents()[0]!,
        id: "evt-3",
        chain_seq: 3,
        category: "inference",
        action: "inference.pool.complete.2",
        prev_hash: "2".repeat(64),
        event_hash: "3".repeat(64),
        metadata: {
          domain_class: "private_lan",
          bytes_sent: 0,
          local_tokens: 500,
          pool_tokens: 0,
          cloud_tokens: 0,
          airgap_locked: true,
        },
      },
    ];
    seedEnterpriseServer(runtime, { auditEvents: threeEvents });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/audit-events",
      ({ query }) => {
        const category = query.get("category");
        const matched = category
          ? threeEvents.filter((ev) => ev.category === category)
          : threeEvents;
        return { events: matched, has_more: false };
      },
    );

    renderConsole(runtime, "/t/tenant-northstar/settings/enterprise?tab=audit");

    expect(await screen.findByText("ZERO_EXFILTRATION_VERIFIED")).toBeVisible();
    // Localized boundary label is rendered instead of raw private_lan
    expect(
      (await screen.findAllByText(zhCN.enterprise.auditBoundaryPrivateLan))
        .length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("private_lan")).not.toBeInTheDocument();

    // Filter by category "inference" (returns seq #1 and #3, skipping #2)
    const categoryTrigger = screen.getByRole("combobox", {
      name: zhCN.enterprise.auditFilterCategoryAria,
    });
    fireEvent.click(categoryTrigger);
    fireEvent.click(
      await screen.findByRole("option", {
        name: zhCN.enterprise.auditCategoryInference,
      }),
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-enterprise-audit-filtered-note="true"]'),
      ).not.toBeNull();
    });
    expect(await screen.findByText("#1")).toBeVisible();
    expect(screen.getByText("#3")).toBeVisible();
    expect(screen.queryByText("#2")).not.toBeInTheDocument();
    // Verdict remains ZERO_EXFILTRATION_VERIFIED, never false CHAIN_INTEGRITY_VIOLATION
    expect(
      document
        .querySelector("[data-enterprise-compliance-verdict]")
        ?.getAttribute("data-enterprise-compliance-verdict"),
    ).toBe("ZERO_EXFILTRATION_VERIFIED");
    expect(
      screen.queryByText("CHAIN_INTEGRITY_VIOLATION"),
    ).not.toBeInTheDocument();
  });

  it("renders an explicit error alert and working retry button on Security Policy Lock HTTP 500 (#1097)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedEnterpriseServer(runtime);
    let attempts = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(
            500,
            "INTERNAL_ERROR",
            "policy database unavailable",
          );
        }
        return makePolicy();
      },
    );

    renderConsole(
      runtime,
      "/t/tenant-northstar/settings/enterprise?tab=policy",
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Something went wrong on the server/i);

    const retryButton = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retryButton);

    expect(await screen.findByText("Policy v3")).toBeVisible();
    expect(attempts).toBe(2);
  });

  it("keeps Organization Edit and License Install read-only for admin and security_admin while keeping admin tabs writable (#1205)", async () => {
    for (const role of ["admin", "security_admin"] as const) {
      cleanup();
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      seedEnterpriseServer(runtime, {
        status: makeStatus({ caller_role: role }),
      });
      const patchOrgHandler = vi.fn();
      const installLicenseHandler = vi.fn();
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/enterprise/organization",
        patchOrgHandler,
      );
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/enterprise/license",
        installLicenseHandler,
      );

      renderConsole(runtime);

      expect(
        await screen.findByText(zhCN.enterprise.orgOwnerOnlyNotice),
      ).toBeVisible();
      expect(
        screen.getByText(zhCN.enterprise.licenseOwnerOnlyNotice),
      ).toBeVisible();

      expect(
        screen.getByLabelText(zhCN.enterprise.organizationNameLabel),
      ).toBeDisabled();
      expect(
        screen.getByLabelText(zhCN.enterprise.deploymentFingerprintLabel),
      ).toBeDisabled();
      expect(
        screen.getByRole("button", { name: zhCN.enterprise.orgUpdateAction }),
      ).toBeDisabled();

      expect(
        screen.getByTestId("enterprise-license-file-input"),
      ).toBeDisabled();
      expect(
        screen.getByRole("button", { name: zhCN.enterprise.licenseChooseFile }),
      ).toBeDisabled();
      expect(
        screen.getByLabelText(zhCN.enterprise.licensePasteLabel),
      ).toBeDisabled();
      expect(
        screen.getByRole("button", {
          name: zhCN.enterprise.licenseInstallAction,
        }),
      ).toBeDisabled();

      expect(patchOrgHandler).not.toHaveBeenCalled();
      expect(installLicenseHandler).not.toHaveBeenCalled();

      // Non-owner-only tabs remain writable for admin / security_admin.
      fireEvent.click(
        screen.getByRole("tab", { name: zhCN.enterprise.tabIdentity }),
      );
      expect(await screen.findByText("Keycloak Intranet")).toBeVisible();
      expect(
        document.querySelector('[data-enterprise-add-sso="true"]'),
      ).not.toBeNull();

      fireEvent.click(
        screen.getByRole("tab", { name: zhCN.enterprise.tabPolicy }),
      );
      expect(await screen.findByText(/v3/)).toBeVisible();
      expect(
        document.querySelector('[data-enterprise-save-policy="true"]'),
      ).not.toBeNull();

      fireEvent.click(
        screen.getByRole("tab", { name: zhCN.enterprise.tabInference }),
      );
      expect(await screen.findByText("mac-studio-ultra-01")).toBeVisible();
      expect(
        document.querySelector('[data-enterprise-add-node="true"]'),
      ).not.toBeNull();
    }
  });

  it("renders EnterpriseSettingsPage safely when license.effective_modules is null or license itself is null (#1279)", async () => {
    const baseStatus = makeStatus();

    // Case 1: license.effective_modules is Go null.
    const runtimeNullModules = createTestTeamHubRuntime();
    seedEnterpriseServer(runtimeNullModules, {
      status: {
        ...baseStatus,
        license: {
          ...baseStatus.license,
          effective_modules: null as never,
        },
      },
    });
    renderConsole(runtimeNullModules);
    expect(await screen.findByText("Northstar Defense Labs")).toBeVisible();
    expect(document.querySelectorAll("[data-enterprise-module]").length).toBe(
      6,
    );

    cleanup();

    // Case 2: entire license object is Go null.
    const runtimeNullLicense = createTestTeamHubRuntime();
    seedEnterpriseServer(runtimeNullLicense, {
      status: {
        ...baseStatus,
        license: null as never,
      },
    });
    renderConsole(runtimeNullLicense);
    expect(await screen.findByText("Northstar Defense Labs")).toBeVisible();
    expect(
      document.querySelector(
        '[data-enterprise-license-unlicensed-banner="true"]',
      ),
    ).not.toBeNull();
    expect(document.querySelectorAll("[data-enterprise-module]").length).toBe(
      6,
    );
  });
});
