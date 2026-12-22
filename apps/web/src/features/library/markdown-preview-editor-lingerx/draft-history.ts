export interface DraftHistoryState {
  readonly past: readonly string[];
  readonly present: string;
  readonly future: readonly string[];
  readonly lastEditSource?: string;
  readonly lastEditTimestamp?: number;
}

export const MAX_DRAFT_HISTORY_ENTRIES = 150;
const COALESCE_WINDOW_MS = 450;

export function createDraftHistory(initialValue: string): DraftHistoryState {
  return {
    past: [],
    present: initialValue,
    future: [],
  };
}

export function canUndoDraft(state: DraftHistoryState): boolean {
  return state.past.length > 0;
}

export function canRedoDraft(state: DraftHistoryState): boolean {
  return state.future.length > 0;
}

/**
 * Commits a new draft snapshot into the unified Undo/Redo history covering
 * property edits, inline preview edits, task toggles, and source edits.
 * Rapid typing within the same `coalesceKey` updates the current entry without
 * flooding the undo stack, while cross-surface edits always create distinct steps.
 */
export function commitDraftChange(
  state: DraftHistoryState,
  nextValue: string,
  options?: {
    readonly coalesceKey?: string;
    readonly now?: number;
  },
): DraftHistoryState {
  if (nextValue === state.present) return state;
  const now = options?.now ?? Date.now();
  const coalesceKey = options?.coalesceKey;
  const shouldCoalesce =
    Boolean(coalesceKey) &&
    state.past.length > 0 &&
    state.lastEditSource === coalesceKey &&
    state.lastEditTimestamp !== undefined &&
    now - state.lastEditTimestamp <= COALESCE_WINDOW_MS;

  if (shouldCoalesce) {
    return {
      past: state.past,
      present: nextValue,
      future: [],
      lastEditSource: coalesceKey,
      lastEditTimestamp: now,
    };
  }

  const nextPast =
    state.past.length >= MAX_DRAFT_HISTORY_ENTRIES
      ? [
          ...state.past.slice(
            state.past.length - MAX_DRAFT_HISTORY_ENTRIES + 1,
          ),
          state.present,
        ]
      : [...state.past, state.present];

  return {
    past: nextPast,
    present: nextValue,
    future: [],
    lastEditSource: coalesceKey,
    lastEditTimestamp: now,
  };
}

export function undoDraft(state: DraftHistoryState): DraftHistoryState {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1]!;
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  };
}

export function redoDraft(state: DraftHistoryState): DraftHistoryState {
  if (state.future.length === 0) return state;
  const next = state.future[0]!;
  return {
    past: [...state.past, state.present],
    present: next,
    future: state.future.slice(1),
  };
}

export function resetDraftHistory(value: string): DraftHistoryState {
  return createDraftHistory(value);
}
