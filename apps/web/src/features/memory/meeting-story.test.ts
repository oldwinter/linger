import { describe, expect, it, onTestFinished } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { meetingStoryBeats, storySentence } from "./meeting-story";

const markdown = `## Decisions And Outcomes

- Decision: Ship the Friday release.
- Completed: The design review.

## Meeting Summary

### Release plan

- Open the beta.

## Action Items

- Action: Send the notes.
`;

describe("meetingStoryBeats", () => {
  it("turns decisions, scenes, and open work into lines you could say", () => {
    expect(meetingStoryBeats(markdown).map(storySentence)).toEqual([
      "You decided: Ship the Friday release.",
      "You finished: The design review.",
      "You talked about Release plan.",
      "Still open: Send the notes.",
    ]);
  });

  it("localizes meeting story sentences in zh-CN", async () => {
    await setLanguage("zh-CN");
    onTestFinished(() => resetLanguageForTest());
    const words = zhCN.memorySubpages;
    expect(meetingStoryBeats(markdown).map(storySentence)).toEqual([
      words.storyBeatDecision.replace("{text}", "Ship the Friday release."),
      words.storyBeatFinished.replace("{text}", "The design review."),
      words.storyBeatScene.replace("{text}", "Release plan"),
      words.storyBeatOpen.replace("{text}", "Send the notes."),
    ]);
  });
});
