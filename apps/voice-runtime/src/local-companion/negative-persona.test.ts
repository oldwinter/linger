import { describe, expect, it } from "vitest";

import {
  BOT_FM_DJ_MAX_CHINESE_CHARS,
  BOT_FM_DJ_MAX_ENGLISH_WORDS,
  composeBotFmDjDropText,
  detectTextLocale,
  NEGATIVE_PERSONA_PROMPT_RULES,
  sanitizeNegativePersonaText,
} from "./negative-persona.js";

describe("negative-persona guardrails", () => {
  it("exports strict prompt rules without exclamation marks in guidance violations", () => {
    expect(NEGATIVE_PERSONA_PROMPT_RULES).toContain(
      "NEGATIVE PERSONA GUARDRAILS",
    );
    expect(NEGATIVE_PERSONA_PROMPT_RULES).toContain("10-18 English words");
    expect(NEGATIVE_PERSONA_PROMPT_RULES).toContain("15-28 Chinese characters");
  });

  it("replaces ASCII and fullwidth exclamation marks and collapses repeated periods", () => {
    const en = sanitizeNegativePersonaText(
      "Build finished!! Zero regressions! Ready for review...",
    );
    expect(en).not.toContain("!");
    expect(en).toBe("Build finished. Zero regressions. Ready for review.");

    const zh = sanitizeNegativePersonaText(
      "\u6784\u5efa\u5b8c\u6210\uff01\uff01\u6ca1\u6709\u56de\u9000\uff01",
    );
    expect(zh).not.toContain("\uFF01");
    expect(zh).not.toContain("!");
    expect(zh).toBe(
      "\u6784\u5efa\u5b8c\u6210\u3002\u6ca1\u6709\u56de\u9000\u3002",
    );
  });

  it("strips English and Chinese broadcast and help-desk cliches", () => {
    expect(
      sanitizeNegativePersonaText(
        "Welcome to your daily commute briefing! Great news, the migration passed. Have a great day!",
      ),
    ).toBe("the migration passed.");

    expect(
      sanitizeNegativePersonaText(
        "Awesome! Let's dive in: two pull requests need review.",
      ),
    ).toBe("two pull requests need review.");

    expect(
      sanitizeNegativePersonaText(
        "\u6b22\u8fce\u6536\u542c\uff01\u597d\u6d88\u606f\uff0c\u4e24\u4e2a\u9694\u591c\u4efb\u52a1\u5df2\u5b8c\u6210\u3002\u795d\u60a8\u4eca\u5929\u6109\u5feb\uff01",
      ),
    ).toBe("\u4e24\u4e2a\u9694\u591c\u4efb\u52a1\u5df2\u5b8c\u6210\u3002");
  });

  it("strips commit SHAs, file paths, HTTP status codes, and raw snake_case JSON keys", () => {
    const noisy =
      'Merged commit 28d1c3365 touching /Users/alice/linger/apps/teamhub/main.go and C:\\repo\\file.ts after HTTP 502 error code 500 on "audio_wav_base64": briefing_id resolved cleanly.';
    const cleaned = sanitizeNegativePersonaText(noisy);
    expect(cleaned).not.toContain("28d1c3365");
    expect(cleaned).not.toContain("/Users/");
    expect(cleaned).not.toContain("C:\\repo");
    expect(cleaned).not.toContain("502");
    expect(cleaned).not.toContain("500");
    expect(cleaned).not.toContain("audio_wav_base64");
    expect(cleaned).not.toContain("briefing_id");
    expect(cleaned).toContain("resolved cleanly.");
  });

  it("caps DJ drops cleanly to English word and Chinese character budgets", () => {
    const longEn = composeBotFmDjDropText({
      eventKind: "done",
      actorName: "Release Bot",
      summary:
        "Great news! Finished running the entire overnight verification pipeline across every backend service and desktop build with zero failures and ready for merge today!",
      locale: "en",
    });
    expect(longEn).not.toContain("!");
    expect(longEn.toLowerCase()).not.toContain("great news");
    expect(longEn.split(/\s+/u).length).toBeLessThanOrEqual(
      BOT_FM_DJ_MAX_ENGLISH_WORDS,
    );
    expect(longEn.endsWith(".")).toBe(true);

    const longZh = composeBotFmDjDropText({
      eventKind: "needs_you",
      actorName: "\u5de5\u7a0b\u52a9\u624b",
      summary:
        "\u597d\u6d88\u606f\uff01\u9694\u591c\u6d4b\u8bd5\u5168\u90e8\u901a\u8fc7\uff0c\u4f46\u53d1\u5e03\u6279\u6b21\u9700\u8981\u4f60\u786e\u8ba4\u662f\u5426\u7acb\u5373\u5408\u5165\u4e3b\u5206\u652f\u5e76\u89e6\u53d1\u7070\u5ea6\u53d1\u5e03\uff01",
      locale: "zh",
    });
    expect(longZh).not.toContain("\uFF01");
    expect(Array.from(longZh).length).toBeLessThanOrEqual(
      BOT_FM_DJ_MAX_CHINESE_CHARS,
    );
    expect(longZh.endsWith("\u3002")).toBe(true);
  });

  it("detects locale from explicit hints or Han characters", () => {
    expect(detectTextLocale("hello", "zh-CN")).toBe("zh");
    expect(detectTextLocale("\u4f60\u597d", "en-US")).toBe("en");
    expect(detectTextLocale("\u65e9\u5b89")).toBe("zh");
    expect(detectTextLocale("Morning update")).toBe("en");
  });
});
