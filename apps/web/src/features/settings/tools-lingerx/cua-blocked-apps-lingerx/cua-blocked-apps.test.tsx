// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import cuaBlockedZhCn from "@/i18n/locales/lingerx/cua-blocked-apps.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  blockedAppDedupKey,
  hasBlockedAppEntry,
  mapPrivacyExclusionsToBlockedInputs,
  mergeBlockedAppInputs,
  toUserEntryInputs,
} from "./cua-blocked-apps-presets";
import type { CuaBlockedAppEntry } from "./cua-blocked-apps-queries";
import { CuaBlockedAppsSection } from "./cua-blocked-apps-section";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

const SYSTEM_ENTRIES: CuaBlockedAppEntry[] = [
  {
    id: "system-macos-system-settings",
    label: "System Settings",
    match_kind: "bundle_id",
    pattern: "com.apple.systempreferences",
    source: "system",
  },
  {
    id: "system-macos-keychain-access",
    label: "Keychain Access",
    match_kind: "bundle_id",
    pattern: "com.apple.keychainaccess",
    source: "system",
  },
];

function renderSection(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  props?: Partial<{
    readonly computerId: string;
    readonly isLocalDesktopComputer: boolean;
    readonly isOnline: boolean;
    readonly platform: "darwin" | "windows" | "linux";
  }>,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <CuaBlockedAppsSection
          computerId={props?.computerId ?? "comp-online"}
          isLocalDesktopComputer={props?.isLocalDesktopComputer ?? false}
          isOnline={props?.isOnline ?? true}
          platform={props?.platform ?? "darwin"}
          tenantId="tenant-northstar"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("CuaBlockedAppsSection", () => {
  it("supports preset add, running-apps picker, manual add with dedup, intercept receipt preview, and remove", async () => {
    const runtime = createTestTeamHubRuntime();
    let storedEntries: CuaBlockedAppEntry[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ params }) => ({
        computer_id: params.computerId!,
        online: true,
        fail_closed: false,
        system_entries: SYSTEM_ENTRIES,
        entries: storedEntries,
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ body, params }) => {
        const incoming = (
          body as { entries: Array<Partial<CuaBlockedAppEntry>> }
        ).entries;
        storedEntries = incoming.map((item, idx) => ({
          id: item.id ?? `saved-${idx + 1}`,
          label: item.label ?? item.pattern ?? "App",
          match_kind: item.match_kind ?? "process_name",
          pattern: (item.pattern ?? "").toLowerCase(),
          source: item.source ?? "custom",
        }));
        return {
          computer_id: params.computerId!,
          online: true,
          fail_closed: false,
          system_entries: SYSTEM_ENTRIES,
          entries: storedEntries,
        };
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps/running",
      ({ params }) => ({
        computer_id: params.computerId!,
        platform: "darwin",
        apps: [
          {
            label: "WeChat",
            match_kind: "bundle_id",
            pattern: "com.tencent.xinWeChat",
          },
        ],
      }),
    );

    renderSection(runtime);

    // Read-only system protection badges render without remove buttons.
    expect(
      await screen.findByTestId(
        "cua-blocked-system-badge-system-macos-keychain-access",
      ),
    ).toHaveTextContent("Keychain Access");

    // 1. Add 1Password via one-click preset.
    fireEvent.click(screen.getByTestId("cua-blocked-preset-1password"));
    expect(
      await screen.findByTestId("cua-blocked-row-preset-1password"),
    ).toHaveTextContent("1Password");

    // 2. Open running-apps picker and add WeChat.
    fireEvent.click(screen.getByTestId("cua-blocked-open-picker"));
    expect(
      await screen.findByTestId("cua-blocked-picker-list"),
    ).toHaveTextContent("WeChat");
    fireEvent.click(
      screen.getByTestId("cua-blocked-picker-add-com.tencent.xinwechat"),
    );
    await waitFor(() => {
      expect(storedEntries).toHaveLength(2);
    });

    // 3. Manual add rejects duplicates and wildcards, then accepts a valid app.
    fireEvent.click(screen.getByTestId("cua-blocked-toggle-manual"));
    const input = screen.getByTestId("cua-blocked-manual-input");
    fireEvent.change(input, { target: { value: "*" } });
    fireEvent.click(screen.getByTestId("cua-blocked-manual-submit"));
    expect(screen.getByTestId("cua-blocked-manual-error")).toHaveTextContent(
      "without wildcards",
    );

    fireEvent.change(input, { target: { value: "COM.1PASSWORD.1PASSWORD" } });
    fireEvent.click(screen.getByTestId("cua-blocked-manual-submit"));
    expect(screen.getByTestId("cua-blocked-manual-error")).toHaveTextContent(
      "already on your blocked list",
    );

    fireEvent.change(input, { target: { value: "MyBank" } });
    fireEvent.click(screen.getByTestId("cua-blocked-manual-submit"));
    await waitFor(() => {
      expect(storedEntries).toHaveLength(3);
    });

    // 4. Preview intercepted receipt shows human-friendly message.
    fireEvent.click(
      screen.getByTestId("cua-blocked-test-receipt-preset-1password"),
    );
    expect(
      screen.getByTestId("cua-blocked-intercept-receipt"),
    ).toHaveTextContent(
      'You blocked "1Password" from assistant access; this view/action was automatically intercepted.',
    );

    // 5. Remove 1Password entry.
    fireEvent.click(screen.getByTestId("cua-blocked-remove-preset-1password"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("cua-blocked-row-preset-1password"),
      ).toBeNull();
    });
  });

  it("degrades honestly when computer is offline without mutating", async () => {
    const runtime = createTestTeamHubRuntime();
    let getCalls = 0;
    let putCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      () => {
        getCalls += 1;
        return {
          computer_id: "comp-offline",
          online: false,
          fail_closed: false,
          system_entries: [],
          entries: [],
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      () => {
        putCalls += 1;
        return {
          computer_id: "comp-offline",
          online: false,
          fail_closed: false,
          system_entries: [],
          entries: [],
        };
      },
    );

    renderSection(runtime, { computerId: "comp-offline", isOnline: false });
    expect(screen.getByTestId("cua-blocked-apps-offline")).toBeVisible();
    expect(screen.queryByTestId("cua-blocked-preset-1password")).toBeNull();
    expect(getCalls).toBe(0);
    expect(putCalls).toBe(0);
  });

  it("imports Point & Chat Privacy Shield exclusions one-way without mutating original rules", async () => {
    const updateSettings = vi.fn();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      version: "0.90.0",
      pointChat: {
        getSettings: async () => ({
          settings: {
            enabled: true,
            shortcut: "CommandOrControl+Shift+Space",
            includeScreenshot: true,
            includeSurroundingContext: true,
            defaultAgentActorId: "",
            privacyExclusions: [
              { id: "ex-1", pattern: "KeePassXC", policy: "block_all" },
              {
                id: "ex-2",
                pattern: "com.apple.Passwords",
                policy: "no_screenshot",
              },
            ],
          },
          shortcutRegistered: true,
          coreModuleSuspended: false,
        }),
        updateSettings,
      },
    };

    const runtime = createTestTeamHubRuntime();
    let savedPayload: Array<Partial<CuaBlockedAppEntry>> = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ params }) => ({
        computer_id: params.computerId!,
        online: true,
        fail_closed: false,
        system_entries: SYSTEM_ENTRIES,
        entries: [],
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ body, params }) => {
        savedPayload = (body as { entries: Array<Partial<CuaBlockedAppEntry>> })
          .entries;
        return {
          computer_id: params.computerId!,
          online: true,
          fail_closed: false,
          system_entries: SYSTEM_ENTRIES,
          entries: savedPayload.map((e, i) => ({
            id: e.id ?? `imp-${i}`,
            label: e.label ?? e.pattern ?? "",
            match_kind: e.match_kind ?? "process_name",
            pattern: e.pattern ?? "",
            source: e.source ?? "imported_privacy_shield",
          })),
        };
      },
    );

    renderSection(runtime, { isLocalDesktopComputer: true });
    const importBtn = await screen.findByTestId(
      "cua-blocked-import-privacy-shield",
    );
    fireEvent.click(importBtn);

    await waitFor(() => {
      expect(savedPayload).toHaveLength(2);
    });
    expect(savedPayload[0]?.source).toBe("imported_privacy_shield");
    expect(savedPayload[1]?.source).toBe("imported_privacy_shield");
    expect(updateSettings).not.toHaveBeenCalled();
    expect(screen.getByTestId("cua-blocked-status-notice")).toHaveTextContent(
      "Imported 2 apps from Privacy Shield.",
    );
  });

  it("renders zh-CN copy and intercepted receipt cleanly via shard", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ params }) => ({
        computer_id: params.computerId!,
        online: true,
        fail_closed: false,
        system_entries: SYSTEM_ENTRIES,
        entries: [
          {
            id: "preset-1password",
            label: "1Password",
            match_kind: "bundle_id",
            pattern: "com.1password.1password",
            source: "preset",
          },
        ],
      }),
    );

    renderSection(runtime);
    expect(
      await screen.findByText(cuaBlockedZhCn.cuaBlockedApps.sectionTitle),
    ).toBeVisible();
    fireEvent.click(
      await screen.findByTestId("cua-blocked-test-receipt-preset-1password"),
    );
    expect(
      screen.getByTestId("cua-blocked-intercept-receipt"),
    ).toHaveTextContent(
      cuaBlockedZhCn.cuaBlockedApps.interceptReceiptMessage.replace(
        "{app}",
        "1Password",
      ),
    );
  });

  it("handles null and [null] payloads across entries, system_entries, running apps, and preset helpers under StrictMode", async () => {
    // Helper-level resilience against malformed runtime arrays.
    expect(blockedAppDedupKey("bundle_id", null as unknown as string)).toBe(
      "bundle_id\0",
    );
    expect(
      hasBlockedAppEntry(
        [
          null,
          { match_kind: "bundle_id", pattern: "com.example.App" },
        ] as never,
        "bundle_id",
        "com.example.app",
      ),
    ).toBe(true);
    expect(toUserEntryInputs([null] as never)).toEqual([]);
    expect(
      mergeBlockedAppInputs([null] as never, [null] as never).addedCount,
    ).toBe(0);
    expect(
      mapPrivacyExclusionsToBlockedInputs(
        [null, { pattern: 42 }] as never,
        "darwin",
      ),
    ).toEqual([]);

    const scenarios: Array<{
      readonly entries: unknown;
      readonly system_entries: unknown;
      readonly runningApps: unknown;
      readonly expectRowId?: string;
      readonly expectPickerText?: string;
    }> = [
      { entries: [null], runningApps: null, system_entries: [] },
      { entries: [], runningApps: [null], system_entries: [null] },
      {
        entries: [
          null,
          {
            id: "preset-1password",
            label: "1Password",
            match_kind: "bundle_id",
            pattern: "com.1password.1password",
            source: "preset",
          },
        ],
        expectPickerText: "WeChat",
        expectRowId: "cua-blocked-row-preset-1password",
        runningApps: [
          null,
          {
            label: "WeChat",
            match_kind: "bundle_id",
            pattern: "com.tencent.xinWeChat",
          },
        ],
        system_entries: [null, SYSTEM_ENTRIES[0]],
      },
    ];

    for (const scenario of scenarios) {
      cleanup();
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
        ({ params }) => ({
          computer_id: params.computerId!,
          entries: scenario.entries as CuaBlockedAppEntry[],
          fail_closed: false,
          online: true,
          system_entries: scenario.system_entries as CuaBlockedAppEntry[],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps/running",
        ({ params }) => ({
          apps: scenario.runningApps as never,
          computer_id: params.computerId!,
          platform: "darwin",
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <CuaBlockedAppsSection
                computerId="comp-null-test"
                isOnline
                platform="darwin"
                tenantId="tenant-northstar"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      if (scenario.expectRowId) {
        expect(await screen.findByTestId(scenario.expectRowId)).toBeVisible();
      } else {
        expect(
          await screen.findByTestId("cua-blocked-apps-empty"),
        ).toBeVisible();
      }

      fireEvent.click(screen.getByTestId("cua-blocked-open-picker"));
      if (scenario.expectPickerText) {
        expect(
          await screen.findByTestId("cua-blocked-picker-list"),
        ).toHaveTextContent(scenario.expectPickerText);
      } else {
        expect(
          await screen.findByTestId("cua-blocked-picker-panel"),
        ).toBeVisible();
        await waitFor(() => {
          expect(screen.queryByTestId("cua-blocked-picker-list")).toBeNull();
        });
      }
    }
  });

  it("blocks same-tick double-clicks across preset, remove, manual, picker, and recover writes and releases the lock on failure under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let storedEntries: CuaBlockedAppEntry[] = [];
    let failClosed = true;
    let putCalls = 0;
    let resolvePendingPut: ((value: unknown) => void) | null = null;
    let rejectPendingPut: ((error: Error) => void) | null = null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps",
      ({ params }) => ({
        computer_id: params.computerId!,
        entries: storedEntries,
        fail_closed: failClosed,
        online: true,
        system_entries: SYSTEM_ENTRIES,
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/cua-blocked-apps/running",
      ({ params }) => ({
        apps: [
          {
            label: "WeChat",
            match_kind: "bundle_id",
            pattern: "com.tencent.xinWeChat",
          },
        ],
        computer_id: params.computerId!,
        platform: "darwin",
      }),
    );

    runtime.client.api.PUT = vi.fn((_path: unknown, init: unknown) => {
      putCalls += 1;
      const body = (
        init as { body: { entries: Array<Partial<CuaBlockedAppEntry>> } }
      ).body;
      const snapshot = body.entries.map((item, idx) => ({
        id: item.id ?? `saved-${idx + 1}`,
        label: item.label ?? item.pattern ?? "App",
        match_kind: item.match_kind ?? "process_name",
        pattern: (item.pattern ?? "").toLowerCase(),
        source: item.source ?? "custom",
      }));
      return new Promise((resolve, reject) => {
        resolvePendingPut = (value) => {
          storedEntries = snapshot;
          failClosed = false;
          resolve(value);
        };
        rejectPendingPut = reject;
      });
    }) as typeof runtime.client.api.PUT;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CuaBlockedAppsSection
              computerId="comp-lock-test"
              isOnline
              platform="darwin"
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // 1. Same-tick double-click on fail-closed Recover fires strictly 1 PUT.
    const recoverBtn = await screen.findByTestId(
      "cua-blocked-apps-recover-btn",
    );
    await act(async () => {
      recoverBtn.click();
      recoverBtn.click();
    });
    expect(putCalls).toBe(1);
    await act(async () => {
      resolvePendingPut?.({
        data: {
          computer_id: "comp-lock-test",
          entries: [],
          fail_closed: false,
          online: true,
          system_entries: SYSTEM_ENTRIES,
        },
        response: new Response(null, { status: 200 }),
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("cua-blocked-apps-fail-closed")).toBeNull(),
    );

    // 2. Same-tick double-click on preset fires strictly 1 PUT, then rejects and releases lock for retry.
    const presetBtn = screen.getByTestId("cua-blocked-preset-1password");
    await act(async () => {
      presetBtn.click();
      presetBtn.click();
    });
    expect(putCalls).toBe(2);
    await act(async () => {
      rejectPendingPut?.(new Error("transient save failure"));
    });
    expect(await screen.findByTestId("cua-blocked-save-error")).toBeVisible();

    // Retry after rejection succeeds and still blocks same-tick double-click.
    await act(async () => {
      presetBtn.click();
      presetBtn.click();
    });
    expect(putCalls).toBe(3);
    await act(async () => {
      resolvePendingPut?.({
        data: {
          computer_id: "comp-lock-test",
          entries: [
            {
              id: "preset-1password",
              label: "1Password",
              match_kind: "bundle_id",
              pattern: "com.1password.1password",
              source: "preset",
            },
          ],
          fail_closed: false,
          online: true,
          system_entries: SYSTEM_ENTRIES,
        },
        response: new Response(null, { status: 200 }),
      });
    });
    expect(
      await screen.findByTestId("cua-blocked-row-preset-1password"),
    ).toBeVisible();

    // 3. Same-tick double-click on running picker add fires strictly 1 PUT.
    fireEvent.click(screen.getByTestId("cua-blocked-open-picker"));
    const pickerAdd = await screen.findByTestId(
      "cua-blocked-picker-add-com.tencent.xinwechat",
    );
    await act(async () => {
      pickerAdd.click();
      pickerAdd.click();
    });
    expect(putCalls).toBe(4);
    await act(async () => {
      resolvePendingPut?.({
        data: {
          computer_id: "comp-lock-test",
          entries: [
            {
              id: "preset-1password",
              label: "1Password",
              match_kind: "bundle_id",
              pattern: "com.1password.1password",
              source: "preset",
            },
            {
              id: "picker-wechat",
              label: "WeChat",
              match_kind: "bundle_id",
              pattern: "com.tencent.xinwechat",
              source: "picker",
            },
          ],
          fail_closed: false,
          online: true,
          system_entries: SYSTEM_ENTRIES,
        },
        response: new Response(null, { status: 200 }),
      });
    });

    // 4. Same-tick double-click on Remove fires strictly 1 PUT.
    const removeBtn = await screen.findByTestId(
      "cua-blocked-remove-preset-1password",
    );
    await act(async () => {
      removeBtn.click();
      removeBtn.click();
    });
    expect(putCalls).toBe(5);
    await act(async () => {
      resolvePendingPut?.({
        data: {
          computer_id: "comp-lock-test",
          entries: [
            {
              id: "picker-wechat",
              label: "WeChat",
              match_kind: "bundle_id",
              pattern: "com.tencent.xinwechat",
              source: "picker",
            },
          ],
          fail_closed: false,
          online: true,
          system_entries: SYSTEM_ENTRIES,
        },
        response: new Response(null, { status: 200 }),
      });
    });
    await waitFor(() =>
      expect(
        screen.queryByTestId("cua-blocked-row-preset-1password"),
      ).toBeNull(),
    );
  });
});
