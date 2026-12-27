import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { renderDailyReport } from "../../src/memory/daily-report.js";
import type { WeeklyCollection } from "../../src/memory/types.js";

const readWiki = vi.fn();
const model = vi.fn();
const syncWeekly = vi.fn(async () => undefined);
let hasCurrentWeekEvidence: typeof import("../../src/memory/sync-runners.js").hasCurrentWeekEvidence;
let runWeeklyCli: typeof import("../../src/memory/sync-runners.js").runWeeklyCli;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("../../src/memory/teamhub-wiki.js", () => ({
    readPublishedWiki: readWiki,
    teamHubWikiAccess: () => ({}),
  }));
  vi.doMock("../../src/memory/user-memory-sync.js", () => ({
    syncWeeklyMemory: syncWeekly,
  }));
  const actualCollector = await vi.importActual<
    typeof import("../../src/memory/collector.js")
  >("../../src/memory/collector.js");
  vi.doMock("../../src/memory/collector.js", () => ({
    ...actualCollector,
    loadAnotherMeSubjects: async () => [
      {
        memorySubjectKey: "agent_alice",
        agentManagementId: "agent_alice",
        representedHumanActorId: "actor_alice",
        representedHumanDisplayName: "Alice",
        tenantId: "tenant_test",
      },
    ],
  }));
  const actualLlm = await vi.importActual<
    typeof import("../../src/memory/llm.js")
  >("../../src/memory/llm.js");
  vi.doMock("../../src/memory/llm.js", () => ({
    ...actualLlm,
    runValidatedMemoryModelUpdate: model,
  }));
  ({ hasCurrentWeekEvidence, runWeeklyCli } =
    await import("../../src/memory/sync-runners.js"));
});

afterAll(() => {
  vi.doUnmock("../../src/memory/teamhub-wiki.js");
  vi.doUnmock("../../src/memory/user-memory-sync.js");
  vi.doUnmock("../../src/memory/collector.js");
  vi.doUnmock("../../src/memory/llm.js");
  vi.resetModules();
});
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "weekly-evidence-"));
  model.mockClear();
  syncWeekly.mockClear();
  readWiki.mockResolvedValue(undefined);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
const write = async (relative: string, text: string) => {
  const file = path.join(
    root,
    "agent_alice",
    relative.startsWith("evidence/") ? "memory-state" : "memory",
    relative,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};
it.each([false, true])(
  "skips an empty week and preserves existing reports even with last week's content (placeholder=%s)",
  async (placeholder) => {
    await write(
      "timeline/weekly/2026-10-05.md",
      "Prior active project and preference",
    );
    await write(
      "timeline/weekly/2026-10-12.md",
      "Existing report must survive",
    );
    if (placeholder)
      await write(
        "timeline/daily/2026-10-13.md",
        "---\ntype: Daily Memory\n---\n\n## Daily Work\n\nNone observed.\n\n## Pattern\n\nNone observed.\n\n## Sources\n\n- [Room](teamhub://documents/d/versions/v)\n",
      );
    await expect(
      runWeeklyCli([
        "run",
        "--week-start",
        "2026-10-12",
        "--memory-root",
        root,
      ]),
    ).resolves.toEqual({ processedSubjectCount: 0 });
    expect(model).not.toHaveBeenCalled();
    expect(
      await fs.readFile(
        path.join(root, "agent_alice/memory/timeline/weekly/2026-10-12.md"),
        "utf8",
      ),
    ).toBe("Existing report must survive");
  },
);
it("does not classify a missing Daily as an empty week when Session collection is present", async () => {
  await write(
    "evidence/2026-10-13/sessions/room_a.md",
    "Raw collected, Daily pending",
  );
  await expect(
    runWeeklyCli(["run", "--week-start", "2026-10-12", "--memory-root", root]),
  ).rejects.toThrow("Daily report is not ready");
  expect(model).not.toHaveBeenCalled();
});
it("skips a published Session week whose completed Daily has no substantive evidence", async () => {
  await write(
    "timeline/daily/2026-10-13.md",
    "## Daily Work\n\nNone observed.\n\n## Pattern\n\nNone observed.\n",
  );
  await write("timeline/weekly/2026-10-12.md", "Existing report must survive");
  readWiki.mockResolvedValue({
    isCurrent: true,
    pages: [{ path: "sessions/2026-10-13/room_a.md" }],
  });
  await expect(
    runWeeklyCli(["run", "--week-start", "2026-10-12", "--memory-root", root]),
  ).resolves.toEqual({ processedSubjectCount: 0 });
  expect(model).not.toHaveBeenCalled();
  expect(
    await fs.readFile(
      path.join(root, "agent_alice/memory/timeline/weekly/2026-10-12.md"),
      "utf8",
    ),
  ).toBe("Existing report must survive");
});
it("finds current-week evidence only in a rendered Daily with activity items", () => {
  const daily = (resolved: string[]) =>
    renderDailyReport(
      {
        title: "Day",
        description: "Day.",
        source_refs: ["room_a"],
        daily_work: [],
        resolved_items: resolved,
        unresolved_items: [],
        tomorrow_focus: [],
        changes_compared_to_yesterday: [],
        pattern: [],
      },
      {
        date: "2026-10-13",
        memorySubjectKey: "agent_alice",
        hasYesterdayBaseline: false,
        catalog: [{ sourceRef: "room_a", resource: "teamhub://x", title: "A" }],
        now: new Date(),
      },
    );
  const collection = (path: string, content: string): WeeklyCollection => ({
    schemaVersion: 1,
    weekStart: "2026-10-12",
    weekEnd: "2026-10-18",
    timeZone: "Asia/Shanghai",
    generatedAt: "now",
    source: { memoryRoot: root },
    memorySubjectKey: "agent_alice",
    existingMemoryFiles: [{ path, content }],
  });
  const dailyPath = "agent_alice/timeline/daily/2026-10-13.md";
  expect(
    hasCurrentWeekEvidence(collection(dailyPath, daily(["Shipped."]))),
  ).toBe(true);
  expect(hasCurrentWeekEvidence(collection(dailyPath, daily([])))).toBe(false);
  expect(
    hasCurrentWeekEvidence(
      collection(
        "agent_alice/timeline/weekly/2026-10-05.md",
        daily(["Shipped."]),
      ),
    ),
  ).toBe(false);
});

it("P2-5: quarantines and rebuilds Weekly collections with wrong weekEnd or out-of-window evidence during prompt and apply", async () => {
  const validDaily = renderDailyReport(
    {
      title: "Tuesday",
      description: "Shipped recovery.",
      source_refs: ["room_a"],
      daily_work: [],
      resolved_items: ["Shipped recovery."],
      unresolved_items: [],
      tomorrow_focus: [],
      changes_compared_to_yesterday: [],
      pattern: [],
    },
    {
      date: "2026-10-13",
      memorySubjectKey: "agent_alice",
      hasYesterdayBaseline: false,
      catalog: [{ sourceRef: "room_a", resource: "teamhub://x", title: "A" }],
      now: new Date("2026-10-13T10:00:00.000Z"),
    },
  );
  await write("timeline/daily/2026-10-13.md", validDaily);

  const weeklyDir = path.join(root, "updates/weekly/2026-10-12/agent_alice");
  const collectionPath = path.join(weeklyDir, "collection.json");
  await fs.mkdir(weeklyDir, { recursive: true });

  // 1. Wrong weekEnd during `prompt` -> quarantined and rebuilt with exact weekEnd 2026-10-18.
  await fs.writeFile(
    collectionPath,
    JSON.stringify({
      schemaVersion: 1,
      weekStart: "2026-10-12",
      weekEnd: "2026-10-25",
      timeZone: "UTC",
      generatedAt: "2026-10-18T00:00:00.000Z",
      source: { memoryRoot: root },
      memorySubjectKey: "agent_alice",
      existingMemoryFiles: [
        {
          path: "agent_alice/timeline/daily/2026-10-13.md",
          content: validDaily,
        },
      ],
    }),
    "utf8",
  );
  await runWeeklyCli([
    "prompt",
    "--week-start",
    "2026-10-12",
    "--memory-root",
    root,
  ]);
  const rebuiltAfterPrompt = JSON.parse(
    await fs.readFile(collectionPath, "utf8"),
  ) as WeeklyCollection;
  expect(rebuiltAfterPrompt.weekEnd).toBe("2026-10-18");
  expect(
    (await fs.readdir(weeklyDir)).filter((name) =>
      name.startsWith("collection.json.corrupt."),
    ),
  ).toHaveLength(1);

  // 2. Out-of-window Daily injected into cached collection.json during `apply` -> quarantined and rebuilt.
  await fs.writeFile(
    collectionPath,
    JSON.stringify({
      schemaVersion: 1,
      weekStart: "2026-10-12",
      weekEnd: "2026-10-18",
      timeZone: "UTC",
      generatedAt: "2026-10-18T00:00:00.000Z",
      source: { memoryRoot: root },
      memorySubjectKey: "agent_alice",
      existingMemoryFiles: [
        {
          path: "agent_alice/timeline/daily/2026-09-01.md",
          content: "STALE_OUT_OF_WINDOW_DAILY",
        },
      ],
    }),
    "utf8",
  );
  await fs.writeFile(
    path.join(weeklyDir, "weekly.llm-output.json"),
    JSON.stringify({
      description: "Weekly recovery complete.",
      source_refs: ["daily_2026-10-13"],
      closed_works: ["Shipped recovery [[source:daily_2026-10-13]]."],
      ongoing_works: [],
      open_works: [],
      big_change: [],
      work_intensity: "Steady week.",
      pattern: [],
    }),
    "utf8",
  );
  await expect(
    runWeeklyCli([
      "apply",
      "--week-start",
      "2026-10-12",
      "--memory-root",
      root,
    ]),
  ).resolves.toEqual({ processedSubjectCount: 1 });
  expect(
    (await fs.readdir(weeklyDir)).filter((name) =>
      name.startsWith("collection.json.corrupt."),
    ),
  ).toHaveLength(2);
  const appliedWeekly = await fs.readFile(
    path.join(root, "agent_alice/memory/timeline/weekly/2026-10-12.md"),
    "utf8",
  );
  expect(appliedWeekly).toContain("Shipped recovery");
  expect(appliedWeekly).not.toContain("2026-09-01");
});
