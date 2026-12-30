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
  resetLanguageForTest();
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
  peer = makePeer(),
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
        peer,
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
  it("wraps long contact and group names and truncates the selected peer within its column", async () => {
    const runtime = createTestTeamHubRuntime();
    const name = "UnbreakablePeerDisplayName".repeat(5).slice(0, 120);
    seedTrustEndpoints(runtime, makeStatus(), makePeer({ display_name: name }));
    renderTrustPage(runtime);

    const contact = await screen.findByText(name);
    expect(contact).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
    expect(contact.closest("section")?.parentElement).toHaveClass("min-w-0");

    fireEvent.click(screen.getByRole("tab", { name: "Approvals & A2A" }));
    const peer = await screen.findByRole("combobox", {
      name: "Trusted contact",
    });
    expect(peer.parentElement).toHaveClass("min-w-0");
    expect(peer).toHaveClass("min-w-0", "w-full", "max-w-full");
    expect(screen.getByText(name, { exact: false })).toHaveClass(
      "min-w-0",
      "truncate",
    );

    fireEvent.click(screen.getByRole("tab", { name: "Isolated Groups" }));
    const member = await screen.findByText(name);
    expect(member.closest("label")).toHaveClass("min-w-0", "max-w-full");
    expect(member).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
  });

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
    const syncSpy = vi.fn(() => ({
      claimed_invites: 0,
      received_envelopes: 0,
    }));
    seedTrustEndpoints(runtime, makeStatus({ air_gapped: true }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/sync",
      syncSpy,
    );

    renderTrustPage(runtime);

    expect(
      await screen.findByText(/Air-Gapped Mode or organization relay lock/i),
    ).toBeVisible();
    const airGapBanner = document.querySelector(
      '[data-trust-airgap-banner="true"]',
    );
    expect(airGapBanner).toHaveClass(
      "[--app-card-info-text:var(--composer-send-queue-foreground)]",
    );
    const badge = screen
      .getByText("Air-Gapped · 0 B egress")
      .closest(".town-badge");
    expect(badge).toHaveClass("town-badge-warning");
    expect(screen.queryByText("E2EE Relay Ready")).toBeNull();
    expect(screen.queryByText("Local-only · No relay")).toBeNull();
    expect(
      screen.queryByText("Companion Connected · Sync Available"),
    ).toBeNull();
    expect(screen.queryByText("Companion Sign-in Required")).toBeNull();
    expect(
      screen.queryByText("Configure a Companion relay to sync"),
    ).toBeNull();
    expect(screen.queryByText("Sign in to Companion to sync")).toBeNull();

    const syncButton = screen.getByRole("button", { name: "Sync relay" });
    expect(syncButton).toBeDisabled();
    fireEvent.click(syncButton);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it("keeps Air-Gapped badge and disables sync regardless of companion_configured or relay_url (en and zh-CN)", async () => {
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(
      runtime,
      makeStatus({
        air_gapped: true,
        companion_configured: false,
        relay_url: "",
      }),
    );

    renderTrustPage(runtime);

    expect(await screen.findByText("Air-Gapped · 0 B egress")).toBeVisible();
    expect(screen.queryByText("Local-only · No relay")).toBeNull();
    expect(screen.queryByText("E2EE Relay Ready")).toBeNull();
    expect(
      screen.queryByText("Companion Connected · Sync Available"),
    ).toBeNull();
    expect(screen.queryByText("Companion Sign-in Required")).toBeNull();
    expect(screen.getByRole("button", { name: "Sync relay" })).toBeDisabled();

    cleanup();
    await setLanguage("zh-CN");

    renderTrustPage(runtime);
    expect(
      await screen.findByText(
        "\u98de\u884c\u6a21\u5f0f \u00b7 0 B \u5916\u53d1",
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "\u4ec5\u672c\u5730 \u00b7 \u672a\u914d\u7f6e\u4e2d\u7ee7",
      ),
    ).toBeNull();
    expect(screen.queryByText("E2EE \u4e2d\u7ee7\u5c31\u7eea")).toBeNull();
    expect(
      screen.getByRole("button", { name: "\u540c\u6b65\u4e2d\u7ee7" }),
    ).toBeDisabled();
  });

  it.each([
    { label: "empty relay_url", relayUrl: "" },
    { label: "whitespace-only relay_url", relayUrl: "   " },
  ])(
    "shows neutral local-only badge and disables sync with hint when not air-gapped, companion is not configured, and $label (en)",
    async ({ relayUrl }) => {
      const runtime = createTestTeamHubRuntime();
      const syncSpy = vi.fn(() => ({
        claimed_invites: 0,
        received_envelopes: 0,
      }));
      seedTrustEndpoints(
        runtime,
        makeStatus({
          air_gapped: false,
          companion_configured: false,
          relay_url: relayUrl,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/sync",
        syncSpy,
      );

      renderTrustPage(runtime);

      const badgeLabel = await screen.findByText("Local-only · No relay");
      expect(badgeLabel).toBeVisible();
      expect(badgeLabel.closest(".town-badge")).toHaveClass(
        "town-badge-neutral",
      );
      expect(screen.queryByText("E2EE Relay Ready")).toBeNull();
      expect(
        screen.queryByText("Companion Connected · Sync Available"),
      ).toBeNull();
      expect(screen.queryByText("Companion Sign-in Required")).toBeNull();
      const summaryEl = screen.getByText("Local-only / offline handoff");
      expect(summaryEl).toBeVisible();
      expect(summaryEl).toHaveAttribute(
        "title",
        "Local-only / offline handoff",
      );
      expect(summaryEl).toHaveClass("[overflow-wrap:anywhere]");
      expect(summaryEl).not.toHaveClass("truncate");

      const syncButton = screen.getByRole("button", { name: "Sync relay" });
      expect(syncButton).toBeDisabled();
      expect(syncButton).toHaveAttribute(
        "title",
        "Configure a Companion relay to sync",
      );
      expect(syncButton).toHaveAccessibleDescription(
        "Configure a Companion relay to sync",
      );
      expect(
        screen.getByText("Configure a Companion relay to sync"),
      ).toBeVisible();

      fireEvent.click(syncButton);
      expect(syncSpy).not.toHaveBeenCalled();
      expect(screen.queryByText(/Synced 0 claimed invites/i)).toBeNull();
    },
  );

  it.each([
    { label: "empty relay_url", relayUrl: "" },
    { label: "whitespace-only relay_url", relayUrl: "   " },
  ])(
    "shows localized local-only badge and disables sync with hint when not air-gapped, companion is not configured, and $label (zh-CN)",
    async ({ relayUrl }) => {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      const syncSpy = vi.fn(() => ({
        claimed_invites: 0,
        received_envelopes: 0,
      }));
      seedTrustEndpoints(
        runtime,
        makeStatus({
          air_gapped: false,
          companion_configured: false,
          relay_url: relayUrl,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/sync",
        syncSpy,
      );

      renderTrustPage(runtime);

      const localOnlyText =
        "\u4ec5\u672c\u5730 \u00b7 \u672a\u914d\u7f6e\u4e2d\u7ee7";
      const hintText =
        "\u914d\u7f6e Companion \u4e2d\u7ee7\u540e\u53ef\u540c\u6b65";

      const badgeLabel = await screen.findByText(localOnlyText);
      expect(badgeLabel).toBeVisible();
      expect(badgeLabel.closest(".town-badge")).toHaveClass(
        "town-badge-neutral",
      );
      expect(screen.queryByText("E2EE \u4e2d\u7ee7\u5c31\u7eea")).toBeNull();
      const zhSummaryEl = screen.getByText(
        "\u4ec5\u672c\u5730 / \u79bb\u7ebf\u4ea4\u63a5",
      );
      expect(zhSummaryEl).toBeVisible();
      expect(zhSummaryEl).toHaveAttribute(
        "title",
        "\u4ec5\u672c\u5730 / \u79bb\u7ebf\u4ea4\u63a5",
      );
      expect(zhSummaryEl).toHaveClass("[overflow-wrap:anywhere]");
      expect(zhSummaryEl).not.toHaveClass("truncate");

      const syncButton = screen.getByRole("button", {
        name: "\u540c\u6b65\u4e2d\u7ee7",
      });
      expect(syncButton).toBeDisabled();
      expect(syncButton).toHaveAttribute("title", hintText);
      expect(syncButton).toHaveAccessibleDescription(hintText);
      expect(screen.getByText(hintText)).toBeVisible();

      fireEvent.click(syncButton);
      expect(syncSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "empty relay_url", relayUrl: "" },
    { label: "whitespace-only relay_url", relayUrl: "   " },
  ])(
    "keeps sync enabled and shows companion-connected badge when companion_configured is true even with $label (en and zh-CN)",
    async ({ relayUrl }) => {
      const runtime = createTestTeamHubRuntime();
      const syncSpy = vi.fn(() => ({
        claimed_invites: 1,
        received_envelopes: 0,
      }));
      seedTrustEndpoints(
        runtime,
        makeStatus({
          air_gapped: false,
          companion_configured: true,
          relay_url: relayUrl,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/sync",
        syncSpy,
      );

      renderTrustPage(runtime);

      const connectedBadge = await screen.findByText(
        "Companion Connected · Sync Available",
      );
      expect(connectedBadge).toBeVisible();
      expect(connectedBadge.closest(".town-badge")).toHaveClass(
        "town-badge-info",
      );
      expect(screen.queryByText("Local-only · No relay")).toBeNull();
      expect(screen.queryByText("E2EE Relay Ready")).toBeNull();
      expect(
        screen.queryByText("Configure a Companion relay to sync"),
      ).toBeNull();
      expect(screen.queryByText("Sign in to Companion to sync")).toBeNull();
      const awaitingSyncEl = screen.getByText(
        "Companion connected · sync relay URL",
      );
      expect(awaitingSyncEl).toBeVisible();
      expect(awaitingSyncEl).toHaveAttribute(
        "title",
        "Companion connected · sync relay URL",
      );
      expect(awaitingSyncEl).toHaveClass("[overflow-wrap:anywhere]");
      expect(awaitingSyncEl).not.toHaveClass("truncate");
      expect(awaitingSyncEl).not.toHaveClass("font-mono");
      expect(screen.queryByText("Local-only / offline handoff")).toBeNull();

      const syncButton = screen.getByRole("button", { name: "Sync relay" });
      expect(syncButton).toBeEnabled();
      expect(syncButton).not.toHaveAttribute("aria-describedby");
      fireEvent.click(syncButton);
      await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
      expect(
        await screen.findByText(
          "Synced 1 claimed invites and 0 encrypted envelopes.",
        ),
      ).toBeVisible();

      cleanup();
      await setLanguage("zh-CN");

      renderTrustPage(runtime);
      const zhConnectedBadge = await screen.findByText(
        "Companion \u5df2\u8fde\u63a5 \u00b7 \u5f85\u540c\u6b65\u4e2d\u7ee7",
      );
      expect(zhConnectedBadge).toBeVisible();
      expect(zhConnectedBadge.closest(".town-badge")).toHaveClass(
        "town-badge-info",
      );
      expect(
        screen.queryByText(
          "\u4ec5\u672c\u5730 \u00b7 \u672a\u914d\u7f6e\u4e2d\u7ee7",
        ),
      ).toBeNull();
      expect(screen.queryByText("E2EE \u4e2d\u7ee7\u5c31\u7eea")).toBeNull();
      const zhAwaitingSyncText =
        "\u5df2\u8fde\u63a5 Companion\uff0c\u7b49\u5f85\u540c\u6b65\u4e2d\u7ee7\u5730\u5740";
      const zhAwaitingSyncEl = screen.getByText(zhAwaitingSyncText);
      expect(zhAwaitingSyncEl).toBeVisible();
      expect(zhAwaitingSyncEl).toHaveAttribute("title", zhAwaitingSyncText);
      expect(zhAwaitingSyncEl).toHaveClass("[overflow-wrap:anywhere]");
      expect(zhAwaitingSyncEl).not.toHaveClass("truncate");
      expect(zhAwaitingSyncEl).not.toHaveClass("font-mono");
      expect(
        screen.queryByText("\u4ec5\u672c\u5730 / \u79bb\u7ebf\u4ea4\u63a5"),
      ).toBeNull();

      const zhSyncButton = screen.getByRole("button", {
        name: "\u540c\u6b65\u4e2d\u7ee7",
      });
      expect(zhSyncButton).toBeEnabled();
      expect(zhSyncButton).not.toHaveAttribute("aria-describedby");
      fireEvent.click(zhSyncButton);
      await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(2));
    },
  );

  it.each([
    { label: "companion_configured=false", companionConfigured: false },
    {
      label: "legacy omitted companion_configured",
      companionConfigured: undefined,
    },
  ])(
    "shows sign-in required badge and blocks sync when relay_url is discovered but $label (en and zh-CN)",
    async ({ companionConfigured }) => {
      const runtime = createTestTeamHubRuntime();
      const syncSpy = vi.fn(() => ({
        claimed_invites: 0,
        received_envelopes: 0,
      }));
      seedTrustEndpoints(
        runtime,
        makeStatus({
          air_gapped: false,
          companion_configured: companionConfigured as boolean,
          relay_url: "wss://relay.example",
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/trust-network/sync",
        syncSpy,
      );

      renderTrustPage(runtime);

      const signInBadge = await screen.findByText("Companion Sign-in Required");
      expect(signInBadge).toBeVisible();
      expect(signInBadge.closest(".town-badge")).toHaveClass(
        "town-badge-neutral",
      );
      expect(screen.queryByText("E2EE Relay Ready")).toBeNull();
      expect(screen.queryByText("Local-only · No relay")).toBeNull();
      expect(
        screen.queryByText("Companion Connected · Sync Available"),
      ).toBeNull();

      const syncButton = screen.getByRole("button", { name: "Sync relay" });
      expect(syncButton).toBeDisabled();
      expect(syncButton).toHaveAttribute(
        "title",
        "Sign in to Companion to sync",
      );
      expect(syncButton).toHaveAccessibleDescription(
        "Sign in to Companion to sync",
      );
      expect(screen.getByText("Sign in to Companion to sync")).toBeVisible();

      fireEvent.click(syncButton);
      expect(syncSpy).not.toHaveBeenCalled();

      cleanup();
      await setLanguage("zh-CN");

      renderTrustPage(runtime);
      const zhBadgeText = "\u672a\u767b\u5f55 Companion";
      const zhHintText = "\u767b\u5f55 Companion \u540e\u53ef\u540c\u6b65";

      const zhSignInBadge = await screen.findByText(zhBadgeText);
      expect(zhSignInBadge).toBeVisible();
      expect(zhSignInBadge.closest(".town-badge")).toHaveClass(
        "town-badge-neutral",
      );
      expect(screen.queryByText("E2EE \u4e2d\u7ee7\u5c31\u7eea")).toBeNull();
      expect(
        screen.queryByText(
          "\u4ec5\u672c\u5730 \u00b7 \u672a\u914d\u7f6e\u4e2d\u7ee7",
        ),
      ).toBeNull();

      const zhSyncButton = screen.getByRole("button", {
        name: "\u540c\u6b65\u4e2d\u7ee7",
      });
      expect(zhSyncButton).toBeDisabled();
      expect(zhSyncButton).toHaveAttribute("title", zhHintText);
      expect(zhSyncButton).toHaveAccessibleDescription(zhHintText);
      expect(screen.getByText(zhHintText)).toBeVisible();

      fireEvent.click(zhSyncButton);
      expect(syncSpy).not.toHaveBeenCalled();
    },
  );

  it("keeps E2EE Relay Ready badge and working sync button when both companion_configured and relay_url are present (en and zh-CN)", async () => {
    const runtime = createTestTeamHubRuntime();
    const syncSpy = vi.fn(() => ({
      claimed_invites: 2,
      received_envelopes: 3,
    }));
    seedTrustEndpoints(runtime, makeStatus());
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/trust-network/sync",
      syncSpy,
    );

    renderTrustPage(runtime);

    const readyBadge = await screen.findByText("E2EE Relay Ready");
    expect(readyBadge).toBeVisible();
    expect(readyBadge.closest(".town-badge")).toHaveClass("town-badge-success");
    expect(screen.queryByText("Local-only · No relay")).toBeNull();
    expect(
      screen.queryByText("Companion Connected · Sync Available"),
    ).toBeNull();
    expect(screen.queryByText("Companion Sign-in Required")).toBeNull();
    expect(
      screen.queryByText("Configure a Companion relay to sync"),
    ).toBeNull();
    expect(screen.queryByText("Sign in to Companion to sync")).toBeNull();

    const syncButton = screen.getByRole("button", { name: "Sync relay" });
    expect(syncButton).toBeEnabled();
    expect(syncButton).not.toHaveAttribute("aria-describedby");
    fireEvent.click(syncButton);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "Synced 2 claimed invites and 3 encrypted envelopes.",
      ),
    ).toBeVisible();

    cleanup();
    await setLanguage("zh-CN");

    renderTrustPage(runtime);
    const zhReadyBadge = await screen.findByText(
      "E2EE \u4e2d\u7ee7\u5c31\u7eea",
    );
    expect(zhReadyBadge).toBeVisible();
    expect(zhReadyBadge.closest(".town-badge")).toHaveClass(
      "town-badge-success",
    );
    const zhSyncButton = screen.getByRole("button", {
      name: "\u540c\u6b65\u4e2d\u7ee7",
    });
    expect(zhSyncButton).toBeEnabled();
    fireEvent.click(zhSyncButton);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(2));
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

  it("wraps configured Blind Relay URLs without truncation and shows local-only copy when air-gapped (#3065)", async () => {
    const configuredRelayUrl = "wss://relay.example.invalid/v1/connect";
    const runtime = createTestTeamHubRuntime();
    seedTrustEndpoints(
      runtime,
      makeStatus({
        air_gapped: false,
        companion_configured: true,
        relay_url: configuredRelayUrl,
      }),
    );

    renderTrustPage(runtime);
    const urlEl = await screen.findByText(configuredRelayUrl);
    expect(urlEl).toBeVisible();
    expect(urlEl).toHaveAttribute("title", configuredRelayUrl);
    expect(urlEl).toHaveClass("font-mono", "[overflow-wrap:anywhere]");
    expect(urlEl).not.toHaveClass("truncate");

    cleanup();
    await setLanguage("zh-CN");
    renderTrustPage(runtime);
    const zhUrlEl = await screen.findByText(configuredRelayUrl);
    expect(zhUrlEl).toBeVisible();
    expect(zhUrlEl).toHaveAttribute("title", configuredRelayUrl);
    expect(zhUrlEl).toHaveClass("font-mono", "[overflow-wrap:anywhere]");
    expect(zhUrlEl).not.toHaveClass("truncate");

    // Air-gapped with companion_configured=true and empty relay_url must show local-only copy, not awaiting-sync.
    cleanup();
    resetLanguageForTest();
    const airGappedRuntime = createTestTeamHubRuntime();
    seedTrustEndpoints(
      airGappedRuntime,
      makeStatus({
        air_gapped: true,
        companion_configured: true,
        relay_url: "",
      }),
    );

    renderTrustPage(airGappedRuntime);
    const enLocalEl = await screen.findByText("Local-only / offline handoff");
    expect(enLocalEl).toBeVisible();
    expect(enLocalEl).toHaveAttribute("title", "Local-only / offline handoff");
    expect(enLocalEl).toHaveClass("[overflow-wrap:anywhere]");
    expect(enLocalEl).not.toHaveClass("truncate");
    expect(
      screen.queryByText("Companion connected · sync relay URL"),
    ).toBeNull();

    cleanup();
    await setLanguage("zh-CN");
    renderTrustPage(airGappedRuntime);
    const zhLocalText = "\u4ec5\u672c\u5730 / \u79bb\u7ebf\u4ea4\u63a5";
    const zhLocalEl = await screen.findByText(zhLocalText);
    expect(zhLocalEl).toBeVisible();
    expect(zhLocalEl).toHaveAttribute("title", zhLocalText);
    expect(zhLocalEl).toHaveClass("[overflow-wrap:anywhere]");
    expect(zhLocalEl).not.toHaveClass("truncate");
    expect(
      screen.queryByText(
        "\u5df2\u8fde\u63a5 Companion\uff0c\u7b49\u5f85\u540c\u6b65\u4e2d\u7ee7\u5730\u5740",
      ),
    ).toBeNull();
  });
});
