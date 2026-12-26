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
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModalDialog } from "@/components/ui/modal-dialog";
import { isGlobalSearchShortcut } from "@/features/search/search-shortcut";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import {
  addPane,
  emptyLayout,
  paneFor,
  restoreLayout,
} from "./terminal-layout";
import { desktopTerminalTarget } from "./terminal-navigation";
import { canResumeShell } from "./terminal-project";
import {
  createMockClient,
  FakeWebSocket,
  sampleTerminal,
} from "./terminal-test-fixtures";
import { TerminalWorkspace } from "./terminal-workspace";
import { detectDocumentTheme } from "./xterm-theme";

let mockXtermMountCount = 0;

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols: number;
    rows: number;
    textarea: HTMLTextAreaElement | undefined;
    readonly options: { theme?: unknown };
    private customKeyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    constructor(opts: { cols?: number; rows?: number; theme?: unknown } = {}) {
      mockXtermMountCount += 1;
      this.cols = opts.cols ?? 80;
      this.rows = opts.rows ?? 24;
      this.options = { theme: opts.theme };
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.customKeyHandler = handler;
    }
    clear() {}
    open(container: HTMLElement) {
      const xtermRoot = document.createElement("div");
      xtermRoot.className = "xterm";
      const ta = document.createElement("textarea");
      ta.className = "xterm-helper-textarea";
      ta.addEventListener("keydown", (event) => {
        this.customKeyHandler?.(event);
      });
      xtermRoot.appendChild(ta);
      container.appendChild(xtermRoot);
      this.textarea = ta;
    }
    write() {}
    resize() {}
    focus() {
      this.textarea?.focus();
    }
    loadAddon() {}
    onData() {
      return { dispose: () => {} };
    }
    dispose() {}
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit() {}
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  mockXtermMountCount = 0;
  FakeWebSocket.instances.length = 0;
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

describe("Terminal workspace resilience, Windows path parity, and shortcut isolation (#940, #948, #952)", () => {
  it("preserves valid saved projects when another entry has Go/backend cwd: null (#948)", () => {
    const validTerm = sampleTerminal({
      address: "t-alpha",
      cwd: "/workspace/linger-alpha",
      pid: 101,
    });
    const nullCwdTerm = sampleTerminal({
      address: "t-null",
      cwd: null as unknown as string,
      pid: 202,
    });

    const nullPane = paneFor("core-1", nullCwdTerm, true);
    expect(nullPane.cwd).toBe("");

    const validLayout = addPane(
      emptyLayout,
      paneFor("core-1", validTerm, true),
    );
    const poisoned = JSON.stringify({
      projects: [
        ...validLayout.projects,
        {
          cwd: null,
          index: 0,
          tabs: [
            {
              active: nullPane.id,
              tree: { ...nullPane, cwd: null },
              zoom: false,
            },
          ],
        },
      ],
      index: 1,
    });

    const restored = restoreLayout(poisoned);
    expect(restored.projects).toHaveLength(1);
    expect(restored.projects[0]?.cwd).toBe("/workspace/linger-alpha");
    expect(restored.index).toBe(0);
  });

  it("merges equivalent Windows paths with different drive case, slashes, and trailing backslashes (#952)", () => {
    const t1 = paneFor(
      "core-1",
      sampleTerminal({ address: "win-1", cwd: "C:\\code\\linger", pid: 11 }),
      true,
    );
    const t2 = paneFor(
      "core-1",
      sampleTerminal({ address: "win-2", cwd: "c:/code/linger/", pid: 22 }),
      true,
    );
    const t3 = paneFor(
      "core-1",
      sampleTerminal({ address: "win-3", cwd: "c:\\Code\\Linger\\", pid: 33 }),
      true,
    );

    const layout = addPane(addPane(addPane(emptyLayout, t1), t2), t3);
    expect(layout.projects).toHaveLength(1);
    expect(layout.projects[0]?.tabs).toHaveLength(3);
  });

  it("keeps newShell async completion from hijacking the active project after the user switches projects (#948)", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    let resolveLaunch!: (terminal: ReturnType<typeof sampleTerminal>) => void;
    const launchPromise = new Promise<ReturnType<typeof sampleTerminal>>(
      (resolve) => {
        resolveLaunch = resolve;
      },
    );

    const alphaTerm = sampleTerminal({
      address: "alpha-1",
      cwd: "/workspace/linger-alpha",
      pid: 11,
    });
    const betaTerm = sampleTerminal({
      address: "beta-1",
      cwd: "/workspace/linger-beta",
      pid: 22,
    });
    const spawnedAlpha = sampleTerminal({
      address: "alpha-2",
      cwd: "/workspace/linger-alpha",
      pid: 33,
    });

    const storageKey = "test.race.948";
    const initial = addPane(
      addPane(emptyLayout, paneFor("core-1", alphaTerm, true)),
      paneFor("core-1", betaTerm, true),
    );
    // Start active on alpha (index 0).
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify({ ...initial, index: 0 }),
    );

    const client = createMockClient({
      launchTerminal: vi.fn(async () => ({ terminal: await launchPromise })),
    });

    renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={storageKey}
        terminals={[alphaTerm, betaTerm, spawnedAlpha]}
        visible={[alphaTerm, betaTerm, spawnedAlpha]}
      />,
    );

    // Click New shell while active project is alpha.
    fireEvent.click(
      screen.getByRole("button", { name: "New shell tab (Ctrl+B, C)" }),
    );

    // Switch active project to beta BEFORE newShell resolves.
    const projectSelect = screen.getByLabelText("Project or worktree");
    fireEvent.click(projectSelect);
    fireEvent.click(
      await screen.findByRole("option", { name: "/workspace/linger-beta" }),
    );
    expect(projectSelect).toHaveTextContent("/workspace/linger-beta");

    // Resolve delayed alpha shell creation.
    await act(async () => {
      resolveLaunch(spawnedAlpha);
      await launchPromise;
    });

    // Active project stays on beta, while alpha silently receives its 2nd tab!
    expect(projectSelect).toHaveTextContent("/workspace/linger-beta");
    const saved = JSON.parse(
      localStorage.getItem(storageKey + ".layout") ?? "{}",
    ) as {
      index: number;
      projects: { cwd: string; tabs: unknown[] }[];
    };
    expect(saved.index).toBe(1);
    expect(saved.projects[0]?.cwd).toBe("/workspace/linger-alpha");
    expect(saved.projects[0]?.tabs).toHaveLength(2);
  });

  it("does not place a non-modal <dialog open> in the DOM for embedded HerdrCoreWorkbench (#940)", async () => {
    const client = createMockClient();
    renderWithQuery(<HerdrCoreWorkbench client={client} computerId="comp-1" />);
    await screen.findByTestId("herdr-core-workbench");

    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(hasOpenModalDialog()).toBe(false);

    // Fullscreen toggle marks the stable container as a modal dialog, then clears it.
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(hasOpenModalDialog()).toBe(true);
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(hasOpenModalDialog()).toBe(false);
  });

  it("blocks Escape from closing the terminal dialog when focus is inside xterm, preserves keep-alive PTY on hide, and lets Ctrl+K pass through xterm (#940)", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const term = sampleTerminal({
      address: "live-shell",
      keep: true,
      cwd: "/workspace/linger",
      pid: 77,
    });
    const storageKey = "test.keepalive.940";
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify(addPane(emptyLayout, paneFor("core-1", term, true))),
    );

    const client = createMockClient();
    const onClose = vi.fn();
    let cancelHandler: (() => boolean) | null = null;

    const { rerender } = renderWithQuery(
      <ModalDialog
        onCancel={() => {
          if (cancelHandler?.()) return;
          onClose();
        }}
        onClose={onClose}
        open
        title="Live Terminals"
      >
        <TerminalWorkspace
          client={client}
          coreId="core-1"
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          onRegisterCancelHandler={(fn) => {
            cancelHandler = fn;
          }}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[term]}
          visible={[term]}
        />
      </ModalDialog>,
    );

    await waitFor(() =>
      expect(document.querySelector(".xterm-helper-textarea")).not.toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: "Auto-restart" }),
    ).toHaveAccessibleDescription(/restore_screen.*OSC 7577/);
    const xtermInput = document.querySelector<HTMLTextAreaElement>(
      ".xterm-helper-textarea",
    )!;
    xtermInput.focus();

    // 1. Ctrl+K / Cmd+K inside xterm must NOT trigger global search.
    const ctrlK = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      bubbles: true,
    });
    Object.defineProperty(ctrlK, "target", { value: xtermInput });
    expect(isGlobalSearchShortcut(ctrlK)).toBe(false);

    const cmdK = new KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      bubbles: true,
    });
    Object.defineProperty(cmdK, "target", { value: xtermInput });
    expect(isGlobalSearchShortcut(cmdK)).toBe(false);

    // 2. Pressing Escape (dialog cancel) while focused inside .xterm MUST NOT close dialog.
    const dialog = screen.getByRole("dialog", { name: "Live Terminals" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    // 3. Pressing Shift+Escape escapes xterm keyboard trap to pane toolbar button.
    fireEvent.keyDown(xtermInput, { key: "Escape", shiftKey: true });
    expect(document.activeElement).toHaveAttribute("data-pane-toolbar-focus");

    // 4. Pane trailing Kill / Detach controls sit AFTER Take Over toggle at the far right.
    const takeOver = screen.getByTestId("herdr-take-over-toggle");
    const trailing = screen.getByTestId("pane-trailing-actions");
    expect(
      Boolean(
        takeOver.compareDocumentPosition(trailing) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);

    // 5. Running `claude` inside a self-launched shell keeps Xterm mounted (no remount/disconnect).
    const claudeTerm = {
      ...term,
      status: { app: "Claude Code", state: "working" as const },
    };
    expect(canResumeShell(claudeTerm)).toBe(true);
    const mountsBefore = mockXtermMountCount;
    const socketsBefore = FakeWebSocket.instances.length;

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <ModalDialog
          onCancel={() => {
            if (cancelHandler?.()) return;
            onClose();
          }}
          onClose={onClose}
          open={false}
          title="Live Terminals"
        >
          <TerminalWorkspace
            client={client}
            coreId="core-1"
            error={false}
            launchOpen={false}
            onLaunchOpen={vi.fn()}
            onRegisterCancelHandler={(fn) => {
              cancelHandler = fn;
            }}
            refresh={vi.fn()}
            renderLaunch={() => null}
            renderList={() => null}
            storageKey={storageKey}
            terminals={[claudeTerm]}
            visible={[claudeTerm]}
          />
        </ModalDialog>
      </QueryClientProvider>,
    );

    // Hidden via keep-alive: ZERO open modal dialogs in DOM, AND zero Xterm remounts or extra sockets!
    expect(hasOpenModalDialog()).toBe(false);
    expect(mockXtermMountCount).toBe(mountsBefore);
    expect(FakeWebSocket.instances).toHaveLength(socketsBefore);
  });

  it("handles LaunchTerminalDialog Windows quote stripping, UNC worktree guard, listbox Escape, and localized work-item states (#948, #952)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const onClose = vi.fn();
    const onLaunch = vi.fn();

    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [
        {
          archived_at: null,
          assignees: [],
          created_at: "2026-12-04T09:00:00Z",
          created_by: runtime.seed.actors[0]!,
          description: "Work item",
          id: "wi-100",
          kind: "issue",
          number: 100,
          priority: "high",
          referenced_actors: [],
          state: "in_progress",
          tenant_id: tenantId,
          title: "Fix Windows UNC validation",
          updated_at: "2026-12-04T10:00:00Z",
        },
      ],
    }));

    renderWithQuery(
      <LaunchTerminalDialog
        defaultCwd=""
        machines={[]}
        onClose={onClose}
        onLaunch={onLaunch}
        pending={false}
        projectLaunch
        recentCwds={[
          "C:\\code\\linger",
          "c:/code/linger/",
          "\\\\nas\\code\\repo",
        ]}
        teamHubApi={runtime.client.api}
        templates={[]}
        tenantId={tenantId}
      />,
    );

    // Equivalent Windows recentCwds are deduplicated to 1 chip + 1 UNC chip.
    expect(screen.getAllByText(/code[/\\]linger/i)).toHaveLength(1);
    expect(screen.getByText("\\\\nas\\code\\repo")).toBeVisible();

    // Pasting quoted Windows Explorer path strips outer quotes cleanly.
    const cwdInput = screen.getByRole("textbox", { name: "Working directory" });
    fireEvent.change(cwdInput, {
      target: { value: '"C:\\Users\\alice\\my repo"' },
    });
    expect(cwdInput).toHaveValue("C:\\Users\\alice\\my repo");

    // Drive-relative Windows path shows format error and disables Launch.
    fireEvent.change(cwdInput, { target: { value: "C:my-repo" } });
    expect(screen.getByTestId("launch-cwd-format-error")).toBeVisible();
    expect(screen.getByRole("button", { name: "Launch" })).toBeDisabled();

    // UNC path + isolated Git worktree hides UNC recommendation and shows explicit UNC error.
    fireEvent.change(cwdInput, { target: { value: "\\\\nas\\code\\repo" } });
    fireEvent.click(screen.getByTestId("launch-create-worktree-toggle"));
    expect(screen.getByTestId("launch-worktree-unc-error")).toBeVisible();
    expect(screen.queryByText("\\\\nas\\code\\repo")).toBeNull();
    expect(screen.getByRole("button", { name: "Launch" })).toBeDisabled();

    // Work item dropdown localizes `in_progress` -> "In progress" and Escape closes ONLY dropdown.
    const workItemInput = await screen.findByTestId("launch-work-item-input");
    await waitFor(() =>
      expect(workItemInput).toHaveAttribute("role", "combobox"),
    );
    fireEvent.focus(workItemInput);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getByText("In progress")).toBeVisible();
    expect(within(listbox).queryByText("in_progress")).toBeNull();

    fireEvent.keyDown(workItemInput, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("preserves roomId in desktopTerminalTarget and respects explicit light theme over OS dark preference (#940)", () => {
    expect(
      desktopTerminalTarget(
        "/t/acme/terminal?computerId=comp-1&address=t2&roomId=room-alpha",
        "acme",
      ),
    ).toEqual({
      computerId: "comp-1",
      address: "t2",
      roomId: "room-alpha",
    });

    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-color-scheme: dark)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    localStorage.setItem("linger.theme", "light");
    expect(detectDocumentTheme()).toBe("light");
  });

  it("attaches a restarted kept terminal as an observer even with a saved grant", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const term = sampleTerminal({ address: "t-kept", keep: true, pid: 303 });
    const old = paneFor("core-1", { ...term, pid: 102 }, true);
    localStorage.setItem(
      "test.kept.layout",
      JSON.stringify(addPane(emptyLayout, old)),
    );
    const client = createMockClient();
    renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey="test.kept"
        terminals={[term]}
        visible={[term]}
      />,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(client.buildAttachWsUrl).toHaveBeenCalledWith(
      expect.objectContaining({ address: term.address, observe: true }),
    );
    expect(screen.getByTestId("herdr-take-over-toggle")).toHaveTextContent(
      "Take Over",
    );
  });

  it("wires Take Over / Release control across Changes, Transcript, and live Xterm panes (#1204)", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const term = sampleTerminal({
      address: "t-observe",
      cwd: "/workspace/linger",
      name: "shell-obs",
      pid: 303,
    });
    const storageKey = "test.takeover.1204";
    // Start attached in read-only observe mode (pane.owned === false).
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify(addPane(emptyLayout, paneFor("core-1", term, false))),
    );

    const client = createMockClient({
      getWorktreeStatus: vi.fn(async () => ({
        ahead: 0,
        behind: 0,
        branch: "main",
        diff: "",
        diff_path: "",
        diff_truncated: false,
        dirty_count: 0,
        files: [],
        head_sha: "abc1234",
        head_subject: "init",
        is_git: true,
        staged: false,
        worktree: {
          branch: "main",
          dirty_count: 0,
          head_sha: "abc1234",
          id: "wt-1",
          is_main: true,
          managed: false,
          path: "/workspace/linger",
          repo_path: "/workspace/linger",
        },
      })),
      readTerminal: vi.fn(async () => ({
        complete: true,
        how: "screen",
        text: "live screen output",
      })),
    });

    renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={storageKey}
        terminals={[term]}
        visible={[term]}
      />,
    );

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.emitOpen();
      ws.emitMessage(
        JSON.stringify({
          type: "attached",
          observe: true,
          cols: 100,
          rows: 30,
        }),
      );
    });
    expect(screen.getByTestId("herdr-take-over-toggle")).toHaveTextContent(
      "Take Over",
    );

    // 1. Switch to Changes and click "Take over terminal" -> updates pane.owned, switches to terminal, unlocks Xterm WS.
    fireEvent.click(screen.getByTestId("herdr-mode-changes"));
    const takeOverChanges = await screen.findByRole("button", {
      name: "Take over terminal",
    });
    fireEvent.click(takeOverChanges);

    await waitFor(() =>
      expect(screen.getByTestId("herdr-take-over-toggle")).toHaveTextContent(
        "Release control",
      ),
    );
    expect(
      ws.sent.some(
        (frame) =>
          typeof frame === "string" &&
          frame.includes('"type":"mode"') &&
          frame.includes('"observe":false'),
      ),
    ).toBe(true);
    const savedAfterTakeOver = JSON.parse(
      localStorage.getItem(storageKey + ".layout") ?? "{}",
    ) as { projects: { tabs: { tree: { owned: boolean } }[] }[] };
    expect(savedAfterTakeOver.projects[0]?.tabs[0]?.tree.owned).toBe(true);

    // 2. Switch to Transcript -> sees Release control, clicking it reverts pane.owned=false and sends observe:true.
    fireEvent.click(
      screen.getByRole("button", { name: "Transcript for shell-obs" }),
    );
    const lightView = await screen.findByTestId("herdr-light-view");
    const releaseBtn = within(lightView).getByRole("button", {
      name: "Release control",
    });
    fireEvent.click(releaseBtn);

    expect(
      within(lightView).getByRole("button", { name: "Take Over" }),
    ).toBeVisible();
    const savedAfterRelease = JSON.parse(
      localStorage.getItem(storageKey + ".layout") ?? "{}",
    ) as { projects: { tabs: { tree: { owned: boolean } }[] }[] };
    expect(savedAfterRelease.projects[0]?.tabs[0]?.tree.owned).toBe(false);
    expect(
      ws.sent.some(
        (frame) =>
          typeof frame === "string" &&
          frame.includes('"type":"mode"') &&
          frame.includes('"observe":true'),
      ),
    ).toBe(true);

    // 3. Clicking Take Over inside Transcript re-grants write control and switches back to live terminal mode.
    fireEvent.click(
      within(lightView).getByRole("button", { name: "Take Over" }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("herdr-light-view")).toBeNull(),
    );
    expect(screen.getByTestId("herdr-take-over-toggle")).toHaveTextContent(
      "Release control",
    );
    const savedAfterTranscriptTakeOver = JSON.parse(
      localStorage.getItem(storageKey + ".layout") ?? "{}",
    ) as { projects: { tabs: { tree: { owned: boolean } }[] }[] };
    expect(savedAfterTranscriptTakeOver.projects[0]?.tabs[0]?.tree.owned).toBe(
      true,
    );
  });

  it("keeps the named pane and its scrollback after Kill with Show finished off", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const shell = sampleTerminal({
      address: "t6",
      name: "dogfood-slice05",
      pid: 606,
      argv: ["zsh"],
    });
    const projectKey = "test.kill.1724";
    localStorage.setItem(
      projectKey + ".layout",
      JSON.stringify(addPane(emptyLayout, paneFor("core-1", shell, true))),
    );
    let terminal = shell;
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({
        terminals: [terminal],
        machines: [],
      })),
      getTerminal: vi.fn(async () => ({ terminal })),
      killTerminal: vi.fn(async () => {
        terminal = { ...shell, state: "finished", exit_code: 137 };
        return { killed: true };
      }),
      readTerminal: vi.fn(async () => ({
        complete: true,
        how: "scrollback",
        text: "Last line before exit",
      })),
    });
    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        projectKey={projectKey}
      />,
    );
    const detach = /Detach pane and keep process running.*dogfood-slice05/i;
    expect(await screen.findByRole("button", { name: detach })).toBeVisible();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => {
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      ws.emitMessage(
        JSON.stringify({
          type: "attached",
          observe: false,
          cols: 120,
          rows: 36,
        }),
      );
    });
    const zoom = screen.getByRole("button", { name: /Zoom pane/ });
    expect(zoom).toBeDisabled();
    const workspace = screen.getByTestId("terminal-workspace");
    fireEvent.keyDown(workspace, { ctrlKey: true, code: "KeyB", key: "b" });
    fireEvent.keyDown(workspace, { key: "z" });
    expect(zoom).toHaveAccessibleName(/Zoom pane/);
    fireEvent.click(
      screen.getByRole("button", { name: /Kill — dogfood-slice05/i }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Confirm kill — dogfood-slice05/i }),
    );
    const transcript = await screen.findByTestId("herdr-light-view");
    expect(
      await within(transcript).findByText("Last line before exit"),
    ).toBeVisible();
    expect(client.killTerminal).toHaveBeenCalledWith("t6");
    expect(screen.getByText("Finished")).toBeVisible();
    for (const id of ["terminal-workspace-tabs", "terminal-grid"]) {
      expect(
        within(screen.getByTestId(id)).getByRole("button", {
          name: shell.name!,
        }),
      ).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: detach })).toBeNull();
    expect(screen.getByRole("button", { name: /Zoom pane/ })).toBeDisabled();
    const close = screen.getByRole("button", {
      name: /Close exited pane — dogfood-slice05/i,
    });
    expect(close).toHaveAttribute(
      "title",
      "Close exited pane — dogfood-slice05",
    );
    fireEvent.click(close);
    expect(screen.queryByTestId("herdr-light-view")).toBeNull();
    expect(screen.queryByText("dogfood-slice05")).toBeNull();
    expect(client.removeTerminal).not.toHaveBeenCalled();
  });

  it("allows finished terminals in TerminalWorkspace to inspect Transcript, reveal Remove, and view Changes (#1204)", async () => {
    const finishedTerm = sampleTerminal({
      address: "t-done",
      cwd: "/workspace/linger",
      exit_code: 0,
      name: "finished-build",
      pid: 404,
      state: "finished",
      status: { state: "done" },
    });
    const storageKey = "test.finished.1204";
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify(
        addPane(emptyLayout, paneFor("core-1", finishedTerm, false)),
      ),
    );

    const removeTerminal = vi.fn(async () => undefined);
    const client = createMockClient({
      readTerminal: vi.fn(async () => ({
        complete: true,
        how: "scrollback",
        text: "Build finished with exit code 0",
      })),
      removeTerminal,
    });

    renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={storageKey}
        terminals={[finishedTerm]}
        visible={[finishedTerm]}
      />,
    );

    // Finished terminal enters Transcript directly without attempting a live PTY mount.
    const lightView = await screen.findByTestId("herdr-light-view");
    expect(
      await within(lightView).findByText("Build finished with exit code 0"),
    ).toBeVisible();
    expect(mockXtermMountCount).toBe(0);
    expect(
      within(lightView).queryByRole("button", { name: "Remove" }),
    ).toBeNull();

    // Clicking Take Over on a finished terminal stays in Transcript and reveals Remove.
    fireEvent.click(
      within(lightView).getByRole("button", { name: "Take Over" }),
    );
    const removeBtn = await within(lightView).findByRole("button", {
      name: "Remove",
    });
    fireEvent.click(removeBtn);
    await waitFor(() => expect(removeTerminal).toHaveBeenCalledWith("t-done"));
  });

  it("distinguishes collapsing the list and clearing search from resetting all filters", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    renderWithQuery(
      <HerdrCoreWorkbench
        client={createMockClient()}
        computerId="comp-1"
        directOpen
        projectKey="test.list.filters.1666"
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "All terminals" }),
    );
    const collapse = screen.getByRole("button", {
      name: "Collapse all terminals",
    });
    const list = within(screen.getByTestId("herdr-terminal-list"));
    const search = list.getByRole("searchbox");
    fireEvent.click(list.getByRole("button", { name: /Waiting/ }));
    fireEvent.click(list.getByRole("button", { name: "vps" }));
    fireEvent.change(search, { target: { value: "zzz-no-match" } });
    fireEvent.click(list.getByRole("button", { name: "Filters" }));
    const workItem = list.getByRole("textbox", {
      name: "Filter work item ID…",
    });
    fireEvent.change(workItem, { target: { value: "missing-item" } });
    expect(list.getByText("No terminals match")).toBeVisible();

    fireEvent.click(list.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    expect(workItem).toHaveValue("missing-item");
    expect(list.queryByRole("button", { name: "Clear search" })).toBeNull();

    fireEvent.change(search, { target: { value: "zzz-no-match" } });
    fireEvent.click(list.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("");
    expect(workItem).toHaveValue("");
    expect(list.queryByText("No terminals match")).toBeNull();
    expect(list.getByText("builder")).toBeVisible();
    expect(list.getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(collapse);
    expect(screen.getByRole("button", { name: "All terminals" })).toBeVisible();
  });

  it("can clear the live-only filter when all known terminals have finished", async () => {
    const finished = sampleTerminal({
      address: "t-done",
      state: "exited",
      name: "finished-task",
    });
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({
        terminals: [finished],
        machines: [],
      })),
    });
    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        projectKey="test.finished.filters.1666"
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "All terminals" }),
    );
    const list = within(screen.getByTestId("herdr-terminal-list"));
    fireEvent.click(await list.findByRole("button", { name: "Clear filters" }));
    expect(list.getByRole("checkbox", { name: "Show finished" })).toBeChecked();
    expect(list.getByText("finished-task")).toBeVisible();
  });

  it("centers a short launcher safely and opens all seven terminals from its five-item preview", async () => {
    const terminals = Array.from({ length: 7 }, (_, index) =>
      sampleTerminal({ address: `t${index + 1}`, name: `shell-${index + 1}` }),
    );
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({ terminals, machines: [] })),
    });
    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        projectKey="test.empty.1724"
      />,
    );
    const heading = await screen.findByRole("heading", {
      name: "Running terminals (7)",
    });
    const scroller = heading.closest(".overflow-y-auto")!;
    expect(scroller).not.toHaveClass("sm:justify-center");
    expect(scroller.firstElementChild).toHaveClass("my-auto", "shrink-0");
    expect(scroller.firstElementChild).toContainElement(heading);
    expect(scroller.firstElementChild).toContainElement(
      screen.getByTestId("project-terminal-onboarding"),
    );
    expect(screen.getAllByRole("button", { name: /^Attach /i })).toHaveLength(
      5,
    );
    expect(screen.queryByText("shell-6")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "View all terminals (+2)" }),
    );
    const list = within(screen.getByTestId("herdr-terminal-list"));
    expect(list.getByText("shell-6")).toBeVisible();
    expect(list.getByText("shell-7")).toBeVisible();
  });

  it("loads inline empty-project launcher templates immediately and exits list overlay on toolbar Launch (#1204)", async () => {
    const listTemplates = vi.fn(async () => ({
      templates: [{ name: "reviewer", description: "Code reviewer" }],
    }));
    const client = createMockClient({
      listTemplates,
      listTerminals: vi.fn(async () => ({ terminals: [], machines: [] })),
    });

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        projectKey="test.inline.templates.1204"
      />,
    );

    // Inline empty-project launcher loads templates immediately without launchOpen=true.
    const moreOptions = await screen.findByRole("button", {
      name: /Expert options/i,
    });
    await waitFor(() => expect(listTemplates).toHaveBeenCalled());
    fireEvent.click(moreOptions);
    expect(
      await screen.findByRole("radio", { name: /reviewer/i }),
    ).toBeVisible();

    // Open list overlay (!tab && list === true), which hides terminal-grid.
    fireEvent.click(screen.getByRole("button", { name: "All terminals" }));
    expect(screen.getByTestId("terminal-grid")).toHaveClass("hidden");

    // Clicking toolbar Launch exits the list overlay and opens the Launch dialog cleanly.
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    expect(screen.getByTestId("terminal-grid")).not.toHaveClass("hidden");
    const dialog = await screen.findByRole("dialog", {
      name: "Launch terminal",
    });
    expect(
      await within(dialog).findByRole("radio", { name: /reviewer/i }),
    ).toBeVisible();
  });

  it("keeps visited tabs mounted without WebSocket reconnects and restores focus on dialog reopen", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const tab1 = sampleTerminal({
      address: "t-tab-1",
      cwd: "/workspace/linger",
      name: "tab-one",
      pid: 101,
    });
    const tab2 = sampleTerminal({
      address: "t-tab-2",
      cwd: "/workspace/linger",
      name: "tab-two",
      pid: 102,
    });
    const storageKey = "test.keepalive.tabs";
    let layout = addPane(emptyLayout, paneFor("core-1", tab1, true));
    layout = addPane(layout, paneFor("core-1", tab2, true));
    // Start on tab 1 (index 0).
    layout = {
      ...layout,
      projects: layout.projects.map((p) => ({ ...p, index: 0 })),
    };
    localStorage.setItem(storageKey + ".layout", JSON.stringify(layout));

    const client = createMockClient();
    const { rerender } = renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        dialogOpen
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={storageKey}
        terminals={[tab1, tab2]}
        visible={[tab1, tab2]}
      />,
    );

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    FakeWebSocket.instances[0]!.emitOpen();

    const tabStrip = screen.getByTestId("terminal-workspace-tabs");

    // Switch to tab 2: mounts tab 2 (total 2 WS), keeps tab 1 warm.
    fireEvent.click(within(tabStrip).getByRole("button", { name: "tab-two" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    FakeWebSocket.instances[1]!.emitOpen();
    const mountsAfterBoth = mockXtermMountCount;

    // Switch back to tab 1 and again to tab 2: zero new WebSockets and zero xterm remounts.
    fireEvent.click(within(tabStrip).getByRole("button", { name: "tab-one" }));
    fireEvent.click(within(tabStrip).getByRole("button", { name: "tab-two" }));
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(mockXtermMountCount).toBe(mountsAfterBoth);

    // Hide then reopen dialog: focus returns to the active xterm textarea.
    const blurTarget = within(tabStrip).getByRole("button", {
      name: "tab-two",
    });
    blurTarget.focus();
    expect(document.activeElement).toBe(blurTarget);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TerminalWorkspace
          client={client}
          coreId="core-1"
          dialogOpen={false}
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[tab1, tab2]}
          visible={[tab1, tab2]}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TerminalWorkspace
          client={client}
          coreId="core-1"
          dialogOpen
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[tab1, tab2]}
          visible={[tab1, tab2]}
        />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(document.activeElement).toHaveClass("xterm-helper-textarea"),
    );
  });

  it("defers layout persistence during split-pane drag until pointer release and retains write grant on self-launched OSC 7501 shells", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const left = sampleTerminal({
      address: "t-left",
      cwd: "/workspace/linger",
      name: "left-pane",
      pid: 201,
    });
    const right = sampleTerminal({
      address: "t-right",
      cwd: "/workspace/linger",
      name: "right-pane",
      pid: 202,
    });
    const storageKey = "test.split.drag";
    const client = createMockClient({
      launchTerminal: vi.fn(async () => ({ terminal: right })),
    });
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify(addPane(emptyLayout, paneFor("core-1", left, true))),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TerminalWorkspace
          client={client}
          coreId="core-1"
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[left, right]}
          visible={[left, right]}
        />
      </QueryClientProvider>,
    );

    // Split left and right: new shell receives an explicit write grant.
    fireEvent.click(
      screen.getByRole("button", { name: "Split left and right (Ctrl+B, %)" }),
    );
    const slider = await screen.findByRole("slider");

    // Simulate pointer drag across 5 moves: localStorage writes must wait until pointerup.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    setItemSpy.mockClear();

    const captured = new Set<number>();
    slider.setPointerCapture = (id: number) => {
      captured.add(id);
    };
    slider.hasPointerCapture = (id: number) => captured.has(id);
    slider.releasePointerCapture = (id: number) => {
      captured.delete(id);
    };
    vi.spyOn(slider.parentElement!, "getBoundingClientRect").mockReturnValue({
      bottom: 600,
      height: 600,
      left: 0,
      right: 1000,
      top: 0,
      width: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(slider, { clientX: 500, pointerId: 1 });
    for (let step = 1; step <= 5; step += 1) {
      fireEvent.pointerMove(slider, { clientX: 500 + step * 20, pointerId: 1 });
    }
    expect(
      setItemSpy.mock.calls.filter(([k]) => k === storageKey + ".layout"),
    ).toHaveLength(0);

    fireEvent.pointerUp(slider, { clientX: 600, pointerId: 1 });
    expect(
      setItemSpy.mock.calls.filter(([k]) => k === storageKey + ".layout"),
    ).toHaveLength(1);
    setItemSpy.mockRestore();

    // Emitting OSC 7501 (`reported: true`) inside the self-launched right shell keeps write control.
    const reportedRight = {
      ...right,
      reported: true,
      status: { app: "Codex", state: "working" as const },
    };
    rerender(
      <QueryClientProvider client={queryClient}>
        <TerminalWorkspace
          client={client}
          coreId="core-1"
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[left, reportedRight]}
          visible={[left, reportedRight]}
        />
      </QueryClientProvider>,
    );

    const rightSection = document.querySelector('[data-pane="t-right"]');
    expect(rightSection).not.toBeNull();
    expect(
      within(rightSection as HTMLElement).getByTestId("herdr-take-over-toggle"),
    ).toHaveTextContent("Release control");
  });
});
