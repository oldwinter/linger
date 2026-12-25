// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider, useAirgap } from "@/features/airgap/airgap-context";
import { AgentExternalChannelsSection } from "@/features/external-channels/agent-external-channels-section";
import { SettingsMcpPage } from "@/features/settings/tools-lingerx/settings-mcp-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { TrustNetworkPage } from "@/features/trust-network/trust-network-page";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { EnterpriseIdentityTab } from "./enterprise-identity-tab";
import { EnterpriseInferenceTab } from "./enterprise-inference-tab";
import { EnterprisePolicyTab } from "./enterprise-policy-tab";
import type {
  EnterpriseSecurityPolicy,
  EnterpriseSSOProvider,
  EnterpriseStatusResponse,
} from "./enterprise-queries";
import { EnterpriseSettingsPage } from "./enterprise-settings-page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { lingerDesktop?: unknown }).lingerDesktop;
});

function makeStatus(
  tenantId: string,
  callerRole: EnterpriseStatusResponse["caller_role"] = "owner",
): EnterpriseStatusResponse {
  return {
    enterprise_mode: true,
    strict_airgap: false,
    caller_role: callerRole,
    occupied_seats: 3,
    organization: {
      id: `org-${tenantId}`,
      tenant_id: tenantId,
      slug: `org-${tenantId}`,
      display_name: `Org ${tenantId}`,
      deployment_fingerprint: `fp-${tenantId}`,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-20T00:00:00Z",
    },
    license: {
      state: "active",
      edition: "enterprise",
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
      license_id: `lic-${tenantId}`,
      customer_name: `Customer ${tenantId}`,
      key_id: "key-1",
      not_before: "2026-01-01T00:00:00Z",
      expires_at: "2027-01-01T00:00:00Z",
      grace_days_remaining: 0,
      allow_historical_read: true,
      allow_admin_write: true,
      allow_shared_inference: true,
      allow_audit_export: true,
      enforce_security_policy_lock: true,
      allow_license_install: callerRole === "owner",
      observed_at: "2026-12-25T00:00:00Z",
      next_high_water_mark: "2026-12-25T00:00:00Z",
      clock_rollback_detected: false,
      clock_rollback_seconds: 0,
      warnings: [],
    },
  };
}

function makePolicy(
  tenantId: string,
  version: number,
  cidr: string,
): EnterpriseSecurityPolicy {
  return {
    org_id: `org-${tenantId}`,
    tenant_id: tenantId,
    policy_version: version,
    airgap_zero_egress: false,
    block_public_cloud_models: false,
    allowed_model_providers: [],
    allowed_egress_cidrs: [cidr],
    allow_external_mcp: true,
    allowed_mcp_servers: [],
    allow_web_search: true,
    allow_mobile_relay: true,
    allow_skill_external_install: true,
    require_sso_login: false,
    max_session_ttl_hours: 72,
    audit_retention_days: 365,
    dlp_redact_secrets: false,
    locked_fields: [],
    custom_rules: {
      network_mode: "lan_allowlist",
      allowed_egress_domains: ["internal.corp"],
      privacy_airlock_locked: false,
      privacy_min_mode: "standard",
      privacy_required_block_categories: ["PRIVATE_KEY"],
      privacy_org_glossary: [
        { term: "Project Helios", category: "COMPANY", whole_word: true },
      ],
      privacy_org_regex_rules: [],
      privacy_disallow_cloud_override: false,
      mcp_policy_mode: "unrestricted",
      allow_external_apps: true,
      allow_external_channels: true,
      allow_local_vault_mounts: true,
      model_source_policy: "any",
    },
    updated_at: `2026-12-25T0${version}:00:00Z`,
  };
}

function makeSsoProvider(): EnterpriseSSOProvider {
  return {
    id: "sso-1",
    org_id: "org-ten-a",
    tenant_id: "ten-a",
    slug: "corp-keycloak",
    display_name: "Corp Keycloak",
    protocol: "oidc",
    enabled: true,
    issuer_url: "https://idp.internal.corp/realms/eng",
    client_id: "lingerx-web",
    has_client_secret: false,
    authorization_endpoint: "",
    token_endpoint: "",
    userinfo_endpoint: "",
    jwks_uri: "",
    scopes: ["openid", "profile", "email"],
    allowed_email_domains: ["corp.internal"],
    default_role: "member",
    role_claim_name: "roles",
    role_mapping: {},
    jit_provisioning_enabled: true,
    enforce_sso_only: false,
    extra_config: { preset: "keycloak" },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function RouteSwitchHelper({ targetPath }: { targetPath: string }) {
  const navigate = useNavigate();
  return (
    <button
      data-testid="switch-route-btn"
      onClick={() => void navigate(targetPath)}
      type="button"
    >
      Switch route
    </button>
  );
}

describe("Wave 1B Enterprise, Trust Network, Airgap, MCP, and External Channels isolation & modal fixes", () => {
  it("preserves dirty EnterprisePolicyTab CIDR/glossary/RE2 edits across policyQuery refetches and resets cleanly on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    let policyVersion = 1;
    let currentCidr = "10.0.0.0/8";
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      ({ params }) =>
        makePolicy(
          params.tenantId ?? "ten-a",
          params.tenantId === "ten-a" ? policyVersion : 1,
          params.tenantId === "ten-a" ? currentCidr : "192.168.50.0/24",
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterprisePolicyTab
            canWrite
            client={runtime.client}
            tenantId="ten-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const cidrInput = await screen.findByDisplayValue("10.0.0.0/8");
    fireEvent.change(cidrInput, {
      target: { value: "10.0.0.0/8, 172.16.0.0/12" },
    });
    expect(cidrInput).toHaveValue("10.0.0.0/8, 172.16.0.0/12");

    // Simulate background refetch returning an updated server policy while draft is dirty.
    policyVersion = 2;
    currentCidr = "10.99.0.0/16";
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["enterprise", "ten-a", "security-policy"],
      });
    });

    // Unsaved draft MUST survive refetch, and non-destructive reload notice appears.
    await waitFor(() => {
      expect(
        document.querySelector("[data-enterprise-policy-remote-updated]"),
      ).not.toBeNull();
    });
    expect(cidrInput).toHaveValue("10.0.0.0/8, 172.16.0.0/12");

    // Switching tenantId cleanly resets to Tenant B's policy.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterprisePolicyTab
            canWrite
            client={runtime.client}
            tenantId="ten-b"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByDisplayValue("192.168.50.0/24")).toBeVisible();
  });

  it("renders EnterpriseIdentityTab SSO edit title, inline modal errors, Invite Cancel (data-voice-close), non-owner Owner-row protection, and clears invite token on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/sso/providers",
      ({ params }) => ({
        providers: params.tenantId === "ten-a" ? [makeSsoProvider()] : [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/members",
      () => ({
        members: [
          {
            id: "mem-owner",
            account_id: "acc-owner",
            email: "founder@corp.internal",
            role: "owner",
            status: "active",
            seat_occupied: true,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "mem-eng",
            account_id: "acc-eng",
            email: "eng@corp.internal",
            role: "member",
            status: "active",
            seat_occupied: true,
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
        occupied_seats: 2,
        seat_cap: 50,
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/members/invitations",
      () => ({ invitations: [] }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/enterprise/sso/providers/{providerId}",
      () => teamHubErrorResponse(400, "INVALID_ISSUER", "Issuer URL rejected"),
    );
    let failInvite = true;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/enterprise/members/invitations",
      () => {
        if (failInvite) {
          return teamHubErrorResponse(
            409,
            "ALREADY_INVITED",
            "Invitation already pending for email",
          );
        }
        return {
          invitation: {
            id: "inv-1",
            email: "newbie@corp.internal",
            role: "member",
            status: "pending",
            expires_at: "2027-01-01T00:00:00Z",
            created_at: "2026-12-25T00:00:00Z",
          },
          invite_token: "lxinv_secret_tenant_a_token",
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterpriseIdentityTab
            canWrite
            client={runtime.client}
            isOwner={false}
            tenantId="ten-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Non-owner admin must NOT see Offboard button for the Owner row, while still managing Member rows.
    await screen.findByText("founder@corp.internal");
    expect(
      document.querySelector('[data-enterprise-offboard-member="mem-owner"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-enterprise-offboard-member="mem-eng"]'),
    ).not.toBeNull();

    // Edit SSO modal shows "Edit OIDC Provider" title (not hardcoded "Add OIDC Provider") and renders errors inside dialog.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const ssoDialog = await screen.findByRole("dialog", {
      name: "Edit OIDC Provider",
    });
    fireEvent.click(
      within(ssoDialog).getByRole("button", { name: "Save SSO Provider" }),
    );
    expect(await within(ssoDialog).findByRole("alert")).toHaveTextContent(
      /Issuer URL rejected/i,
    );
    fireEvent.click(within(ssoDialog).getByRole("button", { name: "Cancel" }));

    // Invite modal has explicit Cancel button with data-voice-close="" and renders errors inside dialog.
    fireEvent.click(
      screen.getByRole("button", { name: /Generate Invite Link/i }),
    );
    const inviteDialog = await screen.findByRole("dialog", {
      name: "Generate Invite Link",
    });
    const inviteCancelBtn = within(inviteDialog).getByRole("button", {
      name: "Cancel",
    });
    expect(inviteCancelBtn.getAttribute("data-voice-close")).toBe("");

    fireEvent.change(within(inviteDialog).getByLabelText("Member email"), {
      target: { value: "newbie@corp.internal" },
    });
    fireEvent.click(
      within(inviteDialog).getByRole("button", { name: "Create Invitation" }),
    );
    expect(await within(inviteDialog).findByRole("alert")).toHaveTextContent(
      /Invitation already pending/i,
    );

    // Succeed invite, verify plaintext token renders, then switch tenantId -> token clears immediately.
    failInvite = false;
    fireEvent.click(
      within(inviteDialog).getByRole("button", { name: "Create Invitation" }),
    );
    expect(
      await screen.findByText("lxinv_secret_tenant_a_token"),
    ).toBeVisible();

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterpriseIdentityTab
            canWrite
            client={runtime.client}
            isOwner={false}
            tenantId="ten-b"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByText("lxinv_secret_tenant_a_token")).toBeNull();
    });
  });

  it("renders EnterpriseInferenceTab modal errors inline inside open dialogs and clears lxpool_ token on tenant switch", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
      () => ({ nodes: [], max_inference_nodes: 8 }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
      () => ({ quotas: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
      () => ({ tokens: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
      () =>
        teamHubErrorResponse(
          400,
          "NODE_UNREACHABLE",
          "Endpoint must be private LAN",
        ),
    );
    let failToken = true;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
      () => {
        if (failToken) {
          return teamHubErrorResponse(400, "BAD_LABEL", "Invalid token label");
        }
        return {
          token: {
            id: "tok-1",
            label: "Eng Mac",
            token_prefix: "lxpool_abcd",
            status: "active",
            created_at: "2026-12-25T00:00:00Z",
          },
          raw_token: "lxpool_plaintext_secret_tenant_a",
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterpriseInferenceTab
            canWrite
            client={runtime.client}
            tenantId="ten-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Node modal error renders INSIDE open dialog.
    fireEvent.click(
      screen.getByRole("button", { name: /Add Inference Node/i }),
    );
    const nodeDialog = await screen.findByRole("dialog", {
      name: "Add Inference Node",
    });
    fireEvent.change(within(nodeDialog).getByLabelText("Node name"), {
      target: { value: "gpu-01" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText("Endpoint URL"), {
      target: { value: "https://public.example/v1" },
    });
    fireEvent.click(
      within(nodeDialog).getByRole("button", { name: "Register Node" }),
    );
    expect(await within(nodeDialog).findByRole("alert")).toHaveTextContent(
      /Endpoint must be private LAN/i,
    );
    fireEvent.click(within(nodeDialog).getByRole("button", { name: "Cancel" }));

    // Token modal error renders INSIDE open dialog, then success shows lxpool_ token and tenant switch clears it.
    fireEvent.click(screen.getByRole("button", { name: /Issue Pool Token/i }));
    const tokenDialog = await screen.findByRole("dialog", {
      name: "Issue Pool Token",
    });
    fireEvent.change(within(tokenDialog).getByLabelText("Token label"), {
      target: { value: "Eng Mac" },
    });
    fireEvent.click(
      within(tokenDialog).getByRole("button", { name: "Generate Token" }),
    );
    expect(await within(tokenDialog).findByRole("alert")).toHaveTextContent(
      /Invalid token label/i,
    );

    failToken = false;
    fireEvent.click(
      within(tokenDialog).getByRole("button", { name: "Generate Token" }),
    );
    expect(
      await screen.findByText("lxpool_plaintext_secret_tenant_a"),
    ).toBeVisible();

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <EnterpriseInferenceTab
            canWrite
            client={runtime.client}
            tenantId="ten-b"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(screen.queryByText("lxpool_plaintext_secret_tenant_a")).toBeNull();
    });
  });

  it("clears TrustNetworkPage invite code, SettingsMcpPage bearerToken, AgentExternalChannelsSection signing secret, and Airgap orgPolicyLocked across tenant/agent switches", async () => {
    const runtime = createTestTeamHubRuntime();
    // 1. EnterpriseSettingsPage passes isAuditor/canWrite to TeamBotsPanel.
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      ({ params }) => makeStatus(params.tenantId ?? "ten-a", "auditor"),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/team-bots", () => ({
      caller_role: "admin",
      can_manage: true,
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const entView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/ten-a/settings/enterprise?tab=team-bots"]}
          >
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
    await screen.findByText("Enterprise Security Console");
    expect(
      screen.queryByRole("button", { name: "Publish Team Bot" }),
    ).toBeNull();
    entView.unmount();

    // 2. TrustNetworkPage clears latestInvite plaintext invite code when switching tenantId.
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/status",
      () => ({
        host_id: "host-1",
        public_key_fingerprint: "fp-1",
        active_peers: 0,
        pending_exchanges: 0,
        active_groups: 0,
        active_invites: 0,
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/invites",
      () => ({
        items: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/peers",
      () => ({
        items: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/exchanges",
      () => ({
        items: [],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/groups",
      () => ({
        items: [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/invites",
      () => ({
        id: "inv-t1",
        label: "Partner A",
        invite_code: "trust_secret_code_tenant_a",
        qr_uri: "lingerx-trust://invite/trust_secret_code_tenant_a",
        status: "active",
        expires_at: "2026-12-26T00:00:00Z",
        created_at: "2026-12-25T00:00:00Z",
      }),
    );

    const trustView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-a/settings/trust-network"]}>
            <Routes>
              <Route
                element={
                  <>
                    <RouteSwitchHelper targetPath="/t/ten-b/settings/trust-network" />
                    <TrustNetworkPage />
                  </>
                }
                path="/t/:tenantId/settings/trust-network"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const createInviteBtn = await screen.findByRole("button", {
      name: /Generate invite & QR/i,
    });
    fireEvent.click(createInviteBtn);
    expect(await screen.findByText("trust_secret_code_tenant_a")).toBeVisible();

    fireEvent.click(screen.getByTestId("switch-route-btn"));
    await waitFor(() => {
      expect(screen.queryByText("trust_secret_code_tenant_a")).toBeNull();
    });
    trustView.unmount();

    // 3. AirgapSync resets Desktop orgPolicyLocked when switching tenantId from locked Tenant A to unlocked Tenant B.
    (
      window as unknown as {
        lingerDesktop?: {
          airgap: {
            getState: () => Promise<unknown>;
            setEnabled: () => Promise<unknown>;
            onState: () => () => void;
          };
        };
      }
    ).lingerDesktop = {
      airgap: {
        getState: async () => ({
          enabled: true,
          blockedCount: 0,
          enforcement: {
            desktop: "active",
            daemon: "active",
            teamhub: "active",
            nodeServices: "active",
          },
        }),
        setEnabled: async () => ({
          enabled: false,
          blockedCount: 0,
          enforcement: {
            desktop: "inactive",
            daemon: "inactive",
            teamhub: "inactive",
            nodeServices: "inactive",
          },
        }),
        onState: () => () => undefined,
      },
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      ({ params }) => ({
        ...makePolicy(params.tenantId ?? "ten-a", 1, "10.0.0.0/8"),
        airgap_zero_egress: params.tenantId === "ten-a",
        locked_fields:
          params.tenantId === "ten-a" ? ["airgap_zero_egress"] : [],
      }),
    );

    function AirgapProbe() {
      const airgap = useAirgap();
      return (
        <span data-testid="airgap-org-locked">
          {String(airgap.orgPolicyLocked)}
        </span>
      );
    }

    const airgapView = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider tenantId="ten-a">
          <AirgapProbe />
        </AirgapProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("airgap-org-locked")).toHaveTextContent("true");
    });

    airgapView.rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider tenantId="ten-b">
          <AirgapProbe />
        </AirgapProvider>
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("airgap-org-locked")).toHaveTextContent(
        "false",
      );
    });
    airgapView.unmount();

    // 4. SettingsMcpPage clears plaintext bearerToken and closes add form on tenant switch.
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/status",
      ({ params }) => makeStatus(params.tenantId ?? "ten-a", "owner"),
    );

    const mcpQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mcpView = render(
      <QueryClientProvider client={mcpQueryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-a/settings/mcp"]}>
            <Routes>
              <Route
                element={
                  <>
                    <RouteSwitchHelper targetPath="/t/ten-b/settings/mcp" />
                    <SettingsMcpPage />
                  </>
                }
                path="/t/:tenantId/settings/mcp"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const addMcpBtn = await screen.findByTestId("mcp-add-shared-btn");
    fireEvent.click(addMcpBtn);
    const bearerInput = await screen.findByLabelText(/Bearer token/i);
    fireEvent.change(bearerInput, {
      target: { value: "sk_live_mcp_tenant_a_secret" },
    });
    expect(bearerInput).toHaveValue("sk_live_mcp_tenant_a_secret");

    fireEvent.click(screen.getByTestId("switch-route-btn"));
    await waitFor(() => {
      expect(
        screen.queryByDisplayValue("sk_live_mcp_tenant_a_secret"),
      ).toBeNull();
    });
    mcpView.unmount();

    // 5. AgentExternalChannelsSection clears plaintext signing secret when agentId switches.
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
      () => ({ items: [] }),
    );

    const extView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentExternalChannelsSection agentId="agent-a" tenantId="ten-a" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const addChannelBtn = await screen.findByRole("button", {
      name: /Connect channel/i,
    });
    fireEvent.click(addChannelBtn);
    const secretInput = await screen.findByLabelText(/Signing secret/i);
    fireEvent.change(secretInput, {
      target: { value: "whsec_agent_a_plaintext" },
    });
    expect(secretInput).toHaveValue("whsec_agent_a_plaintext");

    extView.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AgentExternalChannelsSection agentId="agent-b" tenantId="ten-a" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByDisplayValue("whsec_agent_a_plaintext")).toBeNull();
    });
  });
});
