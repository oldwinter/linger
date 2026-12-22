export function selectMountedTaskTabs(input: {
  openTabIds: string[];
  activeTabId: string | null;
  lastActivatedAt: Record<string, number>;
  windowSize: number;
  pinnedTabIds?: ReadonlySet<string>;
}): string[] {
  const pinned = input.pinnedTabIds
    ? input.openTabIds.filter((id) => input.pinnedTabIds!.has(id))
    : [];
  if (!input.activeTabId) return pinned;
  const others = input.openTabIds
    .filter((id) => id !== input.activeTabId)
    .sort(
      (a, b) =>
        (input.lastActivatedAt[b] ?? 0) - (input.lastActivatedAt[a] ?? 0),
    );
  const selected = [input.activeTabId, ...others].slice(0, input.windowSize);
  if (pinned.length === 0) return selected;
  const selectedSet = new Set(selected);
  for (const id of pinned) {
    if (!selectedSet.has(id)) {
      selected.push(id);
      selectedSet.add(id);
    }
  }
  return selected;
}
