import { describe, expect, it, vi } from "vitest";

import { loadAllManifestPages, type ManifestPage } from "./manifest-pages";

describe("loadAllManifestPages", () => {
  it("returns an empty array when Go serializes items as null (#1214)", async () => {
    const loadPage = vi.fn(async () => ({
      items: null as unknown as string[],
      page: { has_more: false },
    }));

    const result = await loadAllManifestPages(loadPage);
    expect(result).toEqual([]);
    expect(loadPage).toHaveBeenCalledOnce();
  });

  it("handles missing or null page metadata without throwing (#1214)", async () => {
    const loadPage = vi.fn(
      async () =>
        ({
          items: null,
          page: null,
        }) as unknown as ManifestPage<string>,
    );

    const result = await loadAllManifestPages(loadPage);
    expect(result).toEqual([]);
  });

  it("collects subsequent pages even when an earlier page has null items (#1214)", async () => {
    const loadPage = vi
      .fn<
        (page: {
          cursor?: string;
          limit: number;
        }) => Promise<ManifestPage<{ id: string }>>
      >()
      .mockResolvedValueOnce({
        items: null as unknown as { id: string }[],
        page: { has_more: true, next_cursor: "cursor-2" },
      })
      .mockResolvedValueOnce({
        items: [{ id: "manifest-1" }],
        page: { has_more: false },
      });

    const result = await loadAllManifestPages(loadPage);
    expect(result).toEqual([{ id: "manifest-1" }]);
    expect(loadPage).toHaveBeenCalledTimes(2);
  });
});
