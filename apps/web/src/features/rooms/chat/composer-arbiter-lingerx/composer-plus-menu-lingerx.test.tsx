// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ComposerActiveSelectionChips,
  ComposerPlusMenuLingerx,
} from "../composer-plus-menu-lingerx";
import { ComposerEaveStrip } from "./composer-eave-strip";

afterEach(() => {
  cleanup();
});

describe("ComposerPlusMenuLingerx", () => {
  it("groups attachments, doc reference, templates, target computer, privacy shield, jury, expand writing, and prompt optimize into one menu", () => {
    const onAttachFiles = vi.fn();
    const onReferenceDocument = vi.fn();
    const onOpenTemplates = vi.fn();
    const onSelectComputer = vi.fn();
    const onOpenPrivacy = vi.fn();
    const onOpenJury = vi.fn();
    const onExpandWriting = vi.fn();
    const onOptimize = vi.fn();

    render(
      <ComposerPlusMenuLingerx
        computer={{
          automaticLabel: "Use the Agent’s computer",
          items: [
            {
              id: "comp_studio_1234",
              label: "Mac Studio",
              onSelect: onSelectComputer,
              online: true,
              selected: false,
              shortId: "dio_1234",
            },
          ],
          offlineLabel: "Offline",
          onSelectAutomatic: vi.fn(),
          onlineLabel: "Online",
        }}
        onAttachFiles={onAttachFiles}
        onExpandWriting={onExpandWriting}
        onOpenJury={onOpenJury}
        onOpenTemplates={onOpenTemplates}
        onReferenceDocument={onReferenceDocument}
        privacy={{
          attention: false,
          available: true,
          isDirect: false,
          isPaused: false,
          isStrict: true,
          onOpen: onOpenPrivacy,
        }}
        promptOptimize={{
          available: true,
          canUndo: false,
          disabled: false,
          hasDraft: true,
          onOptimize,
          onUndo: vi.fn(),
          optimizing: false,
        }}
      />,
    );

    const trigger = screen.getByTestId("composer-plus-menu-trigger");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Upload files or images" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Reference a document/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Insert a template/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Target computer/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Privacy Shield & Airlock/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Ask Local Jury" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Expand writing" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Refine wording" }),
    ).toBeVisible();

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Upload files or images" }),
    );
    expect(onAttachFiles).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand writing" }));
    expect(onExpandWriting).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Privacy Shield & Airlock/ }),
    );
    expect(onOpenPrivacy).toHaveBeenCalledTimes(1);
  });
});

describe("ComposerActiveSelectionChips", () => {
  it("stays unmounted at rest and renders removable chips for non-default selections", () => {
    const { container, rerender } = render(<ComposerActiveSelectionChips />);
    expect(container.firstChild).toBeNull();

    const onClearComputer = vi.fn();
    const onOpenPrivacy = vi.fn();
    const onUndoOptimize = vi.fn();

    rerender(
      <ComposerActiveSelectionChips
        privacyChip={{
          label: "Privacy: Strict",
          onOpen: onOpenPrivacy,
          tone: "success",
        }}
        promptOptimizeUndo={{ onUndo: onUndoOptimize }}
        targetComputer={{
          id: "comp_mbp_travel",
          label: "MacBook Pro",
          onClear: onClearComputer,
          shortId: "p_travel",
        }}
      />,
    );

    expect(screen.getByTestId("composer-active-computer-chip")).toBeVisible();
    expect(screen.getByTestId("composer-active-privacy-chip")).toBeVisible();
    expect(
      screen.getByTestId("composer-active-undo-optimize-chip"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("composer-active-computer-chip-clear"));
    expect(onClearComputer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("composer-active-privacy-chip"));
    expect(onOpenPrivacy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("composer-active-undo-optimize-chip"));
    expect(onUndoOptimize).toHaveBeenCalledTimes(1);
  });
});

describe("ComposerEaveStrip", () => {
  it("shows queue progression controls for deferrable eaves and hides them for blocking privacy guards", () => {
    const onDefer = vi.fn();
    const { rerender } = render(
      <ComposerEaveStrip
        activeEave={{
          deferrable: true,
          kind: "queued_messages",
          tier: "queued_messages",
          token: "queued_messages:q1",
        }}
        onDeferCurrent={onDefer}
        queuedCount={2}
      >
        <span>2 queued messages</span>
      </ComposerEaveStrip>,
    );

    const strip = screen.getByTestId("composer-eave-strip");
    expect(strip).toHaveAttribute("data-composer-eave-kind", "queued_messages");
    expect(strip).toHaveAttribute("data-composer-eave-queued-count", "2");
    const nextBtn = screen.getByTestId("composer-eave-next");
    expect(nextBtn).toHaveTextContent("+2 more");
    fireEvent.click(nextBtn);
    expect(onDefer).toHaveBeenCalledTimes(1);

    rerender(
      <ComposerEaveStrip
        activeEave={{
          deferrable: false,
          kind: "high_risk_send_guard",
          tier: "privacy_airlock",
          token: "high_risk_send_guard",
        }}
        onDeferCurrent={onDefer}
        queuedCount={3}
      >
        <span>High-risk secret detected</span>
      </ComposerEaveStrip>,
    );
    expect(screen.queryByTestId("composer-eave-next")).toBeNull();
    expect(screen.queryByTestId("composer-eave-defer")).toBeNull();
  });
});
