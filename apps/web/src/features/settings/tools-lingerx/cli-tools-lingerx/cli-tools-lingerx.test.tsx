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
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { label as networkActivityLabel } from "@/features/system-monitor/network-activity-shared";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import cliToolsZhCn from "@/i18n/locales/lingerx/cli-tools-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { cliToolsMessages } from "../cli-tools-lingerx.messages";
import { ToolCliToolsPanel } from "../panels/tool-cli-tools-panel";
import { ToolConnectorsPanel } from "../panels/tool-connectors-panel";
import { cliToolsNetworkSourceMessages } from "./cli-tools-network-source.messages";
import {
  classifyCliToolsHttpError,
  CLI_TOOL_JOB_POLL_INTERVAL_MS,
  CLI_TOOLS_JOB_CANCEL_PATH,
  CLI_TOOLS_JOB_DETAIL_PATH,
  CLI_TOOLS_JOBS_PATH,
  CLI_TOOLS_STATUS_PATH,
  formatCliToolContextSummary,
  isCliToolsUnsupportedError,
  resolveAllowlistedLoginCommand,
  type CliToolEntry,
  type CliToolsStatusResponse,
} from "./cli-tools-queries";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  if (typeof localStorage?.clear === "function") {
    localStorage.clear();
  }
  vi.restoreAllMocks();
});

function makeCurated18Tools(
  overridesById: Record<string, Partial<CliToolEntry>> = {},
): CliToolEntry[] {
  const base: CliToolEntry[] = [
    {
      id: "gh",
      display_name: "GitHub CLI",
      category: "code",
      featured: true,
      binary: "gh",
      installed: true,
      version: "2.68.0",
      binary_path: "/opt/homebrew/bin/gh",
      auth_state: "logged_in",
      sandbox_reachability: "host_only_keychain",
      current_context: { host: "github.com", account: "@alice" },
      context_source: "all_cli",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "gh auth login",
      sandbox_login_command: "gh auth login --insecure-storage",
    },
    {
      id: "linear",
      display_name: "Linear CLI",
      category: "code",
      featured: true,
      binary: "linear",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["brew", "npm"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "linear auth login --oauth",
      sandbox_login_command: "linear auth login --oauth --plaintext",
    },
    {
      id: "glab",
      display_name: "GitLab CLI",
      category: "code",
      featured: false,
      binary: "glab",
      installed: true,
      version: "1.52.0",
      auth_state: "logged_out",
      sandbox_reachability: "unknown",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "glab auth login",
    },
    {
      id: "obsidian",
      display_name: "Obsidian CLI",
      category: "knowledge",
      featured: true,
      binary: "obsidian",
      installed: true,
      version: "1.12.1",
      auth_state: "not_applicable",
      sandbox_reachability: "ready_for_agents",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "opencli",
      display_name: "OpenCLI",
      category: "knowledge",
      featured: true,
      binary: "opencli",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["npm"],
      preferred_installer: "npm",
      can_install: true,
      login_command: "opencli doctor",
    },
    {
      id: "rg",
      display_name: "ripgrep",
      category: "knowledge",
      featured: true,
      binary: "rg",
      installed: true,
      version: "14.1.1",
      binary_path: "/opt/homebrew/bin/rg",
      auth_state: "not_applicable",
      sandbox_reachability: "ready_for_agents",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "fd",
      display_name: "fd",
      category: "knowledge",
      featured: false,
      binary: "fd",
      installed: true,
      version: "10.2.0",
      auth_state: "not_applicable",
      sandbox_reachability: "ready_for_agents",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "yq",
      display_name: "yq",
      category: "knowledge",
      featured: false,
      binary: "yq",
      installed: false,
      auth_state: "not_applicable",
      sandbox_reachability: "not_installed",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "uv",
      display_name: "uv",
      category: "knowledge",
      featured: true,
      binary: "uv",
      installed: true,
      version: "0.6.3",
      auth_state: "not_applicable",
      sandbox_reachability: "ready_for_agents",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "just",
      display_name: "just",
      category: "knowledge",
      featured: false,
      binary: "just",
      installed: false,
      auth_state: "not_applicable",
      sandbox_reachability: "not_installed",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "rclone",
      display_name: "rclone",
      category: "knowledge",
      featured: false,
      binary: "rclone",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "rclone config",
    },
    {
      id: "vercel",
      display_name: "Vercel CLI",
      category: "cloud",
      featured: true,
      binary: "vercel",
      installed: true,
      version: "41.2.0",
      auth_state: "logged_in",
      sandbox_reachability: "ready_for_agents",
      current_context: { team: "acme-web" },
      context_source: "native",
      supported_installers: ["npm", "brew"],
      preferred_installer: "npm",
      can_install: true,
      login_command: "vercel login",
    },
    {
      id: "wrangler",
      display_name: "Cloudflare Wrangler",
      category: "cloud",
      featured: false,
      binary: "wrangler",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["npm", "brew"],
      preferred_installer: "npm",
      can_install: true,
      login_command: "wrangler login",
    },
    {
      id: "railway",
      display_name: "Railway CLI",
      category: "cloud",
      featured: false,
      binary: "railway",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "railway login",
    },
    {
      id: "netlify",
      display_name: "Netlify CLI",
      category: "cloud",
      featured: false,
      binary: "netlify",
      installed: false,
      auth_state: "logged_out",
      sandbox_reachability: "not_installed",
      supported_installers: ["npm", "brew"],
      preferred_installer: "npm",
      can_install: true,
      login_command: "netlify login",
    },
    {
      id: "aws",
      display_name: "AWS CLI",
      category: "cloud",
      featured: false,
      binary: "aws",
      installed: true,
      version: "2.24.0",
      auth_state: "logged_in",
      sandbox_reachability: "host_only_sandbox_denied",
      current_context: { profile: "dev-read" },
      context_source: "all_cli",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
      login_command: "aws sso login",
    },
    {
      id: "docker",
      display_name: "Docker CLI",
      category: "infra",
      featured: false,
      binary: "docker",
      installed: true,
      version: "27.5.1",
      auth_state: "not_applicable",
      sandbox_reachability: "host_only_sandbox_denied",
      current_context: { context: "orbstack" },
      context_source: "all_cli",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
    {
      id: "kubectl",
      display_name: "kubectl",
      category: "infra",
      featured: false,
      binary: "kubectl",
      installed: true,
      version: "1.32.1",
      auth_state: "not_applicable",
      sandbox_reachability: "host_only_sandbox_denied",
      current_context: { context: "staging-cluster" },
      context_source: "all_cli",
      supported_installers: ["brew"],
      preferred_installer: "brew",
      can_install: true,
    },
  ];
  return base.map((entry) => ({
    ...entry,
    ...(overridesById[entry.id] ?? {}),
  }));
}

function makeAllCliCompanion(
  overrides: Partial<CliToolEntry> = {},
): CliToolEntry {
  return {
    id: "all-cli",
    display_name: "all-cli",
    category: "knowledge",
    featured: false,
    binary: "all-cli",
    installed: true,
    version: "0.4.2",
    auth_state: "not_applicable",
    sandbox_reachability: "ready_for_agents",
    supported_installers: ["brew"],
    preferred_installer: "brew",
    can_install: true,
    ...overrides,
  };
}

function makeStatusSnapshot(
  overrides: Partial<CliToolsStatusResponse> = {},
): CliToolsStatusResponse {
  return {
    checked_at: "2026-12-25T10:00:00Z",
    os: "darwin",
    airgap_enabled: false,
    prerequisites: {
      brew: {
        installed: true,
        version: "4.4.18",
        path: "/opt/homebrew/bin/brew",
      },
      npm: {
        installed: true,
        version: "10.9.2",
        path: "/opt/homebrew/bin/npm",
      },
      all_cli: {
        installed: true,
        version: "0.4.2",
        path: "/opt/homebrew/bin/all-cli",
        schema_version: "v0.1",
        active: true,
      },
    },
    tools: [...makeCurated18Tools(), makeAllCliCompanion()],
    ...overrides,
  };
}

function installDefaultHerdrOffline(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  runtime.server.on(
    "GET",
    "/api/v1/computers/{computerId}/herdr-core/status",
    () =>
      teamHubErrorResponse(
        503,
        "HERDR_CORE_NOT_INSTALLED",
        "herdr-core not installed",
      ),
  );
}

function renderCliToolsPanel(options?: {
  readonly runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  readonly simple?: boolean;
  readonly initialEntry?: string;
}) {
  const runtime = options?.runtime ?? createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/settings/tools/cli-tools",
        element: <ToolCliToolsPanel />,
      },
      {
        path: "/t/:tenantId/settings/tools/connectors",
        element: <ToolConnectorsPanel />,
      },
      {
        path: "/t/:tenantId/settings/computers",
        element: <div data-testid="computers-page">Computers page</div>,
      },
    ],
    {
      initialEntries: [
        options?.initialEntry ??
          "/t/tenant-northstar/settings/tools/cli-tools?computer=computer-jenny-mac",
      ],
    },
  );

  const interfaceValue = {
    simple: Boolean(options?.simple),
  } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>;

  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext value={interfaceValue}>
          <RouterProvider router={router} />
        </InterfaceContext>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  return { queryClient, router, runtime, ...render(tree) };
}

describe("ToolCliToolsPanel (Item 610 Shared CLI Tools)", () => {
  it("renders all 4 groups, counts 18 curated tools separately from companion all-cli, filters excluded AI harnesses, and renders honest reachability tiering", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    const snapshot = makeStatusSnapshot({
      tools: [
        ...makeCurated18Tools(),
        makeAllCliCompanion(),
        // Excluded AI coding harness must never appear even if returned.
        {
          id: "claude",
          display_name: "Claude Code",
          category: "code",
          featured: true,
          binary: "claude",
          installed: true,
          auth_state: "logged_in",
          sandbox_reachability: "ready_for_agents",
          supported_installers: ["npm"],
          can_install: true,
        },
      ],
    });
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => snapshot);

    renderCliToolsPanel({ runtime, simple: false });

    expect(
      await screen.findByTestId("cli-tools-ready-count"),
    ).toHaveTextContent("Ready 5 / 18");
    expect(screen.getByTestId("cli-tools-all-cli-badge")).toHaveTextContent(
      "Enhanced by all-cli",
    );
    expect(screen.getByTestId("cli-tools-group-code")).toBeVisible();
    expect(screen.getByTestId("cli-tools-group-knowledge")).toBeVisible();
    expect(screen.getByTestId("cli-tools-group-cloud")).toBeVisible();
    expect(screen.getByTestId("cli-tools-group-infra")).toBeVisible();
    expect(screen.getByTestId("cli-tools-companion-section")).toBeVisible();

    // Excluded AI coding harness is filtered out and guided to Computer Settings.
    expect(screen.queryByTestId("cli-tool-row-claude")).toBeNull();
    const redirect = screen.getByTestId("cli-tools-harnesses-redirect");
    expect(
      within(redirect).getByRole("link", { name: "Computer Settings" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");

    // Active context & all-cli enrichment badge on gh
    expect(screen.getByTestId("cli-tool-context-gh")).toHaveTextContent(
      "github.com \u00b7 @alice",
    );
    expect(
      screen.getByTestId("cli-tool-context-source-all-cli-gh"),
    ).toHaveTextContent("all-cli");

    // Keychain-only tool explains issue and offers sandbox login command
    expect(screen.getByTestId("cli-tool-status-gh")).toHaveTextContent(
      "Keychain only",
    );
    expect(
      screen.getByTestId("cli-tool-sandbox-login-cmd-gh"),
    ).toHaveTextContent("gh auth login --insecure-storage");

    // Host & terminal only tiering for aws / docker / kubectl
    expect(screen.getByTestId("cli-tool-status-aws")).toHaveTextContent(
      "Host & terminal only",
    );
    expect(screen.getByTestId("cli-tool-host-only-note-aws")).toBeVisible();

    // Ready tool has calm Ready badge and no loud error box
    expect(screen.getByTestId("cli-tool-status-vercel")).toHaveTextContent(
      "Ready",
    );
    expect(screen.getByTestId("cli-tool-status-glab")).toHaveTextContent(
      "Sign in needed",
    );
    expect(screen.getByTestId("cli-tool-login-cmd-glab")).toHaveTextContent(
      "glab auth login",
    );

    // Multi-installer picker visible in Engineering mode for Linear
    expect(screen.getByTestId("cli-tool-installer-linear")).toBeVisible();
  });

  it("defaults to Featured filter in Everyday mode and hides Containers & DevOps, installer selector, and companion row", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());

    renderCliToolsPanel({ runtime, simple: true });

    expect(
      await screen.findByTestId("cli-tools-everyday-hint"),
    ).toHaveTextContent("Everyday mode");
    expect(screen.getByTestId("cli-tools-filter-featured")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Featured tools visible
    expect(screen.getByTestId("cli-tool-row-gh")).toBeVisible();
    expect(screen.getByTestId("cli-tool-row-linear")).toBeVisible();
    expect(screen.getByTestId("cli-tool-row-vercel")).toBeVisible();

    // Non-featured, infra group, installer selector, and companion hidden
    expect(screen.queryByTestId("cli-tool-row-glab")).toBeNull();
    expect(screen.queryByTestId("cli-tools-group-infra")).toBeNull();
    expect(screen.queryByTestId("cli-tool-installer-linear")).toBeNull();
    expect(screen.queryByTestId("cli-tools-companion-section")).toBeNull();
  });

  it("shows Flight Mode banner, disables mutations, and preserves local offline detection results", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    const snapshot = makeStatusSnapshot({
      airgap_enabled: true,
      tools: makeCurated18Tools({
        gh: {
          auth_state: "airgap_skipped",
          sandbox_reachability: "unknown",
        },
        linear: {
          can_install: false,
          install_blocked_reason: "airgap",
        },
      }),
    });
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => snapshot);

    renderCliToolsPanel({ runtime, simple: false });

    expect(
      await screen.findByTestId("cli-tools-airgap-banner"),
    ).toHaveTextContent("Flight Mode is on");
    expect(screen.getByTestId("cli-tool-status-gh")).toHaveTextContent(
      "Offline check",
    );
    expect(screen.getByTestId("cli-tool-airgap-note-gh")).toBeVisible();

    const installBtn = screen.getByTestId("cli-tool-install-linear");
    expect(installBtn).toBeDisabled();
    expect(installBtn).toHaveAttribute("data-voice-risk", "never");

    // Airgap (Flight Mode) also disables Upgrade and Uninstall in the overflow menu.
    fireEvent.click(screen.getByTestId("cli-tool-more-rg"));
    const upgradeItem = await screen.findByRole("menuitem", {
      name: "Upgrade",
    });
    const uninstallItem = screen.getByRole("menuitem", { name: "Uninstall" });
    expect(upgradeItem).toBeDisabled();
    expect(uninstallItem).toBeDisabled();
    expect(uninstallItem).toHaveAttribute("data-voice-risk", "never");
    expect(uninstallItem.getAttribute("title")).toContain("Flight Mode");
  });

  it("shows missing Homebrew/npm warning badges and expands the setup guide", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    const snapshot = makeStatusSnapshot({
      prerequisites: {
        brew: { installed: false },
        npm: { installed: false },
        all_cli: { installed: false, active: false },
      },
      tools: makeCurated18Tools({
        linear: {
          can_install: false,
          install_blocked_reason: "missing_installer",
        },
      }),
    });
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => snapshot);

    renderCliToolsPanel({ runtime, simple: false });

    expect(
      await screen.findByTestId("cli-tools-prereq-brew"),
    ).toHaveTextContent("Homebrew missing");
    expect(screen.getByTestId("cli-tools-prereq-npm")).toHaveTextContent(
      "npm missing",
    );
    expect(screen.queryByTestId("cli-tools-all-cli-badge")).toBeNull();

    fireEvent.click(screen.getByTestId("cli-tools-prereq-guide-toggle"));
    const guide = screen.getByTestId("cli-tools-prereq-guide");
    expect(guide).toBeVisible();
    expect(guide).toHaveTextContent("Homebrew/install/HEAD/install.sh");
    expect(
      within(guide).getByRole("link", { name: "Open nodejs.org" }),
    ).toHaveAttribute("href", "https://nodejs.org");
  });

  it("polls job logs incrementally every 1.5s, refreshes status on completion, and supports cancel & clean unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);

    let linearInstalled = false;
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      makeStatusSnapshot({
        tools: makeCurated18Tools(
          linearInstalled
            ? {
                linear: {
                  installed: true,
                  version: "4.3.1",
                  auth_state: "logged_in",
                  sandbox_reachability: "ready_for_agents",
                },
              }
            : {},
        ),
      }),
    );

    const startedBodies: unknown[] = [];
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, ({ body }) => {
      startedBodies.push(body);
      return {
        job_id: "job-linear-1",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        command_preview: "brew install schpet/tap/linear",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
      };
    });

    const seenCursors: string[] = [];
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, ({ query }) => {
      const cursor = query.get("cursor") ?? "0";
      seenCursors.push(cursor);
      if (cursor === "0") {
        return {
          job_id: "job-linear-1",
          tool_id: "linear",
          action: "install",
          status: "running",
          command_preview: "brew install schpet/tap/linear",
          log_lines: [
            "==> Downloading schpet/tap/linear",
            "==> Pouring bottle",
          ],
          next_cursor: 2,
        };
      }
      linearInstalled = true;
      return {
        job_id: "job-linear-1",
        tool_id: "linear",
        action: "install",
        status: "succeeded",
        exit_code: 0,
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["==> Summary: /opt/homebrew/Cellar/linear/4.3.1"],
        next_cursor: 3,
      };
    });

    renderCliToolsPanel({ runtime, simple: false });
    await screen.findByTestId("cli-tool-install-linear");

    // Choose brew via Town Select before switching to fake timers
    const installerTrigger = within(
      screen.getByTestId("cli-tool-installer-linear"),
    ).getByRole("combobox");
    fireEvent.click(installerTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "Homebrew" }));

    vi.useFakeTimers({ shouldAdvanceTime: false });

    await act(async () => {
      fireEvent.click(screen.getByTestId("cli-tool-install-linear"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(startedBodies).toEqual([
      { action: "install", installer: "brew", tool_id: "linear" },
    ]);
    expect(screen.getByTestId("cli-tools-log-command")).toHaveTextContent(
      "brew install schpet/tap/linear",
    );
    expect(screen.getByTestId("cli-tools-log-output")).toHaveTextContent(
      "==> Downloading schpet/tap/linear",
    );
    expect(screen.getByTestId("cli-tools-log-cancel")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByTestId("cli-tools-log-close")).toHaveAttribute(
      "data-voice-close",
      "",
    );

    // Advance 1.5s for second incremental cursor poll -> succeeds & triggers refresh
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLI_TOOL_JOB_POLL_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(seenCursors).toEqual(["0", "2"]);
    expect(screen.getByTestId("cli-tools-log-output")).toHaveTextContent(
      "==> Summary: /opt/homebrew/Cellar/linear/4.3.1",
    );
    expect(screen.getByTestId("cli-tool-status-linear")).toHaveTextContent(
      "Ready",
    );
    expect(screen.getByTestId("cli-tools-ready-count")).toHaveTextContent(
      "Ready 6 / 18",
    );
  });

  it("cancels a running job cleanly and stops polling on unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
      job_id: "job-cancel-1",
      tool_id: "linear",
      action: "install",
      command_preview: "brew install schpet/tap/linear",
      status: "running",
    }));
    let pollCalls = 0;
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => {
      pollCalls += 1;
      return {
        job_id: "job-cancel-1",
        status: "running",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["working..."],
        next_cursor: pollCalls,
      };
    });
    let cancelCalls = 0;
    runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () => {
      cancelCalls += 1;
      return {
        job_id: "job-cancel-1",
        status: "cancelled",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["cancelled by user"],
        next_cursor: pollCalls + 1,
      };
    });

    const view = renderCliToolsPanel({ runtime, simple: false });
    await screen.findByTestId("cli-tool-install-linear");

    vi.useFakeTimers({ shouldAdvanceTime: false });
    await act(async () => {
      fireEvent.click(screen.getByTestId("cli-tool-install-linear"));
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("cli-tools-log-cancel"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cancelCalls).toBe(1);

    const callsBeforeUnmount = pollCalls;
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLI_TOOL_JOB_POLL_INTERVAL_MS * 3);
    });
    expect(pollCalls).toBe(callsBeforeUnmount);
  });

  it("requires two-step confirmation before uninstalling a tool", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());
    const jobRequests: unknown[] = [];
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, ({ body }) => {
      jobRequests.push(body);
      return {
        job_id: "job-uninstall-rg",
        tool_id: "rg",
        action: "uninstall",
        command_preview: "brew uninstall ripgrep",
        status: "running",
      };
    });
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => ({
      job_id: "job-uninstall-rg",
      status: "succeeded",
      command_preview: "brew uninstall ripgrep",
      log_lines: ["Uninstalling ripgrep..."],
      next_cursor: 1,
    }));

    renderCliToolsPanel({ runtime, simple: false });
    await screen.findByTestId("cli-tool-more-rg");

    fireEvent.click(screen.getByTestId("cli-tool-more-rg"));
    const uninstallMenuItem = await screen.findByRole("menuitem", {
      name: "Uninstall",
    });
    expect(uninstallMenuItem).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(uninstallMenuItem);

    // Must not start uninstall until confirmed in dialog.
    expect(jobRequests).toHaveLength(0);
    expect(await screen.findByText("Uninstall ripgrep?")).toBeVisible();

    const confirmBtn = screen.getByRole("button", { name: "Uninstall" });
    expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(jobRequests).toEqual([{ action: "uninstall", tool_id: "rg" }]),
    );
  });

  it("guards against computer-switch races with monotonic generation and clears stale state", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.seed.localComputers.push({
      ...runtime.seed.localComputers[0]!,
      computer_id: "computer-linux-box",
      display_name: "Linux Box",
      status: "online",
    });

    let resolveMac!: (value: CliToolsStatusResponse) => void;
    const macPromise = new Promise<CliToolsStatusResponse>((resolve) => {
      resolveMac = resolve;
    });

    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, ({ params }) => {
      if (params.computerId === "computer-jenny-mac") {
        return macPromise;
      }
      return makeStatusSnapshot({
        os: "linux",
        prerequisites: {
          brew: { installed: false },
          npm: { installed: true, version: "10.9.0" },
          all_cli: { installed: false, active: false },
        },
        tools: makeCurated18Tools({
          gh: {
            installed: true,
            version: "2.65.0",
            auth_state: "logged_in",
            sandbox_reachability: "ready_for_agents",
            current_context: { host: "github.com", account: "@linux-bot" },
            context_source: "native",
          },
        }),
      });
    });

    renderCliToolsPanel({ runtime, simple: false });

    // Switch immediately to Linux Box while Mac request is still pending.
    const picker = await screen.findByRole("combobox", {
      name: /Choose Local Computer|Computer/i,
    });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /Linux Box/i }));

    expect(await screen.findByTestId("cli-tool-context-gh")).toHaveTextContent(
      "@linux-bot",
    );

    // Late Mac response resolves AFTER switch: must NOT overwrite Linux Box!
    await act(async () => {
      resolveMac(makeStatusSnapshot());
      await Promise.resolve();
    });

    expect(screen.getByTestId("cli-tool-context-gh")).toHaveTextContent(
      "@linux-bot",
    );
    expect(screen.queryByTestId("cli-tools-all-cli-badge")).toBeNull();
  });

  it("degrades gracefully on 409 CLI_TOOLS_UNSUPPORTED_DAEMON, undeployed 404, and offline computers", async () => {
    // 1. Track B locked 409 CLI_TOOLS_UNSUPPORTED_DAEMON
    const runtime409 = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime409);
    runtime409.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      teamHubErrorResponse(
        409,
        "CLI_TOOLS_UNSUPPORTED_DAEMON",
        "unsupported local daemon",
      ),
    );

    renderCliToolsPanel({ runtime: runtime409, simple: false });

    const unsupported409Card = await screen.findByTestId(
      "cli-tools-unsupported-card",
    );
    expect(unsupported409Card).toHaveTextContent("Upgrade LingerX Computer");
    expect(unsupported409Card).not.toHaveTextContent(
      "CLI_TOOLS_UNSUPPORTED_DAEMON",
    );

    // 2. Undeployed backend 404 route on status endpoint
    cleanup();
    const runtime404 = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime404);
    runtime404.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      teamHubErrorResponse(404, "NOT_FOUND", "route not found"),
    );

    renderCliToolsPanel({ runtime: runtime404, simple: false });
    expect(
      await screen.findByTestId("cli-tools-unsupported-card"),
    ).toHaveTextContent("Upgrade LingerX Computer");

    // 3. Offline computer degrades without calling /cli-tools
    cleanup();
    const offlineRuntime = createTestTeamHubRuntime();
    offlineRuntime.seed.localComputers[0]!.status = "offline";
    let statusCalled = 0;
    offlineRuntime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => {
      statusCalled += 1;
      return makeStatusSnapshot();
    });

    renderCliToolsPanel({ runtime: offlineRuntime, simple: false });
    expect(
      await screen.findByTestId("cli-tools-offline-card"),
    ).toHaveTextContent("This computer is offline");
    expect(statusCalled).toBe(0);
  });

  it("maps every Track B HTTP error code and job terminal error code to clean localized messages", async () => {
    // Contract classification checks (including keeping 404 CLI_TOOL_JOB_NOT_FOUND distinct from undeployed 404)
    expect(
      classifyCliToolsHttpError({ status: 400, code: "INVALID_REQUEST" }),
    ).toBe("invalid_request");
    expect(
      classifyCliToolsHttpError({ status: 403, code: "AIRGAP_BLOCKED" }),
    ).toBe("airgap_blocked");
    expect(classifyCliToolsHttpError({ status: 403, code: "FORBIDDEN" })).toBe(
      "forbidden",
    );
    expect(
      classifyCliToolsHttpError({
        status: 404,
        code: "CLI_TOOL_JOB_NOT_FOUND",
      }),
    ).toBe("job_not_found");
    expect(
      isCliToolsUnsupportedError({
        status: 404,
        code: "CLI_TOOL_JOB_NOT_FOUND",
      }),
    ).toBe(false);
    expect(
      isCliToolsUnsupportedError({
        status: 409,
        code: "CLI_TOOLS_UNSUPPORTED_DAEMON",
      }),
    ).toBe(true);
    expect(
      classifyCliToolsHttpError({ status: 409, code: "CLI_TOOL_JOB_CONFLICT" }),
    ).toBe("job_conflict");
    expect(
      classifyCliToolsHttpError({
        status: 409,
        code: "PACKAGE_MANAGER_MISSING",
      }),
    ).toBe("package_manager_missing");
    expect(
      classifyCliToolsHttpError({ status: 409, code: "UNSUPPORTED_PLATFORM" }),
    ).toBe("unsupported_platform");
    expect(
      classifyCliToolsHttpError({ status: 502, code: "DAEMON_REQUEST_FAILED" }),
    ).toBe("daemon_request_failed");
    expect(
      classifyCliToolsHttpError({ status: 503, code: "COMPUTER_OFFLINE" }),
    ).toBe("computer_offline");
    expect(
      classifyCliToolsHttpError({
        status: 504,
        code: "LOCAL_AI_CONTROL_TIMEOUT",
      }),
    ).toBe("timeout");

    // Live UI rendering for HTTP start-job errors
    const httpCases: Array<{
      readonly status: number;
      readonly code: string;
      readonly expectedText: string;
    }> = [
      {
        status: 400,
        code: "INVALID_REQUEST",
        expectedText: "could not be validated",
      },
      {
        status: 403,
        code: "AIRGAP_BLOCKED",
        expectedText: "Flight Mode is enabled",
      },
      {
        status: 403,
        code: "FORBIDDEN",
        expectedText: "do not have permission",
      },
      {
        status: 409,
        code: "CLI_TOOL_JOB_CONFLICT",
        expectedText: "already running",
      },
      {
        status: 409,
        code: "PACKAGE_MANAGER_MISSING",
        expectedText: "No supported package manager",
      },
      {
        status: 409,
        code: "UNSUPPORTED_PLATFORM",
        expectedText: "not available on this computer's operating system",
      },
      {
        status: 502,
        code: "DAEMON_REQUEST_FAILED",
        expectedText: "could not complete the request",
      },
      {
        status: 503,
        code: "COMPUTER_OFFLINE",
        expectedText: "went offline",
      },
      {
        status: 504,
        code: "LOCAL_AI_CONTROL_TIMEOUT",
        expectedText: "took too long to respond",
      },
    ];

    for (const item of httpCases) {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
        makeStatusSnapshot(),
      );
      runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () =>
        teamHubErrorResponse(item.status, item.code, item.code),
      );

      renderCliToolsPanel({ runtime, simple: false });
      fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));
      expect(
        await screen.findByTestId("cli-tools-action-error"),
      ).toHaveTextContent(item.expectedText);
      cleanup();
    }

    // Live UI rendering for 404 CLI_TOOL_JOB_NOT_FOUND during job polling (must NOT degrade to unsupported)
    {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
        makeStatusSnapshot(),
      );
      runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
        job_id: "job-missing-1",
        tool_id: "linear",
        action: "install",
        command_preview: "brew install schpet/tap/linear",
        status: "running",
      }));
      runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () =>
        teamHubErrorResponse(404, "CLI_TOOL_JOB_NOT_FOUND", "job missing"),
      );

      renderCliToolsPanel({ runtime, simple: false });
      fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));
      expect(
        await screen.findByTestId("cli-tools-action-error"),
      ).toHaveTextContent("no longer available");
      expect(screen.queryByTestId("cli-tools-unsupported-card")).toBeNull();
      cleanup();
    }

    // Live UI rendering for job terminal error_codes: CLI_TOOL_JOB_TIMEOUT, CLI_TOOL_JOB_FAILED, AIRGAP_BLOCKED
    const terminalCases: Array<{
      readonly errorCode: string;
      readonly expectedText: string;
    }> = [
      {
        errorCode: "CLI_TOOL_JOB_TIMEOUT",
        expectedText: "timed out before finishing",
      },
      {
        errorCode: "CLI_TOOL_JOB_FAILED",
        expectedText: "task failed to complete",
      },
      {
        errorCode: "AIRGAP_BLOCKED",
        expectedText: "Flight Mode is enabled",
      },
    ];

    for (const tc of terminalCases) {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
        makeStatusSnapshot(),
      );
      runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
        job_id: `job-${tc.errorCode}`,
        tool_id: "linear",
        action: "install",
        command_preview: "brew install schpet/tap/linear",
        status: "running",
      }));
      runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => ({
        job_id: `job-${tc.errorCode}`,
        tool_id: "linear",
        action: "install",
        status: "failed",
        exit_code: 1,
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["fatal: command aborted"],
        next_cursor: 1,
        error_code: tc.errorCode,
      }));

      renderCliToolsPanel({ runtime, simple: false });
      fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));
      expect(
        await screen.findByTestId("cli-tools-log-error"),
      ).toHaveTextContent(tc.expectedText);
      cleanup();
    }
  });

  it("F1: replaces full log_lines on cancel without duplicating, refreshes on row-level cancel after page re-entry, and surfaces row-level cancel errors", async () => {
    // Part A: Cancel inside open drawer replaces full log_lines from cursor 0 without duplicating
    {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      let refreshCount = 0;
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, ({ query }) => {
        if (query.get("refresh") === "true") refreshCount += 1;
        return makeStatusSnapshot();
      });
      runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
        job_id: "job-cancel-dedup",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        command_preview: "brew install schpet/tap/linear",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
      }));
      runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => ({
        job_id: "job-cancel-dedup",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["line-1", "line-2"],
        next_cursor: 2,
      }));
      // Backend Cancel returns m.Get(id, 0): full log array from index 0
      runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () => ({
        job_id: "job-cancel-dedup",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        status: "cancelled",
        started_at: "2026-12-25T10:00:00Z",
        finished_at: "2026-12-25T10:00:05Z",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["line-1", "line-2", "cancelled by owner"],
        next_cursor: 3,
      }));

      renderCliToolsPanel({ runtime, simple: false });
      fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));
      await waitFor(() =>
        expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
          "line-1\nline-2",
        ),
      );

      fireEvent.click(screen.getByTestId("cli-tools-log-cancel"));
      await waitFor(() =>
        expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
          "line-1\nline-2\ncancelled by owner",
        ),
      );
      await waitFor(() => expect(refreshCount).toBeGreaterThanOrEqual(1));
      cleanup();
    }

    // Part B: Page re-entry with tool.active_job_id (activeJob === null): row-level Cancel refreshes & exits Running state
    {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      let cancelledOnServer = false;
      const refreshQueries: string[] = [];
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, ({ query }) => {
        if (query.get("refresh") === "true") refreshQueries.push("refresh");
        return makeStatusSnapshot({
          tools: makeCurated18Tools({
            linear: {
              active_job_id: cancelledOnServer ? undefined : "job-reentry-1",
            },
          }),
        });
      });
      runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () => {
        cancelledOnServer = true;
        return {
          job_id: "job-reentry-1",
          tool_id: "linear",
          action: "install",
          installer: "brew",
          status: "cancelled",
          started_at: "2026-12-25T10:00:00Z",
          finished_at: "2026-12-25T10:00:04Z",
          command_preview: "brew install schpet/tap/linear",
          log_lines: ["cancelled"],
          next_cursor: 1,
        };
      });

      renderCliToolsPanel({ runtime, simple: false });
      expect(
        await screen.findByTestId("cli-tool-status-linear"),
      ).toHaveTextContent("Running");
      fireEvent.click(screen.getByTestId("cli-tool-cancel-linear"));
      await waitFor(() => expect(refreshQueries).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByTestId("cli-tool-status-linear")).toHaveTextContent(
          "Not installed",
        ),
      );
      cleanup();
    }

    // Part C: Row-level Cancel failure while drawer is closed displays visible actionError
    {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
        makeStatusSnapshot({
          tools: makeCurated18Tools({
            linear: { active_job_id: "job-reentry-fail" },
          }),
        }),
      );
      runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () =>
        teamHubErrorResponse(503, "COMPUTER_OFFLINE", "computer offline"),
      );

      renderCliToolsPanel({ runtime, simple: false });
      fireEvent.click(await screen.findByTestId("cli-tool-cancel-linear"));
      expect(
        await screen.findByTestId("cli-tools-action-error"),
      ).toHaveTextContent("went offline");
      cleanup();
    }
  });

  it("F2: maps CLI_TOOL_JOB_FAILED to localized copy instead of leaking backend English error_message", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
      job_id: "job-failed-en-leak",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      command_preview: "brew install schpet/tap/linear",
      status: "running",
      started_at: "2026-12-25T10:00:00Z",
    }));
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => ({
      job_id: "job-failed-en-leak",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      status: "failed",
      exit_code: 1,
      started_at: "2026-12-25T10:00:00Z",
      finished_at: "2026-12-25T10:00:02Z",
      command_preview: "brew install schpet/tap/linear",
      log_lines: ["Error: formula not found"],
      next_cursor: 1,
      truncated: true,
      error_code: "CLI_TOOL_JOB_FAILED",
      error_message: "Package operation failed.",
    }));

    renderCliToolsPanel({ runtime, simple: false });
    fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));

    const errEl = await screen.findByTestId("cli-tools-log-error");
    expect(errEl).toHaveTextContent(
      "The task failed to complete. Check the output above for details.",
    );
    expect(errEl).not.toHaveTextContent("Package operation failed.");
    // F7(5): truncated notice displayed when job.truncated === true
    expect(screen.getByTestId("cli-tools-log-truncated")).toHaveTextContent(
      "trimmed to keep the log compact",
    );
  });

  it("F3: stops polling and exits running state on 404 CLI_TOOL_JOB_NOT_FOUND, 400 INVALID_REQUEST, 503 COMPUTER_OFFLINE, and transient failure ceiling", async () => {
    const cases: Array<{
      readonly status: number;
      readonly code: string;
      readonly expectedText: string;
      readonly expectedPolls: number;
    }> = [
      {
        status: 404,
        code: "CLI_TOOL_JOB_NOT_FOUND",
        expectedText: "no longer available",
        expectedPolls: 1,
      },
      {
        status: 400,
        code: "INVALID_REQUEST",
        expectedText: "could not be validated",
        expectedPolls: 1,
      },
      {
        status: 503,
        code: "COMPUTER_OFFLINE",
        expectedText: "went offline",
        expectedPolls: 1,
      },
      {
        status: 502,
        code: "DAEMON_REQUEST_FAILED",
        expectedText: "could not complete the request",
        expectedPolls: 5,
      },
    ];

    for (const c of cases) {
      const runtime = createTestTeamHubRuntime();
      installDefaultHerdrOffline(runtime);
      runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
        makeStatusSnapshot(),
      );
      runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
        job_id: `job-poll-${c.code}`,
        tool_id: "linear",
        action: "install",
        installer: "brew",
        command_preview: "brew install schpet/tap/linear",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
      }));
      let pollCount = 0;
      runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => {
        pollCount += 1;
        return teamHubErrorResponse(c.status, c.code, c.code);
      });

      renderCliToolsPanel({ runtime, simple: false });
      await screen.findByTestId("cli-tool-install-linear");

      vi.useFakeTimers({ shouldAdvanceTime: false });
      await act(async () => {
        fireEvent.click(screen.getByTestId("cli-tool-install-linear"));
        await Promise.resolve();
        await Promise.resolve();
      });

      for (let step = 0; step < 7; step += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(CLI_TOOL_JOB_POLL_INTERVAL_MS);
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(pollCount).toBe(c.expectedPolls);
      expect(screen.queryByTestId("cli-tools-log-drawer")).toBeNull();
      expect(screen.getByTestId("cli-tool-status-linear")).toHaveTextContent(
        "Not installed",
      );
      expect(screen.getByTestId("cli-tools-action-error")).toHaveTextContent(
        c.expectedText,
      );

      vi.useRealTimers();
      cleanup();
    }
  });

  it("F4: closes uninstall confirmation dialog on start failure so actionError is visible and guards double-submit", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());

    let rejectStart!: (reason?: unknown) => void;
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => {
      return new Promise((_, reject) => {
        rejectStart = reject;
      });
    });

    renderCliToolsPanel({ runtime, simple: false });
    await screen.findByTestId("cli-tool-more-rg");

    fireEvent.click(screen.getByTestId("cli-tool-more-rg"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Uninstall" }));
    expect(await screen.findByText("Uninstall ripgrep?")).toBeVisible();

    const confirmBtn = screen.getByRole("button", { name: "Uninstall" });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(confirmBtn).toBeDisabled());

    // Fail the uninstall start request -> modal closes and error banner is visible
    await act(async () => {
      rejectStart(new Error("boom"));
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.queryByText("Uninstall ripgrep?")).toBeNull(),
    );
    expect(screen.getByTestId("cli-tools-action-error")).toBeVisible();
  });

  it("F5: only shows Enhanced by all-cli badge when prerequisites.all_cli.active is true", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      makeStatusSnapshot({
        airgap_enabled: true,
        prerequisites: {
          brew: { installed: true, version: "4.4.18" },
          npm: { installed: true, version: "10.9.2" },
          all_cli: {
            installed: true,
            version: "0.4.2",
            schema_version: "v0.1",
            active: false,
          },
        },
        tools: [
          ...makeCurated18Tools(),
          makeAllCliCompanion({ installed: true }),
        ],
      }),
    );

    renderCliToolsPanel({ runtime, simple: false });
    await screen.findByTestId("cli-tools-summary-strip");

    // Installed on disk but active: false -> MUST NOT show enhanced badge
    expect(screen.queryByTestId("cli-tools-all-cli-badge")).toBeNull();
    // F7(3): Airgap banner explicitly mentions uninstalls
    expect(screen.getByTestId("cli-tools-airgap-banner")).toHaveTextContent(
      "uninstalls",
    );
    expect(cliToolsZhCn.cliToolsLingerx.airgapBannerDescription).toContain(
      "\u5378\u8f7d",
    );
  });

  it("F6 & F7: strictly rejects shell metacharacters in login commands, formats context keys cleanly, labels re-entered upgrade drawers accurately, and shows login command for logged-out host-only tools", async () => {
    // F6: shell metacharacters & control characters rejected, legitimate commands accepted
    const baseTool = makeCurated18Tools()[0]!;
    const malicious = [
      "gh auth login\nrm -rf /",
      "gh auth login\rwhoami",
      "gh auth login\x00id",
      "gh auth login\x1b[31m",
      "gh auth login; id",
      "gh auth login && id",
      "gh auth login | cat /etc/passwd",
      "gh auth login `id`",
      "gh auth login $(id)",
      "gh auth login > /tmp/x",
      "gh auth login < /etc/passwd",
      "gh auth login \\n",
      "gh auth login 'quoted'",
      'gh auth login "quoted"',
    ];
    for (const bad of malicious) {
      expect(
        resolveAllowlistedLoginCommand(
          { ...baseTool, login_command: bad, sandbox_login_command: undefined },
          { preferSandbox: false },
        ),
        bad,
      ).toBeNull();
    }
    for (const good of [
      "gh auth login --insecure-storage",
      "linear auth login --oauth --plaintext",
      "aws configure",
      "rclone config",
      "glab auth login",
    ]) {
      expect(
        resolveAllowlistedLoginCommand(
          {
            ...baseTool,
            login_command: good,
            sandbox_login_command: undefined,
          },
          { preferSandbox: false },
        ),
        good,
      ).toBe(good);
    }

    // F7(2): formatCliToolContextSummary formats organization, username, cluster, project without raw prefixes
    expect(
      formatCliToolContextSummary({
        project: "core-web",
        username: "@bob",
        organization: "acme",
        cluster: "prod-us",
      }),
    ).toBe("acme \u00b7 @bob \u00b7 prod-us \u00b7 core-web");

    // F7(1) & F7(4): re-entered upgrade job drawer shows "Upgrading ..." and logged-out host-only aws shows login_command copy
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      makeStatusSnapshot({
        tools: makeCurated18Tools({
          gh: { active_job_id: "job-upgrade-gh" },
          aws: {
            auth_state: "logged_out",
            sandbox_reachability: "host_only_sandbox_denied",
            login_command: "aws configure",
          },
        }),
      }),
    );
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, () => ({
      job_id: "job-upgrade-gh",
      tool_id: "gh",
      action: "upgrade",
      installer: "brew",
      status: "running",
      started_at: "2026-12-25T10:00:00Z",
      command_preview: "brew upgrade gh",
      log_lines: ["==> Upgrading gh"],
      next_cursor: 1,
    }));

    renderCliToolsPanel({ runtime, simple: false });

    // F7(4): host_only_sandbox_denied + logged_out still renders copyable aws configure command
    expect(
      await screen.findByTestId("cli-tool-host-only-note-aws"),
    ).toBeVisible();
    expect(screen.getByTestId("cli-tool-login-cmd-aws")).toHaveTextContent(
      "aws configure",
    );

    // F7(1): View log on re-entered upgrade job labels drawer "Upgrading GitHub CLI"
    fireEvent.click(screen.getByTestId("cli-tool-view-log-gh"));
    expect(await screen.findByText("Upgrading GitHub CLI")).toBeVisible();
  });

  it("shows progressive LingerX Terminal sign-in when herdr-core is online and sends only allowlisted backend login commands", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());
    runtime.server.on(
      "GET",
      "/api/v1/computers/{computerId}/herdr-core/status",
      () => ({
        available: true,
        blocked_count: 0,
        core_id: "core-1",
        core_name: "local",
        finished_count: 0,
        live_count: 0,
        machines: [],
        pid: 1001,
        uptime_ms: 10_000,
        version: "0.9.0",
        working_count: 0,
      }),
    );

    const launchedPayloads: unknown[] = [];
    runtime.server.on(
      "POST",
      "/api/v1/computers/{computerId}/herdr-core/terminals",
      ({ body }) => {
        launchedPayloads.push(body);
        return {
          terminal: {
            address: "local/gh-signin",
            cols: 80,
            created_ms: Date.now(),
            cwd: "/Users/alice",
            labels: {},
            rows: 24,
            state: "running",
          },
        };
      },
    );

    renderCliToolsPanel({ runtime, simple: false });

    const terminalBtn = await screen.findByTestId("cli-tool-terminal-login-gh");
    expect(terminalBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(terminalBtn);

    await waitFor(() => expect(launchedPayloads).toHaveLength(1));
    expect(launchedPayloads[0]).toMatchObject({
      keep: true,
      line: "gh auth login --insecure-storage",
    });

    // Rejects injected multiline / control character commands
    expect(
      resolveAllowlistedLoginCommand(
        {
          ...makeCurated18Tools()[0]!,
          sandbox_login_command: "gh auth login\nrm -rf /",
          login_command: "gh auth login",
        },
        { preferSandbox: true },
      ),
    ).toBe("gh auth login");
  });

  it("renders a restrained cross-link from Connectors to Shared CLI Tools and maps cli_tools network activity label cleanly", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/external-connections", () => ({
      connections: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/webhooks", () => ({
      items: [],
    }));

    renderCliToolsPanel({
      initialEntry: "/t/tenant-northstar/settings/tools/connectors",
      runtime,
    });

    const crosslink = await screen.findByTestId(
      "tool-connectors-cli-tools-crosslink",
    );
    expect(
      within(crosslink).getByRole("link", { name: "Shared CLI Tools" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/tools/cli-tools");

    // Network activity source label mapping
    expect(networkActivityLabel("cli_tools")).toBe(
      cliToolsNetworkSourceMessages.networkActivitySource,
    );
    expect(cliToolsNetworkSourceMessages.networkActivitySource.source).toBe(
      "Shared CLI Tools",
    );
    expect(cliToolsZhCn.cliToolsNetworkSource.networkActivitySource).toBe(
      "\u901a\u7528\u547d\u4ee4\u884c\u5de5\u5177",
    );

    // Ensure official Everyday / Engineering mode copy and zero legacy Simple / Expert labels
    const enValues = Object.values(cliToolsMessages).map((entry) =>
      String(entry.source),
    );
    const zhValues = Object.values(cliToolsZhCn.cliToolsLingerx);
    for (const text of enValues) {
      expect(text).not.toMatch(/\b(?:Simple|Expert)\s+mode\b/i);
      expect(text).not.toMatch(
        /\b(?:Seatbelt|Runner Gateway|local_ai_control|argv|postinstall|worktree|daemon|XDG)\b/i,
      );
    }
    for (const text of zhValues) {
      expect(text).not.toMatch(
        /\u6781\u7b80\u6a21\u5f0f|\u4e13\u5bb6\u6a21\u5f0f/,
      );
    }
  });

  it("F1-a: aborts in-flight poll on cancel and refuses stale poll log duplication or running revert", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);

    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => makeStatusSnapshot());
    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
      job_id: "job-f1a-race",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      command_preview: "brew install schpet/tap/linear",
      status: "running",
      started_at: "2026-12-25T10:00:00Z",
    }));

    let pollCount = 0;
    let secondPollSignal: AbortSignal | null = null;
    let resolveSecondPoll!: (payload: Record<string, unknown>) => void;

    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, ({ request }) => {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          job_id: "job-f1a-race",
          tool_id: "linear",
          action: "install",
          installer: "brew",
          status: "running",
          started_at: "2026-12-25T10:00:00Z",
          command_preview: "brew install schpet/tap/linear",
          log_lines: ["line-1", "line-2"],
          next_cursor: 2,
        };
      }
      secondPollSignal = request.signal;
      return new Promise<Record<string, unknown>>((resolve) => {
        resolveSecondPoll = resolve;
      });
    });

    runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () => ({
      job_id: "job-f1a-race",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      status: "cancelled",
      started_at: "2026-12-25T10:00:00Z",
      finished_at: "2026-12-25T10:00:04Z",
      command_preview: "brew install schpet/tap/linear",
      log_lines: ["line-1", "line-2", "cancelled by owner"],
      next_cursor: 3,
    }));

    renderCliToolsPanel({ runtime, simple: false });
    fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));

    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "line-1\nline-2",
      ),
    );

    // Advance 1.5s so the second poll is in flight when Cancel is clicked
    await act(async () => {
      vi.advanceTimersByTime(CLI_TOOL_JOB_POLL_INTERVAL_MS);
    });
    await waitFor(() => expect(pollCount).toBe(2));
    expect(secondPollSignal).not.toBeNull();
    expect(secondPollSignal!.aborted).toBe(false);

    // Click Cancel while the second poll is still in flight
    fireEvent.click(screen.getByTestId("cli-tools-log-cancel"));

    // In-flight poll AbortController is aborted immediately
    expect(secondPollSignal!.aborted).toBe(true);

    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "line-1\nline-2\ncancelled by owner",
      ),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Cancelled");

    // Even if the stale in-flight poll resolves afterward with "running" and extra lines,
    // it must NOT duplicate logs, revert status to "Running", or show a poll error.
    await act(async () => {
      resolveSecondPoll({
        job_id: "job-f1a-race",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["line-2-dup", "line-3-stale"],
        next_cursor: 3,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
      "line-1\nline-2\ncancelled by owner",
    );
    expect(screen.getByRole("dialog")).toHaveTextContent("Cancelled");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("Running");
    expect(screen.queryByTestId("cli-tools-action-error")).toBeNull();
    expect(screen.queryByTestId("cli-tools-log-error")).toBeNull();

    // No further polling occurs after cancel
    await act(async () => {
      vi.advanceTimersByTime(CLI_TOOL_JOB_POLL_INTERVAL_MS * 3);
    });
    expect(pollCount).toBe(2);
  });

  it("F1-b: isolates concurrent non-brew tool cancellation from active polling tool and clears cancelled set on computer switch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);

    // Add a second online computer to verify cancelledServerJobIds resets on switch
    const betaComputerId = "comp-beta-2";
    runtime.seed.localComputers.push({
      ...runtime.seed.localComputers[0]!,
      computer_id: betaComputerId,
      display_name: "Beta Mac",
      status: "online",
    });

    let resolveAlphaRefresh: ((snap: CliToolsStatusResponse) => void) | null =
      null;
    let alphaRefreshHold = false;

    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, ({ params, query }) => {
      if (params.computerId === betaComputerId) {
        return makeStatusSnapshot();
      }
      if (query.get("refresh") === "true" && alphaRefreshHold) {
        return new Promise<CliToolsStatusResponse>((resolve) => {
          resolveAlphaRefresh = resolve;
        });
      }
      return makeStatusSnapshot({
        tools: makeCurated18Tools({
          opencli: { active_job_id: "job-tool-b-opencli" },
        }),
      });
    });

    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
      job_id: "job-tool-a-linear",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      command_preview: "brew install schpet/tap/linear",
      status: "running",
      started_at: "2026-12-25T10:00:00Z",
    }));

    const toolAPollCursors: string[] = [];
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, ({ params, query }) => {
      expect(params.jobId).toBe("job-tool-a-linear");
      const cursor = query.get("cursor") ?? "0";
      toolAPollCursors.push(cursor);
      if (toolAPollCursors.length === 1) {
        return {
          job_id: "job-tool-a-linear",
          tool_id: "linear",
          action: "install",
          installer: "brew",
          status: "running",
          started_at: "2026-12-25T10:00:00Z",
          command_preview: "brew install schpet/tap/linear",
          log_lines: ["a-line-1", "a-line-2"],
          next_cursor: 2,
        };
      }
      return {
        job_id: "job-tool-a-linear",
        tool_id: "linear",
        action: "install",
        installer: "brew",
        status: "running",
        started_at: "2026-12-25T10:00:00Z",
        command_preview: "brew install schpet/tap/linear",
        log_lines: ["a-line-3"],
        next_cursor: 3,
      };
    });

    const cancelledJobIds: string[] = [];
    runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, ({ params }) => {
      cancelledJobIds.push(params.jobId!);
      return {
        job_id: params.jobId!,
        tool_id: "opencli",
        action: "install",
        installer: "npm",
        status: "cancelled",
        started_at: "2026-12-25T10:00:00Z",
        finished_at: "2026-12-25T10:00:03Z",
        command_preview: "npm install -g @jackwener/opencli",
        log_lines: ["b-line-1", "b-cancelled"],
        next_cursor: 99,
      };
    });

    renderCliToolsPanel({ runtime, simple: false });

    // Confirm concurrent Tool B (opencli) shows server-running cancel control
    expect(await screen.findByTestId("cli-tool-cancel-opencli")).toBeVisible();

    // Start Tool A (linear) and wait for its first poll (cursor 0 -> 2)
    fireEvent.click(screen.getByTestId("cli-tool-install-linear"));
    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "a-line-1\na-line-2",
      ),
    );

    // Hold the post-cancel status refresh so we prove Tool B exits running immediately
    alphaRefreshHold = true;
    fireEvent.click(screen.getByTestId("cli-tool-cancel-opencli"));

    await waitFor(() =>
      expect(cancelledJobIds).toEqual(["job-tool-b-opencli"]),
    );
    // Tool B exits running immediately via cancelledServerJobIds even before refresh resolves
    await waitFor(() =>
      expect(screen.queryByTestId("cli-tool-cancel-opencli")).toBeNull(),
    );

    // Tool A's drawer and logs remain completely untouched by Tool B's cancel
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Installing Linear CLI",
    );
    expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
      "a-line-1\na-line-2",
    );

    // Next 1.5s poll for Tool A still uses cursor=2 (not Tool B's cursor=99) and appends a-line-3
    await act(async () => {
      vi.advanceTimersByTime(CLI_TOOL_JOB_POLL_INTERVAL_MS);
    });
    await waitFor(() => expect(toolAPollCursors).toEqual(["0", "2"]));
    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "a-line-1\na-line-2\na-line-3",
      ),
    );

    // Release held refresh
    alphaRefreshHold = false;
    await act(async () => {
      resolveAlphaRefresh?.(
        makeStatusSnapshot({
          tools: makeCurated18Tools({
            opencli: { active_job_id: undefined },
          }),
        }),
      );
      await Promise.resolve();
    });

    // Switch computer Alpha -> Beta -> Alpha: cancelledServerJobIds must reset so
    // a server-reported active_job_id on Alpha is shown fresh after switching back.
    fireEvent.click(screen.getByTestId("cli-tools-log-close"));
    const alphaName = runtime.seed.localComputers[0]!.display_name;
    const picker = await screen.findByRole("combobox", {
      name: /Choose Local Computer|Computer/i,
    });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /Beta Mac/i }));
    await waitFor(() =>
      expect(screen.queryByTestId("cli-tool-cancel-opencli")).toBeNull(),
    );

    fireEvent.click(
      await screen.findByRole("combobox", {
        name: /Choose Local Computer|Computer/i,
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: new RegExp(alphaName, "i") }),
    );
    expect(await screen.findByTestId("cli-tool-cancel-opencli")).toBeVisible();
  });

  it("keeps the new drawer and cursor when a previous cancellation settles", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () =>
      makeStatusSnapshot({
        tools: makeCurated18Tools({
          linear: { active_job_id: "first" },
          opencli: { active_job_id: "second" },
        }),
      }),
    );
    const job = (id: string) => ({
      job_id: id,
      tool_id: id === "first" ? "linear" : "opencli",
      action: "install",
      installer: "npm",
      status: "running",
      command_preview: "npm install -g example",
      started_at: "2026-12-25T10:00:00Z",
    });
    const cursors: string[] = [];
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, ({ params, query }) => {
      if (params.jobId === "first") {
        return { ...job("first"), log_lines: ["starting"], next_cursor: 1 };
      }
      cursors.push(query.get("cursor") ?? "");
      return cursors.length === 1
        ? { ...job("second"), log_lines: ["one", "two"], next_cursor: 2 }
        : {
            ...job("second"),
            log_lines: ["three"],
            next_cursor: 3,
            status: "succeeded",
          };
    });
    let finishCancel!: (job: unknown) => void;
    const pending = new Promise((resolve) => {
      finishCancel = resolve;
    });
    runtime.server.on("POST", CLI_TOOLS_JOB_CANCEL_PATH, () => pending);

    renderCliToolsPanel({ runtime });
    fireEvent.click(await screen.findByTestId("cli-tool-view-log-linear"));
    await screen.findByText("starting");
    fireEvent.click(screen.getByTestId("cli-tools-log-cancel"));
    fireEvent.click(screen.getByTestId("cli-tools-log-close"));
    fireEvent.click(screen.getByTestId("cli-tool-view-log-opencli"));
    const output = screen.getByTestId("cli-tools-log-output");
    await waitFor(() => expect(output.textContent).toBe("one\ntwo"));
    await act(async () => {
      finishCancel({
        ...job("first"),
        status: "cancelled",
        log_lines: ["cancelled"],
        next_cursor: 99,
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("cli-tool-cancel-linear")).toBeNull(),
    );
    expect(output.textContent).toBe("one\ntwo");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLI_TOOL_JOB_POLL_INTERVAL_MS);
    });
    expect(cursors).toEqual(["0", "2"]);
    await waitFor(() => expect(output.textContent).toBe("one\ntwo\nthree"));
  });

  it("P3 handleViewLog: opens new server active_job_id instead of reusing a stale completed activeJob", async () => {
    const runtime = createTestTeamHubRuntime();
    installDefaultHerdrOffline(runtime);

    let statusPhase: "initial" | "new-server-job" = "initial";
    runtime.server.on("GET", CLI_TOOLS_STATUS_PATH, () => {
      if (statusPhase === "new-server-job") {
        return makeStatusSnapshot({
          tools: makeCurated18Tools({
            linear: { active_job_id: "job-new-server" },
          }),
        });
      }
      return makeStatusSnapshot();
    });

    runtime.server.on("POST", CLI_TOOLS_JOBS_PATH, () => ({
      job_id: "job-old-completed",
      tool_id: "linear",
      action: "install",
      installer: "brew",
      command_preview: "brew install schpet/tap/linear",
      status: "running",
      started_at: "2026-12-25T10:00:00Z",
    }));

    const fetchedJobIds: string[] = [];
    runtime.server.on("GET", CLI_TOOLS_JOB_DETAIL_PATH, ({ params }) => {
      fetchedJobIds.push(params.jobId!);
      if (params.jobId === "job-old-completed") {
        return {
          job_id: "job-old-completed",
          tool_id: "linear",
          action: "install",
          installer: "brew",
          status: "succeeded",
          exit_code: 0,
          started_at: "2026-12-25T10:00:00Z",
          finished_at: "2026-12-25T10:00:02Z",
          command_preview: "brew install schpet/tap/linear",
          log_lines: ["old-job-done"],
          next_cursor: 1,
        };
      }
      return {
        job_id: "job-new-server",
        tool_id: "linear",
        action: "upgrade",
        installer: "brew",
        status: "running",
        started_at: "2026-12-25T10:05:00Z",
        command_preview: "brew upgrade schpet/tap/linear",
        log_lines: ["new-job-line-1"],
        next_cursor: 1,
      };
    });

    renderCliToolsPanel({ runtime, simple: false });

    // Start & finish job-old-completed, then close drawer
    fireEvent.click(await screen.findByTestId("cli-tool-install-linear"));
    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "old-job-done",
      ),
    );
    fireEvent.click(screen.getByTestId("cli-tools-log-close"));
    expect(screen.queryByTestId("cli-tools-log-drawer")).toBeNull();

    // Server now reports a brand-new active_job_id for linear
    statusPhase = "new-server-job";
    fireEvent.click(screen.getByTestId("cli-tools-refresh"));
    const viewLogBtn = await screen.findByTestId("cli-tool-view-log-linear");

    // Clicking View log opens job-new-server instead of reopening job-old-completed
    fireEvent.click(viewLogBtn);
    await waitFor(() =>
      expect(screen.getByTestId("cli-tools-log-output").textContent).toBe(
        "new-job-line-1",
      ),
    );
    expect(fetchedJobIds).toEqual(["job-old-completed", "job-new-server"]);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Upgrading Linear CLI",
    );
  });
});
