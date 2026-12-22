import {
  Alert02Icon,
  CloudOffIcon,
  Download04Icon,
} from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Link } from "react-router";
import type * as Y from "yjs";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { documentLogicalTitle } from "@/features/library/document-display-name";
import { useDirtyDocumentIds } from "@/features/library/markdown-preview-editor-lingerx/dirty-guard-registry";
import { markdownPreviewGuardMessages } from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-guard.messages";
import { myDocumentTreeQueryKey } from "@/features/library/library-queries";
import { WikiCarriedSentence } from "@/features/wiki/wiki-carried-voice";
import { WikiConnectionsPanel } from "@/features/wiki/wiki-connections-panel";
import { SourceImpact } from "@/features/local-vaults/impact/entry";
import { WikiCurationPanel } from "@/features/wiki/wiki-curation-panel";
import { WikiNamedSentence } from "@/features/wiki/wiki-named-voice";
import { useWikiLintFixRequest } from "@/features/wiki/use-wiki-lint-fix";
import { wikiPageKey, wikiPagePath } from "@/features/wiki/wiki-display-state";
import type { useWikiDocumentLinks } from "@/features/wiki/wiki-document-links";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { documentQueryKey } from "../room-queries";

import { documentPageMessages as m } from "./document-page.messages";
import { DocumentVersionPreview } from "./document-version-preview";
import { EditableDocumentTitle } from "./editable-document-title";
import { RoomDocumentBlockNoteEditor } from "./room-document-blocknote-editor-loader";
import type {
  RoomDocumentEditor,
  RoomDocumentHeading,
} from "./room-document-blocknote-editor";
import type { RoomDocumentCollaborationSession } from "./room-document-collaboration";
import { hasUnsavedRoomDocumentChanges } from "./room-document-local-copies";
import type { UnifiedDocumentPageModel } from "./use-unified-document-page-model";
import { isMailCanvasTarget } from "./canvas/canvas-targets";

interface UnifiedDocumentBodyProps {
  documentContentRef: MutableRefObject<HTMLDivElement | null>;
  isWikiPage: boolean;
  knowledgeTitle: string | undefined;
  model: UnifiedDocumentPageModel;
  /** The actions above a page's title, scrolling away with it. */
  topbar?: ReactNode;
  wikiLinks: ReturnType<typeof useWikiDocumentLinks>;
}

/**
 * The scrollable Document content: status banners, then the error, the
 * Version preview, the collaborative editor, or the loading skeleton.
 */
export function UnifiedDocumentBody({
  documentContentRef,
  isWikiPage,
  knowledgeTitle,
  model,
  topbar,
  wikiLinks,
}: UnifiedDocumentBodyProps) {
  const t = useT();
  const {
    actor,
    canRetryLoad,
    client,
    currentVersion,
    document,
    documentActionError,
    documentId,
    error,
    exportError,
    retryLoad,
    session,
    tenantId,
  } = model;
  const dirtyDocumentIds = useDirtyDocumentIds();
  const [retainedDocState, setRetainedDocState] = useState<{
    readonly documentId: string;
    readonly document: TeamHubDocument;
  } | null>(null);
  if (
    document &&
    (retainedDocState?.documentId !== document.id ||
      retainedDocState.document !== document)
  ) {
    setRetainedDocState({ documentId: document.id, document });
  }
  const activeDocument =
    document ??
    (documentId &&
    retainedDocState?.documentId === documentId &&
    dirtyDocumentIds.has(documentId)
      ? retainedDocState.document
      : undefined);
  const wikiPath =
    isWikiPage && activeDocument ? wikiPagePath(activeDocument) : undefined;
  const keepDirtyPreviewMounted = Boolean(
    error &&
    activeDocument &&
    dirtyDocumentIds.has(activeDocument.id) &&
    (activeDocument.format !== "blocknote" ||
      activeDocument.representation_format === "html"),
  );
  const dirtyErrorBannerMessage = (() => {
    if (!error) return null;
    // Preserve structured TeamHub business errors (e.g. RESOURCE_NOT_FOUND,
    // FORBIDDEN) and known localized page errors; only substitute the friendly
    // localized fallback for raw unstructured JS Error.message strings.
    if (model.errorCode !== undefined) {
      return error;
    }
    const knownLocalized = new Set([
      t(m.documentUnavailable),
      t(m.metadataUnavailable),
      t(m.collaborationOpenFailed),
      t(m.previewLoadFailed),
    ]);
    return knownLocalized.has(error)
      ? error
      : t(markdownPreviewGuardMessages.backgroundRefreshFailed);
  })();
  const onRequestLintFix = useWikiLintFixRequest({
    client,
    pagePath: wikiPath,
    tenantId,
  });
  return (
    <div
      className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto [overflow-anchor:none]"
      data-document-scroll-container
      data-voice-scroll="document"
      ref={documentContentRef}
      onClickCapture={wikiLinks.openLink}
      onKeyDownCapture={(event) => {
        if (event.key === "Enter") wikiLinks.openLink(event);
      }}
    >
      {topbar}
      <DocumentStatusBanner
        documentActionError={documentActionError}
        exportError={exportError}
      />
      {wikiLinks.pending ? (
        <p className="px-6 py-2 text-sm text-app-muted" role="status">
          {t(m.openingWikiPage)}
        </p>
      ) : null}
      {wikiLinks.error ? (
        <p className="px-6 py-2 text-sm text-app-danger" role="alert">
          {wikiLinks.error}
        </p>
      ) : null}
      {error && !keepDirtyPreviewMounted ? (
        <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
          <div className="max-w-md text-sm text-app-danger" role="alert">
            <Icon icon={Alert02Icon} size={20} className="mx-auto mb-3" />
            {error}
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {canRetryLoad ? (
              <Button onClick={retryLoad} size="compact" tone="secondary">
                {t(commonMessages.retry)}
              </Button>
            ) : null}
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={`/t/${tenantId}/library`}
            >
              {t(m.backToLibrary)}
            </Link>
          </div>
        </div>
      ) : activeDocument &&
        (activeDocument.format !== "blocknote" ||
          activeDocument.representation_format === "html") ? (
        <>
          {keepDirtyPreviewMounted ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-2 text-xs text-destructive"
              data-testid="unified-document-dirty-error-banner"
              role="alert"
            >
              <span>{dirtyErrorBannerMessage}</span>
              {canRetryLoad ? (
                <Button onClick={retryLoad} size="compact" tone="ghost">
                  {t(commonMessages.retry)}
                </Button>
              ) : null}
            </div>
          ) : null}
          <DocumentVersionPreview
            client={client}
            document={activeDocument}
            documentTitle={knowledgeTitle}
            knownVersion={currentVersion}
            onRequestLintFix={onRequestLintFix}
            onVersionSaved={(savedVersion) => {
              model.queryClient.setQueryData<TeamHubDocument>(
                documentQueryKey(tenantId, activeDocument.id),
                (previous) => {
                  if (!previous) return previous;
                  const previousVersionNumber =
                    previous.current_version?.version_number;
                  if (
                    previousVersionNumber !== undefined &&
                    savedVersion.version_number < previousVersionNumber
                  ) {
                    return previous;
                  }
                  return {
                    ...previous,
                    current_version: {
                      id: savedVersion.id,
                      sha256: savedVersion.sha256,
                      version_number: savedVersion.version_number,
                    },
                    title: savedVersion.filename || previous.title,
                    updated_at: savedVersion.created_at,
                  };
                },
              );
              void model.queryClient.invalidateQueries({
                queryKey: myDocumentTreeQueryKey(tenantId),
              });
            }}
            pageResource={wikiPath}
          />
        </>
      ) : session && document && actor ? (
        <UnifiedDocumentEditorLayout
          actorId={actor.id}
          document={document}
          isWikiPage={isWikiPage}
          knowledgeTitle={knowledgeTitle}
          model={model}
          session={session}
        />
      ) : (
        <DocumentBodySkeleton />
      )}
      {isWikiPage && document ? (
        <>
          <WikiNamedSentence
            pageKey={wikiPageKey(wikiPagePath(document))}
            tenantId={model.tenantId}
          />
          <WikiCarriedSentence
            pageKey={wikiPageKey(wikiPagePath(document))}
            tenantId={model.tenantId}
          />
          <WikiConnectionsPanel
            className="room-document-layout room-document-layout--knowledge mx-auto"
            documentId={document.id}
            pageKey={wikiPageKey(wikiPagePath(document))}
            tenantId={model.tenantId}
          />
          <SourceImpact
            className="room-document-layout room-document-layout--knowledge mx-auto"
            key={document.id}
            tenantId={tenantId}
            target={{ kind: "wiki", id: document.id }}
          />
          <WikiCurationPanel
            className="room-document-layout room-document-layout--knowledge mx-auto"
            pageKey={wikiPageKey(wikiPagePath(document))}
            tenantId={model.tenantId}
          />
        </>
      ) : null}
    </div>
  );
}

interface UnifiedDocumentEditorLayoutProps {
  actorId: string;
  document: TeamHubDocument;
  isWikiPage: boolean;
  knowledgeTitle: string | undefined;
  model: UnifiedDocumentPageModel;
  session: RoomDocumentCollaborationSession;
}

function UnifiedDocumentEditorLayout({
  actorId,
  document,
  isWikiPage,
  knowledgeTitle,
  model,
  session,
}: UnifiedDocumentEditorLayoutProps) {
  const {
    autoFocusTitle,
    client,
    commentsOpen,
    commentsPortalTarget,
    consumeAutoFocusTitle,
    editorRef,
    isEditing,
    onCanvasSentChange,
    onCanvasTargetChange,
    queryClient,
    roomId,
    resyncSession,
    setCommentsOpen,
    setHeadings,
    tenantId,
  } = model;
  const mailCanvas = isMailCanvasTarget(model.canvasTarget);
  return (
    <div
      className={`room-document-layout mx-auto min-h-full${knowledgeTitle !== undefined ? " room-document-layout--knowledge" : ""}`}
    >
      <div
        className={`room-document-content-lane mx-auto ${mailCanvas ? "" : knowledgeTitle !== undefined ? "mb-6 pb-5" : "mb-6"}`}
      >
        {!mailCanvas ? (
          <UnifiedDocumentDraftTitle
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
            autoFocus={autoFocusTitle}
            client={client}
            document={document}
            editorRef={editorRef}
            isEditing={isEditing}
            onAutoFocusConsumed={consumeAutoFocusTitle}
            queryClient={queryClient}
            session={session}
            tenantId={tenantId}
          />
        ) : null}
      </div>
      <ActiveRoomDocumentEditor
        canComment={!isWikiPage && document.capabilities.comment}
        client={client}
        commentsOpen={commentsOpen}
        commentsPortalTarget={commentsPortalTarget}
        currentActorId={actorId}
        documentId={document.id}
        editorRef={editorRef}
        isEditing={isEditing}
        knowledgeDocumentTitle={knowledgeTitle}
        onCanvasSentChange={onCanvasSentChange}
        onCanvasTargetChange={onCanvasTargetChange}
        onCommentsOpenChange={setCommentsOpen}
        onHeadingsChange={model.tocOpen ? setHeadings : undefined}
        onReadOnlySessionResync={resyncSession}
        roomId={roomId}
        session={session}
        tenantId={tenantId}
      />
    </div>
  );
}

function DocumentStatusBanner({
  documentActionError,
  exportError,
}: {
  documentActionError: string | null;
  exportError: string | null;
}) {
  return (
    <>
      {exportError ? (
        <p
          className="bg-app-sidebar px-4 py-2 text-sm text-app-danger"
          role="alert"
        >
          {exportError}
        </p>
      ) : null}
      {documentActionError ? (
        <p
          className="bg-app-sidebar px-4 py-2 text-sm text-app-danger"
          role="alert"
        >
          {documentActionError}
        </p>
      ) : null}
    </>
  );
}

function DocumentBodySkeleton() {
  const t = useT();
  return (
    <div
      aria-label={t(m.openingDocument)}
      className="workspace-content mx-auto min-h-full w-full px-5 py-12"
      role="status"
    >
      <span className="sr-only">{t(m.openingDocumentStatus)}</span>
      <Skeleton className="h-10 w-3/5" />
      <Skeleton className="mt-4 h-4 w-2/5" />
      <div className="mt-12 space-y-3">
        {["100%", "94%", "86%", "98%", "72%"].map((width) => (
          <Skeleton className="h-4" key={width} style={{ width }} />
        ))}
      </div>
    </div>
  );
}

function UnifiedDocumentDraftTitle({
  autoFocus,
  client,
  document,
  editorRef,
  isEditing,
  onAutoFocusConsumed,
  queryClient,
  session,
  tenantId,
}: {
  autoFocus: boolean;
  client: TeamHubClient;
  document: TeamHubDocument;
  editorRef: MutableRefObject<RoomDocumentEditor | null>;
  isEditing: boolean;
  onAutoFocusConsumed: () => void;
  queryClient: QueryClient;
  session: RoomDocumentCollaborationSession;
  tenantId: string;
}) {
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );
  return (
    <EditableDocumentTitle
      // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
      autoFocus={autoFocus}
      display="page"
      isEditing={isEditing && document.capabilities.write && save.canEdit}
      key={`${document.id}:${isEditing}`}
      name={documentLogicalTitle(document)}
      onAutoFocusConsumed={onAutoFocusConsumed}
      onCommit={() => focusDocumentBody(editorRef.current)}
      onRename={async (title) => {
        const updated = await teamHubData(
          client.api.PATCH("/v0/documents/{documentId}/draft-title", {
            params: { path: { documentId: document.id } },
            body: { title },
          }),
        );
        queryClient.setQueryData(
          documentQueryKey(tenantId, document.id),
          updated,
        );
        await queryClient.invalidateQueries({
          queryKey: myDocumentTreeQueryKey(tenantId),
        });
      }}
    />
  );
}

function focusDocumentBody(editor: RoomDocumentEditor | null) {
  if (!editor) return;
  const firstBlock = editor.document[0];
  if (firstBlock) editor.setTextCursorPosition(firstBlock.id, "start");
  editor.focus();
}

/**
 * Non-scrolling session status banner pinned directly beneath the Document
 * header so connection failures and protocol errors stay visible and
 * recoverable from any scroll position.
 */
export function RoomDocumentSessionBanner({
  name,
  onRetry,
  session,
}: {
  name: string;
  onRetry: () => void;
  session: RoomDocumentCollaborationSession;
}) {
  const t = useT();
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );
  if (save.status === "Connection failed") {
    return (
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-sidebar px-4 py-2 text-sm text-app-danger">
        <span aria-label={t(m.connectionStatus)} role="status">
          {t(m.connectionFailed)}
        </span>
        <button
          className="text-xs font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={onRetry}
          type="button"
        >
          {t(m.retryConnection)}
        </button>
      </div>
    );
  }
  if (!save.protocolError) {
    return null;
  }
  const message =
    save.protocolError === "durable_save_failed"
      ? t(m.durableSaveFailed)
      : save.protocolError === "durable_ack_conflict"
        ? t(m.durableAckConflict)
        : t(m.unexpectedSaveAck);
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-sidebar px-4 py-2 text-sm text-app-danger"
      role="alert"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon icon={Alert02Icon} size={14} className="shrink-0" />
        <span>{message}</span>
      </span>
      <div className="flex shrink-0 items-center gap-2">
        {save.protocolError === "durable_save_failed" ? (
          <Button
            aria-label={t(m.downloadRecoveryCopy)}
            onClick={() => {
              void downloadRecoveryCopy(name, session.document);
            }}
            size="compact"
            title={t(m.downloadRecoveryCopy)}
            tone="secondary"
          >
            <Icon icon={Download04Icon} size={14} />
            {t(m.recoveryCopy)}
          </Button>
        ) : null}
        <Button onClick={onRetry} size="compact" tone="secondary">
          {t(m.reloadDocument)}
        </Button>
      </div>
    </div>
  );
}

async function downloadRecoveryCopy(
  name: string,
  document: Y.Doc,
): Promise<void> {
  const { encodeStateAsUpdate } = await import("yjs");
  const state = encodeStateAsUpdate(document);
  const buffer = new ArrayBuffer(state.byteLength);
  new Uint8Array(buffer).set(state);
  const blob = new Blob([buffer], {
    type: "application/vnd.yjs",
  });
  const url = URL.createObjectURL(blob);
  const link = globalThis.document.createElement("a");
  const basename = name.replaceAll(/[^A-Za-z0-9._-]/g, "_") || "document";
  link.download = `${basename}.recovery.yjs`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function ActiveRoomDocumentEditor({
  canComment,
  client,
  commentsOpen,
  commentsPortalTarget,
  currentActorId,
  documentId,
  isEditing,
  knowledgeDocumentTitle,
  editorRef,
  onCanvasSentChange,
  onCanvasTargetChange,
  onHeadingsChange,
  onCommentsOpenChange,
  onReadOnlySessionResync,
  roomId,
  session,
  tenantId,
}: {
  canComment: boolean;
  client: ReturnType<typeof useTeamHubRuntime>["client"];
  commentsOpen: boolean;
  commentsPortalTarget: HTMLDivElement | null;
  currentActorId: string;
  documentId: string;
  isEditing: boolean;
  knowledgeDocumentTitle?: string;
  editorRef: MutableRefObject<RoomDocumentEditor | null>;
  onCanvasSentChange: (sent: boolean) => void;
  onCanvasTargetChange: (target?: string) => void;
  onHeadingsChange?: (headings: RoomDocumentHeading[]) => void;
  onCommentsOpenChange: (open: boolean) => void;
  onReadOnlySessionResync: () => void;
  roomId?: string;
  session: RoomDocumentCollaborationSession;
  tenantId: string;
}) {
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );
  const hasUnsavedChanges =
    !session.readOnly &&
    (save.status === "Local pending" ||
      save.status === "Offline pending" ||
      save.protocolError === "durable_save_failed" ||
      (save.status === "Connection failed" && hasUnsavedRoomDocumentChanges()));
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedChanges]);
  return (
    <RoomDocumentBlockNoteEditor
      canComment={canComment}
      client={client}
      commentsOpen={commentsOpen}
      commentsPortalTarget={commentsPortalTarget}
      currentActorId={currentActorId}
      documentId={documentId}
      editable={isEditing && save.canEdit}
      knowledgeDocumentTitle={knowledgeDocumentTitle}
      surfaceEditorRef={editorRef}
      onCanvasSentChange={onCanvasSentChange}
      onCanvasTargetChange={onCanvasTargetChange}
      onHeadingsChange={onHeadingsChange}
      onCommentsOpenChange={onCommentsOpenChange}
      onReadOnlySessionResync={onReadOnlySessionResync}
      roomId={roomId}
      session={session}
      tenantId={tenantId}
    />
  );
}

export function RoomDocumentSaveIndicator({
  alwaysVisible = false,
  isEditing,
  session,
}: {
  alwaysVisible?: boolean;
  isEditing: boolean;
  session: RoomDocumentCollaborationSession;
}) {
  const t = useT();
  const save = useSyncExternalStore(
    session.subscribeSaveState,
    session.getSaveSnapshot,
    session.getSaveSnapshot,
  );
  const saveStatusProbe = (
    <span
      data-room-document-durable-sequence={save.durableSequence}
      data-room-document-save-status={
        save.protocolError ? "Save protocol error" : save.status
      }
      hidden
    />
  );
  if (save.status === "Connection failed") return saveStatusProbe;
  if (session.readOnly) {
    return (
      <span
        aria-label={t(m.accessMode)}
        className="inline-flex h-5 items-center gap-1 whitespace-nowrap text-xs leading-4 text-app-muted"
        role="status"
      >
        {t(m.readOnly)}
      </span>
    );
  }
  if (
    !alwaysVisible &&
    save.protocolError === undefined &&
    (isEditing || save.status === "Saved") &&
    !["Connecting", "Offline", "Offline pending"].includes(save.status)
  ) {
    return saveStatusProbe;
  }

  if (save.protocolError === undefined && save.status === "Saved") {
    return (
      <>
        {saveStatusProbe}
        <span
          aria-label={t(m.saveStatus)}
          className="inline-flex h-5 items-center gap-1 whitespace-nowrap text-xs leading-4 text-app-muted"
          role="status"
        >
          {t(m.saved)}
        </span>
      </>
    );
  }

  const indicator = save.protocolError
    ? {
        icon: Alert02Icon,
        label: t(m.saveProtocolError),
        tone: "text-app-danger",
      }
    : save.status === "Offline pending"
      ? {
          icon: CloudOffIcon,
          label: t(m.offlineChangesPending),
          tone: "text-app-warning",
        }
      : save.status === "Offline"
        ? {
            icon: CloudOffIcon,
            label: t(m.offline),
            tone: "text-app-muted",
          }
        : save.status === "Connecting"
          ? {
              icon: null,
              label: t(m.connecting),
              tone: "text-app-muted",
            }
          : {
              icon: null,
              label: t(m.saving),
              tone: "text-app-muted",
            };

  return (
    <>
      {saveStatusProbe}
      <span
        aria-label={t(m.saveStatus)}
        className={`inline-flex h-5 items-center gap-1 whitespace-nowrap text-xs leading-4 ${indicator.tone}`}
        role="status"
      >
        {indicator.icon ? (
          <Icon icon={indicator.icon} size={12} />
        ) : (
          <Spinner size={12} />
        )}
        {indicator.label}
      </span>
    </>
  );
}
