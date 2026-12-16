import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  AntigravityAccountsCard,
  type AntigravityRuntimeIdentity,
} from "./antigravity-accounts-card";
import type { AntigravityNativeVaultView } from "./antigravity-accounts-queries";

const tenantId = "tenant-northstar";
const computerId = "comp-studio";

function renderCard(options?: {
  offline?: boolean;
  response?:
    | AntigravityNativeVaultView
    | (() => AntigravityNativeVaultView | Response);
  runtime?: AntigravityRuntimeIdentity;
  simple?: boolean;
}) {
  const runtime = createTestTeamHubRuntime();
  let calls = 0;
  if (options?.response !== undefined) {
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/antigravity-accounts",
      () => {
        calls += 1;
        return typeof options.response === "function"
          ? options.response()
          : options.response!;
      },
    );
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AntigravityAccountsCard
          computerId={computerId}
          offline={options?.offline ?? false}
          runtime={options?.runtime}
          simpleMode={options?.simple}
          tenantId={tenantId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, getCalls: () => calls, queryClient };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("AntigravityAccountsCard", () => {
  it("renders Orca-managed accounts and quota buckets strictly read-only", async () => {
    const resetAt = new Date(Date.now() + 90 * 60_000).toISOString();
    const { container, getCalls, queryClient } = renderCard({
      response: {
        accounts: [
          {
            display_name: "Work Pro",
            email: "work@example.com",
            id: "orca-1",
            is_active: true,
            is_selected: true,
            quota_buckets: [
              {
                bucket: "gemini",
                id: "gemini-5h",
                used_percent: 25,
                window: "5h",
              },
              {
                bucket: "3p",
                id: "3p-5h",
                resets_at: resetAt,
                used_percent: 100,
                window: "5h",
              },
            ],
          },
          {
            display_name: "Personal",
            email: "personal@example.com",
            id: "orca-2",
            is_active: false,
            is_selected: false,
            quota_buckets: [
              {
                bucket: "gemini",
                id: "gemini-weekly",
                used_percent: 85,
                window: "weekly",
              },
            ],
          },
        ],
        computer_id: computerId,
        current_account: {
          account_id: "orca-1",
          display_name: "Work Pro",
          email: "work@example.com",
          present: true,
          storage_mode: "orca",
        },
        orca_installed: true,
        source: "orca",
        storage_mode: "orca",
        viewer_is_owner: true,
      },
    });

    expect(await screen.findByText("Work Pro")).toBeVisible();
    expect(screen.getByText("work@example.com")).toBeVisible();
    expect(screen.getByText("Personal")).toBeVisible();
    expect(screen.getByText("Orca")).toBeVisible();
    expect(screen.getByText("Active")).toBeVisible();
    expect(screen.getByText("Gemini · 5h · 25% used")).toBeVisible();
    expect(
      screen.getByText(/3P \(Claude\/GPT\) · 5h · Exhausted/u),
    ).toBeVisible();
    expect(screen.getByText("Gemini · 7d · 85% used")).toBeVisible();

    // Linear horizontal quota gauge bars render with semantic progressbar values.
    const quotaBars = screen.getAllByRole("progressbar");
    expect(quotaBars).toHaveLength(3);
    expect(quotaBars[0]).toHaveAttribute("aria-valuenow", "25");
    expect(quotaBars[1]).toHaveAttribute("aria-valuenow", "100");
    expect(quotaBars[2]).toHaveAttribute("aria-valuenow", "85");

    // Only a read-only Refresh button exists; zero mutation controls.
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName("Refresh");

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    fireEvent.click(buttons[0]!);
    await waitFor(() => {
      expect(getCalls()).toBe(2);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: localComputersQueryKey(tenantId),
    });

    // Uses data-theme status tokens without OS-media dark: classes.
    expect(container.innerHTML).not.toMatch(/\bdark:/u);
  });

  it("renders native single-account agy CLI fallback when Orca is not running", async () => {
    renderCard({
      response: {
        accounts: [],
        computer_id: computerId,
        current_account: {
          email: "solo@example.com",
          present: true,
          storage_mode: "keychain",
        },
        orca_installed: false,
        source: "native_single",
        storage_mode: "keychain",
        viewer_is_owner: true,
      },
    });

    expect(await screen.findByText("solo@example.com")).toBeVisible();
    expect(screen.getByText("agy CLI")).toBeVisible();
    expect(screen.getByText("Signed in")).toBeVisible();
    expect(screen.getByText(/follows automatically/u)).toBeVisible();
  });

  it("handles signed-out native state, offline computer, and forbidden owner check cleanly", async () => {
    const first = renderCard({
      response: {
        accounts: [],
        computer_id: computerId,
        current_account: {
          present: false,
          storage_mode: "file_store",
        },
        orca_installed: true,
        source: "native_single",
        storage_mode: "file_store",
        viewer_is_owner: true,
      },
    });

    expect(
      await screen.findByText(/No active Antigravity login detected/u),
    ).toBeVisible();
    expect(
      screen.getByText(/Open Orca to view all Orca-managed accounts/u),
    ).toBeVisible();
    first.unmount();

    const offlineView = renderCard({
      offline: true,
      response: () => {
        throw new Error("should not query while offline");
      },
    });
    expect(screen.getByText(/This computer is offline/u)).toBeVisible();
    expect(offlineView.getCalls()).toBe(0);
    offlineView.unmount();

    const forbiddenView = renderCard({
      response: () =>
        Response.json(
          { error: { code: "FORBIDDEN", message: "Owner only" } },
          { status: 403 },
        ),
    });
    await waitFor(() => {
      expect(forbiddenView.container.firstChild).toBeNull();
    });
  });

  it("renders clean zh-CN copy with zero forbidden terms or exclamation marks", async () => {
    await setLanguage("zh-CN");
    const { container } = renderCard({
      response: {
        accounts: [],
        computer_id: computerId,
        current_account: {
          email: "dev@example.com",
          present: true,
          storage_mode: "keychain",
        },
        orca_installed: false,
        source: "native_single",
        storage_mode: "keychain",
        viewer_is_owner: true,
      },
    });

    expect(await screen.findByText("dev@example.com")).toBeVisible();
    const text = container.textContent ?? "";
    expect(text).toContain(zhCN.localModels.antigravityAccountsHeading);
    expect(text).toContain(zhCN.localModels.antigravityCurrentLabel);
    expect(text).not.toContain("\u667a\u80fd\u4f53");
    expect(text).not.toMatch(/[!！]/u);
  });

  it("highlights custom CLI override account even when host Orca shows another active account", async () => {
    const overrideRuntime: AntigravityRuntimeIdentity = {
      account_email: "oldwinter9@gmail.com",
      executable_override: "~/.lingerx/tools/agy-locked",
      executable_override_source: "env",
    };
    const response: AntigravityNativeVaultView = {
      accounts: [
        {
          display_name: "Host Orca Account",
          email: "oldwinter102@gmail.com",
          id: "orca-host",
          is_active: true,
          is_selected: true,
          quota_buckets: [],
        },
      ],
      computer_id: computerId,
      current_account: {
        account_id: "orca-host",
        display_name: "Host Orca Account",
        email: "oldwinter102@gmail.com",
        present: true,
        storage_mode: "orca",
      },
      orca_installed: true,
      source: "orca",
      storage_mode: "orca",
      viewer_is_owner: true,
    };

    const standard = renderCard({ response, runtime: overrideRuntime });
    expect(await screen.findByText("oldwinter102@gmail.com")).toBeVisible();
    const callout = standard.container.querySelector(
      "[data-antigravity-runtime-override]",
    );
    expect(callout).not.toBeNull();
    expect(callout).toHaveTextContent("oldwinter9@gmail.com");
    expect(callout).toHaveTextContent("~/.lingerx/tools/agy-locked");
    expect(callout).toHaveTextContent("LINGER_ANTIGRAVITY_PATH");
    standard.unmount();

    await setLanguage("zh-CN");
    const simpleZh = renderCard({
      response,
      runtime: overrideRuntime,
      simple: true,
    });
    expect(await screen.findByText("oldwinter102@gmail.com")).toBeVisible();
    const zhCallout = simpleZh.container.querySelector(
      "[data-antigravity-runtime-override]",
    );
    expect(zhCallout).toHaveTextContent("oldwinter9@gmail.com");
    expect(zhCallout).toHaveTextContent("~/.lingerx/tools/agy-locked");
    // Simple mode omits the technical env-var note paragraph.
    expect(zhCallout).not.toHaveTextContent("LINGER_ANTIGRAVITY_PATH");
  });

  it("prefers the active account over an earlier selected account when checking runtime identity mismatch", async () => {
    const view = renderCard({
      response: {
        accounts: [
          {
            display_name: "Selected Account A",
            email: "selected-a@example.com",
            id: "orca-a",
            is_active: false,
            is_selected: true,
            quota_buckets: [],
          },
          {
            display_name: "Active Account B",
            email: "active-b@example.com",
            id: "orca-b",
            is_active: true,
            is_selected: false,
            quota_buckets: [],
          },
        ],
        computer_id: computerId,
        current_account: {
          account_id: "orca-b",
          display_name: "Active Account B",
          email: "active-b@example.com",
          present: true,
          storage_mode: "orca",
        },
        orca_installed: true,
        source: "orca",
        storage_mode: "orca",
        viewer_is_owner: true,
      },
      runtime: {
        account_email: "active-b@example.com",
      },
    });

    expect(await screen.findByText("Active Account B")).toBeVisible();
    // Must not falsely trigger mismatch against selected-a@example.com when active-b matches.
    expect(
      view.container.querySelector("[data-antigravity-runtime-mismatch]"),
    ).toBeNull();
    view.unmount();

    // When no account is marked is_active, fall back to is_selected for mismatch comparison.
    const fallbackView = renderCard({
      response: {
        accounts: [
          {
            display_name: "Selected Account A",
            email: "selected-a@example.com",
            id: "orca-a",
            is_active: false,
            is_selected: true,
            quota_buckets: [],
          },
        ],
        computer_id: computerId,
        current_account: {
          account_id: "orca-a",
          display_name: "Selected Account A",
          email: "selected-a@example.com",
          present: true,
          storage_mode: "orca",
        },
        orca_installed: true,
        source: "orca",
        storage_mode: "orca",
        viewer_is_owner: true,
      },
      runtime: {
        account_email: "other-runtime@example.com",
      },
    });
    expect(await screen.findByText("Selected Account A")).toBeVisible();
    expect(
      fallbackView.container.querySelector(
        "[data-antigravity-runtime-mismatch]",
      ),
    ).toHaveTextContent("other-runtime@example.com");
  });

  it("does not mark the host as signed in when current_account.present is false even if a wrapper account is active", async () => {
    const view = renderCard({
      response: {
        accounts: [],
        computer_id: computerId,
        current_account: {
          present: false,
          storage_mode: "file_store",
        },
        orca_installed: false,
        source: "native_single",
        storage_mode: "file_store",
        viewer_is_owner: true,
      },
      runtime: {
        account_email: "wrapper-only@example.com",
        executable_override: "~/.lingerx/tools/agy-locked",
        executable_override_source: "env",
      },
    });

    expect(
      await screen.findByText(/No active Antigravity login detected/u),
    ).toBeVisible();
    const overrideCallout = view.container.querySelector(
      "[data-antigravity-runtime-override]",
    );
    expect(overrideCallout).toHaveTextContent("wrapper-only@example.com");
    const hostSection = view.container.querySelector(
      "[data-antigravity-current]",
    );
    expect(hostSection).not.toBeNull();
    expect(hostSection).not.toHaveTextContent("wrapper-only@example.com");
    expect(hostSection).not.toHaveTextContent("Signed in");
  });
});
