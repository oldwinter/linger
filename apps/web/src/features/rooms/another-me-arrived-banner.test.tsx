import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { AnotherMeArrival } from "./another-me-arrived";
import {
  AnotherMeArrivedBanner,
  computeCollapsedVisibleCount,
  computeFloatingArrivalLayout,
} from "./another-me-arrived-banner";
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

  it("defaults to compact top-right floating cards with a separate persistent button-free polite live region", () => {
    const onDismiss = vi.fn();
    const onOpen = vi.fn();

    const { rerender } = render(
      <AnotherMeArrivedBanner
        arrivals={[]}
        onDismiss={onDismiss}
        onOpen={onOpen}
      />,
    );

    // Persistent polite live region mounts even before any arrival appears.
    const liveRegion = screen.getByTestId("another-me-arrived-live-region");
    expect(liveRegion).toHaveAttribute("role", "status");
    expect(liveRegion).toHaveAttribute("aria-live", "polite");
    expect(liveRegion).toHaveTextContent("");
    expect(within(liveRegion).queryAllByRole("button")).toEqual([]);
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

    const region = screen.getByRole("complementary", {
      name: "Another Me arrived",
    });
    expect(region).toHaveAttribute("data-notification-position", "top-right");
    expect(region).toHaveClass(
      "another-me-arrived-floating",
      "pointer-events-none",
    );
    expect(region).toHaveAttribute("data-desktop-no-drag", "");
    // Buttons must not live inside an aria-live / role="status" container.
    expect(within(region).queryByRole("status")).toBeNull();

    const cards = within(region).getAllByTestId("another-me-arrived-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-message-id", "msg-2");
    expect(cards[1]).toHaveAttribute("data-message-id", "msg-1");
    expect(cards[0]).toHaveClass("pointer-events-auto");

    fireEvent.click(within(cards[1]!).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(firstArrival);

    fireEvent.click(within(cards[0]!).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("msg-2");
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

  it("measures available space to clear header, voice capsule, docked right sidebar, and multi-line composer on short windows", async () => {
    const container = document.createElement("div");
    container.className = "app-work-surface relative flex flex-col";
    container.innerHTML = `
      <div class="app-page-card">
        <div data-testid="voice-call-shell-capsule"></div>
        <main class="app-room-surface">
          <header class="room-header"></header>
          <div class="room-composer-dock">
            <textarea></textarea>
          </div>
        </main>
        <aside class="panel-sidebar" data-open="true"></aside>
      </div>
    `;
    document.body.appendChild(container);

    try {
      const voiceCapsule = container.querySelector(
        '[data-testid="voice-call-shell-capsule"]',
      )!;
      const roomSurface = container.querySelector(".app-room-surface")!;
      const header = container.querySelector(".room-header")!;
      const composer = container.querySelector(".room-composer-dock")!;
      const textarea = container.querySelector("textarea")!;
      const rightSidebar = container.querySelector(".panel-sidebar")!;

      // Desktop short window (1280x520) with 44px voice capsule, 44px header,
      // 320px docked right sidebar, and 180px multi-line composer dock.
      mockRect(container, domRect(320, 44, 960, 476));
      mockRect(voiceCapsule, domRect(320, 44, 960, 44));
      mockRect(roomSurface, domRect(320, 88, 640, 432));
      mockRect(header, domRect(320, 88, 640, 44));
      mockRect(rightSidebar, domRect(960, 88, 320, 432));
      mockRect(composer, domRect(320, 336, 640, 180));
      mockRect(textarea, domRect(340, 348, 600, 120));

      const desktopLayout = computeFloatingArrivalLayout(container);
      expect(desktopLayout).not.toBeNull();
      // Clears both voice capsule (44px) and room header (44px) + 12px gap => 100px.
      expect(desktopLayout!.top).toBe(100);
      // Shifts left of 320px right sidebar + 16px edge pad => 336px.
      expect(desktopLayout!.right).toBe(336);
      expect(desktopLayout!.width).toBe(328);
      // Bottom of floating stack stays >= 10px above composer top (292 - 10 - 100 = 182px).
      expect(desktopLayout!.maxHeight).toBe(182);
      expect(desktopLayout!.compact).toBe(true);
      expect(desktopLayout!.top + desktopLayout!.maxHeight).toBeLessThanOrEqual(
        336 - 44 - 10,
      );

      // Narrow short window (420x500) without right sidebar, 56px mobile header,
      // and 190px multi-line composer.
      mockRect(container, domRect(0, 0, 420, 500));
      mockRect(voiceCapsule, domRect(0, 0, 0, 0));
      mockRect(roomSurface, domRect(0, 0, 420, 500));
      mockRect(header, domRect(0, 0, 420, 56));
      mockRect(rightSidebar, domRect(0, 0, 0, 0));
      mockRect(composer, domRect(0, 310, 420, 190));
      mockRect(textarea, domRect(12, 320, 396, 120));

      const narrowLayout = computeFloatingArrivalLayout(container);
      expect(narrowLayout).not.toBeNull();
      expect(narrowLayout!.top).toBe(64);
      expect(narrowLayout!.right).toBe(12);
      expect(narrowLayout!.width).toBe(396);
      expect(narrowLayout!.maxHeight).toBe(236);
      expect(narrowLayout!.compact).toBe(true);
      expect(narrowLayout!.top + narrowLayout!.maxHeight).toBeLessThanOrEqual(
        300,
      );
      expect(computeCollapsedVisibleCount(3, narrowLayout)).toBe(1);
      expect(computeCollapsedVisibleCount(3, desktopLayout)).toBe(1);

      // Render 3 cards inside a mocked short 420x500 work surface to verify
      // collapse/expand toggle keeps all actions reachable.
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
      // Rerender after mocking DOM rects so layout measurement picks up 420x500.
      shortView.rerender(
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
      fireEvent(window, new Event("resize"));

      await vi.waitFor(() =>
        expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(
          1,
        ),
      );
      const toggle = screen.getByTestId("another-me-arrived-overflow-toggle");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle).toHaveTextContent("+2 more");

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(toggle).toHaveTextContent("Show fewer");
      expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(3);

      fireEvent.click(toggle);
      expect(screen.getAllByTestId("another-me-arrived-card")).toHaveLength(1);
      shortView.unmount();
    } finally {
      container.remove();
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
