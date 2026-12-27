import { useEffect, useState } from "react";
import { Link } from "react-router";

import { documentFileName } from "@/features/library/document-display-name";
import { useRecentDocumentsAccountId } from "@/features/library/use-recent-documents";
import { useT } from "@/i18n/use-translation";

import { useWikiDocuments } from "./knowledge-sidebar-trees";
import { overnightWikiPage } from "./wiki-overnight-page";
import {
  readRecentWikiPages,
  subscribeRecentWikiPages,
} from "./recent-wiki-pages";
import {
  isWikiPageHidden,
  useWikiDisplayState,
  wikiPagePath,
} from "./wiki-display-state";
import { wikiDocumentPath } from "./wiki-routes";
import { wikiMessages as m } from "./wiki.messages";

/**
 * The page Another Me finished yesterday, at the front of Wiki, until it is
 * opened. Opening the page records the read and the wait ends.
 */
export function WikiOvernightWait({
  refreshing,
  tenantId,
}: {
  refreshing: boolean;
  tenantId: string;
}) {
  const accountId = useRecentDocumentsAccountId();
  const documents = useWikiDocuments(tenantId);
  const display = useWikiDisplayState(tenantId);
  const t = useT();
  const pages = (
    documents.data?.pages.flatMap((page) =>
      Array.isArray(page?.items) ? page.items : [],
    ) ?? []
  ).filter((page) => !isWikiPageHidden(display.decisions, wikiPagePath(page)));
  const [read, setRead] = useState(() =>
    readRecentWikiPages(accountId, tenantId),
  );
  useEffect(() => {
    const refresh = () => setRead(readRecentWikiPages(accountId, tenantId));
    refresh();
    return subscribeRecentWikiPages(refresh);
  }, [accountId, tenantId]);
  if (refreshing) return null;
  const page = overnightWikiPage(pages, read, new Date());
  if (!page) return null;
  const name = documentFileName(page).replace(/\.md$/i, "");
  return (
    <aside
      aria-label={t(m.updatedYesterdayByAnotherMe)}
      className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-app-border bg-card px-4 py-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs font-medium text-app-muted">
          {t(m.updatedYesterdayByAnotherMe)}
        </span>
        <Link
          className="truncate text-sm font-semibold text-app-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          to={wikiDocumentPath(tenantId, page.id)}
        >
          {name}
        </Link>
      </div>
    </aside>
  );
}
