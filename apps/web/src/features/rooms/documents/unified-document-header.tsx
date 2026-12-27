import {
  Clock04Icon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  ArrowDown01Icon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
  SidebarLeftIcon,
  TableOfContentsIcon,
  Tick02Icon,
  ViewIcon,
  Mail01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Link, useNavigate } from "react-router";

import { extractRenderedDocumentHeadings } from "@/components/document-headings";
import {
  ActionMenu,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import {
  documentFileName,
  documentLogicalTitle,
} from "@/features/library/document-display-name";
import {
  canRenameDocument,
  useDocumentRename,
} from "@/features/library/use-document-rename";
import { documentSourceLabel } from "@/features/library/document-source-label";
import { WORKSPACE_TREE_ID } from "@/features/library/workspace-tree";
import { markMomentPath } from "./mark-moment";
import { writeDocumentLinkClipboard } from "@/features/rooms/files/document-clipboard-link";
import { documentDetailPath } from "@/features/rooms/files/document-detail-routes";
import { libraryMessages } from "@/features/library/library.messages";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocument,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import { WikiCopyLink } from "@/features/wiki/wiki-copy-link";
import { WikiLivingActions } from "@/features/wiki/wiki-living-actions";
import { WikiPageActionsMenu } from "@/features/wiki/wiki-page-actions-menu";
import { WikiSendToRoom } from "@/features/wiki/wiki-send-to-room";
import { commonMessages } from "@/i18n/common.messages";
import { translate, type Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { roomMembersQueryOptions } from "../room-queries";

import type { RoomDocumentCollaborationSession } from "./room-document-collaboration";
import { RoomDocumentPresence } from "./room-document-presence";
import { collaborationColor } from "./room-document-presence-model";
import { DocumentActionsMenu } from "./room-document-actions-menu";
import { RoomDocumentShareAction } from "./room-document-share-action";
import type { UnifiedDocumentPageModel } from "./use-unified-document-page-model";
import { useDocumentCommentsClose } from "./document-comment-draft-guard";
import { MailCanvasStatus } from "./canvas/canvas-mail-status";
import { documentPageMessages as m } from "./document-page.messages";
import { isMailCanvasTarget } from "./canvas/canvas-targets";
import { RoomDocumentSaveIndicator } from "./unified-document-body";

const LINK_COPIED_MS = 1200;

function useIsCompactDocumentHeader(): boolean {
  const [compact, setCompact] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(max-width: 639.98px)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const media = window.matchMedia("(max-width: 639.98px)");
    const sync = () => setCompact(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  return compact;
}

interface UnifiedDocumentPageHeaderProps {
  /** Only the save status and actions, for the top-right bar above a page
      whose title already names the Document. */
  byline?: boolean;
  documentContentRef: MutableRefObject<HTMLDivElement | null>;
  isWikiPage: boolean;
  model: UnifiedDocumentPageModel;
}

/** Wires the page model's actions and presence into the Document header. */
export function UnifiedDocumentPageHeader({
  byline = false,
  documentContentRef,
  isWikiPage,
  model,
}: UnifiedDocumentPageHeaderProps) {
  const requestCommentsClose = useDocumentCommentsClose();
  const [linkCopy, setLinkCopy] = useState<{
    documentId: string;
    state: "copied" | "failed";
  }>();
  const linkCopyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(linkCopyTimerRef.current), []);
  const {
    actor,
    sidebar,
    client,
    commentsOpen,
    document,
    documentId,
    duplicateDocument,
    duplicatePending,
    exportDocument,
    exportPending,
    canvasSent,
    isEditing,
    isSharedDocument,
    roomId,
    session,
    sharedTree,
    setCommentsOpen,
    setHeadings,
    setHistoryOpen,
    setIsEditing,
    setTocOpen,
    setTrashConfirmOpen,
    setTreeOpen,
    tenantId,
    tocOpen,
    tree,
    treeOpen,
  } = model;
  const linkCopyState =
    linkCopy?.documentId === documentId ? linkCopy.state : undefined;
  return (
    <UnifiedDocumentHeader
      byline={byline}
      sidebar={sidebar}
      commentsOpen={commentsOpen}
      document={document}
      isWikiPage={isWikiPage}
      duplicatePending={duplicatePending}
      exportPending={exportPending}
      canvasSent={canvasSent}
      mailCanvas={isMailCanvasTarget(model.canvasTarget)}
      isEditing={isEditing}
      linkCopyState={linkCopyState}
      onComments={() => {
        if (commentsOpen) requestCommentsClose(() => setCommentsOpen(false));
        else setCommentsOpen(true);
      }}
      onCopyLink={() => {
        window.clearTimeout(linkCopyTimerRef.current);
        setLinkCopy(undefined);
        void writeDocumentLinkClipboard({
          documentId,
          tenantId,
          title: document
            ? documentLogicalTitle(document)
            : translate(m.document),
          url: new URL(
            documentDetailPath({ documentId, tenantId }),
            window.location.origin,
          ).toString(),
        })
          .then(() => {
            setLinkCopy({ documentId, state: "copied" });
            linkCopyTimerRef.current = window.setTimeout(
              () => setLinkCopy(undefined),
              LINK_COPIED_MS,
            );
          })
          .catch(() => setLinkCopy({ documentId, state: "failed" }));
      }}
      onDelete={() => setTrashConfirmOpen(true)}
      onDuplicate={() => void duplicateDocument()}
      onEditingChange={setIsEditing}
      onExport={() => void exportDocument()}
      onHistory={() => setHistoryOpen(true)}
      onOpenTree={() => setTreeOpen(!treeOpen)}
      onToc={() =>
        setTocOpen((value) => {
          const next = !value;
          if (next) {
            setHeadings(
              extractRenderedDocumentHeadings(documentContentRef.current),
            );
          }
          return next;
        })
      }
      presence={
        actor && session ? (
          roomId ? (
            <RoomDocumentRoomPresence
              actorDisplayName={actor.display_name}
              actorId={actor.id}
              client={client}
              roomId={roomId}
              session={session}
              showSelf
              tenantId={tenantId}
            />
          ) : (
            <RoomDocumentPresence
              awareness={session.awareness}
              currentActor={{
                color: collaborationColor(actor.id),
                displayName: actor.display_name,
                id: actor.id,
              }}
              members={undefined}
              showSelf
            />
          )
        ) : null
      }
      session={session}
      sharedDocument={isSharedDocument}
      sharedTreeItems={sharedTree.data?.items ?? []}
      tocOpen={tocOpen}
      treeItems={tree.data?.items ?? []}
      treeOpen={treeOpen}
      tenantId={tenantId}
    />
  );
}

function UnifiedDocumentHeader({
  byline,
  sidebar,
  commentsOpen,
  document,
  isWikiPage,
  duplicatePending,
  exportPending,
  canvasSent,
  mailCanvas,
  isEditing,
  linkCopyState,
  onComments,
  onCopyLink,
  onDelete,
  onDuplicate,
  onEditingChange,
  onExport,
  onHistory,
  onOpenTree,
  onToc,
  presence,
  session,
  sharedDocument,
  sharedTreeItems,
  tocOpen,
  treeItems,
  treeOpen,
  tenantId,
}: {
  byline: boolean;
  sidebar: boolean;
  commentsOpen: boolean;
  document: TeamHubDocument | undefined;
  isWikiPage: boolean;
  duplicatePending: boolean;
  exportPending: boolean;
  canvasSent: boolean;
  mailCanvas: boolean;
  isEditing: boolean;
  linkCopyState?: "copied" | "failed";
  onComments: () => void;
  onCopyLink: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onEditingChange: (editing: boolean) => void;
  onExport: () => void;
  onHistory: () => void;
  onOpenTree: () => void;
  onToc: () => void;
  presence?: ReactNode;
  session: RoomDocumentCollaborationSession | null;
  sharedDocument: boolean;
  sharedTreeItems: TeamHubDocumentPlacementNode[];
  tocOpen: boolean;
  treeItems: TeamHubDocumentPlacementNode[];
  treeOpen: boolean;
  tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const isCompactHeader = useIsCompactDocumentHeader();
  const rename = useDocumentRename(tenantId);
  const [wikiTimelineOpen, setWikiTimelineOpen] = useState(false);
  const compactMobileNonWiki =
    isCompactHeader && !isWikiPage && !sidebar && !mailCanvas;
  const wikiPageKey = Array.isArray(document?.from)
    ? document.from.find(
        (source) => source?.binding_kind === "wiki_page" && source.page_key,
      )?.page_key
    : undefined;
  const canShowCommentsButton =
    !sidebar &&
    !isWikiPage &&
    document?.status === "active" &&
    document.capabilities.read &&
    document.capabilities.comment;
  const canShowTocButton = !sidebar && !mailCanvas;
  const canMarkMoment = Boolean(
    document &&
    !isWikiPage &&
    document.status === "active" &&
    document.format === "blocknote" &&
    document.representation_format !== "html" &&
    document.can_edit_native_content &&
    document.capabilities.write &&
    document.draft_capability === "write",
  );
  const compactActionsMenu =
    compactMobileNonWiki && document ? (
      <ActionMenu
        buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        label={t(m.moreActions)}
        menuClassName="app-popover-card fixed z-[100] w-[256px] p-1"
        sections={((): MenuSection[] => {
          const busy = duplicatePending || exportPending;
          const viewItems: ActionMenuItem[] = [
            ...(canShowCommentsButton
              ? [
                  {
                    icon: <Icon icon={Comment01Icon} size={14} />,
                    id: "doc-mobile-comments",
                    label: t(m.comments),
                    onSelect: onComments,
                  },
                ]
              : []),
            ...(canShowTocButton
              ? [
                  {
                    icon: <Icon icon={TableOfContentsIcon} size={14} />,
                    id: "doc-mobile-toc",
                    label: t(commonMessages.tableOfContents),
                    onSelect: onToc,
                  },
                ]
              : []),
            ...(canMarkMoment
              ? [
                  {
                    icon: <Icon icon={Clock04Icon} size={14} />,
                    id: "doc-mobile-mark-moment",
                    label: t(m.markMomentTitle),
                    onSelect: () => {
                      void navigate(markMomentPath(tenantId, document.id));
                    },
                  },
                ]
              : []),
          ];
          const primaryItems: ActionMenuItem[] = [
            {
              disabled: busy,
              icon: <Icon icon={Copy01Icon} size={14} />,
              id: "doc-copy-link",
              label: t(libraryMessages.copyLink),
              onSelect: onCopyLink,
            },
            {
              disabled: busy || !canRenameDocument(document),
              icon: <Icon icon={PencilEdit01Icon} size={14} />,
              id: "doc-rename",
              label: t(libraryMessages.rename),
              onSelect: () => {
                if (document.can_edit_native_content) {
                  onEditingChange(true);
                }
                rename.beginRename(document);
              },
            },
            {
              disabled: busy || !document.capabilities?.export,
              icon: <Icon icon={Download04Icon} size={14} />,
              id: "doc-download",
              label: t(libraryMessages.download),
              onSelect: onExport,
            },
          ];
          const historyItems: ActionMenuItem[] = [
            {
              description: t(libraryMessages.duplicateDescription),
              disabled: busy || !document.capabilities?.duplicate,
              icon: <Icon icon={Copy01Icon} size={14} />,
              id: "doc-duplicate",
              label: t(libraryMessages.duplicate),
              onSelect: onDuplicate,
            },
            {
              disabled: busy,
              icon: <Icon icon={Clock04Icon} size={14} />,
              id: "doc-page-history",
              label: t(m.pageHistory),
              onSelect: onHistory,
            },
          ];
          const dangerItems: ActionMenuItem[] = [
            {
              danger: true,
              disabled: busy || !document.capabilities?.delete,
              icon: <Icon icon={Delete02Icon} size={14} />,
              id: "doc-delete",
              label: t(commonMessages.delete),
              onSelect: onDelete,
              voiceRisk: "never" as const,
            },
          ];
          return [
            ...(viewItems.length > 0 ? [{ items: viewItems }] : []),
            { items: primaryItems },
            { items: historyItems },
            { danger: true, items: dangerItems },
          ];
        })()}
        trigger={
          duplicatePending || exportPending ? (
            <Spinner size={16} />
          ) : (
            <Icon icon={MoreHorizontalIcon} />
          )
        }
      />
    ) : null;
  const actionsMenu =
    document && !isWikiPage ? (
      <DocumentActionsMenu
        actions={{
          busy: duplicatePending || exportPending,
          canRename: canRenameDocument(document),
          onRename: () => {
            if (document.can_edit_native_content) {
              onEditingChange(true);
            }
            rename.beginRename(document);
          },
          canDelete: Boolean(document.capabilities?.delete),
          canDuplicate: Boolean(document.capabilities?.duplicate),
          canExport: Boolean(document.capabilities?.export),
          canUseVersion: true,
          onCopyLink,
          onDelete,
          onDuplicate,
          onExport,
          onShowHistory: onHistory,
        }}
      />
    ) : null;
  const shareAction =
    document && !isWikiPage && Boolean(document.capabilities?.read) ? (
      <RoomDocumentShareAction document={document} tenantId={tenantId} />
    ) : null;
  const markMomentLink =
    canMarkMoment && document && !compactMobileNonWiki ? (
      <Link
        className="shrink-0 text-xs text-app-muted underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        to={markMomentPath(tenantId, document.id)}
      >
        {t(m.markMomentTitle)}
      </Link>
    ) : null;
  const treeButton = !sidebar ? (
    <>
      <Button
        aria-controls={WORKSPACE_TREE_ID}
        aria-expanded={treeOpen}
        aria-label={t(m.openLibraryPages)}
        className="sm:hidden"
        onClick={onOpenTree}
        size="icon"
        title={t(m.libraryPages)}
        tone="ghost"
      >
        <Icon icon={SidebarLeftIcon} />
      </Button>
    </>
  ) : null;
  const actions = (
    <>
      {mailCanvas && session ? (
        <span className="mr-2 text-xs text-app-muted">
          <MailCanvasStatus
            isEditing={isEditing}
            sent={canvasSent}
            session={session}
          />
        </span>
      ) : !isWikiPage ? (
        <>
          {!byline &&
          session &&
          document?.format === "blocknote" &&
          document.representation_format !== "html" ? (
            <RoomDocumentSaveIndicator
              alwaysVisible
              isEditing={isEditing}
              session={session}
            />
          ) : null}
          {presence}
          {linkCopyState === "copied" ? (
            <span
              aria-label={t(m.copyLinkStatus)}
              className="text-xs leading-4 text-app-muted"
              role="status"
            >
              {t(commonMessages.copied)}
            </span>
          ) : linkCopyState === "failed" ? (
            <span
              aria-label={t(m.copyLinkStatus)}
              className="text-xs leading-4 text-app-danger"
              role="alert"
            >
              {t(m.copyFailed)}
            </span>
          ) : null}
        </>
      ) : null}

      {!compactMobileNonWiki && canShowCommentsButton ? (
        <Button
          aria-label={t(m.comments)}
          aria-pressed={commentsOpen}
          onClick={onComments}
          size="icon"
          title={t(m.comments)}
          tone="ghost"
        >
          <Icon icon={Comment01Icon} />
        </Button>
      ) : null}
      {!compactMobileNonWiki && canShowTocButton ? (
        <Button
          aria-label={t(commonMessages.tableOfContents)}
          aria-pressed={tocOpen}
          onClick={onToc}
          size="icon"
          title={t(commonMessages.tableOfContents)}
          tone="ghost"
        >
          <Icon icon={TableOfContentsIcon} />
        </Button>
      ) : null}
      {/* A Wiki page stays read-only: Living Actions, Copy link, and Send to
          Room stand beside the overflow menu so the action row stays compact. */}
      {isWikiPage && document?.capabilities.read ? (
        <WikiLivingActions
          canRestore={
            document.status === "active" &&
            document.can_rollback_wiki_version === true
          }
          documentId={document.id}
          onTimelineOpenExternalChange={setWikiTimelineOpen}
          pageKey={wikiPageKey}
          tenantId={tenantId}
          timelineOpenExternal={wikiTimelineOpen}
          title={documentLogicalTitle(document)}
          updatedAt={document.updated_at}
        />
      ) : null}
      {isWikiPage && document ? (
        <WikiCopyLink documentId={document.id} tenantId={tenantId} />
      ) : null}
      {isWikiPage && document?.capabilities.export ? (
        <WikiSendToRoom
          documentId={document.id}
          tenantId={tenantId}
          title={documentLogicalTitle(document)}
          updatedAt={document.updated_at}
        />
      ) : null}
      {isWikiPage && document?.capabilities.export ? (
        <WikiPageActionsMenu
          documentId={document.id}
          exportPending={exportPending}
          onExport={onExport}
          onOpenEvolutionTimeline={() => setWikiTimelineOpen(true)}
          sourceRevision={document.updated_at}
          tenantId={tenantId}
          title={documentLogicalTitle(document)}
        />
      ) : null}
      {shareAction}
      {!sidebar ? (compactActionsMenu ?? actionsMenu) : null}
      {!mailCanvas &&
      !isWikiPage &&
      session &&
      document?.format === "blocknote" &&
      document.representation_format !== "html" ? (
        <RoomDocumentActions
          canEdit={
            document.status === "active" &&
            document.capabilities.write &&
            document.can_edit_native_content &&
            !canvasSent
          }
          isEditing={isEditing}
          onEditingChange={onEditingChange}
          session={session}
        />
      ) : null}
      {sidebar ? actionsMenu : null}
    </>
  );
  const breadcrumb =
    !sidebar && document ? (
      <div className="sr-only">
        <UnifiedDocumentBreadcrumb
          alwaysVisible
          document={document}
          items={treeItems}
          sharedDocument={sharedDocument}
          sharedItems={sharedTreeItems}
          tenantId={tenantId}
        />
      </div>
    ) : null;
  if (byline) {
    return (
      <div className="room-document-header-actions">
        {breadcrumb}
        {treeButton}
        {markMomentLink}
        {session ? (
          <RoomDocumentSaveIndicator isEditing={isEditing} session={session} />
        ) : null}
        {actions}
        {rename.dialog}
      </div>
    );
  }
  return (
    <header
      className={
        compactMobileNonWiki
          ? "room-document-header flex-nowrap gap-2"
          : "room-document-header"
      }
      data-compact-mobile={compactMobileNonWiki ? "true" : undefined}
      data-mail-canvas={mailCanvas || undefined}
      style={compactMobileNonWiki ? { flexWrap: "nowrap" } : undefined}
    >
      <div
        className="room-document-header-identity"
        style={compactMobileNonWiki ? { flexBasis: "auto" } : undefined}
      >
        {treeButton}
        {mailCanvas ? (
          <span className="flex items-center gap-2 text-sm font-medium text-app-ink">
            <Icon icon={Mail01Icon} size={16} />
            {t(m.mail)}
          </span>
        ) : document ? (
          <div className="room-document-header-file">
            <span className="truncate text-sm font-semibold text-app-ink">
              {documentFileName(document)}
            </span>
            {markMomentLink}
          </div>
        ) : null}
        {breadcrumb ?? (
          <span className="truncate text-sm font-semibold text-app-ink">
            {sidebar ? "" : t(m.document)}
          </span>
        )}
      </div>
      <div
        className="room-document-header-actions"
        style={
          compactMobileNonWiki
            ? { flexBasis: "auto", flexWrap: "nowrap" }
            : undefined
        }
      >
        {actions}
      </div>
      {rename.dialog}
    </header>
  );
}

function UnifiedDocumentBreadcrumb({
  alwaysVisible = false,
  document,
  items,
  sharedDocument,
  sharedItems,
  tenantId,
}: {
  alwaysVisible?: boolean;
  document: TeamHubDocument;
  items: TeamHubDocumentPlacementNode[];
  sharedDocument: boolean;
  sharedItems: TeamHubDocumentPlacementNode[];
  tenantId: string;
}) {
  const t = useT();
  const personalPlacement = items.find(
    (item) => item.node_kind === "document" && item.document_id === document.id,
  );
  const sharedPlacement = sharedItems.find(
    (item) => item.node_kind === "document" && item.document_id === document.id,
  );
  const placement = personalPlacement ?? sharedPlacement;
  const placementItems = personalPlacement ? items : sharedItems;
  const isSharedPath =
    !personalPlacement && (Boolean(sharedPlacement) || sharedDocument);
  const libraryBase = `/t/${encodeURIComponent(tenantId)}/library`;
  const rootTo = isSharedPath ? `${libraryBase}?tab=shared` : libraryBase;
  const folders = new Map(
    placementItems
      .filter(
        (
          item,
        ): item is Extract<
          TeamHubDocumentPlacementNode,
          { node_kind: "folder" }
        > => item.node_kind === "folder",
      )
      .map((folder) => [folder.id, folder]),
  );
  const ancestors: Array<{ id: string; name: string; to: string }> = [];
  let parentId = placement?.parent_id;
  while (parentId !== undefined) {
    const folder = folders.get(parentId);
    if (folder === undefined) break;
    ancestors.unshift({
      id: folder.id,
      name: folder.name,
      to: isSharedPath
        ? `${libraryBase}?tab=shared&folder=${encodeURIComponent(folder.id)}`
        : `${libraryBase}?folder=${encodeURIComponent(folder.id)}`,
    });
    parentId = folder.parent_id;
  }
  const context = Array.isArray(document.from)
    ? document.from.find((source) =>
        Boolean(source && typeof source === "object"),
      )
    : undefined;
  const contextLabel =
    (context && documentSourceLabel(context, t)) ??
    documentContextLabel(context?.binding_kind, t);
  return (
    <DocumentBreadcrumb
      alwaysVisible={alwaysVisible}
      ancestors={ancestors}
      currentName={documentFileName(document)}
      rootLabel={
        personalPlacement
          ? t(libraryMessages.ownedByMe)
          : sharedDocument
            ? t(libraryMessages.sharedWithMe)
            : placement === undefined
              ? contextLabel
              : t(libraryMessages.ownedByMe)
      }
      rootTo={rootTo}
    />
  );
}

function documentContextLabel(
  bindingKind: TeamHubDocument["from"][number]["binding_kind"] | undefined,
  t: Translate,
) {
  return bindingKind === "room"
    ? t(m.contextRoom)
    : bindingKind === "task"
      ? t(m.contextWorkItem)
      : t(m.contextDocuments);
}

function DocumentBreadcrumb<
  T extends { id: string; name: string; to: string },
>({
  alwaysVisible = false,
  ancestors,
  currentName,
  rootLabel,
  rootTo,
}: {
  alwaysVisible?: boolean;
  ancestors: T[];
  currentName: string;
  rootLabel: string;
  rootTo: string;
}) {
  const t = useT();
  const visible = ancestors.length > 2 ? ancestors.slice(-2) : ancestors;
  const items: Array<{ key: string; label: string; to?: string }> = [
    { key: "root", label: rootLabel, to: rootTo },
    ...visible.map((folder) => ({
      key: folder.id,
      label: folder.name,
      to: folder.to,
    })),
    { key: "current", label: currentName },
  ];

  return (
    <nav
      aria-label={t(m.breadcrumb)}
      className={
        alwaysVisible
          ? "flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-sm text-app-muted"
          : "hidden min-w-0 flex-1 items-center gap-1 overflow-hidden text-sm text-app-muted sm:flex"
      }
    >
      {items.map((item, index) => (
        <span className="flex min-w-0 items-center gap-1" key={item.key}>
          {index > 0 ? <span aria-hidden="true">›</span> : null}
          {item.to ? (
            <Link
              className="max-w-32 truncate rounded-sm underline-offset-2 transition-colors hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              title={item.label}
              to={item.to}
            >
              {item.label}
            </Link>
          ) : (
            <span
              aria-current="page"
              className="truncate font-semibold text-app-ink"
              title={item.label}
            >
              {item.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}

function RoomDocumentRoomPresence({
  actorDisplayName,
  actorId,
  client,
  roomId,
  session,
  showSelf = false,
  tenantId,
}: {
  actorDisplayName: string;
  actorId: string;
  client: TeamHubClient;
  roomId: string;
  session: RoomDocumentCollaborationSession;
  showSelf?: boolean;
  tenantId: string;
}) {
  const members = useQuery(roomMembersQueryOptions(client, tenantId, roomId));

  return (
    <RoomDocumentPresence
      awareness={session.awareness}
      currentActor={{
        color: collaborationColor(actorId),
        displayName: actorDisplayName,
        id: actorId,
      }}
      members={members.data?.items}
      showSelf={showSelf}
    />
  );
}

function RoomDocumentActions({
  canEdit,
  isEditing,
  onEditingChange,
  session,
}: {
  canEdit: boolean;
  isEditing: boolean;
  onEditingChange: (editing: boolean) => void;
  session: RoomDocumentCollaborationSession;
}) {
  const t = useT();
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );

  return (
    <ActionMenu
      buttonClassName="room-document-mode-trigger"
      initialFocusIndex={isEditing ? 0 : 1}
      itemClassName="flex min-h-9 w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm outline-none hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-45"
      label={t(m.documentMode)}
      menuClassName="app-popover-card fixed z-[100] w-[128px] p-1"
      placement="bottom-start"
      items={[
        {
          label: t(commonMessages.edit),
          icon: isEditing ? (
            <span
              aria-label={t(m.currentMode)}
              className="inline-flex"
              role="img"
            >
              <Icon icon={Tick02Icon} size={14} />
            </span>
          ) : (
            <Icon icon={PencilEdit01Icon} size={14} />
          ),
          disabled: !canEdit || !save.canEdit,
          onSelect: () => onEditingChange(true),
        },
        {
          label: t(m.read),
          icon: !isEditing ? (
            <span
              aria-label={t(m.currentMode)}
              className="inline-flex"
              role="img"
            >
              <Icon icon={Tick02Icon} size={14} />
            </span>
          ) : (
            <Icon icon={ViewIcon} size={14} />
          ),
          onSelect: () => onEditingChange(false),
        },
      ]}
      trigger={
        <>
          <span>{isEditing ? t(commonMessages.edit) : t(m.read)}</span>
          <Icon icon={ArrowDown01Icon} size={14} />
        </>
      }
    />
  );
}
