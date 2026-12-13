import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { modeKey } from "./interface-mode/discovery";
import { RoomShell } from "./room-shell";

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderTrayShell() {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId",
        element: <RoomShell />,
        children: [{ path: "*", element: <p>Shell content</p> }],
      },
    ],
    { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Suspense fallback={<p>Loading</p>}>
          <RouterProvider router={router} />
        </Suspense>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  await screen.findByRole(
    "button",
    { name: "Open Room navigation" },
    { timeout: 10_000 },
  );
  return { identity: runtime.seed.identity, router };
}

describe("RoomShell desktop tray bridges", () => {
  it("handles Desktop tray deep links for network activity, pinned cards, and empty terminal workspace", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    const terminalSpy = vi.fn();
    window.addEventListener("linger:open-terminal", terminalSpy);
    try {
      const { router } = await renderTrayShell();

      act(() => navListener?.("/settings/network"));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/settings/system",
        );
        expect(router.state.location.search).toBe("?tab=network");
      });

      act(() => navListener?.("/library/pinned-cards"));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/library/pinned-cards",
        ),
      );

      act(() => navListener?.("/__terminals"));
      expect(terminalSpy).toHaveBeenCalledOnce();
      const event = terminalSpy.mock.calls[0]![0] as CustomEvent;
      expect(event.detail).toBeNull();
    } finally {
      window.removeEventListener("linger:open-terminal", terminalSpy);
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("synchronizes Simple/Expert interface mode bidirectionally with the Desktop tray without leaking across accounts", async () => {
    const report = vi.fn(async () => {});
    let setListener: ((mode: "simple" | "expert") => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      interfaceMode: {
        report,
        onSet: (cb: (mode: "simple" | "expert") => void) => {
          setListener = cb;
          return () => {
            setListener = undefined;
          };
        },
      },
    };
    let accountKey = "";
    try {
      const { identity } = await renderTrayShell();
      accountKey = modeKey(identity.account.id);
      const otherAccountKey = modeKey("account-other");
      localStorage.setItem(
        otherAccountKey,
        JSON.stringify({ mode: "simple", days: [], actions: {} }),
      );
      try {
        await waitFor(() => expect(report).toHaveBeenCalledWith("simple"));

        act(() => setListener?.("expert"));
        await waitFor(() => expect(report).toHaveBeenLastCalledWith("expert"));
        expect(JSON.parse(localStorage.getItem(accountKey)!).mode).toBe(
          "expert",
        );
        expect(JSON.parse(localStorage.getItem(otherAccountKey)!).mode).toBe(
          "simple",
        );

        act(() => setListener?.("simple"));
        await waitFor(() => expect(report).toHaveBeenLastCalledWith("simple"));
        expect(JSON.parse(localStorage.getItem(accountKey)!).mode).toBe(
          "simple",
        );

        cleanup();
        expect(report).toHaveBeenLastCalledWith(null);
      } finally {
        localStorage.removeItem(otherAccountKey);
      }
    } finally {
      if (accountKey) localStorage.removeItem(accountKey);
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});
