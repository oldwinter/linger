// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageReactionPicker } from "./message-reaction-picker";

describe("MessageReactionPicker IME handling", () => {
  let anchor: HTMLDivElement | null = null;

  afterEach(() => {
    anchor?.remove();
    anchor = null;
  });

  it("ignores Enter and Escape during IME composition in the emoji search box", async () => {
    anchor = document.createElement("div");
    const button = document.createElement("button");
    button.setAttribute("aria-pressed", "false");
    anchor.append(button);
    document.body.append(anchor);

    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <MessageReactionPicker
        anchor={anchor}
        isSelected={() => false}
        onClose={onClose}
        onSelect={onSelect}
        reacted={new Set()}
      />,
    );

    const quick = await screen.findByRole("dialog", { name: "Add reaction" });
    fireEvent.click(
      await within(quick).findByRole("button", { name: "Search all emoji" }),
    );

    const search = screen.getByRole("combobox", { name: "Search emoji" });
    await screen.findByRole("group", { name: "Recommended" });

    fireEvent.change(search, { target: { value: "party popper" } });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    fireEvent.keyDown(search, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Add reaction" }),
    ).toBeInTheDocument();

    // Real Enter selects the active emoji after IME composition finishes.
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("tada");
    expect(onClose).toHaveBeenCalledOnce();
  });
});
