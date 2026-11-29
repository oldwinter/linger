import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { translate } from "@/i18n/language";

import { libraryMessages as m } from "./library.messages";
import { MoveFolderPickerDialog } from "./move-folder-picker-dialog";

describe("MoveFolderPickerDialog controls", () => {
  it("sizes the folder search clear control at 32px and uses app surface tokens", () => {
    render(
      <MoveFolderPickerDialog
        folders={[{ id: "folder-archive", name: "Archive" }]}
        label="Alpha plan.md"
        onCancel={vi.fn()}
        onMove={vi.fn()}
        rootLabel="My pages"
      />,
    );

    const list = screen.getByRole("tree", {
      name: translate(m.moveDestinationFolders),
    });
    expect(list.parentElement).toHaveClass(
      "bg-app-surface",
      "border-app-border",
    );
    expect(list.parentElement).not.toHaveClass("bg-card");

    const search = screen.getByRole("searchbox", {
      name: translate(m.searchFolders),
    });
    fireEvent.change(search, { target: { value: "Arch" } });
    const clear = screen.getByRole("button", {
      name: translate(m.clearFolderSearch),
    });
    expect(clear).toHaveClass(
      "size-8",
      "focus-visible:ring-2",
      "focus-visible:ring-app-focus",
    );
    expect(clear).not.toHaveClass("size-7");
  });
});
