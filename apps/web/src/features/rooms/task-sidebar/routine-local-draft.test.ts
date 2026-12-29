// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyRoutineDraft } from "./routine-cadence";
import {
  discardRoutineDraft,
  type LocalRoutineDraft,
  readRoutineDraft,
  routineDraftKey,
  saveRoutineDraft,
} from "./routine-local-draft";
import { routineSources } from "./routine-preflight";
import { preflightCopy } from "./routine-preflight-copy";

const key = routineDraftKey("user", "tenant", "room", "routine")!;
const value: LocalRoutineDraft = {
  enabled: false,
  name: "Daily brief",
  mention: "agent",
  revision: 2,
  draft: {
    ...emptyRoutineDraft(),
    kind: "weekly",
    weekdays: ["monday", "friday"],
    instruction: "Summarize the day",
    time: "14:30",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(key);
});

describe("disabled local automation drafts", () => {
  it("keeps account, tenant, room, routine and new target boundaries distinct", () => {
    expect(saveRoutineDraft(key, value)).toBe(true);
    expect(readRoutineDraft(key)).toEqual(value);
    for (const other of [
      routineDraftKey("other", "tenant", "room", "routine"),
      routineDraftKey("user", "other", "room", "routine"),
      routineDraftKey("user", "tenant", "other", "routine"),
      routineDraftKey("user", "tenant", "room", "other"),
      routineDraftKey("user", "tenant", "room"),
    ])
      expect(readRoutineDraft(other)).toBeNull();
    expect(
      routineDraftKey("user", "tenant", "room", undefined, "one"),
    ).not.toBe(routineDraftKey("user", "tenant", "room", undefined, "two"));
    expect(routineDraftKey("user", "a:b", "c")).not.toBe(
      routineDraftKey("user", "a", "b:c"),
    );
    expect(routineDraftKey("", "tenant", "room")).toBeNull();
    expect(routineDraftKey("user", undefined, "room")).toBeNull();
    expect(saveRoutineDraft(null, value)).toBe(false);
  });

  it("rejects corrupt, oversized, active, partial and ill-typed records", () => {
    const invalid = [
      "{",
      "null",
      "true",
      JSON.stringify({ ...value, name: "x".repeat(33000) }),
      JSON.stringify({ ...value, enabled: true }),
      JSON.stringify({ ...value, draft: {} }),
      ...[
        { kind: "event_listener" },
        { time: 9 },
        { weekdays: ["someday"] },
        { eventRules: [{ source: "slack", event: "message", from: [1] }] },
        { token: "unexpected" },
      ].map((fields) =>
        JSON.stringify({ ...value, draft: { ...value.draft, ...fields } }),
      ),
    ];
    for (const raw of invalid) {
      localStorage.setItem(key, raw);
      expect(readRoutineDraft(key)).toBeNull();
    }
  });

  it("refuses credentials in free text, rule filters and unexpected properties, even on read", () => {
    for (const draft of [
      { ...value.draft, instruction: "Bearer demo_secret_12345" },
      { ...value.draft, precheckCommand: "test token=sample" },
      {
        ...value.draft,
        eventRules: [
          {
            source: "slack" as const,
            event: "message",
            contains: "ghp_demo123456",
          },
        ],
      },
      {
        ...value.draft,
        eventRules: [
          {
            source: "slack" as const,
            event: "message",
            connect_url: "private",
          },
        ],
      },
    ]) {
      expect(saveRoutineDraft(key, { ...value, draft })).toBe(false);
      expect(localStorage.getItem(key)).toBeNull();
      localStorage.setItem(key, JSON.stringify({ ...value, draft }));
      expect(readRoutineDraft(key)).toBeNull();
      localStorage.removeItem(key);
    }
  });

  it("does not lose a newer draft or throw if storage is full or inaccessible", () => {
    const updated = { ...value, name: "Updated" };
    expect(saveRoutineDraft(key, updated)).toBe(true);
    expect(discardRoutineDraft(key, value)).toBe(false);
    expect(readRoutineDraft(key)).toEqual(updated);
    expect(discardRoutineDraft(key, updated)).toBe(true);
    expect(saveRoutineDraft(key, { ...value, name: "x".repeat(33000) })).toBe(
      false,
    );
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Quota");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Blocked");
    });
    expect(saveRoutineDraft(key, value)).toBe(false);
    expect(readRoutineDraft(key)).toBeNull();
    expect(discardRoutineDraft(key, value)).toBe(false);
  });

  it("uses structured sources, ignores stale editor fields and deduplicates providers", () => {
    const base = emptyRoutineDraft();
    expect(
      routineSources({ ...base, instruction: "Check Gmail and GitHub" }),
    ).toEqual({ triggers: [], delivery: undefined });
    const watch = {
      ...base,
      mode: "watch_pr" as const,
      resultsToMode: "linear_issue" as const,
      resultsToTarget: "acme-ws:ENG-123",
    };
    expect(routineSources(watch)).toEqual({
      triggers: ["github"],
      delivery: undefined,
    });
    expect(routineSources(watch, true)).toEqual({
      triggers: ["github"],
      delivery: { provider: "linear", scope: "acme-ws", imId: undefined },
    });
    expect(
      routineSources({ ...base, mode: "once_wait", waitEventSource: "linear" }),
    ).toEqual({ triggers: ["linear"], delivery: undefined });
    expect(
      routineSources({
        ...base,
        mode: "event_listener",
        eventRules: [
          { source: "calendar", event: "created" },
          { source: "calendar", event: "updated" },
          { source: "slack", event: "mention" },
        ],
        resultsToMode: "linear_issue",
      }),
    ).toEqual({
      triggers: ["calendar", "slack"],
      delivery: { provider: "linear", scope: undefined, imId: undefined },
    });
  });

  it("supplies all local strings in both languages and falls back to English", () => {
    const en = preflightCopy("en");
    const zh = preflightCopy("zh-CN");
    expect(Object.keys(zh)).toEqual(Object.keys(en));
    expect(
      Object.values(zh).every((message) => /[\u4e00-\u9fff]/u.test(message)),
    ).toBe(true);
    expect(
      Object.values(en).every((message) => message.trim().length > 0),
    ).toBe(true);
    expect(en.save).toBe("Save local draft");
    expect(zh.save).toBe(
      "\u4fdd\u5b58\u672c\u5730\u672a\u542f\u7528\u8349\u7a3f",
    );
    expect(preflightCopy("fr")).toBe(en);
    expect(preflightCopy("__proto__")).toBe(en);
  });
});
