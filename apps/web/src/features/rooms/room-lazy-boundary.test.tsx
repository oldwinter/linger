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
  useDeferredComponent,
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

  it("does not load divider notice chunk for standard notices, and falls back to plain notice text on chunk failure", async () => {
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
            "Context compacted fallback",
          )}
          onOpenProfile={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const fallbackRow = await screen.findByRole("note");
    expect(loaderSpy).toHaveBeenCalledTimes(1);
    expect(fallbackRow).toHaveAttribute(
      "data-notice-type",
      "context_compacted",
    );
    expect(fallbackRow).toHaveTextContent("Context compacted fallback");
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
    expect(getToastsSnapshot().length).toBeGreaterThanOrEqual(1);
  });

  it("preserves fixed-size placeholder for ConnectedAppIcon while loading and degrades cleanly on failure", async () => {
    const pending =
      deferredPromise<ComponentType<ComponentProps<typeof AppLogo>>>();
    const loaderSpy = vi.fn(() => pending.promise);
    setConnectedAppLogoLoaderForTest(loaderSpy);

    const { container, unmount } = render(
      <ConnectedAppIcon appKey="composio" className="size-4" size={16} />,
    );
    expect(loaderSpy).toHaveBeenCalledTimes(1);
    const placeholder = container.querySelector('span[aria-hidden="true"]');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.getAttribute("style")).toContain("width: 16px");
    expect(placeholder?.getAttribute("style")).toContain("height: 16px");

    unmount();
    await act(async () => {
      pending.reject(new Error("unmounted"));
      await Promise.resolve();
    });
  });
});
