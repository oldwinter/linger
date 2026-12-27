import { describe, expect, it, onTestFinished } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { seedProfile } from "@/test/teamhub-seed";

import {
  memoryChanges,
  previousRememberedRevision,
} from "./remembered-changes";

describe("memoryChanges", () => {
  it("names an overview that changed and a point that was added", () => {
    const current = structuredClone(seedProfile);
    current.communication_style.overview = "Short questions, then a decision.";
    current.working_style.points.push({
      title: "Focus",
      text: "One thread at a time.",
      items: [],
    });
    const changes = memoryChanges(current, seedProfile);
    expect(changes).toEqual([
      expect.objectContaining({
        section: "Communication style",
        kind: "changed",
        label: "Overview",
        before: "Direct and written-first.",
        after: "Short questions, then a decision.",
      }),
      expect.objectContaining({
        section: "Working style",
        kind: "added",
        label: "Focus",
        after: "One thread at a time.",
      }),
    ]);
  });

  it("treats a missing previous revision as the whole profile being new", () => {
    const changes = memoryChanges(seedProfile);
    expect(changes.some((change) => change.label === "Name")).toBe(true);
    expect(
      previousRememberedRevision({
        current: revision("current"),
        history: [revision("current"), revision("older")],
      })?.id,
    ).toBe("older");
  });

  it("localizes profile section and field labels when Chinese is active", async () => {
    await setLanguage("zh-CN");
    onTestFinished(() => resetLanguageForTest());
    const current = structuredClone(seedProfile);
    current.name = "Jenny Lin";
    current.communication_style.overview = "Short written-first updates.";
    const changes = memoryChanges(current, seedProfile);
    expect(changes).toEqual([
      expect.objectContaining({
        kind: "changed",
        label: zhCN.wikiSubpages.profileFieldName,
        section: zhCN.wikiSubpages.profileFieldName,
      }),
      expect.objectContaining({
        kind: "changed",
        label: zhCN.wikiSubpages.profileFieldOverview,
        section: zhCN.wiki.communicationStyle,
      }),
    ]);
  });

  it("handles null history, points, items, and timeline details safely", () => {
    expect(
      previousRememberedRevision({
        current: revision("current"),
        history: null,
      }),
    ).toBeUndefined();
    const sparse = {
      ...structuredClone(seedProfile),
      background: {
        overview: null as unknown as string,
        points: null as unknown as [],
        timeline: [
          {
            description: null as unknown as string,
            details: null as unknown as string[],
            organization: "Northstar",
            period: "2026",
            place: "",
            role: "Engineer",
          },
        ],
      },
      working_style: {
        overview: "Focused",
        points: [
          {
            items: null as unknown as string[],
            text: null as unknown as string,
            title: "Cadence",
          },
        ],
      },
    };
    expect(() => memoryChanges(sparse)).not.toThrow();
  });
});

function revision(id: string) {
  return {
    created_at: "2026-08-11T08:00:00.000Z",
    id,
    markdown: "",
    profile: seedProfile,
    prompt_version: "user-profile-v1",
    tenant_id: "tenant-northstar",
  };
}
