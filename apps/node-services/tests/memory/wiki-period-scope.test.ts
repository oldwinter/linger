vi.mock("../../src/memory/collector.js", async (original) => ({
  ...(await original<typeof import("../../src/memory/collector.js")>()),
  loadAnotherMeSubjects: async () => [
    { memorySubjectKey: "agent_scope", representedHumanActorId: "actor_scope" },
  ],
}));
vi.mock("../../src/memory/pocket-note-source.js", () => ({
  stagePocketNote: async () => false,
}));
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectDaily, dailyPrompt } from "../../src/memory/daily-cli.js";
import { collectWeekly } from "../../src/memory/sync-runners.js";
import { writeWeeklyPrompt } from "../../src/memory/prompt.js";
const subject = "agent_scope";
const date = "2026-09-02";
describe("unified Wiki period scope", () => {
  it.for(["en", "zh-CN", undefined] as const)(
    "uses the owner's report language (%s) without rewriting earlier reports",
    async (reportLanguage, { onTestFinished }) => {
      const memoryRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "report-language-"),
      );
      onTestFinished(() => fs.rm(memoryRoot, { recursive: true, force: true }));
      const owner = {
        tenantId: "tenant_1",
        agentActorId: "actor_agent",
        agentManagementId: subject,
        agentDisplayName: "Another Me",
        memorySubjectKey: subject,
        representedHumanActorId: "actor_alice",
        representedHumanDisplayName: "Alice",
        representedHumanAccountId: "account_1",
        reportLanguage,
      };
      const options = {
        date,
        weekStart: date,
        memoryRoot,
        concurrency: 1,
        subject: owner,
      };
      const previous = path.join(
        memoryRoot,
        subject,
        "memory/timeline/daily/2026-09-01.md",
      );
      await fs.mkdir(path.dirname(previous), { recursive: true });
      await fs.writeFile(previous, "Published report");
      const daily = await dailyPrompt(
        options,
        await collectDaily(options, false),
      );
      const weekly = await writeWeeklyPrompt(
        options,
        await collectWeekly(options, subject),
        owner,
      );
      for (const prompt of [daily, weekly.split]) {
        const human = JSON.parse(prompt.input).representedHuman;
        expect(human.outputLanguage).toBe(reportLanguage);
        expect(prompt.instructions).toContain(
          "representedHuman.outputLanguage",
        );
        expect(prompt.instructions).toContain(
          "Simplified Chinese with standard mainland Chinese",
        );
      }
      expect(await fs.readFile(previous, "utf8")).toBe("Published report");
    },
  );
});
