import type { Translation } from "@/i18n/language";

import {
  resolveProcessIcon,
  type ProcessIconKind,
} from "./process-icon-resolver";
import type {
  ResourceCategory,
  ResourceProcessNode,
} from "./resource-manager-client";
import {
  formatProcessNodeLabel,
  formatProcessRoleLabel,
} from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { sanitizeAssistantDisplayLabel } from "./town-tokens-lingerx/resource-town-tokens";

export type ResourceFilterCategory = "all" | ResourceCategory;
export type ResourceGroupMode = "hierarchy" | "tree" | "flat";
export type ResourceSortColumn = "rss" | "cpu";
export type ResourceSortDirection = "desc" | "asc";

export interface ResourceGroupRow {
  readonly kind: "group";
  readonly id: string;
  readonly depth: number;
  readonly label: string;
  readonly cpuPct: number;
  readonly memoryBytes: number;
  readonly childCount: number;
  readonly isWarning?: boolean;
  readonly iconKind?: ProcessIconKind;
}

export interface ResourceProcessRow {
  readonly kind: "process";
  readonly id: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly displayLabel: string;
  readonly roleLabel: string;
  readonly iconKind: ProcessIconKind;
  /** Displayed memory for this row (self memory in hierarchy/flat, subtree in tree). */
  readonly displayMemoryBytes: number;
  readonly node: ResourceProcessNode;
}

export type ResourceTreeRow = ResourceGroupRow | ResourceProcessRow;

const PTY_BINARY_RE =
  /^(?:z|ba|da|a|c|tc|k|fi)?sh$|^pwsh$|^powershell$|^cmd$|^tmux$|^screen$|^herdr$|^pty$|^login$/i;

function normalizeSimpleBase(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed)
    .toLowerCase()
    .replace(/^-/u, "")
    .replace(/\.exe$/u, "");
  return base;
}

export function isPtyOrShellProcess(node: ResourceProcessNode): boolean {
  if (node.role === "shell") return true;
  if (PTY_BINARY_RE.test(normalizeSimpleBase(node.binaryName))) return true;
  if (PTY_BINARY_RE.test(normalizeSimpleBase(node.name))) return true;
  const firstTok = (node.commandSummary ?? "").trim().split(/\s+/u)[0];
  if (PTY_BINARY_RE.test(normalizeSimpleBase(firstTok))) return true;
  return false;
}

export function flattenAllProcesses(
  nodes: readonly ResourceProcessNode[],
  out: ResourceProcessNode[] = [],
): ResourceProcessNode[] {
  for (const node of nodes) {
    out.push(node);
    if (node.children && node.children.length > 0) {
      flattenAllProcesses(node.children, out);
    }
  }
  return out;
}

export function findProcessNodeByPid(
  nodes: readonly ResourceProcessNode[],
  pid: number,
): ResourceProcessNode | undefined {
  for (const node of nodes) {
    if (node.pid === pid) return node;
    if (node.children && node.children.length > 0) {
      const found = findProcessNodeByPid(node.children, pid);
      if (found) return found;
    }
  }
  return undefined;
}

export function resolveProcessRowLabel(
  node: ResourceProcessNode,
  t: Translation["t"],
): string {
  if (node.labelKey) {
    return formatProcessNodeLabel(node, t);
  }
  const summary = node.commandSummary.trim();
  if (summary) {
    return summary;
  }
  return node.name || node.binaryName || `PID ${node.pid}`;
}

function matchesCategory(
  node: ResourceProcessNode,
  filter: ResourceFilterCategory,
): boolean {
  if (filter === "all") return true;
  if (filter === "orphans") return node.isOrphan || node.category === "orphans";
  return node.category === filter;
}

function matchesSearch(
  node: ResourceProcessNode,
  query: string,
  displayLabel: string,
  roleLabel: string,
): boolean {
  if (!query) return true;
  const hay = [
    displayLabel,
    node.name,
    node.binaryName ?? "",
    String(node.pid),
    String(node.ppid),
    String(node.pgid),
    roleLabel,
    node.role,
    node.agentId ?? "",
    node.operationId ?? "",
    node.workitemId ?? "",
    node.runtimeType ?? "",
    node.commandSummary,
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

function compareMetrics(
  aMem: number,
  bMem: number,
  aCpu: number,
  bCpu: number,
  sortCol: ResourceSortColumn,
  sortDir: ResourceSortDirection,
): number {
  const dir = sortDir === "desc" ? -1 : 1;
  if (sortCol === "cpu") {
    if (aCpu !== bCpu) return (aCpu - bCpu) * dir;
    if (aMem !== bMem) return (aMem - bMem) * dir;
    return 0;
  }
  if (aMem !== bMem) return (aMem - bMem) * dir;
  if (aCpu !== bCpu) return (aCpu - bCpu) * dir;
  return 0;
}

function makeProcessRow(
  node: ResourceProcessNode,
  depth: number,
  hasChildren: boolean,
  useSubtreeMemory: boolean,
  t: Translation["t"],
): ResourceProcessRow {
  return {
    kind: "process",
    id: `proc:${node.source}:${node.pid}:${node.startTimeNs}`,
    depth,
    hasChildren,
    displayLabel: resolveProcessRowLabel(node, t),
    roleLabel: formatProcessRoleLabel(
      node.role,
      node.roleKey,
      node.isOrphan,
      t,
    ),
    iconKind: resolveProcessIcon(node),
    displayMemoryBytes: useSubtreeMemory
      ? node.subtreeMemoryBytes
      : node.memoryBytes,
    node,
  };
}

const CATEGORY_ORDER: readonly ResourceCategory[] = [
  "orphans",
  "active_tasks",
  "local_models",
  "parked_residents",
  "core_engine",
];

function categoryGroupLabel(
  category: ResourceCategory,
  t: Translation["t"],
): string {
  switch (category) {
    case "orphans":
      return t(m.treeGroupOrphans);
    case "active_tasks":
      return t(m.treeGroupAgents);
    case "local_models":
      return t(m.treeGroupModels);
    case "parked_residents":
      return t(m.treeGroupResidents);
    case "core_engine":
      return t(m.treeGroupCore);
  }
}

function filterTreeRecursive(
  nodes: readonly ResourceProcessNode[],
  filter: ResourceFilterCategory,
  query: string,
  t: Translation["t"],
): ResourceProcessNode[] {
  const out: ResourceProcessNode[] = [];
  for (const node of nodes) {
    const filteredChildren = node.children
      ? filterTreeRecursive(node.children, filter, query, t)
      : [];
    const displayLabel = resolveProcessRowLabel(node, t);
    const roleLabel = formatProcessRoleLabel(
      node.role,
      node.roleKey,
      node.isOrphan,
      t,
    );
    const selfMatch =
      matchesCategory(node, filter) &&
      matchesSearch(node, query, displayLabel, roleLabel);
    if (selfMatch || filteredChildren.length > 0) {
      out.push({
        ...node,
        children: filteredChildren,
      });
    }
  }
  return out;
}

function sortTreeRecursive(
  nodes: readonly ResourceProcessNode[],
  sortCol: ResourceSortColumn,
  sortDir: ResourceSortDirection,
): ResourceProcessNode[] {
  const sorted = [...nodes].sort((a, b) => {
    if (a.isOrphan !== b.isOrphan) return a.isOrphan ? -1 : 1;
    const cmp = compareMetrics(
      a.subtreeMemoryBytes,
      b.subtreeMemoryBytes,
      a.cpuPct,
      b.cpuPct,
      sortCol,
      sortDir,
    );
    return cmp !== 0 ? cmp : a.pid - b.pid;
  });
  return sorted.map((node) => ({
    ...node,
    children: node.children
      ? sortTreeRecursive(node.children, sortCol, sortDir)
      : [],
  }));
}

export function buildResourceTreeRows(options: {
  readonly collapsedIds: ReadonlySet<string>;
  readonly filter: ResourceFilterCategory;
  readonly groupMode: ResourceGroupMode;
  readonly processes: readonly ResourceProcessNode[];
  readonly search: string;
  readonly sortCol: ResourceSortColumn;
  readonly sortDir: ResourceSortDirection;
  readonly t: Translation["t"];
}): ResourceTreeRow[] {
  const {
    collapsedIds,
    filter,
    groupMode,
    processes,
    search,
    sortCol,
    sortDir,
    t,
  } = options;
  const query = search.trim().toLowerCase();

  // Mode 2: Native OS PPID process tree.
  if (groupMode === "tree") {
    const filtered = filterTreeRecursive(processes, filter, query, t);
    const sorted = sortTreeRecursive(filtered, sortCol, sortDir);
    const rows: ResourceTreeRow[] = [];
    const walk = (list: readonly ResourceProcessNode[], depth: number) => {
      for (const node of list) {
        const children = node.children ?? [];
        const hasChildren = children.length > 0;
        const row = makeProcessRow(node, depth, hasChildren, true, t);
        rows.push(row);
        if (hasChildren && !collapsedIds.has(row.id)) {
          walk(children, depth + 1);
        }
      }
    };
    walk(sorted, 0);
    return rows;
  }

  // Flatten processes for Flat and Hierarchy views so every individual runtime
  // process (node, python3, zsh, codex, etc.) displays its own icon & real RSS.
  const allFlat = flattenAllProcesses(processes).filter((node) => {
    const displayLabel = resolveProcessRowLabel(node, t);
    const roleLabel = formatProcessRoleLabel(
      node.role,
      node.roleKey,
      node.isOrphan,
      t,
    );
    return (
      matchesCategory(node, filter) &&
      matchesSearch(node, query, displayLabel, roleLabel)
    );
  });

  const sortFlat = (list: readonly ResourceProcessNode[]) =>
    [...list].sort((a, b) => {
      const cmp = compareMetrics(
        a.memoryBytes,
        b.memoryBytes,
        a.cpuPct,
        b.cpuPct,
        sortCol,
        sortDir,
      );
      return cmp !== 0 ? cmp : a.pid - b.pid;
    });

  // Mode 3: Flat sortable list.
  if (groupMode === "flat") {
    return sortFlat(allFlat).map((node) =>
      makeProcessRow(node, 0, false, false, t),
    );
  }

  // Mode 1 (default): Orca-style collapsible hierarchy (Category -> Agent -> Process).
  const byCategory = new Map<ResourceCategory, ResourceProcessNode[]>();
  for (const cat of CATEGORY_ORDER) {
    byCategory.set(cat, []);
  }
  for (const node of allFlat) {
    const bucket: ResourceCategory = node.isOrphan ? "orphans" : node.category;
    const list = byCategory.get(bucket) ?? byCategory.get("core_engine")!;
    list.push(node);
  }

  const rows: ResourceTreeRow[] = [];
  for (const category of CATEGORY_ORDER) {
    const items = byCategory.get(category) ?? [];
    if (items.length === 0) continue;

    const groupId = `group:${category}`;
    const totalMem = items.reduce(
      (sum, item) =>
        sum + (item.metricsAvailable === false ? 0 : item.memoryBytes),
      0,
    );
    const totalCpu =
      Math.round(
        items.reduce(
          (sum, item) =>
            sum + (item.metricsAvailable === false ? 0 : item.cpuPct),
          0,
        ) * 10,
      ) / 10;

    rows.push({
      kind: "group",
      id: groupId,
      depth: 0,
      label: categoryGroupLabel(category, t),
      cpuPct: totalCpu,
      memoryBytes: totalMem,
      childCount: items.length,
      isWarning: category === "orphans",
    });

    if (collapsedIds.has(groupId)) continue;

    if (category === "active_tasks") {
      // Sub-group active task processes by agent/operation just like Orca's Bots -> Bot -> Processes.
      const byAgent = new Map<
        string,
        { readonly label: string; readonly nodes: ResourceProcessNode[] }
      >();
      for (const item of items) {
        const rawKey = item.agentId?.trim() || item.operationId?.trim() || "";
        const subgroupKey = rawKey || "__unassigned__";
        const label = rawKey
          ? sanitizeAssistantDisplayLabel(rawKey, t(m.treeGroupUnassigned))
          : t(m.treeGroupUnassigned);
        const existing = byAgent.get(subgroupKey);
        if (existing) {
          existing.nodes.push(item);
        } else {
          byAgent.set(subgroupKey, { label, nodes: [item] });
        }
      }

      const subgroups = [...byAgent.entries()]
        .map(([key, group]) => {
          const mem = group.nodes.reduce(
            (sum, n) =>
              sum + (n.metricsAvailable === false ? 0 : n.memoryBytes),
            0,
          );
          const cpu =
            Math.round(
              group.nodes.reduce(
                (sum, n) => sum + (n.metricsAvailable === false ? 0 : n.cpuPct),
                0,
              ) * 10,
            ) / 10;
          return { key, label: group.label, nodes: group.nodes, mem, cpu };
        })
        .sort((a, b) =>
          compareMetrics(a.mem, b.mem, a.cpu, b.cpu, sortCol, sortDir),
        );

      for (const sg of subgroups) {
        const sgId = `subgroup:${sg.key}`;
        rows.push({
          kind: "group",
          id: sgId,
          depth: 1,
          label: sg.label,
          cpuPct: sg.cpu,
          memoryBytes: sg.mem,
          childCount: sg.nodes.length,
        });
        if (collapsedIds.has(sgId)) continue;
        for (const node of sortFlat(sg.nodes)) {
          rows.push(makeProcessRow(node, 2, false, false, t));
        }
      }
    } else {
      for (const node of sortFlat(items)) {
        rows.push(makeProcessRow(node, 1, false, false, t));
      }
    }
  }

  return rows;
}

export function buildPtyProcessRows(options: {
  readonly processes: readonly ResourceProcessNode[];
  readonly search: string;
  readonly sortCol: ResourceSortColumn;
  readonly sortDir: ResourceSortDirection;
  readonly t: Translation["t"];
}): readonly ResourceProcessRow[] {
  const { processes, search, sortCol, sortDir, t } = options;
  const query = search.trim().toLowerCase();
  const matched = flattenAllProcesses(processes).filter((node) => {
    if (!isPtyOrShellProcess(node)) return false;
    const displayLabel = resolveProcessRowLabel(node, t);
    const roleLabel = formatProcessRoleLabel(
      node.role,
      node.roleKey,
      node.isOrphan,
      t,
    );
    return matchesSearch(node, query, displayLabel, roleLabel);
  });

  matched.sort((a, b) => {
    const cmp = compareMetrics(
      a.subtreeMemoryBytes,
      b.subtreeMemoryBytes,
      a.cpuPct,
      b.cpuPct,
      sortCol,
      sortDir,
    );
    return cmp !== 0 ? cmp : a.pid - b.pid;
  });

  return matched.map((node) => makeProcessRow(node, 0, false, true, t));
}
