import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FailureDiagnosticsPackageButton } from "./failure-diagnostics-package";

afterEach(() => {
  cleanup();
});

describe("FailureDiagnosticsPackageDialog", () => {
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
    // Voice Mode reads the clicked control's own marker, not its backdrop's.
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

    // Real Escape closes the dialog and stops propagation before bubble listeners.
    const bubbleSpy = vi.fn();
    document.body.addEventListener("keydown", bubbleSpy);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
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
    fireEvent.click(screen.getByTestId("failure-diagnostics-backdrop"));
    expect(
      screen.queryByTestId("failure-diagnostics-package-dialog"),
    ).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});
