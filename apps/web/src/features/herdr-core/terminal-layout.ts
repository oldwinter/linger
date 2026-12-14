import { isRecord } from "@linger/service-kit";
import {
  coerceTerminalCwd,
  normalizePathKey,
  pathsEqual,
} from "./terminal-paths";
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
function sanitizeTree(
  value: unknown,
  seen: Set<string>,
  duplicateFound: { value: boolean },
  depth = 0,
): Tree | null {
  if (!isRecord(value) || depth > 32) return null;
  if ("id" in value) {
    if (typeof value.id !== "string" || !value.id) return null;
    if (seen.has(value.id)) {
      duplicateFound.value = true;
      return null;
    }
    if (
      typeof value.address !== "string" ||
      typeof value.owned !== "boolean" ||
      (value.cwd !== undefined &&
        value.cwd !== null &&
        typeof value.cwd !== "string")
    ) {
      return null;
    }
    seen.add(value.id);
    return {
      id: value.id,
      address: value.address,
      owned: value.owned,
      cwd: coerceTerminalCwd(value.cwd),
    };
  }
  if (
    (value.axis !== "horizontal" && value.axis !== "vertical") ||
    typeof value.ratio !== "number" ||
    value.ratio < 0.15 ||
    value.ratio > 0.85
  ) {
    return null;
  }
  const a = sanitizeTree(value.a, seen, duplicateFound, depth + 1);
  const b = sanitizeTree(value.b, seen, duplicateFound, depth + 1);
  if (!a || !b) return null;
  return { axis: value.axis, ratio: value.ratio, a, b };
}
function validIndex(index: unknown, length: number): index is number {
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
    if (
      !isRecord(data) ||
      !Array.isArray(data.projects) ||
      !validIndex(data.index, data.projects.length)
    ) {
      return emptyLayout;
    }
    const seen = new Set<string>();
    const duplicateFound = { value: false };
    const validProjects: Project[] = [];
    const projectIndexByKey = new Map<string, number>();
    let mappedActiveIndex = -1;

    for (const [rawProjectIdx, project] of data.projects.entries()) {
      if (
        !isRecord(project) ||
        typeof project.cwd !== "string" ||
        !Array.isArray(project.tabs) ||
        !validIndex(project.index, project.tabs.length)
      ) {
        continue;
      }
      const tabs: Tab[] = [];
      let mappedTabIndex = -1;
      for (const [rawTabIdx, tab] of project.tabs.entries()) {
        if (!isRecord(tab) || typeof tab.zoom !== "boolean") continue;
        const tree = sanitizeTree(tab.tree, seen, duplicateFound);
        if (duplicateFound.value) return emptyLayout;
        if (!tree) continue;
        const leaves = panes(tree);
        if (
          typeof tab.active !== "string" ||
          !leaves.some((p) => p.id === tab.active)
        ) {
          continue;
        }
        if (rawTabIdx === project.index) mappedTabIndex = tabs.length;
        tabs.push({ tree, active: tab.active, zoom: tab.zoom });
      }
      if (tabs.length === 0 && project.tabs.length > 0) continue;

      const key = normalizePathKey(project.cwd);
      const existingIdx = key ? projectIndexByKey.get(key) : undefined;
      if (existingIdx !== undefined) {
        const existing = validProjects[existingIdx]!;
        const mergedTabs = [...existing.tabs, ...tabs];
        validProjects[existingIdx] = {
          ...existing,
          tabs: mergedTabs,
          index: Math.min(existing.index, Math.max(0, mergedTabs.length - 1)),
        };
        if (rawProjectIdx === data.index) mappedActiveIndex = existingIdx;
        continue;
      }

      const nextIdx = validProjects.length;
      if (key) projectIndexByKey.set(key, nextIdx);
      validProjects.push({
        cwd: project.cwd,
        tabs,
        index:
          mappedTabIndex >= 0
            ? mappedTabIndex
            : Math.min(project.index, Math.max(0, tabs.length - 1)),
      });
      if (rawProjectIdx === data.index) mappedActiveIndex = nextIdx;
    }

    if (validProjects.length === 0) return emptyLayout;
    return {
      projects: validProjects,
      index:
        mappedActiveIndex >= 0
          ? mappedActiveIndex
          : Math.min(data.index, validProjects.length - 1),
    };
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
export function setPaneOwned(
  layout: Layout,
  id: string,
  owned: boolean,
): Layout {
  let changed = false;
  const projects = layout.projects.map((project) => {
    let projectChanged = false;
    const tabs = project.tabs.map((tab) => {
      const nextTree = mapTree(tab.tree, (node) => {
        if ("id" in node && node.id === id && node.owned !== owned) {
          changed = true;
          projectChanged = true;
          return { ...node, owned };
        }
        return node;
      });
      return nextTree && nextTree !== tab.tree
        ? { ...tab, tree: nextTree }
        : tab;
    });
    return projectChanged ? { ...project, tabs } : project;
  });
  return changed ? { ...layout, projects } : layout;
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
export function removeProject(layout: Layout, projectIndex: number): Layout {
  if (projectIndex < 0 || projectIndex >= layout.projects.length) return layout;
  const projects = layout.projects.filter((_, i) => i !== projectIndex);
  if (projects.length === 0) return emptyLayout;
  const nextIndex =
    layout.index > projectIndex
      ? layout.index - 1
      : Math.min(layout.index, projects.length - 1);
  return { projects, index: nextIndex };
}
export function addPane(
  layout: Layout,
  pane: Pane,
  axis?: Axis,
  options?: { readonly focus?: boolean },
): Layout {
  const focus = options?.focus ?? true;
  for (const [i, p] of layout.projects.entries()) {
    const index = p.tabs.findIndex((t) =>
      panes(t.tree).some((x) => x.id === pane.id),
    );
    if (index >= 0) {
      if (!focus) return layout;
      return editProject({ ...layout, index: i }, (project) => ({
        ...project,
        index,
        tabs: p.tabs.map((t, j) =>
          j === index ? { ...t, active: pane.id } : t,
        ),
      }));
    }
  }
  const current = layout.projects[layout.index];
  if (focus && axis && current?.tabs[current.index]) {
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
  const index = layout.projects.findIndex((p) => pathsEqual(p.cwd, pane.cwd));
  if (index < 0) {
    return {
      projects: [...layout.projects, { cwd: pane.cwd, index: 0, tabs: [tab] }],
      index: focus ? layout.projects.length : layout.index,
    };
  }
  if (!focus) {
    return {
      ...layout,
      projects: layout.projects.map((p, i) =>
        i === index ? { ...p, tabs: [...p.tabs, tab] } : p,
      ),
    };
  }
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
  const cwd =
    coerceTerminalCwd(terminal.labels?.["linger.worktree"]) ||
    coerceTerminalCwd(terminal.cwd);
  return {
    id: terminalIdentity(coreId, terminal),
    address: terminal.address,
    cwd,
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
