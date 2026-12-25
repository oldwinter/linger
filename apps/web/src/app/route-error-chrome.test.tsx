import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubTransportError } from "@/features/teamhub/teamhub-client";

const navigateMock = vi.fn();

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    NavLink: ({ children }: { children?: unknown }) => <>{children}</>,
    useLocation: () => ({ key: "loc-1", pathname: "/t/tenant-1/rooms" }),
    useNavigate: () => navigateMock,
    useParams: () => ({ tenantId: "tenant-1" }),
    useRouteError: () => new TeamHubTransportError(),
  };
});

import { FullPageRouteErrorSurface } from "./route-error-surfaces";
import { UnreachableSurface } from "./unreachable-surface";

describe("Route error desktop chrome and mobile toast wrapping", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("wraps UnreachableSurface status toasts on narrow viewports instead of clipping with whitespace-nowrap", () => {
    render(
      <UnreachableSurface
        attempts={3}
        autoRetryEnabled={false}
        countdownSeconds={0}
        diagnosticsOpen={false}
        endpoint="http://127.0.0.1:3000"
        errorCode="TEAMHUB_UNAVAILABLE"
        onCloseDiagnostics={vi.fn()}
        onCopyDiagnostics={vi.fn()}
        onOpenApp={vi.fn()}
        onOpenDiagnostics={vi.fn()}
        onRetry={vi.fn()}
        onTogglePause={vi.fn()}
        paused={false}
        shakeNonce={0}
        toastMessage="Could not copy diagnostics automatically on this narrow mobile browser."
        visualState="unreachable"
      />,
    );

    const toast = screen.getByRole("status");
    expect(toast.className).not.toContain("whitespace-nowrap");
    expect(toast.className).toContain("max-w-[calc(100%-2rem)]");
  });

  it("renders desktop drag chrome and traffic-light clearance hooks on FullPageRouteErrorView", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    render(<FullPageRouteErrorSurface />);
    expect(
      await screen.findByTestId("route-error-desktop-drag-bar"),
    ).toBeInTheDocument();
    expect(
      document.querySelector(".app-primary-navigation-drag-cap"),
    ).not.toBeNull();
    expect(document.querySelector(".route-error-mobile-header")).not.toBeNull();
  });
});
