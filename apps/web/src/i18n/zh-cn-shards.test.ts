import { describe, expect, it } from "vitest";

import type { Catalog } from "./messages";
import {
  loadZhCnCatalogWithShards,
  mergeZhCnCatalogShards,
  unwrapZhCnCatalogModule,
} from "./zh-cn-shards";

describe("zh-CN catalog shard loader", () => {
  it("gracefully returns the base catalog when no shards are present", async () => {
    const base: Catalog = Object.freeze({
      settings: Object.freeze({ title: "\u8bbe\u7f6e" }),
    });

    expect(mergeZhCnCatalogShards(base, [])).toBe(base);
    await expect(
      loadZhCnCatalogWithShards(async () => ({ default: base }), {}),
    ).resolves.toBe(base);
  });

  it("merges valid shards in deterministic ASCII path order without mutating base", async () => {
    const base: Catalog = Object.freeze({
      baseNs: Object.freeze({ title: "\u8bbe\u7f6e" }),
    });

    const mergedSync = mergeZhCnCatalogShards(base, [
      {
        path: "./locales/lingerx/z-feature.zh-CN.json",
        catalog: { zFeature: { done: "\u5b8c\u6210" } },
      },
      {
        path: "./locales/lingerx/a-feature.zh-CN.json",
        catalog: { aFeature: { start: "\u5f00\u59cb" } },
      },
    ]);

    expect(Object.keys(base)).toEqual(["baseNs"]);
    expect(Object.keys(mergedSync)).toEqual(["baseNs", "aFeature", "zFeature"]);
    expect(mergedSync.baseNs?.title).toBe("\u8bbe\u7f6e");
    expect(mergedSync.aFeature?.start).toBe("\u5f00\u59cb");
    expect(mergedSync.zFeature?.done).toBe("\u5b8c\u6210");

    // Verify both `{ default: catalog }` (Vite/Vitest JSON module export) and
    // plain `Catalog` objects are unwrapped cleanly.
    const mergedAsync = await loadZhCnCatalogWithShards(
      async () => ({ default: base }),
      {
        "./locales/lingerx/b-feature.zh-CN.json": async () => ({
          bFeature: { done: "\u5b8c\u6210" },
        }),
        "./locales/lingerx/a-feature.zh-CN.json": async () => ({
          default: { aFeature: { start: "\u5f00\u59cb" } },
        }),
      },
    );

    expect(Object.keys(base)).toEqual(["baseNs"]);
    expect(Object.keys(mergedAsync)).toEqual([
      "baseNs",
      "aFeature",
      "bFeature",
    ]);
    expect(mergedAsync.aFeature?.start).toBe("\u5f00\u59cb");
    expect(mergedAsync.bFeature?.done).toBe("\u5b8c\u6210");
  });

  it("unwraps both default-exported and direct JSON catalog modules", () => {
    const plain: Catalog = { sample: { label: "\u6807\u9898" } };
    expect(unwrapZhCnCatalogModule({ default: plain })).toBe(plain);
    expect(unwrapZhCnCatalogModule(plain)).toBe(plain);
  });

  it("throws when a shard duplicates a top-level namespace from base zh-CN.json", async () => {
    const base: Catalog = {
      settings: { title: "\u8bbe\u7f6e" },
    };
    const shardPath = "./locales/lingerx/conflict-base.zh-CN.json";

    expect(() =>
      mergeZhCnCatalogShards(base, [
        {
          path: shardPath,
          catalog: { settings: { title: "\u6807\u9898" } },
        },
      ]),
    ).toThrowError(
      new RegExp(
        `Duplicate zh-CN i18n top-level namespace "settings" in "${shardPath}" \\(already defined in "apps/web/src/i18n/locales/zh-CN\\.json"\\)\\.`,
      ),
    );

    await expect(
      loadZhCnCatalogWithShards(async () => ({ default: base }), {
        [shardPath]: async () => ({
          default: { settings: { title: "\u6807\u9898" } },
        }),
      }),
    ).rejects.toThrowError(/settings.*conflict-base\.zh-CN\.json/);
  });

  it("throws deterministically when two shards duplicate a top-level namespace", async () => {
    const base: Catalog = {
      baseNs: { title: "\u8bbe\u7f6e" },
    };
    const firstPath = "./locales/lingerx/01-first.zh-CN.json";
    const secondPath = "./locales/lingerx/02-second.zh-CN.json";

    // Pass shards in reverse order to prove sorting makes the conflict error
    // always attribute ownership to the lexicographically earlier shard.
    expect(() =>
      mergeZhCnCatalogShards(base, [
        {
          path: secondPath,
          catalog: { sharedNs: { title: "\u6807\u9898" } },
        },
        {
          path: firstPath,
          catalog: { sharedNs: { title: "\u5f00\u59cb" } },
        },
      ]),
    ).toThrowError(
      `Duplicate zh-CN i18n top-level namespace "sharedNs" in "${secondPath}" (already defined in "${firstPath}").`,
    );

    await expect(
      loadZhCnCatalogWithShards(async () => ({ default: base }), {
        [secondPath]: async () => ({
          default: { sharedNs: { title: "\u6807\u9898" } },
        }),
        [firstPath]: async () => ({
          default: { sharedNs: { title: "\u5f00\u59cb" } },
        }),
      }),
    ).rejects.toThrowError(
      `Duplicate zh-CN i18n top-level namespace "sharedNs" in "${secondPath}" (already defined in "${firstPath}").`,
    );
  });
});
