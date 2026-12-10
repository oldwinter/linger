import { describe, expect, it, onTestFinished } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { seedProfile } from "@/test/teamhub-seed";

import {
  introductionLines,
  introductionNote,
  introductionParagraphs,
  noteWithIntroduction,
} from "./introduction";

describe("introduction", () => {
  it("leads with how you work and keeps an existing note", () => {
    const lines = introductionLines(seedProfile);
    const paragraphs = introductionParagraphs(lines, "work");
    expect(paragraphs[0]).toBe(
      "Jenny Bin works like this: Keeps execution close to customer outcomes.",
    );
    expect(paragraphs[1]).toBe("This is Jenny Bin.");
    const note = introductionNote(paragraphs);
    expect(noteWithIntroduction("Buy milk", note)).toBe(`Buy milk\n\n${note}`);
    expect(noteWithIntroduction(`Buy milk\n\n${note}`, note)).toBe(
      `Buy milk\n\n${note}`,
    );
  });

  it("localizes generated introduction lines and note heading in zh-CN", async () => {
    await setLanguage("zh-CN");
    onTestFinished(() => resetLanguageForTest());
    const lines = introductionLines(seedProfile);
    const paragraphs = introductionParagraphs(lines, "person");
    expect(paragraphs[0]).toBe(
      zhCN.wikiSubpages.introLinePerson.replace("{name}", "Jenny Bin"),
    );
    expect(introductionNote(paragraphs)).toContain(
      zhCN.wikiSubpages.introNoteHeading,
    );
  });
});
