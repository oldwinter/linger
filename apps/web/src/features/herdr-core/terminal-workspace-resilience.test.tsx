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
});
