import type { RearviewEntry } from "./rearview-client";

/**
 * Lightweight in-memory handoff queue so clicking "Inspect in chat" on a
 * Rearview entry in Settings stages its public receipt pill in the composer
 * after navigating to a Room, without persisting private data to URLs.
 */
let stagedEntry: RearviewEntry | null = null;
const listeners = new Set<() => void>();

export function stageRearviewEntryForChat(entry: RearviewEntry): void {
  stagedEntry = entry;
  for (const listener of listeners) {
    listener();
  }
}

export function consumeStagedRearviewEntry(): RearviewEntry | null {
  const current = stagedEntry;
  stagedEntry = null;
  return current;
}

export function subscribeStagedRearviewEntry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
