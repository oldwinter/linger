import type { Components } from "react-markdown";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SAFE_RELATIVE_GARDEN_PAGE_RE =
  /^\.\/[a-z0-9][a-z0-9._-]*\.md(?:#[a-z0-9_-]*)?$/iu;
const SAFE_HASH_ANCHOR_RE = /^#[a-z0-9_-]+$/iu;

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

function stripLeadingFrontmatter(markdown: string): string {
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

function rewriteApprovedObsidianLinks(
  markdown: string,
  approvedSlugs: ReadonlySet<string>,
): string {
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
    return line.replace(
      /\[\[([^[\]|]+?)(?:\|([^[\]]+))?\]\]/gu,
      (full, rawTarget: string, rawLabel?: string) => {
        const targetSlug = rawTarget
          .trim()
          .replace(/\.md$/iu, "")
          .toLowerCase();
        if (!approvedSlugs.has(targetSlug)) {
          return full;
        }
        const label = (rawLabel ?? rawTarget).trim() || targetSlug;
        return `[${label}](./${targetSlug}.md)`;
      },
    );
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
  markdown: string;
  onSelectSlug: (slug: string) => void;
}) {
  const body = rewriteApprovedObsidianLinks(
    stripLeadingFrontmatter(markdown),
    approvedSlugs,
  );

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
        <h1 className="mb-4 text-2xl font-semibold tracking-tight text-app-ink">
          {children}
        </h1>
      );
    },
    h2({ children }) {
      return (
        <h2 className="mt-7 mb-3 border-b border-app-border pb-1.5 text-lg font-semibold text-app-ink">
          {children}
        </h2>
      );
    },
    h3({ children }) {
      return (
        <h3 className="mt-5 mb-2 text-base font-semibold text-app-ink">
          {children}
        </h3>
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
