import { describe, it, expect } from "vitest";
import {
  addPane,
  detachPane,
  emptyLayout,
  geometry,
  panes,
  paneFor,
  restoreLayout,
  setPaneOwned,
  setRatio,
} from "./terminal-layout";
import { isPlainLaunch, terminalProjectScope } from "./terminal-project";
import { sampleTerminal } from "./terminal-test-fixtures";

const terminal = sampleTerminal({ address: "t1", pid: 11, argv: ["bash"] });
const first = paneFor("core", terminal, true);
const second = paneFor("core", { ...terminal, address: "t2", pid: 22 }, true);
const third = paneFor("core", { ...terminal, address: "t3", pid: 33 }, true);
const one = addPane(emptyLayout, first);
const split = addPane(addPane(one, second, "horizontal"), third, "vertical");
describe("local terminal workspace", () => {
  it("restores nested geometry and keeps focus after a sibling detaches", () => {
    const saved = restoreLayout(JSON.stringify(split));
    expect(saved).toEqual(split);
    const tab = saved.projects[0]!.tabs[0]!;
    expect(tab.active).toBe(third.id);
    const boxes = geometry(setRatio(tab.tree, "b", 0.35));
    expect(boxes.leaves.map((p) => p.box)).toEqual([
      { x: 0, y: 0, w: 50, h: 100 },
      { x: 50, y: 0, w: 50, h: 35 },
      { x: 50, y: 35, w: 50, h: 65 },
    ]);
    const left = detachPane(saved, second.id).projects[0]!.tabs[0]!;
    expect(panes(left.tree)).toEqual([first, third]);
    expect(left.active).toBe(third.id);
    expect(detachPane(one, first.id).projects[0]?.tabs).toEqual([]);
  });
  it("reselects existing panes without duplication and isolates scopes by account and tenant while sharing across Rooms", () => {
    const layout = addPane(split, {
      ...third,
      id: "other",
      cwd: "/other/worktree",
    });
    expect(layout.projects).toHaveLength(2);
    const focused = addPane(layout, first);
    expect(focused.index).toBe(0);
    expect(focused.projects[0]?.tabs[0]?.active).toBe(first.id);
    expect(focused.projects[0]?.tabs).toHaveLength(1);
    expect(addPane(one, second).projects[0]?.tabs).toHaveLength(2);
    expect(
      new Set([
        terminalProjectScope("a", "t"),
        terminalProjectScope("b", "t"),
        terminalProjectScope("a", "t2"),
      ]).size,
    ).toBe(3);
  });
  it("rejects corrupt, duplicated and out-of-range layouts", () => {
    expect(restoreLayout("{bad")).toEqual(emptyLayout);
    expect(restoreLayout(JSON.stringify({ ...one, index: 3 }))).toEqual(
      emptyLayout,
    );
    expect(
      restoreLayout(
        JSON.stringify({
          projects: [...one.projects, ...one.projects],
          index: 0,
        }),
      ),
    ).toEqual(emptyLayout);
  });
  it("requires a local, positively identified launch and rejects address reuse", () => {
    expect(first.owned).toBe(true);
    expect(paneFor("core", terminal).owned).toBe(false);
    for (const patch of [
      { pid: null },
      { reported: true },
      { address: "remote/t1" },
      { labels: { "linger.agent": "codex" } },
      { template: "agent" },
      { state: "finished" },
    ]) {
      expect(paneFor("core", { ...terminal, ...patch }, true).owned).toBe(
        false,
      );
    }
    expect(paneFor("new", terminal, true).id).not.toBe(first.id);
    expect(
      paneFor("core", { ...terminal, created_ms: 1234 }, true).id,
    ).not.toBe(first.id);
    expect(paneFor("core", { ...terminal, pid: 22 }, true).id).not.toBe(
      first.id,
    );
    for (const request of [
      { line: "command" },
      { template: "agent" },
      { on: "remote" },
      { labels: { "herdr.space": "shared" } },
    ])
      expect(isPlainLaunch(request)).toBe(false);
  });
  it("toggles pane ownership immutably across split trees", () => {
    const observed = paneFor("core", terminal, false);
    const base = addPane(emptyLayout, observed);
    const taken = setPaneOwned(base, observed.id, true);
    expect(panes(taken.projects[0]!.tabs[0]!.tree)[0]!.owned).toBe(true);
    expect(setPaneOwned(taken, observed.id, true)).toBe(taken);
    const released = setPaneOwned(taken, observed.id, false);
    expect(panes(released.projects[0]!.tabs[0]!.tree)[0]!.owned).toBe(false);
  });
});
