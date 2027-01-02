import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CompanionGardenSection } from "./companion-garden-section";
import {
  CompanionPayloadError,
  normalizeCompanionSyncResponse,
  normalizeConflictList,
  normalizePublishCompanionGardenResponse,
} from "./companion-payload-normalize";
import {
  companionConflictsQueryOptions,
  type CompanionStatus,
} from "./companion-queries";
import { CompanionRecoveryDialog } from "./companion-recovery-dialog";
import { CompanionRemoteSection } from "./companion-remote-section";
import { CompanionSettingsPage } from "./companion-settings-page";
import { CompanionSyncSection } from "./companion-sync-section";

function status(overrides: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    air_gapped: false,
    air_gapped_by_env: false,
    authenticated: true,
    configured: true,
    custom_entitlement_public_key: "",
    device_id: "dev_1",
    device_name: "Studio",
    endpoint_url: "https://companion.example.com",
    gardens: [
      {
        bundle_sha256: "abc",
        custom_domain: "",
        custom_domain_status: "none",
        page_count: 1,
        public_url: "https://garden.example/notes",
        published_at: "2026-12-13T08:00:00Z",
        slug: "notes",
        status: "published",
        title: "Notes",
        updated_at: "2026-12-13T08:00:00Z",
        verification_token: "tok",
      },
    ],
    last_head_commit_id: "commit_001",
    last_server_seq: 1,
    last_sync_error: "",
    last_synced_at: "2026-12-13T08:00:00Z",
    mode: "official",
    open_conflict_count: 1,
    relay: {
      air_gapped: false,
      connected: true,
      enabled: true,
      lan_addresses: [],
      relay_url: { bad: 1 } as unknown as string,
      spki_pins: [],
      static_public_key: "pin",
      tailscale_addresses: [],
    },
    relay_enabled: true,
    sync_enabled: true,
    vault_id: "vault_1",
    vault_unlocked: true,
    ...overrides,
  } as CompanionStatus;
}

function mount(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  node: ReactNode,
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            mutations: { retry: false },
            queries: { retry: false },
          },
        })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>{node}</TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("companion malformed payloads (#3530)", () => {
  it("shows a sanitized inline error when custom-domain returns null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/{slug}/custom-domain",
      () => null,
    );
    mount(
      runtime,
      <CompanionGardenSection
        expert
        status={status()}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    fireEvent.change(screen.getByLabelText("Custom domain"), {
      target: { value: "notes.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Bind domain" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/TypeError|Cannot read properties/i);
    expect(screen.getByRole("button", { name: "Bind domain" })).toBeEnabled();
  });

  it("renders object conflict paths, object snapshot summaries, and a null rollback", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/companion/conflicts", () => ({
        items: [
          null,
          {
            conflict_path: { bad: 1 },
            created_at: "2026-12-13T08:00:00Z",
            id: "c1",
            source_path: { bad: 1 },
            status: "open",
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/companion/snapshots", () => ({
        items: {},
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/companion/snapshots/{snapshotId}/rollback",
        () => null,
      );
    mount(
      runtime,
      <CompanionSyncSection
        expert
        status={status()}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    expect(await screen.findByText("Lossless sync conflicts")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
    expect(screen.queryByText("c1")).toBeNull();
  });

  it("renders a remote relay object URL and a null phone without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: [null, { id: "p1", name: { bad: 1 }, platform: { bad: 1 } }],
    }));
    runtime.server.on("GET", "/v0/local/network-activity", () => ({
      events: [],
      pending: [],
    }));
    mount(
      runtime,
      <CompanionRemoteSection
        expert
        status={status()}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    expect(await screen.findByText("Paired mobile devices")).toBeTruthy();
    expect(document.body.textContent).not.toContain("[object Object]");
    expect(document.body.textContent).not.toMatch(/TypeError/i);
  });

  it("shows a sanitized error when recovery generation returns null or an object mnemonic", async () => {
    const runtime = createTestTeamHubRuntime();
    let calls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/recovery-phrase",
      () => {
        calls += 1;
        if (calls === 1) return null;
        return { mnemonic: { bad: 1 }, vault_id: "vault_1" };
      },
    );
    mount(
      runtime,
      <CompanionRecoveryDialog
        initialMode="generate"
        onClose={() => undefined}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Generate 24-word phrase" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/TypeError|trim is not a function/i);

    fireEvent.click(
      screen.getByRole("button", { name: "Generate 24-word phrase" }),
    );
    await waitFor(() => expect(calls).toBe(2));
    expect(document.body.textContent).not.toMatch(
      /TypeError|trim is not a function|\[object Object\]/i,
    );
  });

  it("normalizes conflict content objects and opens Compare & resolve diff dialog cleanly", async () => {
    const normalized = normalizeConflictList([
      null,
      {
        conflict_path: { bad: 3 },
        created_at: "2026-12-13T08:00:00Z",
        id: "c-diff",
        local_content: { bad: 1 },
        remote_content: { bad: 2 },
        remote_device_id: { bad: 5 },
        source_path: { bad: 4 },
        status: "open",
      },
    ]);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.local_content).toBe("");
    expect(normalized[0]?.remote_content).toBe("");

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/companion/conflicts", () => ({
        items: [
          {
            conflict_path: { bad: 3 },
            created_at: "2026-12-13T08:00:00Z",
            id: "c-diff",
            local_content: { bad: 1 },
            remote_content: { bad: 2 },
            remote_device_id: { bad: 5 },
            source_path: { bad: 4 },
            status: "open",
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/companion/snapshots", () => ({
        items: [],
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fetched = await queryClient.fetchQuery(
      companionConflictsQueryOptions(runtime.client, tenantId, "open"),
    );
    expect(fetched.items[0]?.local_content).toBe("");
    expect(fetched.items[0]?.remote_content).toBe("");

    mount(
      runtime,
      <CompanionSyncSection expert status={status()} tenantId={tenantId} />,
    );

    const compareButton = await screen.findByRole("button", {
      name: /Compare & resolve/i,
    });
    fireEvent.click(compareButton);

    expect(
      await screen.findByRole("heading", {
        name: /Resolve lossless sync conflict/i,
      }),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(
      /TypeError|replace is not a function|\[object Object\]/i,
    );
  });

  it("handles prototype-key garden slugs (toString, constructor, __proto__) without crashing (#3688 P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/{slug}/custom-domain",
      ({ params }) => ({
        cname_target: "cname.garden.example",
        domain: "proto.example.com",
        slug: params.slug ?? "toString",
        status: "pending",
        verification_token: "verify-tok",
      }),
    );
    const protoStatus = status({
      gardens: ["toString", "constructor", "__proto__"].map((slug) => ({
        bundle_sha256: "abc",
        custom_domain: "",
        custom_domain_status: "none",
        page_count: 1,
        public_url: `https://garden.example/${slug}`,
        published_at: "2026-12-13T08:00:00Z",
        slug,
        status: "published",
        title: `Garden ${slug}`,
        updated_at: "2026-12-13T08:00:00Z",
        verification_token: "",
      })),
    });

    mount(
      runtime,
      <CompanionGardenSection
        expert
        status={protoStatus}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    expect(screen.getByTestId("garden-custom-domain-toString")).toBeTruthy();
    expect(screen.getByTestId("garden-custom-domain-constructor")).toBeTruthy();
    expect(screen.getByTestId("garden-custom-domain-__proto__")).toBeTruthy();

    const inputs = screen.getAllByLabelText("Custom domain");
    expect((inputs[0] as HTMLInputElement).value).toBe("");
    fireEvent.change(inputs[0]!, { target: { value: "proto.example.com" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Bind domain" })[0]!);
    expect(await screen.findByText("verify-tok")).toBeTruthy();
  });

  it("normalizes /companion/status, /local/network-activity, /sync, and /gardens/publish without crashes or [object Object] (#3688 P1-5)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const brokenObj = { toString: null };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/companion/status", () => ({
        air_gapped: false,
        air_gapped_by_env: false,
        authenticated: true,
        configured: true,
        custom_entitlement_public_key: brokenObj,
        device_id: "dev_1",
        device_name: brokenObj,
        endpoint_url: brokenObj,
        entitlement: {
          expires_at: brokenObj,
          features: ["sync", brokenObj],
          grace_until: brokenObj,
          key_id: brokenObj,
          local_features_free: true,
          plan: "companion_pro",
          quotas: {
            max_devices: brokenObj,
            max_gardens: 5,
            snapshot_retention_days: 30,
            sync_storage_bytes: 1024,
          },
          state: "active",
        },
        gardens: [
          {
            bundle_sha256: "abc",
            custom_domain: "",
            custom_domain_status: "none",
            page_count: 2,
            public_url: "https://garden.example/toString",
            published_at: "2026-12-13T08:00:00Z",
            slug: "toString",
            status: "published",
            title: "Proto Garden",
            updated_at: "2026-12-13T08:00:00Z",
            verification_token: "",
          },
        ],
        last_head_commit_id: "c1",
        last_server_seq: 1,
        last_sync_error: "",
        last_synced_at: brokenObj,
        mode: "official",
        open_conflict_count: brokenObj,
        relay: {
          air_gapped: false,
          connected: true,
          enabled: true,
          lan_addresses: [],
          relay_url: brokenObj,
          spki_pins: [],
          static_public_key: "pin",
          tailscale_addresses: [],
        },
        relay_enabled: true,
        sync_enabled: true,
        vault_id: "vault_1",
        vault_unlocked: true,
      }))
      .on("GET", "/v0/local/network-activity", () => ({
        confirm: false,
        events: [
          null,
          {
            at: Date.now(),
            boundary: "internet",
            estimated: false,
            id: "ev-relay",
            kind: "relay",
            received: brokenObj,
            sent: brokenObj,
            source: "relay",
            state: "complete",
            target: "relay.example",
          },
        ],
        pending: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/companion/conflicts", () => ({
        items: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/companion/snapshots", () => ({
        items: [],
      }))
      .on("GET", "/v0/me/phones", () => ({ items: [] }))
      .on("POST", "/v0/tenants/{tenantId}/companion/sync", () => ({
        commit_id: "c2",
        conflicts_created: { bad: 4 },
        reused_blobs: { bad: 3 },
        server_seq: 2,
        synced_at: "2026-12-14T08:00:00Z",
        synced_files: { bad: 1 },
        uploaded_blobs: { bad: 2 },
      }))
      .on("POST", "/v0/tenants/{tenantId}/companion/gardens/publish", () => ({
        bundle_sha256: "def",
        csp_policy: "",
        files: [],
        local_only: false,
        page_count: { bad: 1 },
        public_url: "https://garden.example/notes",
        published_at: "2026-12-14T08:00:00Z",
        slug: "notes",
        title: "Notes",
      }));

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/settings/companion`]}>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: {
                mutations: { retry: false },
                queries: { retry: false },
              },
            })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<CompanionSettingsPage />}
                path="/t/:tenantId/settings/companion"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Proto Garden")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() =>
      expect(screen.getByText(/Synced 0 file/i)).toBeTruthy(),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Publish hosted Garden" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(/Published hosted Public Garden \(0 pages\)/i),
      ).toBeTruthy(),
    );

    expect(document.body.textContent).not.toContain("[object Object]");
  });

  it("sanitizes saveRecoveryKit raw path errors, object messages, and null results in CompanionRecoveryDialog (#3760 P1-5 & P2/P3 #6)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/recovery-phrase",
      () => ({
        mnemonic:
          "abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual",
        vault_id: "vault_qa_1",
        verify_tag: "vtag_1",
      }),
    );

    const responses: unknown[] = [
      {
        message:
          "EACCES: permission denied, open '/Users/qa-user/.lingerx/recovery-kit.txt'",
        ok: false,
      },
      { message: { bad: 1 }, ok: false },
      null,
    ];
    let callIdx = 0;
    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        companion: {
          clearVaultKey: vi.fn(async () => ({ ok: true })),
          getSettings: vi.fn(async () => ({
            safeStorageAvailable: true,
            vaultKeyStored: false,
          })),
          saveRecoveryKit: vi.fn(async () => responses[callIdx++]),
        },
      },
    });

    mount(
      runtime,
      <CompanionRecoveryDialog
        initialMode="generate"
        onClose={() => undefined}
        tenantId={runtime.seed.tenant.id}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Generate 24-word phrase" }),
    );
    const saveBtn = await screen.findByRole("button", {
      name: /Save Recovery Kit/i,
    });

    // 1. Raw host path error must be sanitized (no recovery-kit.txt leak).
    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(
        screen.getByText("Could not save Recovery Kit file."),
      ).toBeVisible(),
    );
    expect(document.body.textContent).not.toContain("recovery-kit.txt");
    expect(document.body.textContent).not.toContain("/Users/qa-user");

    // 2. Object message { bad: 1 } must not throw React Error #31.
    fireEvent.click(saveBtn);
    await waitFor(() => expect(callIdx).toBe(2));
    expect(screen.getByText("Could not save Recovery Kit file.")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");

    // 3. null result must not throw TypeError.
    fireEvent.click(saveBtn);
    await waitFor(() => expect(callIdx).toBe(3));
    expect(screen.getByText("Could not save Recovery Kit file.")).toBeVisible();
  });

  it("rejects empty 200 {} responses for sync and garden publish instead of falsely reporting 0 success (#3760 P2/P3 #1)", () => {
    expect(() => normalizeCompanionSyncResponse({})).toThrow(
      CompanionPayloadError,
    );
    expect(() => normalizePublishCompanionGardenResponse({})).toThrow(
      CompanionPayloadError,
    );
  });
});
