import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export type ReviewCardKind = "qa" | "cloze";
export type ReviewCardStatus = "active" | "paused" | "hidden";
export type ReviewRating = "again" | "hard" | "good" | "easy";

export interface ReviewCardSource {
  documentId: string;
  title: string;
  excerpt: string;
  revision: string;
}

export interface ProfileReviewCard {
  id: string;
  kind: ReviewCardKind;
  prompt: string;
  answer: string;
  source: ReviewCardSource;
  status: ReviewCardStatus;
  createdAt: string;
  updatedAt: string;
  dueAt: string;
  intervalDays: number;
  sourceChanged: boolean;
  lastRating?: ReviewRating;
}

export interface ReviewRatingUndo {
  cardId: string;
  dueAt: string;
  intervalDays: number;
  lastRating?: ReviewRating;
}

export interface ProfileReviewCardStore {
  cards: ProfileReviewCard[];
  lastRatingUndo?: ReviewRatingUndo;
}

export const REVIEW_CARDS_STORAGE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.profileReviewCards;
export const REVIEW_SELECTION_STORAGE_PREFIX =
  "linger.profile-review-card-selection.v1:";
const REVIEW_CARDS_CHANGED = "profile-review-cards-changed";

export interface ReviewCardSelection {
  documentId: string;
  title: string;
  excerpt: string;
  revision: string;
}

export const EMPTY_REVIEW_CARD_STORE: ProfileReviewCardStore = { cards: [] };

function cloneStore(store: ProfileReviewCardStore): ProfileReviewCardStore {
  return {
    cards: store.cards.map((card) => ({ ...card, source: { ...card.source } })),
    lastRatingUndo: store.lastRatingUndo
      ? { ...store.lastRatingUndo }
      : undefined,
  };
}

export function reviewCardsStorageKey(tenantId: string): string {
  return `${REVIEW_CARDS_STORAGE_PREFIX}${tenantId}`;
}

export function reviewSelectionStorageKey(tenantId: string): string {
  return `${REVIEW_SELECTION_STORAGE_PREFIX}${tenantId}`;
}

export function loadReviewCardStore(
  tenantId: string,
  storage: Pick<Storage, "getItem"> = window.localStorage,
): ProfileReviewCardStore {
  try {
    const raw = storage.getItem(reviewCardsStorageKey(tenantId));
    if (!raw) return cloneStore(EMPTY_REVIEW_CARD_STORE);
    const parsed = JSON.parse(raw) as Partial<ProfileReviewCardStore>;
    return {
      cards: Array.isArray(parsed.cards) ? parsed.cards : [],
      lastRatingUndo: parsed.lastRatingUndo,
    };
  } catch {
    return cloneStore(EMPTY_REVIEW_CARD_STORE);
  }
}

export function saveReviewCardStore(
  tenantId: string,
  store: ProfileReviewCardStore,
  storage: Pick<Storage, "setItem"> = window.localStorage,
): void {
  try {
    storage.setItem(reviewCardsStorageKey(tenantId), JSON.stringify(store));
    notifyPreferenceChange(REVIEW_CARDS_CHANGED);
  } catch {
    // Storage can be full or blocked in privacy-restricted browser contexts.
  }
}

/** Whether this browser keeps profile review cards for any Tenant. */
export function hasProfileReviewCards(): boolean {
  return storedPreferenceKeys([REVIEW_CARDS_STORAGE_PREFIX]).length > 0;
}

/** Forgets every profile review card in this browser, for every Tenant. */
export function clearProfileReviewCards(): void {
  removePreferenceKeys([REVIEW_CARDS_STORAGE_PREFIX]);
  notifyPreferenceChange(REVIEW_CARDS_CHANGED);
}

export function subscribeProfileReviewCards(listener: () => void): () => void {
  return subscribePreferenceChange(REVIEW_CARDS_CHANGED, listener);
}

export function readReviewSelection(
  tenantId: string,
  storage: Pick<Storage, "getItem" | "removeItem"> = window.sessionStorage,
): ReviewCardSelection | undefined {
  try {
    const raw = storage.getItem(reviewSelectionStorageKey(tenantId));
    if (!raw) return undefined;
    storage.removeItem(reviewSelectionStorageKey(tenantId));
    return JSON.parse(raw) as ReviewCardSelection;
  } catch {
    return undefined;
  }
}

export function writeReviewSelection(
  tenantId: string,
  selection: ReviewCardSelection,
  storage: Pick<Storage, "setItem"> = window.sessionStorage,
): void {
  storage.setItem(
    reviewSelectionStorageKey(tenantId),
    JSON.stringify(selection),
  );
}

export function createReviewCard(
  store: ProfileReviewCardStore,
  input: {
    id: string;
    kind: ReviewCardKind;
    prompt: string;
    answer: string;
    source: ReviewCardSource;
    now?: Date;
  },
): ProfileReviewCardStore {
  const now = input.now ?? new Date();
  const timestamp = now.toISOString();
  const card: ProfileReviewCard = {
    id: input.id,
    kind: input.kind,
    prompt: input.prompt.trim(),
    answer: input.answer.trim(),
    source: { ...input.source },
    status: "active",
    createdAt: timestamp,
    updatedAt: timestamp,
    dueAt: timestamp,
    intervalDays: 0,
    sourceChanged: false,
  };
  return { cards: [card, ...store.cards], lastRatingUndo: undefined };
}

const RATING_INTERVALS: Record<ReviewRating, (days: number) => number> = {
  again: () => 0,
  hard: (days) => Math.max(1, Math.round(Math.max(days, 1) * 1.5)),
  good: (days) => Math.max(1, Math.round(Math.max(days, 1) * 2)),
  easy: (days) => Math.max(2, Math.round(Math.max(days, 1) * 3)),
};

function dueAfter(now: Date, rating: ReviewRating, intervalDays: number): Date {
  const next = new Date(now);
  if (rating === "again") next.setMinutes(next.getMinutes() + 10);
  else next.setDate(next.getDate() + intervalDays);
  return next;
}

export function rateReviewCard(
  store: ProfileReviewCardStore,
  cardId: string,
  rating: ReviewRating,
  now = new Date(),
): ProfileReviewCardStore {
  const card = store.cards.find((candidate) => candidate.id === cardId);
  if (!card || card.status !== "active") return store;
  const nextInterval = RATING_INTERVALS[rating](card.intervalDays);
  const next = cloneStore(store);
  const target = next.cards.find((candidate) => candidate.id === cardId);
  if (!target) return store;
  next.lastRatingUndo = {
    cardId,
    dueAt: target.dueAt,
    intervalDays: target.intervalDays,
    lastRating: target.lastRating,
  };
  target.intervalDays = nextInterval;
  target.dueAt = dueAfter(now, rating, nextInterval).toISOString();
  target.lastRating = rating;
  target.updatedAt = now.toISOString();
  return next;
}

export function undoLastRating(
  store: ProfileReviewCardStore,
  now = new Date(),
): ProfileReviewCardStore {
  if (!store.lastRatingUndo) return store;
  const next = cloneStore(store);
  const target = next.cards.find(
    (card) => card.id === next.lastRatingUndo?.cardId,
  );
  if (!target) return { ...next, lastRatingUndo: undefined };
  const undo = next.lastRatingUndo;
  if (!undo) return { ...next, lastRatingUndo: undefined };
  target.dueAt = undo.dueAt;
  target.intervalDays = undo.intervalDays;
  target.lastRating = undo.lastRating;
  target.updatedAt = now.toISOString();
  next.lastRatingUndo = undefined;
  return next;
}

export function toggleReviewCardPaused(
  store: ProfileReviewCardStore,
  cardId: string,
  now = new Date(),
): ProfileReviewCardStore {
  const next = cloneStore(store);
  const card = next.cards.find((candidate) => candidate.id === cardId);
  if (!card || card.status === "hidden") return store;
  card.status = card.status === "paused" ? "active" : "paused";
  card.updatedAt = now.toISOString();
  return next;
}

export function hideReviewCard(
  store: ProfileReviewCardStore,
  cardId: string,
  now = new Date(),
): ProfileReviewCardStore {
  const next = cloneStore(store);
  const card = next.cards.find((candidate) => candidate.id === cardId);
  if (!card) return store;
  card.status = "hidden";
  card.updatedAt = now.toISOString();
  return next;
}

export function updateReviewCard(
  store: ProfileReviewCardStore,
  cardId: string,
  patch: Pick<ProfileReviewCard, "kind" | "prompt" | "answer"> &
    Partial<Pick<ProfileReviewCard, "source">>,
  now = new Date(),
): ProfileReviewCardStore {
  const next = cloneStore(store);
  const card = next.cards.find((candidate) => candidate.id === cardId);
  if (!card || card.status === "hidden") return store;
  card.kind = patch.kind;
  card.prompt = patch.prompt.trim();
  card.answer = patch.answer.trim();
  if (patch.source) card.source = { ...patch.source };
  card.updatedAt = now.toISOString();
  return next;
}

export function markSourceChanged(
  store: ProfileReviewCardStore,
  cardId: string,
  changed = true,
  now = new Date(),
): ProfileReviewCardStore {
  const next = cloneStore(store);
  const card = next.cards.find((candidate) => candidate.id === cardId);
  if (!card || card.status === "hidden") return store;
  card.sourceChanged = changed;
  card.updatedAt = now.toISOString();
  return next;
}

export function dueReviewCards(
  store: ProfileReviewCardStore,
  now = new Date(),
): ProfileReviewCard[] {
  const timestamp = now.valueOf();
  return store.cards.filter(
    (card) =>
      card.status === "active" && new Date(card.dueAt).valueOf() <= timestamp,
  );
}
