import { StrictMode, type ComponentProps, type ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppLogo } from "@/features/apps/app-logo";
import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  ConnectedAppIcon,
  setConnectedAppLogoLoaderForTest,
} from "./cards/connected-app-identity";
import {
  MessageMarkdown,
  setChatLinkContextMenuLoaderForTest,
} from "./chat/message-markdown";
import {
  RoomNoticeRow,
  setDividerNoticeLoaderForTest,
} from "./chat/room-notice-row";
import {
  MessageReadAloudSlot,
  setReadAloudBarLoaderForTest,
} from "./read-aloud-lingerx/read-aloud-slot";
import {
  beginReadAloudSession,
  getReadAloudSnapshot,
  resetReadAloudStoreForTest,
} from "./read-aloud-lingerx/read-aloud-store";
import {
  createDeferredComponentLoader,
  createSingleActiveMenuCoordinator,
  useDeferredComponent,
  useDeferredMenuGuards,
} from "./room-lazy-boundary";

function deferredPromise<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeNoticeMessage(
  notice: NonNullable<TeamHubMessage["notice"]>,
  rawMessage = "Fallback notice text",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Nova",
      id: "actor-nova",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-26T08:00:00Z",
    id: "msg-notice-1",
    message_kind: "room_notice",
    notice,
    raw_message: rawMessage,
    room_id: "room-1",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
  };
}

afterEach(() => {
  cleanup();
  setDividerNoticeLoaderForTest(null);
  setConnectedAppLogoLoaderForTest(null);
  setReadAloudBarLoaderForTest(null);
  setChatLinkContextMenuLoaderForTest(null);
  resetReadAloudStoreForTest();
  clearToasts();
  vi.restoreAllMocks();
});

describe("room-lazy-boundary", () => {
  it("deduplicates concurrent loads under StrictMode, handles unmount while pending, and recovers after transient failure", async () => {
    const firstAttempt = deferredPromise<ComponentType<{ label: string }>>();
    const loaderSpy = vi
      .fn<() => Promise<ComponentType<{ label: string }>>>()
      .mockReturnValueOnce(firstAttempt.promise)
      .mockRejectedValueOnce(new Error("offline chunk"))
      .mockResolvedValueOnce(({ label }) => (
        <span data-testid="loaded-surface">{label}</span>
      ));

    const loader = createDeferredComponentLoader(loaderSpy);

    function Harness({
      label,
      onError,
    }: {
      label: string;
      onError?: () => void;
    }) {
      const { Component, failed } = useDeferredComponent(loader, {
        onLoadError: onError,
        retryOnOnline: true,
      });
      if (failed) return <span data-testid="fallback-surface">fallback</span>;
      if (!Component) return null;
      return <Component label={label} />;
    }

    // StrictMode double-mount must only invoke the dynamic loader once.
    const first = render(
      <StrictMode>
        <Harness label="pending" />
      </StrictMode>,
    );
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    // Unmount while still pending; late rejection must not throw or set state.
    first.unmount();
    await act(async () => {
      firstAttempt.reject(new Error("aborted while unmounted"));
      await Promise.resolve();
    });

    // Next mount fails cleanly to fallback without poisoning future retries.
    const onError = vi.fn();
    render(<Harness label="recovered" onError={onError} />);
    expect(await screen.findByTestId("fallback-surface")).toBeVisible();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(loaderSpy).toHaveBeenCalledTimes(2);

    // Online recovery loads the chunk cleanly and caches it.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(await screen.findByTestId("loaded-surface")).toHaveTextContent(
      "recovered",
    );
    expect(loaderSpy).toHaveBeenCalledTimes(3);
  });

  it("resolves all concurrent mounts across a render-to-effect race, stops returning stale Component when disabled, and unbinds the online listener after load", async () => {
    const pending = deferredPromise<ComponentType<{ id: string }>>();
    const loaderSpy = vi
      .fn<() => Promise<ComponentType<{ id: string }>>>()
      .mockReturnValue(pending.promise);
    const loader = createDeferredComponentLoader(loaderSpy);

    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    function Row({ enabled = true, id }: { enabled?: boolean; id: string }) {
      const { Component } = useDeferredComponent(loader, {
        enabled,
        retryOnOnline: true,
      });
      return Component ? (
        <Component id={id} />
      ) : (
        <span data-testid={`empty-${id}`} />
      );
    }

    // Pre-start the shared in-flight load so it can resolve right between
    // render and passive effects of concurrent sibling mounts.
    const inFlight = loader.load();
    const view = render(
      <>
        <Row id="a" />
        <Row id="b" />
      </>,
    );
    expect(loaderSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(({ id }) => (
        <span data-testid={`ready-${id}`}>{id}</span>
      ));
      await inFlight;
    });

    expect(await screen.findByTestId("ready-a")).toHaveTextContent("a");
    expect(await screen.findByTestId("ready-b")).toHaveTextContent("b");

    // Verify all "online" listeners registered during loading were removed once loaded.
    const addedOnline = addSpy.mock.calls.filter(([type]) => type === "online");
    const removedOnline = removeSpy.mock.calls.filter(
      ([type]) => type === "online",
    );
    expect(addedOnline.length).toBeGreaterThan(0);
    expect(removedOnline.length).toBe(addedOnline.length);

    // Transitioning enabled from true -> false must stop returning stale Component.
    view.rerender(
      <>
        <Row enabled={false} id="a" />
        <Row enabled id="b" />
      </>,
    );
    expect(screen.queryByTestId("ready-a")).toBeNull();
    expect(screen.getByTestId("empty-a")).toBeInTheDocument();
    expect(screen.getByTestId("ready-b")).toHaveTextContent("b");
  });

  it("does not load divider notice chunk for standard notices, and falls back to localized hairline notice on chunk failure", async () => {
    const loaderSpy = vi.fn(async () => {
      throw new Error("chunk unavailable");
    });
    setDividerNoticeLoaderForTest(loaderSpy);

    const queryClient = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <RoomNoticeRow
          message={makeNoticeMessage(
            {
              member: {
                display_name: "Mia",
                id: "actor-mia",
                kind: "human",
                tenant_id: "tenant-1",
              },
              type: "member_added",
            },
            "Nova added Mia",
          )}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(loaderSpy).not.toHaveBeenCalled();

    rerender(
      <QueryClientProvider client={queryClient}>
        <RoomNoticeRow
          message={makeNoticeMessage(
            {
              runtime_type: "codex",
              trigger: "auto",
              type: "context_compacted",
            },
            "Raw server compaction text",
          )}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("note")).toHaveAttribute(
        "data-divider-state",
        "fallback",
      );
    });
    const fallbackRow = screen.getByRole("note");
    expect(loaderSpy).toHaveBeenCalledTimes(1);
    expect(fallbackRow).toHaveAttribute(
      "data-notice-type",
      "context_compacted",
    );
    expect(fallbackRow).toHaveTextContent("Context compacted");
    expect(fallbackRow).not.toHaveTextContent("Raw server compaction text");
  });

  it("does not load ChatLinkContextMenu until right-click and closes cleanly if the chunk fails", async () => {
    const loaderSpy = vi.fn(async () => {
      throw new Error("context menu chunk failed");
    });
    setChatLinkContextMenuLoaderForTest(loaderSpy);

    render(
      <MessageMarkdown
        authorKind="agent"
        body="[Docs](https://example.com/docs)"
        onOpenUrl={vi.fn()}
      />,
    );

    expect(loaderSpy).not.toHaveBeenCalled();
    fireEvent.contextMenu(screen.getByRole("link", { name: "Docs" }), {
      clientX: 100,
      clientY: 120,
    });
    await waitFor(() => expect(loaderSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not load ReadAloudBar while idle and stops playback with toast if the bar chunk fails", async () => {
    const loaderSpy = vi.fn(async () => {
      throw new Error("read-aloud bar chunk failed");
    });
    setReadAloudBarLoaderForTest(loaderSpy);

    render(<MessageReadAloudSlot messageId="msg-lazy-1" />);
    expect(loaderSpy).not.toHaveBeenCalled();

    act(() => {
      beginReadAloudSession({
        messageId: "msg-lazy-1",
        previewText: "Hello",
        roomId: "room-1",
        tenantId: "tenant-1",
      });
    });

    await waitFor(() => expect(loaderSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getReadAloudSnapshot().status).toBe("idle"));
    expect(getToastsSnapshot()).toHaveLength(1);
  });

  it("renders sized loading placeholder and accessible monogram fallback for ConnectedAppIcon on failure, and resets error boundary on appKey change", async () => {
    const pending =
      deferredPromise<ComponentType<ComponentProps<typeof AppLogo>>>();
    const loaderSpy = vi
      .fn<() => Promise<ComponentType<ComponentProps<typeof AppLogo>>>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(({ appKey, name }) => {
        if (appKey === "broken") throw new Error("boom");
        return <span data-testid="recovered-logo">{name}</span>;
      });
    setConnectedAppLogoLoaderForTest(loaderSpy);

    const view = render(
      <ConnectedAppIcon
        appKey="composio"
        className="object-contain"
        size={16}
      />,
    );
    expect(loaderSpy).toHaveBeenCalledTimes(1);
    const loadingPlaceholder = view.container.querySelector(
      '[data-logo-fallback="loading"]',
    );
    expect(loadingPlaceholder).not.toBeNull();
    expect(loadingPlaceholder).toHaveClass("inline-flex", "shrink-0", "size-4");
    expect(loadingPlaceholder).toHaveAttribute("aria-hidden", "true");

    // Reject while mounted: must render accessible monogram fallback with aligned size classes.
    await act(async () => {
      pending.reject(new Error("logo chunk failed"));
      await Promise.resolve();
    });

    const fallback = await screen.findByRole("img", { name: "Composio icon" });
    expect(fallback).toHaveAttribute("data-logo-fallback", "fallback");
    expect(fallback).toHaveClass("inline-flex", "shrink-0", "size-4");
    expect(fallback).toHaveTextContent("C");

    // Online recovery loads the component; runtime render error on "broken"
    // falls back and resets cleanly when switching appKey to "notion".
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    view.rerender(<ConnectedAppIcon appKey="broken" size={16} />);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() =>
      expect(screen.getByRole("img", { name: /icon$/ })).toHaveAttribute(
        "data-logo-fallback",
        "fallback",
      ),
    );
    view.rerender(<ConnectedAppIcon appKey="notion" size={16} />);
    expect(await screen.findByTestId("recovered-logo")).toHaveTextContent(
      "Notion",
    );
    consoleErrorSpy.mockRestore();
  });

  it("ignores IME composition keydown events and restores focus with preventScroll on Escape in useDeferredMenuGuards", () => {
    const coordinator = createSingleActiveMenuCoordinator();
    const onClose = vi.fn();
    const anchor = document.createElement("a");
    anchor.href = "https://example.com";
    document.body.append(anchor);
    const focusSpy = vi.spyOn(anchor, "focus");

    function MenuGuardHarness() {
      useDeferredMenuGuards({ anchor, coordinator, loaded: false, onClose });
      return null;
    }

    const view = render(<MenuGuardHarness />);
    fireEvent.keyDown(window, { isComposing: true, key: "Escape" });
    fireEvent.keyDown(window, { key: "Process", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    view.unmount();
    anchor.remove();
  });
});
