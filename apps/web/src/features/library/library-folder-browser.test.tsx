import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { NewFolderDialog, RenameFolderDialog } from "./library-folder-browser";

describe("Library folder dialogs IME guards", () => {
  it("prevents Enter from submitting NewFolderDialog while IME composition is active", () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(
      <NewFolderDialog
        defaultName="Untitled"
        onCancel={vi.fn()}
        onCreate={onCreate}
      />,
    );

    const input = screen.getByLabelText("Folder name");
    const composingByKeyCode = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      keyCode: 229,
    });
    fireEvent(input, composingByKeyCode);
    expect(composingByKeyCode.defaultPrevented).toBe(true);

    const composingNative = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
    });
    fireEvent(input, composingNative);
    expect(composingNative.defaultPrevented).toBe(true);
    expect(onCreate).not.toHaveBeenCalled();

    // Non-composing Enter is not blocked.
    const plainEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    fireEvent(input, plainEnter);
    expect(plainEnter.defaultPrevented).toBe(false);
  });

  it("prevents Enter from submitting RenameFolderDialog while IME composition is active", () => {
    const onSubmit = vi.fn();
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);
    try {
      render(
        <RenameFolderDialog
          error={null}
          name="Notes"
          onCancel={vi.fn()}
          onChange={vi.fn()}
          onSubmit={onSubmit}
        />,
      );

      const input = screen.getByLabelText("Folder name");
      const composingByKeyCode = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
        keyCode: 229,
      });
      fireEvent(input, composingByKeyCode);
      expect(composingByKeyCode.defaultPrevented).toBe(true);
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();

      // Plain form submit works normally.
      fireEvent.submit(input.closest("form")!);
      expect(onSubmit).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
    }
  });
});
