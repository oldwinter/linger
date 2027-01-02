import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import type { DesktopQuickNoteShortcutState } from "@/app/desktop-shell";
import {
  clearSendShortcutPreference,
  writeSendShortcutMode,
} from "@/features/rooms/chat/composer-writing-ux-lingerx/send-shortcut-preference";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { keyboardShortcutGroups } from "./keyboard-shortcuts";
import {
  detectShortcutPlatform,
  formatAcceleratorKeys,
  keyboardEventToAccelerator,
  ShortcutsSettingsPage,
} from "./shortcuts-settings-page";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

describe("Shortcuts settings page", () => {
  it("lists every group and displays single-OS keycaps for the current platform", () => {
    const platform = detectShortcutPlatform();
    render(<ShortcutsSettingsPage />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Shortcuts" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Desktop app only — browsers reserve this shortcut to reopen closed tabs.",
      ),
    ).toBeVisible();
    for (const group of keyboardShortcutGroups) {
      expect(
        screen.getByRole("heading", { level: 2, name: group.title }),
      ).toBeVisible();
      expect(screen.getByText(group.description)).toBeVisible();
      for (const shortcut of group.shortcuts) {
        const row = screen.getByText(shortcut.action).closest("div");
        expect(row).not.toBeNull();
        expect(
          Array.from(row!.querySelectorAll("kbd"), (cap) => cap.textContent),
        ).toEqual(
          shortcut.keys.alternatives ?? [
            platform === "mac"
              ? shortcut.keys.mac
              : (shortcut.keys.other ?? shortcut.keys.mac),
          ],
        );
      }
    }
  });

  it("filters shortcuts by query and clears via Escape or the clear button", () => {
    render(<ShortcutsSettingsPage />);

    const searchbox = screen.getByRole("searchbox", {
      name: "Filter shortcuts",
    });
    const searchIcon = searchbox.closest("label")?.querySelector("svg");
    expect(searchIcon).toHaveAttribute("width", "16");
    expect(searchIcon).toHaveAttribute("height", "16");
    fireEvent.change(searchbox, { target: { value: "recording" } });
    const clearIcon = screen
      .getByRole("button", { name: "Clear shortcuts filter" })
      .querySelector("svg");
    expect(clearIcon).toHaveAttribute("width", "14");
    expect(clearIcon).toHaveAttribute("height", "14");
    expect(
      screen.getByRole("heading", { level: 2, name: "Meeting audio player" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Global" }),
    ).toBeNull();

    fireEvent.keyDown(searchbox, { isComposing: true, key: "Escape" });
    expect(searchbox).toHaveValue("recording");
    fireEvent.keyDown(searchbox, { key: "Escape", keyCode: 229 });
    expect(searchbox).toHaveValue("recording");

    fireEvent.keyDown(searchbox, { key: "Escape" });
    expect(searchbox).toHaveValue("");
    expect(
      screen.getByRole("heading", { level: 2, name: "Global" }),
    ).toBeVisible();

    fireEvent.change(searchbox, { target: { value: "no-such-shortcut" } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "No shortcuts match that filter.",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Clear shortcuts filter" }),
    );
    expect(searchbox).toHaveValue("");
    expect(
      screen.getByRole("heading", { level: 2, name: "Work Items board" }),
    ).toBeVisible();
  });

  it("says what a pressed shortcut does, including every place Escape works", () => {
    render(<ShortcutsSettingsPage />);
    const stage = screen.getByRole("region", { name: "Shortcut you pressed" });
    expect(stage).toHaveTextContent("Press a shortcut.");

    fireEvent.keyDown(window, { key: "j" });
    expect(
      within(stage).getByText("Select the next Work Item card"),
    ).toBeVisible();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(stage).getAllByText("Escape").length).toBeGreaterThan(0);
    expect(within(stage).getByText("Works anywhere in a Room.")).toBeVisible();
    expect(
      within(stage).getByText("Works while the search dialog has focus."),
    ).toBeVisible();
  });

  it("captures and stops rehearsed shortcuts before page handlers or scrolling run", () => {
    render(<ShortcutsSettingsPage />);
    const stage = screen.getByRole("region", { name: "Shortcut you pressed" });
    const bubbleListener = vi.fn();
    document.body.addEventListener("keydown", bubbleListener);
    try {
      const cmdK = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "k",
        metaKey: true,
      });
      fireEvent(document.body, cmdK);
      expect(cmdK.defaultPrevented).toBe(true);
      expect(bubbleListener).not.toHaveBeenCalled();
      expect(within(stage).getByText("Open search")).toBeVisible();

      const cmdJ = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "j",
        metaKey: true,
      });
      fireEvent(document.body, cmdJ);
      expect(cmdJ.defaultPrevented).toBe(true);
      expect(bubbleListener).not.toHaveBeenCalled();
      expect(
        within(stage).getByText("Jump to a room, meeting, or library place"),
      ).toBeVisible();

      const space = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: " ",
      });
      fireEvent(document.body, space);
      expect(space.defaultPrevented).toBe(true);
      expect(bubbleListener).not.toHaveBeenCalled();
      expect(
        within(stage).getByText("Play or pause the Meeting recording"),
      ).toBeVisible();

      const cmdPeriod = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: ".",
        metaKey: true,
      });
      fireEvent(document.body, cmdPeriod);
      expect(cmdPeriod.defaultPrevented).toBe(true);
      expect(within(stage).getByText("Toggle Action Center")).toBeVisible();

      const cmdComma = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: ",",
        metaKey: true,
      });
      fireEvent(document.body, cmdComma);
      expect(cmdComma.defaultPrevented).toBe(true);
      expect(within(stage).getByText("Open Settings")).toBeVisible();

      const cmdBackslash = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "\\",
        metaKey: true,
      });
      fireEvent(document.body, cmdBackslash);
      expect(cmdBackslash.defaultPrevented).toBe(true);
      expect(within(stage).getByText("Toggle sidebar")).toBeVisible();

      const cmdBracket = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "[",
        metaKey: true,
      });
      fireEvent(document.body, cmdBracket);
      expect(cmdBracket.defaultPrevented).toBe(true);
      expect(within(stage).getByText("Go back or forward")).toBeVisible();
    } finally {
      document.body.removeEventListener("keydown", bubbleListener);
    }
  });

  it("lets Desktop users toggle, remap, reset, and see conflicts for the Quick Note global shortcut", async () => {
    let state: DesktopQuickNoteShortcutState = {
      enabled: true,
      accelerator: "CommandOrControl+Alt+Shift+N",
      defaultAccelerator: "CommandOrControl+Alt+Shift+N",
      registered: false,
      conflict: true,
    };
    const get = vi.fn(async () => state);
    const set = vi.fn(
      async (patch: { enabled?: boolean; accelerator?: string | null }) => {
        state = {
          ...state,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.accelerator !== undefined
            ? {
                accelerator: patch.accelerator ?? state.defaultAccelerator,
              }
            : {}),
          registered: patch.enabled ?? state.enabled,
          conflict: false,
        };
        return state;
      },
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      shortcuts: { get, set },
    };

    render(<ShortcutsSettingsPage />);

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Desktop global shortcuts",
      }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("already used");

    // Toggle off disables the global shortcut.
    const toggle = screen.getByRole("switch", {
      name: "Enable Quick Note global shortcut",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledWith({ enabled: false }));
    expect(toggle).toHaveAttribute("aria-checked", "false");

    // Recording a new shortcut captures Cmd+Alt+K and saves it.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Change shortcut for Quick Note global shortcut",
      }),
    );
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyK",
      key: "˚",
      metaKey: true,
    });
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({
        accelerator: "CommandOrControl+Alt+K",
        enabled: true,
      }),
    );

    // Reset default restores the built-in accelerator.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Reset shortcut for Quick Note global shortcut",
      }),
    );
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({
        accelerator: null,
        enabled: true,
      }),
    );

    expect(formatAcceleratorKeys("CommandOrControl+Alt+Shift+N")).toEqual({
      mac: "⌘⌥⇧N",
      other: "Ctrl Alt Shift N",
    });
    expect(
      keyboardEventToAccelerator({
        altKey: true,
        code: "KeyN",
        ctrlKey: false,
        key: "˜",
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe("CommandOrControl+Alt+Shift+N");
    expect(
      keyboardEventToAccelerator({
        altKey: false,
        code: "KeyN",
        ctrlKey: false,
        key: "n",
        metaKey: false,
        shiftKey: true,
      }),
    ).toBeNull();
  });

  it("translates every shortcut group, action, and note in zh-CN including Side Chat", async () => {
    await setLanguage("zh-CN");
    render(<ShortcutsSettingsPage />);

    expect(
      screen.getByText(zhCN.shortcutsSettings.actionOpenSideChat),
    ).toBeVisible();
    expect(
      screen.queryByText("Open a new Side Chat in the current direct chat"),
    ).toBeNull();

    for (const group of keyboardShortcutGroups) {
      expect(screen.queryByText(group.title)).toBeNull();
      expect(screen.queryByText(group.description)).toBeNull();
      for (const shortcut of group.shortcuts) {
        expect(screen.queryByText(shortcut.action)).toBeNull();
        if (shortcut.note) {
          expect(screen.queryByText(shortcut.note)).toBeNull();
        }
      }
    }

    // #1505: multi-key alternatives use localized zh-CN conjunction instead of raw English "or"
    expect(screen.queryByText("Enter or Tab")).toBeNull();
    expect(screen.queryByText("J or ↓")).toBeNull();
    expect(screen.queryByText("K or ↑")).toBeNull();
    const insertRow = screen
      .getByText(zhCN.shortcutsSettings.actionInsertSuggestion)
      .closest("div");
    expect(insertRow?.querySelector("dd")?.textContent).toContain(
      zhCN.shortcutsSettings.or,
    );
    expect(insertRow?.querySelector("dd")?.textContent).not.toMatch(/\bor\b/i);
  });

  it("renders the live composer queue and focused-writing shortcuts in English and zh-CN", async () => {
    const platform = detectShortcutPlatform();
    render(<ShortcutsSettingsPage />);
    const composer = screen.getByRole("heading", {
      level: 2,
      name: "Chat composer",
    }).parentElement?.parentElement;
    expect(composer).toHaveTextContent(
      "Queue the message while an Agent is running",
    );
    expect(composer).toHaveTextContent(platform === "mac" ? "⌘↵" : "Ctrl ↵");
    expect(composer).toHaveTextContent("Expand writing");
    expect(composer).toHaveTextContent(
      platform === "mac" ? "⌘⇧E" : "Ctrl Shift E",
    );
    expect(composer).not.toHaveTextContent("Steer a running Agent immediately");

    await setLanguage("zh-CN");
    expect(
      screen.getByText(zhCN.shortcutsSettings.actionQueueRunningAgent),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.shortcutsSettings.actionExpandWriting),
    ).toBeVisible();
    expect(
      screen.queryByText(
        /\u5728 Agent \u8fd0\u884c\u4e2d\u7acb\u5373\u53d1\u9001\u8f6c\u5411\u6307\u4ee4/,
      ),
    ).toBeNull();
  });

  it("keeps the composer list and rehearsal in sync with the chosen send shortcut", () => {
    const platform = detectShortcutPlatform();
    writeSendShortcutMode("mod-enter");
    try {
      render(<ShortcutsSettingsPage />);
      const stage = screen.getByRole("region", {
        name: "Shortcut you pressed",
      });
      const queue = "Queue the message while an Agent is running";
      expect(screen.queryByText(queue)).toBeNull();
      const send = screen.getByText("Send the message").closest("div")!;
      expect(send).toHaveTextContent(platform === "mac" ? "⌘↵" : "Ctrl ↵");
      for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
        fireEvent.keyDown(window, { key: "Enter", ...modifier });
        expect(stage).toHaveTextContent("Send the message");
        expect(stage).not.toHaveTextContent(queue);
      }
      fireEvent.keyDown(window, { key: "Enter" });
      expect(stage).toHaveTextContent("Start a new line");
      expect(stage).not.toHaveTextContent("Send the message");
      act(() => writeSendShortcutMode("enter"));
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
      expect(stage).toHaveTextContent(queue);
      expect(stage).not.toHaveTextContent("Send the message");
    } finally {
      act(() => clearSendShortcutPreference());
    }
  });

  it("remaps, cancels (disables), resets Quick Panel shortcut and updates Quick Ask thinking effort", async () => {
    let current = {
      enabled: true,
      accelerator: "CommandOrControl+Alt+Shift+N",
      defaultAccelerator: "CommandOrControl+Alt+Shift+N",
      registered: true,
      conflict: false,
      quickPanel: {
        enabled: true,
        accelerator: "CommandOrControl+Alt+Space",
        defaultAccelerator: "CommandOrControl+Alt+Space",
        registered: true,
        conflict: false,
      },
      quickAskReasoningEffort: "low",
    };
    const set = vi.fn(async (patch: Record<string, unknown>) => {
      const qp = patch.quickPanel as
        | { enabled?: boolean; accelerator?: string | null }
        | undefined;
      current = {
        ...current,
        ...(qp
          ? {
              quickPanel: {
                ...current.quickPanel,
                ...(qp.enabled !== undefined ? { enabled: qp.enabled } : {}),
                ...(qp.accelerator === null
                  ? { accelerator: current.quickPanel.defaultAccelerator }
                  : qp.accelerator !== undefined
                    ? { accelerator: qp.accelerator }
                    : {}),
              },
            }
          : {}),
        ...(typeof patch.quickAskReasoningEffort === "string"
          ? { quickAskReasoningEffort: patch.quickAskReasoningEffort }
          : {}),
      };
      return current;
    });

    Object.defineProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        shortcuts: {
          get: vi.fn(async () => current),
          set,
          onChange: () => () => undefined,
        },
      },
    });

    render(<ShortcutsSettingsPage />);

    const panelToggle = await screen.findByRole("switch", {
      name: "Enable Quick Ask Another Me global shortcut",
    });
    expect(panelToggle).toHaveAttribute("aria-checked", "true");

    // Disable (cancel) Quick Panel shortcut.
    fireEvent.click(panelToggle);
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({ quickPanel: { enabled: false } }),
    );

    // Remap Quick Panel shortcut via key capture.
    const changeButtons = screen.getAllByRole("button", {
      name: /^Change shortcut for /,
    });
    fireEvent.click(changeButtons[0]!);
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyA",
      key: "å",
      metaKey: true,
    });
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({
        quickPanel: { accelerator: "CommandOrControl+Alt+A", enabled: true },
      }),
    );

    // Adjust Quick Ask thinking effort.
    const effortSelect = screen.getByLabelText("Quick Ask thinking effort");
    fireEvent.click(effortSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Minimal" }));
    await waitFor(() =>
      expect(set).toHaveBeenCalledWith({ quickAskReasoningEffort: "minimal" }),
    );

    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("renders macOS-only or non-macOS-only keycaps, hides Engineering-only shortcuts in Everyday Mode, and removes duplicate PointChatSettingsCard", () => {
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: {
        getSettings: vi.fn(async () => ({
          shortcutRegistered: true,
          coreModuleSuspended: false,
          settings: { enabled: true, shortcut: "CommandOrControl+Shift+Space" },
        })),
      },
    };
    const { unmount } = render(
      <InterfaceContext.Provider value={everydayValue}>
        <ShortcutsSettingsPage />
      </InterfaceContext.Provider>,
    );
    const searchRow = screen.getByText("Open search").closest("div")!;
    expect(
      Array.from(searchRow.querySelectorAll("kbd"), (el) => el.textContent),
    ).toEqual(["⌘K"]);
    expect(screen.queryByText("Toggle Agent Tower")).toBeNull();
    expect(screen.queryByTestId("point-chat-settings-card")).toBeNull();
    unmount();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "win32",
    };
    render(<ShortcutsSettingsPage />);
    const winSearchRow = screen.getByText("Open search").closest("div")!;
    expect(
      Array.from(winSearchRow.querySelectorAll("kbd"), (el) => el.textContent),
    ).toEqual(["Ctrl K"]);
    expect(screen.getByText("Toggle Agent Tower")).toBeVisible();
  });

  it("renders ShortcutsSettingsPage safely in StrictMode when Desktop bridge returns null or non-string accelerators (#2754)", async () => {
    expect(formatAcceleratorKeys(null)).toEqual({ mac: "", other: "" });
    expect(formatAcceleratorKeys(undefined)).toEqual({ mac: "", other: "" });
    expect(formatAcceleratorKeys(123)).toEqual({ mac: "", other: "" });
    expect(formatAcceleratorKeys("   ")).toEqual({ mac: "", other: "" });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      shortcuts: {
        get: vi.fn(async () => ({
          accelerator: null,
          quickPanel: { accelerator: null },
        })),
        onChange: () => () => undefined,
        set: vi.fn(),
      },
    };

    const firstView = render(
      <StrictMode>
        <ShortcutsSettingsPage />
      </StrictMode>,
    );

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Desktop global shortcuts",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", {
        name: "Enable Quick Ask Another Me global shortcut",
      }),
    ).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("switch", {
        name: "Enable Quick Note global shortcut",
      }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getAllByText("Disabled").length).toBeGreaterThanOrEqual(2);
    // Catalog rows still render fallback default keycaps cleanly.
    const quickNoteRow = screen
      .getByText("Open Quick Note from any app")
      .closest("div");
    expect(quickNoteRow?.querySelector("kbd")?.textContent).toBeTruthy();
    firstView.unmount();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      shortcuts: {
        get: vi.fn(async () => ({
          accelerator: 123,
          quickPanel: null,
        })),
        onChange: () => () => undefined,
        set: vi.fn(),
      },
    };

    render(
      <StrictMode>
        <ShortcutsSettingsPage />
      </StrictMode>,
    );

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Desktop global shortcuts",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("switch", {
        name: "Enable Quick Ask Another Me global shortcut",
      }),
    ).toBeNull();
    expect(
      screen.getByRole("switch", {
        name: "Enable Quick Note global shortcut",
      }),
    ).toHaveAttribute("aria-checked", "false");
  });

  it("handles sync bridge throws, non-function unsubscribes, stale get(), and same-frame double-clicks without deadlock in en and zh-CN (#3748 P1-E)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("shortcuts unsubscribe boom");
      },
    ]) {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        platform: "darwin",
        shortcuts: {
          get: vi.fn(() => {
            throw new Error("sync shortcuts.get boom");
          }),
          set: vi.fn(),
          onChange: vi.fn(() => offReturn),
        },
      };
      const { unmount } = render(<ShortcutsSettingsPage />);
      expect(
        screen.getByRole("heading", { level: 1, name: "Shortcuts" }),
      ).toBeVisible();
      expect(() => unmount()).not.toThrow();
    }

    // Stale get() after live onChange() + same-frame double-click 1x set() + sync throw unlock.
    let resolveInitial!: (state: DesktopQuickNoteShortcutState) => void;
    let resolveFirstSet!: (state: DesktopQuickNoteShortcutState) => void;
    let setCalls = 0;
    const listeners = new Set<(state: DesktopQuickNoteShortcutState) => void>();
    const set = vi.fn(() => {
      setCalls += 1;
      if (setCalls === 1) {
        return new Promise<DesktopQuickNoteShortcutState>((resolve) => {
          resolveFirstSet = resolve;
        });
      }
      throw new Error("sync shortcuts.set /Users/demo/secret.key");
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      shortcuts: {
        get: vi.fn(
          () =>
            new Promise<DesktopQuickNoteShortcutState>((resolve) => {
              resolveInitial = resolve;
            }),
        ),
        set,
        onChange: vi.fn((cb: (s: DesktopQuickNoteShortcutState) => void) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
            throw new Error("unmount shortcuts boom");
          };
        }),
      },
    };

    const { unmount } = render(<ShortcutsSettingsPage />);
    act(() => {
      for (const listener of listeners) {
        listener({
          enabled: true,
          accelerator: "CommandOrControl+Alt+Shift+N",
          defaultAccelerator: "CommandOrControl+Alt+Shift+N",
          registered: true,
          conflict: false,
        });
      }
    });
    const toggle = await screen.findByRole("switch", {
      name: "Enable Quick Note global shortcut",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    // Stale initial get() with enabled:false must not overwrite live enabled:true.
    await act(async () => {
      resolveInitial({
        enabled: false,
        accelerator: "CommandOrControl+Alt+Shift+N",
        defaultAccelerator: "CommandOrControl+Alt+Shift+N",
        registered: false,
        conflict: false,
      });
      await Promise.resolve();
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    // Same-frame double-click emits strictly 1x shortcuts.set() IPC.
    act(() => {
      toggle.click();
      toggle.click();
    });
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirstSet({
        enabled: false,
        accelerator: "CommandOrControl+Alt+Shift+N",
        defaultAccelerator: "CommandOrControl+Alt+Shift+N",
        registered: false,
        conflict: false,
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(toggle).toBeEnabled());

    // Sync throw in shortcuts.set() releases lock and shows localized alert.
    fireEvent.click(toggle);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not update the desktop shortcut.");
    expect(alert.textContent).not.toContain("/Users/demo/secret.key");
    expect(toggle).toBeEnabled();

    // Key-recording save path also unlocks on sync throw without deadlock.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Change shortcut for Quick Note global shortcut",
      }),
    );
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyK",
      key: "˚",
      metaKey: true,
    });
    await waitFor(() => expect(set).toHaveBeenCalledTimes(3));
    expect(toggle).toBeEnabled();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: zhCN.shortcutsSettings.title,
      }),
    ).toBeVisible();
    expect(() => unmount()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
