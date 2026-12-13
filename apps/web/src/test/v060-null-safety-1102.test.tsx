// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HelperRoomWorkspace } from "@/features/helpers/helper-room-workspace";
import { RoomAirlockDecisionBanner } from "@/features/local-jury/airlock-room-feedback";
import type {
  LocalHealthFinding,
  LocalHealthRuleId,
} from "@/features/local-models/health-checkup/checkup-queries";
import {
  FORBIDDEN_SIMPLE_JARGON_RE,
  getComputerAmbientSummary,
  projectSimpleCheckup,
  resolveExpertBenefit,
  resolveExpertCost,
  resolveExpertRuleSummary,
  resolveExpertRuleTitle,
  resolveSimpleHeadline,
} from "@/features/local-models/health-checkup/checkup-rules";
import { LocalModelCheckupStrip } from "@/features/local-models/health-checkup/checkup-strip";
import {
  makeFinding,
  makeOverview,
  makeReport,
} from "@/features/local-models/health-checkup/checkup-test-support";
import { LocalVaultSearchBox } from "@/features/local-vaults/local-vault-search-box";
import type { LocalVaultStatus } from "@/features/local-vaults/types";
import type {
  PendingAirlockDecision,
  PrivacyRouterClient,
} from "@/features/privacy-router/api";
import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { SameWifiSection } from "@/features/settings/direct-connection-section";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import NetworkActivityPanel from "@/features/system-monitor/network-activity-panel";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type {
  VaultMirrorClient,
  VaultMirrorFileDetail,
  VaultMirrorTreeEntry,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { VaultMirrorBrowser } from "@/features/vault-recovery/vault-mirror-browser";
import type { Translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { formatMessage } from "@/i18n/messages";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const enT: Translate = (msg, ...values) =>
  formatMessage(msg, "en", undefined, values[0]);
const zhT: Translate = (msg, ...values) =>
  formatMessage(msg, "zh-CN", zhCN, values[0]);

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function wrapWithQuery(ui: ReactNode) {
  const queryClient = createQueryClient();
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("v0.6.0 Go-null slice & forward-enum crash regressions (#1102)", () => {
  it("1. My Helpers: survives pending_decisions:null in helper-overview and archive-preview", async () => {
    const runtime = createTestTeamHubRuntime();
    const defaultHuman = createTeamHubTestSeed().identity.actors[0]!;
    const helperAgent: TeamHubTenantAgent = {
      actor: {
        id: "actor-helper-null",
        tenant_id: "tenant-northstar",
        kind: "agent",
        display_name: "Trip Planner",
        created_at: "2026-12-01T00:00:00Z",
      },
      agent_management_id: "agent-mgmt-helper-null",
      agent_type: "general",
      description: "Plans weekend trips.",
      configuration_revision: 3,
      instructions: "Plan clearly.",
      runtime: {
        model: "claude-sonnet-4-5",
        placement: {
          type: "local",
          computer_id: "comp-1",
          runtime_type: "claude",
          workspace_grant_id: "grant-1",
        },
      },
      skill_bindings: [],
      created_by: {
        id: defaultHuman.id,
        tenant_id: "tenant-northstar",
        kind: "human",
        display_name: defaultHuman.display_name,
      },
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      visibility_scope: "sponsor",
    };

    const room: TeamHubRoom = {
      id: "room-helper-null",
      tenant_id: "tenant-northstar",
      kind: "direct",
      name: "Trip Planner",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      created_by: {
        id: defaultHuman.id,
        tenant_id: "tenant-northstar",
        kind: "human",
        display_name: defaultHuman.display_name,
      },
      direct_peer: helperAgent.actor,
    };

    const roomListItem: TeamHubRoomListItem = {
      ...room,
      latest_room_seq: 1,
      read_through_room_seq: 1,
      unread_mention_count: 0,
      unread_message_count: 0,
    };

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        () =>
          new Response(
            JSON.stringify({
              active_run_count: 0,
              agent: helperAgent,
              direct_room_id: room.id,
              goals: null,
              knowledge_sources: null,
              pending_decisions: null,
              routines: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/archive-preview",
        () =>
          new Response(
            JSON.stringify({
              configuration_revision: 3,
              active_runs: null,
              open_work_items: null,
              pending_decisions: null,
              routines_to_pause: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      );

    const { queryClient } = wrapWithQuery(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <HelperRoomWorkspace
            accountId="acct-1"
            agentActorId={helperAgent.actor.id}
            archiveOpen={true}
            currentActorId={defaultHuman.id}
            directAgent={helperAgent}
            editOpen={false}
            isRunning={false}
            onCloseArchive={() => {}}
            onCloseEdit={() => {}}
            onCloseRestore={() => {}}
            onOpenRestore={() => {}}
            onOpenRoutines={() => {}}
            onOpenTaskPanel={() => {}}
            restoreOpen={false}
            room={room}
            rooms={[roomListItem]}
            tenantAgents={[helperAgent]}
            tenantId="tenant-northstar"
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    expect(await screen.findByTestId("helper-archive-dialog")).toBeVisible();
    queryClient.clear();
  });

  it("2. Data & Migration: survives plan.stripped:null and plan.warnings:null on dry-run import", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/import-package",
      () =>
        new Response(
          JSON.stringify({
            dry_run: true,
            blocked: false,
            encrypted: false,
            package_kind: "linger-agent",
            schema_version: "2.0",
            manifest: {
              schema_version: "2.0",
              package_kind: "linger-agent",
              name: "Stripped Null Agent",
              description: "Null plan slices",
              agent_type: "general",
              has_memory: false,
              memory_files: null,
              skills: null,
              schedules_count: 0,
              mcp_servers_count: 0,
            },
            plan: {
              comes: null,
              stripped: null,
              warnings: null,
              required_connectors: null,
            },
            findings: null,
            available_computers: [],
            agents: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const { queryClient } = wrapWithQuery(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={["/t/tenant-northstar/settings/data?tab=import"]}
        >
          <Routes>
            <Route
              element={<DataMigrationSettingsPage />}
              path="/t/:tenantId/settings/data"
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    const zipFile = new File(
      [new Uint8Array([80, 75, 3, 4])],
      "stripped-null.linger-agent.zip",
      { type: "application/zip" },
    );
    fireEvent.change(screen.getByTestId("agent-package-file-input"), {
      target: { files: [zipFile] },
    });

    const plan = await screen.findByTestId("agent-package-import-plan");
    expect(plan).toHaveTextContent("Stripped Null Agent");
    queryClient.clear();
  });

  it("3. Local Model Checkup: handles unknown/future rule_id R99_FUTURE_RULE and null slices without crashing", async () => {
    const futureRuleId = "R99_FUTURE_RULE" as LocalHealthRuleId;
    const futureFinding: LocalHealthFinding = {
      ...makeFinding({
        finding_id: "f-future-99",
        rule_id: futureRuleId,
        severity: "advisory",
        benefit_code: "unknown_future_benefit",
        cost_code: "unknown_future_cost",
        writable: false,
        requires_reload: false,
      }),
      param_diffs: null as unknown as LocalHealthFinding["param_diffs"],
      manual_commands: null as unknown as LocalHealthFinding["manual_commands"],
    };

    const futureOverview = makeOverview({
      status: "advisory",
      latest_report: makeReport({ findings: [futureFinding] }),
      snapshots: null as unknown as ReturnType<
        typeof makeOverview
      >["snapshots"],
    });

    for (const translate of [enT, zhT]) {
      const headline = resolveSimpleHeadline(futureOverview, translate);
      expect(headline.length).toBeGreaterThan(0);
      expect(FORBIDDEN_SIMPLE_JARGON_RE.test(headline)).toBe(false);

      const projection = projectSimpleCheckup(futureOverview, translate);
      expect(projection.cards).toHaveLength(1);
      expect(projection.cards[0]?.title.length).toBeGreaterThan(0);
      expect(projection.cards[0]?.benefit.length).toBeGreaterThan(0);
      expect(projection.cards[0]?.cost.length).toBeGreaterThan(0);
      expect(FORBIDDEN_SIMPLE_JARGON_RE.test(projection.cards[0]!.title)).toBe(
        false,
      );
      expect(
        FORBIDDEN_SIMPLE_JARGON_RE.test(projection.cards[0]!.benefit),
      ).toBe(false);
      expect(FORBIDDEN_SIMPLE_JARGON_RE.test(projection.cards[0]!.cost)).toBe(
        false,
      );

      expect(resolveExpertRuleTitle(futureRuleId, translate)).toBe(
        "R99_FUTURE_RULE",
      );
      expect(
        resolveExpertRuleSummary(futureRuleId, translate).length,
      ).toBeGreaterThan(0);
      expect(
        resolveExpertBenefit(futureFinding, translate).length,
      ).toBeGreaterThan(0);
      expect(
        resolveExpertCost(futureFinding, translate).length,
      ).toBeGreaterThan(0);
    }

    expect(
      getComputerAmbientSummary(
        {
          highest_severity: "none",
          actionable_count: 0,
          regressed_count: 0,
          computers: null as unknown as [],
        },
        "comp-1",
      ),
    ).toBeNull();

    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health",
      () =>
        new Response(JSON.stringify(futureOverview), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const { queryClient } = wrapWithQuery(
      <TeamHubRuntimeProvider runtime={runtime}>
        <LocalModelCheckupStrip
          client={runtime.client}
          computerId="comp-1"
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>,
    );

    expect(
      await screen.findByTestId("local-model-checkup-strip"),
    ).toBeVisible();
    queryClient.clear();
  });

  it("4. Phone Direct Connection: survives lan_addresses:null from /v0/mobile/relays", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/mobile/relays",
      () =>
        new Response(
          JSON.stringify({
            enabled: true,
            items: [],
            links_off: false,
            lan_addresses: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const { queryClient } = wrapWithQuery(
      <TeamHubRuntimeProvider runtime={runtime}>
        <SameWifiSection />
      </TeamHubRuntimeProvider>,
    );

    const list = await screen.findByRole("list", { name: /Same Wi-Fi/i });
    expect(list).toBeVisible();
    expect(list).toHaveTextContent(/Unavailable|Not available/i);
    queryClient.clear();
  });

  it("5. Local Vault Time Machine: survives redactions:null and diff_hunks:null in VaultMirrorBrowser", async () => {
    const entry: VaultMirrorTreeEntry = {
      relative_path: "agents/release-writer--123456/SOUL.md",
      asset_kind: "agent_soul",
      agent_actor_id: "act_writer",
      agent_name: "Release Writer",
      editable: true,
      sync_status: "local_modified",
      size_bytes: 512,
      base_revision: "3",
      authority_sha256: "a".repeat(64),
      disk_sha256: "b".repeat(64),
      redaction_count: 0,
      apply_back_blocked: false,
      updated_at: "2026-12-13T10:00:00Z",
    };

    const nullDetail = {
      entry,
      authority_content: "Authority soul text",
      disk_content: "Local edited soul text",
      diff_hunks: null,
      added_lines: 1,
      removed_lines: 0,
      redactions: null,
    } as unknown as VaultMirrorFileDetail;

    const fakeClient: VaultMirrorClient = {
      getStatus: vi.fn(),
      getTree: vi.fn(),
      getFile: vi.fn().mockResolvedValue(nullDetail),
      syncNow: vi.fn(),
      updateSettings: vi.fn(),
      applyEdits: vi.fn(),
      discardEdits: vi.fn(),
      listSnapshots: vi.fn(),
      getSnapshot: vi.fn(),
      createSnapshot: vi.fn(),
      updateSnapshot: vi.fn(),
      deleteSnapshot: vi.fn(),
      diffSnapshot: vi.fn(),
      restoreSnapshot: vi.fn(),
      downloadArchive: vi.fn(),
    };

    const { queryClient } = wrapWithQuery(
      <VaultMirrorBrowser
        applyPending={false}
        blockedSecrets={[]}
        canRevealOnDesktop={false}
        client={fakeClient}
        discardPending={false}
        entries={[entry]}
        isExpert={true}
        onApply={async () => {}}
        onDiscard={async () => {}}
        onSavePolicy={async () => {}}
        onSelectPath={() => {}}
        policy={{
          auto_sync: true,
          debounce_ms: 1500,
          retention_days: 30,
          max_snapshots: 200,
          max_total_bytes: 100 * 1024 * 1024,
        }}
        policySaving={false}
        selectedPath={entry.relative_path}
        tenantId="tenant-northstar"
      />,
    );

    expect(await screen.findByText("Local edited soul text")).toBeVisible();
    queryClient.clear();
  });

  it("6. Obsidian Local Vault Search: survives hits:null from POST /local-vaults/search", async () => {
    const sampleVault: LocalVaultStatus = {
      vault_id: "lvlt_obsidian_01",
      label: "Research Vault",
      vault_name: "Research Vault",
      is_obsidian_vault: true,
      access_mode: "read_only",
      status: "ready",
      note_count: 10,
      chunk_count: 20,
      link_count: 5,
      tag_count: 2,
      index_size_bytes: 1024,
      indexed_at: "2026-12-13T10:00:00Z",
      watcher_mode: "adaptive_stat",
      created_at: "2026-12-13T09:00:00Z",
      updated_at: "2026-12-13T10:00:00Z",
    };

    const fakeApi = {
      GET: vi.fn(),
      POST: vi.fn().mockResolvedValue({
        data: {
          query: "zero-copy",
          total_hits: 0,
          duration_ms: 5,
          hits: null,
        },
        response: new Response(null, { status: 200 }),
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };
    const fakeRuntime = {
      client: { api: fakeApi },
      events: { subscribe: vi.fn(() => () => undefined) },
      runStatuses: { subscribe: vi.fn(() => () => undefined) },
    };

    const { queryClient } = wrapWithQuery(
      <TeamHubRuntimeProvider runtime={fakeRuntime as never}>
        <LocalVaultSearchBox
          computerId="comp-1"
          tenantId="tenant-northstar"
          vaults={[sampleVault]}
        />
      </TeamHubRuntimeProvider>,
    );

    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "zero-copy" } });
    fireEvent.submit(input.closest("form")!);

    expect(
      await screen.findByText(/No matching notes|No results/i),
    ).toBeVisible();
    queryClient.clear();
  });

  it("7. Room Chat common components: survives omitted/null pending in ComposerNetwork & NetworkActivityPanel and null/missing choices in RoomAirlockDecisionBanner", async () => {
    let callCount = 0;
    const fetchRequest = vi.fn(async () => {
      callCount += 1;
      return Response.json(
        callCount === 1
          ? { events: null, confirm: false }
          : { events: [], pending: null, confirm: false },
      );
    });
    const localClient = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchRequest,
    });

    const { queryClient } = wrapWithQuery(
      <MemoryRouter>
        <ComposerNetwork
          client={localClient}
          room="room-1"
          tenantId="tenant-northstar"
          turn="turn-1"
        />
        <NetworkActivityPanel
          client={localClient}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(fetchRequest).toHaveBeenCalled();
    });
    expect(screen.getByTestId("composer-network-trigger")).toBeVisible();

    const decisionsWithNullAndMissingChoices = [
      {
        decision_id: "dec-null-choices",
        created_at: "2026-12-13T10:00:00Z",
        expires_at: "2026-12-13T10:05:00Z",
        room_id: "room-1",
        in_flight: true,
        entity_counts: { PRIVATE_KEY: 1 },
        choices: null,
      },
      {
        decision_id: "dec-missing-choices",
        created_at: "2026-12-13T10:00:00Z",
        expires_at: "2026-12-13T10:05:00Z",
        room_id: "room-1",
        in_flight: false,
        entity_counts: { API_KEY: 2 },
      },
    ] as unknown as readonly PendingAirlockDecision[];

    const fakePrivacyClient = {
      submitDecision: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as PrivacyRouterClient;

    const { queryClient: airlockQc } = wrapWithQuery(
      <RoomAirlockDecisionBanner
        client={fakePrivacyClient}
        computerId="comp-1"
        decisions={decisionsWithNullAndMissingChoices}
        tenantId="tenant-northstar"
      />,
    );

    const banner = screen.getByRole("alert", {
      name: /Local Airlock paused|High-risk/i,
    });
    expect(banner).toBeVisible();
    expect(
      document.querySelectorAll("[data-room-airlock-fallback-local='true']"),
    ).toHaveLength(2);

    queryClient.clear();
    airlockQc.clear();
  });
});
