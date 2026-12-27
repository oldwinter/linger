import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useCallback, useMemo } from "react";
import { Link, Navigate, useParams, useSearchParams } from "react-router";
import { ReadOnlyBlockNoteDocumentLoader } from "@/components/read-only-blocknote-document-loader";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { useWikiDocuments } from "./knowledge-sidebar-trees";
import { useWikiLintFixRequest } from "./use-wiki-lint-fix";
import { WikiConnectionsPanel } from "./wiki-connections-panel";
import { wikiPageKey, wikiPagePath } from "./wiki-display-state";
import { resolveWikiPageReference } from "./wiki-document-links";
import { wikiPreviewPages } from "./wiki-preview-pages";
import { usePersonalWikiRefresh } from "./wiki-refresh";
import { wikiDocumentPath, wikiPreviewPath } from "./wiki-routes";
import { useRecordRecentWikiPage } from "./use-recent-wiki-pages";
import { wikiMessages as m } from "./wiki.messages";
import "@/features/rooms/documents/room-document-blocknote.css";
import "./wiki-working-card.css";

/**
 * A page the running refresh has written but not published, in the same
 * layout as a published Wiki page. Once the refresh publishes it, the route
 * moves to the published Document.
 */
export function WikiPreviewPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const { client } = useTeamHubRuntime();
  const workspaceTree = useWorkspaceTree();
  const [searchParams] = useSearchParams();
  const wikiHomePath = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
  const t = useT();
  const path = searchParams.get("page") ?? "";
  const refresh = usePersonalWikiRefresh(tenantId);
  const documents = useWikiDocuments(tenantId);
  const key = wikiPageKey(path);
  const previewPages = useMemo(
    () => wikiPreviewPages(refresh.preview),
    [refresh.preview],
  );
  const page = useMemo(
    () => previewPages.find((item) => item.key === key),
    [key, previewPages],
  );
  const onRequestLintFix = useWikiLintFixRequest({
    client,
    pagePath: page?.path ?? path,
    tenantId,
  });
  // The preview already names the page, so recording the open needs no request.
  useRecordRecentWikiPage(
    page
      ? {
          id: page.key,
          name: page.name,
          path: wikiPreviewPath(tenantId, page.path),
          tenantId,
        }
      : undefined,
  );
  const published = useMemo(
    () =>
      documents.data?.pages
        .flatMap((item) => (Array.isArray(item?.items) ? item.items : []))
        .find((document) => wikiPageKey(wikiPagePath(document)) === key),
    [documents.data, key],
  );
  const documentsByKey = useMemo(
    () =>
      new Map(
        (
          documents.data?.pages.flatMap((item) =>
            Array.isArray(item?.items) ? item.items : [],
          ) ?? []
        ).map((document) => [wikiPageKey(wikiPagePath(document)), document.id]),
      ),
    [documents.data],
  );
  const previewKeysSignature = previewPages
    .map((item) => item.key)
    .sort()
    .join("\0");
  const previewKeys = useMemo(
    () => new Set(previewKeysSignature ? previewKeysSignature.split("\0") : []),
    [previewKeysSignature],
  );
  const resolveLink = useCallback(
    (reference: string) => {
      const target = resolveWikiPageReference(reference, path);
      if (!target) return null;
      const targetKey = wikiPageKey(target.pageKey);
      if (previewKeys.has(targetKey))
        return `${wikiPreviewPath(tenantId, target.pageKey)}${target.hash}`;
      const id = documentsByKey.get(targetKey);
      return id ? `${wikiDocumentPath(tenantId, id)}${target.hash}` : null;
    },
    [documentsByKey, path, previewKeys, tenantId],
  );

  const mobileTreeButton = (
    <Button
      aria-controls={WORKSPACE_TREE_ID}
      aria-expanded={workspaceTree.open}
      aria-label={t(m.openLibraryPages)}
      className="sm:hidden"
      onClick={() => workspaceTree.setOpen(true)}
      size="icon"
      title={t(m.libraryPages)}
      tone="ghost"
    >
      <Icon icon={SidebarLeftIcon} size={16} />
    </Button>
  );

  if (!page) {
    if (!refresh.refreshing && published)
      return <Navigate replace to={wikiDocumentPath(tenantId, published.id)} />;
    return (
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-app-surface">
        <header className="room-document-header border-b border-app-border/60">
          <div className="room-document-header-identity">
            {mobileTreeButton}
            <Link
              className="text-sm text-app-muted underline-offset-2 hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              to={wikiHomePath}
            >
              {t(m.backToWiki)}
            </Link>
          </div>
        </header>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-10 text-center">
          <p className="text-sm text-app-muted" role="status">
            {t(refresh.refreshing ? m.notWrittenYet : m.notPublished)}
          </p>
          <Link
            className={buttonClassName({
              size: "compact",
              tone: "secondary",
            })}
            to={wikiHomePath}
          >
            {t(m.backToWiki)}
          </Link>
        </div>
      </main>
    );
  }
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <main className="room-document-main flex min-h-0 min-w-0 flex-1 flex-col bg-app-surface">
        <header className="room-document-header">
          <div className="room-document-header-identity">
            {mobileTreeButton}
            <div className="room-document-header-file">
              <span className="truncate text-sm font-semibold text-app-ink">
                {page.name}
              </span>
              <span
                className="room-document-header-updated inline-flex items-center gap-1.5"
                title={t(m.notPublishedHint)}
              >
                <span aria-hidden="true" className="wiki-preview-dot" />
                {t(m.generating)}
              </span>
            </div>
          </div>
          <div className="room-document-header-actions">
            <Link
              className="text-xs text-app-muted underline-offset-2 hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              to={wikiHomePath}
            >
              {t(m.backToWiki)}
            </Link>
          </div>
        </header>
        <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto">
          <div className="room-document-layout room-document-layout--knowledge mx-auto min-h-full">
            <div className="room-document-content-lane mx-auto mb-6 pb-5">
              <h1 className="room-document-page-title">{page.name}</h1>
            </div>
            <div className="wiki-preview-body room-document-content-lane mx-auto">
              <ReadOnlyBlockNoteDocumentLoader
                ariaLabel={page.name}
                documentTitle={page.name}
                markdown={page.markdown}
                onRequestLintFix={onRequestLintFix}
                pageResource={path}
                presentation="knowledge"
                resolveLink={resolveLink}
              />
            </div>
            <WikiConnectionsPanel
              className="room-document-content-lane mx-auto"
              pageKey={key}
              tenantId={tenantId}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
