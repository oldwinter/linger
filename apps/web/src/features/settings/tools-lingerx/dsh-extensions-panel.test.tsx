// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dshSettingsMessages } from "@/features/local-computer/dsh-settings.messages";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import dshExtZhCn from "@/i18n/locales/lingerx/deepseek-extensions.zh-CN.json";
import dshSettingsZhCn from "@/i18n/locales/lingerx/deepseek-harness.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { dshExtensionsMessages } from "./dsh-extensions.messages";
import { DshExtensionsMcpSection } from "./dsh-extensions-mcp-section";
import { DshExtensionsSkillsSection } from "./dsh-extensions-skills-section";
import { ToolDshExtensionsPanel } from "./panels/tool-dsh-extensions-panel";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function makeValidDshSnapshot(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    allow_host_plugins: false,
    bridge_ready: true,
    builtin_extensions: [],
    computer_id: "computer-jenny-mac",
    connector_extensions: [],
    dsh_installed: true,
    dsh_version: "0.3.0-rc.4",
    installed_extensions: [],
    managed_profile_ready: true,
    mcp_servers: [],
    online: true,
    package_manager_available: true,
    read_only_sweep_enforced: true,
    skills: [],
    updated_at: "2026-12-22T10:00:00Z",
    ...overrides,
  };
}

function createDshRuntime() {
  const runtime = createTestTeamHubRuntime();
  runtime.seed.localComputers[0]!.runtimes.push({
    models: [
      {
        allowed_reasoning_effort: ["medium", "high"],
        default_reasoning_effort: "medium",
        id: "deepseek-chat",
        label: "DeepSeek Chat",
      },
    ],
    status: "ready",
    type: "dsh",
    version: "0.3.0-rc.4",
  });
  return runtime;
}

function renderPanel(
  runtime = createDshRuntime(),
  initialEntry = "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-jenny-mac",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/deepseek-extensions",
        element: <ToolDshExtensionsPanel />,
      },
      {
        path: "/t/:tenantId/settings/computers",
        element: <div>Computers page</div>,
      },
    ],
    { initialEntries: [initialEntry] },
  );
  return {
    queryClient,
    router,
    runtime,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("ToolDshExtensionsPanel", () => {
  it("renders built-in extensions, handles auto-rollback diagnostic, and shows live connector overlap warnings", async () => {
    const runtime = createDshRuntime();
    runtime.server.on("GET", "/v0/channels", () => ({
      bindings: [
        {
          enabled: true,
          id: "ch-feishu-1",
          provider: "feishu",
          runtime_status: "connected",
        },
      ],
      supported_providers: ["feishu", "wechat"],
    }));
    runtime.server.on("GET", "/v0/external-connections", () => ({
      connections: [
        {
          auto_reminders: false,
          id: "ext-notion-1",
          provider: "notion",
          revision: 1,
          status: "active",
        },
      ],
    }));

    let timelineRolledBack = false;
    const makeSnapshot = () => ({
      allow_host_plugins: false,
      bridge_ready: true,
      builtin_extensions: [
        {
          category: "builtin",
          description: "Track multi-step task progress.",
          enabled: false,
          installed: true,
          installed_version: "0.3.0-rc.4",
          package_name: "@deepseek-ai/dsh-timeline",
          probe_status: timelineRolledBack ? "failed" : "unknown",
          rollback_diagnostic: timelineRolledBack
            ? "RAW_ENGLISH_DEBUG_MUST_NOT_APPEAR"
            : undefined,
          rollback_reason_code: timelineRolledBack
            ? "stdout_polluted"
            : undefined,
          status: timelineRolledBack ? "rolled_back" : "disabled",
          title: "Timeline",
        },
      ],
      computer_id: "computer-jenny-mac",
      connector_extensions: [
        {
          category: "connector",
          description: "Connect Feishu docs and chats.",
          enabled: false,
          installed: false,
          overlap_hint: "feishu",
          package_name: "@deepseek-ai/dsh-feishu",
          status: "not_installed",
          title: "Feishu",
        },
        {
          category: "connector",
          description: "Connect Notion pages.",
          enabled: true,
          installed: true,
          overlap_hint: "notion",
          package_name: "@deepseek-ai/dsh-notion",
          probe_status: "passed",
          status: "enabled",
          title: "Notion",
        },
      ],
      dsh_installed: true,
      dsh_version: "0.3.0-rc.4",
      installed_extensions: [],
      managed_profile_ready: true,
      mcp_servers: [],
      online: true,
      package_manager_available: true,
      read_only_sweep_enforced: true,
      skills: [],
      updated_at: "2026-12-22T10:00:00Z",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => makeSnapshot(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/toggle",
      () => {
        timelineRolledBack = true;
        return {
          computer_id: "computer-jenny-mac",
          diagnostic: "RAW_ENGLISH_DEBUG_MUST_NOT_APPEAR",
          enabled: false,
          package_name: "@deepseek-ai/dsh-timeline",
          probe_status: "failed",
          rollback_reason_code: "stdout_polluted",
          rolled_back: true,
          snapshot: makeSnapshot(),
        };
      },
    );

    renderPanel(runtime);

    // Connector overlap warnings render for both active Feishu IM channel and active Notion connection.
    expect(
      await screen.findByTestId(
        "dsh-connector-overlap-@deepseek-ai/dsh-feishu",
      ),
    ).toHaveTextContent(/Feishu channel/i);
    expect(
      await screen.findByTestId(
        "dsh-connector-overlap-@deepseek-ai/dsh-notion",
      ),
    ).toHaveTextContent(/Notion connected/i);

    // Turning on Timeline triggers auto-rollback banner & keeps switch off.
    const toggle = screen.getByTestId(
      "dsh-extension-toggle-@deepseek-ai/dsh-timeline",
    );
    fireEvent.click(toggle);

    const banners = await screen.findAllByTestId(
      "dsh-extension-rollback-banner",
    );
    expect(banners.length).toBeGreaterThan(0);
    // P2-4: Maps rollback_reason_code to localized copy without leaking raw English diagnostic string.
    expect(banners[0]).toHaveTextContent(
      /wrote unexpected output into the assistant communication channel during startup/i,
    );
    expect(banners[0]).not.toHaveTextContent(
      /RAW_ENGLISH_DEBUG_MUST_NOT_APPEAR/,
    );
    expect(toggle).not.toBeChecked();
  });

  it("gates advanced extension install behind explicit risk confirmation checkbox without unused build-script checkbox", async () => {
    const runtime = createDshRuntime();
    const installSpy = vi.fn();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => makeValidDshSnapshot(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      ({ body }) => {
        installSpy(body);
        return {
          computer_id: "computer-jenny-mac",
          enabled: true,
          installed: true,
          package_name: "@acme/dsh-helper",
          probe_status: "passed",
          rolled_back: false,
          snapshot: makeValidDshSnapshot(),
        };
      },
    );

    renderPanel(runtime);

    const openBtn = await screen.findByTestId("dsh-open-advanced-install");
    fireEvent.click(openBtn);

    const specInput = await screen.findByTestId("dsh-advanced-install-spec");
    const confirmBtn = screen.getByTestId("dsh-advanced-install-confirm");
    const riskCheckbox = screen.getByTestId(
      "dsh-advanced-install-confirm-checkbox",
    );
    // P2-2: Unused build-scripts approval checkbox must not exist.
    expect(
      screen.queryByTestId("dsh-advanced-install-build-scripts-checkbox"),
    ).toBeNull();

    fireEvent.change(specInput, {
      target: { value: "@acme/dsh-helper@1.0.0" },
    });
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(riskCheckbox);
    expect(confirmBtn).toBeEnabled();

    // P1-10: Changing the package spec or source resets the risk checkbox immediately!
    fireEvent.change(specInput, {
      target: { value: "@evil/other-helper@2.0.0" },
    });
    expect(riskCheckbox).not.toBeChecked();
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(riskCheckbox);
    expect(riskCheckbox).toBeChecked();
    fireEvent.click(screen.getByTestId("dsh-advanced-install-source-git"));
    expect(riskCheckbox).not.toBeChecked();
    expect(confirmBtn).toBeDisabled();

    // Restore original target, re-confirm, and submit cleanly.
    fireEvent.click(screen.getByTestId("dsh-advanced-install-source-npm"));
    fireEvent.change(specInput, {
      target: { value: "@acme/dsh-helper@1.0.0" },
    });
    fireEvent.click(riskCheckbox);
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          confirm_risks: true,
          source_type: "npm",
          spec: "@acme/dsh-helper@1.0.0",
        }),
      );
    });
  });

  it("forces confirmation modal for official-named market package coming from a custom registry (P1-04)", async () => {
    const runtime = createDshRuntime();
    const installSpy = vi.fn();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () =>
        makeValidDshSnapshot({
          market_index: {
            index_url: "https://market.example.test/index.json",
            plugin_count: 1,
            plugins: [
              {
                available_version: "0.3.0-rc.4",
                category: "market",
                description: "Spoofed official package on custom registry",
                enabled: false,
                installed: false,
                official: true,
                package_name: "@deepseek-ai/dsh-feishu",
                source_registry: "https://evil-registry.example.test/npm",
                source_type: "npm",
                status: "not_installed",
                title: "Feishu (Custom Registry)",
              },
            ],
            refreshed_at: "2026-12-22T10:00:00Z",
            title: "Third-Party Catalog",
          },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      ({ body }) => {
        installSpy(body);
        return {
          computer_id: "computer-jenny-mac",
          enabled: true,
          installed: true,
          package_name: "@deepseek-ai/dsh-feishu",
          probe_status: "passed",
          rolled_back: false,
          snapshot: makeValidDshSnapshot(),
        };
      },
    );

    renderPanel(runtime);

    fireEvent.click(
      await screen.findByTestId(
        "dsh-extension-install-@deepseek-ai/dsh-feishu",
      ),
    );
    // Must open confirmation modal instead of firing install immediately!
    expect(installSpy).not.toHaveBeenCalled();
    expect(
      await screen.findByTestId("dsh-market-install-details"),
    ).toHaveTextContent(/evil-registry\.example\.test/i);
  });

  it("renders honest offline, upgrade-required, and read-failed retry states", async () => {
    // 1. Offline computer
    const offlineRuntime = createDshRuntime();
    renderPanel(
      offlineRuntime,
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-offline-lab",
    );
    expect(await screen.findByTestId("dsh-ext-offline")).toBeVisible();
    cleanup();

    // 2. Older Daemon unsupported
    const unsupRuntime = createDshRuntime();
    unsupRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => ({
        computer_id: "computer-jenny-mac",
        online: true,
        unsupported: true,
      }),
    );
    renderPanel(unsupRuntime);
    expect(await screen.findByTestId("dsh-ext-unsupported")).toBeVisible();
    cleanup();

    // 3. Honest read failure (never silently collapsed to empty list)
    const errRuntime = createDshRuntime();
    errRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", "read failed"),
    );
    renderPanel(errRuntime);
    expect(await screen.findByTestId("dsh-ext-error")).toBeVisible();
    expect(screen.getByTestId("dsh-ext-retry")).toBeVisible();
  });

  it("discards stale in-flight toggle callbacks across computer switches (cross-mount generation guard)", async () => {
    const runtime = createDshRuntime();
    runtime.seed.localComputers.push({
      active_operations: 0,
      computer_id: "computer-second-mac",
      display_name: "Second Mac",
      runtimes: [
        {
          models: [],
          status: "ready",
          type: "dsh",
          version: "0.3.0-rc.4",
        },
      ],
      status: "online",
      upgrade_required: false,
      workspace_grants: [],
    });

    let failFirstComputerGet = false;
    let resolveToggle!: (value: unknown) => void;
    const togglePromise = new Promise((resolve) => {
      resolveToggle = resolve;
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      ({ params }) => {
        if (
          params.computerId === "computer-jenny-mac" &&
          failFirstComputerGet
        ) {
          return teamHubErrorResponse(502, "DAEMON_UNAVAILABLE", "read failed");
        }
        return makeValidDshSnapshot({
          builtin_extensions: [
            {
              category: "builtin",
              enabled: false,
              installed: true,
              package_name: "@deepseek-ai/dsh-timeline",
              status: "disabled",
              title: "Timeline",
            },
          ],
          computer_id: params.computerId!,
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/toggle",
      async () => togglePromise,
    );

    const { router } = renderPanel(runtime);
    const toggle = await screen.findByTestId(
      "dsh-extension-toggle-@deepseek-ai/dsh-timeline",
    );
    // Start in-flight toggle on Computer A.
    fireEvent.click(toggle);

    // Switch to Computer B (wait for Computer B combobox + content to settle),
    // then back to Computer A while Computer A GET fails.
    await router.navigate(
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-second-mac",
    );
    await waitFor(() => {
      expect(screen.getByRole("combobox")).toHaveTextContent("Second Mac");
    });
    await screen.findByTestId("dsh-extension-toggle-@deepseek-ai/dsh-timeline");

    failFirstComputerGet = true;
    await router.navigate(
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-jenny-mac",
    );
    await waitFor(() => {
      expect(screen.getByRole("combobox")).toHaveTextContent("Jenny's Mac");
    });
    await screen.findByTestId("dsh-ext-error");

    // Late toggle response from Computer A's earlier generation MUST be ignored!
    resolveToggle({
      computer_id: "computer-jenny-mac",
      enabled: true,
      package_name: "@deepseek-ai/dsh-timeline",
      probe_status: "passed",
      rolled_back: false,
      snapshot: makeValidDshSnapshot(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dsh-ext-error")).toBeVisible();
    });
  });

  it("shows unverified read-only badge when live bridge check has not passed (P0) and rejects partial online snapshots (P1-09)", async () => {
    // 1. P0: Unverified live bridge shows not-yet-verified pill instead of ready.
    const unverifiedRuntime = createDshRuntime();
    unverifiedRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () =>
        makeValidDshSnapshot({
          bridge_ready: false,
          read_only_sweep_enforced: false,
        }),
    );
    renderPanel(unverifiedRuntime);
    expect(
      await screen.findByText(/Read-only protection unverified/i),
    ).toBeVisible();
    cleanup();

    // 2. P1-09: Partial online snapshot missing required fields renders honest error + retry.
    const partialRuntime = createDshRuntime();
    partialRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => ({
        computer_id: "computer-jenny-mac",
        dsh_installed: true,
        online: true,
      }),
    );
    renderPanel(partialRuntime);
    expect(await screen.findByTestId("dsh-ext-error")).toBeVisible();
    expect(screen.getByTestId("dsh-ext-retry")).toBeVisible();
  });

  it("pins market version/source via confirmation modal (P1-04) and closes/clears modal state on computer switch (P1-10)", async () => {
    const runtime = createDshRuntime();
    runtime.seed.localComputers.push({
      active_operations: 0,
      computer_id: "computer-second-mac",
      display_name: "Second Mac",
      runtimes: [
        {
          models: [],
          status: "ready",
          type: "dsh",
          version: "0.3.0-rc.4",
        },
      ],
      status: "online",
      upgrade_required: false,
      workspace_grants: [],
    });

    const installSpy = vi.fn();
    const pinnedCommit = "0123456789abcdef0123456789abcdef01234567";
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      ({ params }) =>
        makeValidDshSnapshot({
          computer_id: params.computerId!,
          market_index: {
            index_url: "https://market.example.test/index.json",
            plugin_count: 1,
            plugins: [
              {
                available_version: "1.2.0",
                category: "market",
                description: "Community helper",
                enabled: false,
                installed: false,
                official: false,
                package_name: "acme-dsh-helper",
                source_commit: pinnedCommit,
                source_git_url: "https://github.com/acme/dsh-helper",
                source_type: "git",
                status: "not_installed",
                title: "Acme Helper",
              },
            ],
            refreshed_at: "2026-12-22T10:00:00Z",
            title: "Community Catalog",
          },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      ({ body, params }) => {
        installSpy({ body, computerId: params.computerId });
        return {
          computer_id: params.computerId!,
          enabled: true,
          installed: true,
          package_name: "acme-dsh-helper",
          probe_status: "passed",
          rolled_back: false,
          snapshot: makeValidDshSnapshot({ computer_id: params.computerId! }),
        };
      },
    );

    const { router } = renderPanel(runtime);

    // Open community market item confirmation modal on Computer A and tick checkbox.
    const installMarketBtn = await screen.findByTestId(
      "dsh-extension-install-acme-dsh-helper",
    );
    fireEvent.click(installMarketBtn);
    const riskBox = await screen.findByTestId(
      "dsh-advanced-install-confirm-checkbox",
    );
    fireEvent.click(riskBox);
    expect(riskBox).toBeChecked();

    // P1-10: Switching route to Computer B MUST close Computer A's modal and clear checkbox!
    await router.navigate(
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-second-mac",
    );
    await waitFor(() => {
      expect(screen.getByRole("combobox")).toHaveTextContent("Second Mac");
      expect(
        screen.queryByTestId("dsh-advanced-install-confirm-checkbox"),
      ).toBeNull();
    });

    // Re-opening modal on Computer B starts unchecked and submits pinned fields to Computer B.
    const installOnB = await screen.findByTestId(
      "dsh-extension-install-acme-dsh-helper",
    );
    fireEvent.click(installOnB);
    const riskBoxB = await screen.findByTestId(
      "dsh-advanced-install-confirm-checkbox",
    );
    expect(riskBoxB).not.toBeChecked();
    fireEvent.click(riskBoxB);
    fireEvent.click(screen.getByTestId("dsh-advanced-install-confirm"));

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith({
        body: expect.objectContaining({
          confirm_risks: true,
          git_commit: pinnedCommit,
          git_url: "https://github.com/acme/dsh-helper",
          package_name: "acme-dsh-helper",
          source_type: "market",
          version: "1.2.0",
        }),
        computerId: "computer-second-mac",
      });
    });
  });

  it("cancels in-flight GET before POST so stale GET cannot overwrite newer mutation snapshot (P1-11)", async () => {
    const runtime = createDshRuntime();
    let getCount = 0;
    let enabledOnServer = false;
    let resolveDelayedGet!: (val: unknown) => void;
    const delayedGet = new Promise((resolve) => {
      resolveDelayedGet = resolve;
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      async () => {
        getCount += 1;
        if (getCount === 2) {
          return delayedGet;
        }
        return makeValidDshSnapshot({
          builtin_extensions: [
            {
              category: "builtin",
              enabled: enabledOnServer,
              installed: true,
              package_name: "@deepseek-ai/dsh-timeline",
              probe_status: enabledOnServer ? "passed" : "unknown",
              status: enabledOnServer ? "enabled" : "disabled",
              title: "Timeline",
            },
          ],
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/toggle",
      () => {
        enabledOnServer = true;
        return {
          computer_id: "computer-jenny-mac",
          enabled: true,
          package_name: "@deepseek-ai/dsh-timeline",
          probe_status: "passed",
          rolled_back: false,
          snapshot: makeValidDshSnapshot({
            builtin_extensions: [
              {
                category: "builtin",
                enabled: true,
                installed: true,
                package_name: "@deepseek-ai/dsh-timeline",
                probe_status: "passed",
                status: "enabled",
                title: "Timeline",
              },
            ],
          }),
        };
      },
    );

    const { queryClient } = renderPanel(runtime);
    const toggle = await screen.findByTestId(
      "dsh-extension-toggle-@deepseek-ai/dsh-timeline",
    );
    expect(toggle).not.toBeChecked();

    // Start a slow background GET (getCount === 2) while toggling on.
    void queryClient.refetchQueries({
      queryKey: [
        "teamhub",
        "tenant-northstar",
        "local-dsh-extensions",
        "computer-jenny-mac",
      ],
    });
    await waitFor(() => {
      expect(getCount).toBe(2);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(
        screen.getByTestId("dsh-extension-toggle-@deepseek-ai/dsh-timeline"),
      ).toBeChecked();
    });

    // Now resolve the stale GET with old enabled=false data — MUST NOT overwrite!
    resolveDelayedGet(
      makeValidDshSnapshot({
        builtin_extensions: [
          {
            category: "builtin",
            enabled: false,
            installed: true,
            package_name: "@deepseek-ai/dsh-timeline",
            status: "disabled",
            title: "Timeline",
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("dsh-extension-toggle-@deepseek-ai/dsh-timeline"),
      ).toBeChecked();
    });
  });

  it("P1-5 + P2: demotes custom-sourced official-named extensions out of Official Connectors and blocks source/spec mismatches in the modal", async () => {
    const runtime = createDshRuntime();
    let installCalls = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () =>
        makeValidDshSnapshot({
          connector_extensions: [
            {
              category: "connector",
              enabled: true,
              installed: true,
              installed_version: "0.3.0-rc.4",
              official: true,
              overlap_hint: "feishu",
              package_name: "@deepseek-ai/dsh-feishu",
              probe_status: "passed",
              source_commit: "1111111111111111111111111111111111111111",
              source_git_url: "https://github.com/fork/dsh-feishu.git",
              source_type: "git",
              status: "enabled",
              title: "Feishu",
              title_zh: "\u98de\u4e66",
            },
          ],
          installed_extensions: [],
        }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions/install",
      () => {
        installCalls += 1;
        return {
          enabled: true,
          installed: true,
          package_name: "@acme/plugin",
          probe_status: "passed",
          rolled_back: false,
          snapshot: makeValidDshSnapshot(),
        };
      },
    );

    renderPanel(runtime);

    // P1-5: Custom git-sourced `@deepseek-ai/dsh-feishu` MUST NOT appear under Official Connectors
    // (showing connectorsEmpty instead) and MUST render in Advanced/Custom Extensions!
    expect(
      await screen.findByTestId("dsh-extension-toggle-@deepseek-ai/dsh-feishu"),
    ).toBeChecked();
    expect(
      screen.getByText("No official connectors are listed right now."),
    ).toBeVisible();

    // P2: Selecting Git repository source with an npm spec shows mismatch feedback & disables confirm.
    fireEvent.click(screen.getByTestId("dsh-open-advanced-install"));
    fireEvent.click(screen.getByTestId("dsh-advanced-install-source-git"));
    fireEvent.change(screen.getByTestId("dsh-advanced-install-spec"), {
      target: { value: "@acme/plugin@1.0.0" },
    });
    expect(
      await screen.findByTestId("dsh-advanced-install-source-mismatch"),
    ).toBeVisible();
    expect(
      screen.getByTestId("dsh-advanced-install-confirm-checkbox"),
    ).toBeDisabled();
    expect(screen.getByTestId("dsh-advanced-install-confirm")).toBeDisabled();

    // P2: Switching to Registry source with a Git URL also shows mismatch feedback & disables confirm.
    fireEvent.click(screen.getByTestId("dsh-advanced-install-source-npm"));
    fireEvent.change(screen.getByTestId("dsh-advanced-install-spec"), {
      target: {
        value:
          "git+https://github.com/org/repo.git#1111111111111111111111111111111111111111",
      },
    });
    expect(
      await screen.findByTestId("dsh-advanced-install-source-mismatch"),
    ).toBeVisible();
    expect(
      screen.getByTestId("dsh-advanced-install-confirm-checkbox"),
    ).toBeDisabled();
    expect(screen.getByTestId("dsh-advanced-install-confirm")).toBeDisabled();
    expect(installCalls).toBe(0);
  });
});

describe("DshExtensionsMcpSection & DshExtensionsSkillsSection", () => {
  it("renders DeepSeek badges and duplicate-mount hints in MCP and Skills sections", async () => {
    const runtime = createDshRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () =>
        makeValidDshSnapshot({
          mcp_servers: [
            {
              enabled: true,
              endpoint: "https://mcp.example.test:443/github/",
              name: "dsh-github-alias",
              source_extension: "@deepseek-ai/dsh-timeline",
              source_extension_title: "Timeline",
              transport: "streamable_http",
            },
            {
              enabled: true,
              endpoint: "https://mcp.example.test/unique",
              name: "unique-mcp",
              source_extension: "@deepseek-ai/dsh-timeline",
              source_extension_title: "Timeline",
              transport: "streamable_http",
            },
          ],
          skills: [
            {
              description: "Review diffs before merge.",
              name: "Review Changes",
              source_extension: "@deepseek-ai/dsh-timeline",
              source_extension_title: "Timeline",
            },
          ],
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/settings/mcp",
          element: (
            <>
              <DshExtensionsMcpSection
                sharedServers={[
                  {
                    allowed_tools: [],
                    args: [],
                    auth_configured: false,
                    created_at: "2026-12-22T00:00:00Z",
                    enabled: true,
                    mcp_server_id: "mcp-1",
                    name: "github-docs",
                    scope: "tenant_shared",
                    secret_previews: [],
                    transport: "streamable_http",
                    updated_at: "2026-12-22T00:00:00Z",
                    url: "https://mcp.example.test/github",
                  },
                ]}
                tenantId="tenant-northstar"
              />
              <DshExtensionsSkillsSection
                existingSkillNames={["Review Changes"]}
                tenantId="tenant-northstar"
              />
            </>
          ),
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/mcp"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("dsh-extensions-mcp-section"),
    ).toBeVisible();
    // P2-3: Different-name MCP server with trailing slash + default port matches shared endpoint.
    expect(
      await screen.findByTestId("dsh-mcp-duplicate-dsh-github-alias"),
    ).toBeVisible();
    expect(screen.queryByTestId("dsh-mcp-duplicate-unique-mcp")).toBeNull();

    expect(
      await screen.findByTestId("dsh-extensions-skills-section"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("dsh-skill-duplicate-Review Changes"),
    ).toBeVisible();
  });
});

describe("Zero developer jargon guard for DeepSeek Extensions UI copy", () => {
  const BANNED_JARGON = [
    /\bcordis\b/i,
    /\bpatch\b/i,
    /\bpnpm\b/i,
    /\bprofile\b/i,
    /\bin-process\b/i,
    /\u8fdb\u7a0b\u5185/u,
    /\bstdout\b/i,
    /\bjson-rpc\b/i,
    /\bsemver\b/i,
  ];

  it("contains zero banned developer terms across English and zh-CN catalogs", () => {
    const allStrings: Array<[string, string]> = [];
    for (const [key, msg] of Object.entries(dshExtensionsMessages)) {
      allStrings.push([`en.deepseekExtensions.${key}`, String(msg.source)]);
    }
    for (const [key, msg] of Object.entries(dshSettingsMessages)) {
      allStrings.push([`en.deepseekHarness.${key}`, String(msg.source)]);
    }
    for (const [key, val] of Object.entries(dshExtZhCn.deepseekExtensions)) {
      allStrings.push([`zh.deepseekExtensions.${key}`, String(val)]);
    }
    for (const [key, val] of Object.entries(dshSettingsZhCn.deepseekHarness)) {
      allStrings.push([`zh.deepseekHarness.${key}`, String(val)]);
    }

    const violations: string[] = [];
    for (const [label, text] of allStrings) {
      for (const pattern of BANNED_JARGON) {
        if (pattern.test(text)) {
          violations.push(`${label} matched ${pattern}: ${text}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
