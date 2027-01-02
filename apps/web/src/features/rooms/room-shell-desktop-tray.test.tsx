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

  it("retains pending preferredInterfaceMode across early unmount before IPC resolves and only acknowledges once applied (P2-4)", async () => {
    let pending: "simple" | "expert" | null = "expert";
    let resolveFirstPeek!: (value: "simple" | "expert" | null) => void;
    let peekCalls = 0;
    const report = vi.fn(async () => {});
    const ackPending = vi.fn(async (mode: "simple" | "expert") => {
      if (pending === mode) pending = null;
    });
    const peekPending = vi.fn(() => {
      peekCalls += 1;
      if (peekCalls === 1) {
        return new Promise<"simple" | "expert" | null>((resolve) => {
          resolveFirstPeek = resolve;
        });
      }
      return Promise.resolve(pending);
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      interfaceMode: {
        report,
        onSet: () => () => {},
        peekPending,
        ackPending,
      },
    };
    let accountKey = "";
    try {
      // First mount: unmount BEFORE peekPending resolves -> must NOT ack or lose pending!
      const first = await renderTrayShell();
      accountKey = modeKey(first.identity.account.id);
      await waitFor(() => expect(peekPending).toHaveBeenCalledTimes(1));
      cleanup();
      resolveFirstPeek("expert");
      await Promise.resolve();
      expect(ackPending).not.toHaveBeenCalled();
      expect(pending).toBe("expert");

      // Second mount: receives "expert", applies it, and acknowledges it.
      await renderTrayShell();
      await waitFor(() => expect(ackPending).toHaveBeenCalledWith("expert"));
      expect(pending).toBeNull();
      expect(JSON.parse(localStorage.getItem(accountKey)!).mode).toBe("expert");
    } finally {
      cleanup();
      if (accountKey) localStorage.removeItem(accountKey);
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("survives synchronous throws, non-function unsubscribes, and invalid mode payloads on desktopInterfaceMode", async () => {
    let setListener: ((mode: unknown) => void) | undefined;
    const report = vi.fn(() => {
      throw new Error("interfaceMode.report sync boom");
    });
    const peekPending = vi.fn(() => {
      throw new Error("interfaceMode.peekPending sync boom");
    });
    const ackPending = vi.fn(() => {
      throw new Error("interfaceMode.ackPending sync boom");
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      interfaceMode: {
        report,
        onSet: (cb: (mode: unknown) => void) => {
          setListener = cb;
          return {} as unknown as () => void;
        },
        peekPending,
        ackPending,
      },
    };
    let accountKey = "";
    try {
      const { identity } = await renderTrayShell();
      accountKey = modeKey(identity.account.id);
      await waitFor(() => expect(report).toHaveBeenCalled());

      // Invalid payload is ignored without crashing or corrupting stored mode.
      act(() => setListener?.("invalid-mode"));
      act(() => setListener?.(null));
      expect(JSON.parse(localStorage.getItem(accountKey)!).mode).toBe("simple");

      // Valid mode applies cleanly even when ackPending throws synchronously.
      act(() => setListener?.("expert"));
      await waitFor(() =>
        expect(JSON.parse(localStorage.getItem(accountKey)!).mode).toBe(
          "expert",
        ),
      );
      expect(() => cleanup()).not.toThrow();
    } finally {
      cleanup();
      if (accountKey) localStorage.removeItem(accountKey);
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});
