import { describe, expect, it } from "vitest";

import {
  detectRepeatedCorrections,
  type ConversationMessageSample,
} from "./correction-detector";

const USER_ID = "actor-human";
const HELPER_ID = "actor-helper";

function msg(
  id: string,
  authorId: string,
  body: string,
): ConversationMessageSample {
  return { authorId, body, id, kind: "conversation" };
}

describe("detectRepeatedCorrections", () => {
  it("keeps suggested rules within the input limit without splitting an emoji", () => {
    const prefix = "a".repeat(199);
    const hit = detectRepeatedCorrections({
      currentActorId: USER_ID,
      formatBucketRule: () => prefix + "\u{1F30D}",
      messages: [
        msg("m1", USER_ID, "Too wordy, please keep it short"),
        msg("m2", USER_ID, "Still too verbose, be more concise please"),
      ],
    });
    expect(hit?.suggestedRule).toBe(prefix);
  });

  it("does not trigger on a single correction", () => {
    const messages = [
      msg("m1", USER_ID, "Summarize this project doc"),
      msg("m2", HELPER_ID, "Here is a long summary with bullets..."),
      msg("m3", USER_ID, "Too long, keep replies shorter next time"),
    ];
    expect(
      detectRepeatedCorrections({ currentActorId: USER_ID, messages }),
    ).toBeNull();
  });

  it("triggers when the user repeats a similar preference twice with different wording (English)", () => {
    const messages = [
      msg("m1", USER_ID, "Draft a launch note"),
      msg("m2", HELPER_ID, "1. First\n2. Second"),
      msg("m3", USER_ID, "Too wordy, please keep it short"),
      msg("m4", HELPER_ID, "Okay, revised."),
      msg("m5", USER_ID, "Still too verbose, be more concise please"),
    ];

    const hit = detectRepeatedCorrections({
      currentActorId: USER_ID,
      messages,
    });
    expect(hit).not.toBeNull();
    expect(hit?.bucketId).toBe("concise_replies");
    expect(hit?.count).toBe(2);
    expect(hit?.matchedExcerpts).toHaveLength(2);
  });

  it("triggers on repeated custom domain corrections in Chinese via bigram similarity", () => {
    const messages = [
      msg("m1", USER_ID, "\u5e2e\u6211\u5199\u4e00\u4efd\u62a5\u4ef7\u5355"),
      msg("m2", HELPER_ID, "\u62a5\u4ef7\u4e3a 1000 \u5143"),
      msg(
        "m3",
        USER_ID,
        "\u4ee5\u540e\u62a5\u4ef7\u7edf\u4e00\u7528\u7f8e\u5143\u6807\u6ce8\uff0c\u4e0d\u8981\u7528\u4eba\u6c11\u5e01",
      ),
      msg(
        "m4",
        HELPER_ID,
        "\u597d\u7684\uff0c\u4e0b\u4e00\u7248\u62a5\u4ef7 2000 \u5143",
      ),
      msg(
        "m5",
        USER_ID,
        "\u6211\u8bf4\u8fc7\u4e86\uff0c\u62a5\u4ef7\u7edf\u4e00\u7528\u7f8e\u5143\u6807\u6ce8\uff0c\u522b\u7528\u4eba\u6c11\u5e01",
      ),
    ];

    const hit = detectRepeatedCorrections({
      currentActorId: USER_ID,
      messages,
    });
    expect(hit).not.toBeNull();
    expect(hit?.count).toBe(2);
    expect(hit?.suggestedRule).toContain("\u7f8e\u5143");
  });

  it("skips preferences already saved in existingRules or dismissed by the user", () => {
    const messages = [
      msg("m1", USER_ID, "Don't use bullet lists please"),
      msg("m2", HELPER_ID, "- item 1"),
      msg("m3", USER_ID, "Again, stop using bullet lists"),
    ];

    const first = detectRepeatedCorrections({
      currentActorId: USER_ID,
      messages,
    });
    expect(first?.bucketId).toBe("no_bullets");

    expect(
      detectRepeatedCorrections({
        currentActorId: USER_ID,
        existingRules: ["Write in short paragraphs without bullet lists"],
        messages,
      }),
    ).toBeNull();

    expect(
      detectRepeatedCorrections({
        currentActorId: USER_ID,
        dismissedFingerprints: new Set([first!.fingerprint]),
        messages,
      }),
    ).toBeNull();
  });
});
