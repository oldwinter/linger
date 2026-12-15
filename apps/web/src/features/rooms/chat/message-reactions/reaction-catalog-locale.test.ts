import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";

const loadEmojiMartMock = vi.fn(() => ({
  categories: [{ emojis: ["smile"], id: "people" }],
  emojis: {
    smile: {
      id: "smile",
      keywords: ["happy", "grin"],
      name: "Grinning Face with Smiling Eyes",
      skins: [{ native: "\u{1f604}", unified: "1f604" }],
    },
  },
}));

const loadZhAnnotationsMock = vi.fn(() => [
  {
    hexcode: "1F604",
    label: "\u5927\u7b11",
    tags: ["\u7b11", "\u5f00\u5fc3"],
  },
]);

vi.mock("@emoji-mart/data/sets/15/native.json", () => ({
  get default() {
    return loadEmojiMartMock();
  },
}));

vi.mock("emojibase-data/zh/compact.json", () => ({
  get default() {
    return loadZhAnnotationsMock();
  },
}));

import {
  loadReactionCatalog,
  reactionQueryNeedsAnnotations,
  resetReactionCatalogForTest,
  searchReactionCatalog,
} from "./reaction-catalog";

describe("Wave 1D C-21 locale-gated Chinese emoji annotation loading", () => {
  afterEach(async () => {
    resetReactionCatalogForTest();
    loadEmojiMartMock.mockClear();
    loadZhAnnotationsMock.mockClear();
    await setLanguage("en");
  });

  it("loads only English emoji-mart data when language is en", async () => {
    await setLanguage("en");
    const catalog = await loadReactionCatalog();

    expect(loadEmojiMartMock).toHaveBeenCalledTimes(1);
    expect(loadZhAnnotationsMock).not.toHaveBeenCalled();
    expect(catalog.byId.get("smile")?.glyph).toBe("\u{1f604}");
    expect(catalog.byId.get("smile")?.annotationName).toBeUndefined();
    expect(reactionQueryNeedsAnnotations("smile")).toBe(false);
    expect(reactionQueryNeedsAnnotations("\u7b11")).toBe(true);
  });

  it("dynamically loads Chinese annotations for zh-CN locale or CJK queries", async () => {
    await setLanguage("en");
    await loadReactionCatalog();
    expect(loadZhAnnotationsMock).not.toHaveBeenCalled();

    const zhCatalog = await loadReactionCatalog({ includeAnnotations: true });
    expect(loadZhAnnotationsMock).toHaveBeenCalledTimes(1);
    expect(zhCatalog.byId.get("smile")?.annotationName).toBe("\u5927\u7b11");
    expect(searchReactionCatalog(zhCatalog, "\u7b11").map((e) => e.id)).toEqual(
      ["smile"],
    );
  });

  it("loads Chinese annotations automatically when language is zh-CN", async () => {
    await setLanguage("zh-CN");
    const catalog = await loadReactionCatalog();

    expect(loadEmojiMartMock).toHaveBeenCalledTimes(1);
    expect(loadZhAnnotationsMock).toHaveBeenCalledTimes(1);
    expect(catalog.byId.get("smile")?.annotationName).toBe("\u5927\u7b11");
  });
});
