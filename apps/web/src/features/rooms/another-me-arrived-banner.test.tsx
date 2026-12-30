import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCnArrivalMessages from "@/i18n/locales/lingerx/arrival-notification-position.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { AnotherMeArrival } from "./another-me-arrived";
import { AnotherMeArrivedBanner } from "./another-me-arrived-banner";
import {
  canExpandCompactArrivalEntry,
  computeCollapsedVisibleCount,
  computeFloatingArrivalLayout,
  restoreArrivalFocus,
  shouldUseCompactArrivalEntry,
  type FloatingArrivalLayout,
} from "./another-me-arrived-layout";
import type { ArrivalNotificationPosition } from "./arrival-notification-position";

const firstArrival: AnotherMeArrival = {
  actorId: "actor-another-me",
  messageId: "msg-1",
  name: "Another Me",
  text: "Release readiness summary is complete with three checked sections and a follow-up list waiting in the conversation.",
};

const secondArrival: AnotherMeArrival = {
  actorId: "actor-another-me",
  messageId: "msg-2",
  name: "Another Me",
  text: "Second update: design checklist has been refreshed.",
};

const thirdArrival: AnotherMeArrival = {
  actorId: "actor-another-me",
  messageId: "msg-3",
  name: "Another Me",
  text: "Third update: local regression checks passed.",
};

function domRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

function mockRect(el: Element, rect: DOMRect) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect);
}

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-desktop-shell");
  resetLanguageForTest();
});

describe("AnotherMeArrivedBanner", () => {
  it("focuses textarea before mounting arrivals and never steals focus on mount, stack update, or position change", () => {
    const onDismiss = vi.fn();
    const onOpen = vi.fn();

    function Harness({
      arrivals,
      mounted,
      position = "top-right",
    }: {
      arrivals: readonly AnotherMeArrival[];
      mounted: boolean;
      position?: ArrivalNotificationPosition;
    }) {
      return (
        <div>
          <textarea aria-label="Composer" defaultValue="Drafting reply" />
          {mounted ? (
            <AnotherMeArrivedBanner
              arrivals={arrivals}
              onDismiss={onDismiss}
              onOpen={onOpen}
              position={position}
            />
          ) : null}
        </div>
      );
    }

    const { rerender } = render(<Harness arrivals={[]} mounted={false} />);
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    expect(document.activeElement).toBe(composer);

    rerender(<Harness arrivals={[firstArrival]} mounted={true} />);
    expect(document.activeElement).toBe(composer);

    rerender(
      <Harness arrivals={[secondArrival, firstArrival]} mounted={true} />,
    );
    expect(document.activeElement).toBe(composer);

    rerender(
      <Harness
        arrivals={[secondArrival, firstArrival]}
        mounted={true}
        position="bottom"
      />,
    );
    expect(document.activeElement).toBe(composer);
  });

  it("defaults to compact top-right floating cards with a separate persistent button-free polite live region keyed by new messageId", () => {
    const onDismiss = vi.fn();
    const onOpen = vi.fn();

    const { rerender } = render(
      <AnotherMeArrivedBanner
        arrivals={[]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );

    const liveRegion = screen.getByTestId("another-me-arrived-live-region");
    expect(liveRegion).not.toHaveAttribute("role", "status");
    expect(liveRegion).toHaveAttribute("aria-live", "polite");
    expect(liveRegion).toHaveAttribute("aria-atomic", "true");
    expect(liveRegion).toHaveTextContent("");
    expect(within(liveRegion).queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Another Me arrived" }),
    ).toBeNull();

    rerender(
      <AnotherMeArrivedBanner
        arrivals={[secondArrival, firstArrival]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );

    expect(liveRegion).toHaveTextContent(
      `${secondArrival.name}: ${secondArrival.text}`,
    );
    expect(within(liveRegion).queryAllByRole("button")).toEqual([]);

    const textBeforeDismiss = liveRegion.textContent;
    rerender(
      <AnotherMeArrivedBanner
        arrivals={[firstArrival]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );
    expect(liveRegion.textContent).toBe(textBeforeDismiss);

    const duplicateTextNewId: AnotherMeArrival = {
      ...secondArrival,
      messageId: "msg-2-repeat",
    };
    rerender(
      <AnotherMeArrivedBanner
        arrivals={[duplicateTextNewId, firstArrival]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );
    expect(liveRegion.textContent).not.toBe(textBeforeDismiss);
    expect(liveRegion.textContent?.replace(/\u200B/g, "")).toBe(
      `${secondArrival.name}: ${secondArrival.text}`,
    );

    const region = screen.getByRole("complementary", {
      name: "Another Me arrived",
    });
    expect(region).toHaveAttribute("data-notification-position", "top-right");
    expect(region).toHaveClass(
      "another-me-arrived-floating",
      "pointer-events-none",
    );
    expect(region).toHaveAttribute("data-desktop-no-drag", "");
    expect(within(region).queryByRole("status")).toBeNull();

    const cards = within(region).getAllByTestId("another-me-arrived-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-message-id", "msg-2-repeat");
    expect(cards[1]).toHaveAttribute("data-message-id", "msg-1");
    expect(cards[0]).toHaveClass("pointer-events-auto");

    fireEvent.click(within(cards[1]!).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(firstArrival);

    fireEvent.click(within(cards[0]!).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("msg-2-repeat");
  });

  it("F8: restores focus in order (surviving action -> valid original -> stable shell target when original disconnects)", () => {
    const windowKeyDown = vi.fn();
    window.addEventListener("keydown", windowKeyDown);

    function StatefulHarness({
      initial = [thirdArrival, secondArrival, firstArrival],
      position = "top-right",
      showEphemeralTrigger = false,
    }: {
      initial?: readonly AnotherMeArrival[];
      position?: ArrivalNotificationPosition;
      showEphemeralTrigger?: boolean;
    }) {
      const [items, setItems] = useState<readonly AnotherMeArrival[]>(initial);
      const [triggerVisible, setTriggerVisible] =
        useState(showEphemeralTrigger);
      return (
        <div className="app-shell">
          <div className="app-work-surface">
            <div className="app-page-card">
              <main className="app-room-surface">
                <header className="room-header">
                  <button type="button">Header action</button>
                </header>
                {triggerVisible ? (
                  <button
                    onClick={() => setTriggerVisible(false)}
                    type="button"
                  >
                    Ephemeral trigger
                  </button>
                ) : null}
                <div className="room-composer-dock">
                  <textarea
                    aria-label="Composer"
                    defaultValue="Drafting reply"
                  />
                </div>
              </main>
            </div>
            {items.length > 0 ? (
              <AnotherMeArrivedBanner
                arrivals={items}
                onDismiss={(id) =>
                  setItems((prev) =>
                    prev.filter((item) => item.messageId !== id),
                  )
                }
                onDismissAll={() => setItems([])}
                onOpen={vi.fn()}
                position={position}
              />
            ) : null}
          </div>
        </div>
      );
    }

    try {
      const { unmount } = render(<StatefulHarness />);
      const composer = screen.getByRole("textbox", { name: "Composer" });
      composer.focus();
      expect(document.activeElement).toBe(composer);

      const firstCardOpen = within(
        screen.getAllByTestId("another-me-arrived-card")[0]!,
      ).getByRole("button", { name: "Open" });
      fireEvent.focus(firstCardOpen, { relatedTarget: composer });
      firstCardOpen.focus();

      // Priority 1: surviving neighbor card action.
      fireEvent.keyDown(firstCardOpen, { key: "Escape" });
      expect(windowKeyDown).not.toHaveBeenCalled();
      const cardsAfterFirst = screen.getAllByTestId("another-me-arrived-card");
      expect(cardsAfterFirst).toHaveLength(2);
      expect(document.activeElement).toBe(
        within(cardsAfterFirst[0]!).getByRole("button", { name: "Open" }),
      );

      const secondDismiss = within(cardsAfterFirst[0]!).getByRole("button", {
        name: "Dismiss",
      });
      secondDismiss.focus();
      fireEvent.click(secondDismiss, { detail: 0 });
      const cardsAfterSecond = screen.getAllByTestId("another-me-arrived-card");
      expect(cardsAfterSecond).toHaveLength(1);
      expect(document.activeElement).toBe(
        within(cardsAfterSecond[0]!).getByRole("button", { name: "Dismiss" }),
      );

      // Priority 2: original valid focused element on unmount.
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByTestId("another-me-arrived-banner")).toBeNull();
      expect(document.activeElement).toBe(composer);
      unmount();

      // Priority 3: original focus is detached from DOM -> falls back cleanly
      // to stable shell composer target instead of document.body.
      const disconnectedView = render(
        <StatefulHarness
          initial={[firstArrival]}
          showEphemeralTrigger={true}
        />,
      );
      const ephemeral = screen.getByRole("button", {
        name: "Ephemeral trigger",
      });
      const fallbackComposer = screen.getByRole("textbox", {
        name: "Composer",
      });
      ephemeral.focus();
      const lastOpen = screen.getByRole("button", { name: "Open" });
      fireEvent.focus(lastOpen, { relatedTarget: ephemeral });
      lastOpen.focus();
      // Disconnect ephemeral trigger before dismissing last arrival via Escape.
      fireEvent.click(ephemeral);
      expect(ephemeral.isConnected).toBe(false);
      lastOpen.focus();
      fireEvent.keyDown(lastOpen, { key: "Escape" });
      expect(screen.queryByTestId("another-me-arrived-banner")).toBeNull();
      expect(document.activeElement).toBe(fallbackComposer);
      disconnectedView.unmount();

      // Bottom banner Escape also restores focus.
      render(<StatefulHarness initial={[firstArrival]} position="bottom" />);
      const bottomComposer = screen.getByRole("textbox", { name: "Composer" });
      bottomComposer.focus();
      const bottomOpen = screen.getByRole("button", { name: "Open" });
      fireEvent.focus(bottomOpen, { relatedTarget: bottomComposer });
      bottomOpen.focus();
      fireEvent.keyDown(bottomOpen, { key: "Escape" });
      expect(screen.queryByTestId("another-me-arrived-banner")).toBeNull();
      expect(document.activeElement).toBe(bottomComposer);
    } finally {
      window.removeEventListener("keydown", windowKeyDown);
    }
  });

  it("F9 & obstacles: avoids marked MeetingCarryBar, scroll-to-latest, sidebars, maximized toolbars, and ignores ordinary <section><audio> and non-chat textareas", () => {
    const container = document.createElement("div");
    container.className = "app-work-surface relative flex flex-col";
    container.innerHTML = `
      <div class="app-page-card">
        <div data-testid="voice-call-shell-capsule"></div>
        <main class="app-room-surface">
          <header class="room-header"></header>
          <section class="ordinary-audio-card"><audio></audio></section>
          <button data-agent-working="false" aria-label="Jump to latest"></button>
          <div class="room-composer-dock">
            <textarea></textarea>
          </div>
        </main>
        <aside class="panel-sidebar" data-open="true">
          <div class="panel-sidebar-body">
            <div data-testid="panel-tab-toolbar"></div>
          </div>
        </aside>
      </div>
      <section data-meeting-carry-bar="" aria-label="Meeting still playing"><audio></audio></section>
    `;
    document.body.appendChild(container);

    try {
      const voiceCapsule = container.querySelector(
        '[data-testid="voice-call-shell-capsule"]',
      )!;
      const roomSurface = container.querySelector(".app-room-surface")!;
      const header = container.querySelector(".room-header")!;
      const ordinaryAudioSection = container.querySelector(
        ".ordinary-audio-card",
      )!;
      const jumpBtn = container.querySelector("button[data-agent-working]")!;
      const composer = container.querySelector(".room-composer-dock")!;
      const textarea = container.querySelector("textarea")!;
      const rightSidebar = container.querySelector(".panel-sidebar")!;
      const panelToolbar = container.querySelector(
        '[data-testid="panel-tab-toolbar"]',
      )!;
      const carryBar = container.querySelector("[data-meeting-carry-bar]")!;

      // Ordinary <section><audio> placed at y=160 MUST NOT shrink layout!
      mockRect(container, domRect(320, 44, 960, 476));
      mockRect(voiceCapsule, domRect(320, 44, 960, 44));
      mockRect(roomSurface, domRect(320, 88, 640, 432));
      mockRect(header, domRect(320, 88, 640, 44));
      mockRect(ordinaryAudioSection, domRect(320, 160, 640, 48));
      mockRect(rightSidebar, domRect(960, 88, 320, 432));
      mockRect(panelToolbar, domRect(960, 88, 320, 44));
      mockRect(jumpBtn, domRect(892, 288, 36, 36));
      mockRect(composer, domRect(320, 336, 640, 180));
      mockRect(textarea, domRect(340, 348, 600, 120));
      mockRect(carryBar, domRect(0, 0, 0, 0));

      const desktopLayout = computeFloatingArrivalLayout(container);
      expect(desktopLayout).not.toBeNull();
      expect(desktopLayout!.top).toBe(100);
      expect(desktopLayout!.right).toBe(336);
      expect(desktopLayout!.width).toBe(280);
      expect(desktopLayout!.flowSafeSlot).toBeNull();
      // Bounded by jumpBtn (288 - 44 - 10 - 100 = 134px), completely ignoring ordinaryAudioSection at y=160!
      expect(desktopLayout!.maxHeight).toBe(134);

      // Explicitly marked MeetingCarryBar (`data-meeting-carry-bar`) DOES clamp maxHeight.
      mockRect(jumpBtn, domRect(0, 0, 0, 0));
      mockRect(composer, domRect(0, 0, 0, 0));
      mockRect(textarea, domRect(0, 0, 0, 0));
      mockRect(carryBar, domRect(320, 464, 960, 56));
      const withCarryBar = computeFloatingArrivalLayout(container);
      expect(withCarryBar).not.toBeNull();
      expect(withCarryBar!.top + withCarryBar!.maxHeight).toBeLessThanOrEqual(
        464 - 44 - 10,
      );

      // Maximized detail panel clears its top toolbar cleanly.
      rightSidebar.setAttribute("data-maximized", "true");
      mockRect(voiceCapsule, domRect(0, 0, 0, 0));
      mockRect(roomSurface, domRect(0, 0, 0, 0));
      mockRect(header, domRect(0, 0, 0, 0));
      mockRect(carryBar, domRect(0, 0, 0, 0));
      mockRect(rightSidebar, domRect(454, 44, 826, 476));
      mockRect(panelToolbar, domRect(454, 44, 826, 48));
      const maximizedLayout = computeFloatingArrivalLayout(container);
      expect(maximizedLayout).not.toBeNull();
      expect(maximizedLayout!.top).toBe(60);
      rightSidebar.removeAttribute("data-maximized");

      // Non-chat textarea inside .app-page-card does not affect layout.
      const settingsContainer = document.createElement("div");
      settingsContainer.className = "app-work-surface relative flex flex-col";
      settingsContainer.innerHTML = `
        <div class="app-page-card">
          <div class="settings-form"><textarea aria-label="Bio"></textarea></div>
        </div>
      `;
      document.body.appendChild(settingsContainer);
      try {
        mockRect(settingsContainer, domRect(320, 44, 960, 600));
        mockRect(
          settingsContainer.querySelector("textarea")!,
          domRect(400, 120, 600, 160),
        );
        const settingsLayout = computeFloatingArrivalLayout(settingsContainer);
        expect(settingsLayout!.maxHeight).toBeGreaterThan(500);
        expect(settingsLayout!.flowSafeSlot).toBeNull();
      } finally {
        settingsContainer.remove();
      }
    } finally {
      container.remove();
    }
  });

  it("F7: sums per-card heights stably at 278px and 260px with 78/78/97 mixed cards (zero 3->2->3 oscillation)", () => {
    const items = [thirdArrival, secondArrival, firstArrival];
    const heights = {
      [thirdArrival.messageId]: 78,
      [secondArrival.messageId]: 78,
      [firstArrival.messageId]: 97,
    };
    const makeLayout = (maxHeight: number): FloatingArrivalLayout => ({
      compact: false,
      flowSafeSlot: null,
      isNarrow: false,
      maxHeight,
      minimalEntry: false,
      right: 16,
      top: 56,
      touchSizedButtons: false,
      width: 320,
    });

    // 78 + 78 + 97 + 16 = 269 <= 278 -> all 3 cards fit cleanly with zero collapse!
    expect(
      computeCollapsedVisibleCount(items, makeLayout(278), heights),
    ).toBeNull();
    expect(shouldUseCompactArrivalEntry(items, makeLayout(278), heights)).toBe(
      false,
    );

    // 269 > 260 -> collapses to 2 cards (78 + 8 + 78 = 164 <= 260 - 36 = 224).
    // Preserving `heights[firstArrival]` keeps the count stably at 2 across passes!
    expect(computeCollapsedVisibleCount(items, makeLayout(260), heights)).toBe(
      2,
    );
    expect(computeCollapsedVisibleCount(items, makeLayout(260), heights)).toBe(
      2,
    );
  });

  it("F2 & F11: docks in document-flow safe slot at extreme short 420x300 without covering header/composer, shows total count and clear dismiss scope, and expands when floating space permits", async () => {
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    const onDismissAll = vi.fn();

    const originalInnerWidth = Object.getOwnPropertyDescriptor(
      window,
      "innerWidth",
    );
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 420,
    });

    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="extreme-work-surface"
      >
        <div className="app-page-card">
          <main className="app-room-surface" data-testid="extreme-room">
            <header className="room-header" data-testid="extreme-header" />
            <div className="room-composer-dock" data-testid="extreme-composer">
              <textarea aria-label="Extreme composer" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[thirdArrival, secondArrival, firstArrival]}
          onDismiss={onDismiss}
          onDismissAll={onDismissAll}
          onOpen={onOpen}
          position="top-right"
        />
      </div>,
    );

    try {
      const surface = view.getByTestId("extreme-work-surface");
      const room = view.getByTestId("extreme-room");
      const header = view.getByTestId("extreme-header");
      const composer = view.getByTestId("extreme-composer");

      // Case A: Extreme short 420x300 (header 0..56, composer 58..300 -> relTop <= top).
      // Must switch to in-flow safe slot (`data-safe-slot="top"` on Web) instead of
      // overlaying `.room-header`!
      mockRect(surface, domRect(0, 0, 420, 300));
      mockRect(room, domRect(0, 0, 420, 300));
      mockRect(header, domRect(0, 0, 420, 56));
      mockRect(composer, domRect(0, 58, 420, 242));

      const extremeLayout = computeFloatingArrivalLayout(surface);
      expect(extremeLayout).not.toBeNull();
      expect(extremeLayout!.flowSafeSlot).toBe("top");

      // On desktop shell (`data-desktop-shell`), safe slot docks at bottom to keep
      // native traffic lights / caption buttons undisturbed.
      document.documentElement.setAttribute("data-desktop-shell", "");
      expect(computeFloatingArrivalLayout(surface)!.flowSafeSlot).toBe(
        "bottom",
      );
      document.documentElement.removeAttribute("data-desktop-shell");

      fireEvent(window, new Event("resize"));
      const banner = screen.getByTestId("another-me-arrived-banner");
      await vi.waitFor(() =>
        expect(banner).toHaveAttribute("data-safe-slot", "top"),
      );
      expect(banner).toHaveAttribute("data-notification-position", "top-right");
      expect(banner).toHaveClass("order-first", "relative");

      const compactEntry = screen.getByTestId(
        "another-me-arrived-compact-entry",
      );
      // F11: English total count ("3 alerts"), NO Expand button in flowSafeSlot,
      // explicit "Dismiss all 3 alerts" scope calling onDismissAll.
      expect(compactEntry).toHaveTextContent("Another Me · 3 alerts");
      expect(
        within(compactEntry).queryByTestId(
          "another-me-arrived-overflow-toggle",
        ),
      ).toBeNull();
      expect(compactEntry).toHaveAttribute("data-dismiss-scope", "all");

      fireEvent.click(
        within(compactEntry).getByRole("button", { name: "Open" }),
      );
      expect(onOpen).toHaveBeenCalledWith(thirdArrival);

      fireEvent.click(
        within(compactEntry).getByRole("button", {
          name: "Dismiss all 3 alerts",
        }),
      );
      expect(onDismissAll).toHaveBeenCalledOnce();
      expect(onDismiss).not.toHaveBeenCalled();

      // Case B: Floating compact window with space to expand (420x500 where
      // maxHeight = 130px >= 108px touch threshold, < 108 + 36 = 144px):
      // leaves flowSafeSlot cleanly, shows Expand button, and expands to 3 cards!
      mockRect(surface, domRect(0, 0, 420, 500));
      mockRect(room, domRect(0, 0, 420, 500));
      mockRect(header, domRect(0, 0, 420, 56));
      mockRect(composer, domRect(0, 204, 420, 296));
      const floatingCompactLayout = computeFloatingArrivalLayout(surface, {
        wasInFlowSafeSlot: true,
      });
      expect(floatingCompactLayout!.flowSafeSlot).toBeNull();
      expect(floatingCompactLayout!.maxHeight).toBe(130);
      expect(canExpandCompactArrivalEntry(floatingCompactLayout)).toBe(true);

      fireEvent(window, new Event("resize"));
      await vi.waitFor(() =>
        expect(banner).not.toHaveAttribute("data-safe-slot"),
      );
      const expandBtn = await screen.findByTestId(
        "another-me-arrived-overflow-toggle",
      );
      expect(expandBtn).toHaveTextContent("Expand");
      expect(expandBtn).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(expandBtn);
      expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(3);
      const collapseBtn = screen.getByTestId(
        "another-me-arrived-overflow-toggle",
      );
      expect(collapseBtn).toHaveTextContent("Show fewer");
      expect(collapseBtn).toHaveAttribute("aria-expanded", "true");

      // Chinese localization of compact bar total count + Expand + Dismiss all!
      await setLanguage("zh-CN");
      fireEvent.click(collapseBtn);
      const zhCompact = screen.getByTestId("another-me-arrived-compact-entry");
      expect(zhCompact).toHaveTextContent(
        zhCnArrivalMessages.arrivalNotificationPosition.totalArrivals.replace(
          "{count}",
          "3",
        ),
      );
      expect(
        within(zhCompact).getByRole("button", {
          name: zhCnArrivalMessages.arrivalNotificationPosition.expandArrivals,
        }),
      ).toBeVisible();
      expect(
        within(zhCompact).getByRole("button", {
          name: zhCnArrivalMessages.arrivalNotificationPosition.dismissAllArrivals.replace(
            "{count}",
            "3",
          ),
        }),
      ).toBeVisible();
    } finally {
      if (originalInnerWidth) {
        Object.defineProperty(window, "innerWidth", originalInnerWidth);
      }
      view.unmount();
    }
  });

  it("renders the original single-row bottom banner when position is bottom", () => {
    const onDismiss = vi.fn();
    const onDismissAll = vi.fn();
    const onOpen = vi.fn();

    render(
      <AnotherMeArrivedBanner
        arrivals={[secondArrival, firstArrival]}
        onDismiss={onDismiss}
        onDismissAll={onDismissAll}
        onOpen={onOpen}
        position="bottom"
      />,
    );

    const region = screen.getByRole("complementary", {
      name: "Another Me arrived",
    });
    expect(region).toHaveAttribute("data-notification-position", "bottom");
    expect(region).toHaveAttribute("data-dismiss-scope", "all");
    expect(region).toHaveClass("border-t", "bg-app-surface");
    expect(within(region).queryAllByTestId("another-me-arrived-card")).toEqual(
      [],
    );
    expect(within(region).getByText("· 2 alerts")).toBeVisible();
    expect(within(region).getByText(secondArrival.text)).toBeVisible();
    expect(within(region).queryByText(firstArrival.text)).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(secondArrival);

    fireEvent.click(
      within(region).getByRole("button", { name: "Dismiss all 2 alerts" }),
    );
    expect(onDismissAll).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("P2-4: skips hidden/unfocusable composer and falls back to the next visible target instead of document.body", () => {
    const view = render(
      <div className="app-work-surface" data-testid="p2-4-surface">
        <header className="room-header">
          <button data-testid="header-fallback-btn" type="button">
            History
          </button>
        </header>
        <div style={{ display: "none" }}>
          <div className="room-composer-dock">
            <textarea aria-label="Hidden draft" data-testid="hidden-composer" />
          </div>
        </div>
        <div className="room-composer-dock">
          <textarea
            aria-label="Unfocusable draft"
            data-testid="noop-focus-composer"
          />
        </div>
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    const noopComposer = screen.getByTestId("noop-focus-composer");
    // Simulate a hidden/inert composer whose .focus() does not move activeElement.
    vi.spyOn(noopComposer, "focus").mockImplementation(() => undefined);

    const dismissButton = screen.getByRole("button", { name: "Dismiss" });
    dismissButton.focus();
    fireEvent.keyDown(dismissButton, { key: "Escape" });

    view.rerender(
      <div className="app-work-surface" data-testid="p2-4-surface">
        <header className="room-header">
          <button data-testid="header-fallback-btn" type="button">
            History
          </button>
        </header>
        <div style={{ display: "none" }}>
          <div className="room-composer-dock">
            <textarea aria-label="Hidden draft" data-testid="hidden-composer" />
          </div>
        </div>
        <div className="room-composer-dock">
          <textarea
            aria-label="Unfocusable draft"
            data-testid="noop-focus-composer"
          />
        </div>
        <AnotherMeArrivedBanner
          arrivals={[]}
          onDismiss={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    expect(document.activeElement).toBe(
      screen.getByTestId("header-fallback-btn"),
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it("P2-6: preserves focus across Expand <-> Show fewer transitions and keeps Escape non-bubbling", async () => {
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);
    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="p2-6-surface"
      >
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="p2-6-header" />
            <div className="room-composer-dock" data-testid="p2-6-composer">
              <textarea aria-label="Room draft" data-testid="p2-6-textarea" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[thirdArrival, secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    try {
      // 100px vertical room -> compact entry with Expand button enabled.
      mockRect(screen.getByTestId("p2-6-surface"), domRect(0, 0, 420, 420));
      mockRect(screen.getByTestId("p2-6-header"), domRect(0, 0, 420, 44));
      mockRect(screen.getByTestId("p2-6-composer"), domRect(0, 156, 420, 264));
      fireEvent(window, new Event("resize"));

      const expandToggle = await screen.findByTestId(
        "another-me-arrived-overflow-toggle",
      );
      expect(expandToggle).toHaveTextContent("Expand");

      const textarea = screen.getByTestId("p2-6-textarea");
      textarea.focus();
      fireEvent.focus(expandToggle, { relatedTarget: textarea });
      expandToggle.focus();
      expect(document.activeElement).toBe(expandToggle);

      // Clicking Expand must explicitly transfer focus to the new "Show fewer" toggle.
      fireEvent.click(expandToggle);
      const collapseToggle = await screen.findByTestId(
        "another-me-arrived-overflow-toggle",
      );
      expect(collapseToggle).toHaveTextContent("Show fewer");
      expect(document.activeElement).toBe(collapseToggle);

      // Clicking Show fewer must explicitly transfer focus back to "Expand".
      fireEvent.click(collapseToggle);
      const reExpandToggle = await screen.findByTestId(
        "another-me-arrived-overflow-toggle",
      );
      expect(reExpandToggle).toHaveTextContent("Expand");
      expect(document.activeElement).toBe(reExpandToggle);

      // Expand again, then press Escape on "Show fewer" -> collapses, restores focus, and MUST NOT bubble!
      fireEvent.click(reExpandToggle);
      const activeCollapse = await screen.findByTestId(
        "another-me-arrived-overflow-toggle",
      );
      fireEvent.keyDown(activeCollapse, { key: "Escape" });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(textarea);
      expect(
        screen.getByTestId("another-me-arrived-compact-entry"),
      ).toBeVisible();

      // Pressing Escape on compact "Expand" also restores focus without bubbling.
      const compactToggle = screen.getByTestId(
        "another-me-arrived-overflow-toggle",
      );
      fireEvent.focus(compactToggle, { relatedTarget: textarea });
      compactToggle.focus();
      fireEvent.keyDown(compactToggle, { key: "Escape" });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(textarea);
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
      view.unmount();
    }
  });

  it("P3: portals top flow safe slot before .app-page-card to match visual/Tab order without mutating top-right preference, and localizes bottom dismiss-all in zh-CN", async () => {
    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="p3-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card" data-testid="p3-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="p3-header" />
            <div className="room-composer-dock" data-testid="p3-composer" />
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    mockRect(screen.getByTestId("p3-surface"), domRect(0, 0, 420, 300));
    mockRect(screen.getByTestId("p3-header"), domRect(0, 0, 420, 56));
    mockRect(screen.getByTestId("p3-composer"), domRect(0, 74, 420, 226));
    fireEvent(window, new Event("resize"));

    let banner!: HTMLElement;
    await vi.waitFor(() => {
      banner = screen.getByTestId("another-me-arrived-banner");
      expect(banner).toHaveAttribute("data-safe-slot", "top");
    });
    expect(banner).toHaveAttribute("data-notification-position", "top-right");
    expect(banner).not.toHaveClass("order-first");

    const pageCard = screen.getByTestId("p3-page-card");
    expect(
      banner.compareDocumentPosition(pageCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    view.unmount();

    // Verify zh-CN bottom dismiss-all count, aria-label, and non-bubbling Escape.
    await setLanguage("zh-CN");
    const onDismissAll = vi.fn();
    const parentKeyDown = vi.fn();
    document.addEventListener("keydown", parentKeyDown);
    try {
      render(
        <AnotherMeArrivedBanner
          arrivals={[secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={onDismissAll}
          onOpen={vi.fn()}
          position="bottom"
        />,
      );
      const bottomRegion = screen.getByRole("complementary", {
        name: zhCN.roomList.anotherMeArrived,
      });
      expect(bottomRegion).toHaveAttribute("data-dismiss-scope", "all");
      const expectedCountLabel =
        zhCnArrivalMessages.arrivalNotificationPosition.totalArrivals.replace(
          "{count}",
          "2",
        );
      const expectedDismissAllLabel =
        zhCnArrivalMessages.arrivalNotificationPosition.dismissAllArrivals.replace(
          "{count}",
          "2",
        );
      expect(
        within(bottomRegion).getByText(`· ${expectedCountLabel}`),
      ).toBeVisible();
      const dismissAllButton = within(bottomRegion).getByRole("button", {
        name: expectedDismissAllLabel,
      });
      fireEvent.keyDown(dismissAllButton, { key: "Escape" });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(onDismissAll).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", parentKeyDown);
    }
  });

  it("F7 lifecycle: unbinds/rebinds list ResizeObserver across compact <-> list switches and cleans up every observer, listener, and rAF 1:1", async () => {
    const resizeInstances: Array<{
      readonly disconnect: ReturnType<typeof vi.fn>;
      readonly observe: ReturnType<typeof vi.fn>;
      readonly unobserve: ReturnType<typeof vi.fn>;
    }> = [];
    const mutationInstances: Array<{
      readonly disconnect: ReturnType<typeof vi.fn>;
      readonly observe: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeResizeObserver {
      readonly disconnect = vi.fn();
      readonly observe = vi.fn();
      readonly unobserve = vi.fn();
      constructor(_cb: ResizeObserverCallback) {
        resizeInstances.push(this);
      }
    }

    class FakeMutationObserver {
      readonly disconnect = vi.fn();
      readonly observe = vi.fn();
      readonly takeRecords = vi.fn(() => []);
      constructor(_cb: MutationCallback) {
        mutationInstances.push(this);
      }
    }

    const originalResizeObserver = globalThis.ResizeObserver;
    const originalMutationObserver = globalThis.MutationObserver;
    const originalVisualViewport = Object.getOwnPropertyDescriptor(
      window,
      "visualViewport",
    );

    const vvAdd = vi.fn();
    const vvRemove = vi.fn();
    let nextRafId = 1;
    const pendingRafs = new Map<number, FrameRequestCallback>();

    const winAddSpy = vi.spyOn(window, "addEventListener");
    const winRemoveSpy = vi.spyOn(window, "removeEventListener");
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextRafId++;
        pendingRafs.set(id, cb);
        return id;
      });
    const cafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        pendingRafs.delete(id);
      });

    globalThis.ResizeObserver = FakeResizeObserver;
    globalThis.MutationObserver = FakeMutationObserver;
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: {
        addEventListener: vvAdd,
        removeEventListener: vvRemove,
      },
    });

    try {
      const renderTree = (
        arrivals: readonly AnotherMeArrival[],
        position: ArrivalNotificationPosition,
      ) => (
        <div
          className="app-work-surface relative flex flex-col"
          data-testid="lifecycle-surface"
        >
          <div className="app-page-card">
            <main className="app-room-surface">
              <header className="room-header" data-testid="lifecycle-header" />
              <div
                className="room-composer-dock"
                data-testid="lifecycle-composer"
              />
            </main>
          </div>
          <aside className="panel-sidebar" data-open="false" />
          <AnotherMeArrivedBanner
            arrivals={arrivals}
            onDismiss={vi.fn()}
            onOpen={vi.fn()}
            position={position}
          />
        </div>
      );

      const { rerender, unmount } = render(
        renderTree([firstArrival], "top-right"),
      );
      expect(resizeInstances).toHaveLength(1);
      expect(mutationInstances).toHaveLength(2);

      // Verify neither MutationObserver subscribes to high-frequency class/style mutations.
      for (const instance of mutationInstances) {
        for (const call of instance.observe.mock.calls) {
          const options = call[1] as MutationObserverInit | undefined;
          const filter = options?.attributeFilter ?? [];
          expect(filter).not.toContain("class");
          expect(filter).not.toContain("style");
          if (options?.subtree) {
            expect(options.attributes).not.toBe(true);
          }
        }
      }

      // F7: Verify switching list -> compact entry unobserves old list element,
      // and switching compact entry -> list observes the newly mounted list!
      const initialListEl = screen.getByTestId("another-me-arrived-list");
      expect(resizeInstances[0]!.observe).toHaveBeenCalledWith(initialListEl);

      mockRect(
        screen.getByTestId("lifecycle-surface"),
        domRect(0, 0, 420, 300),
      );
      mockRect(screen.getByTestId("lifecycle-header"), domRect(0, 0, 420, 56));
      mockRect(
        screen.getByTestId("lifecycle-composer"),
        domRect(0, 58, 420, 242),
      );
      fireEvent(window, new Event("resize"));
      expect(pendingRafs.size).toBe(1);
      const cbToCompact = Array.from(pendingRafs.values())[0]!;
      pendingRafs.clear();
      cbToCompact(16);

      await vi.waitFor(() =>
        expect(
          screen.getByTestId("another-me-arrived-compact-entry"),
        ).toBeVisible(),
      );
      expect(resizeInstances[0]!.unobserve).toHaveBeenCalledWith(initialListEl);

      // Grow back to tall height -> list remounts and ResizeObserver observes the new list!
      mockRect(
        screen.getByTestId("lifecycle-surface"),
        domRect(0, 0, 960, 720),
      );
      mockRect(screen.getByTestId("lifecycle-header"), domRect(0, 0, 960, 44));
      mockRect(
        screen.getByTestId("lifecycle-composer"),
        domRect(0, 600, 960, 120),
      );
      fireEvent(window, new Event("resize"));
      const cbToList = Array.from(pendingRafs.values())[0]!;
      pendingRafs.clear();
      cbToList(32);

      const remountedListEl = await screen.findByTestId(
        "another-me-arrived-list",
      );
      expect(remountedListEl).not.toBe(initialListEl);
      expect(resizeInstances[0]!.observe).toHaveBeenCalledWith(remountedListEl);

      // Flush any queued rAF from syncList, then verify switch to bottom cancels
      // a pending resize rAF and cleans up every observer/listener 1:1.
      for (const cb of Array.from(pendingRafs.values())) {
        pendingRafs.clear();
        cb(48);
      }
      fireEvent(window, new Event("resize"));
      expect(rafSpy).toHaveBeenCalled();
      expect(pendingRafs.size).toBe(1);

      rerender(renderTree([firstArrival], "bottom"));
      expect(resizeInstances[0]!.disconnect).toHaveBeenCalledTimes(1);
      expect(mutationInstances[0]!.disconnect).toHaveBeenCalled();
      expect(mutationInstances[1]!.disconnect).toHaveBeenCalledTimes(1);
      expect(cafSpy).toHaveBeenCalled();
      expect(pendingRafs.size).toBe(0);
      expect(vvRemove).toHaveBeenCalledTimes(1);
      expect(vvRemove).toHaveBeenCalledWith("resize", vvAdd.mock.calls[0]![1]);

      rerender(renderTree([firstArrival], "top-right"));
      expect(resizeInstances).toHaveLength(2);
      expect(vvAdd).toHaveBeenCalledTimes(2);

      rerender(renderTree([], "top-right"));
      expect(resizeInstances[1]!.disconnect).toHaveBeenCalledTimes(1);
      expect(vvRemove).toHaveBeenCalledTimes(2);

      rerender(renderTree([secondArrival], "top-right"));
      expect(resizeInstances).toHaveLength(3);
      fireEvent(window, new Event("resize"));
      expect(pendingRafs.size).toBe(1);

      unmount();
      expect(resizeInstances[2]!.disconnect).toHaveBeenCalledTimes(1);
      expect(pendingRafs.size).toBe(0);
      expect(vvRemove).toHaveBeenCalledTimes(3);

      const addedResize = winAddSpy.mock.calls.filter(
        (call) => String(call[0]) === "resize",
      );
      const removedResize = winRemoveSpy.mock.calls.filter(
        (call) => String(call[0]) === "resize",
      );
      expect(addedResize).toHaveLength(3);
      expect(removedResize).toHaveLength(3);
      for (let i = 0; i < 3; i += 1) {
        expect(removedResize[i]![1]).toBe(addedResize[i]![1]);
      }
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      globalThis.MutationObserver = originalMutationObserver;
      if (originalVisualViewport) {
        Object.defineProperty(window, "visualViewport", originalVisualViewport);
      } else {
        delete (window as { visualViewport?: unknown }).visualViewport;
      }
    }
  });

  it("localizes accessible labels and buttons in zh-CN", async () => {
    await setLanguage("zh-CN");

    render(
      <AnotherMeArrivedBanner
        arrivals={[firstArrival]}
        onDismiss={vi.fn()}
        onOpen={vi.fn()}
        position="top-right"
      />,
    );

    const region = screen.getByRole("complementary", {
      name: zhCN.roomList.anotherMeArrived,
    });
    expect(
      within(region).getByRole("button", { name: zhCN.common.open }),
    ).toBeVisible();
    expect(
      within(region).getByRole("button", { name: zhCN.roomList.dismiss }),
    ).toBeVisible();
  });

  it("R5 P1-1: safe-slot layout accounts for rendered slot height with zero oscillation across 420x300, 420x340, 420x380, and 420x420", () => {
    const surface = document.createElement("div");
    surface.className = "app-work-surface";
    const safeSlot = document.createElement("aside");
    safeSlot.className = "another-me-arrived-safe-slot";
    safeSlot.dataset.testid = "another-me-arrived-banner";
    const pageCard = document.createElement("div");
    pageCard.className = "app-page-card";
    const header = document.createElement("header");
    header.className = "room-header";
    const composer = document.createElement("div");
    composer.className = "room-composer-dock";
    pageCard.append(header, composer);
    surface.append(safeSlot, pageCard);
    document.body.append(surface);

    const originalInnerWidth = Object.getOwnPropertyDescriptor(
      window,
      "innerWidth",
    );
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 420,
    });

    try {
      // Simulate uniform composer height cap (max-height = H - 56 - 120) with 5-line draft (188px) + 68px chrome.
      const cases = [
        { composerH: 192, expectedFloating: "top", height: 300 },
        { composerH: 232, expectedFloating: "top", height: 340 },
        { composerH: 256, expectedFloating: null, height: 380 },
        { composerH: 256, expectedFloating: null, height: 420 },
      ] as const;

      for (const c of cases) {
        mockRect(surface, domRect(0, 0, 420, c.height));
        // Frame 0: floating (safe slot not rendered)
        mockRect(safeSlot, domRect(0, 0, 0, 0));
        mockRect(header, domRect(0, 0, 420, 56));
        mockRect(
          composer,
          domRect(0, c.height - c.composerH, 420, c.composerH),
        );
        const floatingEval = computeFloatingArrivalLayout(surface, {
          wasInFlowSafeSlot: false,
        });
        expect(floatingEval?.flowSafeSlot).toBe(c.expectedFloating);

        if (c.expectedFloating === "top") {
          // Frame 1: safe slot (45px) mounted in top flex flow -> shifts header down 45px, composer stays same height!
          mockRect(safeSlot, domRect(0, 0, 420, 45));
          mockRect(header, domRect(0, 45, 420, 56));
          mockRect(
            composer,
            domRect(0, c.height - c.composerH, 420, c.composerH),
          );
          const inSlotEval = computeFloatingArrivalLayout(surface, {
            wasInFlowSafeSlot: true,
          });
          expect(inSlotEval?.flowSafeSlot).toBe("top");
        }
      }

      // Transition from 420x300 (in top safe slot) up to 420x420 -> cleanly exits safe slot and stays floating!
      mockRect(surface, domRect(0, 0, 420, 420));
      mockRect(safeSlot, domRect(0, 0, 420, 45));
      mockRect(header, domRect(0, 45, 420, 56));
      mockRect(composer, domRect(0, 420 - 256, 420, 256));
      const exitEval = computeFloatingArrivalLayout(surface, {
        wasInFlowSafeSlot: true,
      });
      expect(exitEval?.flowSafeSlot).toBeNull();
      expect(exitEval?.maxHeight).toBe(90);

      // Next frame after exit (floating): stays floating with identical 90px room!
      mockRect(safeSlot, domRect(0, 0, 0, 0));
      mockRect(header, domRect(0, 0, 420, 56));
      mockRect(composer, domRect(0, 420 - 256, 420, 256));
      const settledEval = computeFloatingArrivalLayout(surface, {
        wasInFlowSafeSlot: false,
      });
      expect(settledEval?.flowSafeSlot).toBeNull();
      expect(settledEval?.maxHeight).toBe(90);
    } finally {
      if (originalInnerWidth) {
        Object.defineProperty(window, "innerWidth", originalInnerWidth);
      }
      surface.remove();
    }
  });

  it("R5 P2-1: skips content-visibility:hidden, explicit zero-size, clipped zero-size ancestors, and layout-collapsed 0x0 elements while preserving activeElement verification", () => {
    const view = render(
      <div className="app-work-surface" data-testid="r5-p2-1-surface">
        <header className="room-header">
          <button data-testid="visible-header-btn" type="button">
            Visible Header Action
          </button>
        </header>
        <div style={{ contentVisibility: "hidden" }}>
          <div className="room-composer-dock">
            <textarea
              aria-label="Content-visibility hidden draft"
              data-testid="cv-hidden-composer"
            />
          </div>
        </div>
        <div style={{ height: "0px", overflow: "hidden" }}>
          <div className="room-composer-dock">
            <textarea
              aria-label="Clipped zero-height ancestor draft"
              data-testid="clipped-zero-ancestor-composer"
            />
          </div>
        </div>
        <div className="room-composer-dock">
          <textarea
            aria-label="Zero-height composer"
            data-testid="zero-size-composer"
            style={{ height: "0px" }}
          />
        </div>
        <div className="room-composer-dock">
          <textarea
            aria-label="Layout-collapsed 0x0 composer"
            data-testid="layout-zero-composer"
          />
        </div>
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    // Enable layout-engine rect checks by mocking non-zero documentElement box,
    // leaving layout-zero-composer at 0x0 while visible-header-btn has a real box.
    const docEl = document.documentElement;
    const origDocRect = docEl.getBoundingClientRect.bind(docEl);
    mockRect(docEl, domRect(0, 0, 1280, 800));
    const visibleBtn = screen.getByTestId("visible-header-btn");
    mockRect(visibleBtn, domRect(10, 10, 120, 32));
    vi.spyOn(visibleBtn, "getClientRects").mockReturnValue([
      domRect(10, 10, 120, 32),
    ] as unknown as DOMRectList);

    const layoutZeroComposer = screen.getByTestId("layout-zero-composer");
    mockRect(layoutZeroComposer, domRect(0, 0, 0, 0));

    try {
      const dismissBtn = screen.getByRole("button", { name: "Dismiss" });
      dismissBtn.focus();
      fireEvent.keyDown(dismissBtn, { key: "Escape" });

      view.rerender(
        <div className="app-work-surface" data-testid="r5-p2-1-surface">
          <header className="room-header">
            <button data-testid="visible-header-btn" type="button">
              Visible Header Action
            </button>
          </header>
          <div style={{ contentVisibility: "hidden" }}>
            <div className="room-composer-dock">
              <textarea
                aria-label="Content-visibility hidden draft"
                data-testid="cv-hidden-composer"
              />
            </div>
          </div>
          <div style={{ height: "0px", overflow: "hidden" }}>
            <div className="room-composer-dock">
              <textarea
                aria-label="Clipped zero-height ancestor draft"
                data-testid="clipped-zero-ancestor-composer"
              />
            </div>
          </div>
          <div className="room-composer-dock">
            <textarea
              aria-label="Zero-height composer"
              data-testid="zero-size-composer"
              style={{ height: "0px" }}
            />
          </div>
          <div className="room-composer-dock">
            <textarea
              aria-label="Layout-collapsed 0x0 composer"
              data-testid="layout-zero-composer"
            />
          </div>
          <AnotherMeArrivedBanner
            arrivals={[]}
            onDismiss={vi.fn()}
            onOpen={vi.fn()}
            position="top-right"
          />
        </div>,
      );

      expect(document.activeElement).toBe(visibleBtn);
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      Object.defineProperty(docEl, "getBoundingClientRect", {
        configurable: true,
        value: origDocRect,
      });
      view.unmount();
    }
  });

  it("R5 P2-2: hands focus cleanly across reflow to portaled safe slot and banner unmount without dropping to body or stealing legitimate external focus", async () => {
    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="r5-p2-2-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="r5-p2-2-header" />
            <div className="room-composer-dock" data-testid="r5-p2-2-composer">
              <textarea
                aria-label="Room draft"
                data-testid="r5-p2-2-textarea"
              />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    const textarea = screen.getByTestId("r5-p2-2-textarea");
    textarea.focus();

    // Focus the Open button on the floating card, recording textarea as pre-banner focus.
    const floatingOpenBtn = screen.getAllByRole("button", { name: "Open" })[0]!;
    fireEvent.focus(floatingOpenBtn, { relatedTarget: textarea });
    floatingOpenBtn.focus();
    expect(document.activeElement).toBe(floatingOpenBtn);

    // Reflow into 420x300 top safe slot (portaled <aside> replaces floating <aside>).
    // Focus MUST hand off into the surviving safe-slot Open button rather than dropping to document.body!
    mockRect(screen.getByTestId("r5-p2-2-surface"), domRect(0, 0, 420, 300));
    mockRect(screen.getByTestId("r5-p2-2-header"), domRect(0, 0, 420, 56));
    mockRect(screen.getByTestId("r5-p2-2-composer"), domRect(0, 74, 420, 226));
    fireEvent(window, new Event("resize"));

    await vi.waitFor(() => {
      const banner = screen.getByTestId("another-me-arrived-banner");
      expect(banner).toHaveAttribute("data-safe-slot", "top");
      const safeSlotOpen = within(banner).getByRole("button", { name: "Open" });
      expect(document.activeElement).toBe(safeSlotOpen);
    });

    // If arrivals clear externally while focus is inside the safe slot, focus rescues back to textarea!
    view.rerender(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="r5-p2-2-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="r5-p2-2-header" />
            <div className="room-composer-dock" data-testid="r5-p2-2-composer">
              <textarea
                aria-label="Room draft"
                data-testid="r5-p2-2-textarea"
              />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );
    expect(document.activeElement).toBe(textarea);

    // Verify Escape preventDefault + stopPropagation on compact entry as well.
    view.rerender(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="r5-p2-2-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="r5-p2-2-header" />
            <div className="room-composer-dock" data-testid="r5-p2-2-composer">
              <textarea
                aria-label="Room draft"
                data-testid="r5-p2-2-textarea"
              />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    const openBtn = await screen.findByRole("button", { name: "Open" });
    fireEvent.focus(openBtn, { relatedTarget: textarea });
    openBtn.focus();
    const escEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    openBtn.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    view.unmount();
  });

  it("R6 F5: rejects candidates inside zero-axis overflow:auto or overflow:scroll ancestors even when child has a non-zero rect", () => {
    const { getByTestId, unmount } = render(
      <div className="app-shell">
        <div
          data-testid="auto-collapsed-ancestor"
          style={{ height: "0px", overflowY: "auto" }}
        >
          <button data-testid="auto-child" type="button">
            Hidden in auto
          </button>
        </div>
        <div
          data-testid="scroll-collapsed-ancestor"
          style={{ overflowX: "scroll" }}
        >
          <button data-testid="scroll-child" type="button">
            Hidden in scroll
          </button>
        </div>
        <main>
          <button data-testid="visible-fallback" type="button">
            Visible action
          </button>
        </main>
      </div>,
    );

    const autoAncestor = getByTestId("auto-collapsed-ancestor");
    const autoChild = getByTestId("auto-child");
    const scrollAncestor = getByTestId("scroll-collapsed-ancestor");
    const scrollChild = getByTestId("scroll-child");
    const visibleFallback = getByTestId("visible-fallback");

    // Both children report non-zero rects, while their auto/scroll ancestors have zero height or zero width.
    mockRect(autoAncestor, domRect(0, 0, 240, 0));
    mockRect(autoChild, domRect(0, 0, 120, 32));
    mockRect(scrollAncestor, domRect(0, 0, 0, 48));
    mockRect(scrollChild, domRect(0, 0, 120, 32));
    mockRect(visibleFallback, domRect(0, 60, 120, 32));

    expect(
      restoreArrivalFocus({
        aside: null,
        container: document.body,
        fallback: autoChild,
        neighborId: null,
        preferAction: "open",
      }),
    ).toBe(true);
    expect(document.activeElement).toBe(visibleFallback);

    visibleFallback.blur();
    expect(
      restoreArrivalFocus({
        aside: null,
        container: document.body,
        fallback: scrollChild,
        neighborId: null,
        preferAction: "open",
      }),
    ).toBe(true);
    expect(document.activeElement).toBe(visibleFallback);
    unmount();
  });

  it("R6 F6: does not steal focus back after user intentionally blurs to blank space / document.body before clear, reflow, or unmount", async () => {
    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="f6-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="f6-header" />
            <div className="room-composer-dock" data-testid="f6-composer">
              <textarea aria-label="Room draft" data-testid="f6-textarea" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    mockRect(screen.getByTestId("f6-surface"), domRect(0, 0, 1280, 800));
    mockRect(screen.getByTestId("f6-header"), domRect(0, 0, 1280, 56));
    mockRect(screen.getByTestId("f6-composer"), domRect(0, 700, 1280, 100));
    fireEvent(window, new Event("resize"));

    const textarea = screen.getByTestId("f6-textarea");
    textarea.focus();

    const openBtn = screen.getAllByRole("button", { name: "Open" })[0]!;
    fireEvent.focus(openBtn, { relatedTarget: textarea });
    openBtn.focus();
    expect(document.activeElement).toBe(openBtn);

    // User intentionally clicks blank space / blurs to document.body while the button is still mounted.
    fireEvent.blur(openBtn, { relatedTarget: null });
    openBtn.blur();
    expect(document.activeElement).toBe(document.body);

    // 1. Reflowing into safe-slot MUST NOT steal focus away from document.body.
    mockRect(screen.getByTestId("f6-surface"), domRect(0, 0, 420, 300));
    mockRect(screen.getByTestId("f6-header"), domRect(0, 0, 420, 56));
    mockRect(screen.getByTestId("f6-composer"), domRect(0, 74, 420, 226));
    fireEvent(window, new Event("resize"));
    await vi.waitFor(() => {
      expect(screen.getByTestId("another-me-arrived-banner")).toHaveAttribute(
        "data-safe-slot",
        "top",
      );
    });
    expect(document.activeElement).toBe(document.body);

    // 2. Clearing arrivals MUST NOT steal focus back to textarea.
    view.rerender(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="f6-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="f6-header" />
            <div className="room-composer-dock" data-testid="f6-composer">
              <textarea aria-label="Room draft" data-testid="f6-textarea" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );
    expect(document.activeElement).toBe(document.body);

    // 3. Re-mount, focus banner, intentionally blur to body, then unmount -> MUST NOT steal focus!
    view.rerender(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="f6-surface"
      >
        <div className="contents" data-arrival-top-slot="" />
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="f6-header" />
            <div className="room-composer-dock" data-testid="f6-composer">
              <textarea aria-label="Room draft" data-testid="f6-textarea" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );
    const reOpen = await screen.findByRole("button", { name: "Open" });
    fireEvent.focus(reOpen, { relatedTarget: textarea });
    reOpen.focus();
    fireEvent.blur(reOpen, { relatedTarget: null });
    reOpen.blur();
    expect(document.activeElement).toBe(document.body);

    view.unmount();
    expect(document.activeElement).toBe(document.body);
  });

  it("R6 F7: hands focus from unmounted 2nd card Open button to surviving 1st card Open button when same-list available height shrinks 300 -> 195 (visible 2 -> 1)", async () => {
    const view = render(
      <div
        className="app-work-surface relative flex flex-col"
        data-testid="f7-surface"
      >
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" data-testid="f7-header" />
            <div className="room-composer-dock" data-testid="f7-composer">
              <textarea aria-label="Room draft" data-testid="f7-textarea" />
            </div>
          </main>
        </div>
        <AnotherMeArrivedBanner
          arrivals={[thirdArrival, secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />
      </div>,
    );

    const surface = screen.getByTestId("f7-surface");
    const header = screen.getByTestId("f7-header");
    const composer = screen.getByTestId("f7-composer");

    // Start at available height ~300px (header 56 + gap 12 = 68 top; composer top 378 - 10 = 368 bottom -> maxHeight = 300):
    // 2 cards fit in collapsed view (+ "1 more" toggle).
    mockRect(surface, domRect(0, 0, 1280, 500));
    mockRect(header, domRect(0, 0, 1280, 56));
    mockRect(composer, domRect(0, 378, 1280, 122));
    fireEvent(window, new Event("resize"));

    await vi.waitFor(() => {
      expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(2);
    });

    // Focus the 2nd visible card's Open button!
    const cardsBefore = screen.getAllByTestId("another-me-arrived-card");
    const card1Open = within(cardsBefore[0]!).getByRole("button", {
      name: "Open",
    });
    const card2Open = within(cardsBefore[1]!).getByRole("button", {
      name: "Open",
    });
    fireEvent.focus(card2Open, {
      relatedTarget: screen.getByTestId("f7-textarea"),
    });
    card2Open.focus();
    expect(document.activeElement).toBe(card2Open);

    // Shrink available height from 300px -> 195px (composer top 273 - 10 = 263; 263 - 68 = 195px):
    // stays in the SAME floating card list, shrinking visible cards 2 -> 1 and unmounting card2Open!
    mockRect(surface, domRect(0, 0, 1280, 395));
    mockRect(composer, domRect(0, 273, 1280, 122));
    fireEvent(window, new Event("resize"));

    await vi.waitFor(() => {
      expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(1);
    });
    expect(document.activeElement).toBe(card1Open);
    expect(document.activeElement).not.toBe(document.body);
    view.unmount();
  });

  it("R8 P1-B: renders an operable single-row compact bottom banner on ultra-short viewports (<= 360px) while preserving full bottom banner on normal viewports", () => {
    const originalInnerHeight = window.innerHeight;
    const onOpen = vi.fn();
    const onDismissAll = vi.fn();
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 300,
    });
    try {
      const view = render(
        <AnotherMeArrivedBanner
          arrivals={[thirdArrival, secondArrival, firstArrival]}
          onDismiss={vi.fn()}
          onDismissAll={onDismissAll}
          onOpen={onOpen}
          position="bottom"
        />,
      );
      const banner = screen.getByTestId("another-me-arrived-banner");
      expect(banner).toHaveAttribute("data-notification-position", "bottom");
      expect(banner).toHaveAttribute("data-compact-entry", "true");
      expect(banner).toHaveAttribute("data-dismiss-scope", "all");
      expect(banner.textContent).toContain("Another Me");
      expect(banner.textContent).toContain("3");
      fireEvent.click(within(banner).getByRole("button", { name: "Open" }));
      expect(onOpen).toHaveBeenCalledWith(thirdArrival);
      fireEvent.click(
        within(banner).getByRole("button", { name: /Dismiss all 3/i }),
      );
      expect(onDismissAll).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("R8 P3: clamps 420px layout inside 44px left/right safe-area insets and includes --app-web-topbar-height in first-frame fallback", () => {
    const originalInnerWidth = window.innerWidth;
    const originalGetComputedStyle = window.getComputedStyle;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 420,
    });
    const styleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((el, pseudo) => {
        const base = originalGetComputedStyle(el, pseudo);
        if (
          el instanceof HTMLElement &&
          el.dataset.arrivalSafeAreaProbe === "true"
        ) {
          return new Proxy(base, {
            get(target, prop) {
              if (prop === "paddingLeft") return "44px";
              if (prop === "paddingRight") return "44px";
              if (prop === "paddingTop") return "0px";
              if (prop === "paddingBottom") return "0px";
              const value = Reflect.get(target, prop);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return base;
      });

    try {
      // 1. Pre-measure first-frame fallback (container rect 0x0) includes web topbar and safe-area-inset-left/right.
      const fallbackView = render(
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={vi.fn()}
          onOpen={vi.fn()}
          position="top-right"
        />,
      );
      const fallbackAside = screen.getByTestId("another-me-arrived-banner");
      expect(fallbackAside.style.top).toContain("--app-web-topbar-height");
      expect(fallbackAside.style.top).toContain("safe-area-inset-top");
      expect(fallbackAside.style.maxHeight).toContain(
        "--app-web-topbar-height",
      );
      expect(fallbackAside.style.maxHeight).toContain("safe-area-inset-bottom");
      fallbackView.unmount();

      // 2. Measured layout on 420px container with 44px left/right safe areas clamps strictly inside [44, 376].
      const surface = document.createElement("div");
      surface.className = "app-work-surface";
      const header = document.createElement("header");
      header.className = "room-header";
      surface.appendChild(header);
      document.body.appendChild(surface);
      mockRect(surface, domRect(0, 0, 420, 600));
      mockRect(header, domRect(0, 0, 420, 56));
      try {
        const layout = computeFloatingArrivalLayout(surface);
        expect(layout).not.toBeNull();
        // right = 44 (safe right) + 12 (edgePad) = 56; leftBound = 44 + 12 = 56; width = 420 - 112 = 308
        expect(layout!.right).toBe(56);
        expect(layout!.width).toBe(308);
        const cardRight = 420 - layout!.right;
        const cardLeft = cardRight - layout!.width;
        expect(cardLeft).toBeGreaterThanOrEqual(44);
        expect(cardRight).toBeLessThanOrEqual(420 - 44);
      } finally {
        surface.remove();
      }
    } finally {
      styleSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });
});
