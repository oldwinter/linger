import { isValidElement, type ReactNode } from "react";
import type { Components } from "react-markdown";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SAFE_RELATIVE_GARDEN_PAGE_RE =
  /^\.\/[a-z0-9][a-z0-9._-]*\.md(?:#[\p{L}\p{N}_-]*)?$/iu;
const SAFE_HASH_ANCHOR_RE = /^#[\p{L}\p{N}_-]+$/iu;
const OBSIDIAN_LINK_RE = /\[\[([^[\]|]+?)(?:\|([^[\]]+))?\]\]/gu;

function safePublicImageUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function stripLeadingFrontmatter(markdown: string | null | undefined): string {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return "";
  }
  const normalized = markdown.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length < 2 || lines[0]?.trimEnd() !== "---") {
    return normalized;
  }
  const closeIdx = lines.findIndex(
    (line, idx) => idx > 0 && line.trimEnd() === "---",
  );
  if (closeIdx < 0) return normalized;
  return lines
    .slice(closeIdx + 1)
    .join("\n")
    .replace(/^\n+/u, "");
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join("");
  }
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function slugifyHeadingText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/\s+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function nextUniqueHeadingId(
  children: ReactNode,
  usedCounts: Map<string, number>,
): string | undefined {
  const base = slugifyHeadingText(extractNodeText(children));
  if (!base) return undefined;
  const seen = usedCounts.get(base) ?? 0;
  usedCounts.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

function resolveSnapshotSlug(
  href: string | undefined,
  approvedSlugs: ReadonlySet<string>,
): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) return null;
  const withoutAnchor = trimmed.split("#")[0] ?? "";
  if (!withoutAnchor.toLowerCase().endsWith(".md")) return null;
  const base = withoutAnchor.split("/").pop() ?? "";
  const slug = base.replace(/\.md$/iu, "").toLowerCase();
  return approvedSlugs.has(slug) ? slug : null;
}

function safePublicUrlTransform(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (SAFE_HASH_ANCHOR_RE.test(trimmed)) {
    return trimmed;
  }
  if (
    SAFE_RELATIVE_GARDEN_PAGE_RE.test(trimmed) &&
    !trimmed.includes("..") &&
    !trimmed.includes("\\")
  ) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      return parsed.href;
    }
  } catch {
    return "";
  }
  return "";
}

function replaceObsidianLinksInProse(
  segment: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  return segment.replace(
    OBSIDIAN_LINK_RE,
    (full, rawTarget: string, rawLabel?: string) => {
      const targetSlug = rawTarget.trim().replace(/\.md$/iu, "").toLowerCase();
      if (!approvedSlugs.has(targetSlug)) {
        return full;
      }
      const label = (rawLabel ?? rawTarget).trim() || targetSlug;
      return `[${label}](./${targetSlug}.md)`;
    },
  );
}

/**
 * Rewrites approved Obsidian `[[slug]]` links only in prose segments outside
 * CommonMark inline backtick code spans of arbitrary delimiter length.
 */
function rewriteObsidianLinksOutsideInlineCode(
  line: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  if (!line.includes("[[")) return line;
  if (!line.includes("`")) {
    return replaceObsidianLinksInProse(line, approvedSlugs);
  }

  let result = "";
  let proseStart = 0;
  let index = 0;

  while (index < line.length) {
    if (line[index] !== "`") {
      index++;
      continue;
    }

    let runEnd = index;
    while (runEnd < line.length && line[runEnd] === "`") {
      runEnd++;
    }
    const tickCount = runEnd - index;

    let closeStart = -1;
    let search = runEnd;
    while (search < line.length) {
      if (line[search] !== "`") {
        search++;
        continue;
      }
      let closeEnd = search;
      while (closeEnd < line.length && line[closeEnd] === "`") {
        closeEnd++;
      }
      if (closeEnd - search === tickCount) {
        closeStart = search;
        break;
      }
      search = closeEnd;
    }

    if (closeStart < 0) {
      // Unmatched backtick run: keep scanning as prose.
      index = runEnd;
      continue;
    }

    if (index > proseStart) {
      result += replaceObsidianLinksInProse(
        line.slice(proseStart, index),
        approvedSlugs,
      );
    }
    const codeSpanEnd = closeStart + tickCount;
    result += line.slice(index, codeSpanEnd);
    index = codeSpanEnd;
    proseStart = codeSpanEnd;
  }

  if (proseStart < line.length) {
    result += replaceObsidianLinksInProse(
      line.slice(proseStart),
      approvedSlugs,
    );
  }

  return result;
}

function rewriteApprovedObsidianLinks(
  markdown: string,
  approvedSlugs: ReadonlySet<string>,
): string {
  if (!markdown) return "";
  const lines = markdown.split("\n");
  let inFence = false;
  let fenceChar = "";
  const out = lines.map((line) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      return line;
    }
    if (inFence) return line;
    return rewriteObsidianLinksOutsideInlineCode(line, approvedSlugs);
  });
  return out.join("\n");
}

/**
 * Strict XSS-safe read-only Markdown viewer for Public Garden snapshots.
 * Never enables raw HTML parsing (no rehype-raw) and routes internal `./slug.md`
 * links strictly within the approved snapshot slug set.
 */
export function SharedWikiGardenMarkdown({
  approvedSlugs,
  markdown,
  onSelectSlug,
}: {
  approvedSlugs: ReadonlySet<string>;
  markdown: string | null | undefined;
  onSelectSlug: (slug: string) => void;
}) {
  const body = rewriteApprovedObsidianLinks(
    stripLeadingFrontmatter(markdown),
    approvedSlugs,
  );
  const usedHeadingIds = new Map<string, number>();

  const components: Components = {
    a({ children, href }) {
      const targetSlug = resolveSnapshotSlug(href, approvedSlugs);
      if (targetSlug) {
        return (
          <button
            className="inline cursor-pointer font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onSelectSlug(targetSlug)}
            type="button"
          >
            {children}
          </button>
        );
      }
      const safeHref = href ? safePublicUrlTransform(href) : "";
      if (!safeHref || safeHref.startsWith("./")) {
        return <span className="text-app-muted">{children}</span>;
      }
      if (safeHref.startsWith("#")) {
        return (
          <a
            className="font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            href={safeHref}
          >
            {children}
          </a>
        );
      }
      return (
        <a
          className="font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          href={safeHref}
          rel="noopener noreferrer"
          target="_blank"
        >
          {children}
        </a>
      );
    },
    img({ alt, src }) {
      const safeSrc = safePublicImageUrl(src);
      if (!safeSrc) {
        return alt ? (
          <span className="text-xs text-app-muted">[{alt}]</span>
        ) : null;
      }
      return (
        <img
          alt={alt ?? ""}
          className="my-4 max-w-full rounded-lg border border-app-border"
          loading="lazy"
          referrerPolicy="no-referrer"
          src={safeSrc}
        />
      );
    },
    h1({ children }) {
      return (
        <h1
          className="mb-4 scroll-mt-6 text-2xl font-semibold tracking-tight text-app-ink"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h1>
      );
    },
    h2({ children }) {
      return (
        <h2
          className="mt-7 mb-3 scroll-mt-6 border-b border-app-border pb-1.5 text-lg font-semibold text-app-ink"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h2>
      );
    },
    h3({ children }) {
      return (
        <h3
          className="mt-5 mb-2 scroll-mt-6 text-base font-semibold text-app-ink"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h3>
      );
    },
    h4({ children }) {
      return (
        <h4
          className="mt-4 mb-2 scroll-mt-6 text-sm font-semibold text-app-ink"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h4>
      );
    },
    h5({ children }) {
      return (
        <h5
          className="mt-3 mb-1.5 scroll-mt-6 text-xs font-semibold text-app-ink"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h5>
      );
    },
    h6({ children }) {
      return (
        <h6
          className="mt-3 mb-1.5 scroll-mt-6 text-xs font-semibold text-app-muted"
          id={nextUniqueHeadingId(children, usedHeadingIds)}
        >
          {children}
        </h6>
      );
    },
    p({ children }) {
      return (
        <p className="mb-3.5 text-sm leading-7 text-app-body">{children}</p>
      );
    },
    ul({ children }) {
      return (
        <ul className="mb-4 list-disc space-y-1.5 pl-5 text-sm leading-6 text-app-body">
          {children}
        </ul>
      );
    },
    ol({ children }) {
      return (
        <ol className="mb-4 list-decimal space-y-1.5 pl-5 text-sm leading-6 text-app-body">
          {children}
        </ol>
      );
    },
    blockquote({ children }) {
      return (
        <blockquote className="my-4 border-l-2 border-primary/50 pl-4 text-sm text-app-muted">
          {children}
        </blockquote>
      );
    },
    pre({ children }) {
      return (
        <pre className="my-4 overflow-x-auto rounded-lg border border-app-border bg-app-surface-soft p-3.5 font-mono text-xs leading-relaxed text-app-ink">
          {children}
        </pre>
      );
    },
    code({ children, className }) {
      const isBlock = Boolean(className);
      if (isBlock) {
        return <code className={className}>{children}</code>;
      }
      return (
        <code className="rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-xs text-app-ink">
          {children}
        </code>
      );
    },
    table({ children }) {
      return (
        <div className="my-4 overflow-x-auto rounded-lg border border-app-border">
          <table className="w-full border-collapse text-left text-xs">
            {children}
          </table>
        </div>
      );
    },
    th({ children }) {
      return (
        <th className="border-b border-app-border bg-app-surface-soft px-3 py-2 font-semibold text-app-ink">
          {children}
        </th>
      );
    },
    td({ children }) {
      return (
        <td className="border-b border-app-border/60 px-3 py-2 text-app-body">
          {children}
        </td>
      );
    },
  };

  return (
    <div className="break-words">
      <Markdown
        components={components}
        remarkPlugins={[remarkGfm]}
        urlTransform={safePublicUrlTransform}
      >
        {body}
      </Markdown>
    </div>
  );
}
