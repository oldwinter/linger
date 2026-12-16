import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HerdrCoreApiError, type HerdrCoreClient } from "./api";
import { HerdrCoreComputerDialog } from "./herdr-core-computer-drawer";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import type {
  DesktopHerdrCoreApi,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreWorktreeStatusResponse,
} from "./types";
import { WorktreeDiffStepInView } from "./worktree-diff-view";

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

const SAMPLE_DIFF = [
  "diff --git a/src/panel.ts b/src/panel.ts",
  "--- a/src/panel.ts",
  "+++ b/src/panel.ts",
  "@@ -1,3 +1,4 @@",
  " export function greet() {",
  '-  return "old";',
  '+  return "new";',
  "+  // extra line",
  " }",
].join("\n");

function makeSampleTerminal(
  overrides: Partial<HerdrCoreTerminal> = {},
): HerdrCoreTerminal {
  return {
    address: "t1",
    name: "worker-diff",
    state: "live",
    cwd: "/worktrees/linger-9a6d-diff",
    labels: {
      "linger.room": "room-1",
      "linger.worktree": "/worktrees/linger-9a6d-diff",
      "linger.worktree_branch": "linger/9a6d-diff",
    },
    cols: 100,
    rows: 30,
    created_ms: 1_700_000_000_000,
    status: { state: "working", msg: "Editing src/panel.ts" },
    ...overrides,
  };
}

function makeSampleWorktreeStatus(
  overrides: Partial<HerdrCoreWorktreeStatusResponse> = {},
): HerdrCoreWorktreeStatusResponse {
  return {
    worktree: {
      id: "wt_1234567890abcdef",
      repo_path: "/repos/linger",
      path: "/worktrees/linger-9a6d-diff",
      branch: "linger/9a6d-diff",
      head_sha: "abc12345",
      dirty_count: 1,
      is_main: false,
      managed: true,
      terminal_address: "t1",
    },
    is_git: true,
    branch: "linger/9a6d-diff",
    head_sha: "abc12345",
    head_subject: "feat: add diff step-in",
    ahead: 2,
    behind: 0,
    dirty_count: 1,
    files: [
      {
        path: "src/panel.ts",
        index_status: ".",
        worktree_status: "M",
        staged: false,
        untracked: false,
        additions: 2,
        deletions: 1,
      },
    ],
    diff_path: "",
    staged: false,
    diff: SAMPLE_DIFF,
    diff_truncated: false,
    pr: {
      number: 245,
      title: "Worktree Diff Step-In",
      url: "https://github.com/oldwinter/linger/pull/245",
      state: "OPEN",
      is_draft: false,
    },
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<HerdrCoreClient> = {}) {
  const status: HerdrCoreStatusResponse = {
    available: true,
    version: "0.1.21",
    core_id: "core-1",
    core_name: "mac-local",
    pid: 1234,
    uptime_ms: 5000,
    live_count: 1,
    finished_count: 0,
    blocked_count: 0,
    working_count: 1,
    machines: [],
  };
  const sendPrompt = vi.fn(async () => ({ status: "ok", started: true }));
  const launchTerminal = vi.fn(async () => ({
    terminal: makeSampleTerminal({ address: "t2", name: "new-worker" }),
  }));
  const getWorktreeStatus = vi.fn(async () => makeSampleWorktreeStatus());
  const getWorktreeTree = vi.fn(async () => ({
    worktree_path: "/worktrees/linger-9a6d-diff",
    path: "",
    parent_path: "",
    entries: [
      {
        name: "src",
        path: "src",
        kind: "dir" as const,
        size_bytes: 0,
        modified_at: "2026-12-04T00:00:00Z",
        restricted: false,
      },
      {
        name: "README.md",
        path: "README.md",
        kind: "file" as const,
        size_bytes: 12,
        modified_at: "2026-12-04T00:00:00Z",
        restricted: false,
      },
      {
        name: ".env",
        path: ".env",
        kind: "file" as const,
        size_bytes: 20,
        modified_at: "2026-12-04T00:00:00Z",
        restricted: true,
      },
    ],
    total_entries: 3,
    truncated: false,
  }));
  const getWorktreeFile = vi.fn(async () => ({
    worktree_path: "/worktrees/linger-9a6d-diff",
    path: "README.md",
    name: "README.md",
    size_bytes: 12,
    line_count: 1,
    language: "markdown",
    is_binary: false,
    truncated: false,
    content: "# Hello Docs\n",
  }));
  const removeWorktree = vi.fn(async () => ({
    removed: true,
    path: "/worktrees/linger-9a6d-diff",
  }));

  const client: HerdrCoreClient = {
    computerId: "comp-1",
    transportMode: "desktop_direct",
    directBridge: null,
    getStatus: vi.fn(async () => status),
    listTerminals: vi.fn(async () => ({
      terminals: [makeSampleTerminal()],
      machines: [],
    })),
    getTerminal: vi.fn(async () => ({ terminal: makeSampleTerminal() })),
    readTerminal: vi.fn(async () => ({ text: "ready\n", complete: true })),
    launchTerminal,
    sendPrompt,
    sendKeys: vi.fn(async () => ({ ok: true })),
    interruptTerminal: vi.fn(async () => ({ outcome: "ok" })),
    killTerminal: vi.fn(async () => ({ ok: true })),
    removeTerminal: vi.fn(async () => undefined),
    labelTerminal: vi.fn(async () => ({ ok: true })),
    putFile: vi.fn(async () => ({ path: "/tmp/a.txt" })),
    listTemplates: vi.fn(async () => ({ templates: [] })),
    listMachines: vi.fn(async () => ({ machines: [] })),
    getDoc: vi.fn(async () => ({ value: {}, version: 0 })),
    putDoc: vi.fn(async () => ({ version: 1 })),
    getWorktreeStatus,
    getWorktreeTree,
    getWorktreeFile,
    removeWorktree,
    buildAttachWsUrl: () => "ws://127.0.0.1:9999/herdr-core/attach",
    ...overrides,
  };
  return {
    client,
    sendPrompt,
    launchTerminal,
    getWorktreeStatus,
    getWorktreeTree,
    getWorktreeFile,
    removeWorktree,
  };
}

function makeDesktopApi(
  openWorktreeInApp = vi.fn(async () => ({ ok: true as const })),
  platform: "darwin" | "win32" | "linux" = "darwin",
): DesktopHerdrCoreApi {
  return {
    getBridge: vi.fn(async () => ({
      running: true,
      baseUrl: "http://127.0.0.1:4321/herdr-core",
      wsBaseUrl: "ws://127.0.0.1:4321/herdr-core",
      token: "tok",
      detection: {
        installed: true,
        running: true,
        binaryPath: "/usr/local/bin/hc",
        socketPath: "/tmp/hc.sock",
        session: "default",
        platform,
        sharedCore: true,
        version: "0.1.21",
        installHint: "",
      },
    })),
    detect: vi.fn(),
    startServer: vi.fn(),
    openWorktreeInApp,
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("Worktree Diff Step-In workbench", () => {
  it.each([
    { status: 400, code: "FORBIDDEN_PATH" },
    { status: 403, code: undefined },
  ])(
    "guides users to a project directory on $status without offering a retry",
    async ({ status, code }) => {
      await setLanguage("zh-CN");
      const message =
        "Target directory is not permitted for workspace inspection.";
      const { client } = makeMockClient({
        getWorktreeStatus: vi.fn().mockRejectedValue(
          new HerdrCoreApiError({
            status,
            code,
            kind: "blocked",
            message,
          }),
        ),
      });
      renderWithQuery(
        <WorktreeDiffStepInView
          client={client}
          isDesktopLocalComputer
          onRefreshWorkbench={vi.fn()}
          terminal={makeSampleTerminal({ cwd: "/home/demo", labels: {} })}
        />,
      );

      expect(
        await screen.findByText(zhCN.herdrCore.worktreeForbiddenBody),
      ).toBeVisible();
      expect(
        screen.getByText(zhCN.herdrCore.worktreeForbiddenTitle),
      ).toBeVisible();
      expect(screen.queryByText(message)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        screen.queryByRole("button", {
          name: zhCN.herdrCore.diffRefreshAction,
        }),
      ).toBeNull();
    },
  );

  it("keeps retry available for a transient worktree error", async () => {
    const { client, getWorktreeStatus } = makeMockClient();
    getWorktreeStatus.mockRejectedValueOnce(
      new Error("Connection interrupted"),
    );
    renderWithQuery(
      <WorktreeDiffStepInView
        client={client}
        isDesktopLocalComputer
        onRefreshWorkbench={vi.fn()}
        terminal={makeSampleTerminal()}
      />,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Connection interrupted");
    fireEvent.click(
      within(alert).getByRole("button", { name: "Refresh diff" }),
    );
    expect(await screen.findByTestId("worktree-diff-split")).toBeVisible();
  });

  it("renders selectable non-button diff lines with a dedicated gutter + trigger, dark-safe hover, and self-scoped @container", async () => {
    const { client, sendPrompt } = makeMockClient();
    const onSendToRoomChat = vi.fn(() => true);

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        onSendToRoomChat={onSendToRoomChat}
        roomId="room-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));

    const stepIn = await screen.findByTestId("worktree-diff-stepin");
    expect(stepIn).toHaveClass("@container");
    expect(await screen.findByTestId("worktree-diff-split")).toHaveClass(
      "@[680px]:flex-row",
    );

    expect(screen.getByTestId("worktree-branch-badge")).toHaveTextContent(
      "linger/9a6d-diff",
    );
    expect(screen.getByTestId("worktree-pr-link")).toHaveAttribute(
      "href",
      "https://github.com/oldwinter/linger/pull/245",
    );
    expect(
      screen.getByTestId("worktree-changed-file-src/panel.ts"),
    ).toBeInTheDocument();

    // Diff code line rows must be non-button containers with selectable <code>,
    // semantic hover:bg-muted/60 (never hover:brightness-95), and a dedicated gutter + button.
    const diffContainer = screen.getByTestId("worktree-unified-diff");
    const addedCodeEl = within(diffContainer).getByText(/return "new";/);
    expect(addedCodeEl.tagName).toBe("CODE");
    expect(addedCodeEl.closest("button")).toBeNull();
    const addedRow = addedCodeEl.closest<HTMLElement>(
      "[data-testid^='diff-line-']",
    );
    expect(addedRow).not.toBeNull();
    expect(addedRow!.tagName).toBe("DIV");
    expect(addedRow!.className).toContain("hover:bg-muted/60");
    expect(addedRow!.className).not.toContain("hover:brightness-95");

    const gutterButton = within(addedRow!).getByRole("button", {
      name: /Annotate line 2/i,
    });
    fireEvent.click(gutterButton);

    const input = screen.getByTestId("diff-annotation-input");
    fireEvent.change(input, {
      target: { value: "Please extract this string constant." },
    });

    // IME composing Cmd/Ctrl+Enter must not submit review annotations prematurely.
    fireEvent.keyDown(input, {
      isComposing: true,
      key: "Enter",
      metaKey: true,
    });
    fireEvent.keyDown(input, {
      ctrlKey: true,
      key: "Enter",
      keyCode: 229,
    });
    expect(sendPrompt).not.toHaveBeenCalled();

    // Send review annotation directly back to the live herdr-core terminal.
    fireEvent.click(screen.getByTestId("diff-annotation-send-terminal"));
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(sendPrompt).toHaveBeenCalledWith({
      address: "t1",
      text: expect.stringContaining("src/panel.ts:2"),
    });
    expect(sendPrompt).toHaveBeenCalledWith({
      address: "t1",
      text: expect.stringContaining("Please extract this string constant."),
    });

    // Re-open line 2 via its gutter button and send to Room chat.
    fireEvent.click(gutterButton);
    fireEvent.change(screen.getByTestId("diff-annotation-input"), {
      target: { value: "Discuss this change in Room." },
    });
    fireEvent.click(screen.getByTestId("diff-annotation-send-room"));
    expect(onSendToRoomChat).toHaveBeenCalledWith(
      expect.stringContaining("Discuss this change in Room."),
    );
  });

  it("preserves non-empty annotation drafts across line switches and supports resuming or discarding", async () => {
    const { client } = makeMockClient();

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        roomId="room-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));
    const diffContainer = await screen.findByTestId("worktree-unified-diff");

    const line2Row = within(diffContainer)
      .getByText(/return "new";/)
      .closest<HTMLElement>("[data-testid^='diff-line-']")!;
    const line3Row = within(diffContainer)
      .getByText(/extra line/)
      .closest<HTMLElement>("[data-testid^='diff-line-']")!;

    fireEvent.click(
      within(line2Row).getByRole("button", { name: /Annotate line 2/i }),
    );
    fireEvent.change(screen.getByTestId("diff-annotation-input"), {
      target: { value: "Keep this important review note" },
    });

    // Clicking another line's + trigger preserves line 2's draft and offers Resume.
    fireEvent.click(
      within(line3Row).getByRole("button", { name: /Annotate line 3/i }),
    );
    expect(screen.getByTestId("diff-annotation-input")).toHaveValue("");
    expect(screen.getByTestId("worktree-action-notice")).toHaveTextContent(
      "Unsent review note saved at src/panel.ts:2",
    );

    // Resuming restores the exact draft text on line 2.
    fireEvent.click(screen.getByTestId("worktree-resume-draft-btn"));
    expect(screen.getByTestId("diff-annotation-input")).toHaveValue(
      "Keep this important review note",
    );

    // Explicit Discard clears the draft.
    fireEvent.click(screen.getByTestId("diff-annotation-discard"));
    expect(screen.queryByTestId("diff-line-annotation-form")).toBeNull();
    fireEvent.click(
      within(line2Row).getByRole("button", { name: /Annotate line 2/i }),
    );
    expect(screen.getByTestId("diff-annotation-input")).toHaveValue("");
  });

  it("filters changed files strictly when Staged is selected and stays on Files when closing a preview", async () => {
    const { client, getWorktreeFile } = makeMockClient({
      getWorktreeStatus: vi.fn(async (query) =>
        makeSampleWorktreeStatus({
          diff: query?.staged
            ? [
                "diff --git a/src/staged.ts b/src/staged.ts",
                "--- a/src/staged.ts",
                "+++ b/src/staged.ts",
                "@@ -1,1 +1,1 @@",
                "+export const staged = true;",
              ].join("\n")
            : SAMPLE_DIFF,
          files: [
            {
              path: "src/panel.ts",
              index_status: ".",
              worktree_status: "M",
              staged: false,
              untracked: false,
              additions: 2,
              deletions: 1,
            },
            {
              path: "src/staged.ts",
              index_status: "A",
              worktree_status: ".",
              staged: true,
              untracked: false,
              additions: 1,
              deletions: 0,
            },
          ],
          staged: Boolean(query?.staged),
        }),
      ),
    });

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        roomId="room-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));
    expect(
      await screen.findByTestId("worktree-changed-file-src/panel.ts"),
    ).toBeVisible();
    expect(
      screen.getByTestId("worktree-changed-file-src/staged.ts"),
    ).toBeVisible();

    // Switching to Staged filters the left file list strictly to staged files.
    fireEvent.click(screen.getByTestId("worktree-filter-staged"));
    expect(
      await screen.findByTestId("worktree-changed-file-src/staged.ts"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("worktree-changed-file-src/panel.ts"),
    ).toBeNull();
    expect(screen.getByTestId("worktree-all-changes-btn")).toHaveTextContent(
      "1",
    );

    // Switch to Files sub-tab, preview README.md, then close preview -> stays in Files!
    fireEvent.click(screen.getByTestId("worktree-subtab-files"));
    const readmeBtn = await screen.findByRole("button", {
      name: /README\.md/i,
    });
    const envBtn = screen.getByRole("button", { name: /\.env/i });
    expect(envBtn).toBeDisabled();

    fireEvent.click(readmeBtn);
    await waitFor(() => expect(getWorktreeFile).toHaveBeenCalled());
    expect(await screen.findByText("# Hello Docs")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("worktree-close-file-preview"));
    expect(
      screen.getByTestId("worktree-files-empty-preview"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("worktree-subtab-files")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByTestId("worktree-unified-diff")).toBeNull();
  });

  it("consolidates Step-In actions into Open in… with OS-aware file manager labels and supports dirty worktree removal", async () => {
    const openWorktreeInApp = vi.fn(async () => ({ ok: true as const }));
    const desktopApi = makeDesktopApi(openWorktreeInApp, "win32");
    (
      window as {
        lingerDesktop?: {
          herdrCore: DesktopHerdrCoreApi;
          platform: "darwin" | "win32" | "linux";
        };
      }
    ).lingerDesktop = { herdrCore: desktopApi, platform: "win32" };

    const { client, removeWorktree } = makeMockClient();

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        isDesktopLocalComputer
        roomId="room-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));
    await screen.findByTestId("worktree-diff-stepin");

    // Open the consolidated Open in… dropdown: on Windows it shows Explorer (never Finder).
    const openMenuTrigger = screen.getByRole("button", {
      name: "Open worktree or copy path",
    });
    fireEvent.click(openMenuTrigger);
    expect(screen.queryByRole("menuitem", { name: "Finder" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "VS Code" }));
    await waitFor(() =>
      expect(openWorktreeInApp).toHaveBeenCalledWith({
        path: "/worktrees/linger-9a6d-diff",
        app: "vscode",
      }),
    );

    fireEvent.click(openMenuTrigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Explorer" }));
    await waitFor(() =>
      expect(openWorktreeInApp).toHaveBeenCalledWith({
        path: "/worktrees/linger-9a6d-diff",
        app: "finder",
      }),
    );

    // Two-step dirty worktree removal warns about uncommitted changes and passes force=true.
    fireEvent.click(screen.getByTestId("stepin-remove-worktree"));
    expect(screen.getByTestId("worktree-remove-confirm")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("stepin-confirm-remove-worktree"));

    await waitFor(() =>
      expect(removeWorktree).toHaveBeenCalledWith({
        repo_path: "/repos/linger",
        path: "/worktrees/linger-9a6d-diff",
        force: true,
        delete_branch: true,
      }),
    );
    expect(
      await screen.findByTestId("worktree-removed-state"),
    ).toBeInTheDocument();
  });

  it("shows Files label on Linux and toggles fullscreen mode on workbench and computer dialog", async () => {
    const desktopApi = makeDesktopApi(undefined, "linux");
    (
      window as {
        lingerDesktop?: {
          herdrCore: DesktopHerdrCoreApi;
          platform: "linux";
        };
      }
    ).lingerDesktop = { herdrCore: desktopApi, platform: "linux" };

    const { client } = makeMockClient();

    renderWithQuery(
      <HerdrCoreComputerDialog
        client={client}
        computerId="comp-1"
        computerName="Linux Box"
        isDesktopLocalComputer
        onClose={vi.fn()}
      />,
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Live Terminals",
    });
    expect(dialog).toHaveAttribute("data-size", "xl");

    const toggleFullscreen = screen.getByTestId("herdr-toggle-fullscreen");
    expect(toggleFullscreen).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggleFullscreen);
    expect(toggleFullscreen).toHaveAttribute("aria-pressed", "true");
    expect(dialog).not.toHaveAttribute("data-size");

    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));
    await screen.findByTestId("worktree-diff-stepin");
    fireEvent.click(
      screen.getByRole("button", { name: "Open worktree or copy path" }),
    );
    expect(screen.getByRole("menuitem", { name: "Files" })).toBeVisible();
  });

  it("blocks empty working directory when isolated worktree is checked, disables it on remote machines, and supports searchable Work Item selection", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const onLaunch = vi.fn();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [
        {
          archived_at: null,
          assignees: [],
          created_at: "2026-12-04T09:00:00Z",
          created_by: runtime.seed.actors[0]!,
          description: "Fix diff panel layout",
          id: "workitem_diff_42",
          kind: "issue",
          number: 42,
          priority: "high",
          referenced_actors: [],
          state: "in_progress",
          tenant_id: tenantId,
          title: "Fix worktree diff squish",
          updated_at: "2026-12-04T10:00:00Z",
          version: 1,
        },
      ],
      page: { has_more: false, next_cursor: null },
    }));

    renderWithQuery(
      <LaunchTerminalDialog
        defaultCwd=""
        defaultRoomId="room-1"
        machines={[{ connected: true, name: "remote-vps", online: true }]}
        onClose={vi.fn()}
        onLaunch={onLaunch}
        recentCwds={["/repos/linger"]}
        teamHubApi={runtime.client.api}
        templates={[]}
        tenantId={tenantId}
      />,
    );

    const worktreeCheckbox = screen.getByTestId(
      "launch-create-worktree-toggle",
    );
    const submitBtn = screen.getByRole("button", { name: /^Launch$/i });

    // Checking isolated worktree with empty cwd shows validation alert and disables Launch.
    fireEvent.click(worktreeCheckbox);
    expect(screen.getByTestId("launch-worktree-cwd-error")).toBeVisible();
    expect(submitBtn).toBeDisabled();
    fireEvent.submit(document.getElementById("herdr-launch-form")!);
    expect(onLaunch).not.toHaveBeenCalled();

    // Switching to a remote machine disables isolated worktree with clear explanation.
    fireEvent.click(screen.getByLabelText("Machine"));
    fireEvent.click(await screen.findByRole("option", { name: "remote-vps" }));
    expect(worktreeCheckbox).toBeDisabled();
    expect(worktreeCheckbox).not.toBeChecked();
    expect(
      screen.getByText(/Isolated Git worktrees require a local checkout/i),
    ).toBeVisible();

    // Switch back to local, pick recent directory chip, pick Work Item from searchable list, submit.
    fireEvent.click(screen.getByLabelText("Machine"));
    fireEvent.click(await screen.findByRole("option", { name: "Local" }));
    fireEvent.click(worktreeCheckbox);
    fireEvent.click(screen.getByRole("button", { name: "/repos/linger" }));
    expect(screen.queryByTestId("launch-worktree-cwd-error")).toBeNull();
    expect(submitBtn).not.toBeDisabled();

    const workItemInput = await screen.findByTestId("launch-work-item-input");
    await waitFor(() =>
      expect(workItemInput).toHaveAttribute("role", "combobox"),
    );
    fireEvent.focus(workItemInput);
    fireEvent.change(workItemInput, { target: { value: "squish" } });
    fireEvent.click(
      await screen.findByTestId("launch-work-item-option-workitem_diff_42"),
    );

    fireEvent.change(screen.getByLabelText(/Branch slug/i), {
      target: { value: "fix-diff" },
    });
    fireEvent.change(screen.getByLabelText(/Base ref/i), {
      target: { value: "main" },
    });

    fireEvent.click(submitBtn);
    await waitFor(() => expect(onLaunch).toHaveBeenCalledTimes(1));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({
          "linger.room": "room-1",
          "linger.work_item": "workitem_diff_42",
        }),
        worktree: {
          base_ref: "main",
          repo_path: "/repos/linger",
          slug: "fix-diff",
          task_id: "workitem_diff_42",
        },
      }),
    );
  });
});
