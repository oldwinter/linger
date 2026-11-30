import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { HeaderAlertNotice } from "./header-alert-notice";

describe("HeaderAlertNotice", () => {
  it("constrains its floating alert card to the viewport width and supports dismiss", () => {
    const onDismiss = vi.fn();
    render(
      <MemoryRouter>
        <HeaderAlertNotice
          action={{ label: "Open Settings", to: "/settings/computers" }}
          dismissLabel="Dismiss notice"
          onDismiss={onDismiss}
          text="Background updates paused."
        />
      </MemoryRouter>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Background updates paused." }),
    );
    const alert = screen.getByRole("alert");
    expect(alert).toBeVisible();
    expect(alert).toHaveClass("max-w-[calc(100vw-1.5rem)]");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
