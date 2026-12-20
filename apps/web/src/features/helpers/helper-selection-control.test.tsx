import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import {
  HelperMessageSelectionControl,
  type DecisionDraftSelection,
  type HelperSnippetDraft,
} from "./helper-selection-control";

interface RectSpec {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function makeRect({ left, top, width, height }: RectSpec): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
    toJSON() {
      return {};
    },
  };
}

function makeRectList(rects: readonly DOMRect[]): DOMRectList {
  const list = [...rects] as unknown as DOMRectList & {
    item: (index: number) => DOMRect | null;
  };
  list.item = (index: number) => rects[index] ?? null;
  return list;
}

let currentRootBounds: RectSpec = {
  left: 260,
  top: 56,
  width: 760,
  height: 660,
};
let currentSelectionRects: RectSpec[] = [
  { left: 312, top: 240, width: 90, height: 20 },
  { left: 404, top: 238, width: 180, height: 24 },
  { left: 312, top: 264, width: 320, height: 20 },
];

beforeEach(() => {
  currentRootBounds = { left: 260, top: 56, width: 760, height: 660 };
  currentSelectionRects = [
    { left: 312, top: 240, width: 90, height: 20 },
    { left: 404, top: 238, width: 180, height: 24 },
    { left: 312, top: 264, width: 320, height: 20 },
  ];
  defineGlobalProperty(Element.prototype, "getBoundingClientRect", {
    value: () => makeRect(currentRootBounds),
  });
  defineGlobalProperty(Range.prototype, "getClientRects", {
    value: () => makeRectList(currentSelectionRects.map(makeRect)),
  });
  defineGlobalProperty(Range.prototype, "getBoundingClientRect", {
    value: () => {
      const domRects = currentSelectionRects.map(makeRect);
      const top = Math.min(...domRects.map((r) => r.top));
      const bottom = Math.max(...domRects.map((r) => r.bottom));
      const left = Math.min(...domRects.map((r) => r.left));
      const right = Math.max(...domRects.map((r) => r.right));
      return makeRect({
        height: bottom - top,
        left,
        top,
        width: right - left,
      });
    },
  });
  window.getSelection()?.removeAllRanges();
});

function TimelineFixture({
  enabled = true,
  onCreateDecisionDraft,
  onSaveSelection,
}: {
  readonly enabled?: boolean;
  readonly onCreateDecisionDraft?: (draft: DecisionDraftSelection) => void;
  readonly onSaveSelection: (draft: HelperSnippetDraft) => void;
}) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div aria-label="Room timeline" ref={setRoot}>
        <article data-message-author="Codex" data-message-id="msg-1">
          <div className="message-row-body">
            <p>
              Today 16:14, <code>demo+301@example.com</code> received a new
              login verification code.
              <br />
              Follow-up line that must never be overlapped by the toolbar.
            </p>
          </div>
        </article>
        <article data-message-author="You" data-message-id="msg-2">
          <div className="message-row-body">
            <p>Second message body</p>
          </div>
        </article>
      </div>
      <HelperMessageSelectionControl
        enabled={enabled}
        onCreateDecisionDraft={onCreateDecisionDraft}
        onSaveSelection={onSaveSelection}
        roomId="room-1"
        root={root}
      />
    </>
  );
}

function selectNodes(
  start: Node,
  startOffset: number,
  end: Node,
  endOffset: number,
) {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event("selectionchange"));
}

describe("HelperMessageSelectionControl", () => {
  it("renders an opaque portaled floating toolbar above a multi-line inline-code selection", () => {
    const onSaveSelection = vi.fn();
    render(<TimelineFixture onSaveSelection={onSaveSelection} />);

    const paragraph = screen.getByText(/Today 16:14/).closest("p")!;
    const firstText = paragraph.firstChild!;
    const codeText = paragraph.querySelector("code")!.firstChild!;
    selectNodes(firstText, 0, codeText, codeText.textContent!.length);

    const group = screen.getByRole("group", {
      name: "Save to helper",
    });
    expect(group.parentElement).toBe(document.body);
    expect(group).toHaveAttribute("data-placement", "top");
    expect(group).toHaveStyle({ left: "312px", top: "196px" });
    // Regression guard: surface must paint solid bg-popover on a high stacking layer.
    expect(group.className).toContain("fixed");
    expect(group.className).toContain("z-[70]");
    expect(group.className).toContain("bg-popover");
    expect(group.className).toContain("border-border");
    expect(group.className).toContain("shadow-lg");
    expect(group.className).not.toContain("bg-transparent");

    const button = screen.getByRole("button", { name: "Save snippet" });
    expect(button.className).not.toContain("bg-transparent");

    fireEvent.click(button);
    expect(onSaveSelection).toHaveBeenCalledExactlyOnceWith({
      content: "Today 16:14, demo+301@example.com",
      initialTopic: "Today 16:14, demo+301@example.com",
      sourceLabel: "Codex",
      sourceMessageId: "msg-1",
      sourceRoomId: "room-1",
    });
    expect(screen.queryByRole("button", { name: "Save snippet" })).toBeNull();
  });

  it("flips below the selection when scrolled near the top of the timeline", () => {
    currentSelectionRects = [
      { left: 312, top: 76, width: 220, height: 20 },
      { left: 312, top: 100, width: 260, height: 20 },
    ];
    render(<TimelineFixture onSaveSelection={vi.fn()} />);

    const paragraph = screen.getByText(/Today 16:14/).closest("p")!;
    selectNodes(paragraph.firstChild!, 0, paragraph.firstChild!, 10);

    const group = screen.getByRole("group", {
      name: "Save to helper",
    });
    expect(group).toHaveAttribute("data-placement", "bottom");
    expect(group).toHaveStyle({ left: "312px", top: "128px" });

    // Scrolling the selection down re-anchors it above cleanly.
    currentSelectionRects = [{ left: 312, top: 240, width: 220, height: 20 }];
    const timeline = screen.getByLabelText("Room timeline");
    fireEvent.scroll(timeline);

    expect(group).toHaveAttribute("data-placement", "top");
    expect(group).toHaveStyle({ left: "312px", top: "198px" });
  });

  it("refines placement against measured popover dimensions on coarse-pointer viewports", () => {
    defineGlobalProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return (this as HTMLElement).hasAttribute(
          "data-helper-snippet-selection-control",
        )
          ? 164
          : 0;
      },
    });
    defineGlobalProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).hasAttribute(
          "data-helper-snippet-selection-control",
        )
          ? 50
          : 0;
      },
    });
    currentRootBounds = { left: 0, top: 48, width: 375, height: 680 };
    currentSelectionRects = [{ left: 290, top: 240, width: 70, height: 20 }];
    render(<TimelineFixture onSaveSelection={vi.fn()} />);

    const paragraph = screen.getByText(/Today 16:14/).closest("p")!;
    selectNodes(paragraph.firstChild!, 0, paragraph.firstChild!, 10);

    const group = screen.getByRole("group", { name: "Save to helper" });
    expect(group).toHaveAttribute("data-placement", "top");
    // 240 - 50 (measured height) - 8 (gap) = 182; 375 - 164 (measured width) - 8 = 203.
    expect(group).toHaveStyle({ left: "203px", top: "182px" });
  });

  it("stays hidden when disabled or when selection spans multiple messages", () => {
    const { rerender } = render(
      <TimelineFixture enabled={false} onSaveSelection={vi.fn()} />,
    );
    const first = screen.getByText(/Today 16:14/).firstChild!;
    selectNodes(first, 0, first, 10);
    expect(screen.queryByRole("button", { name: "Save snippet" })).toBeNull();

    rerender(<TimelineFixture enabled onSaveSelection={vi.fn()} />);
    const second = screen.getByText("Second message body").firstChild!;
    selectNodes(first, 0, second, 6);
    expect(screen.queryByRole("button", { name: "Save snippet" })).toBeNull();
  });

  it("passes the selected quote to the local decision draft action", () => {
    const onCreateDecisionDraft = vi.fn();
    render(
      <TimelineFixture
        onCreateDecisionDraft={onCreateDecisionDraft}
        onSaveSelection={vi.fn()}
      />,
    );

    const paragraph = screen.getByText(/Today 16:14/).closest("p")!;
    selectNodes(paragraph.firstChild!, 0, paragraph.firstChild!, 11);

    const group = screen.getByRole("group", { name: "Selection actions" });
    fireEvent.click(
      screen.getByRole("button", { name: "Build decision table" }),
    );
    expect(onCreateDecisionDraft).toHaveBeenCalledExactlyOnceWith({
      content: "Today 16:14",
      sourceLabel: "Codex",
      sourceMessageId: "msg-1",
      sourceRoomId: "room-1",
    });
    expect(group).not.toBeInTheDocument();
  });
});
