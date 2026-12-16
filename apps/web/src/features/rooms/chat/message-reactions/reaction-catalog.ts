import { useEffect, useState } from "react";

import { getLanguage, type Language, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";

import { chatMessages } from "../chat.messages";

interface EmojiMartData {
  categories: readonly { id: string; emojis: readonly string[] }[];
  emojis: Readonly<
    Record<
      string,
      {
        id: string;
        name: string;
        keywords: readonly string[];
        skins: readonly { native: string; unified: string }[];
      }
    >
  >;
}

/** One CLDR annotation from emojibase-data. */
export interface EmojiAnnotation {
  readonly hexcode: string;
  readonly label: string;
  readonly tags?: readonly string[];
}

export interface ReactionCatalogEntry {
  readonly id: string;
  readonly glyph: string;
  readonly name: string;
  /** The CLDR name in the annotation language, when the set has one. */
  readonly annotationName?: string;
  readonly keywords: readonly string[];
}

export interface ReactionCatalogCategory {
  readonly id: string;
  readonly entries: readonly ReactionCatalogEntry[];
}

export interface ReactionCatalog {
  readonly categories: readonly ReactionCatalogCategory[];
  readonly recommended: readonly ReactionCatalogEntry[];
  readonly byId: ReadonlyMap<string, ReactionCatalogEntry>;
}

// The official library is every emoji of @emoji-mart/data 1.2.1 set 15
// (Unicode Emoji 15); TeamHub embeds the same IDs and rejects any other.
// Default quick Reactions, picked by product from the Agent auto-reaction set
// (apps/teamhub/internal/messageautoreaction/config.default.yaml).
export const RECOMMENDED_REACTION_IDS = [
  "heart",
  "ok_hand",
  "+1",
  "smile",
  "tada",
  "joy",
] as const;

const CATEGORY_LABELS: Readonly<Record<string, Message<string>>> = {
  people: chatMessages.emojiPeople,
  nature: chatMessages.emojiNature,
  foods: chatMessages.emojiFoods,
  activity: chatMessages.emojiActivity,
  places: chatMessages.emojiPlaces,
  objects: chatMessages.emojiObjects,
  symbols: chatMessages.emojiSymbols,
  flags: chatMessages.emojiFlags,
};

/** A category's name; one this client does not know shows its id. */
export function reactionCategoryLabel(categoryId: string, t: Translate) {
  const label = CATEGORY_LABELS[categoryId];
  return label ? t(label) : categoryId;
}

// The emoji-mart dataset is English-only; CLDR Chinese annotations let
// Chinese-speaking users search Reactions too and name them in Chinese. The
// path stays a literal so the bundler emits one lazy chunk instead of one per
// emojibase locale, and it is only fetched when the active language or search
// query needs Chinese annotations.
const loadEmojiMartData = () =>
  import("@emoji-mart/data/sets/15/native.json").then(
    (module) => (module as { default: EmojiMartData }).default,
  );
const loadReactionAnnotationLocale = () =>
  import("emojibase-data/zh/compact.json").then(
    (module) => (module as { default: readonly EmojiAnnotation[] }).default,
  );
const ANNOTATION_LANGUAGE: Language = "zh-CN";
const CJK_QUERY_PATTERN =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

export function reactionQueryNeedsAnnotations(query: string): boolean {
  return CJK_QUERY_PATTERN.test(query);
}

/** A Reaction's name in the language on screen; English without an annotation. */
export function reactionName(entry: ReactionCatalogEntry, language: Language) {
  return language === ANNOTATION_LANGUAGE && entry.annotationName
    ? entry.annotationName
    : entry.name;
}

// Both datasets spell the same code point sequence, but only emoji-mart keeps
// the FE0F variation selector and uses lowercase hex.
function codePointKey(sequence: string): string {
  return sequence
    .toUpperCase()
    .split("-")
    .filter((part) => part !== "FE0F")
    .join("-");
}

export function buildReactionCatalog(
  data: EmojiMartData,
  annotations: readonly EmojiAnnotation[],
): ReactionCatalog {
  const annotationsByKey = new Map(
    annotations.map((annotation) => [
      codePointKey(annotation.hexcode),
      annotation,
    ]),
  );
  const byId = new Map<string, ReactionCatalogEntry>();
  const categories = data.categories.map((category) => ({
    id: category.id,
    entries: category.emojis.flatMap((id) => {
      const emoji = data.emojis[id];
      const skin = emoji?.skins[0];
      const glyph = skin?.native;
      if (!emoji || !skin || !glyph) return [];
      const annotation = annotationsByKey.get(codePointKey(skin.unified));
      const entry: ReactionCatalogEntry = {
        id,
        glyph,
        name: emoji.name,
        ...(annotation?.label ? { annotationName: annotation.label } : {}),
        keywords: [
          ...new Set([
            ...emoji.keywords,
            ...(annotation
              ? [annotation.label, ...(annotation.tags ?? [])]
              : []),
          ]),
        ],
      };
      byId.set(id, entry);
      return [entry];
    }),
  }));
  return {
    byId,
    categories,
    recommended: RECOMMENDED_REACTION_IDS.flatMap((id) => {
      const entry = byId.get(id);
      return entry ? [entry] : [];
    }),
  };
}

let baseDataPromise: Promise<EmojiMartData> | undefined;
let annotationsPromise: Promise<readonly EmojiAnnotation[]> | undefined;
let baseCatalogPromise: Promise<ReactionCatalog> | undefined;
let annotatedCatalogPromise: Promise<ReactionCatalog> | undefined;
let loadedBaseCatalog: ReactionCatalog | undefined;
let loadedAnnotatedCatalog: ReactionCatalog | undefined;

export interface LoadReactionCatalogOptions {
  readonly includeAnnotations?: boolean;
}

function getEmojiMartData(): Promise<EmojiMartData> {
  baseDataPromise ??= loadEmojiMartData().catch((error: unknown) => {
    baseDataPromise = undefined;
    throw error;
  });
  return baseDataPromise;
}

function getReactionAnnotations(): Promise<readonly EmojiAnnotation[]> {
  annotationsPromise ??= loadReactionAnnotationLocale().catch(
    (error: unknown) => {
      annotationsPromise = undefined;
      throw error;
    },
  );
  return annotationsPromise;
}

/** Loads the emoji data on first use so it never joins the initial bundle. */
export function loadReactionCatalog(
  options?: LoadReactionCatalogOptions,
): Promise<ReactionCatalog> {
  const includeAnnotations =
    options?.includeAnnotations ?? getLanguage() === ANNOTATION_LANGUAGE;
  if (loadedAnnotatedCatalog) {
    return Promise.resolve(loadedAnnotatedCatalog);
  }
  if (!includeAnnotations) {
    if (loadedBaseCatalog) {
      return Promise.resolve(loadedBaseCatalog);
    }
    baseCatalogPromise ??= getEmojiMartData()
      .then((data) => {
        loadedBaseCatalog = buildReactionCatalog(data, []);
        return loadedAnnotatedCatalog ?? loadedBaseCatalog;
      })
      .catch((error: unknown) => {
        baseCatalogPromise = undefined;
        throw error;
      });
    return baseCatalogPromise;
  }
  annotatedCatalogPromise ??= Promise.all([
    getEmojiMartData(),
    getReactionAnnotations(),
  ])
    .then(([data, annotations]) => {
      loadedAnnotatedCatalog = buildReactionCatalog(data, annotations);
      return loadedAnnotatedCatalog;
    })
    .catch((error: unknown) => {
      annotatedCatalogPromise = undefined;
      throw error;
    });
  return annotatedCatalogPromise;
}

export function resetReactionCatalogForTest() {
  baseDataPromise = undefined;
  annotationsPromise = undefined;
  baseCatalogPromise = undefined;
  annotatedCatalogPromise = undefined;
  loadedBaseCatalog = undefined;
  loadedAnnotatedCatalog = undefined;
}

export function useReactionCatalog(options?: {
  readonly enabled?: boolean;
  readonly includeAnnotations?: boolean;
}): ReactionCatalog | undefined {
  const { language } = useTranslation();
  const enabled = options?.enabled ?? true;
  const includeAnnotations =
    Boolean(options?.includeAnnotations) || language === ANNOTATION_LANGUAGE;
  const [catalog, setCatalog] = useState<ReactionCatalog | undefined>(
    () => loadedAnnotatedCatalog ?? loadedBaseCatalog,
  );
  useEffect(() => {
    if (!enabled) return;
    if (loadedAnnotatedCatalog) {
      setCatalog(loadedAnnotatedCatalog);
      return;
    }
    if (!includeAnnotations && loadedBaseCatalog) {
      setCatalog(loadedBaseCatalog);
      return;
    }
    let active = true;
    void loadReactionCatalog({ includeAnnotations })
      .then((loaded) => {
        if (active) setCatalog(loaded);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [enabled, includeAnnotations]);
  return catalog;
}

export function searchReactionCatalog(
  catalog: ReactionCatalog,
  query: string,
): ReactionCatalogEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  const entries = catalog.categories.flatMap((category) => category.entries);
  if (!needle) return entries;
  return entries.filter(
    (entry) =>
      entry.name.toLocaleLowerCase().includes(needle) ||
      entry.id.includes(needle) ||
      entry.keywords.some((keyword) =>
        keyword.toLocaleLowerCase().includes(needle),
      ),
  );
}
