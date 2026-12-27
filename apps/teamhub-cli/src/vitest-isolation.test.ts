import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  needsTeamhubCliIsolation,
  partitionTeamhubCliTestFiles,
} from "../vitest.isolation.js";

describe("teamhub-cli Vitest isolation partition", () => {
  it("detects module mocks, module resets, env/global stubs, and process.env mutations", () => {
    expect(needsTeamhubCliIsolation('vi.mock("./x", () => ({}));')).toBe(true);
    expect(needsTeamhubCliIsolation("vi.doMock('./x');")).toBe(true);
    expect(needsTeamhubCliIsolation("vi.resetModules();")).toBe(true);
    expect(needsTeamhubCliIsolation('vi.stubEnv("HOME", "/tmp");')).toBe(true);
    expect(needsTeamhubCliIsolation('vi.stubGlobal("fetch", fn);')).toBe(true);
    expect(needsTeamhubCliIsolation('process.env.FOO = "bar";')).toBe(true);
    expect(needsTeamhubCliIsolation("delete process.env.FOO;")).toBe(true);
    expect(
      needsTeamhubCliIsolation("vi.fn(); vi.spyOn(process.stdout, 'write');"),
    ).toBe(false);
  });

  it("auto-routes mocking files into isolated without overlap or missing files", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { isolated, shared } = partitionTeamhubCliTestFiles(root);

    expect(isolated).toContain("src/connector-behavior.test.ts");
    expect(isolated).toContain("src/cli.errors.test.ts");
    expect(isolated).toContain("src/business-routes.test.ts");
    expect(isolated).toContain("src/files/host-file-system.test.ts");
    expect(isolated).toContain("src/files/teamhub-workspace-files.test.ts");
    expect(shared.length).toBeGreaterThan(0);

    const sharedSet = new Set(shared);
    expect(isolated.filter((file) => sharedSet.has(file))).toEqual([]);
    expect([...isolated, ...shared].every((file) => !file.includes("\\"))).toBe(
      true,
    );
  });
});
