import { describe, expect, it } from "vitest";

import {
  analyzeLocalWritingStyle,
  renderStyleProfileMarkdown,
  sanitizeSampleText,
  splitPastedSamples,
} from "./style-analyzer";

describe("local style-profile analyzer (100% on-device, 0 external bytes)", () => {
  it("sanitizes frontmatter, URLs, emails, and API tokens before style extraction", () => {
    const raw = [
      "---",
      "title: Secret Note",
      "---",
      "From: alice@example.com",
      "Please check https://internal.example.com and token ghp_1234567890abcdef1234567890abcdef1234.",
      "Let's ship the update by Friday.",
    ].join("\n");

    const clean = sanitizeSampleText(raw);
    expect(clean).not.toContain("alice@example.com");
    expect(clean).not.toContain("ghp_");
    expect(clean).not.toContain("https://");
    expect(clean).toContain("Let's ship the update by Friday.");
  });

  it("analyzes English sent samples into all five structured sections of style-profile.md", () => {
    const samples = splitPastedSamples(
      [
        "Quick update on the launch checklist. Two items are done, one needs review before 5pm. Could you take a look when you have 5 minutes?\n\nThanks",
        "Quick update on Friday release. Build is green. Let's hold the blog post until QA signs off.\n\nThanks",
        "Can you check the release notes draft? Keep the summary short and skip buzzwords.\n\nBest",
      ].join("\n\n---\n\n"),
    ).map((text, idx) => ({
      label: `Sent sample ${idx + 1}`,
      sourceKind: "sent_samples" as const,
      text,
    }));

    const analysis = analyzeLocalWritingStyle(samples);
    expect(analysis.sampleCount).toBe(3);
    expect(analysis.dominantLanguage).toBe("en");
    expect(analysis.frequentPhrases).toContain("quick update");
    expect(analysis.bannedAiCliches).toContain("Certainly!");
    expect(analysis.signOffHabits[0]).toMatch(/Thanks|Best/i);

    const md = renderStyleProfileMarkdown(analysis);
    expect(md).toContain("# Personal Writing Style Profile");
    expect(md).toContain("## Opening Habits");
    expect(md).toContain("## Request Framing");
    expect(md).toContain("## Sentence Length & Rhythm");
    expect(md).toContain("## Frequent Phrases & Vocabulary");
    expect(md).toContain("## Banned AI-Cliche Phrases");
    expect(md).toContain("## Sign-Off & Closing");
    expect(md).toContain("0 bytes uploaded");
  });

  it("analyzes Chinese Markdown notes and populates Chinese anti-AI-cliche bans", () => {
    const samples = [
      {
        label: "notes/weekly-1.md",
        sourceKind: "local_notes" as const,
        text: "\u672c\u5468\u7ed3\u8bba\uff1a\u65b0\u7248\u672c\u5df2\u7ecf\u7a33\u5b9a\uff0c\u53ef\u4ee5\u6309\u8ba1\u5212\u53d1\u5e03\u3002\u9ebb\u70e6\u5e2e\u6211\u786e\u8ba4\u4e00\u4e0b\u53d1\u5e03\u6e05\u5355\u3002",
      },
      {
        label: "notes/weekly-2.md",
        sourceKind: "obsidian_vault" as const,
        text: "\u672c\u5468\u7ed3\u8bba\uff1a\u6027\u80fd\u56de\u5f52\u5df2\u4fee\u590d\u3002\u9ebb\u70e6\u5e2e\u6211\u770b\u4e0b\u6700\u540e\u4e00\u6b65\u9a8c\u6536\u3002",
      },
    ];

    const analysis = analyzeLocalWritingStyle(samples);
    expect(analysis.dominantLanguage).toBe("zh");
    expect(analysis.bannedAiCliches).toContain("\u603b\u800c\u8a00\u4e4b");
    expect(analysis.bannedAiCliches).toContain("\u8d4b\u80fd");
    expect(
      analysis.frequentPhrases.some((p) =>
        p.includes("\u672c\u5468\u7ed3\u8bba"),
      ),
    ).toBe(true);
  });
});
