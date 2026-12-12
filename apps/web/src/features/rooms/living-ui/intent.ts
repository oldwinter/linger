import examples from "@/i18n/locales/agent-layout-examples.json";
import type { Variant } from "./layout";

const labels = [
  "compare",
  "label",
  "group",
  "enable",
  "undo",
  "ambiguous",
  "unsupported",
] as const;
type Label = (typeof labels)[number];
const inverse = {
  noGroup: "group",
  noLabel: "label",
  noCompare: "compare",
  disable: "enable",
} as const;
const polarity = labels.length;

export type LayoutIntent =
  | { kind: "unsupported" | "ambiguous" | "undo" }
  | { kind: "preview"; variant?: Variant; reveal?: boolean };

// A shared bilingual linear classifier. Train on fixed examples only, never on
// user text. Word and character n-grams preserve local order and negation.
function features(text: string) {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Script=Han}/gu, " $& ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!normalized) return [];
  const tokens = normalized.split(" ");
  const terms = new Set(tokens);
  for (let i = 1; i < tokens.length; i++) {
    terms.add(tokens.slice(i - 1, i + 1).join(" "));
    if (i > 1) terms.add(tokens.slice(i - 2, i + 1).join(" "));
  }
  const compact = normalized.replaceAll(" ", "");
  for (let i = 2; i < compact.length; i++)
    terms.add("#" + compact.slice(i - 2, i + 1));
  return [...terms];
}

function fit() {
  const weights = new Map<string, Float32Array>();
  const data = Object.entries(examples).flatMap(([category, items]) =>
    items.map((text) => {
      const negated = category in inverse;
      const label = negated
        ? inverse[category as keyof typeof inverse]
        : (category as Label);
      const index = labels.indexOf(label);
      const terms = features(text).map((term) => {
        let row = weights.get(term);
        if (!row) {
          row = new Float32Array(labels.length + 1);
          weights.set(term, row);
        }
        return row;
      });
      return { index, negated, terms };
    }),
  );
  // Fit one-hot topic scores and an independent negation score with
  // normalized least mean squares. The two outputs let negation transfer
  // between new phrasings of the same operation.
  for (let pass = 0; pass < 14; pass++) {
    for (const { index, negated, terms } of data) {
      const scores = predict(terms);
      for (let i = 0; i <= labels.length; i++) {
        const target = i === polarity ? Number(negated) : Number(i === index);
        const delta = (0.35 * (target - scores[i]!)) / Math.sqrt(terms.length);
        for (const term of terms) term[i] = term[i]! + delta;
      }
    }
  }
  return weights;
}

function predict(terms: Float32Array[]) {
  return Array.from(
    { length: labels.length + 1 },
    (_, i) =>
      terms.reduce((sum, row) => sum + row[i]!, 0) / Math.sqrt(terms.length),
  );
}

let model: ReturnType<typeof fit> | undefined;
function classify(text: string): Label | "disable" {
  const terms = features(text);
  model ??= fit();
  const weights = model;
  const known = terms
    .map((term) => weights.get(term))
    .filter((row) => row !== undefined);
  if (!known.length || known.length < terms.length * 0.45) return "unsupported";
  const scores = predict(known);
  const negative = scores.pop()!;
  const best = Math.max(...scores);
  if (best < 0.35) return "unsupported";
  const winner = scores.indexOf(best);
  if (scores.some((score, i) => i !== winner && best - score < 0.18))
    return "ambiguous";
  const topic = labels[winner]!;
  if (topic === "ambiguous" || topic === "unsupported") return topic;
  if (negative > 0.38 && negative < 0.56) return "ambiguous";
  if (negative <= 0.38) return topic;
  switch (topic) {
    case "group":
      return "label";
    case "label":
      return "group";
    case "enable":
      return "disable";
    default:
      return "unsupported";
  }
}

// Interpret each clause independently. Never apply the recognized half of
// a conflicting or partly unsupported request.
export function readLayoutIntent(text: string): LayoutIntent {
  const parts = text
    .normalize("NFKC")
    .split(/[.,;!?。、\n]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length || text.length > 320) return { kind: "unsupported" };
  const actions = new Set(parts.map(classify));
  if (actions.has("unsupported")) return { kind: "unsupported" };
  if (
    actions.has("ambiguous") ||
    (actions.has("undo") && actions.size > 1) ||
    (actions.has("label") && actions.has("group")) ||
    (actions.has("enable") && actions.has("disable"))
  )
    return { kind: "ambiguous" };
  if (actions.has("undo")) return { kind: "undo" };
  return {
    kind: "preview",
    variant: actions.has("label")
      ? "A"
      : actions.has("group")
        ? "B"
        : undefined,
    reveal: actions.has("enable")
      ? true
      : actions.has("disable")
        ? false
        : undefined,
  };
}
