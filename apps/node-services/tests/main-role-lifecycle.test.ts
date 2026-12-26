import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const events: string[] = [];
let close: (() => Promise<void>) | undefined;

beforeAll(() => {
  vi.resetModules();
  vi.doMock("../src/process-lifecycle.js", () => ({
    SHUTDOWN_TIMEOUT_MS: 1_000,
    runServiceProcess: async (
      start: (control: unknown) => Promise<{ close(): Promise<void> }>,
    ) => {
      const running = await start({
        signal: new AbortController().signal,
        progress: () => undefined,
      });
      close = running.close;
    },
  }));
  vi.doMock("../src/http-host.js", () => ({
    startHttpHost: async () => ({
      url: "http://127.0.0.1:0",
      finishStartup: () => events.push("http:finishStartup"),
      close: async () => undefined,
    }),
  }));
  vi.doMock("../src/model-packages.js", () => ({
    pruneModelPackages: async () => [],
  }));
  vi.doMock("../src/memory/main.js", () => ({
    startMemoryService: async () => {
      events.push("memory:start");
      return {
        flashback: {},
        started: () => events.push("memory:started"),
        stopping: () => events.push("memory:stopping"),
        stop: async () => {
          events.push("memory:stop");
        },
      };
    },
  }));
  vi.doMock("../src/agent/main.js", () => ({
    startAgentService: async () => {
      events.push("agent:start");
      return {
        modelCall: {},
        stop: async () => {
          events.push("agent:stop");
        },
      };
    },
  }));
});

afterAll(() => {
  vi.doUnmock("../src/process-lifecycle.js");
  vi.doUnmock("../src/http-host.js");
  vi.doUnmock("../src/model-packages.js");
  vi.doUnmock("../src/memory/main.js");
  vi.doUnmock("../src/agent/main.js");
  vi.resetModules();
});

afterEach(() => {
  events.length = 0;
  close = undefined;
  vi.unstubAllEnvs();
});

describe("node-services role lifecycle", () => {
  it("starts background work after every role and stops it before any role", async () => {
    vi.stubEnv("NODE_SERVICES_ROLES", "memory,agent");
    vi.stubEnv("NODE_ENV", "test");
    const { main } = await import("../src/main.js");
    await main();
    // Memory's scheduler needs the agent role's model call, which exists only
    // once the agent role has started.
    expect(events).toEqual([
      "memory:start",
      "agent:start",
      "memory:started",
      "http:finishStartup",
    ]);

    events.length = 0;
    await close?.();
    expect(events).toEqual(["memory:stopping", "agent:stop", "memory:stop"]);
  });

  it("logs host.role_started and host.startup_timings with non-negative ms for each selected role", async () => {
    vi.stubEnv("NODE_SERVICES_ROLES", "memory,agent");
    vi.stubEnv("NODE_ENV", "test");
    const lines: string[] = [];
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      const { main } = await import("../src/main.js");
      await main();
      await close?.();
    } finally {
      stderr.mockRestore();
    }
    const records = lines
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const roleStarted = records.filter(
      (record) => record.event === "host.role_started",
    );
    expect(roleStarted.map((record) => record.role)).toEqual([
      "memory",
      "agent",
    ]);
    for (const record of roleStarted) {
      expect(typeof record.ms).toBe("number");
      expect(record.ms as number).toBeGreaterThanOrEqual(0);
    }
    const startupTimings = records.find(
      (record) => record.event === "host.startup_timings",
    );
    expect(startupTimings).toBeDefined();
    expect(typeof startupTimings?.total_ms).toBe("number");
    expect(startupTimings?.total_ms as number).toBeGreaterThanOrEqual(0);
    const roleMap = startupTimings?.roles as Record<string, unknown>;
    expect(Object.keys(roleMap)).toEqual(["memory", "agent"]);
    expect(typeof roleMap.memory).toBe("number");
    expect(roleMap.memory as number).toBeGreaterThanOrEqual(0);
    expect(typeof roleMap.agent).toBe("number");
    expect(roleMap.agent as number).toBeGreaterThanOrEqual(0);
  });
});
