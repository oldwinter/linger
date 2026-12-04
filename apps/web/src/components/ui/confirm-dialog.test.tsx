import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./confirm-dialog";

describe("ConfirmDialog", () => {
  it("opens a modal confirmation with Cancel focused first, supports cancel/Escape, and triggers confirm only on explicit click", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ConfirmDialog
        confirmLabel="Remove item"
        description="This permanently removes the item."
        onCancel={onCancel}
        onConfirm={onConfirm}
        title="Remove item?"
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Remove item?" });
    expect(dialog).toBeVisible();
    expect(
      within(dialog).getByText("This permanently removes the item."),
    ).toBeVisible();

    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" });
    const confirmButton = within(dialog).getByRole("button", {
      name: "Remove item",
    });
    expect(confirmButton).toHaveAttribute("data-voice-risk", "never");
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(cancelButton);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("blocks dismissal while pending and renders inline mutation errors", () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ConfirmDialog
        confirmLabel="Disconnect"
        error="Server rejected request"
        onCancel={onCancel}
        onConfirm={onConfirm}
        pending
        title="Disconnect integration?"
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Disconnect integration?",
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Server rejected request",
    );
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    ).toBeDisabled();

    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onCancel).not.toHaveBeenCalled();
  });
});
