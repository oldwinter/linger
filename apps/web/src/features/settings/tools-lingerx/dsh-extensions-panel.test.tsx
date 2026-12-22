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
            ? "Startup check detected invalid assistant output."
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
          diagnostic: "Startup check detected invalid assistant output.",
          enabled: false,
          package_name: "@deepseek-ai/dsh-timeline",
          probe_status: "failed",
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
    expect(banners[0]).toHaveTextContent(
      /Startup check detected invalid assistant output/i,
    );
    expect(toggle).not.toBeChecked();
  });

  it("gates advanced extension install behind explicit risk confirmation checkbox", async () => {
    const runtime = createDshRuntime();
    const installSpy = vi.fn();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => ({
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
          package_name: "@acme/dsh-helper",
          probe_status: "passed",
          rolled_back: false,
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

    fireEvent.change(specInput, {
      target: { value: "@acme/dsh-helper@1.0.0" },
    });
    expect(confirmBtn).toBeDisabled();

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
        return {
          allow_host_plugins: false,
          bridge_ready: true,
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
          connector_extensions: [],
          dsh_installed: true,
          installed_extensions: [],
          mcp_servers: [],
          online: true,
          package_manager_available: true,
          read_only_sweep_enforced: true,
          skills: [],
        };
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

    // Switch to Computer B, then back to Computer A while Computer A GET fails.
    await router.navigate(
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-second-mac",
    );
    await screen.findByTestId("dsh-extension-toggle-@deepseek-ai/dsh-timeline");

    failFirstComputerGet = true;
    await router.navigate(
      "/t/tenant-northstar/settings/tools/deepseek-extensions?computer=computer-jenny-mac",
    );
    await screen.findByTestId("dsh-ext-error");

    // Late toggle response from Computer A's earlier generation MUST be ignored!
    resolveToggle({
      computer_id: "computer-jenny-mac",
      enabled: true,
      package_name: "@deepseek-ai/dsh-timeline",
      probe_status: "passed",
      rolled_back: false,
      snapshot: {
        builtin_extensions: [],
        computer_id: "computer-jenny-mac",
        connector_extensions: [],
        dsh_installed: true,
        installed_extensions: [],
        mcp_servers: [],
        online: true,
        skills: [],
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId("dsh-ext-error")).toBeVisible();
    });
  });
});

describe("DshExtensionsMcpSection & DshExtensionsSkillsSection", () => {
  it("renders DeepSeek badges and duplicate-mount hints in MCP and Skills sections", async () => {
    const runtime = createDshRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/dsh-extensions",
      () => ({
        builtin_extensions: [],
        computer_id: "computer-jenny-mac",
        connector_extensions: [],
        dsh_installed: true,
        installed_extensions: [],
        mcp_servers: [
          {
            enabled: true,
            endpoint: "https://mcp.example.test/github",
            name: "github-docs",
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
        online: true,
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
    expect(
      await screen.findByTestId("dsh-mcp-duplicate-github-docs"),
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
