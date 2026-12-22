import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  ActionMenu,
  computeAnchorPointPosition,
  isEditableContextMenuTarget,
  isPointInSubmenuSafeTriangle,
  type MenuPlacement,
} from "./action-menu";

describe("ActionMenu", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses 36px menu items and a 32px trigger by default", () => {
    render(<ActionMenu label="Actions" items={[{ label: "Rename" }]} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    expect(trigger).toHaveClass("size-8");
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "Rename" })).toHaveClass(
      "min-h-9",
    );
  });

  it("draws visible separators and renders labeled sections with danger sections last", () => {
    render(
      <ActionMenu
        label="Actions"
        sections={[
          { label: "General", items: [{ label: "Rename" }] },
          { danger: true, label: "Danger zone", items: [{ label: "Delete" }] },
          { label: "More", items: [{ label: "Duplicate" }] },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(screen.getByRole("group", { name: "General" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Danger zone" })).toBeVisible();
    expect(screen.getByRole("group", { name: "More" })).toBeVisible();
    expect(
      Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
        (item) => item.textContent,
      ),
    ).toEqual(["Rename", "Duplicate", "Delete"]);
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);
    expect(menu.querySelector('[role="separator"]')).toHaveClass("border-t");
  });

  it("drops empty sections before rendering separators and exposes triggerTestId", () => {
    render(
      <ActionMenu
        label="Actions"
        sections={[
          { items: [], label: "Empty" },
          { items: [{ label: "Search" }], label: "Active" },
        ]}
        triggerTestId="custom-menu-trigger"
      />,
    );

    const trigger = screen.getByTestId("custom-menu-trigger");
    expect(trigger).toHaveClass("size-8");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(0);
    expect(within(menu).getByRole("group", { name: "Active" })).toBeVisible();
  });

  it("exposes shortcuts as right-aligned kbd badges", () => {
    render(
      <ActionMenu
        label="Actions"
        items={[{ label: "Rename", shortcut: "⌘R" }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    const item = screen.getByRole("menuitem", {
      name: /Rename.*Keyboard shortcut ⌘R/,
    });
    const shortcut = item.querySelector("kbd");
    expect(shortcut).toHaveAttribute("aria-label", "Keyboard shortcut ⌘R");
    expect(shortcut).toHaveTextContent("⌘R");
    expect(shortcut).toHaveClass("ml-auto");
  });

  it("keeps submenu descriptions and width constraints while closing on a normal parent hover", async () => {
    render(
      <ActionMenu
        label="Actions"
        items={[
          {
            children: [{ description: "A markdown document", label: "md" }],
            label: "New file",
          },
          { label: "Rename" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    const submenuParent = screen.getByRole("menuitem", { name: "New file" });
    fireEvent.pointerEnter(submenuParent, { pointerType: "mouse" });
    const submenu = await screen.findByRole("menu", { name: "New file" });
    expect(submenu).toHaveClass("min-w-[200px]", "max-w-[280px]");
    expect(within(submenu).getByText("A markdown document")).toBeVisible();

    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Rename" }), {
      pointerType: "mouse",
    });
    expect(screen.queryByRole("menu", { name: "New file" })).toBeNull();
  });

  it("keeps hover menus reachable without stealing focus and closes after leaving", async () => {
    render(
      <>
        <input aria-label="Composer" />
        <ActionMenu
          openOnHover
          label="Agent"
          items={[{ label: "Open Agent Info" }]}
        />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    const trigger = screen.getByRole("button", { name: "Agent" });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("menu")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(composer).toHaveFocus();
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(screen.getByRole("menu"));
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(screen.getByRole("menu")).toBeVisible();
    fireEvent.pointerLeave(screen.getByRole("menu"));
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
  it("keeps a tapped hover menu's dismissal from reaching the control below", () => {
    render(
      <ActionMenu
        openOnHover
        label="Agent"
        items={[{ label: "Open Agent Info" }]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Agent" });
    // On touch a hover menu opens by tap, so the tap is the person using it.
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeVisible();

    const under = document.createElement("button");
    const onUnder = vi.fn();
    under.addEventListener("click", onUnder);
    document.body.append(under);
    try {
      fireEvent.pointerDown(under, {
        button: 0,
        pointerId: 1,
        pointerType: "touch",
      });
      fireEvent.click(under, { pointerId: 1 });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(onUnder).not.toHaveBeenCalled();
    } finally {
      under.remove();
    }
  });

  it("leaves a brushed hover menu's next click to the control below", () => {
    render(
      <ActionMenu
        openOnHover
        label="Agent"
        items={[{ label: "Open Agent Info" }]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Agent" });
    // A pointer that merely crossed the trigger never meant to use the menu.
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("menu")).toBeVisible();

    const under = document.createElement("button");
    const onUnder = vi.fn();
    under.addEventListener("click", onUnder);
    document.body.append(under);
    try {
      fireEvent.pointerDown(under, { button: 0, pointerId: 2 });
      fireEvent.click(under, { pointerId: 2 });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(onUnder).toHaveBeenCalledTimes(1);
    } finally {
      under.remove();
    }
  });

  it("dismisses a hover card with Escape while retaining the original input focus", () => {
    render(
      <>
        <input aria-label="Composer" />
        <ActionMenu
          openOnHover
          label="Agent"
          items={[{ label: "Open Agent Info" }]}
        />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    fireEvent.pointerEnter(screen.getByRole("button", { name: "Agent" }), {
      pointerType: "mouse",
    });
    expect(screen.getByRole("menu")).toBeVisible();
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(composer).toHaveFocus();
  });
  it.each([
    { initialFocusIndex: 1, disabled: false, expected: "Read" },
    { initialFocusIndex: 1, disabled: true, expected: "Edit" },
    { initialFocusIndex: 5, disabled: false, expected: "Edit" },
    { initialFocusIndex: undefined, disabled: false, expected: "Edit" },
  ])(
    "opens on $expected with initial focus $initialFocusIndex (disabled=$disabled)",
    async ({ initialFocusIndex, disabled, expected }) => {
      render(
        <ActionMenu
          initialFocusIndex={initialFocusIndex}
          items={[{ label: "Edit" }, { label: "Read", disabled }]}
          label="Mode"
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Mode" }));
      await vi.waitFor(() =>
        expect(screen.getByRole("menuitem", { name: expected })).toHaveFocus(),
      );
    },
  );

  it("shows a non-action identity header and restores focus on Escape", async () => {
    render(
      <ActionMenu
        header={<p>Jenny Bin · jenny@example.com</p>}
        label="Account menu"
        items={[{ label: "Settings" }, { label: "Log out" }]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Account menu" });
    fireEvent.click(trigger);
    expect(screen.getByText("Jenny Bin · jenny@example.com")).toBeVisible();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
  it.each([
    { triggerLeft: 180, expectedLeft: 218 },
    { triggerLeft: 960, expectedLeft: 722 },
  ])(
    "positions right-start beside the trigger with edge fallback: $triggerLeft",
    ({ triggerLeft, expectedLeft }) => {
      const originalWidth = window.innerWidth;
      const originalHeight = window.innerHeight;
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 1024,
      });
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 768,
      });
      const bounds = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const trigger = this.tagName === "BUTTON";
          return {
            x: trigger ? triggerLeft : 0,
            y: 700,
            left: trigger ? triggerLeft : 0,
            right: trigger ? triggerLeft + 32 : 232,
            top: 700,
            bottom: trigger ? 732 : 900,
            width: trigger ? 32 : 232,
            height: trigger ? 32 : 200,
            toJSON: () => undefined,
          };
        });
      try {
        render(
          <ActionMenu
            placement="right-start"
            label="Create beside"
            items={[{ label: "New Folder" }]}
          />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Create beside" }));
        expect(screen.getByRole("menu", { name: "Create beside" })).toHaveStyle(
          { left: `${expectedLeft}px`, top: "560px" },
        );
      } finally {
        bounds.mockRestore();
        defineGlobalProperty(window, "innerWidth", {
          configurable: true,
          value: originalWidth,
        });
        defineGlobalProperty(window, "innerHeight", {
          configurable: true,
          value: originalHeight,
        });
      }
    },
  );

  it.each<MenuPlacement>([
    "bottom-end",
    "bottom-start",
    "right-start",
    "top-start",
  ])(
    "keeps %s within a narrow viewport during its entrance animation",
    (placement) => {
      vi.stubGlobal("innerWidth", 390);
      vi.stubGlobal("innerHeight", 640);
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return this.tagName === "BUTTON"
          ? new DOMRect(350, 590, 32, 32)
          : new DOMRect(0, 0, 220.4, 425.6);
      });
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(
        232,
      );
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
        448,
      );
      render(
        <ActionMenu
          placement={placement}
          label="Send to Room"
          items={[{ label: "product-v0" }]}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Send to Room" }));

      const menu = screen.getByRole("menu");
      expect(Number.parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8);
      expect(Number.parseFloat(menu.style.left) + 232).toBeLessThanOrEqual(382);
      expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8);
      expect(Number.parseFloat(menu.style.top) + 448).toBeLessThanOrEqual(632);
    },
  );

  it("lets keyboard users reach the last room in a long scrollable menu", async () => {
    const send = vi.fn();
    render(
      <ActionMenu
        label="Send to Room"
        items={Array.from({ length: 30 }, (_, index) => ({
          label: `Room ${index + 1}`,
          onSelect: () => send(index + 1),
        }))}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send to Room" }));
    const menu = screen.getByRole("menu");
    const scroller = menu.firstElementChild;
    expect(scroller).toHaveClass(
      "max-h-[min(28rem,calc(100dvh-32px))]",
      "overflow-y-auto",
    );
    await vi.waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Room 1" })).toHaveFocus(),
    );

    fireEvent.keyDown(menu, { key: "End" });
    const lastRoom = screen.getByRole("menuitem", { name: "Room 30" });
    expect(lastRoom).toHaveFocus();
    fireEvent.scroll(scroller!);
    expect(menu).toBeVisible();
    fireEvent.click(lastRoom);

    expect(send).toHaveBeenCalledWith(30);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens nested choices with pointer and keyboard navigation", async () => {
    const selectMarkdown = vi.fn();
    render(
      <ActionMenu
        items={[
          {
            children: [
              { label: "md", onSelect: selectMarkdown },
              { label: "pdf", disabled: true },
              { label: "html", onSelect: vi.fn() },
            ],
            label: "New File",
          },
        ]}
        label="Create"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const menu = await screen.findByRole("menu", { name: "Create" });
    const newFile = within(menu).getByRole("menuitem", { name: "New File" });
    expect(newFile).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.keyDown(newFile, { key: "ArrowRight" });

    let submenu = await screen.findByRole("menu", { name: "New File" });
    expect(submenu).toHaveClass("fixed", "overflow-y-auto");
    expect(menu).not.toContainElement(submenu);
    expect(submenu.parentElement).toBe(menu.parentElement);
    await vi.waitFor(() =>
      expect(
        within(submenu).getByRole("menuitem", { name: "md" }),
      ).toHaveFocus(),
    );
    fireEvent.keyDown(submenu, { key: "ArrowDown" });
    expect(
      within(submenu).getByRole("menuitem", { name: "html" }),
    ).toHaveFocus();
    fireEvent.keyDown(submenu, { key: "Home" });
    expect(within(submenu).getByRole("menuitem", { name: "md" })).toHaveFocus();
    fireEvent.keyDown(submenu, { key: "End" });
    expect(
      within(submenu).getByRole("menuitem", { name: "html" }),
    ).toHaveFocus();
    fireEvent.scroll(submenu);
    expect(submenu).toBeVisible();
    fireEvent.keyDown(submenu, { key: "ArrowLeft" });
    expect(screen.queryByRole("menu", { name: "New File" })).toBeNull();
    expect(newFile).toHaveFocus();
    fireEvent.keyDown(newFile, { key: "ArrowRight" });
    submenu = await screen.findByRole("menu", { name: "New File" });
    fireEvent.click(within(submenu).getByRole("menuitem", { name: "md" }));
    expect(selectMarkdown).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps a nested menu inside the right and bottom edges", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.getAttribute("aria-label") === "Create") {
          return this.tagName === "BUTTON"
            ? new DOMRect(960, 8, 32, 32)
            : new DOMRect(760, 46, 232, 448);
        }
        return this.getAttribute("role") === "menu"
          ? new DOMRect(0, 0, 180, 200)
          : new DOMRect(764, 450, 224, 33);
      },
    );
    render(
      <ActionMenu
        items={[{ children: [{ label: "md" }], label: "New Page" }]}
        label="Create"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New Page" }));

    expect(screen.getByRole("menu", { name: "New Page" })).toHaveStyle({
      left: "574px",
      top: "392px",
    });
  });

  it("repositions an open submenu with a following parent menu", () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 768);
    let triggerLeft = 40;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.getAttribute("aria-label") === "Create") {
          return this.tagName === "BUTTON"
            ? new DOMRect(triggerLeft, 40, 32, 32)
            : new DOMRect(
                Number.parseFloat(this.style.left),
                Number.parseFloat(this.style.top),
                232,
                120,
              );
        }
        return this.getAttribute("role") === "menu"
          ? new DOMRect(0, 0, 180, 90)
          : new DOMRect(triggerLeft + 4, 82, 224, 33);
      },
    );
    render(
      <ActionMenu
        followAnchor
        items={[{ children: [{ label: "md" }], label: "New Page" }]}
        label="Create"
        placement="bottom-start"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "New Page" }));
    expect(screen.getByRole("menu", { name: "New Page" })).toHaveStyle({
      left: "278px",
      top: "82px",
    });

    triggerLeft = 680;
    fireEvent.scroll(window);

    expect(screen.getByRole("menu", { name: "Create" })).toHaveStyle({
      left: "680px",
    });
    expect(screen.getByRole("menu", { name: "New Page" })).toHaveStyle({
      left: "494px",
      top: "82px",
    });
  });

  it("keeps the menu open for an item that asks to stay, then closes on the next", () => {
    const retry = vi.fn();
    render(
      <ActionMenu
        label="Send to Room"
        items={[
          { keepOpen: true, label: "product-v0", onSelect: retry },
          { label: "all" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send to Room" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "product-v0" }));

    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByRole("menu")).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "all" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("stays open when a nested surface scrolls and still closes on viewport resize", () => {
    render(
      <div data-testid="nested-scroll" style={{ height: 48, overflow: "auto" }}>
        <div style={{ height: 240 }}>tall content</div>
        <ActionMenu
          label="Create"
          items={[{ label: "Create Agent" }, { label: "Create Room" }]}
        />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(
      screen.getByRole("menuitem", { name: "Create Agent" }),
    ).toBeVisible();
    screen.getByTestId("nested-scroll").dispatchEvent(new Event("scroll"));
    expect(
      screen.getByRole("menuitem", { name: "Create Agent" }),
    ).toBeVisible();
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps scrollable menus and nested choices inside the open dialog", () => {
    render(
      <dialog aria-label="Peek" open>
        <ActionMenu
          label="Send to Room"
          items={[
            {
              label: "Project",
              children: [{ label: "product-v0" }],
            },
          ]}
        />
      </dialog>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send to Room" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Project" }));

    const dialog = screen.getByRole("dialog", { name: "Peek" });
    const menu = screen.getByRole("menu", { name: "Send to Room" });
    const submenu = screen.getByRole("menu", { name: "Project" });
    expect(dialog).toContainElement(menu);
    expect(dialog).toContainElement(submenu);
    expect(menu).not.toContainElement(submenu);

    fireEvent.scroll(menu.firstElementChild!);
    expect(screen.queryByRole("menu", { name: "Project" })).toBeNull();
    expect(menu).toBeVisible();
  });

  it("omits empty icon columns, marks separators, supports submenu danger/separators and Enter/Space focus, and click-toggles openOnHover", async () => {
    render(
      <ActionMenu
        items={[
          {
            children: [
              { label: "Archive" },
              { danger: true, label: "Delete", separatorBefore: true },
            ],
            label: "More",
          },
          { label: "Rename", separatorBefore: true },
        ]}
        label="Row actions"
        openOnHover
      />,
    );

    const trigger = screen.getByRole("button", { name: "Row actions" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Row actions" });
    expect(within(menu).getByRole("separator")).toBeInTheDocument();
    const rename = within(menu).getByRole("menuitem", { name: "Rename" });
    // No items have icons, so only the label span is rendered inside the item.
    expect(rename.children).toHaveLength(1);

    const more = within(menu).getByRole("menuitem", { name: "More" });
    fireEvent.keyDown(more, { key: "Enter" });
    const submenu = await screen.findByRole("menu", { name: "More" });
    await vi.waitFor(() =>
      expect(
        within(submenu).getByRole("menuitem", { name: "Archive" }),
      ).toHaveFocus(),
    );
    expect(within(submenu).getByRole("separator")).toBeInTheDocument();
    expect(
      within(submenu).getByRole("menuitem", { name: "Delete" }),
    ).toHaveClass("text-destructive");

    // Clicking an openOnHover trigger toggles the menu closed.
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("focuses menu items and keyboard-opened submenus deterministically without requestAnimationFrame", async () => {
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(() => 1);
    try {
      render(
        <ActionMenu
          items={[
            {
              children: [
                { label: "Disabled", disabled: true },
                { label: "md" },
              ],
              label: "New File",
            },
            { label: "Rename" },
          ]}
          label="Create"
        />,
      );

      const trigger = screen.getByRole("button", { name: "Create" });
      fireEvent.click(trigger);

      const newFile = screen.getByRole("menuitem", { name: "New File" });
      expect(newFile).toHaveFocus();

      fireEvent.keyDown(newFile, { key: "ArrowRight" });
      const submenu = await screen.findByRole("menu", { name: "New File" });
      expect(
        within(submenu).getByRole("menuitem", { name: "md" }),
      ).toHaveFocus();

      fireEvent.keyDown(submenu, { key: "ArrowLeft" });
      expect(newFile).toHaveFocus();
      fireEvent.keyDown(screen.getByRole("menu", { name: "Create" }), {
        key: "Escape",
      });
      expect(trigger).toHaveFocus();
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("cancels pending hover-close timers on close/reopen and clears stale submenus on outside dismissal", () => {
    vi.useFakeTimers();
    try {
      const hoverView = render(
        <ActionMenu
          items={[{ label: "Open Agent Info" }]}
          label="Agent"
          openOnHover
        />,
      );
      const trigger = screen.getByRole("button", { name: "Agent" });
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      expect(screen.getByRole("menu", { name: "Agent" })).toBeVisible();

      fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("menu", { name: "Agent" })).toBeNull();

      // Reopen before the old 150ms hover-close timer would have elapsed.
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByRole("menu", { name: "Agent" })).toBeVisible();
      hoverView.unmount();

      render(
        <ActionMenu
          items={[
            { children: [{ label: "Archive" }], label: "More" },
            { label: "Rename" },
          ]}
          label="Row actions"
        />,
      );
      const rowTrigger = screen.getByRole("button", { name: "Row actions" });
      fireEvent.click(rowTrigger);
      fireEvent.click(screen.getByRole("menuitem", { name: "More" }));
      expect(screen.getByRole("menu", { name: "More" })).toBeVisible();

      fireEvent.pointerDown(document.body, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(document.body, { button: 0, pointerId: 1 });
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(rowTrigger);
      expect(screen.getByRole("menu", { name: "Row actions" })).toBeVisible();
      expect(screen.queryByRole("menu", { name: "More" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves keyboard-navigated menuitem focus across unrelated parent rerenders", () => {
    function RerenderMenuHarness() {
      const [tick, setTick] = useState(0);
      return (
        <div>
          <button onClick={() => setTick((n) => n + 1)} type="button">
            Tick {tick}
          </button>
          <ActionMenu
            items={[{ label: "First" }, { label: "Second" }]}
            label="Items"
          />
        </div>
      );
    }

    render(<RerenderMenuHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Items" }));
    const menu = screen.getByRole("menu", { name: "Items" });
    const first = within(menu).getByRole("menuitem", { name: "First" });
    const second = within(menu).getByRole("menuitem", { name: "Second" });
    expect(first).toHaveFocus();

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(second).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Tick 0" }));
    expect(second).toHaveFocus();
  });

  it("moves menu focus to the hovered item instead of keeping the first item highlighted", async () => {
    render(
      <ActionMenu
        label="Message actions"
        items={[
          { label: "Forward message" },
          { label: "Reply to message" },
          { label: "Reply to thread" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Message actions" }));
    const first = screen.getByRole("menuitem", { name: "Forward message" });
    const third = screen.getByRole("menuitem", { name: "Reply to thread" });
    await vi.waitFor(() => expect(first).toHaveFocus());

    fireEvent.pointerEnter(third, { pointerType: "mouse" });
    expect(third).toHaveFocus();
    expect(first).not.toHaveFocus();
  });

  it("closes a click-opened menu on document Escape even when focus leaves the menu", () => {
    render(
      <ActionMenu
        items={[{ label: "Bot FM" }, { label: "Live Studio" }]}
        label="More"
      />,
    );
    const trigger = screen.getByRole("button", { name: "More" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "More" })).toBeVisible();

    // Simulate focus falling back to document.body (e.g. after window blur or
    // clicking a non-focusable scrim/region) and pressing Escape.
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(screen.queryByRole("menu", { name: "More" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("uses stable non-displayed item ids as React keys across duplicate labels and reorders", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const selected: string[] = [];

    const first = {
      id: "room:alpha",
      label: "Family Helper",
      onSelect: () => selected.push("alpha"),
    };
    const second = {
      id: "room:beta",
      label: "Family Helper",
      onSelect: () => selected.push("beta"),
    };
    const submenuHost = {
      id: "submenu:targets",
      label: "Move to",
      children: [
        {
          id: "child:alpha",
          label: "Family Helper",
          onSelect: () => selected.push("child-alpha"),
        },
        {
          id: "child:beta",
          label: "Family Helper",
          onSelect: () => selected.push("child-beta"),
        },
      ],
    };

    try {
      const { rerender } = render(
        <ActionMenu items={[first, second, submenuHost]} label="Recent" open />,
      );

      const menu = screen.getByRole("menu", { name: "Recent" });
      expect(menu.textContent).not.toContain("room:alpha");
      expect(menu.textContent).not.toContain("room:beta");

      const beforeItems = screen.getAllByRole("menuitem", {
        name: "Family Helper",
      });
      expect(beforeItems).toHaveLength(2);
      for (const item of beforeItems) {
        expect(item.getAttribute("title")).toBeNull();
        expect(item.getAttribute("aria-label")).toBeNull();
      }

      // Reorder the duplicate-labeled items while the menu stays open and
      // confirm DOM identity moves with each stable id instead of by index.
      rerender(
        <ActionMenu items={[second, first, submenuHost]} label="Recent" open />,
      );

      const afterItems = screen.getAllByRole("menuitem", {
        name: "Family Helper",
      });
      expect(afterItems).toHaveLength(2);
      expect(afterItems[0]).toBe(beforeItems[1]);
      expect(afterItems[1]).toBe(beforeItems[0]);

      fireEvent.click(afterItems[0]!);
      fireEvent.click(afterItems[1]!);
      expect(selected).toEqual(["beta", "alpha"]);

      // Open the submenu with duplicate-labeled children and verify clean keys.
      fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
      const submenu = screen.getByRole("menu", { name: "Move to" });
      const childButtons = Array.from(
        submenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      );
      expect(childButtons).toHaveLength(2);
      expect(submenu.textContent).not.toContain("child:alpha");
      fireEvent.click(childButtons[1]!);
      expect(selected).toEqual(["beta", "alpha", "child-beta"]);

      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it("exposes item label as accessible name and description via aria-describedby", () => {
    render(
      <ActionMenu
        items={[
          {
            description: "Creates a new room for teammates",
            label: "Create Room",
          },
        ]}
        label="Create"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const item = screen.getByRole("menuitem", { name: "Create Room" });
    expect(item).toHaveAccessibleDescription(
      "Creates a new room for teammates",
    );
  });

  it("supports triggerless context menus with viewport-clamped anchorPoint and Safe Triangle geometry", () => {
    const onClose = vi.fn();
    render(
      <ActionMenu
        anchorPoint={{ x: 120, y: 140 }}
        hideTrigger
        items={[{ label: "Copy link" }, { label: "Quote" }]}
        label="Context actions"
        menuTestId="ctx-menu"
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        open
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Context actions" }),
    ).toBeNull();
    const menu = screen.getByTestId("ctx-menu");
    expect(menu).toBeVisible();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();

    const flipped = computeAnchorPointPosition(
      { x: 380, y: 280 },
      { height: 120, width: 200 },
      { height: 300, width: 400 },
    );
    expect(flipped.left).toBeLessThanOrEqual(400 - 200 - 8);
    expect(flipped.top).toBeLessThanOrEqual(300 - 120 - 8);
    expect(flipped.side).toBe("top");

    const submenuRect = {
      bottom: 240,
      height: 160,
      left: 220,
      right: 420,
      top: 80,
      width: 200,
    } as DOMRect;
    expect(
      isPointInSubmenuSafeTriangle(
        { x: 180, y: 140 },
        { x: 120, y: 120 },
        submenuRect,
      ),
    ).toBe(true);
    expect(
      isPointInSubmenuSafeTriangle(
        { x: 120, y: 300 },
        { x: 120, y: 120 },
        submenuRect,
      ),
    ).toBe(false);
  });

  it("omits scrim in anchorPoint context mode so right-clicking target B switches directly from A to B in one click", () => {
    function TwoTargets() {
      const [active, setActive] = useState<{
        id: "A" | "B";
        point: { x: number; y: number };
      } | null>(null);
      return (
        <div>
          {(["A", "B"] as const).map((id) => (
            <div
              data-testid={`target-${id}`}
              key={id}
              onContextMenu={(event) => {
                event.preventDefault();
                setActive({
                  id,
                  point: { x: event.clientX, y: event.clientY },
                });
              }}
            >
              <span>{`Target ${id}`}</span>
              <ActionMenu
                anchorPoint={active?.id === id ? active.point : null}
                items={[{ label: `Action ${id}` }]}
                label={`Menu ${id}`}
                onOpenChange={(next) => {
                  if (!next) {
                    setActive((current) =>
                      current?.id === id ? null : current,
                    );
                  }
                }}
                open={active?.id === id}
              />
            </div>
          ))}
        </div>
      );
    }

    render(<TwoTargets />);
    const targetA = screen.getByTestId("target-A");
    const targetB = screen.getByTestId("target-B");

    fireEvent.contextMenu(targetA, { clientX: 80, clientY: 90 });
    expect(screen.getByRole("menu", { name: "Menu A" })).toBeVisible();
    expect(document.querySelector(".app-menu-scrim")).toBeNull();

    // Right-clicking B while A is open closes A and opens B in a single step.
    fireEvent.pointerDown(targetB, { button: 2, clientX: 220, clientY: 140 });
    fireEvent.contextMenu(targetB, { clientX: 220, clientY: 140 });
    expect(screen.queryByRole("menu", { name: "Menu A" })).toBeNull();
    expect(screen.getByRole("menu", { name: "Menu B" })).toBeVisible();
  });

  it("classifies editable context-menu targets including bare contenteditable and plaintext-only while allowing xterm helper textarea", () => {
    const host = document.createElement("div");
    host.innerHTML = `
      <input id="inp" />
      <textarea id="ta"></textarea>
      <textarea id="xterm-ta" class="xterm-helper-textarea"></textarea>
      <select id="sel"></select>
      <div id="ce-bare" contenteditable><span id="ce-bare-child">a</span></div>
      <div id="ce-true" contenteditable="true"><span id="ce-island" contenteditable="false"><b id="ce-island-child">b</b></span></div>
      <div id="ce-plain" contenteditable="plaintext-only">c</div>
      <div id="plain">d</div>
    `;
    document.body.append(host);
    try {
      expect(isEditableContextMenuTarget(host.querySelector("#inp"))).toBe(
        true,
      );
      expect(isEditableContextMenuTarget(host.querySelector("#ta"))).toBe(true);
      expect(isEditableContextMenuTarget(host.querySelector("#sel"))).toBe(
        true,
      );
      expect(isEditableContextMenuTarget(host.querySelector("#xterm-ta"))).toBe(
        true,
      );
      expect(
        isEditableContextMenuTarget(host.querySelector("#xterm-ta"), {
          allowXtermHelperTextarea: true,
        }),
      ).toBe(false);
      expect(
        isEditableContextMenuTarget(host.querySelector("#ce-bare-child")),
      ).toBe(true);
      expect(
        isEditableContextMenuTarget(
          host.querySelector("#ce-bare-child")!.firstChild,
        ),
      ).toBe(true);
      expect(isEditableContextMenuTarget(host.querySelector("#ce-true"))).toBe(
        true,
      );
      expect(
        isEditableContextMenuTarget(host.querySelector("#ce-island-child")),
      ).toBe(false);
      expect(isEditableContextMenuTarget(host.querySelector("#ce-plain"))).toBe(
        true,
      );
      expect(isEditableContextMenuTarget(host.querySelector("#plain"))).toBe(
        false,
      );
    } finally {
      host.remove();
    }
  });

  it("lets modified Ctrl/Meta+Alt+ArrowLeft/ArrowRight chords bubble past submenu items and open submenus", () => {
    const windowKeys: string[] = [];
    const onWindowKeyDown = (event: KeyboardEvent) => {
      windowKeys.push(
        `${event.ctrlKey ? "Ctrl+" : ""}${event.altKey ? "Alt+" : ""}${event.key}`,
      );
    };
    window.addEventListener("keydown", onWindowKeyDown);
    try {
      render(
        <ActionMenu
          items={[
            {
              children: [{ label: "Split side by side", onSelect: vi.fn() }],
              label: "Split pane",
            },
          ]}
          label="Pane actions"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Pane actions" }));
      const splitTrigger = screen.getByRole("menuitem", { name: "Split pane" });
      splitTrigger.focus();

      // Modified chord must bubble cleanly without opening the submenu.
      fireEvent.keyDown(splitTrigger, {
        altKey: true,
        ctrlKey: true,
        key: "ArrowRight",
      });
      expect(
        screen.queryByRole("menuitem", { name: "Split side by side" }),
      ).toBeNull();
      expect(windowKeys).toContain("Ctrl+Alt+ArrowRight");

      // Unmodified ArrowRight still opens the submenu normally.
      fireEvent.keyDown(splitTrigger, { key: "ArrowRight" });
      const child = screen.getByRole("menuitem", {
        name: "Split side by side",
      });
      child.focus();

      // Modified Ctrl+Alt+ArrowLeft inside open submenu bubbles without closing submenu.
      fireEvent.keyDown(child, {
        altKey: true,
        ctrlKey: true,
        key: "ArrowLeft",
      });
      expect(
        screen.getByRole("menuitem", { name: "Split side by side" }),
      ).toBeVisible();
      expect(windowKeys).toContain("Ctrl+Alt+ArrowLeft");
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });
});
