import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useRef, useState, type ComponentProps } from "react";
import { useNavigate } from "react-router";

import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import {
  useDirtyDocumentIds,
  useDirtySidebarTabIds,
  usePanelTabGuardId,
} from "@/features/library/markdown-preview-editor-lingerx/dirty-guard-registry";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { Button } from "@/components/ui/button";
import { ArtifactPreviewSurface } from "@/features/rooms/files/artifact-preview-surface";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { documentQueryKey, documentQueryOptions } from "../../room-queries";
import { PanelLoading } from "../panel-loading";
import { sidePanelMessages } from "../side-panel.messages";
import { documentDetailPath } from "../../files/document-detail-routes";
import { documentCardVersionQueryKey } from "../../files/use-document-card-metadata";

import { DocumentVoiceSelectionControl } from "../../documents/document-voice-selection-control";
import { roomDocumentsMessages as m } from "./room-documents.messages";

const LazyUnifiedDocumentSidebar = lazy(() =>
  import("../../documents/room-document-surface").then((module) => ({
    default: module.UnifiedDocumentSidebar,
  })),
);
function UnifiedDocumentSidebar(
  props: ComponentProps<typeof LazyUnifiedDocumentSidebar>,
) {
  const t = useT();
  return (
    <Suspense fallback={<div role="status">{t(m.openingDocument)}</div>}>
      <LazyUnifiedDocumentSidebar {...props} />
    </Suspense>
  );
}

export function ConnectedFilePanelTab(props: {
  documentId: string;
  tenantId: string;
  currentActorId?: string;
  hidden?: boolean;
  versionId?: string;
  previewCurrentVersion?: boolean;
}) {
  if (!props.versionId && !props.previewCurrentVersion) {
    return (
      <UnifiedDocumentSidebar
        key={props.documentId}
        documentId={props.documentId}
        tenantId={props.tenantId}
        hidden={props.hidden}
      />
    );
  }
  return <ConnectedVersionPanelTab {...props} />;
}

function ConnectedVersionPanelTab({
  documentId,
  tenantId,
  previewCurrentVersion = false,
  hidden = false,
  ...props
}: {
  documentId: string;
  tenantId: string;
  currentActorId?: string;
  hidden?: boolean;
  versionId?: string;
  previewCurrentVersion?: boolean;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const panelTabId = usePanelTabGuardId();
  const dirtyTabIds = useDirtySidebarTabIds();
  const dirtyDocumentIds = useDirtyDocumentIds();
  const [retainedDocState, setRetainedDocState] = useState<{
    readonly documentId: string;
    readonly document: TeamHubDocument;
  } | null>(null);
  const query = useQuery({
    ...documentQueryOptions(client, tenantId, documentId),
    enabled: !hidden,
    retry: false,
  });

  if (
    query.data &&
    query.data.status === "active" &&
    (retainedDocState?.documentId !== documentId ||
      retainedDocState.document !== query.data)
  ) {
    setRetainedDocState({ documentId, document: query.data });
  }

  const retainedDocument =
    retainedDocState?.documentId === documentId
      ? retainedDocState.document
      : null;
  const hasDirtyEditor =
    Boolean(panelTabId && dirtyTabIds.has(panelTabId)) ||
    dirtyDocumentIds.has(documentId);

  const unavailable =
    (query.error instanceof TeamHubError &&
      [403, 404].includes(query.error.status)) ||
    (query.data && query.data.status !== "active");

  const activeDocument =
    query.data && query.data.status === "active" && !query.isError
      ? query.data
      : hasDirtyEditor && retainedDocument
        ? retainedDocument
        : null;

  if (!activeDocument) {
    if (query.isPending)
      return <PanelLoading label={t(sidePanelMessages.loadingFile)} />;
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
        role="alert"
      >
        <h3 className="text-sm font-semibold">
          {unavailable ? t(m.unavailableTitle) : t(m.loadFailedTitle)}
        </h3>
        <p className="text-xs text-app-muted">
          {unavailable ? t(m.unavailableBody) : t(m.loadFailedBody)}
        </p>
        {!unavailable ? (
          <Button onClick={() => void query.refetch()} size="compact">
            {t(commonMessages.retry)}
          </Button>
        ) : null}
      </div>
    );
  }

  // Keep a stable wrapper shape so toggling the inline error banner during a
  // background refetch/failure never unmounts the mounted FilePanelTab editor.
  const showDirtyErrorBanner =
    hasDirtyEditor && (query.isError || Boolean(unavailable));
  const currentVersionId = activeDocument.current_version?.id;
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {showDirtyErrorBanner ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive"
          data-testid="file-panel-dirty-error-banner"
          role="alert"
        >
          <span>
            {unavailable ? t(m.unavailableTitle) : t(m.loadFailedTitle)}
          </span>
          {!unavailable ? (
            <Button
              onClick={() => void query.refetch()}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.retry)}
            </Button>
          ) : null}
        </div>
      ) : null}
      <FilePanelTab
        document={activeDocument}
        hidden={hidden}
        {...props}
        // Only the card click path re-reads this Document, so only it may skip
        // the Version lookup with immutable card metadata for the same Version.
        knownVersion={
          previewCurrentVersion && currentVersionId
            ? queryClient.getQueryData<TeamHubDocumentVersion>(
                documentCardVersionQueryKey(
                  tenantId,
                  documentId,
                  currentVersionId,
                ),
              )
            : undefined
        }
        previewCurrentVersion={previewCurrentVersion}
        versionId={previewCurrentVersion ? currentVersionId : props.versionId}
      />
    </div>
  );
}

/**
 * Per-file panel tab.
 * Explicit Versions preview in-place, including source Versions retained by
 * native Documents. A native Draft without a requested Version opens the
 * collaborative editor with Edit. The sidebar remains secondary to the Room,
 * so previews stay inside the resizable panel instead of expanding fullscreen.
 */
export function FilePanelTab({
  hidden = false,
  document,
  knownVersion,
  previewCurrentVersion = false,
  versionId,
}: {
  currentActorId?: string;
  hidden?: boolean;
  document: TeamHubDocument;
  knownVersion?: TeamHubDocumentVersion;
  previewCurrentVersion?: boolean;
  versionId?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const documentHref = documentDetailPath({
    documentId: document.id,
    tenantId: document.tenant_id,
  });

  if (!versionId) {
    return (
      <UnifiedDocumentSidebar
        key={document.id}
        documentId={document.id}
        tenantId={document.tenant_id}
        hidden={hidden}
      />
    );
  }

  return (
    <div
      className={
        hidden
          ? "hidden"
          : "flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-app-surface-soft"
      }
      data-testid={`panel-tab-file-${document.id}`}
      ref={rootRef}
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <ArtifactPreviewSurface
          document={document}
          hidden={hidden}
          node={document}
          knownVersion={knownVersion}
          onOpenDocument={() => void navigate(documentHref)}
          onVersionSaved={(savedVersion) => {
            queryClient.setQueryData<TeamHubDocument>(
              documentQueryKey(document.tenant_id, document.id),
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
          }}
          openDocumentHref={documentHref}
          pinnedVersion={!previewCurrentVersion}
          variant="sidebar"
          versionId={versionId}
        />
      </div>
      {!hidden ? (
        <DocumentVoiceSelectionControl
          key={`${document.id}:${versionId}`}
          documentId={document.id}
          title={document.title}
          versionId={versionId}
          rootRef={rootRef}
        />
      ) : null}
    </div>
  );
}
