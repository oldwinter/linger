import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { parseVaultCitations } from "../types";

export interface Target {
  kind: "wiki" | "daily" | "weekly";
  id: string;
}
export interface Source {
  vaultId: string;
  relativePath: string;
}
export interface Scope {
  accountId: string;
  actorId: string;
  tenantId: string;
}
export interface Passage {
  start: number;
  end: number;
  text: string;
}
export type Publication = Target & {
  title: string;
  version: string;
  day?: string;
  locked: boolean;
  passages: Passage[];
};
export type Note = Source & { version: string; passages: Passage[] };

interface Baseline {
  quote: Passage;
  sourceVersion: string;
  repeated: boolean;
  before?: string;
  after?: string;
  revision?: string;
}

export interface Citation {
  id: string;
  target: Target;
  targetVersion: string;
  claim: Passage;
  source: Source;
  current: Baseline;
  previous?: Baseline;
  locked: boolean;
  deferred?: string;
  changeId: string;
}

export function digest(text: string) {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

// Preserve source coordinates. Treat headings and list items as boundaries
// even when a Markdown author omits blank lines between them.
export function paragraphs(text: string): Passage[] {
  const result: Passage[] = [];
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  let start = 0;
  function flush(end: number) {
    if (end > start) {
      result.push({
        start: start + 1,
        end,
        text: lines.slice(start, end).join("\n").trim(),
      });
    }
    start = end;
  }
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      flush(index);
      start = index + 1;
    } else if (/^ {0,3}#{1,6}(?:\s|$)/u.test(line)) {
      flush(index);
      flush(index + 1);
    } else if (/^\s*(?:[-*+]|\d+[.)])\s/u.test(line)) {
      flush(index);
    }
  }
  flush(lines.length);
  return result;
}

export function baseline(
  note: Note,
  index: number,
  revision?: string,
): Baseline {
  const quote = note.passages[index];
  if (!quote) throw new Error("Missing paragraph");
  const neighbor = (offset: number) => {
    const passage = note.passages[index + offset];
    return passage && digest(passage.text);
  };
  return {
    quote,
    revision,
    sourceVersion: note.version,
    repeated: note.passages.some(
      (p, i) => i !== index && p.text === quote.text,
    ),
    before: neighbor(-1),
    after: neighbor(1),
  };
}

export function cite(
  note: Note,
  index: number,
  publication: Publication,
  claim: Passage,
): Citation {
  return {
    id: crypto.randomUUID(),
    changeId: crypto.randomUUID(),
    source: { vaultId: note.vaultId, relativePath: note.relativePath },
    current: baseline(note, index),
    target: { kind: publication.kind, id: publication.id },
    targetVersion: publication.version,
    claim,
    locked: false,
  };
}

// A line number alone is never evidence. Only a unique intact paragraph
// (including a moved one) or a unique strong match can supply a replacement.
function pairs(value: string) {
  const chars = Array.from(value);
  return new Set(chars.slice(1).map((c, i) => chars[i] + c));
}

export type Delta =
  | { kind: "unchanged" | "moved"; passage: Passage }
  | { kind: "changed"; passage: Passage; next: Baseline }
  | { kind: "unresolved" };

export function compare(saved: Baseline, note: Note): Delta {
  const { quote } = saved;
  if (saved.repeated && note.version !== saved.sourceVersion)
    return { kind: "unresolved" };
  const same = note.passages.filter((item) => item.text === quote.text);
  const exact =
    note.version === saved.sourceVersion
      ? same.find((item) => item.start === quote.start)
      : same.length === 1
        ? same[0]
        : undefined;
  if (exact)
    return {
      kind: exact.start === quote.start ? "unchanged" : "moved",
      passage: exact,
    };
  if (same.length > 1) return { kind: "unresolved" };

  const original = pairs(quote.text);
  const scores = note.passages
    .map((passage, index) => {
      const candidate = pairs(passage.text);
      let overlap = 0;
      for (const pair of candidate) if (original.has(pair)) overlap++;
      const similarity =
        (2 * overlap) / Math.max(1, original.size + candidate.size);
      const adjacent = (offset: number, hash?: string) => {
        const other = note.passages[index + offset];
        return hash && other && digest(other.text) === hash ? 0.1 : 0;
      };
      return {
        passage,
        index,
        score:
          similarity + adjacent(-1, saved.before) + adjacent(1, saved.after),
      };
    })
    .sort((a, b) => b.score - a.score);
  const best = scores[0];
  if (
    !best ||
    best.score < 0.62 ||
    best.score - (scores[1]?.score ?? 0) < 0.12
  ) {
    return { kind: "unresolved" };
  }
  return {
    kind: "changed",
    passage: best.passage,
    next: baseline(note, best.index),
  };
}

export function targetConflict(item: Citation, publication: Publication) {
  return (
    publication.version !== item.targetVersion ||
    !publication.passages.some(
      (p) => p.start === item.claim.start && p.text === item.claim.text,
    )
  );
}

export function proposal(item: Citation, passage: Passage) {
  const claim = item.current.revision ?? item.claim.text;
  const old = item.current.quote.text;
  // For paraphrases, offer the evidence verbatim for human editing.
  if (!claim.includes(old) || claim.indexOf(old) !== claim.lastIndexOf(old))
    return passage.text;
  let revised = claim.replace(old, () => passage.text);
  // Only update line references that actually pointed to this quote.
  for (const ref of parseVaultCitations(claim)) {
    if (
      ref.vaultId !== item.source.vaultId ||
      ref.relativePath !== item.source.relativePath ||
      ref.startLine !== item.current.quote.start ||
      ref.endLine !== item.current.quote.end
    )
      continue;
    const range =
      "L" +
      passage.start +
      (passage.end === passage.start ? "" : "-L" + passage.end);
    const updated =
      ref.rawMarker.slice(0, ref.rawMarker.lastIndexOf("|") + 1) + range + "]";
    revised = revised.replace(ref.rawMarker, () => updated);
  }
  return revised;
}
