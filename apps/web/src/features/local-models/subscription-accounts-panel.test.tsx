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

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  formatCountdown,
  SubscriptionAccountsPanel,
} from "./subscription-accounts-panel";
import type {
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

function renderPanel(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  defaultRuntime?: SubscriptionAccount["runtime"],
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <SubscriptionAccountsPanel
          computerId={computerId}
          defaultRuntime={defaultRuntime}
          disabled={false}
          tenantId={tenantId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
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
});
