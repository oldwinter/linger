import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useLocation,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import {
  useHistoryNavigationShortcuts,
  useNavigationHistory,
} from "./use-navigation-history";

function HistoryHarness() {
  const location = useLocation();
  const history = useNavigationHistory();
  useHistoryNavigationShortcuts({ ...history, enabled: true });

  return (
    <div>
      <p data-testid="path">{location.pathname}</p>
      <button
        disabled={!history.canGoBack}
        onClick={history.goBack}
        type="button"
      >
        Back
      </button>
      <button
        disabled={!history.canGoForward}
        onClick={history.goForward}
        type="button"
      >
        Forward
      </button>
      <Link to="/second">Go second</Link>
      <Link to="/third">Go third</Link>
      <input aria-label="Editor" type="text" />
    </div>
  );
}

function renderHistory(initialEntries = ["/first"]) {
  const router = createMemoryRouter(
    [
      { element: <HistoryHarness />, path: "/first" },
      { element: <HistoryHarness />, path: "/second" },
      { element: <HistoryHarness />, path: "/third" },
    ],
    { initialEntries },
  );
  render(<RouterProvider router={router} />);
  return router;
}

describe("useNavigationHistory and shortcuts", () => {
  const originalPlatform = navigator.platform;

  afterEach(() => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: originalPlatform,
    });
  });

  it("tracks back/forward availability across pushes, pops, and branch truncation", async () => {
    renderHistory(["/first"]);

    const back = screen.getByRole("button", { name: "Back" });
    const forward = screen.getByRole("button", { name: "Forward" });
    expect(screen.getByTestId("path")).toHaveTextContent("/first");
    expect(back).toBeDisabled();
    expect(forward).toBeDisabled();

    fireEvent.click(screen.getByRole("link", { name: "Go second" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/second");
    expect(back).toBeEnabled();
    expect(forward).toBeDisabled();

    fireEvent.click(back);
    expect(screen.getByTestId("path")).toHaveTextContent("/first");
    expect(back).toBeDisabled();
    expect(forward).toBeEnabled();

    fireEvent.click(forward);
    expect(screen.getByTestId("path")).toHaveTextContent("/second");
    expect(back).toBeEnabled();
    expect(forward).toBeDisabled();

    // Branching after going back clears the forward stack.
    fireEvent.click(back);
    expect(forward).toBeEnabled();
    fireEvent.click(screen.getByRole("link", { name: "Go third" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/third");
    expect(back).toBeEnabled();
    expect(forward).toBeDisabled();
  });

  it("navigates with Cmd+[ and Cmd+] on macOS while ignoring editable inputs", async () => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "MacIntel",
    });
    renderHistory(["/first"]);

    fireEvent.click(screen.getByRole("link", { name: "Go second" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/second");

    // Ignored while typing in an input.
    const input = screen.getByLabelText("Editor");
    input.focus();
    fireEvent.keyDown(input, { key: "[", metaKey: true });
    expect(screen.getByTestId("path")).toHaveTextContent("/second");

    // Fires outside editable targets.
    input.blur();
    await act(async () => {
      fireEvent.keyDown(window, { key: "[", metaKey: true });
    });
    expect(screen.getByTestId("path")).toHaveTextContent("/first");

    await act(async () => {
      fireEvent.keyDown(window, { key: "]", metaKey: true });
    });
    expect(screen.getByTestId("path")).toHaveTextContent("/second");
  });
});
