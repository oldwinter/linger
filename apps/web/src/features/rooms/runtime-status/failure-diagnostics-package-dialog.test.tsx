import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FailureDiagnosticsPackageButton } from "./failure-diagnostics-package";

afterEach(() => {
  cleanup();
});

describe("FailureDiagnosticsPackageDialog", () => {
  function button() {
    return (
      <FailureDiagnosticsPackageButton
        metadata={{ runId: "sample" }}
        records={[]}
      />
    );
  }

  it("enters the modal, preserves focus across updates and restores the opener", async () => {
    // As in ModalDialog tests, emulate browser focus entry missing in jsdom.
    const original = HTMLDialogElement.prototype.showModal;
    const show = vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
      this.querySelector("button")?.focus();
    });
    HTMLDialogElement.prototype.showModal = show;
    try {
      const { rerender } = render(button());
      const opener = screen.getByTestId("open-failure-diagnostics-package");
      opener.focus();
      fireEvent.click(opener);
      const dialog = screen.getByRole("dialog");
      const close = dialog.querySelector("header button")!;
      expect(close).toHaveFocus();
      const exportButton = screen.getByTestId("export-failure-diagnostics");
      fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
      expect(exportButton).toHaveFocus();
      rerender(button());
      expect(show).toHaveBeenCalledTimes(1);
      expect(exportButton).toHaveFocus();
      fireEvent.keyDown(exportButton, { key: "Tab" });
      expect(close).toHaveFocus();
      fireEvent.click(close);
      await waitFor(() => expect(opener).toHaveFocus());
    } finally {
      HTMLDialogElement.prototype.showModal = original;
    }
  });

  it.each(["altKey", "ctrlKey", "metaKey"])(
    "leaves %s with Tab or Shift+Tab to the host at both focus boundaries",
    (modifier) => {
      render(button());
      fireEvent.click(screen.getByTestId("open-failure-diagnostics-package"));
      const close = screen
        .getByRole("dialog")
        .querySelector<HTMLButtonElement>("header button")!;
      const last = screen.getByTestId("export-failure-diagnostics");
      for (const target of [close, last]) {
        target.focus();
        expect(
          fireEvent.keyDown(target, {
            key: "Tab",
            shiftKey: target === close,
            [modifier]: true,
          }),
        ).toBe(true);
        expect(target).toHaveFocus();
      }
    },
  );

  it.each(["composition", "229", "handled", "upper dialog"])(
    "leaves Escape to %s",
    (owner) => {
      render(button());
      fireEvent.click(screen.getByTestId("open-failure-diagnostics-package"));
      const dialog = screen.getByRole("dialog");
      const upper = document.createElement("dialog");
      if (owner === "upper dialog") {
        document.body.append(upper);
        upper.open = true;
      }
      const bubbleSpy = vi.fn();
      document.body.addEventListener("keydown", bubbleSpy);
      try {
        const escape = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          isComposing: owner === "composition",
          keyCode: owner === "229" ? 229 : 27,
        });
        if (owner === "handled") escape.preventDefault();
        fireEvent(
          upper.open ? upper : screen.getByTestId("export-failure-diagnostics"),
          escape,
        );
        expect(dialog).toBeInTheDocument();
        expect(escape.defaultPrevented).toBe(owner === "handled");
        expect(bubbleSpy).toHaveBeenCalledWith(escape);
      } finally {
        document.body.removeEventListener("keydown", bubbleSpy);
        upper.remove();
      }
    },
  );

  it("renders into document.body via portal and closes on Escape or backdrop click", () => {
    const { container } = render(
      <div data-testid="clipped-panel">
        <FailureDiagnosticsPackageButton
          metadata={{
            agentDisplayName: "Another Me",
            failure: {
              code: "execution_failed",
              detail: "Bearer secret-token-123",
            },
            roomId: "room-1",
            runId: "run-1",
          }}
          records={[]}
        />
      </div>,
    );

    fireEvent.click(screen.getByTestId("open-failure-diagnostics-package"));
    const dialog = screen.getByTestId("failure-diagnostics-package-dialog");
    expect(dialog.closest('[data-testid="clipped-panel"]')).toBeNull();
    expect(document.body.contains(dialog)).toBe(true);
    expect(dialog.querySelectorAll("[data-voice-close]")).toHaveLength(2);
    expect(
      screen.getByTestId("export-failure-diagnostics").dataset.voiceRisk,
    ).toBe("never");

    // Clicking inside the dialog keeps it open.
    fireEvent.click(dialog);
    expect(
      screen.getByTestId("failure-diagnostics-package-dialog"),
    ).toBeTruthy();

    // IME composing Escape is ignored.
    fireEvent.keyDown(document.body, {
      isComposing: true,
      key: "Escape",
    });
    expect(
      screen.getByTestId("failure-diagnostics-package-dialog"),
    ).toBeTruthy();

    // Escape stays inside the modal. jsdom needs the browser's native
    // cancel event to be dispatched explicitly.
    const bubbleSpy = vi.fn();
    document.body.addEventListener("keydown", bubbleSpy);
    try {
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
      fireEvent(
        screen.getByRole("dialog"),
        new Event("cancel", { cancelable: true }),
      );
    } finally {
      document.body.removeEventListener("keydown", bubbleSpy);
    }
    expect(
      screen.queryByTestId("failure-diagnostics-package-dialog"),
    ).toBeNull();
    expect(bubbleSpy).not.toHaveBeenCalled();

    // Reopen and close via backdrop click.
    fireEvent.click(screen.getByTestId("open-failure-diagnostics-package"));
    expect(
      screen.getByTestId("failure-diagnostics-package-dialog"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("dialog"));
    expect(
      screen.queryByTestId("failure-diagnostics-package-dialog"),
    ).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
