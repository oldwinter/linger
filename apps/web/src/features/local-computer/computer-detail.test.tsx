import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeHealthObservation,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { ComputerDetail } from "./computer-detail";

function render(ui: ReactElement, runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderUi(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
}

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["upgrading_v2", "constructor", { id: "ready" }])(
  "falls back to the unknown runtime label online and offline for %j",
  (status) => {
    const computer: TeamHubLocalComputerPage["items"][number] = {
      computer_id: "studio",
      display_name: "Studio",
      status: "offline",
      active_operations: 0,
      upgrade_required: false,
      workspace_grants: [],
      runtimes: [{ type: "codex", status: status as "unknown", models: [] }],
    };
    const props = { agents: [], tenantId: "tenant-1", onRemove: vi.fn() };
    const { rerender } = render(
      <ComputerDetail {...props} computer={computer} />,
    );
    expect(screen.getByText("Not checked yet")).toBeVisible();
    rerender(
      <ComputerDetail
        {...props}
        computer={{
          ...computer,
          computer_id: "online-studio",
          status: "online",
        }}
      />,
    );
    expect(screen.getByText("Couldn't check")).toBeVisible();
  },
);

it("uses the target Computer platform for the required update", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "windows",
    display_name: "Windows PC",
    status: "online",
    platform: "win32",
    upgrade_required: true,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [],
  };
  const props = {
    agents: [],
    tenantId: "tenant-1",
    onRemove: vi.fn(),
  };
  const { unmount } = render(<ComputerDetail {...props} computer={computer} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(
    screen.getByText(
      "irm 'http://localhost:3000/install/linger-computer.ps1' | iex",
    ),
  ).toBeVisible();
  unmount();

  render(
    <ComputerDetail
      {...props}
      computer={{ ...computer, computer_id: "legacy", platform: undefined }}
    />,
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Update" })[0]!);
  expect(screen.getByRole("combobox")).toHaveValue("");
  expect(screen.queryByText(/linger-computer.ps1/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(await screen.findByRole("option", { name: "Linux" }));
  expect(screen.getByText(/curl -fsSL/)).toBeVisible();
});

it("keeps the last reported presentation stable throughout reconnect churn", () => {
  vi.useFakeTimers();
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "legacy",
    display_name: "Legacy Computer",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.1.0",
    recommended_version: "0.2.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  const props = {
    agents: [],
    tenantId: "tenant-1",
    onRemove: vi.fn(),
  };
  const { rerender } = render(
    <ComputerDetail {...props} computer={computer} />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Online");
  const offline = {
    ...computer,
    status: "offline" as const,
    daemon_version: undefined,
    recommended_version: undefined,
    runtimes: [
      { type: "codex" as const, status: "error" as const, models: [] },
    ],
  };
  for (let iteration = 0; iteration < 3; iteration++) {
    rerender(<ComputerDetail {...props} computer={offline} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    rerender(<ComputerDetail {...props} computer={computer} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
  }
  rerender(<ComputerDetail {...props} computer={offline} />);
  act(() => {
    vi.advanceTimersByTime(15_000);
  });
  expect(screen.getByRole("status")).toHaveTextContent("Offline");
  // An offline Computer keeps the AI apps it last reported.
  expect(screen.getByText("Last seen ready")).toBeVisible();
});

it("shows What this Mac can do only for macOS computers", () => {
  const base: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "comp-1",
    display_name: "Dev Machine",
    platform: "linux",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  const props = {
    agents: [],
    canDoHref: "/t/tenant-northstar/settings/computers/comp-1/can-do",
    localModelsHref: "/t/tenant-northstar/settings/models?computer=comp-1",
    onRemove: vi.fn(),
    tenantId: "tenant-northstar",
  };

  const { rerender } = render(<ComputerDetail {...props} computer={base} />);
  expect(
    screen.queryByRole("link", { name: "What this Mac can do" }),
  ).toBeNull();

  rerender(
    <ComputerDetail {...props} computer={{ ...base, platform: "win32" }} />,
  );
  expect(
    screen.queryByRole("link", { name: "What this Mac can do" }),
  ).toBeNull();

  rerender(
    <ComputerDetail {...props} computer={{ ...base, platform: "darwin" }} />,
  );
  const canDoLink = screen.getByRole("link", { name: "What this Mac can do" });
  expect(canDoLink).toHaveAttribute(
    "href",
    "/t/tenant-northstar/settings/computers/comp-1/can-do",
  );
  const manageModelsLink = screen.getByRole("link", {
    name: /Manage local models/,
  });
  expect(manageModelsLink).toHaveClass("gap-3.5");
  expect(manageModelsLink.querySelector("span.size-8")).not.toBeNull();
  expect(canDoLink.querySelector("span.size-8")).not.toBeNull();

  // Shows live attention status on both the System row and summary header action.
  const onOpenCanDo = vi.fn();
  rerender(
    <ComputerDetail
      {...props}
      computer={{ ...base, platform: "darwin" }}
      onOpenCanDo={onOpenCanDo}
      permissionSummary={{
        attention: 1,
        granted: 1,
        relaunchRequired: false,
        total: 2,
      }}
    />,
  );
  expect(screen.getByText("1 needed")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Mac permissions" }));
  expect(onOpenCanDo).toHaveBeenCalledOnce();
});

it("keeps Hint wrappers free of double tab stops on interactive controls", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "comp-mac",
    display_name: "Mac Studio",
    platform: "darwin",
    runtimes: [
      { models: [], status: "authentication_required", type: "codex" },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  // HarnessTile renders the interactive Sign in button without a nested Hint wrapper.
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const signInButton = within(harnessRegion).getByRole("button", {
    name: "Sign in to Codex",
  });
  expect(signInButton.closest(".group\\/hint")).toBeNull();
});

it("shows agy update instead of the install script when updating an outdated Antigravity CLI", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
    () => teamHubErrorResponse(409, "RUNTIME_SETUP_UNSUPPORTED"),
  );
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-1",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "antigravity",
        status: "incompatible",
        version: "1.5.9",
        error_code: "RUNTIME_INCOMPATIBLE",
        message: "antigravity version 1.5.9 is below minimum 1.5.12",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
    runtime,
  );
  fireEvent.click(
    screen.getAllByRole("button", { name: "Update Antigravity" })[0]!,
  );
  expect(
    screen.getByRole("dialog", { name: /Update Antigravity/ }),
  ).toBeVisible();
  expect((await screen.findAllByText("agy update")).length).toBeGreaterThan(0);
  expect(
    screen.queryByText(/antigravity\.google\/cli\/install\.sh/),
  ).not.toBeInTheDocument();
});

it("tells an older Computer to update Linger instead of offering Antigravity", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "desktop",
    display_name: "Desktop Mac",
    status: "online",
    upgrade_required: false,
    daemon_version: "0.52.0",
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "ready", models: [] },
      { type: "codex", status: "not_installed", models: [] },
      { type: "pi", status: "not_installed", models: [] },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );
  const apps = screen.getByRole("region", { name: "Harness" });
  expect(apps).toHaveTextContent("Needs a newer LingerX");
  // Codex can still be added; Antigravity cannot until Linger is updated, and
  // Pi ships with Linger, so it is listed but never offers Add.
  expect(apps).toHaveTextContent("Pi");
  expect(screen.getAllByRole("button", { name: /^Add / })).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Add Codex" })).toBeVisible();
});

it("shows live in-app reconnect and status refresh actions for this desktop computer", async () => {
  const getStatus = vi
    .fn()
    .mockResolvedValueOnce({
      activeOperations: 2,
      bridge: "disconnected",
      computerId: "this-mac",
      runtime: "ready",
    })
    .mockResolvedValueOnce({
      activeOperations: 0,
      bridge: "online",
      computerId: "this-mac",
      runtime: "ready",
    });
  const enroll = vi.fn(async () => ({ computerId: "this-mac" }));
  const onRefreshStatus = vi.fn();
  Object.assign(window, {
    lingerDesktop: {
      computer: {
        enroll,
        getStatus,
        onStatus: vi.fn(() => () => {}),
      },
    },
  });
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 2,
    computer_id: "this-mac",
    display_name: "Studio Mac",
    platform: "darwin",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "offline",
    upgrade_required: false,
    workspace_grants: [],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRefreshStatus={onRefreshStatus}
      tenantId="tenant-1"
    />,
  );

  expect(await screen.findByText("This computer")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
  expect(onRefreshStatus).toHaveBeenCalledTimes(1);

  fireEvent.click(
    screen.getByRole("button", { name: "Reconnect this computer" }),
  );
  expect(enroll).toHaveBeenCalledTimes(1);
});

it("prioritizes active and installed harnesses above available ones and lists the Agents", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-air",
    display_name: "whitedeMacBook-Air.local",
    status: "online",
    platform: "darwin",
    daemon_version: "0.65.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      { type: "claude", status: "not_installed", models: [] },
      { type: "codex", status: "ready", version: "0.171.0", models: [] },
      { type: "pi", status: "ready", version: "1.6.0", models: [] },
      { type: "antigravity", status: "ready", models: [] },
    ],
  };
  const timestamp = "2026-07-31T09:00:00Z";
  const agent = {
    actor: {
      created_at: timestamp,
      display_name: "Code Reviewer",
      handle: "@code_reviewer",
      id: "actor-reviewer",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    },
    agent_management_id: "agent-reviewer",
    agent_type: "general" as const,
    configuration_revision: 1,
    created_at: timestamp,
    created_by: {
      id: "actor-human",
      kind: "human" as const,
      tenant_id: "tenant-1",
      display_name: "White",
    },
    description: "",
    instructions: "Review PRs.",
    runtime: {
      model: "openai/gpt-5.4",
      placement: {
        computer_id: "mac-air",
        runtime_type: "claude" as const,
        type: "local" as const,
      },
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "workspace" as const,
  };
  render(
    <ComputerDetail
      activeRuntime="codex"
      agents={[agent]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  // OS and app version sit directly on the hero card without requiring hover.
  expect(screen.getByText("macOS")).toBeVisible();

  // Active and installed harnesses precede available ones on the horizontal rail.
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const harnessText = harnessRegion.textContent ?? "";
  expect(harnessText.indexOf("Codex")).toBeLessThan(harnessText.indexOf("Pi"));
  expect(harnessText.indexOf("Pi")).toBeLessThan(
    harnessText.indexOf("Antigravity"),
  );
  expect(harnessText.indexOf("Antigravity")).toBeLessThan(
    harnessText.indexOf("Claude Code"),
  );
  expect(harnessRegion).not.toHaveTextContent(/In use|Ready/);

  // Agents are managed from their chats, not listed on the Computer.
  expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
});

it("lights an installed Pi without a model source and reports its other failures", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "desktop",
    display_name: "Desktop Mac",
    status: "online",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "pi", status: "authentication_required", models: [] }],
  };
  const props = {
    agents: [],
    localModelsHref: "/t/tenant-1/settings/models",
    onRemove: vi.fn(),
    tenantId: "tenant-1",
  };
  const { rerender } = render(
    <ComputerDetail {...props} computer={computer} />,
  );
  expect(
    screen.queryByRole("button", { name: "Set up" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("Couldn't check")).not.toBeInTheDocument();

  rerender(
    <ComputerDetail
      {...props}
      computer={{
        ...computer,
        runtimes: [{ type: "pi", status: "error", models: [] }],
      }}
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Set up" }),
  ).not.toBeInTheDocument();
  expect(screen.getAllByText("Couldn't check")[0]).toBeVisible();
});

it("shows an outdated Computer that cannot connect as offline", () => {
  render(
    <ComputerDetail
      agents={[]}
      computer={{
        computer_id: "old",
        display_name: "Old Mac",
        status: "offline",
        upgrade_required: true,
        active_operations: 0,
        workspace_grants: [],
        runtimes: [],
      }}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );
  const statuses = screen
    .getAllByRole("status")
    .map((status) => status.textContent);
  expect(statuses.join(" ")).toContain("Offline");
  expect(statuses.join(" ")).not.toContain("Online");
});

it("wraps all 8 BYOR runtime choices and stacks setup steps on mobile viewports", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
    () => teamHubErrorResponse(409, "RUNTIME_SETUP_UNSUPPORTED"),
  );
  const computer = {
    active_operations: 0,
    computer_id: "mac-empty",
    daemon_version: "0.74.0",
    display_name: "Empty Mac",
    platform: "darwin" as const,
    runtimes: [
      { models: [], status: "not_installed" as const, type: "claude" as const },
      { models: [], status: "not_installed" as const, type: "codex" as const },
      { models: [], status: "not_installed" as const, type: "pi" as const },
      {
        models: [],
        status: "not_installed" as const,
        type: "antigravity" as const,
      },
      { models: [], status: "not_installed" as const, type: "gemini" as const },
      { models: [], status: "not_installed" as const, type: "cursor" as const },
      {
        models: [],
        status: "not_installed" as const,
        type: "opencode" as const,
      },
      { models: [], status: "not_installed" as const, type: "hermes" as const },
    ],
    status: "online" as const,
    upgrade_required: false,
    workspace_grants: [],
  };

  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
    runtime,
  );

  fireEvent.click(screen.getByRole("button", { name: "Set up Claude Code" }));
  const dialog = screen.getByRole("dialog");
  const hermesOption = await within(dialog).findByRole("button", {
    name: "Hermes",
  });
  expect(hermesOption.parentElement).toHaveClass("flex-wrap", "max-w-full");
  await waitFor(() => {
    const stepsList = dialog.querySelector("ol");
    expect(stepsList).not.toBeNull();
    expect(stepsList).toHaveClass("grid-cols-1", "sm:grid-cols-3");
  });
});

it("offers an optional Update button on a ready harness only when available_version is present", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-2",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "codex",
        status: "ready",
        version: "0.171.0",
        available_version: "0.180.0",
        models: [],
      },
      {
        type: "claude",
        status: "ready",
        version: "2.1.326",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  const updateButtons = within(harnessRegion).getAllByRole("button", {
    name: "Update Codex",
  });
  expect(updateButtons).toHaveLength(1);
  expect(harnessRegion).not.toHaveTextContent(/In use|Ready/);
  const updateTooltip = screen.getByRole("tooltip", {
    hidden: true,
    name: "Update Codex to 0.180.0",
  });
  const cardTooltip = screen.getByRole("tooltip", {
    hidden: true,
    name: /Codex 0\.171\.0/,
  });
  expect(updateTooltip).toBeInTheDocument();
  expect(cardTooltip).toBeInTheDocument();
  // Sibling hints keep the card tooltip and Update button tooltip completely non-nested.
  expect(cardTooltip.parentElement?.contains(updateTooltip)).toBe(false);
  expect(updateTooltip.parentElement?.contains(cardTooltip)).toBe(false);
});

it("offers Update before Sign in when a signed-out harness has an available update", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-codex",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "codex",
        status: "authentication_required",
        version: "codex-cli 0.171.0-alpha.13",
        available_version: "0.171.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(
    screen.getAllByRole("button", { name: "Update Codex" })[0],
  ).toBeVisible();
  expect(
    within(harnessRegion).getAllByRole("button", { name: "Update Codex" }),
  ).toHaveLength(1);
  expect(harnessRegion).not.toHaveTextContent("Sign in");
  expect(
    within(harnessRegion).getByRole("tooltip", {
      hidden: true,
      name: "Update Codex to 0.171.0",
    }),
  ).toBeInTheDocument();
});

it("never treats unconfigured Pi as a signed-out subscription harness", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-pi",
    display_name: "Studio Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "pi",
        status: "authentication_required",
        version: "1.6.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      localModelsHref="/t/tenant-1/settings/models"
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  expect(
    screen.getByRole("button", { name: "Set up Claude Code" }),
  ).toBeVisible();
  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(harnessRegion).toHaveTextContent("Claude Code");
  expect(harnessRegion).toHaveTextContent("Codex");
  expect(harnessRegion).toHaveTextContent("Pi");
  expect(harnessRegion).toHaveTextContent("Antigravity");
  expect(harnessRegion).not.toHaveTextContent(/Signed out|Sign in/);
});

it("shows an installed Pi as last seen ready while its Computer is offline", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-pi",
    display_name: "Studio Mac",
    status: "offline",
    platform: "darwin",
    daemon_version: "0.79.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "pi",
        status: "authentication_required",
        version: "1.6.0",
        models: [],
      },
    ],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  const harnessRegion = screen.getByRole("region", { name: "Harness" });
  expect(harnessRegion).toHaveTextContent("Last seen ready");
  expect(harnessRegion).not.toHaveTextContent("Last seen signed out");
});

it("offers a recommended Linger Computer update without calling it required", () => {
  const computer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "mac-cli",
    display_name: "Build Mac",
    status: "online",
    platform: "darwin",
    daemon_version: "0.1.0",
    recommended_version: "0.2.0",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [{ type: "codex", status: "ready", models: [] }],
  };
  render(
    <ComputerDetail
      agents={[]}
      cliInstallAvailable
      computer={computer}
      onRemove={vi.fn()}
      tenantId="tenant-1"
    />,
  );

  expect(screen.queryByText("Update required")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Update to 0.2.0" }));
  expect(screen.getByRole("dialog", { name: "Update to 0.2.0" })).toBeVisible();
});

it("opens the organizer only on the enrolled Desktop and waits for a folder choice", async () => {
  const fileOrganizer = vi.fn(async () => ({ code: "cancelled" }));
  Object.assign(window, {
    lingerDesktop: {
      fileOrganizer,
      computer: {
        getStatus: async () => ({
          computerId: "local",
          bridge: "online",
          runtime: "ready",
          activeOperations: 0,
        }),
        onStatus: () => () => {},
      },
    },
  });
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "local",
    display_name: "Local",
    platform: "darwin",
    runtimes: [],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  const detail = (computerId: string) => (
    <ComputerDetail
      agents={[]}
      computer={{ ...computer, computer_id: computerId }}
      tenantId="t"
    />
  );
  const { rerender } = render(detail("local"));
  fireEvent.click(
    await screen.findByRole("button", { name: /Organize local files/ }),
  );
  const choose = await screen.findByRole("button", { name: "Choose folder" });
  expect(fileOrganizer).not.toHaveBeenCalled();
  fireEvent.click(choose);
  await waitFor(() =>
    expect(fileOrganizer).toHaveBeenCalledWith({
      action: "pick",
      tenantId: "t",
      computerId: "local",
    }),
  );
  rerender(detail("remote"));
  expect(
    screen.queryByRole("button", { name: /Organize local files/ }),
  ).toBeNull();
  expect(
    screen.queryByRole("dialog", { name: "Organize local files" }),
  ).toBeNull();
});

it("renders runtime health probes and offers a manual re-check", () => {
  const onRefreshStatus = vi.fn();
  const observation = (
    state: "healthy" | "failed" | "unknown",
  ): TeamHubLocalRuntimeHealthObservation => ({
    state,
    evidence:
      state === "healthy"
        ? "catalog_available"
        : "insufficient_terminal_evidence",
    failure_reason: state === "healthy" ? "none" : "unknown",
    next:
      state === "healthy" ? "none" : "retry_isolated_default_execution_probe",
  });
  const computer: TeamHubLocalComputerPage["items"][number] = {
    active_operations: 0,
    computer_id: "health-check",
    display_name: "Health Check Mac",
    platform: "darwin",
    runtimes: [
      {
        models: [],
        status: "ready",
        type: "codex",
        health: {
          overall_state: "unknown",
          trigger: "manual",
          model: observation("healthy"),
          communication: observation("unknown"),
          execution: observation("failed"),
          files: observation("healthy"),
          permissions: observation("healthy"),
        },
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
  render(
    <ComputerDetail
      agents={[]}
      computer={computer}
      onRefreshStatus={onRefreshStatus}
      tenantId="tenant-1"
    />,
  );
  expect(screen.getByLabelText("Runtime health")).toHaveTextContent("Unknown");
  expect(screen.getByLabelText("Runtime health")).toHaveTextContent(
    "execution",
  );
  expect(screen.getByLabelText("Runtime health")).toHaveTextContent(
    "Retry the default execution probe",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Re-check Codex health" }),
  );
  expect(onRefreshStatus).toHaveBeenCalledOnce();
});

it("shows locked credentials before prompting for setup", () => {
  render(
    <ComputerDetail
      agents={[]}
      onRemove={vi.fn()}
      tenantId="tenant-1"
      computer={{
        computer_id: "desktop",
        display_name: "Desktop",
        status: "online",
        upgrade_required: false,
        active_operations: 0,
        workspace_grants: [],
        runtimes: [],
        local_plugins: [
          {
            id: "sample",
            name: "Sample",
            capabilities: ["runtime"],
            enabled: false,
            installed: true,
            status: "error",
            source: "local",
            error_code: "PLUGIN_CREDENTIALS_LOCKED",
            allowed_env: [
              { key: "TOKEN", label: "Token", secret: true, required: true },
            ],
            configured_env_keys: [],
            models: [],
          },
        ],
      }}
    />,
  );
  expect(screen.getByTitle("Sample")).toHaveTextContent(
    "Credentials unavailable",
  );
});

it("renders safely when local_plugins contains null entries and null env arrays", () => {
  render(
    <ComputerDetail
      agents={[]}
      onRemove={vi.fn()}
      tenantId="tenant-1"
      computer={{
        computer_id: "desktop",
        display_name: "Desktop",
        status: "online",
        upgrade_required: false,
        active_operations: 0,
        workspace_grants: [],
        runtimes: [],
        local_plugins: [
          null as never,
          {
            id: "broken-cli",
            name: "Broken CLI",
            capabilities: ["runtime"],
            enabled: false,
            installed: true,
            status: "authentication_required",
            source: "local",
            allowed_env: null as never,
            configured_env_keys: null as never,
            models: null as never,
          },
        ],
      }}
    />,
  );
  expect(screen.getByTitle("Broken CLI")).toBeVisible();
});

it("degrades gracefully when runtime.health is empty, partial, or non-object (#3664 P1-3)", () => {
  const baseComputer: TeamHubLocalComputerPage["items"][number] = {
    computer_id: "health-box",
    display_name: "Health Box",
    status: "online",
    upgrade_required: false,
    active_operations: 0,
    workspace_grants: [],
    runtimes: [
      {
        type: "codex",
        status: "ready",
        models: [],
        health: {} as never,
      },
    ],
  };
  const props = { agents: [], onRemove: vi.fn(), tenantId: "tenant-1" };
  const { rerender } = render(
    <ComputerDetail {...props} computer={baseComputer} />,
  );
  const healthRegion = screen.getByLabelText("Runtime health");
  expect(healthRegion).toHaveTextContent("Unknown");
  expect(healthRegion).toHaveTextContent("Model");
  expect(healthRegion).toHaveTextContent("Permissions");

  rerender(
    <ComputerDetail
      {...props}
      computer={{
        ...baseComputer,
        runtimes: [
          {
            type: "codex",
            status: "ready",
            models: [],
            health: {
              overall_state: "failed",
              model: null,
              communication: "bad",
              execution: {
                state: "failed",
                next: "retry_isolated_default_execution_probe",
              },
              files: [],
              permissions: 42,
            } as never,
          },
        ],
      }}
    />,
  );
  expect(screen.getByLabelText("Runtime health")).toHaveTextContent(
    "Retry the default execution probe",
  );

  rerender(
    <ComputerDetail
      {...props}
      computer={{
        ...baseComputer,
        runtimes: [
          {
            type: "codex",
            status: "ready",
            models: [],
            health: "malformed" as never,
          },
        ],
      }}
    />,
  );
  expect(screen.queryByLabelText("Runtime health")).toBeNull();
});
