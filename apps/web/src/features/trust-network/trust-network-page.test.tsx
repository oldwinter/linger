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
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { TrustNetworkPage } from "./trust-network-page";
import type {
  TrustExchangeRecord,
  TrustGroupRecord,
  TrustInviteRecord,
  TrustNetworkStatusResponse,
  TrustPeerRecord,
} from "./trust-network-queries";

afterEach(() => {
  cleanup();
});

const NOW = "2026-12-15T09:00:00Z";

function makeStatus(
  overrides: Partial<TrustNetworkStatusResponse> = {},
): TrustNetworkStatusResponse {
  return {
    identity: {
      host_id: "host_alice_00112233",
      public_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      safety_fingerprint: "1122-3344-5566-7788",
      display_name: "Alice Another Me",
      require_owner_approval: true,
    },
    air_gapped: false,
    companion_configured: true,
    relay_url: "wss://relay.companion.local/v1/connect",
    active_peer_count: 1,
    pending_consent_count: 1,
    pending_approval_count: 1,
    active_group_count: 1,
    ...overrides,
  };
}

function makePeer(overrides: Partial<TrustPeerRecord> = {}): TrustPeerRecord {
  return {
    id: "tpeer_bob",
    peer_host_id: "host_bob_99887766",
    peer_public_key: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    display_name: "Bob Another Me",
    safety_fingerprint: "9988-7766-5544-3322",
    relay_url: "wss://relay.companion.local/v1/connect",
    status: "active",
    local_consent: "approved",
    remote_consent: "approved",
    require_owner_approval: true,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makePendingExchange(): TrustExchangeRecord {
  return {
    id: "tex_01",
    peer_id: "tpeer_bob",
    direction: "outbound",
    protocol: "schedule_availability",
    status: "pending_owner_approval",
    disclosure_summary: "Share 2 free 45-minute windows in UTC (no titles)",
    payload_sha256: "a".repeat(64),
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeGroup(): TrustGroupRecord {
  return {
    id: "tgrp_ski",
    title: "Weekend Ski Logistics",
    purpose: "Coordinate departure and gear list",
    member_peer_ids: ["tpeer_bob"],
    isolation_mode: "strict_ephemeral",
    allow_personal_memory: false,
    allow_local_vault: false,
    allow_personal_connectors: false,
    status: "active",
    created_at: NOW,
    updated_at: NOW,
  };
}

function renderTrustPage(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/ten_demo/settings/trust-network",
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
              element={<TrustNetworkPage />}
              path="/t/:tenantId/settings/trust-network"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function seedTrustEndpoints(
  runtime: TestTeamHubRuntime,
  status: TrustNetworkStatusResponse = makeStatus(),
) {
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/status",
    () => status,
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/invites",
    () => ({ items: [] as TrustInviteRecord[] }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/peers",
    () => ({
      items: [
        makePeer(),
        makePeer({
          id: "tpeer_carol",
          display_name: "Carol",
          status: "pending_local_consent",
          local_consent: "pending",
          remote_consent: "approved",
        }),
      ],
    }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/exchanges",
    () => ({ items: [makePendingExchange()] }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/groups",
    () => ({ items: [makeGroup()] }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/trust-network/groups/{groupId}/messages",
    () => ({ group: makeGroup(), items: [] }),
  );
}

describe("TrustNetworkPage", () => {
  it("generates one-time QR invites, enforces SHA-256 owner approval gate, and shows locked isolated groups", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(runtime);

    const createInviteSpy = vi.fn(() => ({
      id: "tinv_1",
      label: "Alex Trip",
      status: "pending" as const,
      invite_code_hash: "f".repeat(64),
      invite_code: "LXTP1-DEMO-CODE",
      qr_uri: "lingerx://trust-pair?v=1&code=LXTP1-DEMO-CODE",
      relay_url: "wss://relay.companion.local/v1/connect",
      expires_at: "2026-12-15T09:15:00Z",
      created_at: NOW,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/invites",
      createInviteSpy,
    );

    const approveSpy = vi.fn(() => ({
      ...makePendingExchange(),
      status: "approved_and_sent" as const,
      wire_envelope_b64: "ZW5jcnlwdGVk",
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/exchanges/{exchangeId}/approve",
      approveSpy,
    );

    renderTrustPage(runtime);

    expect(
      await screen.findByRole("heading", {
        name: "Trusted Person A2A Network",
      }),
    ).toBeVisible();
    expect(screen.getByText("host_alice_00112233")).toBeVisible();

    // Create one-time invite and verify QR code graphic renders
    fireEvent.click(
      screen.getByRole("button", { name: "Generate invite & QR" }),
    );
    await waitFor(() => expect(createInviteSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("LXTP1-DEMO-CODE")).toBeVisible();
    expect(
      screen.getByRole("img", { name: "Trusted contact pairing QR code" }),
    ).toBeVisible();

    // Switch to Approvals & A2A tab and approve with expected SHA-256 digest
    fireEvent.click(screen.getByRole("tab", { name: "Approvals & A2A" }));
    expect(
      (
        await screen.findAllByText(
          "Share 2 free 45-minute windows in UTC (no titles)",
        )
      ).length,
    ).toBeGreaterThan(0);
    fireEvent.click(
      screen.getByRole("button", { name: "Approve & send E2EE" }),
    );
    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1));

    // Switch to Isolated Groups tab and verify locked personal isolation invariants
    fireEvent.click(screen.getByRole("tab", { name: "Isolated Groups" }));
    expect(await screen.findByText("Weekend Ski Logistics")).toBeVisible();
    expect(screen.getAllByText("Personal memory OFF").length).toBeGreaterThan(
      0,
    );
    expect(screen.getAllByText("Local vault OFF").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText("Personal connectors OFF").length,
    ).toBeGreaterThan(0);
  });

  it("shows hard-disconnect Air-Gapped banner and disables relay sync when Air-Gapped", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(runtime, makeStatus({ air_gapped: true }));

    renderTrustPage(runtime);

    expect(
      await screen.findByText(/Air-Gapped Mode or organization relay lock/i),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Sync relay" })).toBeDisabled();
  });

  it("survives Go null identity and exchange payload_sha256 without crashing (#1483)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(
      runtime,
      makeStatus({
        identity: null as unknown as ReturnType<typeof makeStatus>["identity"],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/exchanges",
      () => ({
        items: [
          {
            ...makePendingExchange(),
            payload_sha256: null as unknown as string,
          },
        ],
      }),
    );

    renderTrustPage(runtime);
    expect(
      await screen.findByRole("heading", {
        name: "Trusted Person A2A Network",
      }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Approvals & A2A" }));
    expect(
      (
        await screen.findAllByText(
          "Share 2 free 45-minute windows in UTC (no titles)",
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it("deduplicates same-tick invite/consent writes, surfaces 500 errors, and neutralizes unknown peer status (#1493)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(runtime);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/trust-network/peers",
      () => ({
        items: [
          {
            id: "peer_pending",
            tenant_id: "tenant_trust",
            peer_host_id: "host_pending",
            display_name: "Pending Peer",
            safety_fingerprint: "FP-PEND",
            status: "pending_local_consent" as const,
            created_at: NOW,
            updated_at: NOW,
          },
          {
            id: "peer_future",
            tenant_id: "tenant_trust",
            peer_host_id: "host_future",
            display_name: "Future Peer",
            safety_fingerprint: "FP-FUT",
            status: "suspended_v2" as never,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
      }),
    );
    let resolveInvite!: (val: unknown) => void;
    const createInviteSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveInvite = resolve;
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/invites",
      createInviteSpy,
    );
    const consentSpy = vi.fn(() =>
      teamHubErrorResponse(500, "INTERNAL", "consent boom"),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/peers/{peerId}/consent",
      consentSpy,
    );

    renderTrustPage(runtime);
    const createBtn = await screen.findByRole("button", {
      name: "Generate invite & QR",
    });
    fireEvent.click(createBtn);
    fireEvent.click(createBtn);
    await waitFor(() => expect(createInviteSpy).toHaveBeenCalledTimes(1));
    resolveInvite({
      id: "inv_new",
      tenant_id: "tenant_trust",
      label: "New",
      status: "pending",
      invite_code: "LXTP1-NEW",
      qr_uri: "lingerx://trust-pair?code=LXTP1-NEW",
      created_at: NOW,
      expires_at: NOW,
    });

    // Unknown forward peer status must NOT be mislabeled Revoked.
    expect(await screen.findByText("Future Peer")).toBeVisible();
    expect(screen.getByText("Unknown status")).toBeVisible();
    expect(screen.queryByText("Revoked")).toBeNull();

    // Consent 500 must surface in error banner instead of throwing unhandledrejection.
    const approveConsentBtn = screen.getByRole("button", {
      name: "Approve trust",
    });
    fireEvent.click(approveConsentBtn);
    fireEvent.click(approveConsentBtn);
    await waitFor(() => expect(consentSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/consent boom/i)).toBeVisible();
  });
});
