import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useRecentDocumentsAccountId } from "@/features/library/use-recent-documents";
import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  readRecentWikiPages,
  subscribeRecentWikiPages,
  type RecentWikiPage,
} from "./recent-wiki-pages";
import { useWikiGraphNodes } from "./wiki-graph-queries";
import { mutualPage } from "./wiki-mutual-page";
import { useWikiPageHrefs } from "./wiki-page-links";
import { WikiReachNote } from "./wiki-reach-note";
import { pageKeyForHref, wikiReach } from "./wiki-reach";
import { WikiSemanticRelatedPanel } from "./wiki-semantic-related-panel";
import { wikiMessages as m } from "./wiki.messages";

/** Connections shown per direction before "Show all" reveals the rest. */
const VISIBLE_CONNECTIONS = 6;
const EMPTY_CONNECTIONS: WikiConnection[] = [];

interface WikiConnection {
  href: string;
  key: string;
  title: string;
}

/**
 * The page's graph edges in both directions. A page key without a graph node,
 * or with no resolvable edges, has no panel.
 */
export function WikiConnectionsPanel({
  className,
  documentId,
  pageKey,
  tenantId,
}: {
  className?: string;
  documentId?: string;
  pageKey: string;
  tenantId: string;
}) {
  const nodes = useWikiGraphNodes(tenantId);
  const hrefs = useWikiPageHrefs(tenantId);
  const accountId = useRecentDocumentsAccountId();
  const [recent, setRecent] = useState<RecentWikiPage[]>([]);
  const t = useT();
  useEffect(() => {
    const refresh = () => setRecent(readRecentWikiPages(accountId, tenantId));
    refresh();
    return subscribeRecentWikiPages(refresh);
  }, [accountId, tenantId]);
  const node = nodes.get(pageKey);
  const { explicitPageKeys, linksTo, linkedFrom, partner, path } =
    useMemo(() => {
      if (!node) {
        return {
          explicitPageKeys: [pageKey],
          linksTo: EMPTY_CONNECTIONS,
          linkedFrom: EMPTY_CONNECTIONS,
          partner: undefined,
          path: undefined,
        };
      }
      const nextLinksTo = wikiConnections(node.links, nodes, hrefs);
      const nextLinkedFrom = wikiConnections(node.backlinks, nodes, hrefs);
      const nextPartner = mutualPage(pageKey, nodes);
      const earlierKey = recent
        .map((entry) => pageKeyForHref(hrefs, entry.path))
        .find((key) => key && key !== pageKey);
      const nextPath =
        earlierKey && earlierKey !== pageKey
          ? wikiReach(nodes, earlierKey, pageKey)
          : undefined;
      return {
        explicitPageKeys: [pageKey, ...node.links, ...node.backlinks],
        linksTo: nextLinksTo,
        linkedFrom: nextLinkedFrom,
        partner: nextPartner,
        path: nextPath,
      };
    }, [hrefs, node, nodes, pageKey, recent]);
  const hasExplicit = Boolean(
    linksTo.length || linkedFrom.length || partner || path,
  );
  if (!hasExplicit && !documentId) return null;
  const connections = linksTo.length > 0 || linkedFrom.length > 0;
  return (
    <div className={cn("mt-6", className)}>
      {path ? <WikiReachNote hrefs={hrefs} path={path} /> : null}
      {connections || partner ? (
        <details
          className={cn(
            "group border-t border-app-border pt-4",
            path && "mt-6",
          )}
          open
        >
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm text-sm font-semibold text-app-ink hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden">
            <Icon
              className="transition-transform group-open:rotate-90"
              icon={ArrowRight01Icon}
              size={14}
            />
            {t(m.connections)}
          </summary>
          {connections ? (
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <ConnectionList entries={linksTo} title={t(m.linksTo)} />
              <ConnectionList entries={linkedFrom} title={t(m.linkedFrom)} />
            </div>
          ) : null}
          {partner ? (
            <PointedBackPage href={hrefs.get(partner.id)} page={partner} />
          ) : null}
        </details>
      ) : null}
      {documentId ? (
        <WikiSemanticRelatedPanel
          className={!hasExplicit ? "mt-0" : undefined}
          documentId={documentId}
          excludePageKeys={explicitPageKeys}
          pageKey={pageKey}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

function PointedBackPage({
  href,
  page,
}: {
  href?: string;
  page: WikiGraphNode;
}) {
  const t = useT();
  const title =
    (typeof page.title === "string" ? page.title.trim() : "") || page.id;
  const plainBody = pointedBackPlainText(page.body);
  return (
    <section aria-label={t(m.pointedBackPage)} className="mt-4">
      <h3 className="text-sm font-medium text-app-ink">
        {href ? (
          <Link
            className="hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            to={href}
          >
            {title}
          </Link>
        ) : (
          title
        )}
      </h3>
      {plainBody ? (
        <p className="mt-1 text-sm leading-relaxed whitespace-pre-line text-app-body">
          {plainBody}
        </p>
      ) : null}
    </section>
  );
}

function pointedBackPlainText(markdown: string): string {
  const withoutFrontmatter = markdown.replace(
    /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u,
    "",
  );
  const withoutWikilinks = withoutFrontmatter
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/gu, "$1")
    .replace(/\[\[([^\]]+)\]\]/gu, "$1");
  return markdownPlainText(withoutWikilinks);
}

function ConnectionList({
  entries,
  title,
}: {
  entries: WikiConnection[];
  title: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const t = useT();
  if (!entries.length) return null;
  const shown = expanded ? entries : entries.slice(0, VISIBLE_CONNECTIONS);
  return (
    <section aria-label={title}>
      <h3 className="text-xs font-medium text-app-muted">{title}</h3>
      <ul className="mt-1.5 space-y-1">
        {shown.map((entry) => (
          <li key={entry.key}>
            <Link
              className="block truncate rounded-sm text-sm text-app-body hover:text-app-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
              to={entry.href}
            >
              {entry.title}
            </Link>
          </li>
        ))}
      </ul>
      {entries.length > VISIBLE_CONNECTIONS ? (
        <button
          aria-expanded={expanded}
          className="mt-1.5 text-xs text-app-muted hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? t(m.showFewer) : t(m.showAll, { count: entries.length })}
        </button>
      ) : null}
    </section>
  );
}

/**
 * Resolves graph node ids to their page routes, dropping an id the loaded Wiki
 * pages cannot open and repeating nothing.
 */
export function wikiConnections(
  ids: readonly string[],
  nodes: ReadonlyMap<string, WikiGraphNode>,
  hrefs: ReadonlyMap<string, string>,
): WikiConnection[] {
  const seen = new Set<string>();
  const connections: WikiConnection[] = [];
  for (const id of ids) {
    const href = hrefs.get(id);
    if (!href || seen.has(id)) continue;
    seen.add(id);
    connections.push({
      href,
      key: id,
      title: nodes.get(id)?.title.trim() || wikiPageName(id),
    });
  }
  return connections;
}

/** The last key segment, named as a page when the target node is absent. */
function wikiPageName(key: string): string {
  const segments = key.split("/").filter(Boolean);
  const file = segments.at(-1) ?? key;
  if (/^index\.md$/iu.test(file)) return segments.at(-2) ?? file;
  return file.replace(/\.md$/iu, "");
}
