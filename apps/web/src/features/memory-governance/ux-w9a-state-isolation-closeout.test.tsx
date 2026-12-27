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
import { StrictMode } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { LocalVaultSearchBox } from "@/features/local-vaults/local-vault-search-box";
import {
  LocalVaultsPanel,
  localVaultsQueryKey,
} from "@/features/local-vaults/local-vaults-panel";
import type {
  LocalVaultSearchResult,
  LocalVaultStatus,
} from "@/features/local-vaults/types";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import { AccountSettingsPage } from "@/features/settings/account-settings-page";
import { myRulesQueryKey } from "@/features/settings/my-rules-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { VaultMirrorClient } from "@/features/teamhub/teamhub-vault-mirror-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  CorrectionRuleCard,
  resetCorrectionRuleDismissalsForTest,
} from "./correction-rule-card";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeMessage(
  id: string,
  roomId: string,
  tenantId: string,
  authorActorId: string,
  body: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorActorId === "actor-owner" ? "Owner" : "Helper",
      id: authorActorId,
      kind: authorActorId === "actor-owner" ? "human" : "agent",
      tenant_id: tenantId,
    },
    created_at: "2026-12-20T09:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: roomId,
    room_seq: 1,
    segments: [{ content: body, type: "text" }],
    tenant_id: tenantId,
  };
}

function makeDirectHelper(
  tenantId: string,
  agentId: string,
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Weekly Writer",
      id: agentId,
      kind: "agent",
      tenant_id: tenantId,
    },
    agent_management_id: `mgmt-${agentId}`,
    agent_type: "general",
    configuration_revision: 3,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: tenantId,
    },
    description: "Draft weekly updates",
    helper_purpose: "ongoing_help",
    instructions: "## Role\nDraft weekly updates.",
    runtime: {
      model: "gpt-5",
      placement: {
        computer_id: "comp-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    },
    skill_bindings: [],
    status: "active",
    tenant_id: tenantId,
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "sponsor",
  } as unknown as TeamHubTenantAgent;
}

function makeVault(
  vaultId: string,
  label: string,
  accessMode: LocalVaultStatus["access_mode"] = "read_only",
): LocalVaultStatus {
  return {
    vault_id: vaultId,
    vault_name: label,
    label,
    is_obsidian_vault: true,
    access_mode: accessMode,
    status: "ready",
    note_count: 42,
    chunk_count: 120,
    link_count: 18,
    tag_count: 7,
    index_size_bytes: 2048,
    indexed_at: "2026-12-20T09:00:00Z",
    watcher_mode: "adaptive_stat",
    created_at: "2026-12-20T08:00:00Z",
    updated_at: "2026-12-20T09:00:00Z",
  };
}

function makeCorrectionMessages(
  roomId: string,
  tenantId: string,
  kind: "no-bullets" | "concise",
): readonly TeamHubMessage[] {
  if (kind === "no-bullets") {
    return [
      makeMessage(
        `${roomId}-m1`,
        roomId,
        tenantId,
        "actor-owner",
        "Please stop using bullet lists",
      ),
      makeMessage(`${roomId}-m2`, roomId, tenantId, "actor-helper", "- item 1"),
      makeMessage(
        `${roomId}-m3`,
        roomId,
        tenantId,
        "actor-owner",
        "Again, no bullet lists, write short paragraphs",
      ),
    ];
  }
  return [
    makeMessage(
      `${roomId}-m1`,
      roomId,
      tenantId,
      "actor-owner",
      "Please keep it short and more concise",
    ),
    makeMessage(
      `${roomId}-m2`,
      roomId,
      tenantId,
      "actor-helper",
      "Long explanation...",
    ),
    makeMessage(
      `${roomId}-m3`,
      roomId,
      tenantId,
      "actor-owner",
      "Too long, keep replies short",
    ),
  ];
}

function makeFakeMirror(): VaultMirrorClient {
  return {
    listSnapshots: vi.fn().mockResolvedValue({
      has_more: false,
      items: [
        {
          asset_count: 1,
          created_at: "2026-12-20T09:00:00Z",
          id: "snap_pre_rule_room_a",
          pinned: false,
          redaction_count: 0,
          scope: "workspace",
          total_bytes: 256,
          trigger: "pre_rules_edit",
        },
      ],
      total_bytes: 256,
      total_count: 1,
    }),
    restoreSnapshot: vi.fn().mockResolvedValue({
      applied_paths: ["profile/RULES.md"],
      mirror_synced_at: "2026-12-20T09:01:00Z",
      restored_from_snapshot_id: "snap_pre_rule_room_a",
      safety_snapshot_id: "snap_safety_1",
      skipped_items: [],
      status: {} as never,
    }),
  } as unknown as VaultMirrorClient;
}

describe("UX Wave 9A state isolation & account recovery (#2166)", () => {
  beforeEach(() => {
    resetCorrectionRuleDismissalsForTest();
  });

  afterEach(() => {
    cleanup();
    resetLanguageForTest();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  describe("CorrectionRuleCard room/tenant isolation (P1-6)", () => {
    it("clears draft, evidence toggle, savedBanner, and Undo button immediately on Room A -> Room B switch under StrictMode", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/me/proactive-rules",
        () => ({
          clues: [],
          divergences: [],
          mandates: [],
          rules: [],
          version: 1,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/me/proactive-rules",
        ({ body }) => ({
          clues: [],
          divergences: [],
          mandates: [],
          rules: [
            {
              created_at: "2026-12-20T09:00:00Z",
              guideline_version: 2,
              id: "pr_room_a_saved",
              mandate: "none",
              pinned: false,
              promoted_at: "2026-12-20T09:00:00Z",
              source: "user",
              status: "active",
              text: (body as { text: string }).text,
            },
          ],
          version: 2,
        }),
      );
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
        ({ params }) => ({
          ...makeDirectHelper(params.tenantId!, params.agentId!),
          configuration_revision: 4,
        }),
      );

      const queryClient = createAppQueryClient();
      const fakeMirror = makeFakeMirror();
      const roomAMessages = makeCorrectionMessages(
        "room-a",
        "tenant-a",
        "no-bullets",
      );
      const roomBMessages = makeCorrectionMessages(
        "room-b",
        "tenant-a",
        "concise",
      );

      const { rerender } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <CorrectionRuleCard
                  currentActorId="actor-owner"
                  directAgent={makeDirectHelper("tenant-a", "agent-a")}
                  messages={roomAMessages}
                  roomId="room-a"
                  tenantId="tenant-a"
                  vaultMirrorClient={fakeMirror}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const inputA = await screen.findByTestId("correction-rule-input");
      fireEvent.change(inputA, {
        target: { value: "Room A custom draft rule" },
      });
      expect(inputA).toHaveValue("Room A custom draft rule");

      // Expand evidence drawer in Room A.
      const evidenceToggleA = screen.getByRole("button", {
        name: /See 2 matched reminders/i,
      });
      fireEvent.click(evidenceToggleA);
      expect(evidenceToggleA).toHaveAttribute("aria-expanded", "true");

      // Confirm rule in Room A -> shows saved banner + Undo rollback button with voice-risk guard.
      const confirmBtnA = screen.getByTestId("correction-rule-confirm-button");
      expect(confirmBtnA).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(confirmBtnA);

      expect(
        await screen.findByTestId("correction-rule-saved-banner"),
      ).toBeVisible();
      expect(
        screen.getByTestId("correction-rule-rollback-button"),
      ).toHaveAttribute("data-voice-risk", "never");

      // Switch to Room B (same tenant): saved banner, Undo button, Room A draft, and evidence state must all clear immediately.
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <CorrectionRuleCard
                  currentActorId="actor-owner"
                  directAgent={makeDirectHelper("tenant-a", "agent-b")}
                  messages={roomBMessages}
                  roomId="room-b"
                  tenantId="tenant-a"
                  vaultMirrorClient={fakeMirror}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(screen.queryByTestId("correction-rule-saved-banner")).toBeNull();
      expect(
        screen.queryByTestId("correction-rule-rollback-button"),
      ).toBeNull();

      const inputB = await screen.findByTestId("correction-rule-input");
      expect(inputB).not.toHaveValue("Room A custom draft rule");
      const evidenceToggleB = screen.getByRole("button", {
        name: /See 2 matched reminders/i,
      });
      expect(evidenceToggleB).toHaveAttribute("aria-expanded", "false");
    });

    it("prevents an in-flight Room A saveMutation from leaking banner into Room B while still invalidating Tenant A cache", async () => {
      const runtime = createTestTeamHubRuntime();
      const saveDeferred = createDeferred<{
        clues: unknown[];
        divergences: unknown[];
        mandates: unknown[];
        rules: Array<{
          created_at: string;
          guideline_version: number;
          id: string;
          mandate: string;
          pinned: boolean;
          promoted_at: string;
          source: string;
          status: string;
          text: string;
        }>;
        version: number;
      }>();

      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/me/proactive-rules",
        () => ({
          clues: [],
          divergences: [],
          mandates: [],
          rules: [],
          version: 1,
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/me/proactive-rules",
        () => saveDeferred.promise,
      );
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
        ({ params }) => ({
          ...makeDirectHelper(params.tenantId!, params.agentId!),
          configuration_revision: 4,
        }),
      );

      const queryClient = createAppQueryClient();
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      const setQueryDataSpy = vi.spyOn(queryClient, "setQueryData");
      const fakeMirror = makeFakeMirror();

      const { rerender } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <CorrectionRuleCard
                  currentActorId="actor-owner"
                  directAgent={makeDirectHelper("tenant-a", "agent-a")}
                  messages={makeCorrectionMessages(
                    "room-a",
                    "tenant-a",
                    "no-bullets",
                  )}
                  roomId="room-a"
                  tenantId="tenant-a"
                  vaultMirrorClient={fakeMirror}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(
        await screen.findByTestId("correction-rule-confirm-button"),
      );

      // Switch to Tenant B / Room B BEFORE Room A's save resolves.
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <CorrectionRuleCard
                  currentActorId="actor-owner"
                  directAgent={makeDirectHelper("tenant-b", "agent-b")}
                  messages={makeCorrectionMessages(
                    "room-b",
                    "tenant-b",
                    "concise",
                  )}
                  roomId="room-b"
                  tenantId="tenant-b"
                  vaultMirrorClient={fakeMirror}
                />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(
        await screen.findByTestId("correction-rule-prompt-card"),
      ).toBeVisible();
      expect(screen.queryByTestId("correction-rule-saved-banner")).toBeNull();

      // Now settle Tenant A's deferred save.
      const updatedBook = {
        clues: [],
        divergences: [],
        mandates: [],
        rules: [
          {
            created_at: "2026-12-20T09:00:00Z",
            guideline_version: 2,
            id: "pr_late_room_a",
            mandate: "none",
            pinned: false,
            promoted_at: "2026-12-20T09:00:00Z",
            source: "user",
            status: "active",
            text: "Avoid bullet lists",
          },
        ],
        version: 2,
      };
      await act(async () => {
        saveDeferred.resolve(updatedBook);
        await saveDeferred.promise;
      });

      // Tenant A's caches must be updated/invalidated using capturedTenantId ("tenant-a").
      await waitFor(() => {
        expect(setQueryDataSpy).toHaveBeenCalledWith(
          myRulesQueryKey("tenant-a"),
          updatedBook,
        );
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: tenantAgentsQueryKey("tenant-a"),
        });
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: ["vault-mirror", "tenant-a"],
        });
      });

      // Room B must NEVER display Room A's saved banner or errors.
      expect(screen.queryByTestId("correction-rule-saved-banner")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByTestId("correction-rule-prompt-card")).toBeVisible();
      expect(setQueryDataSpy).not.toHaveBeenCalledWith(
        myRulesQueryKey("tenant-b"),
        expect.anything(),
      );
    });
  });

  describe("LocalVaultsPanel cross-tenant and cross-computer isolation (P1-7a)", () => {
    it("resets edit drawer, unmount dialog, and actionError on tenantId and computerId switch and drops late Tenant A async errors", async () => {
      const runtime = createTestTeamHubRuntime();
      const mountDeferred = createDeferred<LocalVaultStatus | null>();
      const reindexDeferred = createDeferred<readonly unknown[]>();

      const vaultA = makeVault("lvlt_tenant_a_01", "Alpha Vault");
      const vaultB = makeVault("lvlt_tenant_b_01", "Beta Vault");
      const vaultComp2 = makeVault("lvlt_comp_2_01", "Gamma Vault");

      let currentVaults: readonly LocalVaultStatus[] = [vaultA];
      const pickAndMount = vi
        .fn()
        .mockRejectedValueOnce(new Error("Disk is full."))
        .mockImplementationOnce(() => mountDeferred.promise);
      const reindex = vi.fn(() => reindexDeferred.promise);
      const unmount = vi.fn(async () => ({ ok: true }));

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localVaults: {
          list: vi.fn(async () => currentVaults),
          pickAndMount,
          reindex,
          unmount,
        },
      };

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

      const { rerender } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <LocalVaultsPanel
                computerId="comp-1"
                showSearchBox={false}
                tenantId="tenant-a"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      await screen.findByText("Alpha Vault");

      // 1. Trigger actionError, open edit state, and open confirmUnmountVault under Tenant A.
      fireEvent.click(
        screen.getByRole("button", { name: "Mount Obsidian Vault / Folder" }),
      );
      expect(await screen.findByText("Disk is full.")).toBeVisible();

      fireEvent.click(
        screen.getByRole("button", {
          name: "Configure access policy for Alpha Vault",
        }),
      );
      expect(
        screen.getByRole("button", { name: "Apply access policy" }),
      ).toBeVisible();

      fireEvent.click(
        screen.getByRole("button", { name: "Unmount Alpha Vault" }),
      );
      expect(screen.getByRole("dialog")).toBeVisible();

      // Start an in-flight deferred mount AND deferred reindex under Tenant A before switching.
      fireEvent.click(
        screen.getByRole("button", { name: "Mount Obsidian Vault / Folder" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Re-index Alpha Vault" }),
      );
      await waitFor(() => {
        expect(pickAndMount).toHaveBeenCalledTimes(2);
        expect(reindex).toHaveBeenCalledTimes(1);
      });

      // Switch tenantId -> Tenant B: edit state, confirm dialog, and actionError must reset immediately.
      currentVaults = [vaultB];
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <LocalVaultsPanel
                computerId="comp-1"
                showSearchBox={false}
                tenantId="tenant-b"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(await screen.findByText("Beta Vault")).toBeVisible();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Apply access policy" }),
      ).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();

      // Settle Tenant A's deferred mount (reject) and reindex (resolve) AFTER switching to Tenant B.
      await act(async () => {
        mountDeferred.reject(new Error("Stale Tenant A mount failure"));
        reindexDeferred.resolve([]);
        await Promise.allSettled([
          mountDeferred.promise,
          reindexDeferred.promise,
        ]);
      });

      // Tenant A's query key is invalidated by the completed reindex, while Tenant B shows ZERO leaked error/busy state.
      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: localVaultsQueryKey("tenant-a", "comp-1"),
        });
      });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Mount Obsidian Vault / Folder" }),
      ).toBeEnabled();

      // 2. Open edit state & unmount dialog under Tenant B / comp-1, then switch computerId -> comp-2.
      fireEvent.click(
        screen.getByRole("button", {
          name: "Configure access policy for Beta Vault",
        }),
      );
      expect(
        screen.getByRole("button", { name: "Apply access policy" }),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Unmount Beta Vault" }),
      );
      expect(screen.getByRole("dialog")).toBeVisible();

      currentVaults = [vaultComp2];
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <LocalVaultsPanel
                computerId="comp-2"
                showSearchBox={false}
                tenantId="tenant-b"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      expect(await screen.findByText("Gamma Vault")).toBeVisible();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Apply access policy" }),
      ).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  describe("LocalVaultSearchBox cross-tenant and late-IPC isolation (P1-7b)", () => {
    it("clears query immediately on tenant switch and drops late-resolving desktop IPC results from Tenant A", async () => {
      const runtime = createTestTeamHubRuntime();
      const tenantASearch = createDeferred<LocalVaultSearchResult>();
      const searchSpy = vi.fn(() => tenantASearch.promise);

      const vaultA = makeVault("lvlt_search_a", "Tenant A Vault");
      const vaultB = makeVault("lvlt_search_b", "Tenant B Vault");

      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localVaults: {
          list: vi.fn(async () => [vaultA]),
          search: searchSpy,
        },
      };

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const { rerender } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <LocalVaultSearchBox
                computerId="comp-1"
                tenantId="tenant-a"
                vaults={[vaultA]}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const inputA = screen.getByRole("searchbox");
      fireEvent.change(inputA, { target: { value: "confidential roadmap" } });
      expect(inputA).toHaveValue("confidential roadmap");

      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await waitFor(() => expect(searchSpy).toHaveBeenCalledTimes(1));

      // Switch to Tenant B while Tenant A's IPC search is still in-flight.
      rerender(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <LocalVaultSearchBox
                computerId="comp-1"
                tenantId="tenant-b"
                vaults={[vaultB]}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const inputB = screen.getByRole("searchbox");
      expect(inputB).toHaveValue("");
      expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();

      // Resolve Tenant A's deferred search promise AFTER switching to Tenant B.
      await act(async () => {
        tenantASearch.resolve({
          duration_ms: 4,
          hits: [
            {
              end_line: 20,
              is_obsidian_vault: true,
              rel_path: "Secret/Roadmap.md",
              score: -1,
              snippet: "Tenant A confidential strategy",
              start_line: 10,
              title: "Tenant A Secret Roadmap",
              vault_id: "lvlt_search_a",
              vault_name: "Tenant A Vault",
            },
          ],
          query: "confidential roadmap",
          total_hits: 1,
        });
        await tenantASearch.promise;
      });

      expect(screen.queryByText("Tenant A Secret Roadmap")).toBeNull();
      expect(screen.queryByText("Tenant A confidential strategy")).toBeNull();
      expect(screen.getByRole("searchbox")).toHaveValue("");
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  describe("AccountSettingsPage error recovery (P2-3)", () => {
    it("renders danger card with Try again button (without data-voice-risk) and recovers account profile on click", async () => {
      const runtime = createTestTeamHubRuntime();
      let attempts = 0;
      runtime.server.on("GET", "/v0/tenants/{tenantId}/account-profile", () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Account profile service temporarily unavailable",
          );
        }
        return {
          avatar_image: null,
          background_image: null,
          email: "demo.user@example.invalid",
          id: "acc_recovered_01",
          name: "Alex Rivera",
        };
      });

      const router = createMemoryRouter(
        [
          {
            element: <AccountSettingsPage />,
            path: "/t/:tenantId/settings/account",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/settings/account"] },
      );

      render(
        <StrictMode>
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Account profile service temporarily unavailable",
      );

      const retryButton = within(alert.parentElement!).getByRole("button", {
        name: "Try again",
      });
      expect(retryButton).toBeVisible();
      expect(retryButton).not.toHaveAttribute("data-voice-risk");

      fireEvent.click(retryButton);

      expect(
        await screen.findByRole("region", { name: "Profile appearance" }),
      ).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(attempts).toBe(2);
    });

    it("localizes the Retry button in zh-CN and recovers cleanly", async () => {
      await setLanguage("zh-CN");
      const runtime = createTestTeamHubRuntime();
      let attempts = 0;
      runtime.server.on("GET", "/v0/tenants/{tenantId}/account-profile", () => {
        attempts += 1;
        if (attempts === 1) {
          return teamHubErrorResponse(
            503,
            "SERVICE_UNAVAILABLE",
            "Upstream timeout",
          );
        }
        return {
          avatar_image: null,
          background_image: null,
          email: "demo.user@example.invalid",
          id: "acc_recovered_zh",
          name: "Alex Rivera",
        };
      });

      const router = createMemoryRouter(
        [
          {
            element: <AccountSettingsPage />,
            path: "/t/:tenantId/settings/account",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/settings/account"] },
      );

      render(
        <StrictMode>
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <TeamHubRuntimeProvider runtime={runtime}>
              <RouterProvider router={router} />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const alert = await screen.findByRole("alert");
      const retryButton = within(alert.parentElement!).getByRole("button", {
        name: zhCN.common.tryAgain,
      });
      expect(retryButton).toBeVisible();
      expect(retryButton).not.toHaveAttribute("data-voice-risk");

      fireEvent.click(retryButton);

      await waitFor(() => {
        expect(screen.queryByRole("alert")).toBeNull();
      });
      expect(attempts).toBe(2);
    });
  });
});
