import { isRecord } from "@linger/service-kit";
import { canResumeShell, terminalIdentity } from "./terminal-project";
import type { HerdrCoreTerminal } from "./types";

export type Axis = "horizontal" | "vertical";
export interface Pane {
  id: string;
  address: string;
  owned: boolean;
  cwd: string;
}
export type Tree = Pane | { axis: Axis; ratio: number; a: Tree; b: Tree };
export interface Tab {
  tree: Tree;
  active: string;
  zoom: boolean;
}
export interface Project {
  cwd: string;
  tabs: Tab[];
  index: number;
}
export interface Layout {
  projects: Project[];
  index: number;
}
export const emptyLayout: Layout = { projects: [], index: 0 };

export function panes(tree: Tree): Pane[] {
  return "id" in tree ? [tree] : [...panes(tree.a), ...panes(tree.b)];
}
function validTree(
  value: unknown,
  seen: Set<string>,
  depth = 0,
): value is Tree {
  if (!isRecord(value) || depth > 32) return false;
  if ("id" in value) {
    if (
      typeof value.id !== "string" ||
      seen.has(value.id) ||
      typeof value.cwd !== "string" ||
      typeof value.address !== "string" ||
      typeof value.owned !== "boolean"
    )
      return false;
    seen.add(value.id);
    return true;
  }
  return (
    (value.axis === "horizontal" || value.axis === "vertical") &&
    typeof value.ratio === "number" &&
    value.ratio >= 0.15 &&
    value.ratio <= 0.85 &&
    validTree(value.a, seen, depth + 1) &&
    validTree(value.b, seen, depth + 1)
  );
}
function validIndex(index: unknown, length: number) {
  return (
    typeof index === "number" &&
    Number.isInteger(index) &&
    index >= 0 &&
    index < Math.max(length, 1)
  );
}
export function restoreLayout(raw: string | null): Layout {
  if (!raw) return emptyLayout;
  try {
    const data: unknown = JSON.parse(raw);
    const seen = new Set<string>();
    if (
      isRecord(data) &&
      Array.isArray(data.projects) &&
      validIndex(data.index, data.projects.length) &&
      data.projects.every(
        (project: unknown) =>
          isRecord(project) &&
          typeof project.cwd === "string" &&
          Array.isArray(project.tabs) &&
          validIndex(project.index, project.tabs.length) &&
          project.tabs.every(
            (tab: unknown) =>
              isRecord(tab) &&
              validTree(tab.tree, seen) &&
              typeof tab.zoom === "boolean" &&
              panes(tab.tree).some((p) => p.id === tab.active),
          ),
      )
    )
      return data as unknown as Layout;
  } catch {
    /* Corrupt browser state never authorizes input. */
  }
  return emptyLayout;
}

export function mapTree(
  tree: Tree,
  fn: (node: Tree) => Tree | null,
): Tree | null {
  if ("id" in tree) return fn(tree);
  const a = mapTree(tree.a, fn),
    b = mapTree(tree.b, fn);
  if (!a || !b) return a ?? b;
  return fn(a === tree.a && b === tree.b ? tree : { ...tree, a, b });
}
export function editProject(
  layout: Layout,
  change: (project: Project) => Project,
): Layout {
  return {
    ...layout,
    projects: layout.projects.map((p, i) =>
      i === layout.index ? change(p) : p,
    ),
  };
}
export function editTab(layout: Layout, change: (tab: Tab) => Tab): Layout {
  return editProject(layout, (project) => ({
    ...project,
    tabs: project.tabs.map((tab, i) =>
      i === project.index ? change(tab) : tab,
    ),
  }));
}
export function detachPane(layout: Layout, id: string) {
  return editProject(layout, (p) => {
    const tab = p.tabs[p.index];
    if (!tab) return p;
    const tree = mapTree(tab.tree, (node) =>
      "id" in node && node.id === id ? null : node,
    );
    if (!tree) {
      const tabs = p.tabs.filter((_, i) => i !== p.index);
      return {
        ...p,
        tabs,
        index: Math.max(0, Math.min(p.index, tabs.length - 1)),
      };
    }
    const active = tab.active === id ? panes(tree)[0]!.id : tab.active;
    return {
      ...p,
      tabs: p.tabs.map((t) => (t === tab ? { tree, active, zoom: false } : t)),
    };
  });
}
export function addPane(layout: Layout, pane: Pane, axis?: Axis): Layout {
  for (const [i, p] of layout.projects.entries()) {
    const index = p.tabs.findIndex((t) =>
      panes(t.tree).some((x) => x.id === pane.id),
    );
    if (index >= 0)
      return editProject({ ...layout, index: i }, (project) => ({
        ...project,
        index,
        tabs: p.tabs.map((t, j) =>
          j === index ? { ...t, active: pane.id } : t,
        ),
      }));
  }
  const current = layout.projects[layout.index];
  if (axis && current?.tabs[current.index]) {
    return editTab(layout, (tab) => ({
      ...tab,
      active: pane.id,
      zoom: false,
      tree: mapTree(tab.tree, (node) =>
        "id" in node && node.id === tab.active
          ? { axis, ratio: 0.5, a: node, b: pane }
          : node,
      )!,
    }));
  }
  const tab = { tree: pane, active: pane.id, zoom: false };
  const index = layout.projects.findIndex((p) => p.cwd === pane.cwd);
  if (index < 0)
    return {
      projects: [...layout.projects, { cwd: pane.cwd, index: 0, tabs: [tab] }],
      index: layout.projects.length,
    };
  return editProject({ ...layout, index }, (p) => ({
    ...p,
    index: p.tabs.length,
    tabs: [...p.tabs, tab],
  }));
}

export function paneFor(
  coreId: string | null | undefined,
  terminal: HerdrCoreTerminal,
  ownLaunch = false,
): Pane {
  return {
    id: terminalIdentity(coreId, terminal),
    address: terminal.address,
    cwd: terminal.labels?.["linger.worktree"] || terminal.cwd,
    owned: Boolean(
      ownLaunch &&
      canResumeShell(terminal) &&
      coreId &&
      terminal.created_ms &&
      terminal.pid,
    ),
  };
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export const fullBox: Box = { x: 0, y: 0, w: 100, h: 100 };
// Flat siblings keep React keys and attach sessions stable as a leaf splits
// or its sibling closes. All coordinates are relative to the same canvas.
export function geometry(tree: Tree) {
  const leaves: { pane: Pane; box: Box }[] = [];
  const handles: { node: Exclude<Tree, Pane>; box: Box; path: string }[] = [];
  function walk(node: Tree, box: Box, path: string) {
    if ("id" in node) {
      leaves.push({ pane: node, box });
      return;
    }
    handles.push({ node, box, path });
    const { x, y, w, h } = box;
    if (node.axis === "horizontal") {
      const span = w * node.ratio;
      walk(node.a, { x, y, w: span, h }, path + "a");
      walk(node.b, { x: x + span, y, w: w - span, h }, path + "b");
    } else {
      const span = h * node.ratio;
      walk(node.a, { x, y, w, h: span }, path + "a");
      walk(node.b, { x, y: y + span, w, h: h - span }, path + "b");
    }
  }
  walk(tree, fullBox, "");
  return { leaves, handles };
}
export function setRatio(tree: Tree, path: string, ratio: number): Tree {
  if ("id" in tree) return tree;
  if (!path) return { ...tree, ratio: Math.min(0.85, Math.max(0.15, ratio)) };
  const side = path[0] === "a" ? "a" : "b";
  return { ...tree, [side]: setRatio(tree[side], path.slice(1), ratio) };
}
