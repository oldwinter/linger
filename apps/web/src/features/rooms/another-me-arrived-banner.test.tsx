import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { AnotherMeArrival } from "./another-me-arrived";
import { AnotherMeArrivedBanner } from "./another-me-arrived-banner";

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

afterEach(() => {
  resetLanguageForTest();
});

describe("AnotherMeArrivedBanner", () => {
  it("defaults to compact top-right floating cards without stealing focus", () => {
    const onDismiss = vi.fn();
    const onOpen = vi.fn();

    render(
      <div>
        <textarea aria-label="Composer" defaultValue="Drafting reply" />
        <AnotherMeArrivedBanner
          arrivals={[secondArrival, firstArrival]}
          onDismiss={onDismiss}
          onOpen={onOpen}
        />
      </div>,
    );

    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    expect(document.activeElement).toBe(composer);

    const region = screen.getByRole("complementary", {
      name: "Another Me arrived",
    });
    expect(region).toHaveAttribute("data-notification-position", "top-right");
    expect(region).toHaveClass(
      "another-me-arrived-floating",
      "pointer-events-none",
    );
    expect(region).toHaveAttribute("data-desktop-no-drag", "");

    const cards = within(region).getAllByTestId("another-me-arrived-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute("data-message-id", "msg-2");
    expect(cards[1]).toHaveAttribute("data-message-id", "msg-1");
    expect(cards[0]).toHaveClass("pointer-events-auto");

    // Clicking Open on the second card passes its exact arrival.
    fireEvent.click(within(cards[1]!).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith(firstArrival);

    // Clicking Dismiss on the first card passes only its messageId.
    fireEvent.click(within(cards[0]!).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith("msg-2");
  });

  it("dismisses a focused card on Escape without bubbling out of the card", () => {
    const onDismiss = vi.fn();
    const windowKeyDown = vi.fn();
    window.addEventListener("keydown", windowKeyDown);

    try {
      render(
        <AnotherMeArrivedBanner
          arrivals={[firstArrival]}
          onDismiss={onDismiss}
          onOpen={vi.fn()}
          position="top-right"
        />,
      );

      const openBtn = screen.getByRole("button", { name: "Open" });
      openBtn.focus();
      fireEvent.keyDown(openBtn, { key: "Escape" });

      expect(onDismiss).toHaveBeenCalledWith("msg-1");
      expect(windowKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowKeyDown);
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
