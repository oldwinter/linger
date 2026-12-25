import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopPinnedCardState,
  DesktopPinnedCardsApi,
} from "@/app/desktop-shell";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { MessageHtmlFragment } from "@/features/rooms/chat/message-html-fragment";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  MAX_PINNED_WIDGET_HTML_BYTES,
  normalizePinnedWidgetTitle,
  type PinnedWidget,
} from "./pinned-widgets-api";
import { PinnedWidgetsPage } from "./pinned-widgets-page";
import { pinnedWidgetsMessages } from "./pinned-widgets.messages";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function makeWidget(overrides: Partial<PinnedWidget> = {}): PinnedWidget {
  return {
    id: "pw_1",
    tenant_id: "tenant-1",
    owner_actor_id: "actor-1",
    source_room_id: "room-alpha",
    source_message_id: "msg-42",
    title: "Sprint launch tracker",
    html_fragment: "<div><strong>4 / 5</strong> shipped</div>",
    summary_json: {
      headline: "4 of 5 milestones shipped",
      metrics: [
        { label: "CI", value: "23/23", tone: "positive" },
        { label: "Open PRs", value: "2", tone: "warning" },
      ],
    },
    size_preset: "medium",
    desktop_pinned: false,
    created_at: "2026-12-07T10:00:00Z",
    updated_at: "2026-12-07T12:30:00Z",
    ...overrides,
  };
}

function installDesktopPinnedCardsMock(initialState: DesktopPinnedCardState) {
  let state = initialState;
  const listeners = new Set<(next: DesktopPinnedCardState) => void>();
  const emit = (next: DesktopPinnedCardState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };

  const api: DesktopPinnedCardsApi = {
    list: vi.fn(async () => state),
    open: vi.fn(async (req) => {
      const nextItems = req.replaceWidgetId
        ? state.items.filter((item) => item.widgetId !== req.replaceWidgetId)
        : [...state.items];
      const existingIndex = nextItems.findIndex(
        (item) => item.widgetId === req.widgetId,
      );
      if (existingIndex === -1 && nextItems.length >= state.maxWindows) {
        return {
          ok: false as const,
          code: "PINNED_CARD_LIMIT_REACHED" as const,
          message: "At most 3 windows",
          maxWindows: state.maxWindows,
          activeIds: nextItems.map((item) => item.widgetId),
        };
      }
      const card = {
        widgetId: req.widgetId,
        sourceRoomId: req.sourceRoomId,
        sourceMessageId: req.sourceMessageId,
        title: req.title,
        sizePreset: req.sizePreset ?? "medium",
        opacity: req.opacity ?? 1,
        alwaysOnTop: req.alwaysOnTop ?? true,
      };
      if (existingIndex >= 0) nextItems[existingIndex] = card;
      else nextItems.push(card);
      emit({ maxWindows: state.maxWindows, items: nextItems });
      return { ok: true as const, card, activeCount: nextItems.length };
    }),
    update: vi.fn(async (widgetId, patch) => {
      const target = state.items.find((item) => item.widgetId === widgetId);
      if (!target) return null;
      const updated = {
        ...target,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.sizePreset !== undefined
          ? { sizePreset: patch.sizePreset }
          : {}),
        ...(patch.opacity !== undefined ? { opacity: patch.opacity } : {}),
        ...(patch.alwaysOnTop !== undefined
          ? { alwaysOnTop: patch.alwaysOnTop }
          : {}),
      };
      emit({
        maxWindows: state.maxWindows,
        items: state.items.map((item) =>
          item.widgetId === widgetId ? updated : item,
        ),
      });
      return updated;
    }),
    close: vi.fn(async (widgetId) => {
      const existed = state.items.some((item) => item.widgetId === widgetId);
      emit({
        maxWindows: state.maxWindows,
        items: state.items.filter((item) => item.widgetId !== widgetId),
      });
      return existed;
    }),
    closeAll: vi.fn(async () => {
      const count = state.items.length;
      emit({ maxWindows: state.maxWindows, items: [] });
      return count;
    }),
    onChange: vi.fn((callback) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    }),
  };

  (
    window as { lingerDesktop?: { pinnedCards?: DesktopPinnedCardsApi } }
  ).lingerDesktop = { pinnedCards: api };
  return { api, emit };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("Pinned Live Cards (#06-A)", () => {
  it("normalizes control characters and enforces the 120-rune title cap", () => {
    expect(
      normalizePinnedWidgetTitle("  Launch\u0007\n\tTracker  ", "Fallback"),
    ).toBe("Launch Tracker");
    expect(normalizePinnedWidgetTitle("   ", "Interactive card")).toBe(
      "Interactive card",
    );
    expect(
      Array.from(normalizePinnedWidgetTitle("a".repeat(150), "x")).length,
    ).toBe(120);
  });

  it("renders a permanent visible pin button on MessageHtmlFragment and toggles pin/unpin", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let stored: PinnedWidget[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: stored,
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: stored.filter((w) => w.desktop_pinned).length,
      }))
      .on("POST", "/v0/tenants/{tenantId}/pinned-widgets", ({ body }) => {
        const req = body as {
          source_room_id: string;
          source_message_id: string;
          title: string;
          html_fragment: string;
        };
        const created = makeWidget({
          id: "pw_created",
          tenant_id: tenantId,
          source_room_id: req.source_room_id,
          source_message_id: req.source_message_id,
          title: req.title,
          html_fragment: req.html_fragment,
        });
        stored = [created];
        return new Response(JSON.stringify(created), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      })
      .on("DELETE", "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}", () => {
        stored = [];
        return new Response(null, { status: 204 });
      });

    setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", true);
    render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MessageHtmlFragment
              html="<div>Live sprint KPI</div>"
              pinContext={{
                tenantId,
                sourceRoomId: "room-alpha",
                sourceMessageId: "msg-42",
              }}
              title="Sprint KPI"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const pinButton = await screen.findByTestId("fragment-pin-button");
    expect(pinButton).toBeVisible();
    // Permanent lightweight button — never hidden with opacity-0.
    expect(pinButton.className).not.toContain("opacity-0");
    expect(pinButton).toHaveAttribute("aria-pressed", "false");
    // Hover-only overflow menu sits to the LEFT of the permanent pin button so the corner stays flush.
    const moreButton = screen.getByRole("button", { name: "Widget actions" });
    expect(
      moreButton.compareDocumentPosition(pinButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(pinButton);

    await waitFor(() => {
      expect(pinButton).toHaveAttribute("aria-pressed", "true");
    });
    const wallLink = screen.getByRole("link", { name: "Open wall" });
    expect(wallLink).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(tenantId)}/library/pinned-cards`,
    );

    fireEvent.click(pinButton);
    await waitFor(() => {
      expect(pinButton).toHaveAttribute("aria-pressed", "false");
    });
  });

  it("blocks oversized >128 KiB fragments locally and surfaces 409 cloud cap clearly", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let postCount = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [],
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: 0,
      }))
      .on("POST", "/v0/tenants/{tenantId}/pinned-widgets", () => {
        postCount += 1;
        return teamHubErrorResponse(409, "PINNED_WIDGET_LIMIT_REACHED");
      });

    setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", true);
    const oversized = `<div>${"x".repeat(MAX_PINNED_WIDGET_HTML_BYTES + 16)}</div>`;
    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MessageHtmlFragment
              html={oversized}
              pinContext={{
                tenantId,
                sourceRoomId: "room-alpha",
                sourceMessageId: "msg-big",
              }}
              title="Oversized card"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId("fragment-pin-button"));
    expect(await screen.findByRole("alert")).toHaveTextContent("128 KiB");
    expect(postCount).toBe(0);

    rerender(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MessageHtmlFragment
              html="<div>Small card</div>"
              pinContext={{
                tenantId,
                sourceRoomId: "room-alpha",
                sourceMessageId: "msg-small",
              }}
              title="Small card"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId("fragment-pin-button"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "20 pinned live cards",
    );
    expect(postCount).toBe(1);
  });

  it("renders PinnedWidgetsPage with rename, size preset, Desktop 3-window replace picker, opacity, and 2-step remove", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let widgets: PinnedWidget[] = [
      makeWidget({
        id: "pw_1",
        tenant_id: tenantId,
        title: "Card One",
        desktop_pinned: true,
      }),
      makeWidget({
        id: "pw_2",
        tenant_id: tenantId,
        title: "Card Two",
        desktop_pinned: true,
      }),
      makeWidget({
        id: "pw_3",
        tenant_id: tenantId,
        title: "Card Three",
        desktop_pinned: true,
      }),
      makeWidget({
        id: "pw_4",
        tenant_id: tenantId,
        title: "Card Four",
        desktop_pinned: false,
      }),
    ];

    const { api } = installDesktopPinnedCardsMock({
      maxWindows: 3,
      items: widgets.slice(0, 3).map((w) => ({
        widgetId: w.id,
        sourceRoomId: w.source_room_id,
        sourceMessageId: w.source_message_id,
        title: w.title,
        sizePreset: w.size_preset,
        opacity: 1,
        alwaysOnTop: true,
      })),
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: widgets,
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: widgets.filter((w) => w.desktop_pinned).length,
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        ({ body, params }) => {
          const patch = body as Partial<PinnedWidget>;
          widgets = widgets.map((w) =>
            w.id === params.widgetId ? { ...w, ...patch } : w,
          );
          return widgets.find((w) => w.id === params.widgetId)!;
        },
      )
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        ({ params }) => {
          widgets = widgets.filter((w) => w.id !== params.widgetId);
          return new Response(null, { status: 204 });
        },
      );

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("pinned-widgets-cloud-quota"),
    ).toHaveTextContent("4 / 20 saved");
    await waitFor(() => {
      expect(
        screen.getByTestId("pinned-widgets-desktop-quota"),
      ).toHaveTextContent("3 / 3 floating");
    });

    // Structured summary metrics & deep link to source chat render cleanly.
    const card4 = screen.getByTestId("pinned-widget-card-pw_4");
    expect(card4).toHaveTextContent("4 of 5 milestones shipped");
    expect(card4).toHaveTextContent("23/23");

    // Inline rename Card Four -> Release Radar
    fireEvent.click(
      card4.querySelector('button[title="Rename card"]') as HTMLButtonElement,
    );
    const renameInput = card4.querySelector(
      'input[type="text"]',
    ) as HTMLInputElement;
    fireEvent.change(renameInput, { target: { value: "Release Radar" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => {
      expect(card4).toHaveTextContent("Release Radar");
    });

    // Switch size preset to wide
    fireEvent.click(
      Array.from(card4.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Wide",
      )!,
    );
    await waitFor(() => {
      expect(card4).toHaveAttribute("data-size-preset", "wide");
    });

    // Attempting to float 4th card opens inline DesktopReplacePicker (no window.confirm!)
    const floatButton = Array.from(card4.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Float on Desktop"),
    )!;
    fireEvent.click(floatButton);

    const picker = await screen.findByTestId("desktop-replace-picker");
    expect(picker).toHaveAttribute(
      "aria-label",
      "3 floating windows already open",
    );
    expect(picker).toHaveTextContent("Card One");
    const replaceFirst = picker.querySelectorAll("li button")[0]!;
    fireEvent.click(replaceFirst);

    await waitFor(() => {
      expect(api.open).toHaveBeenLastCalledWith(
        expect.objectContaining({
          widgetId: "pw_4",
          replaceWidgetId: "pw_1",
        }),
      );
    });

    // Opacity slider fires leading-edge immediately and coalesces rapid drag steps per frame
    const slider = await waitFor(() => {
      const el = card4.querySelector<HTMLInputElement>('input[type="range"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });
    try {
      await act(async () => {
        fireEvent.change(slider, { target: { value: "80" } });
        fireEvent.change(slider, { target: { value: "70" } });
        fireEvent.change(slider, { target: { value: "60" } });
      });
      expect(api.update).toHaveBeenCalledTimes(1);
      expect(api.update).toHaveBeenCalledWith("pw_4", { opacity: 0.8 });
      await act(async () => {
        const nextFrame = rafQueue.shift();
        nextFrame?.(16);
      });
      expect(api.update).toHaveBeenCalledTimes(2);
      expect(api.update).toHaveBeenLastCalledWith("pw_4", { opacity: 0.6 });
    } finally {
      rafSpy.mockRestore();
    }

    // Inline 2-step remove confirmation deletes Card Four and closes its Desktop window
    const removeBtn = Array.from(card4.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Remove"),
    )!;
    fireEvent.click(removeBtn);
    const confirmBtn = Array.from(card4.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Confirm remove",
    )!;
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(
        screen.queryByTestId("pinned-widget-card-pw_4"),
      ).not.toBeInTheDocument();
    });
    expect(api.close).toHaveBeenCalledWith("pw_4");
  });

  it("renders a primary Go to Chat CTA on empty state and surfaces Desktop cloud-sync errors with Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let items: PinnedWidget[] = [];
    let failSync = true;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items,
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: items.filter((w) => w.desktop_pinned).length,
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        ({ body, params }) => {
          if (failSync) {
            return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Offline");
          }
          const patch = body as Partial<PinnedWidget>;
          items = items.map((w) =>
            w.id === params.widgetId ? { ...w, ...patch } : w,
          );
          return items.find((w) => w.id === params.widgetId)!;
        },
      );

    const emptyView = render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const empty = await screen.findByTestId("pinned-widgets-empty");
    expect(empty).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to Library" }),
    ).toHaveAttribute("href", `/t/${encodeURIComponent(tenantId)}/library`);
    expect(screen.getByRole("link", { name: "Go to Chat" })).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(tenantId)}/rooms`,
    );
    emptyView.unmount();

    // Verify non-limit cloud-sync errors surface inline alert + Retry during Desktop pop-out.
    items = [
      makeWidget({
        id: "pw_sync_1",
        tenant_id: tenantId,
        title: "Sync Check Card",
        desktop_pinned: false,
      }),
    ];
    installDesktopPinnedCardsMock({ maxWindows: 3, items: [] });

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId("pinned-widget-card-pw_sync_1");
    const floatButton = Array.from(card.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Float on Desktop"),
    )!;
    fireEvent.click(floatButton);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Floating window opened, but syncing its pinned state to the cloud failed.",
    );

    failSync = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(items[0]?.desktop_pinned).toBe(true);
  });

  it("formats commute briefing durations in minutes and seconds consistently on the wall (#924)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      desktop_pinned_count: 0,
      items: [
        {
          ...makeWidget({
            id: "pw_brief_180",
            tenant_id: tenantId,
            title: "Morning Commute",
          }),
          summary_json: {
            briefing: { days: 7, room_ids: ["room-1"], seconds: 180 },
          },
        },
        {
          ...makeWidget({
            id: "pw_brief_90",
            tenant_id: tenantId,
            title: "Quick Sync",
          }),
          summary_json: {
            briefing: { days: 3, room_ids: ["room-1"], seconds: 90 },
          },
        },
        {
          ...makeWidget({
            id: "pw_brief_45",
            tenant_id: tenantId,
            title: "Flash Note",
          }),
          summary_json: {
            briefing: { days: 1, room_ids: ["room-1"], seconds: 45 },
          },
        },
      ],
      max_desktop_pinned: 3,
      max_widgets: 20,
    }));

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Morning Commute")).toBeVisible();
    expect(screen.getByText(/Past 7 days · 3 min/)).toBeVisible();
    expect(screen.queryByText(/180 sec/)).not.toBeInTheDocument();
    expect(screen.getByText(/Past 3 days · 1 min 30 sec/)).toBeVisible();
    expect(screen.getByText(/Past 1 days · 45 sec/)).toBeVisible();
  });

  it("filters null items and guards size/rename/remove against same-tick double submits (#1467)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const widget = makeWidget({
      id: "pw_lock_1",
      tenant_id: tenantId,
      title: "Metrics Card",
      size_preset: "medium",
    });
    let patchCount = 0;
    const patchGate: { resolve?: () => void } = {};

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
        items: [null as unknown as PinnedWidget, widget],
        max_widgets: 20,
        max_desktop_pinned: 3,
        desktop_pinned_count: 0,
      }))
      .on(
        "PATCH",
        "/v0/tenants/{tenantId}/pinned-widgets/{widgetId}",
        async ({ body }) => {
          patchCount += 1;
          await new Promise<void>((resolve) => {
            patchGate.resolve = resolve;
          });
          return { ...widget, ...(body as Partial<PinnedWidget>) };
        },
      );

    render(
      <MemoryRouter initialEntries={[`/t/${tenantId}/library/pinned-cards`]}>
        <QueryClientProvider client={createQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<PinnedWidgetsPage />}
                path="/t/:tenantId/library/pinned-cards"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Metrics Card")).toBeVisible();
    const compactBtn = screen.getByRole("button", {
      name: "Set Metrics Card card size to Compact",
    });
    fireEvent.click(compactBtn);
    fireEvent.click(compactBtn);

    await waitFor(() => expect(patchCount).toBe(1));
    patchGate.resolve?.();
    await waitFor(() => expect(compactBtn).not.toBeDisabled());
  });

  it("keeps complete zh-CN translations with zero exclamation marks", () => {
    const zh = zhCN.pinnedWidgets as Record<string, string>;
    for (const key of Object.keys(pinnedWidgetsMessages)) {
      expect(typeof zh[key]).toBe("string");
      expect(zh[key]!.length).toBeGreaterThan(0);
      expect(zh[key]).not.toMatch(/[!！]/u);
    }
  });
});
