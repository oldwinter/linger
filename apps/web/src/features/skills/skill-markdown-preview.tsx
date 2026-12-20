import type { ReactNode } from "react";

import { parseSkillFrontmatterPreview } from "./skill-frontmatter";

const INLINE_TOKEN_PARTS = [
  "`([^`]+)`",
  "\\*\\*([^*]+)\\*\\*",
  "\\*([^*\n]+)\\*",
  "\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)",
] as const;
const INLINE_TOKEN_PATTERN = new RegExp(INLINE_TOKEN_PARTS.join("|"), "g");

/** Strips leading YAML frontmatter (`--- ... ---`) so the rendered preview shows clean prose. */
export function stripSkillFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return normalized;
  }
  const endIndex = normalized.indexOf("\n---", 4);
  if (endIndex < 0) {
    return normalized;
  }
  const afterClose = normalized.indexOf("\n", endIndex + 4);
  return afterClose < 0 ? "" : normalized.slice(afterClose + 1).trimStart();
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const key = `${keyPrefix}-i-${tokenIndex++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code
          className="rounded bg-muted px-1 py-0.5 font-mono text-[11.5px] text-app-ink break-all [overflow-wrap:anywhere]"
          key={key}
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      nodes.push(
        <strong className="font-semibold text-app-ink" key={key}>
          {match[2]}
        </strong>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(<em key={key}>{match[3]}</em>);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      nodes.push(
        <a
          className="text-app-link underline underline-offset-2 break-all [overflow-wrap:anywhere] hover:opacity-80"
          href={match[5]}
          key={key}
          rel="noopener noreferrer"
          target="_blank"
        >
          {match[4]}
        </a>,
      );
    }
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/**
 * Lightweight, zero-dangerouslySetInnerHTML Markdown preview for SKILL.md.
 * Extracts frontmatter description into a calm summary header and renders
 * headings, paragraphs, lists, blockquotes, horizontal rules, and fenced code
 * blocks as plain React nodes.
 */
export function SkillMarkdownPreview({
  emptyLabel,
  markdown,
}: {
  readonly emptyLabel: string;
  readonly markdown: string;
}) {
  const safeMarkdown = typeof markdown === "string" ? markdown : "";
  const frontmatter = parseSkillFrontmatterPreview(safeMarkdown);
  const body = stripSkillFrontmatter(safeMarkdown);
  const lines = body.split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let blockKey = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (trimmed === "") {
      index += 1;
      continue;
    }

    // HTML comments (e.g. attribution notes) are hidden in reader preview.
    if (trimmed.startsWith("<!--")) {
      while (index < lines.length && !(lines[index] ?? "").includes("-->")) {
        index += 1;
      }
      index += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      index += 1;
      while (
        index < lines.length &&
        !(lines[index] ?? "").trim().startsWith("```")
      ) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push(
        <pre
          className="workspace-scrollbar max-w-full overflow-x-auto rounded-lg border border-app-border bg-muted/40 p-3 font-mono text-xs leading-5 text-app-ink"
          key={`code-${blockKey++}`}
        >
          <code className="whitespace-pre">{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(
        <hr className="border-app-border/80" key={`hr-${blockKey++}`} />,
      );
      index += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingClass =
        level === 1
          ? "text-[15px] font-semibold leading-5 text-app-ink"
          : level === 2
            ? "pt-1 text-sm font-semibold leading-5 text-app-ink"
            : "pt-0.5 text-xs font-semibold leading-5 text-app-ink";
      const k = `h-${blockKey++}`;
      blocks.push(
        <p className={`${headingClass} break-words`} key={k}>
          {renderInline(headingMatch[2]!, k)}
        </p>,
      );
      index += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (
        index < lines.length &&
        (lines[index] ?? "").trim().startsWith(">")
      ) {
        quoteLines.push((lines[index] ?? "").trim().replace(/^>\s?/, ""));
        index += 1;
      }
      const k = `q-${blockKey++}`;
      blocks.push(
        <blockquote
          className="border-l-2 border-app-border-strong pl-3 text-xs leading-5 text-app-muted"
          key={k}
        >
          {renderInline(quoteLines.join(" "), k)}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (
        index < lines.length &&
        /^[-*+]\s+/.test((lines[index] ?? "").trim())
      ) {
        items.push((lines[index] ?? "").trim().replace(/^[-*+]\s+/, ""));
        index += 1;
      }
      const k = `ul-${blockKey++}`;
      blocks.push(
        <ul
          className="list-disc space-y-1 pl-5 text-[13px] leading-5 text-app-body"
          key={k}
        >
          {items.map((item, itemIdx) => (
            <li className="break-words" key={`${k}-${itemIdx}`}>
              {renderInline(item, `${k}-${itemIdx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (
        index < lines.length &&
        /^\d+\.\s+/.test((lines[index] ?? "").trim())
      ) {
        items.push((lines[index] ?? "").trim().replace(/^\d+\.\s+/, ""));
        index += 1;
      }
      const k = `ol-${blockKey++}`;
      blocks.push(
        <ol
          className="list-decimal space-y-1 pl-5 text-[13px] leading-5 text-app-body"
          key={k}
        >
          {items.map((item, itemIdx) => (
            <li className="break-words" key={`${k}-${itemIdx}`}>
              {renderInline(item, `${k}-${itemIdx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const current = (lines[index] ?? "").trim();
      if (
        current === "" ||
        current.startsWith("```") ||
        current.startsWith("<!--") ||
        current.startsWith(">") ||
        /^(#{1,4})\s+/.test(current) ||
        /^[-*+]\s+/.test(current) ||
        /^\d+\.\s+/.test(current) ||
        /^[-*_]{3,}$/.test(current)
      ) {
        break;
      }
      paragraphLines.push(current);
      index += 1;
    }
    if (paragraphLines.length > 0) {
      const k = `p-${blockKey++}`;
      blocks.push(
        <p className="text-[13px] leading-6 text-app-body break-words" key={k}>
          {renderInline(paragraphLines.join(" "), k)}
        </p>,
      );
    } else {
      index += 1;
    }
  }

  return (
    <div className="workspace-scrollbar flex max-h-[52vh] flex-col gap-3 overflow-y-auto rounded-xl border border-app-border bg-app-surface px-4 py-3.5">
      {frontmatter.description ? (
        <p className="rounded-lg bg-muted/50 px-3 py-2 text-xs leading-5 text-app-muted">
          {frontmatter.description}
        </p>
      ) : null}
      {blocks.length > 0 ? (
        blocks
      ) : (
        <p className="text-xs text-app-muted">{emptyLabel}</p>
      )}
    </div>
  );
}
