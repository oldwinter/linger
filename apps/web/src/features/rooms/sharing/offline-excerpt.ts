import { previewAirlockRedaction } from "@/features/local-jury/redaction-preview";
import { stripPointChatEnvelopeFromSegments } from "@/features/teamhub/point-chat-envelope";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

export interface ExcerptLine {
  id: string;
  author: string;
  body: string;
}
type Risk = "name" | "contact" | "path" | "secret" | "link" | "code";
interface Span {
  start: number;
  end: number;
  risk: Risk;
}
interface ExcerptPart {
  text: string;
  risk?: Risk;
}
export interface Edit {
  text: string;
  aliases: number;
}

// Keep offsets identical in the review, textarea selection and UTF-8 file.
// Drop invisible formatting controls, including bidi overrides.
function visible(text: string) {
  return text
    .replace(/\r\n?/gu, "\n")
    .replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/gu, (c) =>
      c === "\n" || c === "\t" ? c : "",
    );
}

// Only conversation text enters the draft. In particular raw_message also
// includes filenames, and rich segments can contain entire HTML documents.
export function excerptLine(
  message: TeamHubMessage,
  members: Map<string, string>,
): ExcerptLine | undefined {
  if (
    message.message_kind !== "conversation" ||
    !Array.isArray(message.segments)
  )
    return;
  const body = visible(
    stripPointChatEnvelopeFromSegments(message.segments)
      .map((segment) => {
        if (segment?.type === "text" && typeof segment.content === "string")
          return segment.content;
        if (segment?.type === "reference")
          return members.get(segment.target) ?? "•••";
        return " ••• ";
      })
      .join(""),
  ).trimEnd();
  if (!body.replace(/[\s•]/gu, "")) return;
  return {
    id: message.id,
    author: visible(message.author.display_name).trim(),
    body,
  };
}

// Shorter markers inside a longer fence are code, not the end of the
// block. Treat an unfinished fence as sensitive through the last line.
function codeBlocks(text: string) {
  const spans: Span[] = [];
  let fence: { marker: string; start: number } | undefined;
  for (const match of text.matchAll(/^[> \t]*(`{3,}|~{3,})(.*)$/gmu)) {
    const marker = match[1]!;
    if (!fence) fence = { marker, start: match.index };
    else if (marker.startsWith(fence.marker) && !match[2]!.trim()) {
      spans.push({
        start: fence.start,
        end: match.index + match[0].length,
        risk: "code",
      });
      fence = undefined;
    }
  }
  if (fence) spans.push({ start: fence.start, end: text.length, risk: "code" });
  return spans;
}

function findRisks(text: string, names: RegExp) {
  const scan = previewAirlockRedaction(text, { policyMode: "strict" });
  // Never append the detector's unexamined tail.
  if (scan.truncatedScan)
    return [{ start: 0, end: text.length, risk: "secret" as const }];
  const spans = codeBlocks(text);
  let start = 0;
  for (const segment of scan.segments) {
    if (segment.kind === "text") {
      start += segment.text.length;
      continue;
    }
    const end = start + segment.raw.length;
    const contact = [
      "EMAIL",
      "PHONE",
      "SSN",
      "CREDIT_CARD",
      "INTERNAL_IP",
    ].includes(segment.category);
    spans.push({ start, end, risk: contact ? "contact" : "secret" });
    start = end;
  }
  function mark(pattern: RegExp, risk: Risk) {
    for (const match of text.matchAll(pattern)) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        risk,
      });
    }
  }
  mark(names, "name");
  mark(/(?:\+?\d{10,15}\b|@[\p{L}\p{N}_.-]+)/gu, "contact");
  mark(
    /(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|mailto:|tel:|data:|javascript:)[^\s]+|!?\[[^\]\n]*\]\([^\n]*\)|^[ \t]*\[[^\]\n]+\]:[^\n]*/gimu,
    "link",
  );
  mark(
    /["'](?:[a-z]:[\\/]|\\\\|~?\/)[^"'\n]+["']|(?:[a-z]:[\\/]|\\\\|(?:~|\.{1,2})?\/)[^\s<>]+/giu,
    "path",
  );
  mark(/^(?: {4}|\t).+$|`[^`\n]+`/gmu, "code");
  mark(/<!--[\s\S]*?(?:-->|$)|<[^>\n]+>/gu, "code");
  mark(
    /(?:\b(?:token|password|secret|api[_-]?key)\s*[:=]\s*|\bBearer\s+)[^\n]+/giu,
    "secret",
  );

  // A member name inside an email, key, path or code block must not
  // split a larger match and leave any of the remaining bytes exposed.
  const merged: Span[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged.at(-1);
    if (!previous || previous.end <= span.start) merged.push(span);
    else {
      if (previous.risk === "name") previous.risk = span.risk;
      previous.end = Math.max(previous.end, span.end);
    }
  }
  return merged;
}

export function reviewExcerpt(
  lines: ExcerptLine[],
  members: string[],
  alias: (n: number) => string,
) {
  const known = new Set<string>();
  for (const name of [...lines.map((line) => line.author), ...members]) {
    const cleaned = visible(name).trim();
    if (cleaned) known.add(cleaned);
  }
  const pattern = [...known]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("|");
  const names = new RegExp(pattern || "(?!)", "giu");
  const aliases = new Map<string, string>();
  const parts: ExcerptPart[] = [];
  function append(text: string, risk?: Risk) {
    if (text) parts.push({ text, risk });
  }
  lines.forEach(({ author, body }, index) => {
    if (index) append("\n\n");
    append(author || "•••", "name");
    append("\n");
    let cursor = 0;
    for (const span of findRisks(body, names)) {
      append(body.slice(cursor, span.start));
      append(body.slice(span.start, span.end), span.risk);
      cursor = span.end;
    }
    append(body.slice(cursor));
  });
  const text = parts
    .map((part) => {
      if (!part.risk) return part.text;
      if (part.risk !== "name") return "•••";
      const key = part.text.normalize("NFKC").toLowerCase();
      if (!aliases.has(key)) aliases.set(key, alias(aliases.size + 1));
      return aliases.get(key);
    })
    .join("");
  return { parts, edit: { text, aliases: aliases.size } };
}

export function maskSelection(
  edit: Edit,
  start: number,
  end: number,
  alias?: (n: number) => string,
): Edit {
  const selected = edit.text.slice(start, end);
  if (!selected.trim()) return edit;
  if (alias)
    return {
      text: edit.text.replaceAll(selected, () => alias(edit.aliases + 1)),
      aliases: edit.aliases + 1,
    };
  return {
    ...edit,
    text: edit.text.slice(0, start) + "•••" + edit.text.slice(end),
  };
}
