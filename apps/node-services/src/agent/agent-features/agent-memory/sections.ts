/**
 * Consolidation edits Memory one `## ` section at a time, so its output grows
 * with the change rather than with the whole Memory. Text before the first
 * section is kept as it is.
 */

import {
  nextFenceState,
  normalizeMemoryLine,
  type ExplicitForgetOptions,
  type ScopedForgottenLine,
} from "./guardrail.js";

/** A model output, or an edit in it, that cannot be published. */
export class InvalidMemoryOutputError extends Error {}

export const MEMORY_EDIT_OPS = ["replace", "add", "delete", "forget"] as const;

interface Section {
  readonly heading: string;
  readonly lines: readonly string[];
}

const HEADING = /^## +(.*\S)\s*$/u;

// A `## ` line inside a fenced code block is content, not a section.
function parse(markdown: string): {
  preamble: string[];
  sections: Section[];
  unclosedFence: boolean;
} {
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const state = nextFenceState(line, fence);
    fence = state.fence;
    const heading =
      state.fence || state.isFenceLine ? undefined : HEADING.exec(line)?.[1];
    if (heading !== undefined) sections.push({ heading, lines: [line] });
    else (sections.at(-1)?.lines ?? preamble).push(line);
  }
  return { preamble, sections, unclosedFence: fence !== undefined };
}

/** Section headings in document order, as the model must name them. */
export function memorySectionHeadings(memory: string): string[] {
  return parse(memory).sections.map((section) => section.heading);
}

function sectionLines(heading: string, content: string): string[] {
  return [`## ${heading}`, "", ...content.trim().split("\n"), ""];
}

/**
 * Applies the model's edits in order. `replace` keeps a section's place and
 * also merges later sections that repeat its heading; `delete` removes every
 * section with the heading; `add` appends a section with an unused heading.
 */
export function applyMemoryEdits(memory: string, edits: unknown): string {
  if (!Array.isArray(edits))
    throw new InvalidMemoryOutputError("edits is not a list");
  const { preamble, sections } = parse(memory);
  // An empty memory splits into one empty line, which must not lead the result.
  const head = memory ? preamble : [];
  let current: Section[] = sections;
  const touched = new Set<string>();
  for (const edit of edits as unknown[]) {
    const {
      op,
      heading: raw,
      content,
    } = (edit ?? {}) as Record<string, unknown>;
    if (
      !(MEMORY_EDIT_OPS as readonly unknown[]).includes(op) ||
      typeof raw !== "string" ||
      typeof content !== "string"
    )
      throw new InvalidMemoryOutputError("Invalid memory edit");
    const heading = raw
      .trim()
      .replace(/^#+\s*/u, "")
      .trim();
    if (!heading || heading.includes("\n"))
      throw new InvalidMemoryOutputError(
        `Invalid memory section heading: ${raw}`,
      );
    if (touched.has(heading))
      throw new InvalidMemoryOutputError(
        `Memory section edited twice: ${heading}`,
      );
    touched.add(heading);
    const exists = current.some((section) => section.heading === heading);
    if (op !== "delete") {
      const parsedContent = parse(content);
      if (parsedContent.sections.length)
        throw new InvalidMemoryOutputError(
          `Memory section content starts another section: ${heading}`,
        );
      if (op !== "forget" && parsedContent.unclosedFence)
        throw new InvalidMemoryOutputError(
          `Memory section content has an unclosed fenced code block: ${heading}`,
        );
    }
    if (op === "add") {
      if (exists)
        throw new InvalidMemoryOutputError(
          `Memory section already exists: ${heading}`,
        );
      // A blank line separates the new section from text that has none.
      const last = (current.at(-1)?.lines ?? head).at(-1);
      const lines = sectionLines(heading, content);
      current = [...current, { heading, lines: last ? ["", ...lines] : lines }];
      continue;
    }
    if (op === "forget") {
      if (!exists)
        throw new InvalidMemoryOutputError(
          `Memory section not found: ${heading}`,
        );
      const targets = content
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (targets.length === 0)
        throw new InvalidMemoryOutputError(
          `Memory forget edit requires target lines or '*': ${heading}`,
        );
      if (targets.length === 1 && targets[0] === "*") {
        current = current.filter((section) => section.heading !== heading);
        continue;
      }
      const targetKeys = new Set(
        targets.map((line) => normalizeMemoryLine(line)),
      );
      current = current.map((section) => {
        if (section.heading !== heading) return section;
        const header = section.lines[0]!;
        const body: string[] = [];
        let fence: string | undefined;
        for (const line of section.lines.slice(1)) {
          const state = nextFenceState(line, fence);
          fence = state.fence;
          // Preserve fence delimiters and fenced code content deterministically
          // so `forget` can never split a code block or strip non-fact code lines.
          if (state.isFenceLine || fence !== undefined) {
            body.push(line);
            continue;
          }
          if (targetKeys.has(normalizeMemoryLine(line))) continue;
          body.push(line);
        }
        return { heading: section.heading, lines: [header, ...body] };
      });
      continue;
    }
    if (!exists)
      throw new InvalidMemoryOutputError(
        `Memory section not found: ${heading}`,
      );
    let replaced = false;
    current = current.flatMap((section) => {
      if (section.heading !== heading) return [section];
      if (op === "delete" || replaced) return [];
      replaced = true;
      return [{ heading, lines: sectionLines(heading, content) }];
    });
  }
  // Untouched text, including a missing final newline, stays byte for byte.
  return [...head, ...current.flatMap((section) => section.lines)].join("\n");
}

/**
 * Extracts explicit forget targets declared via `{ op: "forget" }` edits so
 * the anti-silent-delete guardrail allows only explicitly forgotten lines or
 * sections to be removed.
 */
export function extractExplicitForgetsFromEdits(
  edits: unknown,
): ExplicitForgetOptions {
  if (!Array.isArray(edits)) return {};
  const forgottenSectionLines: ScopedForgottenLine[] = [];
  const forgottenHeadings: string[] = [];
  for (const edit of edits as unknown[]) {
    const {
      op,
      heading: raw,
      content,
    } = (edit ?? {}) as Record<string, unknown>;
    if (
      op !== "forget" ||
      typeof raw !== "string" ||
      typeof content !== "string"
    )
      continue;
    const heading = raw
      .trim()
      .replace(/^#+\s*/u, "")
      .trim();
    if (!heading) continue;
    const targets = content
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (targets.length === 1 && targets[0] === "*") {
      forgottenHeadings.push(heading);
    } else {
      for (const line of targets) {
        forgottenSectionLines.push({ section: heading, line });
      }
    }
  }
  return { forgottenSectionLines, forgottenHeadings };
}
