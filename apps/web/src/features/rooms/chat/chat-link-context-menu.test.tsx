// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatLinkContextMenu,
  computeContextMenuPosition,
} from "./chat-link-context-menu";

const writeClipboardText = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/clipboard", () => ({
  writeClipboardText: (value: string) => writeClipboardText(value),
}));

const showToast = vi.fn();
vi.mock("@/components/ui/toast-store", () => ({
  showToast: (input: unknown) => showToast(input),
}));

const isDesktopShell = vi.fn(() => false);
vi.mock("@/app/desktop-shell", () => ({
  isDesktopShell: () => isDesktopShell(),
}));

afterEach(() => {
  cleanup();
  writeClipboardText.mockClear();
  showToast.mockClear();
  isDesktopShell.mockReturnValue(false);
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("computeContextMenuPosition", () => {
  it("clamps and flips when opening near the right and bottom viewport edges", () => {
    const pos = computeContextMenuPosition(
      { x: 980, y: 690 },
      { width: 220, height: 140 },
      { width: 1000, height: 700 },
    );
    expect(pos).toEqual({ left: 760, side: "top", top: 550 });
  });

  it("keeps margin on tiny viewports", () => {
    const pos = computeContextMenuPosition(
      { x: 4, y: 4 },
      { width: 240, height: 140 },
      { width: 200, height: 120 },
    );
    expect(pos.left).toBe(8);
    expect(pos.top).toBe(8);
  });
});

describe("ChatLinkContextMenu", () => {
  it("shows system browser label on Desktop and delegates click to openExternal", () => {
    isDesktopShell.mockReturnValue(true);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    (window as { lingerDesktop?: unknown }).lingerDesktop = { openExternal };
    const onClose = vi.fn();
    const onOpenPreview = vi.fn();

    render(
      <ChatLinkContextMenu
        anchor={null}
        canPreview
        onClose={onClose}
        onOpenPreview={onOpenPreview}
        portalContainer={document.body}
        url="https://github.com/oldwinter/linger/actions/runs/47676307358"
        x={100}
        y={100}
      />,
    );

    const openBtn = screen.getByRole("menuitem", {
      name: "Open in system browser",
    });
    expect(
      screen.getByRole("menuitem", { name: "Open in built-in preview" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();

    fireEvent.click(openBtn);
    expect(onClose).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith(
      "https://github.com/oldwinter/linger/actions/runs/47676307358",
    );
    expect(onOpenPreview).not.toHaveBeenCalled();
  });

  it("hides built-in preview when not previewable and supports copy link + Escape focus restore", async () => {
    const anchor = document.createElement("a");
    anchor.href = "https://example.com";
    anchor.textContent = "example";
    document.body.append(anchor);
    const onClose = vi.fn();

    const { rerender } = render(
      <ChatLinkContextMenu
        anchor={anchor}
        canPreview={false}
        onClose={onClose}
        onOpenPreview={vi.fn()}
        portalContainer={document.body}
        url="http://localhost:3000/"
        x={40}
        y={60}
      />,
    );

    expect(
      screen.getByRole("menuitem", { name: "Open in new tab" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: "Open in built-in preview" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
    expect(writeClipboardText).toHaveBeenCalledWith("http://localhost:3000/");
    expect(onClose).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(showToast).toHaveBeenCalledOnce();
    });

    onClose.mockClear();
    rerender(
      <ChatLinkContextMenu
        anchor={anchor}
        canPreview
        onClose={onClose}
        onOpenPreview={vi.fn()}
        portalContainer={document.body}
        url="https://example.com/"
        x={40}
        y={60}
      />,
    );
    const menu = screen.getByRole("menu", { name: "Link actions" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Open in built-in preview" }),
    );
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(anchor);
    anchor.remove();
  });
});
