import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { CompanionGardenSection } from "./companion-garden-section";
import { normalizeConflictList } from "./companion-payload-normalize";
import {
  companionConflictsQueryOptions,
  type CompanionStatus,
} from "./companion-queries";
import { CompanionRecoveryDialog } from "./companion-recovery-dialog";
import { CompanionRemoteSection } from "./companion-remote-section";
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
});
