import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useNavReorderFlip } from "./use-nav-reorder-flip";

interface RowItem {
  id: string;
  pinned?: boolean;
  top: number;
}

function mockRect(top: number): DOMRect {
  return {
    bottom: top + 36,
    height: 36,
    left: 0,
    right: 220,
    toJSON: () => ({}),
    top,
    width: 220,
    x: 0,
    y: top,
  };
}

function TestList({
  items,
  onAnimate,
}: {
  items: readonly RowItem[];
  onAnimate: (
    id: string,
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) => Animation;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const orderKey = items
    .map((item) => `${item.id}:${item.pinned ? 1 : 0}`)
    .join("|");
  useNavReorderFlip(listRef, orderKey);

  return (
    <div
      ref={(node) => {
        listRef.current = node;
        if (node) {
          node.getBoundingClientRect = () => mockRect(0);
        }
      }}
    >
      {items.map((item) => (
        <div
          className="group"
          data-testid={`row-${item.id}`}
          key={item.id}
          ref={(node) => {
            if (!node) return;
            node.getBoundingClientRect = () => mockRect(item.top);
            node.animate = (keyframes, options) =>
              onAnimate(item.id, keyframes, options);
          }}
        >
          <a href={`/rooms/${item.id}`}>{item.id}</a>
        </div>
      ))}
    </div>
  );
}

describe("useNavReorderFlip (#1655)", () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: originalMatchMedia,
      writable: true,
    });
  });

  function setReducedMotion(matches: boolean) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches,
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
      writable: true,
    });
  }

  it("animates rows on pure pinning reorder when the visible key set is unchanged", () => {
    setReducedMotion(false);
    const animateCalls: Array<{
      id: string;
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
    }> = [];
    const cancelSpy = vi.fn();
    const onAnimate = (
      id: string,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) => {
      animateCalls.push({ id, keyframes });
      return { cancel: cancelSpy } as unknown as Animation;
    };

    const { rerender } = render(
      <TestList
        items={[
          { id: "room-a", top: 0 },
          { id: "room-b", top: 40 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toEqual([]);

    // Pin room-b above room-a without adding or removing rows.
    rerender(
      <TestList
        items={[
          { id: "room-b", pinned: true, top: 0 },
          { id: "room-a", top: 40 },
        ]}
        onAnimate={onAnimate}
      />,
    );

    expect(animateCalls).toEqual([
      {
        id: "room-b",
        keyframes: [
          { transform: "translateY(40px)" },
          { transform: "translateY(0)" },
        ],
      },
      {
        id: "room-a",
        keyframes: [
          { transform: "translateY(-40px)" },
          { transform: "translateY(0)" },
        ],
      },
    ]);
  });

  it("skips FLIP animation when expanding or collapsing a section changes visible rows, cancels stale animations, and refreshes the baseline", () => {
    setReducedMotion(false);
    const animateCalls: Array<{
      id: string;
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null;
    }> = [];
    const cancelSpy = vi.fn();
    const onAnimate = (
      id: string,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) => {
      animateCalls.push({ id, keyframes });
      return { cancel: cancelSpy } as unknown as Animation;
    };

    // Initial render: Specialist Agents section visible while Life group is collapsed.
    const { rerender } = render(
      <TestList
        items={[
          { id: "agent-1", top: 100 },
          { id: "agent-2", top: 140 },
        ]}
        onAnimate={onAnimate}
      />,
    );

    // Trigger a pin reorder so animations are in flight.
    rerender(
      <TestList
        items={[
          { id: "agent-2", pinned: true, top: 100 },
          { id: "agent-1", top: 140 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toHaveLength(2);
    animateCalls.length = 0;

    // Expand the collapsed Life group above: 3 new rows mount and push agent rows down by 360px.
    rerender(
      <TestList
        items={[
          { id: "life-1", top: 100 },
          { id: "life-2", top: 140 },
          { id: "life-3", top: 180 },
          { id: "agent-2", pinned: true, top: 460 },
          { id: "agent-1", top: 500 },
        ]}
        onAnimate={onAnimate}
      />,
    );

    // Prior in-flight animations were cancelled and NO rows animate over the newly expanded group.
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(animateCalls).toEqual([]);

    // Subsequent pure reorder inside the expanded list animates against the updated 460/500 baseline.
    rerender(
      <TestList
        items={[
          { id: "life-1", top: 100 },
          { id: "life-2", top: 140 },
          { id: "life-3", top: 180 },
          { id: "agent-1", pinned: true, top: 460 },
          { id: "agent-2", pinned: true, top: 500 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toEqual([
      {
        id: "agent-1",
        keyframes: [
          { transform: "translateY(40px)" },
          { transform: "translateY(0)" },
        ],
      },
      {
        id: "agent-2",
        keyframes: [
          { transform: "translateY(-40px)" },
          { transform: "translateY(0)" },
        ],
      },
    ]);
    animateCalls.length = 0;

    // Collapsing the Life group removes its rows and shifts agent rows back up without FLIP.
    rerender(
      <TestList
        items={[
          { id: "agent-1", pinned: true, top: 100 },
          { id: "agent-2", pinned: true, top: 140 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toEqual([]);
  });

  it("skips FLIP animation when an equal-sized set of rows is replaced or prefers-reduced-motion is enabled", () => {
    setReducedMotion(false);
    const animateCalls: string[] = [];
    const onAnimate = (id: string) => {
      animateCalls.push(id);
      return { cancel: vi.fn() } as unknown as Animation;
    };

    const { rerender } = render(
      <TestList
        items={[
          { id: "group-a-1", top: 0 },
          { id: "group-a-2", top: 40 },
        ]}
        onAnimate={onAnimate}
      />,
    );

    // Replace both rows with two different rows (same count, different keys).
    rerender(
      <TestList
        items={[
          { id: "group-b-1", top: 0 },
          { id: "group-b-2", top: 40 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toEqual([]);

    // Reduced motion prevents animation even on a pure reorder.
    setReducedMotion(true);
    rerender(
      <TestList
        items={[
          { id: "group-b-2", pinned: true, top: 0 },
          { id: "group-b-1", top: 40 },
        ]}
        onAnimate={onAnimate}
      />,
    );
    expect(animateCalls).toEqual([]);
  });
});
