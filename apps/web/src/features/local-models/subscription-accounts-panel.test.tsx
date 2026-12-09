import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { clearToasts, ToastViewport } from "@/components/ui/toast";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  formatCountdown,
  SubscriptionAccountsPanel,
} from "./subscription-accounts-panel";
import type {
  AntigravityNativeAccount,
  AntigravityNativeReorderRequest,
  AntigravityNativeResetCooldownRequest,
  AntigravityNativeSelectRequest,
  AntigravityNativeUpdateRequest,
  AntigravityNativeVaultView,
  SubscriptionAccount,
  SubscriptionAccountCreateRequest,
  SubscriptionAccountPoolView,
  SubscriptionAccountUpdateRequest,
} from "./subscription-accounts-queries";

const tenantId = "tenant-northstar";
const computerId = "computer-mac-studio";
const collectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts";
const itemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}";
const resetPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/subscription-accounts/{accountId}/reset-cooldown";
const antigravityCollectionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts";
const antigravitySaveCurrentPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/save-current";
const antigravitySelectPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/select";
const antigravityReorderPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/reorder";
const antigravityResetCooldownPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/reset-cooldown";
const antigravityItemPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts/{accountId}";

function buildPoolView(
  accounts: SubscriptionAccount[],
  viewerIsOwner = true,
): SubscriptionAccountPoolView {
  let ready = 0;
  let rateLimited = 0;
  let authExpired = 0;
  let disabled = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let requests = 0;
  let earliestReset: string | undefined;

  for (const acct of accounts) {
    if (acct.status === "ready") ready += 1;
    if (acct.status === "rate_limited") {
      rateLimited += 1;
      if (
        acct.cooldown_until &&
        (!earliestReset || acct.cooldown_until < earliestReset)
      ) {
        earliestReset = acct.cooldown_until;
      }
    }
    if (acct.status === "auth_expired") authExpired += 1;
    if (acct.status === "disabled") disabled += 1;
    inputTokens += acct.usage.input_tokens;
    outputTokens += acct.usage.output_tokens;
    cacheReadTokens += acct.usage.cache_read_tokens;
    requests += acct.usage.requests;
  }

  return {
    accounts,
    computer_id: computerId,
    summary: {
      auth_expired_profiles: authExpired,
      disabled_profiles: disabled,
      ...(earliestReset ? { earliest_reset_at: earliestReset } : {}),
      rate_limited_profiles: rateLimited,
      ready_profiles: ready,
      total_cache_read_tokens: cacheReadTokens,
      total_input_tokens: inputTokens,
      total_output_tokens: outputTokens,
      total_profiles: accounts.length,
      total_requests: requests,
    },
    viewer_is_owner: viewerIsOwner,
  };
}

function sampleAccount(
  overrides: Partial<SubscriptionAccount> &
    Pick<SubscriptionAccount, "id" | "label">,
): SubscriptionAccount {
  return {
    computer_id: computerId,
    created_at: "2026-12-01T00:00:00Z",
    enabled: true,
    priority: 1,
    runtime: "claude",
    status: "ready",
    updated_at: "2026-12-04T18:00:00Z",
    usage: {
      cache_read_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      requests: 0,
    },
    ...overrides,
  };
}

function sampleAntigravityAccount(
  overrides: Partial<AntigravityNativeAccount> &
    Pick<AntigravityNativeAccount, "id" | "display_name">,
): AntigravityNativeAccount {
  return {
    account_key_hash: `hash-${overrides.id}`,
    created_at: "2026-12-01T00:00:00Z",
    enabled: true,
    is_active: false,
    priority: 1,
    status: "ready",
    storage_mode: "keychain",
    updated_at: "2026-12-08T12:00:00Z",
    usage: {
      cache_read_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      requests: 0,
    },
    ...overrides,
  };
}

function buildVaultView(
  accounts: AntigravityNativeAccount[],
  overrides: Partial<AntigravityNativeVaultView> = {},
): AntigravityNativeVaultView {
  const active = accounts.find((item) => item.is_active);
  return {
    accounts,
    computer_id: computerId,
    current_account: active
      ? {
          account_id: active.id,
          display_name: active.display_name,
          ...(active.email ? { email: active.email } : {}),
          present: true,
          revision: "rev-10",
          saved: true,
          storage_mode: active.storage_mode,
        }
      : {
          present: false,
          saved: false,
          storage_mode: "keychain",
        },
    revision: "rev-10",
    storage_mode: "keychain",
    viewer_is_owner: true,
    ...overrides,
  };
}

function renderPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  defaultRuntime?: SubscriptionAccount["runtime"],
  options?: { antigravityAvailable?: boolean; offline?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <SubscriptionAccountsPanel
          antigravityAvailable={options?.antigravityAvailable}
          computerId={computerId}
          defaultRuntime={defaultRuntime}
          disabled={false}
          offline={options?.offline}
          tenantId={tenantId}
        />
        <ToastViewport />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  clearToasts();
  resetLanguageForTest();
  cleanup();
});

describe("formatCountdown", () => {
  it("formats hours/minutes, minutes/seconds, and returns null when elapsed", () => {
    const now = Date.parse("2026-12-04T18:00:00Z");
    expect(formatCountdown("2026-12-04T20:15:00Z", now)).toBe("2h 15m");
    expect(formatCountdown("2026-12-04T18:05:30Z", now)).toBe("5m 30s");
    expect(formatCountdown("2026-12-04T18:00:45Z", now)).toBe("45s");
    expect(formatCountdown("2026-12-04T17:59:00Z", now)).toBeNull();
    expect(formatCountdown("not-a-date", now)).toBeNull();
  });

  it("localizes cooldown units in zh-CN", async () => {
    await setLanguage("zh-CN");
    const now = Date.parse("2026-12-04T18:00:00Z");
    expect(formatCountdown("2026-12-04T20:15:00Z", now)).toBe(
      zhCN.localModels.subscriptionPoolCountdownHoursMinutes
        .replace("{hours}", "2")
        .replace("{minutes}", "15"),
    );
    expect(formatCountdown("2026-12-04T18:05:30Z", now)).toBe(
      zhCN.localModels.subscriptionPoolCountdownMinutesSeconds
        .replace("{minutes}", "5")
        .replace("{seconds}", "30"),
    );
    expect(formatCountdown("2026-12-04T18:00:45Z", now)).toBe(
      zhCN.localModels.subscriptionPoolCountdownSeconds.replace(
        "{seconds}",
        "45",
      ),
    );
  });
});

describe("SubscriptionAccountsPanel", () => {
  it("renders empty state and creates a new subscription profile", async () => {
    const runtime = createTestTeamHubRuntime();
    let accounts: SubscriptionAccount[] = [];
    const createdBodies: unknown[] = [];

    runtime.server
      .on("GET", collectionPath, () => buildPoolView(accounts, true))
      .on("POST", collectionPath, ({ body }) => {
        const req = body as SubscriptionAccountCreateRequest;
        createdBodies.push(req);
        const created = sampleAccount({
          home_dir: req.home_dir,
          id: "subacct_work",
          label: req.label,
          priority: 1,
          runtime: req.runtime,
        });
        accounts = [created];
        return new Response(JSON.stringify(created), {
          headers: { "content-type": "application/json" },
          status: 201,
        });
      });

    renderPanel(runtime);

    expect(
      await screen.findByText(/No extra subscription profiles yet/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    fireEvent.change(screen.getByLabelText("Account label"), {
      target: { value: "Claude Max — Work" },
    });
    fireEvent.change(screen.getByLabelText("Config home (optional)"), {
      target: { value: "~/.claude-work" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save account" }));

    expect(await screen.findByText("Claude Max — Work")).toBeInTheDocument();
    expect(createdBodies).toEqual([
      {
        home_dir: "~/.claude-work",
        label: "Claude Max — Work",
        runtime: "claude",
      },
    ]);
  });

  it("displays cooldown countdown, usage totals, priority controls, cooldown reset, and removal", async () => {
    const runtime = createTestTeamHubRuntime();
    const futureReset = new Date(Date.now() + 95 * 60 * 1_000).toISOString();
    let accounts: SubscriptionAccount[] = [
      sampleAccount({
        cooldown_until: futureReset,
        home_dir: "~/.claude-work",
        id: "subacct_1",
        label: "Work Max",
        last_error: "Claude subscription quota resets soon",
        priority: 1,
        runtime: "claude",
        status: "rate_limited",
        usage: {
          cache_read_tokens: 1_500,
          input_tokens: 24_000,
          output_tokens: 6_200,
          requests: 12,
        },
      }),
      sampleAccount({
        home_dir: "~/.claude-backup",
        id: "subacct_2",
        label: "Personal Pro",
        priority: 2,
        runtime: "claude",
        status: "ready",
        usage: {
          cache_read_tokens: 0,
          input_tokens: 2_000,
          output_tokens: 800,
          requests: 3,
        },
      }),
    ];
    const patchCalls: { accountId: string; body: unknown }[] = [];
    const resetCalls: string[] = [];
    const deleteCalls: string[] = [];

    runtime.server
      .on("GET", collectionPath, () => buildPoolView(accounts, true))
      .on("PATCH", itemPath, ({ body, params }) => {
        const accountId = params.accountId ?? "";
        const patch = body as SubscriptionAccountUpdateRequest;
        patchCalls.push({ accountId, body: patch });
        accounts = accounts.map((item) =>
          item.id === accountId
            ? {
                ...item,
                ...(patch.priority !== undefined
                  ? { priority: patch.priority }
                  : {}),
                ...(patch.enabled !== undefined
                  ? {
                      enabled: patch.enabled,
                      status: patch.enabled ? "ready" : "disabled",
                    }
                  : {}),
              }
            : item,
        );
        return accounts.find((item) => item.id === accountId)!;
      })
      .on("POST", resetPath, ({ params }) => {
        const accountId = params.accountId ?? "";
        resetCalls.push(accountId);
        accounts = accounts.map((item) =>
          item.id === accountId
            ? {
                ...item,
                cooldown_until: undefined,
                last_error: undefined,
                status: "ready",
              }
            : item,
        );
        return accounts.find((item) => item.id === accountId)!;
      })
      .on("DELETE", itemPath, ({ params }) => {
        const accountId = params.accountId ?? "";
        deleteCalls.push(accountId);
        accounts = accounts.filter((item) => item.id !== accountId);
        return new Response(null, { status: 204 });
      });

    renderPanel(runtime);

    expect(await screen.findByText("Work Max")).toBeInTheDocument();
    expect(screen.getByText("Personal Pro")).toBeInTheDocument();
    expect(screen.getByText(/Resets in 1h 3[45]m/)).toBeInTheDocument();
    expect(
      screen.getByText("12 req · 24.0K in / 6.2K out"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Claude subscription quota resets soon"),
    ).toBeInTheDocument();

    // Raise priority on second profile
    fireEvent.click(
      screen.getByRole("button", { name: "Raise priority for Personal Pro" }),
    );
    await waitFor(() => {
      expect(patchCalls).toEqual([
        { accountId: "subacct_2", body: { priority: 1 } },
      ]);
    });

    // Reset cooldown on rate-limited profile
    fireEvent.click(
      screen.getByRole("button", { name: "Reset cooldown for Work Max" }),
    );
    await waitFor(() => {
      expect(resetCalls).toEqual(["subacct_1"]);
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Reset cooldown for Work Max" }),
      ).not.toBeInTheDocument();
    });

    // Remove second profile requires explicit confirmation dialog.
    const removePersonalPro = screen.getByRole("button", {
      name: "Remove Personal Pro",
    });
    fireEvent.click(removePersonalPro);
    expect(deleteCalls).toEqual([]);
    const cancelDialog = screen.getByRole("dialog", {
      name: "Remove Personal Pro?",
    });
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(deleteCalls).toEqual([]);
    expect(screen.getByText("Personal Pro")).toBeInTheDocument();

    fireEvent.click(removePersonalPro);
    const confirmDialog = screen.getByRole("dialog", {
      name: "Remove Personal Pro?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove account" }),
    );
    await waitFor(() => {
      expect(deleteCalls).toEqual(["subacct_2"]);
    });
    await waitFor(() => {
      expect(screen.queryByText("Personal Pro")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Removed Personal Pro from the subscription pool.",
    );
  });

  it("hides mutation controls for non-owner viewers", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", collectionPath, () =>
      buildPoolView(
        [sampleAccount({ id: "subacct_1", label: "Team Pool" })],
        false,
      ),
    );

    renderPanel(runtime);

    expect(await screen.findByText("Team Pool")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add account" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Remove/i }),
    ).not.toBeInTheDocument();
  });

  it("renders retry action on load error and toggles aria-expanded on Add account", async () => {
    const runtime = createTestTeamHubRuntime();
    let failGet = true;
    runtime.server.on("GET", collectionPath, () => {
      if (failGet) {
        return new Response(JSON.stringify({ message: "unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return buildPoolView([], true);
    });

    renderPanel(runtime);

    expect(
      await screen.findByText(/Couldn't load the subscription account pool/i),
    ).toBeInTheDocument();

    failGet = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText(/No extra subscription profiles yet/i),
    ).toBeInTheDocument();

    const addBtn = screen.getByRole("button", { name: "Add account" });
    expect(addBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(addBtn);
    const cancelButtons = screen.getAllByRole("button", { name: "Cancel" });
    expect(cancelButtons).toHaveLength(1);
    expect(cancelButtons[0]).toHaveAttribute("aria-expanded", "true");
  });

  it("defaults the add-account runtime selector to the ready host runtime without duplicate Cancel controls", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", collectionPath, () => buildPoolView([], true));

    renderPanel(runtime, "codex");

    expect(
      await screen.findByText(/No extra subscription profiles yet/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add account" }));
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    expect(screen.getByLabelText("Runtime")).toHaveValue("codex");
  });

  it("disambiguates Reset cooldown and Disable/Enable buttons per account in English and zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    const futureReset = new Date(Date.now() + 30 * 60 * 1_000).toISOString();
    const accounts: SubscriptionAccount[] = [
      sampleAccount({
        cooldown_until: futureReset,
        enabled: true,
        id: "subacct_primary",
        label: "Codex Work Pool",
        priority: 1,
        runtime: "codex",
        status: "rate_limited",
      }),
      sampleAccount({
        enabled: false,
        id: "subacct_backup",
        label: "Codex Backup Pool",
        priority: 2,
        runtime: "codex",
        status: "disabled",
      }),
    ];
    runtime.server.on("GET", collectionPath, () =>
      buildPoolView(accounts, true),
    );

    renderPanel(runtime, "codex");

    expect(
      await screen.findByRole("button", {
        name: "Reset cooldown for Codex Work Pool",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Disable Codex Work Pool" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Enable Codex Backup Pool" }),
    ).toBeInTheDocument();

    cleanup();
    await setLanguage("zh-CN");
    renderPanel(runtime, "codex");

    expect(
      await screen.findByRole("button", {
        name: zhCN.localModels.subscriptionPoolResetCooldownAria.replace(
          "{label}",
          "Codex Work Pool",
        ),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: zhCN.localModels.subscriptionPoolDisableAria.replace(
          "{label}",
          "Codex Work Pool",
        ),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: zhCN.localModels.subscriptionPoolEnableAria.replace(
          "{label}",
          "Codex Backup Pool",
        ),
      }),
    ).toBeInTheDocument();
  });

  it("manages native Antigravity Vault accounts with bucketed cooldowns, one-click switch, reorder, rename, and active removal guard", async () => {
    const runtime = createTestTeamHubRuntime();
    const geminiReset = new Date(Date.now() + 45 * 60 * 1_000).toISOString();
    const thirdPartyReset = new Date(
      Date.now() + 125 * 60 * 1_000,
    ).toISOString();
    let revision = "rev-10";
    let vaultAccounts: AntigravityNativeAccount[] = [
      sampleAntigravityAccount({
        bucket_cooldowns: { gemini: geminiReset },
        display_name: "Work Pro",
        email: "work@example.com",
        id: "agvacct_work000000000001",
        is_active: true,
        priority: 1,
        status: "rate_limited",
        usage: {
          cache_read_tokens: 0,
          input_tokens: 18_500,
          output_tokens: 4_100,
          requests: 9,
        },
      }),
      sampleAntigravityAccount({
        bucket_cooldowns: { "3p": thirdPartyReset },
        display_name: "Personal Backup",
        email: "personal@example.com",
        id: "agvacct_pers000000000002",
        is_active: false,
        priority: 2,
        status: "ready",
      }),
    ];

    const selectCalls: AntigravityNativeSelectRequest[] = [];
    const reorderCalls: AntigravityNativeReorderRequest[] = [];
    const patchCalls: { id: string; body: AntigravityNativeUpdateRequest }[] =
      [];
    const resetCalls: AntigravityNativeResetCooldownRequest[] = [];
    const deleteCalls: string[] = [];
    let saveCurrentCalls = 0;

    runtime.server
      .on("GET", collectionPath, () => buildPoolView([], true))
      .on("GET", antigravityCollectionPath, () =>
        buildVaultView(vaultAccounts, { revision }),
      )
      .on("POST", antigravitySaveCurrentPath, () => {
        saveCurrentCalls += 1;
        return buildVaultView(vaultAccounts, {
          deduplicated: true,
          revision,
          target_account_id: vaultAccounts[0]?.id,
        });
      })
      .on("POST", antigravitySelectPath, ({ body }) => {
        const req = body as AntigravityNativeSelectRequest;
        selectCalls.push(req);
        revision = "rev-11";
        vaultAccounts = vaultAccounts.map((item) => ({
          ...item,
          is_active: item.id === req.account_id,
        }));
        return buildVaultView(vaultAccounts, {
          changed: true,
          invalidated_ok: true,
          revision,
          target_account_id: req.account_id,
        });
      })
      .on("POST", antigravityReorderPath, ({ body }) => {
        const req = body as AntigravityNativeReorderRequest;
        reorderCalls.push(req);
        const byId = new Map(vaultAccounts.map((item) => [item.id, item]));
        vaultAccounts = req.account_ids.map((id, idx) => ({
          ...byId.get(id)!,
          priority: idx + 1,
        }));
        return buildVaultView(vaultAccounts, { revision });
      })
      .on("POST", antigravityResetCooldownPath, ({ body }) => {
        const req = body as AntigravityNativeResetCooldownRequest;
        resetCalls.push(req);
        vaultAccounts = vaultAccounts.map((item) =>
          item.id === req.account_id
            ? { ...item, bucket_cooldowns: undefined, status: "ready" }
            : item,
        );
        return buildVaultView(vaultAccounts, { revision });
      })
      .on("PATCH", antigravityItemPath, ({ body, params }) => {
        const accountId = params.accountId ?? "";
        const patch = body as AntigravityNativeUpdateRequest;
        patchCalls.push({ body: patch, id: accountId });
        vaultAccounts = vaultAccounts.map((item) =>
          item.id === accountId
            ? {
                ...item,
                ...(patch.display_name
                  ? { display_name: patch.display_name }
                  : {}),
                ...(patch.enabled !== undefined
                  ? {
                      enabled: patch.enabled,
                      status: patch.enabled ? "ready" : "disabled",
                    }
                  : {}),
              }
            : item,
        );
        return buildVaultView(vaultAccounts, { revision });
      })
      .on("DELETE", antigravityItemPath, ({ params }) => {
        const accountId = params.accountId ?? "";
        deleteCalls.push(accountId);
        vaultAccounts = vaultAccounts.filter((item) => item.id !== accountId);
        return buildVaultView(vaultAccounts, { revision });
      });

    renderPanel(runtime, "antigravity", { antigravityAvailable: true });

    // Top bar: current active account + macOS Keychain badge + independent buckets
    expect(
      await screen.findByText("Antigravity native accounts"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Saved in vault")).toBeInTheDocument();
    expect(screen.getAllByText("macOS Keychain").length).toBeGreaterThan(0);
    expect(screen.getByText(/Gemini · Cooling \(4[45]m/)).toBeInTheDocument();
    expect(screen.getByText("3P (Claude/GPT) · Ready")).toBeInTheDocument();
    expect(
      screen.getByText(/3P \(Claude\/GPT\) · Cooling \(2h 0?[45]m\)/),
    ).toBeInTheDocument();
    expect(screen.getByText("Gemini · Ready")).toBeInTheDocument();

    // Active account removal is protected with clear guidance
    const removeWorkBtn = screen.getByRole("button", {
      name: "Remove Work Pro",
    });
    expect(removeWorkBtn).toBeDisabled();
    expect(
      screen.getByText(
        "Switch to another account before removing the currently active account.",
      ),
    ).toBeInTheDocument();

    // Save current account
    fireEvent.click(
      screen.getByRole("button", { name: "Save current account" }),
    );
    await waitFor(() => {
      expect(saveCurrentCalls).toBe(1);
    });

    // One-click switch to Personal Backup
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Personal Backup" }),
    );
    await waitFor(() => {
      expect(selectCalls).toEqual([
        {
          account_id: "agvacct_pers000000000002",
          expected_revision: "rev-10",
        },
      ]);
    });
    await waitFor(() => {
      expect(
        screen.getAllByText(
          "Switched to Personal Backup. New conversations take effect immediately; active turns switch on the next message.",
        ).length,
      ).toBeGreaterThan(0);
    });

    // Reorder priority (move Personal Backup up)
    fireEvent.click(
      screen.getByRole("button", {
        name: "Raise priority for Personal Backup",
      }),
    );
    await waitFor(() => {
      expect(reorderCalls).toEqual([
        {
          account_ids: ["agvacct_pers000000000002", "agvacct_work000000000001"],
        },
      ]);
    });

    // Reset cooldown on Work Pro
    fireEvent.click(
      screen.getByRole("button", { name: "Reset cooldown for Work Pro" }),
    );
    await waitFor(() => {
      expect(resetCalls).toEqual([{ account_id: "agvacct_work000000000001" }]);
    });

    // Rename Work Pro
    fireEvent.click(screen.getByRole("button", { name: "Rename Work Pro" }));
    fireEvent.change(screen.getByLabelText("Account display name"), {
      target: { value: "Work Studio" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => {
      expect(patchCalls).toEqual([
        {
          body: { display_name: "Work Studio" },
          id: "agvacct_work000000000001",
        },
      ]);
    });

    // Now that Work Studio is no longer active, removing it opens ConfirmDialog
    const removeWorkStudio = screen.getByRole("button", {
      name: "Remove Work Studio",
    });
    expect(removeWorkStudio).toBeEnabled();
    fireEvent.click(removeWorkStudio);
    const dialog = screen.getByRole("dialog", { name: "Remove Work Studio?" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove account" }),
    );
    await waitFor(() => {
      expect(deleteCalls).toEqual(["agvacct_work000000000001"]);
    });
  });

  it("hides native Antigravity Vault for non-owner viewers and localizes zh-CN without forbidden copy", async () => {
    const runtime = createTestTeamHubRuntime();
    let vaultFetched = 0;
    runtime.server
      .on("GET", collectionPath, () => buildPoolView([], false))
      .on("GET", antigravityCollectionPath, () => {
        vaultFetched += 1;
        return buildVaultView([]);
      });

    renderPanel(runtime, "antigravity", { antigravityAvailable: true });
    expect(
      await screen.findByText(/No extra subscription profiles yet/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Antigravity native accounts"),
    ).not.toBeInTheDocument();
    expect(vaultFetched).toBe(0);

    // Owner view in zh-CN
    cleanup();
    await setLanguage("zh-CN");
    const ownerRuntime = createTestTeamHubRuntime();
    const geminiReset = new Date(Date.now() + 20 * 60 * 1_000).toISOString();
    ownerRuntime.server
      .on("GET", collectionPath, () => buildPoolView([], true))
      .on("GET", antigravityCollectionPath, () =>
        buildVaultView([
          sampleAntigravityAccount({
            bucket_cooldowns: { gemini: geminiReset },
            display_name: "Work Account",
            email: "work@example.com",
            id: "agvacct_zh00000000000001",
            is_active: true,
            priority: 1,
          }),
          sampleAntigravityAccount({
            display_name: "Backup Account",
            email: "backup@example.com",
            id: "agvacct_zh00000000000002",
            is_active: false,
            priority: 2,
          }),
        ]),
      );

    const { container } = renderPanel(ownerRuntime, "antigravity", {
      antigravityAvailable: true,
    });

    expect(
      await screen.findByRole("button", {
        name: zhCN.localModels.antigravityVaultSwitchAria.replace(
          "{label}",
          "Backup Account",
        ),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(zhCN.localModels.antigravityVaultHeading),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: zhCN.localModels.antigravityVaultSaveCurrent,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText(zhCN.localModels.subscriptionPoolStorageKeychain)
        .length,
    ).toBeGreaterThan(0);
    expect(container.textContent).not.toContain("\u667a\u80fd\u4f53");
    expect(container.textContent).not.toContain("!");
  });

  it("shows Reset cooldown on a ready Antigravity pool account that has an active partial bucket cooldown", async () => {
    const runtime = createTestTeamHubRuntime();
    const futureIso = new Date(Date.now() + 30 * 60 * 1_000).toISOString();
    let resetCalled = 0;
    runtime.server
      .on("GET", collectionPath, () =>
        buildPoolView(
          [
            sampleAccount({
              bucket_cooldowns: { gemini: futureIso },
              id: "subacct_partial_bucket",
              label: "Partial Cooldown AG",
              runtime: "antigravity",
              status: "ready",
            }),
          ],
          true,
        ),
      )
      .on("POST", resetPath, () => {
        resetCalled += 1;
        return Response.json(
          sampleAccount({
            bucket_cooldowns: {},
            id: "subacct_partial_bucket",
            label: "Partial Cooldown AG",
            runtime: "antigravity",
            status: "ready",
          }),
        );
      });

    renderPanel(runtime, "antigravity");

    const resetBtn = await screen.findByRole("button", {
      name: "Reset cooldown for Partial Cooldown AG",
    });
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(resetCalled).toBe(1);
    });
  });
});
