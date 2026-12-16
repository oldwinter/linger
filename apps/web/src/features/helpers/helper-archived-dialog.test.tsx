import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { HelperArchivedDialog } from "./helper-archived-dialog";

function renderDialog() {
  render(
    <MemoryRouter>
      <HelperArchivedDialog
        items={[{ canRestore: true, name: "Scout", roomId: "room-1" }]}
        onClose={vi.fn()}
        tenantId="tenant-1"
      />
    </MemoryRouter>,
  );
  return screen.getByRole("searchbox", { name: "Find helper" });
}

describe("HelperArchivedDialog", () => {
  it("offers an inline clear for any input and returns focus to search", () => {
    const input = renderDialog();
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("Scout")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
    const clear = screen.getByRole("button", { name: "Clear search" });
    clear.focus();
    fireEvent.click(clear);
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(clear).not.toBeInTheDocument();
  });

  it("restores the list from the no-match card in one click", () => {
    const input = renderDialog();
    fireEvent.change(input, { target: { value: "zzz-no-match" } });
    expect(screen.queryByText("Scout")).toBeNull();
    const reset = screen.getByRole("button", { name: "Clear filter" });
    reset.focus();
    fireEvent.click(reset);
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getByText("Scout")).toBeVisible();
    expect(reset).not.toBeInTheDocument();
  });
});
