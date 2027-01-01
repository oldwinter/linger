import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CompanionGardenSection } from "./companion-garden-section";
import { CompanionPlanSection } from "./companion-plan-section";
import type { CompanionStatus } from "./companion-queries";
import { CompanionRecoveryDialog } from "./companion-recovery-dialog";
import { CompanionRemoteSection } from "./companion-remote-section";
import { CompanionSyncSection } from "./companion-sync-section";
import { CompanionSecretBlockedCard } from "./companion-ui";

const TEST_MNEMONIC = Array.from(
  { length: 24 },
  (_, index) => `word${String(index + 1)}`,
).join(" ");

function baseStatus(overrides: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    air_gapped: false,
    air_gapped_by_env: false,
    authenticated: true,
    configured: true,
    custom_entitlement_public_key: "",
    device_id: "dev_mac_1",
    device_name: "Studio Mac",
    endpoint_url: "https://companion.example.com",
    entitlement: {
      expires_at: "2027-06-01T00:00:00Z",
      features: [null as never, "e2ee_sync"],
      key_id: "ed25519-k1",
      local_features_free: true,
      plan: "companion_pro",
      quotas: {
        max_devices: 5,
        max_gardens: 3,
        snapshot_retention_days: 90,
        sync_storage_bytes: 10 * 1024 ** 3,
      },
      state: "active",
    },
    gardens: [null as never],
    last_head_commit_id: "commit_001",
    last_server_seq: 42,
    last_sync_error: "",
    last_synced_at: "2026-12-13T08:00:00Z",
    mode: "official",
    open_conflict_count: 1,
    relay: {
      air_gapped: false,
      connected: true,
      enabled: true,
      lan_addresses: [null as never, "192.168.1.24:9090"],
      relay_url: "wss://relay.companion.example/v1/relay",
      spki_pins: [null as never, "sha256/pin1"],
      static_public_key: "ed25519pub_1234567890abcdef1234567890",
      tailscale_addresses: [null as never],
    },
    relay_enabled: true,
    sync_enabled: true,
    vault_id: "vault_alpha_1234567890",
    vault_unlocked: true,
    ...overrides,
  };
}

describe("Companion Console [null] resilience and same-frame double-click locks (#1767 / #1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("survives [null] arrays across Garden, Plan, Sync, and Remote sections and locks Companion mutations to 1x", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const status = baseStatus();

    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: [
        null,
        {
          confirmation_code: "123456",
          connected: false,
          id: "phone-pending-1",
          name: "iPhone 16",
          status: "pending",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/local/network-activity", () => ({
      confirm: false,
      events: [null],
      pending: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/conflicts",
      () => ({
        items: [null],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/snapshots",
      () => ({
        items: [null],
      }),
    );

    let resolveSaveConfig!: (v: unknown) => void;
    const saveConfigSpy = vi.fn(
      () => new Promise((r) => (resolveSaveConfig = r)),
    );
    let resolveRefreshEnt!: (v: unknown) => void;
    const refreshEntSpy = vi.fn(
      () => new Promise((r) => (resolveRefreshEnt = r)),
    );
    let resolveRedeem!: (v: unknown) => void;
    const redeemSpy = vi.fn(() => new Promise((r) => (resolveRedeem = r)));
    let resolveApprove!: (v: unknown) => void;
    const approveSpy = vi.fn(() => new Promise((r) => (resolveApprove = r)));
    let resolveRefreshRelay!: (v: unknown) => void;
    const refreshRelaySpy = vi.fn(
      () => new Promise((r) => (resolveRefreshRelay = r)),
    );
    let resolvePublish!: (v: unknown) => void;
    const publishSpy = vi.fn(() => new Promise((r) => (resolvePublish = r)));
    let resolveUnlock!: (v: unknown) => void;
    const unlockSpy = vi.fn(() => new Promise((r) => (resolveUnlock = r)));

    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/companion/config",
      saveConfigSpy,
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/entitlement",
      refreshEntSpy,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/entitlement/redeem",
      redeemSpy,
    );
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", approveSpy);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/relay",
      refreshRelaySpy,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      publishSpy,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/recovery-phrase",
      unlockSpy,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. CompanionPlanSection: survives gardens:[null], locks save/refresh/redeem to 1x
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionPlanSection expert status={status} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const saveBtn = screen.getByRole("button", { name: /Save/i });
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveConfigSpy).toHaveBeenCalledTimes(1));
    resolveSaveConfig(status);

    const refreshEntBtn = screen.getByRole("button", {
      name: /Refresh from server/i,
    });
    fireEvent.click(refreshEntBtn);
    fireEvent.click(refreshEntBtn);
    await waitFor(() => expect(refreshEntSpy).toHaveBeenCalledTimes(1));
    resolveRefreshEnt(status.entitlement);

    const codeInput = screen.getByLabelText(/Redemption code|Voucher code/i);
    fireEvent.change(codeInput, { target: { value: "PRO-2026-XYZ" } });
    const redeemBtn = screen.getByRole("button", { name: /Redeem code/i });
    fireEvent.click(redeemBtn);
    fireEvent.click(redeemBtn);
    await waitFor(() => expect(redeemSpy).toHaveBeenCalledTimes(1));
    resolveRedeem(status.entitlement);
    cleanup();

    // 2. CompanionRemoteSection: survives events:[null], locks approve & refresh relay to 1x
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionRemoteSection expert status={status} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const approveBtn = await screen.findByRole("button", { name: /Approve/i });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1));
    resolveApprove({ id: "phone-pending-1", status: "approved" });

    const refreshRelayBtn = screen.getByRole("button", {
      name: /Refresh Relay info/i,
    });
    fireEvent.click(refreshRelayBtn);
    fireEvent.click(refreshRelayBtn);
    await waitFor(() => expect(refreshRelaySpy).toHaveBeenCalledTimes(1));
    resolveRefreshRelay(status.relay);
    cleanup();

    // 3. CompanionGardenSection: survives gardens:[null], locks hosted publish to 1x
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionGardenSection expert status={status} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const publishBtn = screen.getByRole("button", {
      name: /Publish hosted Garden/i,
    });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);
    await waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    resolvePublish({
      blocked: false,
      garden: { local_only: false, page_count: 1, slug: "my-garden" },
    });
    cleanup();

    // 4. CompanionSyncSection: survives conflicts.items:[null] and snapshots.items:[null]
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionSyncSection expert status={status} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("companion-snapshots-header"),
      ).toBeInTheDocument(),
    );
    cleanup();

    // 5. CompanionRecoveryDialog: locks Unlock vault to 1x
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionRecoveryDialog
            initialMode="unlock"
            onClose={vi.fn()}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const phraseInput = screen.getByRole("textbox", {
      name: /Recovery phrase/i,
    });
    fireEvent.change(phraseInput, { target: { value: TEST_MNEMONIC } });
    const unlockBtn = screen.getByRole("button", { name: /Unlock vault/i });
    fireEvent.click(unlockBtn);
    fireEvent.click(unlockBtn);
    await waitFor(() => expect(unlockSpy).toHaveBeenCalledTimes(1));
    resolveUnlock({ vault_id: "vault_1" });
  });

  it("blocks unsafe/object public_url values, guards malformed garden fields, and keeps valid https gardens clickable (#3496)", () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const status = baseStatus({
      gardens: [
        null as never,
        { slug: { nested: 1 } } as never,
        {
          bundle_sha256: { nested: 1 } as never,
          custom_domain: "",
          custom_domain_status: "none",
          page_count: Number.NaN,
          public_url: "data:text/html,<script>alert(1)</script>",
          published_at: "2026-12-30T09:00:00Z",
          slug: "unsafe-data-garden",
          status: "published",
          title: "Unsafe Data Garden",
          updated_at: "2026-12-30T09:00:00Z",
          verification_token: "",
        },
        {
          bundle_sha256: "",
          custom_domain: "",
          custom_domain_status: "none",
          page_count: 1,
          public_url: { nested: 1 } as never,
          published_at: "2026-12-30T09:00:00Z",
          slug: "object-url-garden",
          status: "published",
          title: { nested: 2 } as never,
          updated_at: "2026-12-30T09:00:00Z",
          verification_token: "",
        },
        {
          bundle_sha256: "c".repeat(64),
          custom_domain: "",
          custom_domain_status: "none",
          page_count: 3,
          public_url: "https://garden.lingerx.example/g/ok",
          published_at: "2026-12-30T10:00:00Z",
          slug: "safe-garden",
          status: "published",
          title: "Safe Garden",
          updated_at: "2026-12-30T10:00:00Z",
          verification_token: "",
        },
      ],
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CompanionGardenSection expert status={status} tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const anchors = [...container.querySelectorAll("a[href]")];
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.getAttribute("href")).toBe(
      "https://garden.lingerx.example/g/ok",
    );
    expect(
      screen.getAllByTestId("companion-garden-unsafe-url-notice"),
    ).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Copy URL" })).toHaveLength(1);
    expect(screen.getByText("object-url-garden")).toBeVisible();
    expect(container.textContent).not.toContain("data:text/html");
  });

  it("renders CompanionSecretBlockedCard safely when findings contain null or non-string fields (#3496)", () => {
    render(
      <CompanionSecretBlockedCard
        blocked={{
          code: "GARDEN_SECRET_SCAN_BLOCKED",
          findings: [
            null as never,
            {
              column: Number.NaN,
              file: { nested: 1 } as never,
              line: -1,
              masked_location: 777 as never,
              rule: 999 as never,
              severity: 888 as never,
            },
            {
              column: 0,
              file: "",
              line: 0,
              masked_location: { nested: 2 } as never,
              rule: { nested: 3 } as never,
              severity: null as never,
            },
          ],
          message: "Blocked",
        }}
        summary="Secret scanner blocked publishing."
        title="Publish blocked"
      />,
    );

    expect(screen.getByText("Publish blocked")).toBeVisible();
    expect(screen.getByText("777")).toBeVisible();
    expect(screen.getByText(/888 \u00b7 999/)).toBeVisible();
    expect(screen.getByText("redacted")).toBeVisible();
    expect(screen.getByText(/high \u00b7 unknown_rule/)).toBeVisible();
  });
});
