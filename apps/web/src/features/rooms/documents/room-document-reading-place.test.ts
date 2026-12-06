// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";

import {
  bindRemoteReadingPlace,
  readingPlace,
  readingPlaceDelta,
} from "./room-document-reading-place";

function rect(top: number): DOMRect {
  return {
    bottom: top + 20,
    height: 20,
    left: 0,
    right: 100,
    top,
    width: 100,
    x: 0,
    y: top,
    toJSON() {
      return {};
    },
  };
}

function scrollportWith(blockTop: number, scrollTop: number) {
  const scrollport = document.createElement("div");
  const block = document.createElement("div");
  block.className = "bn-block-outer";
  block.dataset.id = "block-a";
  scrollport.append(block);
  scrollport.getBoundingClientRect = () => rect(0);
  block.getBoundingClientRect = () => rect(blockTop);
  Object.defineProperty(scrollport, "scrollTop", {
    configurable: true,
    value: scrollTop,
    writable: true,
  });
  return { block, scrollport };
}

describe("readingPlace", () => {
  it("remembers the block at the top of the scrollport", () => {
    const { scrollport } = scrollportWith(40, 200);
    expect(readingPlace(scrollport)).toEqual({
      blockId: "block-a",
      offset: 40,
    });
  });

  it("leaves the top of the file free to show new words", () => {
    const { scrollport } = scrollportWith(0, 0);
    expect(readingPlace(scrollport)).toBeUndefined();
  });
});

describe("readingPlaceDelta", () => {
  it("moves the scrollport by how far the block was pushed", () => {
    const { block, scrollport } = scrollportWith(120, 200);
    expect(
      readingPlaceDelta(scrollport, { blockId: "block-a", offset: 40 }),
    ).toBe(80);
    block.remove();
    expect(
      readingPlaceDelta(scrollport, { blockId: "block-a", offset: 40 }),
    ).toBeUndefined();
  });

  it("looks up a special block id when CSS.escape is missing", () => {
    const blockId = String.raw`block"a.1[id]`;
    const scrollport = document.createElement("div");
    const block = document.createElement("div");
    block.className = "bn-block-outer";
    block.dataset.id = blockId;
    scrollport.append(block);
    scrollport.getBoundingClientRect = () => rect(0);
    block.getBoundingClientRect = () => rect(120);
    Object.defineProperty(scrollport, "scrollTop", {
      configurable: true,
      value: 200,
      writable: true,
    });

    const css = Object.getOwnPropertyDescriptor(globalThis, "CSS");
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: undefined,
    });
    try {
      expect(readingPlaceDelta(scrollport, { blockId, offset: 40 })).toBe(80);
    } finally {
      if (css) Object.defineProperty(globalThis, "CSS", css);
      else delete (globalThis as { CSS?: unknown }).CSS;
    }
  });
});

describe("bindRemoteReadingPlace", () => {
  it("coalesces rapid scroll events via requestAnimationFrame and cancels on cleanup", () => {
    const { block, scrollport } = scrollportWith(40, 200);
    const portRectSpy = vi.spyOn(scrollport, "getBoundingClientRect");
    const blockRectSpy = vi.spyOn(block, "getBoundingClientRect");
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((callback) => {
        const id = nextFrameId++;
        frames.set(id, callback);
        return id;
      });
    const cancelSpy = vi
      .spyOn(globalThis, "cancelAnimationFrame")
      .mockImplementation((id) => {
        frames.delete(id);
      });

    try {
      const dispose = bindRemoteReadingPlace(
        { onChange: () => () => undefined },
        scrollport,
      );
      portRectSpy.mockClear();
      blockRectSpy.mockClear();
      rafSpy.mockClear();

      for (let index = 0; index < 10; index += 1) {
        scrollport.dispatchEvent(new Event("scroll"));
      }
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(portRectSpy).not.toHaveBeenCalled();
      expect(blockRectSpy).not.toHaveBeenCalled();

      const scheduled = [...frames.values()];
      frames.clear();
      for (const callback of scheduled) callback(16);

      expect(portRectSpy).toHaveBeenCalledTimes(1);
      expect(blockRectSpy).toHaveBeenCalledTimes(1);

      // A pending frame scheduled right before unmount is canceled cleanly.
      portRectSpy.mockClear();
      scrollport.dispatchEvent(new Event("scroll"));
      expect(frames.size).toBe(1);
      dispose();
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(frames.size).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it("skips DOM measurements on local edits while compensating scrollTop on yjs-remote edits", () => {
    let currentBlockTop = 40;
    const { block, scrollport } = scrollportWith(currentBlockTop, 200);
    block.getBoundingClientRect = () => rect(currentBlockTop);
    const portRectSpy = vi.spyOn(scrollport, "getBoundingClientRect");
    const blockRectSpy = vi.spyOn(block, "getBoundingClientRect");
    let listener:
      | ((
          editor: unknown,
          context: { getChanges: () => Array<{ source: { type: string } }> },
        ) => void)
      | undefined;

    const dispose = bindRemoteReadingPlace(
      {
        onChange: (callback) => {
          listener = callback;
          return () => {
            listener = undefined;
          };
        },
      },
      scrollport,
    );

    try {
      portRectSpy.mockClear();
      blockRectSpy.mockClear();

      for (let index = 0; index < 5; index += 1) {
        listener?.({}, { getChanges: () => [{ source: { type: "local" } }] });
      }
      expect(portRectSpy).not.toHaveBeenCalled();
      expect(blockRectSpy).not.toHaveBeenCalled();
      expect(scrollport.scrollTop).toBe(200);

      currentBlockTop = 120;
      listener?.(
        {},
        { getChanges: () => [{ source: { type: "yjs-remote" } }] },
      );
      expect(scrollport.scrollTop).toBe(280);
    } finally {
      dispose();
    }
  });
});
