import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  FileAddIcon,
  FileImportIcon,
  Loading03Icon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import {
  DocumentActionsMenu,
  type RoomDocumentMenuActions,
} from "@/features/rooms/documents/room-document-actions-menu";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubDocument,
  TeamHubDocumentTreeSummary,
} from "@/features/teamhub/teamhub-types";
import {
  formatLocale,
  type Translate,
  type Translation,
} from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatDateTime, formatUpdatedAt } from "@/lib/date-format";
import { formatBytes } from "@/lib/format-bytes";

import { documentFileName } from "./document-display-name";
import {
  documentSourceKindLabel,
  documentSourceLabels,
} from "./document-source-label";
import {
  type LibraryFolder,
  type LibraryFolderRowActions,
  LibraryFolderRow,
} from "./library-folder-browser";
import type { LibrarySection } from "./library-sidebar";
import type { PendingDocumentUpload } from "./library-upload-queue";
import {
  DocumentRowsSkeleton,
  RecentCardsSkeleton,
} from "./library-loading-skeletons";
import { libraryMessages as m } from "./library.messages";
import { WorkspaceFileIcon } from "./workspace-file-icon";

const RAW_RUNTIME_ERROR_RE =
  /^(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|DOMException|AbortError)\b|cannot read propert|undefined is not an object|is not a function|failed to fetch|load failed|networkerror/i;

/**
 * Surfaces structured TeamHub errors while shielding users from raw JavaScript
 * runtime exception text such as `TypeError: Cannot read properties...`.
 */
export function formatLibraryLoadError(error: Error, fallback: string): string {
  if (error instanceof TeamHubError) {
    const message = error.message.trim();
    if (message && !RAW_RUNTIME_ERROR_RE.test(message)) {
      return message;
    }
  }
  return fallback;
}

/** Library rows come from the smart view (with access sources) or a folder's tree items. */
export type LibraryRowDocument = TeamHubDocumentTreeSummary &
  Partial<Pick<TeamHubDocument, "from">>;

/**
 * The most recently updated Documents as one row of cards above the tabs, so
 * the file a reader was just in is one click away.
 */
export function RecentDocumentCards({
  documents,
  error,
  onRetry,
  pending,
  tenantId,
  trailing,
}: {
  documents: TeamHubDocument[];
  error: Error | null;
  onRetry?: () => void;
  pending: boolean;
  tenantId: string;
  /** Cards after the opened Documents: the guides. */
  trailing?: ReactNode;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const queryClient = useContext(QueryClientContext);
  // The row is only mounted with its cards, so it is measured again whenever
  // it comes back after loading or an error.
  const shown = !pending && !error;
  const carousel = useCarouselEdges(shown ? documents.length : -1);
  // Nothing opened and nothing to follow: the row would only say so.
  if (!pending && !error && documents.length === 0 && !trailing) return null;
  const arrow = buttonClassName({ size: "icon" });
  return (
    <section aria-label={t(m.recent)} className="workspace-recent">
      <div className="workspace-recent-head">
        <h3 className="workspace-recent-title">{t(m.recent)}</h3>
        <div className="flex gap-2">
          <button
            aria-label={t(m.recentPrevious)}
            className={arrow}
            disabled={!shown || carousel.atStart}
            onClick={() => carousel.page(-1)}
            type="button"
          >
            <Icon icon={ArrowLeft01Icon} size={16} />
          </button>
          <button
            aria-label={t(m.recentNext)}
            className={arrow}
            disabled={!shown || carousel.atEnd}
            onClick={() => carousel.page(1)}
            type="button"
          >
            <Icon icon={ArrowRight01Icon} size={16} />
          </button>
        </div>
      </div>
      {pending ? (
        <RecentCardsSkeleton label={t(m.loadingDocuments)} />
      ) : error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-4 text-sm text-app-danger"
          role="alert"
        >
          <p>{formatLibraryLoadError(error, t(m.recentUnavailable))}</p>
          {onRetry || queryClient ? (
            <Button
              onClick={() => {
                if (onRetry) onRetry();
                else void queryClient?.invalidateQueries();
              }}
              size="compact"
              tone="secondary"
            >
              {t(m.retryUpload)}
            </Button>
          ) : null}
        </div>
      ) : (
        <div
          className="workspace-recent-cards"
          data-more={carousel.atEnd ? undefined : ""}
          ref={carousel.ref}
        >
          {documents.map((document) => {
            const fileName = documentFileName(document);
            return (
              <article className="workspace-recent-card" key={document.id}>
                <Link
                  aria-label={fileName}
                  className="workspace-recent-link"
                  to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(document.id)}`}
                >
                  <DocumentSketch document={document} fileName={fileName} />
                </Link>
              </article>
            );
          })}
          {trailing}
        </div>
      )}
    </section>
  );
}

/**
 * A Document's card picture: a sketch of a page with its type icon, its title
 * and a few lines, not its content, so no Document is read to draw it.
 */
function DocumentSketch({
  document,
  fileName,
}: {
  document: TeamHubDocument;
  fileName: string;
}) {
  return (
    <span aria-hidden="true" className="workspace-recent-frame">
      <span className="workspace-recent-sheet">
        <span className="workspace-recent-sheet-head">
          <WorkspaceFileIcon filename={fileName} />
          <span className="truncate">{document.title}</span>
        </span>
        {/* Two line patterns, picked by ID, so neighbors do not look cloned. */}
        <span
          className="workspace-recent-lines"
          data-kind={
            document.id.charCodeAt(document.id.length - 1) % 2 ? "list" : "text"
          }
        >
          <span />
          <span />
          <span />
          <span />
        </span>
      </span>
    </span>
  );
}

/**
 * Which ends of a horizontal row are in view, and paging by most of a view.
 * `contents` changes whenever the row is rebuilt, so it is measured again.
 */
function useCarouselEdges(contents: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ atEnd: true, atStart: true });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const atEnd =
        element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
      const atStart = element.scrollLeft <= 1;
      setEdges((edges) =>
        edges.atEnd === atEnd && edges.atStart === atStart
          ? edges
          : { atEnd, atStart },
      );
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [contents]);
  return {
    ...edges,
    page(direction: -1 | 1) {
      const element = ref.current;
      element?.scrollBy({
        behavior: navigationScrollBehavior(),
        left: direction * element.clientWidth * 0.8,
      });
    },
    ref,
  };
}

/**
 * Where a Document is visible. "No linked context" only says something when
 * some Document beside it does have a source, so a list where none do omits it.
 */
function validDocumentSources(from: LibraryRowDocument["from"]) {
  return Array.isArray(from)
    ? from.filter((source) => Boolean(source && typeof source === "object"))
    : [];
}

function documentContext(
  document: LibraryRowDocument,
  showUnlinked: boolean,
  t: Translate,
) {
  if (!Array.isArray(document.from)) return "";
  const sources = validDocumentSources(document.from);
  if (sources.length)
    return t(m.visibleIn, {
      // Room and Task names, listed as they are, and the Personal Wiki.
      places: documentSourceLabels(sources, t, (source) =>
        documentSourceKindLabel(source?.binding_kind, t),
      ).join(", "),
    });
  return showUnlinked ? t(m.noLinkedContext) : "";
}

function anyLinked(documents: readonly LibraryRowDocument[]) {
  return documents.some(
    (document) => validDocumentSources(document.from).length > 0,
  );
}

export interface LibraryEmptyActions {
  busy: boolean;
  onCreateDocument: () => void;
  onImportPick: () => void;
}

export function LibraryDocumentResults({
  activeView,
  documents,
  emptyActions,
  error,
  examples,
  folderActions,
  folderSizesById,
  folders,
  isFiltered = false,
  onClearFilters,
  onCopy,
  onQuickDelete,
  trailing,
  onOpenFolder,
  onRetry,
  onToggleFolderSelected,
  onToggleSelected,
  documentActions,
  pending,
  pendingUploads,
  section,
  selectedDocumentIds,
  selectedFolderIds,
  tenantId,
}: {
  activeView: { empty: string; label: string };
  documents: LibraryRowDocument[];
  emptyActions?: LibraryEmptyActions;
  error: Error | null;
  /** Shown in place of the empty message when there is nothing at all. */
  examples?: ReactNode;
  folderActions?: LibraryFolderRowActions;
  folderSizesById?: ReadonlyMap<string, number>;
  folders: readonly LibraryFolder[];
  isFiltered?: boolean;
  onClearFilters?: () => void;
  onCopy: (document: LibraryRowDocument) => void;
  onOpenFolder: (folderId: string) => void;
  onRetry?: () => void;
  onQuickDelete?: (document: TeamHubDocumentTreeSummary) => void;
  onToggleFolderSelected?: (folderId: string, shiftKey: boolean) => void;
  onToggleSelected?: (documentId: string, shiftKey: boolean) => void;
  documentActions: (
    document: TeamHubDocumentTreeSummary,
  ) => RoomDocumentMenuActions;
  pending: boolean;
  pendingUploads: readonly PendingDocumentUpload[];
  section: LibrarySection;
  selectedDocumentIds?: ReadonlySet<string>;
  selectedFolderIds?: ReadonlySet<string>;
  tenantId: string;
  /** Rows after the listing, kept below every Document. */
  trailing?: ReactNode;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const queryClient = useContext(QueryClientContext);
  if (pending) {
    return <DocumentRowsSkeleton label={t(m.loadingDocuments)} />;
  }
  if (error) {
    return (
      <div
        className="flex flex-col items-center justify-center gap-3 py-16 text-center text-sm text-app-danger"
        role="alert"
      >
        <p>{formatLibraryLoadError(error, t(m.listUnavailable))}</p>
        {onRetry || queryClient ? (
          <Button
            onClick={() => {
              if (onRetry) onRetry();
              else void queryClient?.invalidateQueries();
            }}
            size="compact"
            tone="secondary"
          >
            {t(m.retryUpload)}
          </Button>
        ) : null}
      </div>
    );
  }
  const showUnlinked = anyLinked(documents);
  // Every page in My pages is the reader's own, so the owner says nothing;
  // its row says when it was last edited in place of the owner and time.
  const own = section === "my-documents";
  if (
    documents.length === 0 &&
    folders.length === 0 &&
    pendingUploads.length === 0
  ) {
    if (isFiltered) {
      return (
        <div className="flex flex-col items-center justify-center gap-3 border-y border-app-border py-16 text-center">
          <p className="text-sm text-app-muted">{t(m.noMatchingDocuments)}</p>
          {onClearFilters ? (
            <Button onClick={onClearFilters} size="default" tone="secondary">
              {t(m.clearFilters)}
            </Button>
          ) : null}
        </div>
      );
    }
    return (
      examples ?? (
        <div className="mt-4 flex flex-col items-center justify-center gap-4 rounded-xl border border-border bg-muted/25 px-6 py-12 text-center">
          <p className="text-sm text-app-muted">{activeView.empty}</p>
          {emptyActions ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                disabled={emptyActions.busy}
                onClick={emptyActions.onCreateDocument}
                size="default"
                tone="primary"
              >
                <Icon icon={FileAddIcon} size={14} />
                {t(m.newFile)}
              </Button>
              <Button
                disabled={emptyActions.busy}
                onClick={emptyActions.onImportPick}
                size="default"
                tone="secondary"
              >
                <Icon icon={FileImportIcon} size={14} />
                {t(m.importFile)}
              </Button>
            </div>
          ) : null}
        </div>
      )
    );
  }
  return (
    <div
      aria-label={t(m.viewDocuments, { view: activeView.label })}
      className="workspace-file-list"
    >
      {folders.map((folder) => (
        <LibraryFolderRow
          actions={folderActions}
          editedInline={own}
          folder={folder}
          folderSizeBytes={folderSizesById?.get(folder.id)}
          hasSelectionColumn={Boolean(onToggleSelected)}
          key={folder.id}
          onOpen={onOpenFolder}
          onToggleSelected={onToggleFolderSelected}
          selected={selectedFolderIds?.has(folder.id) ?? false}
        />
      ))}
      {pendingUploads.map((upload) => (
        <div
          aria-label={t(
            upload.status === "uploading" ? m.uploadUploading : m.uploadQueued,
            { filename: upload.filename },
          )}
          className="workspace-file-row text-app-muted"
          key={upload.id}
          role="status"
        >
          <span className="workspace-file-name">
            {upload.status === "uploading" ? (
              <Icon
                icon={Loading03Icon}
                className="shrink-0 motion-safe:animate-spin"
                size={16}
              />
            ) : (
              <WorkspaceFileIcon filename={upload.filename} />
            )}
            <strong className="truncate">{upload.filename}</strong>
          </span>
          {upload.status === "uploading" ? (
            <span aria-hidden="true" className="text-xs tabular-nums">
              {Math.round(upload.progress * 100)}%
            </span>
          ) : null}
        </div>
      ))}
      {documents.map((document) => {
        const sizeLabel =
          typeof document.size_bytes === "number" && document.size_bytes > 0
            ? formatBytes(document.size_bytes)
            : null;
        const ownedSubtitle = sizeLabel
          ? `${sizeLabel} · ${t(m.lastEdited, {
              time: formatUpdatedAt(
                document.updated_at,
                undefined,
                translation,
              ),
            })}`
          : t(m.lastEdited, {
              time: formatUpdatedAt(
                document.updated_at,
                undefined,
                translation,
              ),
            });
        return (
          <DocumentRow
            context={
              own ? ownedSubtitle : documentContext(document, showUnlinked, t)
            }
            editedInline={own}
            document={document}
            key={document.id}
            actions={documentActions(document)}
            onCopyToMyDocuments={
              section === "shared-with-me" &&
              Boolean(document.capabilities?.duplicate)
                ? () => onCopy(document)
                : undefined
            }
            onQuickDelete={onQuickDelete}
            onToggleSelected={onToggleSelected}
            selected={selectedDocumentIds?.has(document.id) ?? false}
            tenantId={tenantId}
          />
        );
      })}
      {trailing}
    </div>
  );
}

/** The full date and time behind a relative label, shown on hover. */
function exactTime(iso: string, translation: Translation) {
  return Number.isFinite(Date.parse(iso))
    ? formatDateTime(iso, undefined, formatLocale(translation.language))
    : undefined;
}

function DocumentRow({
  context,
  document,
  editedInline,
  actions,
  onCopyToMyDocuments,
  onQuickDelete,
  onToggleSelected,
  selected,
  tenantId,
}: {
  context: string;
  editedInline: boolean;
  document: LibraryRowDocument;
  actions: RoomDocumentMenuActions;
  onCopyToMyDocuments?: () => void;
  onQuickDelete?: (document: TeamHubDocumentTreeSummary) => void;
  onToggleSelected?: (documentId: string, shiftKey: boolean) => void;
  selected: boolean;
  tenantId: string;
}) {
  const t = useT();
  const shiftRef = useRef(false);
  const fileName = documentFileName(document);
  return (
    <div className="workspace-file-row">
      {onToggleSelected ? (
        <div className="flex min-w-0 items-center gap-3">
          <input
            aria-label={t(m.selectFile, { fileName })}
            checked={selected}
            className="size-4 shrink-0 accent-primary"
            onChange={() => onToggleSelected(document.id, shiftRef.current)}
            onClick={(event) => {
              shiftRef.current = event.shiftKey;
            }}
            type="checkbox"
          />
          <Link
            aria-label={fileName}
            className="workspace-file-name min-w-0 flex-1"
            to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(document.id)}`}
          >
            <WorkspaceFileIcon filename={fileName} />
            <span className="min-w-0">
              <strong>{fileName}</strong>
              {context ? (
                <span className="workspace-file-context">{context}</span>
              ) : null}
            </span>
          </Link>
        </div>
      ) : (
        <Link
          aria-label={fileName}
          className="workspace-file-name"
          to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(document.id)}`}
        >
          <WorkspaceFileIcon filename={fileName} />
          <span className="min-w-0">
            <strong>{fileName}</strong>
            {context ? (
              <span className="workspace-file-context">{context}</span>
            ) : null}
          </span>
        </Link>
      )}
      {editedInline ? null : <WorkspaceFileMetadata document={document} />}
      <div className="workspace-file-row-actions">
        {actions.canDelete && onQuickDelete ? (
          <button
            aria-label={t(m.quickDeleteFile, { name: fileName })}
            className="workspace-file-action workspace-file-quick-delete size-9! sm:size-8!"
            data-voice-risk="never"
            disabled={actions.busy}
            onClick={() => onQuickDelete(document)}
            title={t(m.moveToTrash)}
            type="button"
          >
            <Icon icon={Delete02Icon} size={14} />
          </button>
        ) : null}
        <DocumentActionsMenu
          actions={{ ...actions, onCopyToMyDocuments }}
          buttonClassName="workspace-file-action size-9! sm:size-8!"
          label={t(m.actionsFor, { name: document.title })}
        />
      </div>
    </div>
  );
}

function WorkspaceFileMetadata({
  document,
}: {
  document: TeamHubDocumentTreeSummary;
}) {
  const translation = useTranslation();
  const owner = document.owner;
  const sizeLabel =
    typeof document.size_bytes === "number" && document.size_bytes > 0
      ? formatBytes(document.size_bytes)
      : "";
  return (
    <div className="workspace-file-metadata">
      {owner ? (
        <span
          className="workspace-file-owner"
          data-kind={owner.kind}
          title={owner.display_name}
        >
          <ActorAvatar
            actorId={owner.id}
            kind={owner.kind}
            name={owner.display_name}
            size="micro"
          />
          <span>{owner.display_name}</span>
        </span>
      ) : (
        <span aria-hidden="true" />
      )}
      <span className="workspace-file-size">{sizeLabel}</span>
      <time
        className="tabular-nums"
        dateTime={document.updated_at}
        title={exactTime(document.updated_at, translation)}
      >
        {formatUpdatedAt(document.updated_at, undefined, translation)}
      </time>
    </div>
  );
}
