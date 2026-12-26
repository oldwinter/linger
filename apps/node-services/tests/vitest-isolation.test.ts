import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  AGENT_PROCESS_TEST,
  needsNodeServicesIsolation,
  partitionNodeServicesTestFiles,
} from "../vitest.isolation.js";

describe("node-services Vitest isolation partition", () => {
  it("detects module mocks, module resets, env/global stubs, and process.env mutations", () => {
    expect(needsNodeServicesIsolation('vi.mock("./x", () => ({}));')).toBe(
      true,
    );
    expect(needsNodeServicesIsolation("vi.doMock('./x');")).toBe(true);
    expect(needsNodeServicesIsolation("vi.resetModules();")).toBe(true);
    expect(needsNodeServicesIsolation('vi.stubEnv("TZ", "UTC");')).toBe(true);
    expect(needsNodeServicesIsolation('vi.stubGlobal("fetch", fn);')).toBe(
      true,
    );
    expect(
      needsNodeServicesIsolation('process.env.AGENT_LOG_LEVEL = "debug";'),
    ).toBe(true);
    expect(
      needsNodeServicesIsolation("delete process.env.AGENT_LOG_LEVEL;"),
    ).toBe(true);
    expect(
      needsNodeServicesIsolation(
        "const level = process.env.AGENT_LOG_LEVEL; vi.fn();",
      ),
    ).toBe(false);
    expect(
      needsNodeServicesIsolation(
        'const enabled = process.env.LINGER_GO_LOCAL_DAEMON_TEST === "1";',
      ),
    ).toBe(false);
    expect(
      needsNodeServicesIsolation('const ok = process.env.NODE_ENV == "test";'),
    ).toBe(false);
  });

  it("partitions every roles, agent, and document test file cleanly without overlap or leakage", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { roles, agent, document } = partitionNodeServicesTestFiles(root);

    // Known mocking and env-mutating tests must stay isolated.
    expect(roles.isolated).toContain("tests/main.test.ts");
    expect(roles.isolated).toContain("tests/model-packages.test.ts");
    expect(roles.isolated).toContain("tests/memory/subject-boundary.test.ts");
    expect(agent.isolated).toContain(
      "tests/agent/bootstrap/bootstrap-run-wake.test.ts",
    );
    expect(agent.isolated).toContain(
      "tests/agent/observability/agent-log.test.ts",
    );
    expect(document.isolated).toContain("tests/document/main.test.ts");

    // E2E files that only read process.env (=== "1") stay discoverable under --project agent.
    expect(agent.shared).toContain(
      "tests/agent/runner-gateway/p0-agent-runtime-e2e.test.ts",
    );
    expect(agent.shared).toContain(
      "tests/agent/runner-gateway/upgrade-resume-e2e.test.ts",
    );
    expect(agent.shared).toContain(
      "tests/agent/runner-gateway/go-local-daemon-process.test.ts",
    );

    // Stateless tests stay in shared projects and never overlap isolated files.
    expect(roles.shared.length).toBeGreaterThan(0);
    expect(agent.shared.length).toBeGreaterThan(0);
    expect(document.shared.length).toBeGreaterThan(0);

    for (const group of [roles, agent, document]) {
      const sharedSet = new Set(group.shared);
      expect(group.isolated.filter((file) => sharedSet.has(file))).toEqual([]);
      expect([...group.shared, ...group.isolated]).not.toContain(
        AGENT_PROCESS_TEST,
      );
      expect(
        [...group.shared, ...group.isolated].every(
          (file) => !file.includes("\\"),
        ),
      ).toBe(true);
    }
  });
});
