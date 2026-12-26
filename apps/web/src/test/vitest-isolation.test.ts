import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { partitionWebTestFiles, usesModuleMocks } from "../../vitest.isolation";

describe("Vitest isolation partition", () => {
  it("keeps every file that replaces modules out of the shared projects", () => {
    expect(usesModuleMocks('vi.mock("./x", () => ({}));')).toBe(true);
    expect(usesModuleMocks("vi.doMock('./x');")).toBe(true);
    expect(usesModuleMocks("vi.resetModules();")).toBe(true);
    expect(usesModuleMocks("vi.fn(); vi.spyOn(window, 'open');")).toBe(false);
  });

  it("splits the real web test files by environment and isolation without overlap", () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const { jsdom, node } = partitionWebTestFiles(root);
    const allFiles = [
      ...jsdom.shared,
      ...jsdom.isolated,
      ...node.shared,
      ...node.isolated,
    ];

    expect(jsdom.isolated.length).toBeGreaterThan(0);
    expect(jsdom.shared.length).toBeGreaterThan(0);
    expect(node.shared.length).toBeGreaterThan(0);
    expect(jsdom.shared).toContain("src/test/setup.test.ts");
    expect(node.shared).toContain("src/lib/room-diagnostics.test.ts");
    expect(node.isolated).toContain("src/test/vitest-isolation.test.ts");

    // Zero duplicates across all four buckets and POSIX paths everywhere.
    expect(new Set(allFiles).size).toBe(allFiles.length);
    expect(allFiles.every((file) => !file.includes("\\"))).toBe(true);
  });
});
