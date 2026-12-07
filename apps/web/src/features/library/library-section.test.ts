import { describe, expect, it } from "vitest";

import { sectionHasSidebar, workspaceSection } from "./library-section";

describe("workspaceSection", () => {
  it("keeps the sidebar mounted for meeting detail and meeting companion routes", () => {
    for (const path of [
      "/t/tenant-northstar/library/meetings",
      "/t/tenant-northstar/library/meeting-reminders",
      "/t/tenant-northstar/library/meeting-story",
      "/t/tenant-northstar/library/carry-decision",
      "/t/tenant-northstar/library/up-next",
    ]) {
      const section = workspaceSection(path);
      expect(section).toBeNull();
      expect(sectionHasSidebar(section)).toBe(true);
    }
  });

  it("maps overview, day, and wiki routes without the file-tree sidebar", () => {
    expect(workspaceSection("/t/tenant-northstar/library")).toBe("overview");
    expect(workspaceSection("/t/tenant-northstar/library/day")).toBe(
      "overview",
    );
    expect(workspaceSection("/t/tenant-northstar/library/wiki")).toBe("wiki");
    expect(sectionHasSidebar("overview")).toBe(false);
    expect(sectionHasSidebar("wiki")).toBe(false);
  });
});
