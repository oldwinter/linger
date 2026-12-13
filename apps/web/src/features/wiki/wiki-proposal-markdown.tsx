import type { ReactNode } from "react";
import { Fragment } from "react";
import { Link, useInRouterContext } from "react-router";

import { wikiDocumentPath } from "./wiki-routes";

const SAFE_EXTERNAL_URL_PATTERN = /^https?:\/\/\S+$/i;
const DOCUMENT_REF_PATTERN = /^document:\/\/([a-zA-Z0-9._-]+)$/;
const INLINE_TOKEN_PATTERN =
  /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\n]+)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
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
          className="rounded bg-app-surface px-1 py-0.5 font-mono text-[11px] break-all [overflow-wrap:anywhere]"
          key={key}
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      nodes.push(
        <strong className="font-semibold text-foreground" key={key}>
          {match[2]}
        </strong>,
      );
    } else if (match[3] !== undefined) {
      nodes.push(<em key={key}>{match[3]}</em>);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      nodes.push(
        <a
          className="text-app-ink underline underline-offset-2 break-all [overflow-wrap:anywhere] hover:opacity-80"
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
 * Lightweight, zero-dangerouslySetInnerHTML Markdown preview for Agent Wiki
 * proposal content. Renders headings, bullet/ordered lists, fenced code blocks,
 * inline code, emphasis, and safe http(s) links as React elements so HTML and
 * script payloads remain strictly escaped while wrapping safely on narrow viewports.
 */
export function WikiProposalMarkdown({ content }: { content: string }) {
  const safeContent = typeof content === "string" ? content : "";
  const lines = safeContent.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let blockKey = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (trimmed === "") {
      index++;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      index++;
      while (
        index < lines.length &&
        !(lines[index] ?? "").trim().startsWith("```")
      ) {
        codeLines.push(lines[index] ?? "");
        index++;
      }
      if (index < lines.length) index++;
      blocks.push(
        <pre
          className="max-w-full overflow-x-auto rounded-md border border-app-border bg-app-surface p-2 font-mono text-[11px] leading-relaxed text-app-body"
          key={`code-${blockKey++}`}
        >
          <code className="whitespace-pre-wrap break-all [overflow-wrap:anywhere]">
            {codeLines.join("\n")}
          </code>
        </pre>,
      );
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push(
        <p
          className="text-xs font-semibold text-foreground break-words [overflow-wrap:anywhere]"
          key={`h-${blockKey++}`}
        >
          {renderInlineMarkdown(headingMatch[2]!, `h-${blockKey}`)}
        </p>,
      );
      index++;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (
        index < lines.length &&
        /^[-*+]\s+/.test((lines[index] ?? "").trim())
      ) {
        items.push((lines[index] ?? "").trim().replace(/^[-*+]\s+/, ""));
        index++;
      }
      blocks.push(
        <ul
          className="list-disc space-y-0.5 pl-4 text-xs leading-relaxed text-app-body"
          key={`ul-${blockKey++}`}
        >
          {items.map((item, itemIndex) => (
            <li
              className="break-words [overflow-wrap:anywhere]"
              key={`li-${blockKey}-${itemIndex}`}
            >
              {renderInlineMarkdown(item, `ul-${blockKey}-${itemIndex}`)}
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
        index++;
      }
      blocks.push(
        <ol
          className="list-decimal space-y-0.5 pl-4 text-xs leading-relaxed text-app-body"
          key={`ol-${blockKey++}`}
        >
          {items.map((item, itemIndex) => (
            <li
              className="break-words [overflow-wrap:anywhere]"
              key={`oli-${blockKey}-${itemIndex}`}
            >
              {renderInlineMarkdown(item, `ol-${blockKey}-${itemIndex}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const candidate = (lines[index] ?? "").trim();
      if (
        candidate === "" ||
        candidate.startsWith("```") ||
        /^(#{1,4})\s+/.test(candidate) ||
        /^[-*+]\s+/.test(candidate) ||
        /^\d+\.\s+/.test(candidate)
      ) {
        break;
      }
      paragraphLines.push(lines[index] ?? "");
      index++;
    }
    const paragraphText = paragraphLines.join("\n");
    blocks.push(
      <p
        className="whitespace-pre-wrap text-xs leading-relaxed text-app-body break-words [overflow-wrap:anywhere]"
        key={`p-${blockKey++}`}
      >
        {renderInlineMarkdown(paragraphText, `p-${blockKey}`)}
      </p>,
    );
  }

  return <div className="min-w-0 max-w-full space-y-1.5">{blocks}</div>;
}

/**
 * Renders proposal source references as clickable external http(s) links or
 * internal Document routes while preserving clean comma-separated text and
 * safe wrapping for long tokens.
 */
export function WikiProposalSourceRefs({
  label,
  refs,
  tenantId,
}: {
  label: string;
  refs: readonly string[];
  tenantId: string;
}) {
  const inRouter = useInRouterContext();
  if (refs.length === 0) return null;

  return (
    <p className="min-w-0 max-w-full text-[11px] text-app-muted break-words [overflow-wrap:anywhere]">
      <span className="font-medium">{label}</span>{" "}
      {refs.map((rawRef, index) => {
        const ref = rawRef.trim();
        const separator = index > 0 ? ", " : "";
        const docMatch = DOCUMENT_REF_PATTERN.exec(ref);
        if (docMatch && inRouter) {
          return (
            <Fragment key={`${ref}-${index}`}>
              {separator}
              <Link
                className="text-app-ink underline-offset-2 break-all [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                to={wikiDocumentPath(tenantId, docMatch[1]!)}
              >
                {ref}
              </Link>
            </Fragment>
          );
        }
        if (SAFE_EXTERNAL_URL_PATTERN.test(ref)) {
          return (
            <Fragment key={`${ref}-${index}`}>
              {separator}
              <a
                className="text-app-ink underline-offset-2 break-all [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                href={ref}
                rel="noopener noreferrer"
                target="_blank"
              >
                {ref}
              </a>
            </Fragment>
          );
        }
        return (
          <Fragment key={`${ref}-${index}`}>
            {separator}
            {ref}
          </Fragment>
        );
      })}
    </p>
  );
}
