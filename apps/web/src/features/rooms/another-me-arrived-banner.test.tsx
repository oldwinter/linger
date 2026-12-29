import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { AnotherMeArrival } from "./another-me-arrived";
import { AnotherMeArrivedBanner } from "./another-me-arrived-banner";
import {
  computeCollapsedVisibleCount,
  computeFloatingArrivalLayout,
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

    // Mount banner with first arrival while composer already owns focus.
    rerender(<Harness arrivals={[firstArrival]} mounted={true} />);
    expect(document.activeElement).toBe(composer);

    // Stack second arrival while composer still owns focus.
    rerender(
      <Harness arrivals={[secondArrival, firstArrival]} mounted={true} />,
    );
    expect(document.activeElement).toBe(composer);

    // Switch position to bottom while composer still owns focus.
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

    // Persistent polite live region mounts even before any arrival appears,
    // using aria-live="polite" without introducing an extra role="status".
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

    // Dismissing top card (shifting firstArrival to slot 0) must NOT falsely
    // re-announce firstArrival in the live region.
    const textBeforeDismiss = liveRegion.textContent;
    rerender(
      <AnotherMeArrivedBanner
        arrivals={[firstArrival]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );
    expect(liveRegion.textContent).toBe(textBeforeDismiss);

    // A brand-new messageId with identical text to the last announced message
    // MUST still mutate the live region text so assistive tech announces it.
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

  it("restores focus to the surviving neighbor card and then original element on Escape or keyboard dismiss", () => {
    const windowKeyDown = vi.fn();
    window.addEventListener("keydown", windowKeyDown);

    function StatefulHarness({
      initial = [thirdArrival, secondArrival, firstArrival],
      position = "top-right",
    }: {
      initial?: readonly AnotherMeArrival[];
      position?: ArrivalNotificationPosition;
    }) {
      const [items, setItems] = useState<readonly AnotherMeArrival[]>(initial);
      return (
        <div>
          <textarea aria-label="Composer" defaultValue="Drafting reply" />
          {items.length > 0 ? (
            <AnotherMeArrivedBanner
              arrivals={items}
              onDismiss={(id) =>
                setItems((prev) => prev.filter((item) => item.messageId !== id))
              }
              onDismissAll={() => setItems([])}
              onOpen={vi.fn()}
              position={position}
            />
          ) : null}
        </div>
      );
    }

    try {
      const { unmount } = render(<StatefulHarness />);
      const composer = screen.getByRole("textbox", { name: "Composer" });
      composer.focus();
      expect(document.activeElement).toBe(composer);

      // Move focus from composer into the first card's Open button.
      const firstCardOpen = within(
        screen.getAllByTestId("another-me-arrived-card")[0]!,
      ).getByRole("button", { name: "Open" });
      fireEvent.focus(firstCardOpen, { relatedTarget: composer });
      firstCardOpen.focus();

      // Press Escape -> dismisses msg-3 without bubbling, moves focus to msg-2's Open button.
      fireEvent.keyDown(firstCardOpen, { key: "Escape" });
      expect(windowKeyDown).not.toHaveBeenCalled();
      const cardsAfterFirst = screen.getAllByTestId("another-me-arrived-card");
      expect(cardsAfterFirst).toHaveLength(2);
      expect(document.activeElement).toBe(
        within(cardsAfterFirst[0]!).getByRole("button", { name: "Open" }),
      );

      // Keyboard-activate Dismiss (detail === 0) on msg-2 -> moves focus to msg-1's Dismiss button.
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

      // Dismiss last card via Escape -> banner unmounts and focus returns to composer.
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByTestId("another-me-arrived-banner")).toBeNull();
      expect(document.activeElement).toBe(composer);
      unmount();

      // Bottom banner Escape also restores original focus.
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

  it("measures available space to clear header, voice capsule, docked right sidebar, scroll-to-latest button, meeting carry bar, maximized/narrow toolbars, and ignores non-chat textareas", async () => {
    const container = document.createElement("div");
    container.className = "app-work-surface relative flex flex-col";
    container.innerHTML = `
      <div class="app-page-card">
        <div data-testid="voice-call-shell-capsule"></div>
        <main class="app-room-surface">
          <header class="room-header"></header>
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
      <section aria-label="Meeting still playing"><audio></audio></section>
    `;
    document.body.appendChild(container);

    try {
      const voiceCapsule = container.querySelector(
        '[data-testid="voice-call-shell-capsule"]',
      )!;
      const roomSurface = container.querySelector(".app-room-surface")!;
      const header = container.querySelector(".room-header")!;
      const jumpBtn = container.querySelector("button[data-agent-working]")!;
      const composer = container.querySelector(".room-composer-dock")!;
      const textarea = container.querySelector("textarea")!;
      const rightSidebar = container.querySelector(".panel-sidebar")!;
      const panelToolbar = container.querySelector(
        '[data-testid="panel-tab-toolbar"]',
      )!;
      const carryBar = container.querySelector("section")!;

      // Desktop short window (1280x520) with 44px voice capsule, 44px header,
      // 320px docked right sidebar, 36px JumpToLatestButton above composer,
      // and 180px multi-line composer dock.
      mockRect(container, domRect(320, 44, 960, 476));
      mockRect(voiceCapsule, domRect(320, 44, 960, 44));
      mockRect(roomSurface, domRect(320, 88, 640, 432));
      mockRect(header, domRect(320, 88, 640, 44));
      mockRect(rightSidebar, domRect(960, 88, 320, 432));
      mockRect(panelToolbar, domRect(960, 88, 320, 44));
      mockRect(jumpBtn, domRect(892, 288, 36, 36));
      mockRect(composer, domRect(320, 336, 640, 180));
      mockRect(textarea, domRect(340, 348, 600, 120));
      mockRect(carryBar, domRect(0, 0, 0, 0));

      const desktopLayout = computeFloatingArrivalLayout(container);
      expect(desktopLayout).not.toBeNull();
      // Clears both voice capsule (44px) and room header (44px) + 12px gap => 100px.
      expect(desktopLayout!.top).toBe(100);
      // Shifts left of 320px right sidebar + 16px edge pad => 336px.
      expect(desktopLayout!.right).toBe(336);
      // Responsive desktop width stays compact (280px on 608px available column).
      expect(desktopLayout!.width).toBe(280);
      // Stays >= 10px above JumpToLatestButton (relTop = 288 - 44 = 244 -> bottomLimit = 234 -> maxHeight = 134px).
      expect(desktopLayout!.maxHeight).toBe(134);
      expect(desktopLayout!.minimalEntry).toBe(false);
      expect(desktopLayout!.top + desktopLayout!.maxHeight).toBeLessThanOrEqual(
        288 - 44 - 10,
      );

      // Medium 1280x520 Web work-surface (826px wide with left nav, no right sidebar):
      // card width stays <= 290px so centered Chinese timestamp (right edge ~497px) is unclipped.
      mockRect(container, domRect(454, 44, 826, 476));
      mockRect(voiceCapsule, domRect(0, 0, 0, 0));
      mockRect(roomSurface, domRect(454, 44, 826, 476));
      mockRect(header, domRect(454, 44, 826, 56));
      mockRect(rightSidebar, domRect(0, 0, 0, 0));
      mockRect(panelToolbar, domRect(0, 0, 0, 0));
      mockRect(jumpBtn, domRect(0, 0, 0, 0));
      mockRect(composer, domRect(454, 340, 826, 180));
      mockRect(textarea, domRect(470, 352, 794, 120));
      const mediumWebLayout = computeFloatingArrivalLayout(container);
      expect(mediumWebLayout).not.toBeNull();
      expect(mediumWebLayout!.width).toBeLessThanOrEqual(290);
      expect(
        826 - mediumWebLayout!.right - mediumWebLayout!.width,
      ).toBeGreaterThan(500);

      // Real MeetingCarryBar (<section><audio /></section> with no data-testid)
      // docked at the bottom of .app-work-surface clamps maxHeight above it.
      mockRect(composer, domRect(0, 0, 0, 0));
      mockRect(textarea, domRect(0, 0, 0, 0));
      mockRect(carryBar, domRect(454, 464, 826, 56));
      const withCarryBar = computeFloatingArrivalLayout(container);
      expect(withCarryBar).not.toBeNull();
      expect(withCarryBar!.top + withCarryBar!.maxHeight).toBeLessThanOrEqual(
        464 - 44 - 10,
      );

      // Maximized detail panel (.panel-sidebar[data-maximized="true"]) clears its top toolbar!
      rightSidebar.setAttribute("data-maximized", "true");
      mockRect(roomSurface, domRect(0, 0, 0, 0));
      mockRect(header, domRect(0, 0, 0, 0));
      mockRect(carryBar, domRect(0, 0, 0, 0));
      mockRect(rightSidebar, domRect(454, 44, 826, 476));
      mockRect(panelToolbar, domRect(454, 44, 826, 48));
      const maximizedLayout = computeFloatingArrivalLayout(container);
      expect(maximizedLayout).not.toBeNull();
      expect(maximizedLayout!.right).toBe(16);
      // Must start below the 48px maximized panel toolbar (+ 12px gap => 60px).
      expect(maximizedLayout!.top).toBe(60);
      rightSidebar.removeAttribute("data-maximized");

      // Non-chat textarea (e.g. Settings page inside .app-page-card, outside
      // .app-room-surface/.room-composer-dock) must NOT shrink floating maxHeight.
      const settingsContainer = document.createElement("div");
      settingsContainer.className = "app-work-surface relative flex flex-col";
      settingsContainer.innerHTML = `
        <div class="app-page-card">
          <div class="settings-form">
            <textarea aria-label="Bio"></textarea>
          </div>
        </div>
      `;
      document.body.appendChild(settingsContainer);
      try {
        const settingsTextarea = settingsContainer.querySelector("textarea")!;
        mockRect(settingsContainer, domRect(320, 44, 960, 600));
        mockRect(settingsTextarea, domRect(400, 120, 600, 160));
        const settingsLayout = computeFloatingArrivalLayout(settingsContainer);
        expect(settingsLayout).not.toBeNull();
        expect(settingsLayout!.minimalEntry).toBe(false);
        expect(settingsLayout!.maxHeight).toBeGreaterThan(500);
      } finally {
        settingsContainer.remove();
      }

      // 640-767px viewport: touch-sized 44px .ui-button-compact and measured card height
      // are respected when deciding collapse count.
      const originalInnerWidth = Object.getOwnPropertyDescriptor(
        window,
        "innerWidth",
      );
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 700,
      });
      try {
        mockRect(container, domRect(0, 0, 700, 480));
        mockRect(roomSurface, domRect(0, 0, 700, 480));
        mockRect(header, domRect(0, 0, 700, 56));
        mockRect(rightSidebar, domRect(0, 0, 0, 0));
        mockRect(panelToolbar, domRect(0, 0, 0, 0));
        mockRect(composer, domRect(0, 300, 700, 180));
        const midViewportLayout = computeFloatingArrivalLayout(container);
        expect(midViewportLayout).not.toBeNull();
        expect(midViewportLayout!.isNarrow).toBe(false);
        expect(midViewportLayout!.touchSizedButtons).toBe(true);
        // 222px available cannot fit 2 touch-height (116px) cards + gap -> collapses to 1.
        expect(computeCollapsedVisibleCount(2, midViewportLayout)).toBe(1);
        // Passing real measured card height (132px) also drives collapse cleanly.
        expect(computeCollapsedVisibleCount(2, midViewportLayout, 132)).toBe(1);
      } finally {
        if (originalInnerWidth) {
          Object.defineProperty(window, "innerWidth", originalInnerWidth);
        }
      }

      // Narrow short window (420x500) + overflow toggle Escape stops propagation
      // and restores focus cleanly to the composer.
      const windowKeyDown = vi.fn();
      window.addEventListener("keydown", windowKeyDown);
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 420,
      });
      const shortView = render(
        <div
          className="app-work-surface relative flex flex-col"
          data-testid="short-work-surface"
        >
          <div className="app-page-card">
            <main className="app-room-surface" data-testid="short-room-surface">
              <header className="room-header" data-testid="short-header" />
              <div className="room-composer-dock" data-testid="short-composer">
                <textarea aria-label="Short composer" />
              </div>
            </main>
          </div>
          <AnotherMeArrivedBanner
            arrivals={[thirdArrival, secondArrival, firstArrival]}
            onDismiss={vi.fn()}
            onOpen={vi.fn()}
            position="top-right"
          />
        </div>,
      );
      try {
        mockRect(
          shortView.getByTestId("short-work-surface"),
          domRect(0, 0, 420, 500),
        );
        mockRect(
          shortView.getByTestId("short-room-surface"),
          domRect(0, 0, 420, 500),
        );
        mockRect(shortView.getByTestId("short-header"), domRect(0, 0, 420, 56));
        mockRect(
          shortView.getByTestId("short-composer"),
          domRect(0, 310, 420, 190),
        );
        fireEvent(window, new Event("resize"));

        await vi.waitFor(() =>
          expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(
            1,
          ),
        );
        const shortComposer = screen.getByRole("textbox", {
          name: "Short composer",
        });
        shortComposer.focus();

        const toggle = screen.getByTestId("another-me-arrived-overflow-toggle");
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(toggle).toHaveTextContent("+2 more");

        fireEvent.focus(toggle, { relatedTarget: shortComposer });
        toggle.focus();
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute("aria-expanded", "true");
        expect(toggle).toHaveTextContent("Show fewer");
        expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(
          3,
        );

        // Pressing Escape on expanded toggle stops propagation, collapses back
        // to 1 card, and restores focus to the composer.
        fireEvent.keyDown(toggle, { key: "Escape" });
        expect(windowKeyDown).not.toHaveBeenCalled();
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(
          1,
        );
        expect(document.activeElement).toBe(shortComposer);
      } finally {
        if (originalInnerWidth) {
          Object.defineProperty(window, "innerWidth", originalInnerWidth);
        }
        window.removeEventListener("keydown", windowKeyDown);
        shortView.unmount();
      }
    } finally {
      container.remove();
    }
  });

  it("never skips composer when relTop <= top and falls back to an operable compact entry instead of disappearing at maxHeight=0", async () => {
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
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
          onOpen={onOpen}
          position="top-right"
        />
      </div>,
    );

    try {
      // Extreme short window (420x260): header ends at 56px (`top` would be 64px),
      // while composer rises all the way to y=58px (`relTop <= top`!).
      mockRect(
        view.getByTestId("extreme-work-surface"),
        domRect(0, 0, 420, 260),
      );
      mockRect(view.getByTestId("extreme-room"), domRect(0, 0, 420, 260));
      mockRect(view.getByTestId("extreme-header"), domRect(0, 0, 420, 56));
      mockRect(view.getByTestId("extreme-composer"), domRect(0, 58, 420, 202));

      const layout = computeFloatingArrivalLayout(
        view.getByTestId("extreme-work-surface"),
      );
      expect(layout).not.toBeNull();
      expect(layout!.minimalEntry).toBe(true);
      expect(layout!.maxHeight).toBeGreaterThanOrEqual(40);
      // Positioned strictly above composer (58px) with zero overlap!
      expect(layout!.top + 36).toBeLessThanOrEqual(58);

      fireEvent(window, new Event("resize"));
      const compactEntry = await screen.findByTestId(
        "another-me-arrived-compact-entry",
      );
      expect(compactEntry).toBeVisible();
      expect(compactEntry).toHaveTextContent("+2 more");

      // Both Open and Dismiss remain directly operable inside the compact entry.
      fireEvent.click(
        within(compactEntry).getByRole("button", { name: "Open" }),
      );
      expect(onOpen).toHaveBeenCalledWith(thirdArrival);

      fireEvent.click(
        within(compactEntry).getByRole("button", { name: "Dismiss" }),
      );
      expect(onDismiss).toHaveBeenCalledWith(thirdArrival.messageId);
    } finally {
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
    expect(region).toHaveClass("border-t", "bg-app-surface");
    expect(within(region).queryAllByTestId("another-me-arrived-card")).toEqual(
      [],
    );
    expect(within(region).getByText(secondArrival.text)).toBeVisible();
    expect(within(region).queryByText(firstArrival.text)).toBeNull();

    fireEvent.click(within(region).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(secondArrival);

    fireEvent.click(within(region).getByRole("button", { name: "Dismiss" }));
    expect(onDismissAll).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("cleans up every observer, resize listener, and pending animation frame across toggle, clear, and unmount without observing subtree class/style mutations", () => {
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
        <div className="app-work-surface relative flex flex-col">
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
      // Two scoped observers: panelStateObserver + structuralObserver.
      expect(mutationInstances).toHaveLength(2);
      expect(resizeInstances[0]!.observe).toHaveBeenCalled();

      // Verify neither MutationObserver subscribes to high-frequency class/style mutations!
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
      expect(vvAdd).toHaveBeenCalledTimes(1);
      expect(vvAdd).toHaveBeenCalledWith("resize", expect.any(Function));

      // Trigger resize to queue a pending rAF, then switch to bottom -> must
      // disconnect every observer, remove both listeners, and cancel the rAF.
      fireEvent(window, new Event("resize"));
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(pendingRafs.size).toBe(1);

      rerender(renderTree([firstArrival], "bottom"));
      expect(resizeInstances[0]!.disconnect).toHaveBeenCalledTimes(1);
      expect(mutationInstances[0]!.disconnect).toHaveBeenCalled();
      expect(mutationInstances[1]!.disconnect).toHaveBeenCalledTimes(1);
      expect(cafSpy).toHaveBeenCalledTimes(1);
      expect(pendingRafs.size).toBe(0);
      expect(vvRemove).toHaveBeenCalledTimes(1);
      expect(vvRemove).toHaveBeenCalledWith("resize", vvAdd.mock.calls[0]![1]);

      // Toggle back to top-right -> fresh observers & listeners attach cleanly.
      rerender(renderTree([firstArrival], "top-right"));
      expect(resizeInstances).toHaveLength(2);
      expect(mutationInstances).toHaveLength(4);
      expect(vvAdd).toHaveBeenCalledTimes(2);

      // Clearing arrivals tears down cleanly without leaks.
      rerender(renderTree([], "top-right"));
      expect(resizeInstances[1]!.disconnect).toHaveBeenCalledTimes(1);
      expect(mutationInstances[2]!.disconnect).toHaveBeenCalled();
      expect(mutationInstances[3]!.disconnect).toHaveBeenCalledTimes(1);
      expect(vvRemove).toHaveBeenCalledTimes(2);

      // Re-mount and unmount with a queued rAF -> all resources cleaned up 1:1.
      rerender(renderTree([secondArrival], "top-right"));
      expect(resizeInstances).toHaveLength(3);
      expect(mutationInstances).toHaveLength(6);
      fireEvent(window, new Event("resize"));
      expect(pendingRafs.size).toBe(1);

      unmount();
      expect(resizeInstances[2]!.disconnect).toHaveBeenCalledTimes(1);
      expect(mutationInstances[4]!.disconnect).toHaveBeenCalled();
      expect(mutationInstances[5]!.disconnect).toHaveBeenCalledTimes(1);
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
});
