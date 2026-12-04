import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HerdrCoreClient } from "./api";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import type {
  DesktopHerdrCoreApi,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
  HerdrCoreWorktreeStatusResponse,
} from "./types";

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

afterEach(() => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("Worktree Diff Step-In workbench", () => {
  it("renders branch, PR link, changed files, unified diff, and sends line annotations to terminal and Room chat", async () => {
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

    const changesBtn = await screen.findByTestId("herdr-mode-changes");
    fireEvent.click(changesBtn);

    expect(
      await screen.findByTestId("worktree-branch-badge"),
    ).toHaveTextContent("linger/9a6d-diff");
    const prLink = screen.getByTestId("worktree-pr-link");
    expect(prLink).toHaveAttribute(
      "href",
      "https://github.com/oldwinter/linger/pull/245",
    );
    expect(
      screen.getByTestId("worktree-changed-file-src/panel.ts"),
    ).toBeInTheDocument();

    // Click an added diff line to open the inline review annotation composer.
    const findAddedLine2Btn = () => {
      const match = screen
        .getAllByRole("button", { name: /Annotate line 2/i })
        .find((el) => el.textContent?.includes('return "new"'));
      expect(match).toBeDefined();
      return match!;
    };
    fireEvent.click(findAddedLine2Btn());

    const input = screen.getByTestId("diff-annotation-input");
    fireEvent.change(input, {
      target: { value: "Please extract this string constant." },
    });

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

    // Re-open the annotation on line 2 and send to the Room chat composer.
    fireEvent.click(findAddedLine2Btn());
    fireEvent.change(screen.getByTestId("diff-annotation-input"), {
      target: { value: "Discuss this change in Room." },
    });
    fireEvent.click(screen.getByTestId("diff-annotation-send-room"));
    expect(onSendToRoomChat).toHaveBeenCalledWith(
      expect.stringContaining("Discuss this change in Room."),
    );
  });

  it("supports Step-In actions: Take Over, Desktop open in VS Code/Cursor/Finder, confined file preview, and confirmed dirty worktree removal", async () => {
    const openWorktreeInApp = vi.fn(async () => ({ ok: true as const }));
    const desktopApi: DesktopHerdrCoreApi = {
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
          platform: "darwin",
          sharedCore: true,
          version: "0.1.21",
          installHint: "",
        },
      })),
      detect: vi.fn(),
      startServer: vi.fn(),
      openWorktreeInApp,
    };
    (
      window as { lingerDesktop?: { herdrCore: DesktopHerdrCoreApi } }
    ).lingerDesktop = { herdrCore: desktopApi };

    const { client, removeWorktree, getWorktreeFile } = makeMockClient();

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

    // Open in VS Code & Finder via Desktop IPC allowlist.
    fireEvent.click(screen.getByTestId("stepin-open-vscode"));
    await waitFor(() =>
      expect(openWorktreeInApp).toHaveBeenCalledWith({
        path: "/worktrees/linger-9a6d-diff",
        app: "vscode",
      }),
    );

    fireEvent.click(screen.getByTestId("stepin-open-finder"));
    await waitFor(() =>
      expect(openWorktreeInApp).toHaveBeenCalledWith({
        path: "/worktrees/linger-9a6d-diff",
        app: "finder",
      }),
    );

    // Browse confined workspace files and verify .env is disabled while README.md previews.
    fireEvent.click(screen.getByTestId("worktree-subtab-files"));
    const readmeBtn = await screen.findByRole("button", {
      name: /README\.md/i,
    });
    const envBtn = screen.getByRole("button", { name: /\.env/i });
    expect(envBtn).toBeDisabled();

    fireEvent.click(readmeBtn);
    await waitFor(() => expect(getWorktreeFile).toHaveBeenCalled());
    expect(await screen.findByText("# Hello Docs")).toBeInTheDocument();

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

  it("submits isolated worktree spec when launching a new terminal from LaunchTerminalDialog", async () => {
    const { client, launchTerminal } = makeMockClient();

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        roomId="room-1"
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /New terminal/i }),
    );
    fireEvent.click(screen.getByTestId("launch-create-worktree-toggle"));

    fireEvent.change(screen.getByLabelText(/Branch slug/i), {
      target: { value: "fix-diff" },
    });
    fireEvent.change(screen.getByLabelText(/Base ref/i), {
      target: { value: "main" },
    });

    fireEvent.click(screen.getByRole("button", { name: /^Launch$/i }));

    await waitFor(() => expect(launchTerminal).toHaveBeenCalledTimes(1));
    expect(launchTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree: {
          repo_path: "/worktrees/linger-9a6d-diff",
          base_ref: "main",
          slug: "fix-diff",
        },
      }),
    );
  });
});
