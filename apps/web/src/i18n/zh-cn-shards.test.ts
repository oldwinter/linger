import { describe, expect, it } from "vitest";

import type { Catalog } from "./messages";
import {
  isZhCnShardFilename,
  loadZhCnCatalog,
  loadZhCnCatalogWithShards,
  mergeZhCnCatalogShards,
  unwrapZhCnCatalogModule,
  type ZhCnShardModule,
} from "./zh-cn-shards";

describe("zh-CN catalog shard loader", () => {
  it("loads the complete zh-CN catalog with unique B22-3 namespaces and copy", async () => {
    const catalog = await loadZhCnCatalog();

    expect(catalog.compactionFallback?.noticeContextCompactedModel).toBe(
      "\u4e3b\u6a21\u578b\u6682\u65f6\u7e41\u5fd9\uff0c\u5df2\u4f7f\u7528 {model} \u5b8c\u6210\u957f\u5bf9\u8bdd\u6574\u7406",
    );
    expect(catalog.approvedNoOp?.notice).toBe(
      "{who} \u5df2\u540c\u610f\u201c{title}\u201d\uff0c\u4f46\u672c\u6b21\u672a\u5b9e\u9645\u6539\u52a8\uff08{reason}\uff09",
    );
    expect(catalog.activeRunVoiceSteer?.label).toBe(
      "\u8bed\u97f3\u7ea0\u504f\u5df2\u51c6\u5907",
    );
  });

  it("matches Vite import.meta.glob dot:false filename semantics", () => {
    expect(isZhCnShardFilename("feature.zh-CN.json")).toBe(true);
    expect(isZhCnShardFilename("a.zh-CN.json")).toBe(true);
    expect(isZhCnShardFilename(".zh-CN.json")).toBe(false);
    expect(isZhCnShardFilename(".hidden.zh-CN.json")).toBe(false);
    expect(isZhCnShardFilename("..double.zh-CN.json")).toBe(false);
    expect(isZhCnShardFilename("zh-CN.json")).toBe(false);
    expect(isZhCnShardFilename("feature.json")).toBe(false);
  });

  it("gracefully returns a null-prototype copy of base when no shards are present", async () => {
    const base: Catalog = Object.freeze({
      settings: Object.freeze({ title: "\u8bbe\u7f6e" }),
    });

    const mergedSync = mergeZhCnCatalogShards(base, []);
    expect(Object.getPrototypeOf(mergedSync)).toBeNull();
    expect(Object.getPrototypeOf(mergedSync.settings)).toBeNull();
    expect(mergedSync.settings?.title).toBe("\u8bbe\u7f6e");
    expect(Object.keys(mergedSync)).toEqual(["settings"]);

    const mergedAsync = await loadZhCnCatalogWithShards(
      async () => ({ default: base }),
      {},
    );
    expect(Object.getPrototypeOf(mergedAsync)).toBeNull();
    expect(mergedAsync.settings?.title).toBe("\u8bbe\u7f6e");
  });

  it("merges valid shards in deterministic ASCII path order into a null-prototype object without mutating base", async () => {
    const base: Catalog = Object.freeze({
      baseNs: Object.freeze({
        title: "\u8bbe\u7f6e",
        items: Object.freeze({ other: "{count} \u9879" }),
      }),
    });

    const mergedSync = mergeZhCnCatalogShards(base, [
      {
        path: "./locales/lingerx/z-feature.zh-CN.json",
        catalog: {
          zFeature: {
            done: "\u5b8c\u6210",
            count: { other: "{count} \u4e2a" },
          },
        },
      },
      {
        path: "./locales/lingerx/a-feature.zh-CN.json",
        catalog: { aFeature: { start: "\u5f00\u59cb" } },
      },
    ]);

    expect(Object.getPrototypeOf(mergedSync)).toBeNull();
    expect(Object.getPrototypeOf(mergedSync.aFeature)).toBeNull();
    expect(Object.getPrototypeOf(mergedSync.zFeature)).toBeNull();
    expect(Object.getPrototypeOf(mergedSync.zFeature?.count)).toBeNull();
    expect(Object.keys(base)).toEqual(["baseNs"]);
    expect(Object.keys(mergedSync)).toEqual(["baseNs", "aFeature", "zFeature"]);
    expect(mergedSync.baseNs?.title).toBe("\u8bbe\u7f6e");
    expect(mergedSync.aFeature?.start).toBe("\u5f00\u59cb");
    expect(mergedSync.zFeature?.done).toBe("\u5b8c\u6210");
    expect(mergedSync.zFeature?.count).toEqual(
      Object.assign(Object.create(null), { other: "{count} \u4e2a" }),
    );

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

    expect(Object.getPrototypeOf(mergedAsync)).toBeNull();
    expect(Object.keys(base)).toEqual(["baseNs"]);
    expect(Object.keys(mergedAsync)).toEqual([
      "baseNs",
      "aFeature",
      "bFeature",
    ]);
    expect(mergedAsync.aFeature?.start).toBe("\u5f00\u59cb");
    expect(mergedAsync.bFeature?.done).toBe("\u5b8c\u6210");
  });

  it("unwraps module wrappers safely without misidentifying catalogs containing a default namespace", () => {
    const innerCatalog: Catalog = { sample: { label: "\u6807\u9898" } };

    // 1. Native ESM / Vite Module namespace object (even with named JSON exports).
    const esmModule = Object.create(null) as Record<PropertyKey, unknown>;
    Object.defineProperty(esmModule, Symbol.toStringTag, { value: "Module" });
    esmModule.default = innerCatalog;
    esmModule.sample = innerCatalog.sample;
    expect(
      unwrapZhCnCatalogModule(esmModule as unknown as ZhCnShardModule),
    ).toBe(innerCatalog);

    // 2. Transpiled CJS/ESM interop wrapper (`{ __esModule: true, default }`).
    const cjsModule = { __esModule: true, default: innerCatalog };
    expect(
      unwrapZhCnCatalogModule(cjsModule as unknown as ZhCnShardModule),
    ).toBe(innerCatalog);

    // Non-enumerable __esModule interop wrapper.
    const nonEnumCjsModule: Record<string, unknown> = {
      default: innerCatalog,
    };
    Object.defineProperty(nonEnumCjsModule, "__esModule", {
      value: true,
      enumerable: false,
    });
    expect(
      unwrapZhCnCatalogModule(nonEnumCjsModule as unknown as ZhCnShardModule),
    ).toBe(innerCatalog);

    // 3. Plain `{ default: catalog }` wrapper whose only own key is `"default"`.
    expect(unwrapZhCnCatalogModule({ default: innerCatalog })).toBe(
      innerCatalog,
    );

    // 4. Direct multi-namespace catalog containing a `"default"` namespace must NOT unwrap.
    const multiNamespaceWithDefault: Catalog = {
      default: { label: "\u6807\u9898" },
      common: { done: "\u5b8c\u6210" },
    };
    expect(unwrapZhCnCatalogModule(multiNamespaceWithDefault)).toBe(
      multiNamespaceWithDefault,
    );

    // 5. Direct single-namespace catalog named `"default"` must NOT unwrap.
    const singleDefaultNamespace: Catalog = {
      default: { someKey: "\u8bbe\u7f6e" },
    };
    expect(unwrapZhCnCatalogModule(singleDefaultNamespace)).toBe(
      singleDefaultNamespace,
    );

    // 6. Object with `__esModule: true` plus extra non-default keys must NOT unwrap.
    const extraKeyInterop = {
      __esModule: true,
      default: { label: "\u6807\u9898" },
      common: { done: "\u5b8c\u6210" },
    };
    expect(
      unwrapZhCnCatalogModule(extraKeyInterop as unknown as ZhCnShardModule),
    ).toBe(extraKeyInterop);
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

  it("rejects reserved prototype-pollution keys at namespace, message, and plural levels", () => {
    const base: Catalog = { baseNs: { title: "\u8bbe\u7f6e" } };
    const shardPath = "./locales/lingerx/evil.zh-CN.json";

    for (const reservedKey of ["__proto__", "constructor", "prototype"]) {
      const topLevelPayload = JSON.parse(
        `{"${reservedKey}":{"title":"\u6807\u9898"}}`,
      ) as Catalog;
      expect(() =>
        mergeZhCnCatalogShards(base, [
          { path: shardPath, catalog: topLevelPayload },
        ]),
      ).toThrowError(
        new RegExp(`Reserved key "${reservedKey}".*evil\\.zh-CN\\.json`),
      );

      const nestedKeyPayload = JSON.parse(
        `{"safeNs":{"${reservedKey}":"\u6807\u9898"}}`,
      ) as Catalog;
      expect(() =>
        mergeZhCnCatalogShards(base, [
          { path: shardPath, catalog: nestedKeyPayload },
        ]),
      ).toThrowError(
        new RegExp(
          `Reserved key "${reservedKey}".*evil\\.zh-CN\\.json.*safeNs\\.${reservedKey}`,
        ),
      );

      const pluralKeyPayload = JSON.parse(
        `{"safeNs":{"items":{"other":"{count}","${reservedKey}":"x"}}}`,
      ) as Catalog;
      expect(() =>
        mergeZhCnCatalogShards(base, [
          { path: shardPath, catalog: pluralKeyPayload },
        ]),
      ).toThrowError(
        new RegExp(
          `Reserved key "${reservedKey}".*evil\\.zh-CN\\.json.*safeNs\\.items\\.${reservedKey}`,
        ),
      );
    }
  });

  it("rejects non-plain shard roots, invalid namespace values, and invalid message entries", () => {
    const base: Catalog = { baseNs: { title: "\u8bbe\u7f6e" } };
    const shardPath = "./locales/lingerx/malformed.zh-CN.json";

    // Invalid shard roots.
    for (const badRoot of [null, [], "raw", 42, true, new Date(), new Map()]) {
      expect(() =>
        mergeZhCnCatalogShards(base, [
          { path: shardPath, catalog: badRoot as unknown as Catalog },
        ]),
      ).toThrowError(
        /Invalid zh-CN i18n catalog root in "\.\/locales\/lingerx\/malformed\.zh-CN\.json": expected a plain object\./,
      );
    }

    // Invalid namespace values.
    for (const badNamespace of [null, [], "raw", 42, false, new Date()]) {
      expect(() =>
        mergeZhCnCatalogShards(base, [
          {
            path: shardPath,
            catalog: { badNs: badNamespace } as unknown as Catalog,
          },
        ]),
      ).toThrowError(
        /Invalid zh-CN i18n namespace "badNs" in "\.\/locales\/lingerx\/malformed\.zh-CN\.json": expected a plain object\./,
      );
    }

    // Invalid message entry values.
    for (const badEntry of [
      null,
      [],
      42,
      true,
      new Date(),
      { one: "\u4e00\u4e2a" },
      { other: 123 },
      { other: "{count}", extra: "bad" },
    ]) {
      expect(() =>
        mergeZhCnCatalogShards(base, [
          {
            path: shardPath,
            catalog: {
              goodNs: { badKey: badEntry },
            } as unknown as Catalog,
          },
        ]),
      ).toThrowError(
        /Invalid zh-CN i18n message entry "goodNs\.badKey" in "\.\/locales\/lingerx\/malformed\.zh-CN\.json"/,
      );
    }
  });
});
