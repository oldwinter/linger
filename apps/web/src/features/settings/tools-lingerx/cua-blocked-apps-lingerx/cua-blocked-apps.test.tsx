// @vitest-environment jsdom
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
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import cuaBlockedZhCn from "@/i18n/locales/lingerx/cua-blocked-apps.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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
});
