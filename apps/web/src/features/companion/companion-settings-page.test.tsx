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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import virtualLanDirectZhCN from "@/i18n/locales/lingerx/virtual-lan-direct-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type {
  CompanionSnapshotSummary,
  CompanionStatus,
  CompanionSyncConflict,
  DesktopCompanionBridge,
} from "./companion-queries";
import { CompanionSettingsPage } from "./companion-settings-page";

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
      features: ["e2ee_sync", "cloud_snapshots", "hosted_garden"],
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
    gardens: [
      {
        bundle_sha256: "b".repeat(64),
        custom_domain: "notes.example.com",
        custom_domain_status: "pending",
        page_count: 12,
        public_url: "https://garden.companion.example/my-notes",
        published_at: "2026-12-10T10:00:00Z",
        slug: "my-notes",
        status: "published",
        title: "My Notes",
        updated_at: "2026-12-12T10:00:00Z",
        verification_token: "linger-verify=abc123",
      },
    ],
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
      lan_addresses: ["192.168.1.24:9090"],
      relay_url: "wss://relay.companion.example/v1/relay",
      spki_pins: ["sha256/pin1", "sha256/pin2"],
      static_public_key: "ed25519pub_1234567890abcdef1234567890",
      tailscale_addresses: ["100.88.12.34:9090"],
    },
    relay_enabled: true,
    sync_enabled: true,
    vault_id: "vault_alpha_1234567890",
    vault_unlocked: true,
    ...overrides,
  };
}

function sampleConflict(): CompanionSyncConflict {
  return {
    conflict_path: "wiki/arch.conflict-dev2.md",
    created_at: "2026-12-13T07:00:00Z",
    id: "conflict_1",
    local_commit_id: "c_local",
    local_content: "# Architecture\n\nLocal line\n",
    remote_commit_id: "c_remote",
    remote_content: "# Architecture\n\nRemote line\n",
    remote_device_id: "iphone_16",
    source_path: "wiki/arch.md",
    status: "open",
  };
}

function sampleSnapshot(): CompanionSnapshotSummary {
  return {
    commit_id: "commit_001",
    created_at: "2026-12-13T06:00:00Z",
    device_id: "dev_mac_1",
    file_count: 18,
    id: "snap_cloud_1",
    kind: "sync",
    server_seq: 41,
    source: "cloud",
    summary: "Morning checkpoint",
    total_bytes: 512_000,
  };
}

function mockCompanionServer(
  runtime: TestTeamHubRuntime,
  options: {
    conflicts?: CompanionSyncConflict[];
    phones?: Array<{
      confirmation_code: string;
      connected: boolean;
      id: string;
      last_seen_at: string;
      name: string;
      platform: "ios" | "android";
      status: "approved" | "pending";
    }>;
    snapshots?: CompanionSnapshotSummary[];
    status: CompanionStatus;
  },
) {
  let currentStatus = options.status;
  let conflicts = options.conflicts ?? [sampleConflict()];
  const snapshots = options.snapshots ?? [sampleSnapshot()];
  let phones = options.phones ?? [
    {
      confirmation_code: "123456",
      connected: true,
      id: "phone_1",
      last_seen_at: "2026-12-13T08:00:00Z",
      name: "iPhone 16 Pro",
      platform: "ios",
      status: "approved",
    },
  ];

  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/companion/status",
    () => currentStatus,
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/companion/conflicts",
    () => ({ items: conflicts }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/companion/snapshots",
    () => ({ items: snapshots }),
  );
  runtime.server.on("GET", "/v0/me/phones", () => ({ items: phones }));
  runtime.server.on("GET", "/v0/local/network-activity", () => ({
    confirm: false,
    events: [
      {
        at: Date.now(),
        boundary: "internet",
        estimated: false,
        id: "ev_relay_1",
        kind: "data",
        received: 2048,
        sent: 1024,
        source: "relay",
        state: "complete",
        target: "203.0.113.9",
      },
    ],
    pending: [],
  }));

  return {
    setConflicts(next: CompanionSyncConflict[]) {
      conflicts = next;
    },
    setPhones(next: typeof phones) {
      phones = next;
    },
    setStatus(next: CompanionStatus) {
      currentStatus = next;
    },
  };
}

function renderCompanionPage(
  runtime: TestTeamHubRuntime,
  options: { simple?: boolean } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const interfaceValue =
    options.simple !== undefined
      ? ({ simple: options.simple } as Parameters<
          typeof InterfaceContext.Provider
        >[0]["value"])
      : null;

  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext value={interfaceValue}>
          <MemoryRouter initialEntries={["/t/tenant_1/settings/companion"]}>
            <Routes>
              <Route
                element={<CompanionSettingsPage />}
                path="/t/:tenantId/settings/companion"
              />
            </Routes>
          </MemoryRouter>
        </InterfaceContext>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("CompanionSettingsPage", () => {
  it("renders all 4 Companion sections, 4-tier routing topology, free core promise, and Expert panels", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, { status: baseStatus() });

    renderCompanionPage(runtime, { simple: false });

    expect(await screen.findByTestId("companion-airgap-bar")).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "Companion" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "E2EE Sync & Vault" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Remote Access & Routing",
      }),
    ).toBeVisible();
    expect(
      screen.getByText(/Transparent 4-tier routing order:/i),
    ).toBeVisible();
    expect(screen.queryByText(/3-tier/i)).not.toBeInTheDocument();
    // Legacy server response omitting vpn_addresses and manual_virtual_net_hosts
    // hides the manual virtual LAN form gracefully.
    expect(
      screen.queryByTestId("companion-virtual-lan-container"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Hosted Public Gardens" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Plan, Quotas & Self-Hosted",
      }),
    ).toBeVisible();

    // 4-tier transparent routing topology: LAN -> Tailscale -> Virtual LAN -> E2EE Relay
    const topology = screen.getByTestId("companion-routing-topology");
    expect(within(topology).getByText("1. LAN Direct")).toBeVisible();
    expect(within(topology).getByText("192.168.1.24:9090")).toBeVisible();
    expect(within(topology).getByText("2. Tailscale Direct")).toBeVisible();
    expect(within(topology).getByText("100.88.12.34:9090")).toBeVisible();
    expect(within(topology).getByText("3. Virtual LAN Direct")).toBeVisible();
    expect(within(topology).getByText("4. E2EE Relay")).toBeVisible();

    // Permanent free commitment copy
    expect(
      screen.getByText("Local core & self-hosting are permanently free"),
    ).toBeVisible();
    expect(screen.getByText(/LAN Direct and Tailscale access/i)).toBeVisible();

    // Expert sections present & clear Air-Gap OFF status pill + Time Machine header padding
    const airgapBar = screen.getByTestId("companion-airgap-bar");
    expect(within(airgapBar).getByText("Off (outbound allowed)")).toBeVisible();
    expect(screen.getByText("Lossless sync conflicts")).toBeVisible();
    expect(screen.getByText("Cloud Time Machine")).toBeVisible();
    expect(screen.getByTestId("companion-snapshots-header")).toHaveClass(
      "px-4",
      "pt-3.5",
      "pb-4",
    );
    expect(
      screen.getByText("Custom domain & DNS TXT verification"),
    ).toBeVisible();
    expect(
      screen.getByText("Offline LGRENT1 entitlement inspector"),
    ).toBeVisible();
    expect(
      screen.getByText("Redeem voucher or install offline token"),
    ).toBeVisible();
  });

  it("converges cleanly in Simple mode with 4 restrained status cards and zero billing dialogs or Expert controls", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, { status: baseStatus() });

    renderCompanionPage(runtime, { simple: true });

    await screen.findByTestId("companion-airgap-bar");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // All 4 status sections remain visible
    expect(
      screen.getByRole("heading", { level: 2, name: "E2EE Sync & Vault" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Remote Access & Routing",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Hosted Public Gardens" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Plan, Quotas & Self-Hosted",
      }),
    ).toBeVisible();

    expect(
      screen.getByRole("button", { name: /Refresh Relay info/i }),
    ).toBeEnabled();

    // Expert-only sections stay hidden in Simple mode
    expect(screen.queryByText("Cloud Time Machine")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Custom domain & DNS TXT verification"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Offline LGRENT1 entitlement inspector"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Companion endpoint & self-hosted server"),
    ).not.toBeInTheDocument();
  });

  it("enforces Air-Gapped 0 B hard-block disabled states and env-locked protection bar", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({
        air_gapped: true,
        air_gapped_by_env: true,
        relay: {
          air_gapped: true,
          connected: false,
          enabled: false,
          lan_addresses: ["192.168.1.24:9090"],
          relay_url: "",
          spki_pins: [],
          static_public_key: "",
          tailscale_addresses: [],
        },
      }),
    });

    renderCompanionPage(runtime, { simple: false });

    await screen.findByText("Air-Gapped mode active · 0 B outbound");
    expect(screen.getByText("Active · 0 B outbound")).toBeVisible();
    expect(
      screen.getByText("Enforced by environment policy on this host."),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Toggle Air-Gapped 0 B protection" }),
    ).toBeDisabled();
    expect(screen.getByRole("switch", { name: "E2EE Sync" })).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Companion E2EE Relay" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Publish hosted Garden" }),
    ).toBeDisabled();
    // Free local static export stays enabled even when Air-Gapped!
    expect(
      screen.getByRole("button", { name: "Export local bundle (Free)" }),
    ).toBeEnabled();
  });

  it("generates 24-word Recovery Kit, saves via Desktop 0o600 IPC, and unlocks an existing vault", async () => {
    const runtime = createTestTeamHubRuntime();
    const state = mockCompanionServer(runtime, {
      status: baseStatus({ vault_id: "", vault_unlocked: false }),
    });

    const saveRecoveryKit = vi.fn().mockResolvedValue({
      filename: "lingerx-recovery-kit.txt",
      ok: true,
      path: "/Users/test/.linger/recovery-kit.txt",
      sizeBytes: 512,
    });
    const desktopMock: DesktopCompanionBridge = {
      clearVaultKey: vi.fn().mockResolvedValue({
        clearedEntitlement: false,
        clearedVaultKey: true,
        ok: true,
      }),
      getSettings: vi.fn().mockResolvedValue({
        airGapped: false,
        companionAutoSync: true,
        effectiveAutoSync: true,
        encryptionAvailable: true,
        hasCachedEntitlement: true,
        hasCachedVaultKey: true,
      }),
      hasCachedVaultKey: vi.fn().mockResolvedValue(true),
      loadVaultKey: vi.fn(),
      saveRecoveryKit,
      storeVaultKey: vi.fn(),
      updateSettings: vi.fn(),
    };
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { companion: desktopMock },
      writable: true,
    });

    const seenBodies: {
      action: string;
      mnemonic?: string;
      vault_id?: string;
    }[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/recovery-phrase",
      async ({ request }) => {
        const body = (await request.json()) as {
          action: string;
          mnemonic?: string;
          vault_id?: string;
        };
        seenBodies.push(body);
        state.setStatus(
          baseStatus({
            vault_id: body.vault_id ?? "vault_new",
            vault_unlocked: true,
          }),
        );
        return {
          mnemonic: body.action === "generate" ? TEST_MNEMONIC : undefined,
          unlocked: true,
          vault_id: body.vault_id ?? "vault_new",
          verify_tag: "vtag_1234",
        };
      },
    );

    renderCompanionPage(runtime, { simple: false });

    fireEvent.click(
      await screen.findByRole("button", { name: "Initialize E2EE Vault" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "24-word E2EE Recovery Kit",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Generate 24-word phrase" }),
    );

    const wordsList = await within(dialog).findByTestId(
      "companion-recovery-words",
    );
    expect(within(wordsList).getAllByRole("listitem")).toHaveLength(24);
    expect(within(wordsList).getByText("word1")).toBeVisible();

    // Save Recovery Kit via Desktop safeStorage/0o600 IPC
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save Recovery Kit (0o600)" }),
    );
    await waitFor(() => expect(saveRecoveryKit).toHaveBeenCalledOnce());
    expect(
      await within(dialog).findByText(
        /Saved Recovery Kit with 0o600 permissions to \/Users\/test\/\.linger\/recovery-kit\.txt/,
      ),
    ).toBeVisible();

    // Switch to unlock tab and submit 24-word phrase with optional vault_id
    fireEvent.click(
      within(dialog).getByRole("tab", { name: "Unlock existing vault" }),
    );
    fireEvent.change(within(dialog).getByLabelText("24-word recovery phrase"), {
      target: { value: TEST_MNEMONIC },
    });
    fireEvent.change(within(dialog).getByLabelText("Vault ID (optional)"), {
      target: { value: "cmpv_device_a_existing" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unlock vault" }),
    );
    expect(
      await within(dialog).findByText("E2EE Vault unlocked on this device."),
    ).toBeVisible();
    expect(seenBodies.map((b) => b.action)).toEqual(["generate", "unlock"]);
    expect(seenBodies[1]?.vault_id).toBe("cmpv_device_a_existing");
  });

  it("resolves lossless sync conflicts, rolls back snapshots with safety checkpoint, and handles sync 422", async () => {
    const runtime = createTestTeamHubRuntime();
    const state = mockCompanionServer(runtime, { status: baseStatus() });

    const resolveSpy = vi.fn(() => {
      state.setConflicts([]);
      state.setStatus(baseStatus({ open_conflict_count: 0 }));
      return { ...sampleConflict(), status: "resolved_remote" as const };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/conflicts/{conflictId}/resolve",
      resolveSpy,
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/snapshots/{snapshotId}/rollback",
      () => ({
        new_commit_id: "commit_002",
        pre_rollback_snapshot_id: "snap_safety_99",
        restored_files: 18,
        restored_snapshot_id: "snap_cloud_1",
        rolled_back_at: "2026-12-13T09:00:00Z",
      }),
    );

    runtime.server.on("POST", "/v0/tenants/{tenantId}/companion/sync", () => {
      return new Response(
        JSON.stringify({
          code: "COMPANION_SECRET_SCAN_BLOCKED",
          findings: [
            {
              column: 8,
              file: "wiki/notes.md",
              line: 5,
              masked_location: "wiki/notes.md:5:8 [redacted 32 chars]",
              rule: "github_token",
              severity: "critical",
            },
          ],
          message: "Sync blocked due to secret scan.",
        }),
        { headers: { "content-type": "application/json" }, status: 422 },
      );
    });

    renderCompanionPage(runtime, { simple: false });

    // 1. Trigger Sync -> HTTP 422 secret-scan blocked card
    fireEvent.click(await screen.findByRole("button", { name: "Sync now" }));
    expect(
      await screen.findByText("Sync blocked: potential credentials detected"),
    ).toBeVisible();
    expect(
      screen.getByText("wiki/notes.md:5:8 [redacted 32 chars]"),
    ).toBeVisible();

    // 2. Open conflict diff dialog and resolve using conflict copy
    fireEvent.click(
      await screen.findByRole("button", { name: "Compare & resolve" }),
    );
    const conflictDialog = screen.getByRole("dialog", {
      name: "Resolve lossless sync conflict",
    });
    expect(within(conflictDialog).getByText("wiki/arch.md")).toBeVisible();
    fireEvent.click(
      within(conflictDialog).getByRole("button", { name: "Use conflict copy" }),
    );
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledOnce());

    // 3. Roll back Cloud Time Machine snapshot via confirmation modal
    fireEvent.click(await screen.findByRole("button", { name: "Roll back" }));
    const rollbackDialog = screen.getByRole("dialog", {
      name: "Roll back to this snapshot?",
    });
    fireEvent.click(
      within(rollbackDialog).getByRole("button", {
        name: "Create safety snapshot & roll back",
      }),
    );
    expect(
      await screen.findByText(
        "Restored 18 files. Safety snapshot saved as snap_safety_99.",
      ),
    ).toBeVisible();
  });

  it("handles Public Garden publish/unpublish/DNS verification, paired device revoke, and entitlement voucher redemption", async () => {
    const runtime = createTestTeamHubRuntime();
    const state = mockCompanionServer(runtime, { status: baseStatus() });

    const unpublishSpy = vi.fn(() => {
      state.setStatus(baseStatus({ gardens: [] }));
      return new Response(null, { status: 204 });
    });
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/companion/gardens/{slug}",
      unpublishSpy,
    );

    const publishSpy = vi.fn(() => ({
      bundle_sha256: "c".repeat(64),
      csp_policy: "default-src 'none'",
      files: [],
      local_only: false,
      page_count: 14,
      public_url: "https://garden.companion.example/my-notes",
      published_at: "2026-12-13T10:00:00Z",
      slug: "my-notes",
      title: "My Notes",
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      publishSpy,
    );

    const domainSpy = vi.fn(() => ({
      cname_target: "gardens.companion.example",
      domain: "notes.example.com",
      slug: "my-notes",
      status: "verified" as const,
      verification_token: "linger-verify=abc123",
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/{slug}/custom-domain",
      domainSpy,
    );

    const revokePhoneSpy = vi.fn(() => {
      state.setPhones([]);
      return new Response(null, { status: 204 });
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", revokePhoneSpy);

    const redeemSpy = vi.fn(() => ({
      features: ["e2ee_sync", "hosted_garden"],
      local_features_free: true,
      plan: "companion_pro" as const,
      quotas: {
        max_devices: 10,
        max_gardens: 5,
        snapshot_retention_days: 180,
        sync_storage_bytes: 20 * 1024 ** 3,
      },
      state: "active" as const,
    }));
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/entitlement/redeem",
      redeemSpy,
    );

    renderCompanionPage(runtime, { simple: false });

    // 1. Republish hosted garden
    fireEvent.click(await screen.findByRole("button", { name: "Republish" }));
    await waitFor(() => expect(publishSpy).toHaveBeenCalledOnce());
    expect(
      await screen.findByText("Published hosted Public Garden (14 pages)."),
    ).toBeVisible();

    // 2. Verify custom domain DNS
    fireEvent.click(screen.getByRole("button", { name: "Verify DNS" }));
    await waitFor(() => expect(domainSpy).toHaveBeenCalledOnce());
    expect(await screen.findByText("gardens.companion.example")).toBeVisible();

    // 3. Two-step unpublish hosted garden
    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
    expect(unpublishSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm unpublish" }));
    await waitFor(() => expect(unpublishSpy).toHaveBeenCalledOnce());

    // 4. Two-step revoke paired phone
    fireEvent.click(
      screen.getByRole("button", {
        name: "Revoke iPhone 16 Pro · Pairing 7E99-D633",
      }),
    );
    expect(revokePhoneSpy).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Confirm revoke for iPhone 16 Pro · Pairing 7E99-D633",
      }),
    );
    await waitFor(() => expect(revokePhoneSpy).toHaveBeenCalledOnce());

    // 5. Redeem voucher code
    fireEvent.change(screen.getByLabelText("Voucher code"), {
      target: { value: "LGRX-2026-PRO1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));
    await waitFor(() => expect(redeemSpy).toHaveBeenCalledOnce());
    expect(
      await screen.findByText("Entitlement verified and saved locally."),
    ).toBeVisible();
  });

  it("survives Go null gardens, features, and phones arrays without crashing and never renders a hardcoded 15% storage bar (#1099)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      phones: null as unknown as [],
      status: baseStatus({
        entitlement: {
          ...baseStatus().entitlement,
          features: null as unknown as string[],
        },
        gardens: null as unknown as CompanionStatus["gardens"],
        open_conflict_count: 0,
      }),
    });

    const { container } = renderCompanionPage(runtime, { simple: false });

    expect(await screen.findByTestId("companion-airgap-bar")).toBeVisible();
    expect(screen.getByText("0 / 3")).toBeVisible();
    expect(screen.getByText("Local core features only")).toBeVisible();
    expect(container.querySelectorAll('[style*="15%"]')).toHaveLength(0);
  });

  it("packages and triggers a real ZIP download for free local static Public Garden export (#1099)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, { status: baseStatus() });

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) createdBlobs.push(blob);
      return "blob:local-garden-test";
    });
    URL.revokeObjectURL = vi.fn();

    const clickedDownloads: Array<{ download: string; href: string }> = [];
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function mockClick(this: HTMLAnchorElement) {
        clickedDownloads.push({
          download: this.download,
          href: this.href,
        });
      });

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      async ({ request }) => {
        const body = (await request.json()) as { local_only?: boolean };
        expect(body.local_only).toBe(true);
        return {
          bundle_sha256: "d".repeat(64),
          csp_policy: "default-src 'none'",
          files: [
            {
              content_base64: btoa("<!doctype html><h1>My Garden</h1>"),
              content_type: "text/html",
              path: "index.html",
              sha256: "1".repeat(64),
            },
            {
              content_base64: btoa("<p>Note body</p>"),
              content_type: "text/html",
              path: "pages/notes.html",
              sha256: "2".repeat(64),
            },
            {
              content_base64: btoa("ignored"),
              content_type: "text/plain",
              path: "../escape.txt",
              sha256: "3".repeat(64),
            },
          ],
          local_only: true,
          page_count: 2,
          public_url: "",
          published_at: "2026-12-13T10:00:00Z",
          slug: "my-notes",
          title: "My Notes",
        };
      },
    );

    try {
      renderCompanionPage(runtime, { simple: true });
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Export local bundle (Free)",
        }),
      );

      await waitFor(() => expect(clickedDownloads).toHaveLength(1));
      expect(clickedDownloads[0]).toEqual({
        download: "my-notes-static-bundle.zip",
        href: "blob:local-garden-test",
      });
      expect(createdBlobs).toHaveLength(1);
      expect(
        await screen.findByText(/Downloaded my-notes-static-bundle\.zip/i),
      ).toBeVisible();

      const { default: JSZip } = await import("jszip");
      const zip = await JSZip.loadAsync(await createdBlobs[0]!.arrayBuffer());
      expect(Object.keys(zip.files).sort()).toEqual([
        "index.html",
        "pages/",
        "pages/notes.html",
      ]);
      expect(await zip.file("index.html")?.async("string")).toContain(
        "My Garden",
      );
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("allows resolving open sync conflicts directly in Simple mode instead of trapping the user with a badge (#1099)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({ open_conflict_count: 1 }),
    });

    renderCompanionPage(runtime, { simple: true });

    expect(
      await screen.findByRole("button", { name: "Compare & resolve" }),
    ).toBeVisible();
    // Expert-only panels remain hidden in Simple mode.
    expect(screen.queryByText("Cloud Time Machine")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compare & resolve" }));
    expect(
      screen.getByRole("dialog", { name: "Resolve lossless sync conflict" }),
    ).toBeVisible();
  });

  it("renders Remote and Plan sections safely when status returns null relay and null entitlement (#1214)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({
        entitlement: null as unknown as CompanionStatus["entitlement"],
        relay: null as unknown as CompanionStatus["relay"],
      }),
    });

    renderCompanionPage(runtime, { simple: false });

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Remote Access & Routing",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Plan, Quotas & Self-Hosted",
      }),
    ).toBeVisible();
    expect(screen.getByTestId("companion-routing-topology")).toBeVisible();
    expect(
      screen.getByText("Offline LGRENT1 entitlement inspector"),
    ).toBeVisible();
  });

  it("does not mislabel unknown conflict status as Resolved, localizes pre_rollback kind, and locks double-click writes (#1447)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, { status: baseStatus() });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/conflicts",
      () => ({
        items: [
          {
            ...sampleConflict(),
            id: "conflict_future",
            status: "needs_manual_review" as never,
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/companion/snapshots",
      () => ({
        items: [
          {
            commit_id: "c_pre",
            created_at: "2026-12-13T08:00:00Z",
            device_id: "dev_1",
            file_count: 10,
            id: "snap_pre_1",
            kind: "pre_rollback",
            server_seq: 42,
            source: "cloud",
            summary: "Pre-release backup",
            total_bytes: 1024,
          },
        ],
      }),
    );
    let resolveSync!: (value: unknown) => void;
    const syncSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve;
        }),
    );
    runtime.server.on("POST", "/v0/tenants/{tenantId}/companion/sync", syncSpy);

    renderCompanionPage(runtime, { simple: false });

    expect(await screen.findByText("Unknown status")).toBeVisible();
    expect(screen.queryByText("Resolved")).toBeNull();
    expect(screen.getByText("Pre-rollback snapshot")).toBeVisible();
    expect(screen.queryByText("pre_rollback")).toBeNull();

    const syncBtn = screen.getByRole("button", { name: "Sync now" });
    fireEvent.click(syncBtn);
    fireEvent.click(syncBtn);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));
    resolveSync({
      conflicts_created: 0,
      reused_blobs: 0,
      synced_files: 1,
      uploaded_blobs: 1,
    });
  });

  it("splits desktop auto-sync switch from safeStorage keystore row, avoids duplicate locked status in vault description, and hides empty quota bars (#1573)", async () => {
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({
        entitlement: {
          features: ["local_core"],
          local_features_free: true,
          plan: "free",
          quotas: {
            max_devices: 0,
            max_gardens: 0,
            snapshot_retention_days: 0,
            sync_storage_bytes: 0,
          },
          state: "active",
        },
        vault_id: "cmpv_de8bc1234567890abcdef2e9461da",
        vault_unlocked: false,
      }),
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      companion: {
        clearVaultKey: vi.fn(async () => ({ ok: true })),
        getSettings: vi.fn(async () => ({
          airGapped: false,
          autoSync: false,
          effectiveAutoSync: false,
          encryptionAvailable: true,
          hasCachedVaultKey: false,
        })),
        saveRecoveryKit: vi.fn(async () => ({ ok: true, path: "/tmp/kit" })),
        setAirGapped: vi.fn(async () => ({ ok: true })),
        setAutoSync: vi.fn(async () => ({ ok: true })),
      },
    };

    try {
      const { container } = renderCompanionPage(runtime, { simple: false });

      // Desktop auto-sync has its own visible label and switch, separate from keystore status
      expect(
        await screen.findByText("Desktop background auto-sync"),
      ).toBeVisible();
      expect(screen.getByText("Desktop safeStorage keystore")).toBeVisible();
      expect(
        screen.getByRole("switch", { name: "Desktop background auto-sync" }),
      ).toBeVisible();

      // Vault locked status appears once (in the StatusPill), not duplicated in description
      expect(screen.getAllByText("Locked")).toHaveLength(1);

      // Free plan unlimited/zero quotas render zero empty progress bars
      expect(
        container.querySelectorAll("[data-quota-progress-bar]"),
      ).toHaveLength(0);
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("shows truthful unlocked vault label, gates local-only desktop auto-sync and voucher redemption, localizes errors in zh-CN, and resets stale errors on edit/tab switch (#1744)", async () => {
    await setLanguage("zh-CN");
    const m = zhCN.companion;
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({
        authenticated: false,
        configured: false,
        endpoint_url: "",
        mode: "local_only",
        open_conflict_count: 0,
        relay_enabled: false,
        sync_enabled: false,
        vault_id: "cmpv_4e26f0000000000021060baa",
        vault_unlocked: true,
      }),
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      companion: {
        clearVaultKey: vi.fn(async () => ({ ok: true })),
        getSettings: vi.fn(async () => ({
          airGapped: false,
          companionAutoSync: true,
          effectiveAutoSync: true,
          encryptionAvailable: true,
          hasCachedEntitlement: false,
          hasCachedVaultKey: true,
        })),
        saveRecoveryKit: vi.fn(async () => ({ ok: true, path: "/tmp/kit" })),
        updateSettings: vi.fn(async () => ({
          airGapped: false,
          companionAutoSync: false,
          effectiveAutoSync: false,
          encryptionAvailable: true,
          hasCachedEntitlement: false,
          hasCachedVaultKey: true,
        })),
      },
    };

    runtime.server
      .on("POST", "/v0/tenants/{tenantId}/companion/entitlement/redeem", () =>
        teamHubErrorResponse(
          400,
          "INVALID_REQUEST",
          "invalid LGRENT1 entitlement token format",
        ),
      )
      .on("PATCH", "/v0/tenants/{tenantId}/companion/config", () =>
        teamHubErrorResponse(
          400,
          "INVALID_REQUEST",
          "invalid companion configuration: endpoint_url must be a public absolute http or https URL without credentials, query, or fragment",
        ),
      )
      .on("POST", "/v0/tenants/{tenantId}/companion/recovery-phrase", () =>
        teamHubErrorResponse(
          400,
          "INVALID_REQUEST",
          "invalid companion configuration: recovery phrase contains an unknown BIP-39 word: word 1",
        ),
      );

    renderCompanionPage(runtime, { simple: false });

    // 1. Unlocked vault displays truthful Manage recovery phrase label (not Unlock with 24-word phrase).
    expect(
      await screen.findByRole("button", { name: m.syncManageVaultAction }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: m.syncUnlockVaultAction }),
    ).toBeNull();

    // 2. Desktop background auto-sync switch is disabled in local_only mode with clear hint.
    const desktopAutoSyncSwitch = await screen.findByRole("switch", {
      name: m.syncDesktopAutoSyncLabel,
    });
    expect(desktopAutoSyncSwitch).toBeDisabled();
    expect(desktopAutoSyncSwitch).not.toBeChecked();
    expect(screen.getByText(m.syncDesktopAutoSyncLocalOnlyHint)).toBeVisible();

    // 3. Voucher redemption stays disabled in local_only mode with a hint, while offline LGRENT1 remains usable.
    const voucherInput = screen.getByLabelText(m.planRedeemCodeLabel);
    fireEvent.change(voucherInput, { target: { value: "LGRX-TEST-0000" } });
    expect(
      screen.getByRole("button", { name: m.planRedeemCodeAction }),
    ).toBeDisabled();
    expect(screen.getByText(m.planRedeemCodeLocalOnlyHint)).toBeVisible();

    const tokenInput = screen.getByLabelText(m.planRedeemTokenLabel);
    fireEvent.change(tokenInput, {
      target: { value: "INVALID_TOKEN_TEST_123456" },
    });
    const installTokenButton = screen.getByRole("button", {
      name: m.planRedeemTokenAction,
    });
    expect(installTokenButton).toBeEnabled();
    fireEvent.click(installTokenButton);

    // 4. Invalid LGRENT1 error renders localized in zh-CN (no raw English) and clears when input is edited/cleared.
    expect(
      await screen.findByText(m.errorInvalidEntitlementFormat),
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent(
      /invalid LGRENT1 entitlement token format/i,
    );
    fireEvent.change(tokenInput, { target: { value: "" } });
    expect(screen.queryByText(m.errorInvalidEntitlementFormat)).toBeNull();

    // 5. Endpoint validation error renders localized in zh-CN and resets on input change.
    const endpointInput = screen.getByLabelText(m.planEndpointUrlLabel);
    fireEvent.change(endpointInput, { target: { value: "http://127.0.0.1" } });
    fireEvent.click(
      screen.getByRole("button", { name: m.planSaveConfigAction }),
    );
    expect(await screen.findByText(m.errorInvalidEndpointUrl)).toBeVisible();
    expect(document.body).not.toHaveTextContent(/endpoint_url must be/i);
    fireEvent.change(endpointInput, { target: { value: "" } });
    expect(screen.queryByText(m.errorInvalidEndpointUrl)).toBeNull();

    // 6. Recovery phrase dialog localizes unknown BIP-39 word error and resets on edit & tab switch.
    fireEvent.click(
      screen.getByRole("button", { name: m.syncManageVaultAction }),
    );
    const dialog = screen.getByRole("dialog", {
      name: m.recoveryDialogUnlockTitle,
    });
    const phraseInput = within(dialog).getByLabelText(
      m.recoveryPhraseInputLabel,
    );
    fireEvent.change(phraseInput, { target: { value: TEST_MNEMONIC } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: m.recoveryUnlockButton }),
    );
    const expectedBip39Error = m.errorMnemonicUnknownWordAt.replace(
      "{index}",
      "1",
    );
    expect(await within(dialog).findByText(expectedBip39Error)).toBeVisible();
    expect(dialog).not.toHaveTextContent(/unknown BIP-39 word/i);

    // Editing phrase input clears the error immediately.
    fireEvent.change(phraseInput, { target: { value: "" } });
    expect(within(dialog).queryByText(expectedBip39Error)).toBeNull();

    // Trigger error again, then switch tabs -> error clears on tab switch.
    fireEvent.change(phraseInput, { target: { value: TEST_MNEMONIC } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: m.recoveryUnlockButton }),
    );
    expect(await within(dialog).findByText(expectedBip39Error)).toBeVisible();
    fireEvent.click(
      within(dialog).getByRole("tab", { name: m.recoveryTabGenerate }),
    );
    fireEvent.click(
      within(dialog).getByRole("tab", { name: m.recoveryTabUnlock }),
    );
    expect(within(dialog).queryByText(expectedBip39Error)).toBeNull();
  });

  it("keeps inline cancel and confirm on the same pairing when duplicate names reorder", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const runtime = createTestTeamHubRuntime();
      const first = {
        confirmation_code: "",
        connected: false,
        id: "phone-pixel",
        last_seen_at: "2026-12-21T07:00:00Z",
        name: "Pixel 9",
        paired_at: "2026-12-20T07:00:00Z",
        platform: "android",
        status: "approved",
      } as const;
      const second = { ...first, id: "phone-iphone" };
      const state = mockCompanionServer(runtime, {
        phones: [first, second],
        status: baseStatus(),
      });
      const revoke = vi.fn(({ params }: { params: Record<string, string> }) => {
        state.setPhones(
          [first, second].filter((phone) => phone.id !== params.phoneId),
        );
      });
      runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", revoke);
      renderCompanionPage(runtime, { simple: false });
      const list = await screen.findByRole("list", {
        name: "Paired mobile devices",
      });
      const one = "Pixel 9 · Pairing E1E2-FA32";
      const two = "Pixel 9 · Pairing C7BD-9CC7";
      const button = (name: string) =>
        within(list).getByRole("button", { name });
      expect(within(list).getAllByText("Paired · offline")).toHaveLength(2);
      expect(within(list).getByText("Pairing E1E2-FA32")).toBeVisible();
      expect(within(list).getByText("Pairing C7BD-9CC7")).toBeVisible();
      for (const phone of [first, second])
        expect(list.outerHTML).not.toContain(phone.id);
      const open = button(`Revoke ${two}`);
      open.focus();
      fireEvent.click(open);
      const cancel = button(`Cancel revocation of ${two}`);
      expect(cancel).toHaveFocus();
      fireEvent.click(cancel);
      expect(button(`Revoke ${two}`)).toHaveFocus();
      fireEvent.click(open);
      state.setPhones([second, first]);
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      const rows = within(list).getAllByRole("listitem");
      expect(rows[0]).toHaveAccessibleName(two);
      expect(rows[1]).toHaveAccessibleName(one);
      expect(button(`Revoke ${one}`)).toBeVisible();
      expect(revoke).not.toHaveBeenCalled();
      fireEvent.click(button(`Confirm revoke for ${two}`));
      await waitFor(() => expect(revoke).toHaveBeenCalledOnce());
      expect(revoke.mock.calls[0]?.[0].params.phoneId).toBe(second.id);
      await waitFor(() =>
        expect(within(list).getAllByRole("listitem")).toHaveLength(1),
      );
      expect(button(`Revoke ${one}`)).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Pair via QR disabled until paired phones load and polls for pending phones automatically", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const runtime = createTestTeamHubRuntime();
      let resolveInitialPhones!: (value: {
        items: Array<{
          confirmation_code: string;
          connected: boolean;
          id: string;
          last_seen_at: string;
          name: string;
          platform: "ios" | "android";
          status: "approved" | "pending";
        }>;
      }) => void;
      let phonesList: Array<{
        confirmation_code: string;
        connected: boolean;
        id: string;
        last_seen_at: string;
        name: string;
        platform: "ios" | "android";
        status: "approved" | "pending";
      }> = [
        {
          confirmation_code: "123456",
          connected: true,
          id: "phone_existing",
          last_seen_at: "2026-12-13T08:00:00Z",
          name: "Existing iPhone",
          platform: "ios",
          status: "approved",
        },
      ];
      let firstPhonesRequest = true;

      mockCompanionServer(runtime, { status: baseStatus() });
      runtime.server.on("GET", "/v0/me/phones", () => {
        if (firstPhonesRequest) {
          firstPhonesRequest = false;
          return new Promise((resolve) => {
            resolveInitialPhones = resolve;
          });
        }
        return { items: phonesList };
      });

      renderCompanionPage(runtime, { simple: false });

      const pairButton = await screen.findByRole("button", {
        name: "Pair / Refresh QR",
      });
      expect(pairButton).toBeDisabled();

      resolveInitialPhones({ items: phonesList });
      await waitFor(() => expect(pairButton).toBeEnabled());

      phonesList = [
        ...phonesList,
        {
          confirmation_code: "507318",
          connected: false,
          id: "phone_pending_new",
          last_seen_at: "2026-12-21T01:45:00Z",
          name: "Pixel 9",
          platform: "android",
          status: "pending",
        },
      ];
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      expect(await screen.findByText("Pixel 9")).toBeVisible();
      expect(
        screen.getByRole("button", {
          name: "Approve Pixel 9 · Pairing 70DD-1BCA",
        }),
      ).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows 4-tier zh-CN remote routing subtitle without 3-tier copy and gates manual virtual LAN form on server capability", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    mockCompanionServer(runtime, {
      status: baseStatus({
        relay: {
          ...baseStatus().relay,
          vpn_addresses: ["10.126.126.2"],
          manual_virtual_net_hosts: ["10.126.126.9"],
        },
      }),
    });

    renderCompanionPage(runtime, { simple: false });

    expect(
      await screen.findByText(
        virtualLanDirectZhCN.virtualLanDirectLingerx.remoteSectionDescription,
      ),
    ).toBeVisible();
    expect(screen.queryByText(/\u4e09\u5c42/)).not.toBeInTheDocument();
    expect(screen.queryByText(/3-tier/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("companion-virtual-lan-container")).toBeVisible();
    expect(screen.getByTestId("companion-virtual-lan-input")).toHaveValue(
      "10.126.126.9",
    );
  });
});
