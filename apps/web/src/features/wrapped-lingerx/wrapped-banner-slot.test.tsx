import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { WrappedBanner } from "./wrapped-banner-slot";

const workspace = vi.hoisted(() => ({ busy: false }));
vi.mock("../rooms/interface-mode/workspace-context", () => ({
  useInterfaceMode: () => workspace,
}));

afterEach(() => {
  workspace.busy = false;
  localStorage.clear();
});

function banner(path: string) {
  return (
    <MemoryRouter key={path} initialEntries={["/t/tenant/" + path]}>
      <Routes>
        <Route
          path="/t/:tenantId/*"
          element={<WrappedBanner now={new Date("2026-12-16T12:00:00Z")} />}
        />
      </Routes>
    </MemoryRouter>
  );
}

it("keeps the seasonal reminder in the idle Library and respects dismissal on return", async () => {
  const { rerender } = render(banner("rooms/room-1/chat"));
  expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
  workspace.busy = true;
  rerender(banner("library"));
  expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
  workspace.busy = false;
  rerender(banner("library"));
  expect(await screen.findByTestId("wrapped-gift-banner")).toBeVisible();
  rerender(banner("settings/about"));
  expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
  rerender(banner("library"));
  fireEvent.click(await screen.findByTestId("wrapped-gift-banner-dismiss"));
  rerender(banner("rooms/room-1/chat"));
  rerender(banner("library"));
  expect(screen.queryByTestId("wrapped-gift-banner")).toBeNull();
});
