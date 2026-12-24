// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { documentTabHints, panelTabText } from "./panel-tab-label";
import {
  PANEL_COLLECTION_TAB_IDS,
  PANEL_COLLECTION_TAB_TITLES,
  type PanelTab,
} from "./panel-tab-types";

function tab(input: Partial<PanelTab> & Pick<PanelTab, "kind">): PanelTab {
  return { id: "tab", lastActivatedAt: 1, title: "", ...input };
}

afterEach(() => {
  resetLanguageForTest();
});

describe("document tab hints", () => {
  const doc = (id: string, title: string) =>
    tab({ id, title, kind: "file", documentId: id });

  it("does not count the Files collection as a second document", () => {
    const library = tab({ kind: "file", title: "Files" });
    expect(documentTabHints([library, doc("a", "report.md")]).size).toBe(0);
  });

  it("distinguishes same-extension files after a long shared prefix", () => {
    const hints = documentTabHints([
      doc("a", "archive-2026-June.md"),
      doc("b", "archive-2026-July.md"),
    ]);
    expect(hints.get("a")).toEqual({ mark: "n", short: "…June.md" });
    expect(hints.get("b")).toEqual({ mark: "l", short: "…July.md" });
  });

  it.each([
    [
      "quarterly-release-alpha.md",
      "quarterly-release-beta.md",
      "readme.md",
      "abr",
    ],
    ["report.md", "report.json", "coverage.json", "mjc"],
    [
      "Cafe\u0301-\u{1f469}\u200d\u{1f4bb}-\u4e00.md",
      "Caf\u00e9-\u{1f469}\u200d\u{1f4bb}-\u4e8c.md",
      "readme.md",
      "\u4e00\u4e8cr",
    ],
  ])("keeps meaningful hints for %s and %s beside %s", (a, b, c, marks) => {
    const hints = documentTabHints([doc("a", a), doc("b", b), doc("c", c)]);
    expect([...hints.values()].map((hint) => hint.mark).join("")).toBe(marks);
    expect(hints.get("a")!.short).toContain(marks[0]);
    expect(hints.get("b")!.short).toContain(marks[1]);
  });

  it("keeps hints nonempty and distinct for empty and prefix-only names", () => {
    const hints = documentTabHints([
      doc("a", ""),
      doc("b", "weekly"),
      doc("c", "weekly.md"),
    ]);
    expect([...hints.values()].map((hint) => hint.mark)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect([...hints.values()].every((hint) => hint.short)).toBe(true);
  });

  it("falls back to distinct numbers if even the compact labels match", () => {
    const hints = documentTabHints([
      doc("a", "notes.md"),
      doc("b", "notes.md"),
      doc("c", "other.md"),
    ]);
    expect([...hints.values()].map((hint) => hint.mark)).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(new Set([...hints.values()].map((hint) => hint.short)).size).toBe(3);
  });
});

describe("panel tab text", () => {
  it("words an Agent tab from the saved name", () => {
    expect(panelTabText(tab({ kind: "agentInfo", title: "Codex" }))).toEqual({
      label: "Agent · Codex",
      name: "Codex",
    });
    expect(
      panelTabText(tab({ kind: "agentActivity", title: "Codex" })),
    ).toEqual({ label: "Activity · Codex", name: "Codex" });
    expect(panelTabText(tab({ kind: "agentInfo" })).label).toBe(
      "Agent · Agent",
    );
  });

  it("distinguishes task and Agent activity for identical names in both languages", async () => {
    const task = tab({ kind: "taskActivity", title: "Nova", taskId: "t1" });
    const agent = tab({ kind: "agentActivity", title: "Nova", actorId: "a1" });
    expect(panelTabText(task)).toEqual({
      label: "Task activity · Nova",
      name: "Nova",
    });
    await setLanguage("zh-CN");
    expect(panelTabText(task).label).toBe(
      zhCN.sidePanel.taskActivityTab.replace("{name}", "Nova"),
    );
    expect(panelTabText(task).label).not.toBe(panelTabText(agent).label);
  });

  it("reads titles saved with the English wording", async () => {
    const info = tab({ kind: "agentInfo", title: "Agent · Codex" });
    const activity = tab({ kind: "agentActivity", title: "Activity · Codex" });
    expect(panelTabText(info).label).toBe("Agent · Codex");
    expect(panelTabText(activity).name).toBe("Codex");

    await setLanguage("zh-CN");
    expect(panelTabText(activity)).toEqual({
      label: zhCN.sidePanel.activityTab.replace("{name}", "Codex"),
      name: "Codex",
    });
  });

  it("names a collection tab after its kind, whatever was saved", async () => {
    const files = tab({
      id: PANEL_COLLECTION_TAB_IDS.file,
      kind: "file",
      title: PANEL_COLLECTION_TAB_TITLES.file,
    });
    const settings = tab({
      id: PANEL_COLLECTION_TAB_IDS.roomSettings,
      kind: "roomSettings",
      title: zhCN.chat.roomSettings,
    });
    expect(panelTabText(files).label).toBe("Files");
    expect(panelTabText(settings).label).toBe("Room settings");

    await setLanguage("zh-CN");
    expect(panelTabText(files).label).toBe(zhCN.sidePanel.filesTab);
    expect(panelTabText(settings).label).toBe(zhCN.chat.roomSettings);
  });

  it("keeps names that are data and words an empty one", () => {
    expect(
      panelTabText(tab({ documentId: "doc-1", kind: "file", title: "Files" }))
        .label,
    ).toBe("Files");
    expect(panelTabText(tab({ kind: "url", title: "example.com" })).label).toBe(
      "example.com",
    );
    const message = { anchorMessageId: "message-1", kind: "thread" } as const;
    expect(panelTabText(tab({ ...message, title: "Ship it" })).label).toBe(
      "Ship it",
    );
    expect(panelTabText(tab(message)).label).toBe("Untitled");
  });

  it("words a Message tab saved as Untitled", async () => {
    const saved = tab({
      anchorMessageId: "message-1",
      kind: "thread",
      title: "Untitled",
    });
    await setLanguage("zh-CN");
    expect(panelTabText(saved).label).toBe(zhCN.sidePanel.untitledTab);
    expect(panelTabText({ ...saved, title: "" }).label).toBe(
      zhCN.sidePanel.untitledTab,
    );
  });
});
