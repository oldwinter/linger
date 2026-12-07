import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { latestShadowLine } from "./shadow-line";

const now = Date.parse("2026-11-14T12:00:00Z");

describe("latest shadow line", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("names the newest difference from the last two weeks", () => {
    expect(
      latestShadowLine(
        [
          {
            created_at: "2026-11-13T08:00:00Z",
            matter: "AWS invoice",
            shadow_action: "track",
            taken_action: "notify",
          },
          {
            created_at: "2026-11-01T08:00:00Z",
            matter: "Older",
            shadow_action: "silent",
            taken_action: "notify",
          },
        ],
        now,
      ),
    ).toBe(
      "AWS invoice: a shadow rule would follow up later; Another Me chose to tell now",
    );
  });

  it("hides a difference older than two weeks, a future one, or none", () => {
    expect(
      latestShadowLine(
        [
          {
            created_at: "2026-10-01T08:00:00Z",
            matter: "Old",
            shadow_action: "silent",
            taken_action: "notify",
          },
        ],
        now,
      ),
    ).toBeUndefined();
    expect(
      latestShadowLine(
        [
          {
            created_at: "2026-11-15T08:00:00Z",
            matter: "Future",
            shadow_action: "silent",
            taken_action: "notify",
          },
        ],
        now,
      ),
    ).toBeUndefined();
    expect(latestShadowLine([], now)).toBeUndefined();
    expect(latestShadowLine(undefined, now)).toBeUndefined();
    expect(latestShadowLine(null, now)).toBeUndefined();
  });

  it("localizes shadow line copy in zh-CN and falls back safely for unknown action enums", async () => {
    await setLanguage("zh-CN");
    expect(
      latestShadowLine(
        [
          {
            created_at: "2026-11-13T08:00:00Z",
            matter: "AWS invoice",
            shadow_action: "track",
            taken_action: "notify",
          },
        ],
        now,
        translate,
      ),
    ).toBe(
      zhCN.roomList.shadowLineSummary
        .replace("{matter}", "AWS invoice")
        .replace("{shadowAction}", zhCN.roomList.shadowActionTrack)
        .replace("{takenAction}", zhCN.roomList.shadowActionNotify),
    );

    const unknownLine = latestShadowLine(
      [
        {
          created_at: "2026-11-13T08:00:00Z",
          matter: "Budget",
          shadow_action: "escalate" as never,
          taken_action: "defer" as never,
        },
      ],
      now,
      translate,
    );
    expect(unknownLine).toContain("escalate");
    expect(unknownLine).toContain("defer");
    expect(unknownLine).not.toContain("undefined");
  });
});
