import type { VaultMirrorTreeEntry } from "@/features/teamhub/teamhub-vault-mirror-client";
import type { Translate } from "@/i18n/language";

import { vaultRecoveryMessages as m } from "./vault-recovery.messages";

// Reserve literal names too: a helper may already be called "Atlas (1)".
function numberDuplicates(labels: Map<string, string>, reserved?: string) {
  const used = new Set(reserved ? [reserved] : []);
  const next = new Map<string, number>();
  for (const label of labels.values()) {
    if (used.has(label)) next.set(label, 1);
    used.add(label);
  }
  if (!next.size) return;
  for (const key of [...labels.keys()].sort()) {
    const label = labels.get(key)!;
    let index = next.get(label);
    if (index === undefined) continue;
    while (used.has(`${label} (${index})`)) index++;
    const numbered = `${label} (${index})`;
    next.set(label, index + 1);
    used.add(numbered);
    labels.set(key, numbered);
  }
}

function agentDirectory(path: string) {
  return /^agents\/([^/]+)\//u.exec(path.trim())?.[1];
}

// A skill filename may include a complete actor ID, even on a row that
// inherits its owner from a sibling. Leave ordinary longer words intact.
function containsActor(value: string, actor: string | undefined) {
  if (!actor) return false;
  const escaped = actor.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    "(^|[^a-zA-Z0-9_])" + escaped + "(?![a-zA-Z0-9_])",
    "u",
  ).test(value);
}

function displayLabel(
  entry: VaultMirrorTreeEntry,
  actor: string | undefined,
  isExpert: boolean,
  t: Translate,
) {
  const path = entry.relative_path.trim();
  const relative = path.startsWith("agents/")
    ? path.split("/").slice(2).join("/").trim()
    : path;
  const filename = /^(?:\/|[A-Za-z]:)|\\|@/u.test(relative)
    ? relative.split(/[\\/]/u).at(-1)
    : relative;
  const subpath =
    !filename || filename.includes("@") || containsActor(filename, actor)
      ? t(m.tabMirror)
      : filename;
  if (isExpert) return subpath;
  switch (entry.asset_kind) {
    case "user_profile":
      return t(m.simpleLabelProfile);
    case "style_profile":
      return t(m.simpleLabelStyleProfile);
    case "rules":
      return t(m.simpleLabelRules);
    case "agent_soul":
      return t(m.simpleLabelSoul);
    case "agent_memory":
      return t(m.simpleLabelMemory);
    case "agent_journal": {
      const period = subpath.replace(/^journal\//, "").replace(/\.md$/i, "");
      return t(m.simpleLabelJournal, { period });
    }
    default:
      return subpath;
  }
}

export function mirrorFileRows(
  entries: readonly VaultMirrorTreeEntry[],
  isExpert: boolean,
  t: Translate,
) {
  const owners = new Map<string, string>();
  const files = new Map<string, Map<string, string>>();
  // Selection and preview identify a file by its relative path.
  const unique = new Map(entries.map((entry) => [entry.relative_path, entry]));
  const actors = new Map<string, string>();
  for (const entry of unique.values()) {
    const directory = agentDirectory(entry.relative_path);
    const actor = entry.agent_actor_id?.trim();
    if (directory && actor) actors.set(directory, actor);
  }
  const rows = [...unique.values()].map((entry) => {
    const path = entry.relative_path;
    const directory = agentDirectory(path);
    const name = entry.agent_name?.trim().replace(/\s+/gu, " ") ?? "";
    // Directory names can contain private slugs and ID suffixes. Only use
    // them for identity when the server omitted the actor ID.
    const actor =
      entry.agent_actor_id?.trim() || (directory && actors.get(directory));
    const key =
      directory || entry.asset_kind?.startsWith("agent_")
        ? actor || (directory ? "dir:" + directory : "name:" + name)
        : "";
    if (!key) owners.set(key, t(m.mirrorGroupProfile));
    else if (
      name &&
      !containsActor(name, actor) &&
      !/^(?:\/|[A-Za-z]:)|\\|@/u.test(name)
    ) {
      const prior = owners.get(key);
      if (!prior || name < prior) owners.set(key, name);
    }
    const label = displayLabel(entry, actor, isExpert, t);
    const labels = files.get(key) ?? new Map<string, string>();
    labels.set(path, label.trim().replace(/\s+/gu, " "));
    files.set(key, labels);
    return { entry, key, label };
  });

  // Assign ordinals on the complete tree, before filtering or hiding advanced files.
  const headings = new Map(owners);
  const fallback = t(m.mirrorGroupAgents);
  for (const [key, labels] of files) {
    if (!owners.has(key)) owners.set(key, fallback);
    numberDuplicates(labels);
  }
  numberDuplicates(owners, fallback);
  // Either part may itself contain the separator, including localized journals.
  const names = new Map<string, string>();
  for (const { entry, key } of rows) {
    const path = entry.relative_path;
    names.set(path, [files.get(key)!.get(path), owners.get(key)].join(" · "));
  }
  numberDuplicates(names);
  return rows.map(({ entry, key, label }) => ({
    entry,
    key,
    label,
    heading: headings.get(key) ?? owners.get(key)!,
    accessibleName: names.get(entry.relative_path)!,
  }));
}
