/* oxlint-disable react-doctor/no-create-object-url-without-revoke -- Preview URLs are revoked on normal cleanup and late-response races; download URLs are revoked immediately after the browser receives the click. */
import "@/app/room-chat-surface.css";
import {
  ArrowExpand01Icon,
  ArrowShrink02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  File01Icon,
  FileNotFoundIcon,
  Folder01Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { isDiffableArtifactKind } from "@/features/artifacts/artifact-diff";
import { ArtifactExportMenu } from "@/features/artifacts/artifact-export-menu";
import { useArtifactLastViewedSession } from "@/features/artifacts/artifact-last-viewed";
import {
  ArtifactChangeBanner,
  ArtifactDiffViewLoader,
  ArtifactViewModeToggle,
} from "@/features/artifacts/artifact-version-controls";
import {
  MarkdownPreviewEditorLoader,
  type MarkdownEditorLeaveGuard,
  type MarkdownRemoteConflict,
} from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-editor-loader";
import { markdownPreviewGuardMessages } from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-guard.messages";
import {
  resolveMarkdownSaveFilename,
  saveMarkdownDocumentVersion,
} from "@/features/library/markdown-preview-editor-lingerx/markdown-version-save";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import {
  DocumentActionsMenu,
  type RoomDocumentMenuActions,
} from "../documents/room-document-actions-menu";

import { ArtifactReadingViewport } from "./artifact-reading-viewport";
import type { HtmlPreviewEngine } from "./artifact-content-renderer";
import { ArtifactContentRendererLoader } from "./artifact-content-renderer-loader";
import {
  downloadArtifactPreview,
  formatSafePreviewLoadError,
  loadArtifactPreview,
  refreshArtifactPreviewSession,
  type LoadedArtifactPreview,
} from "./artifact-preview-loader";
import {
  useDesktopArtifactFileActions,
  type DesktopArtifactFileActions,
} from "./desktop-artifact-files";
import {
  FileDownloadActionButton,
  FileDownloadProgressBar,
  formatFileDownloadProgressText,
} from "./file-download-control";
import { PreviewSessionExpiryNotice } from "./preview-session-expiry-notice";
import { resolveArtifactPreviewMediaType } from "./artifact-renderer-policy";
import { filePreviewMessages as m } from "./file-preview.messages";
import {
  desktopArtifactPreview,
  isHttpDocumentPreviewUrl,
  type DesktopArtifactPreviewMenuItem,
  type DesktopArtifactPreviewOverlayButton,
  type DesktopArtifactPreviewOverlaySpec,
} from "./native-artifact-preview";
import { useFileDownload, type FileDownloadState } from "./use-file-download";

export type DocumentPreviewTarget = Pick<
  TeamHubDocument,
  "current_version" | "id" | "title"
>;

interface PendingRemoteArtifactPreview {
  readonly documentId: string;
  readonly latestFilename: string;
  readonly observedPropTitle: string;
  readonly preview: LoadedArtifactPreview;
  readonly versionId: string;
  readonly versionNumber?: number;
}

interface BackgroundArtifactPreviewError {
  readonly message: string;
  readonly source: "version-load" | "session-refresh";
}

export function ArtifactPreviewSurface({
  document: fullDocument,
  documentActions,
  fullScreen,
  hidden = false,
  knownVersion,
  node,
  onClose,
  onOpenDocument,
  onVersionSaved,
  openDocumentHref,
  onToggleFullScreen,
  pinnedVersion,
  roomId,
  tenantId,
  variant = "default",
  versionId: requestedVersionId,
}: {
  document?: TeamHubDocument;
  documentActions?: RoomDocumentMenuActions;
  fullScreen?: boolean;
  hidden?: boolean;
  knownVersion?: TeamHubDocumentVersion;
  node: DocumentPreviewTarget;
  onClose?: () => void;
  onOpenDocument?: () => void;
  onVersionSaved?: (version: TeamHubDocumentVersion) => void;
  openDocumentHref?: string;
  onToggleFullScreen?: () => void;
  pinnedVersion?: boolean;
  roomId?: string;
  tenantId?: string;
  variant?: "default" | "sidebar";
  versionId?: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [preview, setPreview] = useState<LoadedArtifactPreview | null>(null);
  const [remoteUpdate, setRemoteUpdate] =
    useState<PendingRemoteArtifactPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backgroundLoadError, setBackgroundLoadError] =
    useState<BackgroundArtifactPreviewError | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [appliedLoadAttempt, setAppliedLoadAttempt] = useState(0);
  const [sessionRefreshCount, setSessionRefreshCount] = useState(0);
  const [diffModeScope, setDiffModeScope] = useState<{
    readonly active: boolean;
    readonly documentId: string;
  }>({ active: false, documentId: node.id });
  const htmlEngineScopeKey = `${node.id}:${requestedVersionId ?? node.current_version?.id ?? ""}`;
  const [htmlEngineState, setHtmlEngineState] = useState<{
    readonly scopeKey: string;
    readonly engine: HtmlPreviewEngine;
  }>({ scopeKey: htmlEngineScopeKey, engine: "workbench" });
  const htmlPreviewEngine: HtmlPreviewEngine =
    htmlEngineState.scopeKey === htmlEngineScopeKey
      ? htmlEngineState.engine
      : "workbench";
  const setHtmlPreviewEngine = useCallback(
    (next: HtmlPreviewEngine) => {
      setHtmlEngineState({ scopeKey: htmlEngineScopeKey, engine: next });
    },
    [htmlEngineScopeKey],
  );
  const mountedRef = useRef(true);
  const activeTransferRef = useRef<AbortController | null>(null);
  const leaveGuardRef = useRef<MarkdownEditorLeaveGuard | null>(null);
  const isDirtyRef = useRef(false);
  const previewRef = useRef<LoadedArtifactPreview | null>(null);
  const remoteUpdateRef = useRef<PendingRemoteArtifactPreview | null>(null);
  const loadedScopeRef = useRef<{
    readonly documentId: string;
    readonly versionId?: string;
  } | null>(null);
  const highestKnownVersionRef = useRef<{
    readonly documentId: string;
    readonly versionId: string;
    readonly versionNumber: number;
  } | null>(null);
  const probedVersionFilenameRef = useRef<{
    readonly documentId: string;
    readonly versionId: string;
    readonly filename: string;
    readonly observedPropTitle: string;
  } | null>(null);
  const scopeGenRef = useRef(0);
  const loadGenRef = useRef(0);
  const probeGenRef = useRef(0);
  const sessionRefreshGenRef = useRef(0);
  const lastSavedRef = useRef<{
    readonly documentId: string;
    readonly markdown: string;
    readonly version: TeamHubDocumentVersion;
  } | null>(null);
  const documentId = node.id;
  const currentDocIdRef = useRef(documentId);
  const currentFullDocumentRef = useRef(fullDocument);
  const currentNodeRef = useRef(node);
  const versionId = requestedVersionId ?? node.current_version?.id;
  const incomingVersionNumber =
    versionId !== undefined && knownVersion && knownVersion.id === versionId
      ? knownVersion.version_number
      : versionId !== undefined &&
          node.current_version &&
          node.current_version.id === versionId
        ? node.current_version.version_number
        : versionId !== undefined &&
            fullDocument?.current_version &&
            fullDocument.current_version.id === versionId
          ? fullDocument.current_version.version_number
          : undefined;
  const displayName = preview?.version.filename ?? node.title;

  const recordKnownVersion = useCallback(
    (docId: string, verId: string | undefined, verNum: number | undefined) => {
      if (!verId) return;
      const numeric = verNum ?? 0;
      const current = highestKnownVersionRef.current;
      if (
        !current ||
        current.documentId !== docId ||
        numeric >= current.versionNumber
      ) {
        highestKnownVersionRef.current = {
          documentId: docId,
          versionId: verId,
          versionNumber: numeric,
        };
      }
    },
    [],
  );

  useLayoutEffect(() => {
    currentDocIdRef.current = documentId;
    currentFullDocumentRef.current = fullDocument;
    currentNodeRef.current = node;
    // Record incoming remote version metadata immediately (before body loads)
    // so an in-flight older save response can never downgrade cached state or
    // cancel the pending newer version load.
    if (versionId && incomingVersionNumber !== undefined) {
      recordKnownVersion(documentId, versionId, incomingVersionNumber);
    }
  }, [
    documentId,
    fullDocument,
    incomingVersionNumber,
    node,
    recordKnownVersion,
    versionId,
  ]);

  useLayoutEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  const isStaleVersion = useCallback(
    (docId: string, verId: string | undefined, verNum: number | undefined) => {
      if (!verId || verNum === undefined) return false;
      const current = highestKnownVersionRef.current;
      return Boolean(
        current &&
        current.documentId === docId &&
        current.versionId !== verId &&
        verNum < current.versionNumber,
      );
    },
    [],
  );

  const replaceActivePreview = useCallback(
    (next: LoadedArtifactPreview | null) => {
      const previous = previewRef.current;
      if (previous && previous !== next) {
        previous.dispose();
      }
      sessionRefreshGenRef.current += 1;
      previewRef.current = next;
      setPreview(next);
      if (next) {
        setSessionRefreshCount((count) => count + 1);
      }
    },
    [],
  );

  const replaceRemoteUpdate = useCallback(
    (next: PendingRemoteArtifactPreview | null, adoptExisting = false) => {
      const previous = remoteUpdateRef.current;
      if (previous && previous !== next && !adoptExisting) {
        previous.preview.dispose();
      }
      remoteUpdateRef.current = next;
      setRemoteUpdate(next);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewRef.current?.dispose();
      previewRef.current = null;
      remoteUpdateRef.current?.preview.dispose();
      remoteUpdateRef.current = null;
    };
  }, []);

  const hasUnsavedDraft = useCallback(
    () =>
      Boolean(isDirtyRef.current || leaveGuardRef.current?.hasUnsavedChanges()),
    [],
  );

  useEffect(() => {
    const saved = lastSavedRef.current;
    if (
      saved &&
      saved.documentId === documentId &&
      saved.version.id === versionId &&
      previewRef.current &&
      loadedScopeRef.current?.documentId === documentId
    ) {
      loadedScopeRef.current = { documentId, versionId };
      recordKnownVersion(
        documentId,
        saved.version.id,
        saved.version.version_number,
      );
      setBackgroundLoadError(null);
      const activeRemote = remoteUpdateRef.current;
      if (
        !activeRemote ||
        activeRemote.documentId !== documentId ||
        (activeRemote.versionNumber ?? 0) <= saved.version.version_number
      ) {
        replaceRemoteUpdate(null);
      }
      setPreview((current) =>
        current
          ? {
              ...current,
              textContent: saved.markdown,
              version: saved.version,
            }
          : current,
      );
      return;
    }

    const sameLoadedDocument =
      loadedScopeRef.current?.documentId === documentId &&
      previewRef.current !== null;
    const isExternalVersionUpdate =
      sameLoadedDocument &&
      Boolean(versionId) &&
      loadedScopeRef.current?.versionId !== versionId;
    const preserveDirtyEditor =
      sameLoadedDocument &&
      previewRef.current?.decision.kind === "markdown" &&
      hasUnsavedDraft();

    let active = true;
    const loadGen = ++loadGenRef.current;
    const controller = new AbortController();
    activeTransferRef.current = controller;

    if (!preserveDirtyEditor) {
      lastSavedRef.current = null;
      setBackgroundLoadError(null);
      setError(null);
      if (!sameLoadedDocument) {
        isDirtyRef.current = false;
        if (highestKnownVersionRef.current?.documentId !== documentId) {
          highestKnownVersionRef.current = null;
        }
        if (probedVersionFilenameRef.current?.documentId !== documentId) {
          probedVersionFilenameRef.current = null;
        }
        probeGenRef.current += 1;
        scopeGenRef.current += 1;
        loadedScopeRef.current = null;
        replaceRemoteUpdate(null);
        replaceActivePreview(null);
      } else if (!isExternalVersionUpdate) {
        replaceRemoteUpdate(null);
        // Clear the prior preview on an explicit retry (e.g., expired preview
        // session / HTTP 404) so NativeArtifactPreview waits for the refreshed
        // preview URL instead of reopening the stale one.
        if (loadAttempt > 0) {
          replaceActivePreview(null);
        }
      }
    }

    if (!versionId) {
      if (!preserveDirtyEditor && !hasUnsavedDraft()) {
        scopeGenRef.current += 1;
        loadedScopeRef.current = null;
        replaceActivePreview(null);
        setError(translate(m.noPublishedVersion));
      }
      activeTransferRef.current = null;
      return () => controller.abort();
    }

    void loadArtifactPreview({
      client,
      documentId,
      knownVersion,
      signal: controller.signal,
      versionId,
    })
      .then((loadedPreview) => {
        if (!active || !mountedRef.current || loadGen !== loadGenRef.current) {
          loadedPreview.dispose();
          return;
        }
        const loadedVerId = loadedPreview.version.id;
        const loadedVerNum = loadedPreview.version.version_number;
        if (isStaleVersion(documentId, loadedVerId, loadedVerNum)) {
          loadedPreview.dispose();
          return;
        }

        const currentDoc =
          currentFullDocumentRef.current ?? currentNodeRef.current;
        const currentPropVersionId =
          currentDoc.current_version?.id ??
          currentNodeRef.current.current_version?.id;
        const existingProbed = probedVersionFilenameRef.current;
        const probedMatchesLoadedVersion = Boolean(
          existingProbed &&
          existingProbed.documentId === documentId &&
          existingProbed.versionId === loadedVerId,
        );
        const propHasFresherSameVersionTitle = Boolean(
          probedMatchesLoadedVersion &&
          existingProbed &&
          currentPropVersionId === loadedVerId &&
          currentDoc.title !== existingProbed.observedPropTitle,
        );
        const preserveProbedTitle =
          probedMatchesLoadedVersion && !propHasFresherSameVersionTitle;
        if (
          existingProbed?.documentId === documentId &&
          (!probedMatchesLoadedVersion || propHasFresherSameVersionTitle)
        ) {
          probedVersionFilenameRef.current = null;
        }

        // Re-check dirty state live right before applying so edits typed while
        // the request was in flight are never discarded.
        const stillDirtySameDoc =
          loadedScopeRef.current?.documentId === documentId &&
          previewRef.current?.decision.kind === "markdown" &&
          hasUnsavedDraft();

        if (stillDirtySameDoc) {
          setBackgroundLoadError((current) =>
            current?.source === "version-load" ? null : current,
          );
          if (loadedScopeRef.current?.versionId !== loadedVerId) {
            recordKnownVersion(documentId, loadedVerId, loadedVerNum);
            replaceRemoteUpdate({
              documentId,
              latestFilename:
                preserveProbedTitle && existingProbed
                  ? existingProbed.filename
                  : resolveMarkdownSaveFilename(
                      currentDoc,
                      loadedPreview.version.filename,
                    ),
              observedPropTitle:
                preserveProbedTitle && existingProbed
                  ? existingProbed.observedPropTitle
                  : currentDoc.title,
              preview: loadedPreview,
              versionId: loadedVerId,
              versionNumber: loadedVerNum,
            });
          } else {
            loadedPreview.dispose();
          }
          return;
        }

        probeGenRef.current += 1;
        setBackgroundLoadError(null);
        lastSavedRef.current = null;
        replaceRemoteUpdate(null);
        scopeGenRef.current += 1;
        recordKnownVersion(documentId, loadedVerId, loadedVerNum);
        loadedScopeRef.current = {
          documentId,
          versionId: loadedVerId,
        };
        setAppliedLoadAttempt(loadAttempt);
        replaceActivePreview(loadedPreview);
      })
      .catch((loadError: unknown) => {
        if (active && !controller.signal.aborted) {
          // Always re-check live dirty state on failure so a background fetch
          // started while clean never unmounts a draft typed in the meantime.
          if (
            loadedScopeRef.current?.documentId === documentId &&
            previewRef.current !== null &&
            hasUnsavedDraft()
          ) {
            setBackgroundLoadError({
              message: translate(
                markdownPreviewGuardMessages.backgroundRefreshFailed,
              ),
              source: "version-load",
            });
          } else {
            setError(
              formatSafePreviewLoadError(
                loadError,
                translate(m.previewLoadFailed),
              ),
            );
          }
        }
      })
      .finally(() => {
        if (activeTransferRef.current === controller) {
          activeTransferRef.current = null;
        }
      });

    return () => {
      active = false;
      controller.abort();
      activeTransferRef.current?.abort();
      activeTransferRef.current = null;
    };
  }, [
    client,
    documentId,
    hasUnsavedDraft,
    isStaleVersion,
    knownVersion,
    loadAttempt,
    recordKnownVersion,
    replaceActivePreview,
    replaceRemoteUpdate,
    versionId,
  ]);

  const probeRemoteConflictVersion = useCallback(
    async (targetDocId: string) => {
      const probeGen = ++probeGenRef.current;
      try {
        const latestDoc = await teamHubData(
          client.api.GET("/v0/documents/{documentId}", {
            params: { path: { documentId: targetDocId } },
          }),
        );
        const latestVersionId = latestDoc.current_version?.id;
        const latestVersionNumber = latestDoc.current_version?.version_number;
        if (
          !mountedRef.current ||
          probeGen !== probeGenRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !latestVersionId ||
          isStaleVersion(targetDocId, latestVersionId, latestVersionNumber)
        ) {
          return;
        }
        recordKnownVersion(targetDocId, latestVersionId, latestVersionNumber);
        // Snapshot the current prop title when metadata arrives (before the
        // async body download) so a same-version rename arriving while bytes
        // are downloading is recognized as fresher than this probe.
        const observedPropTitleAtProbe = (
          currentFullDocumentRef.current ?? currentNodeRef.current
        ).title;
        const existingRemoteForVersion =
          remoteUpdateRef.current &&
          remoteUpdateRef.current.documentId === targetDocId &&
          remoteUpdateRef.current.versionId === latestVersionId
            ? remoteUpdateRef.current
            : null;
        const probedFilename = resolveMarkdownSaveFilename(
          latestDoc,
          existingRemoteForVersion?.preview.version.filename ??
            previewRef.current?.version.filename,
        );
        probedVersionFilenameRef.current = {
          documentId: targetDocId,
          versionId: latestVersionId,
          filename: probedFilename,
          observedPropTitle: observedPropTitleAtProbe,
        };
        if (existingRemoteForVersion) {
          const updatedRemote: PendingRemoteArtifactPreview = {
            ...existingRemoteForVersion,
            latestFilename: probedFilename,
            observedPropTitle: observedPropTitleAtProbe,
          };
          remoteUpdateRef.current = updatedRemote;
          setRemoteUpdate(updatedRemote);
          return;
        }
        if (latestVersionId === loadedScopeRef.current?.versionId) {
          return;
        }
        const controller = new AbortController();
        const loaded = await loadArtifactPreview({
          client,
          documentId: targetDocId,
          signal: controller.signal,
          versionId: latestVersionId,
        });
        const resolvedVerNum =
          loaded.version.version_number ?? latestVersionNumber;
        if (
          !mountedRef.current ||
          probeGen !== probeGenRef.current ||
          currentDocIdRef.current !== targetDocId ||
          !hasUnsavedDraft() ||
          isStaleVersion(targetDocId, latestVersionId, resolvedVerNum)
        ) {
          loaded.dispose();
          return;
        }
        recordKnownVersion(targetDocId, latestVersionId, resolvedVerNum);
        const resolvedFilename = resolveMarkdownSaveFilename(
          latestDoc,
          loaded.version.filename,
        );
        probedVersionFilenameRef.current = {
          documentId: targetDocId,
          versionId: latestVersionId,
          filename: resolvedFilename,
          observedPropTitle: observedPropTitleAtProbe,
        };
        replaceRemoteUpdate({
          documentId: targetDocId,
          latestFilename: resolvedFilename,
          observedPropTitle: observedPropTitleAtProbe,
          preview: loaded,
          versionId: latestVersionId,
          versionNumber: resolvedVerNum,
        });
      } catch {
        // Best-effort probe; editor still shows the conflict message and retains the draft.
      }
    },
    [
      client,
      hasUnsavedDraft,
      isStaleVersion,
      recordKnownVersion,
      replaceRemoteUpdate,
    ],
  );

  const isPinnedVersion = pinnedVersion ?? Boolean(requestedVersionId);
  const isHistoricalVersion = Boolean(
    requestedVersionId && requestedVersionId !== node.current_version?.id,
  );
  const resolvedFilename = preview?.version.filename ?? displayName;
  const desktopActions = useDesktopArtifactFileActions({
    disabled: !preview,
    documentId,
    filename: resolvedFilename,
    mediaType: preview?.version.media_type,
    ...(isHistoricalVersion ? { versionId } : {}),
  });
  const download = useFileDownload({
    download:
      preview && !desktopActions
        ? async ({ onProgress, signal }) =>
            isHistoricalVersion
              ? downloadArtifactPreview({
                  client,
                  onProgress,
                  preview,
                  signal,
                })
              : (
                  await client.downloadLatestDocument(documentId, {
                    onProgress,
                    signal,
                  })
                ).blob
        : undefined,
    filename: resolvedFilename,
    resetKey: `${documentId}:${versionId ?? ""}`,
    sizeBytes: isHistoricalVersion ? preview?.version.size_bytes : undefined,
  });

  const effectiveDownloadState = desktopActions
    ? desktopActions.downloadState
    : download.state;
  const effectiveOnDownload = desktopActions
    ? desktopActions.downloadFile
    : download.start;
  const effectiveOnCancel = desktopActions ? undefined : download.cancel;

  const downloadError =
    effectiveDownloadState.status === "error"
      ? (effectiveDownloadState.errorMessage ?? t(m.downloadFailed))
      : null;

  const resolvedTenantId = tenantId ?? fullDocument?.tenant_id;
  const resolvedRoomId =
    roomId ??
    (Array.isArray(fullDocument?.from)
      ? fullDocument.from.find((source) => source?.binding_kind === "room")
          ?.context_id
      : undefined);
  const latestVersionNumber =
    preview?.version.version_number ?? incomingVersionNumber;
  const lastViewedSession = useArtifactLastViewedSession({
    artifactId: documentId,
    disabled: isHistoricalVersion || Boolean(error) || !preview,
    latestVersionNumber,
    roomId: resolvedRoomId,
    tenantId: resolvedTenantId,
  });
  const diffable = isDiffableArtifactKind(preview?.decision.kind);
  const diffActive =
    diffable && diffModeScope.documentId === documentId && diffModeScope.active;
  const canShowDiffToggle = Boolean(
    preview &&
    diffable &&
    ((latestVersionNumber ?? 0) > 1 ||
      lastViewedSession.baselineVersionNumber !== null),
  );
  const toggleDiffMode = useCallback(
    (next: boolean) => {
      setDiffModeScope({ active: next, documentId });
    },
    [documentId],
  );

  const isDarkTheme = useTheme().resolved === "dark";
  const usesNativeHtmlView =
    !error &&
    preview?.decision.kind === "html" &&
    htmlPreviewEngine === "native" &&
    Boolean(desktopArtifactPreview()) &&
    isHttpDocumentPreviewUrl(preview.previewUrl);

  const sidebarOverlaySpec: DesktopArtifactPreviewOverlaySpec | null =
    variant === "sidebar" && usesNativeHtmlView
      ? buildAttachmentOverlaySpec({
          dark: isDarkTheme,
          desktopActions,
          downloadState: effectiveDownloadState,
          hasDownloadHandler: Boolean(effectiveOnDownload),
          hasCancelHandler: Boolean(effectiveOnCancel),
          hasOpenDocument: Boolean(openDocumentHref),
          hasPreview: Boolean(preview),
          t,
        })
      : null;

  function handleOverlayAction(actionId: string) {
    if (actionId === "open-default") {
      desktopActions?.openWithDefaultApp();
      return;
    }
    if (actionId === "reveal") {
      desktopActions?.revealInFolder();
      return;
    }
    if (actionId === "cancel-download") {
      effectiveOnCancel?.();
      return;
    }
    if (actionId === "download") {
      effectiveOnDownload?.();
      return;
    }
    if (actionId === "open-document" && openDocumentHref) {
      if (onOpenDocument) {
        onOpenDocument();
      } else {
        window.location.assign(openDocumentHref);
      }
    }
  }

  function performClose() {
    lastViewedSession.commitViewed();
    activeTransferRef.current?.abort();
    effectiveOnCancel?.();
    onClose?.();
  }

  function close() {
    if (leaveGuardRef.current?.hasUnsavedChanges()) {
      leaveGuardRef.current.requestLeave(performClose);
      return;
    }
    performClose();
  }

  const isWikiPage =
    Array.isArray(fullDocument?.from) &&
    fullDocument.from.some((source) => source?.binding_kind === "wiki_page");
  const isInvalidUtf8 = preview?.utf8Valid === false;
  const canEditMarkdownPreview =
    Boolean(preview) &&
    preview?.decision.kind === "markdown" &&
    !isInvalidUtf8 &&
    !isPinnedVersion &&
    !isHistoricalVersion &&
    Boolean(fullDocument) &&
    !isWikiPage &&
    fullDocument?.status === "active" &&
    Boolean(fullDocument?.capabilities?.write) &&
    fullDocument?.format === "markdown" &&
    Boolean(preview?.version.id ?? versionId);

  const handleRefreshPreviewSession = () => {
    const targetVersionId = preview?.version.id ?? versionId;
    if (preview?.decision.kind === "markdown" && targetVersionId) {
      const targetDocId = documentId;
      const refreshGen = ++sessionRefreshGenRef.current;
      void refreshArtifactPreviewSession(client, targetVersionId)
        .then((session) => {
          if (
            !mountedRef.current ||
            refreshGen !== sessionRefreshGenRef.current ||
            loadedScopeRef.current?.documentId !== targetDocId ||
            loadedScopeRef.current?.versionId !== targetVersionId
          ) {
            return;
          }
          setBackgroundLoadError((current) =>
            current?.source === "session-refresh" ? null : current,
          );
          setPreview((current) => {
            if (!current || current.version.id !== targetVersionId) {
              return current;
            }
            return {
              ...current,
              expiresAt: session.expires_at,
              previewUrl: session.preview_url,
            };
          });
          setSessionRefreshCount((count) => count + 1);
        })
        .catch(() => {
          if (
            !mountedRef.current ||
            refreshGen !== sessionRefreshGenRef.current
          ) {
            return;
          }
          if (hasUnsavedDraft()) {
            setBackgroundLoadError((current) =>
              current?.source === "version-load"
                ? current
                : {
                    message: translate(
                      markdownPreviewGuardMessages.backgroundRefreshFailed,
                    ),
                    source: "session-refresh",
                  },
            );
          } else {
            lastSavedRef.current = null;
            setLoadAttempt((attempt) => attempt + 1);
          }
        });
      return;
    }
    lastSavedRef.current = null;
    setLoadAttempt((attempt) => attempt + 1);
  };

  const resolveEffectiveSaveFilename = (
    targetDocId: string,
    expectedVersionId: string,
    activeDoc: TeamHubDocument,
    fallbackVersionFilename: string | undefined,
    conflictInfo?: {
      readonly latestFilename: string;
      readonly observedPropTitle: string;
    },
  ): string => {
    const currentPropDoc = activeDoc;
    const propMatchesVersion =
      (currentPropDoc.current_version?.id ??
        currentNodeRef.current.current_version?.id) === expectedVersionId;
    const probed = probedVersionFilenameRef.current;
    if (
      probed &&
      probed.documentId === targetDocId &&
      probed.versionId === expectedVersionId
    ) {
      if (
        propMatchesVersion &&
        currentPropDoc.title !== probed.observedPropTitle
      ) {
        return resolveMarkdownSaveFilename(
          currentPropDoc,
          fallbackVersionFilename,
        );
      }
      return probed.filename;
    }
    if (conflictInfo) {
      if (
        propMatchesVersion &&
        currentPropDoc.title !== conflictInfo.observedPropTitle
      ) {
        return resolveMarkdownSaveFilename(
          currentPropDoc,
          fallbackVersionFilename,
        );
      }
      return conflictInfo.latestFilename;
    }
    return resolveMarkdownSaveFilename(currentPropDoc, fallbackVersionFilename);
  };

  const performSaveMarkdown = async (
    nextMarkdown: string,
    options?: {
      readonly expectedCurrentVersionId?: string;
      readonly conflictFilenameInfo?: {
        readonly latestFilename: string;
        readonly observedPropTitle: string;
      };
    },
  ) => {
    const targetDocId = documentId;
    const startScopeGen = scopeGenRef.current;
    const activeDoc = currentFullDocumentRef.current;
    const expectedCurrentVersionId =
      options?.expectedCurrentVersionId ??
      (loadedScopeRef.current?.documentId === targetDocId
        ? loadedScopeRef.current.versionId
        : undefined) ??
      preview?.version.id ??
      versionId;
    if (!expectedCurrentVersionId || !activeDoc) {
      throw new Error(translate(m.noPublishedVersion));
    }
    const saveFilename = resolveEffectiveSaveFilename(
      targetDocId,
      expectedCurrentVersionId,
      activeDoc,
      preview?.version.filename,
      options?.conflictFilenameInfo,
    );
    let savedVersion: TeamHubDocumentVersion;
    try {
      savedVersion = await saveMarkdownDocumentVersion({
        client,
        documentId: targetDocId,
        expectedCurrentVersionId,
        filename: saveFilename,
        markdown: nextMarkdown,
        representationFormat: activeDoc.format,
      });
    } catch (saveError) {
      if (
        saveError instanceof TeamHubError &&
        (saveError.status === 409 || saveError.code === "VERSION_CONFLICT")
      ) {
        void probeRemoteConflictVersion(targetDocId);
      }
      throw saveError;
    }

    if (!mountedRef.current || currentDocIdRef.current !== targetDocId) {
      return;
    }

    if (scopeGenRef.current !== startScopeGen) {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: translate(m.previewLoadFailed),
        status: 409,
      });
    }

    // Never allow a late save response (e.g. v2) to clear an already-known
    // newer remote conflict (e.g. v3) or downgrade cached metadata back to v2.
    const existingRemote = remoteUpdateRef.current;
    const highest = highestKnownVersionRef.current;
    const remoteIsUnrelatedNewer = Boolean(
      existingRemote &&
      existingRemote.documentId === targetDocId &&
      existingRemote.versionId !== savedVersion.id &&
      existingRemote.versionId !== expectedCurrentVersionId &&
      (existingRemote.versionNumber === undefined ||
        existingRemote.versionNumber >= savedVersion.version_number),
    );
    const highestIsNewer = Boolean(
      highest &&
      highest.documentId === targetDocId &&
      highest.versionId !== savedVersion.id &&
      highest.versionNumber > savedVersion.version_number,
    );

    if (remoteIsUnrelatedNewer || highestIsNewer) {
      throw new TeamHubError({
        code: "VERSION_CONFLICT",
        message: translate(m.previewLoadFailed),
        status: 409,
      });
    }

    probeGenRef.current += 1;
    recordKnownVersion(
      targetDocId,
      savedVersion.id,
      savedVersion.version_number,
    );
    probedVersionFilenameRef.current = null;
    loadedScopeRef.current = {
      documentId: targetDocId,
      versionId: savedVersion.id,
    };
    lastSavedRef.current = {
      documentId: targetDocId,
      markdown: nextMarkdown,
      version: savedVersion,
    };
    setBackgroundLoadError(null);
    replaceRemoteUpdate(null);
    setPreview((current) =>
      current
        ? {
            ...current,
            textContent: nextMarkdown,
            version: savedVersion,
          }
        : current,
    );
    onVersionSaved?.(savedVersion);
  };

  const remoteConflict: MarkdownRemoteConflict | undefined =
    remoteUpdate && remoteUpdate.documentId === documentId
      ? {
          latestMarkdown: remoteUpdate.preview.textContent ?? "",
          latestVersionId: remoteUpdate.versionId,
          latestVersionNumber: remoteUpdate.versionNumber,
          onAdoptLatest: () => {
            const adopted = remoteUpdateRef.current;
            if (!adopted || adopted.documentId !== documentId) return;
            replaceRemoteUpdate(null, true);
            setBackgroundLoadError(null);
            lastSavedRef.current = null;
            isDirtyRef.current = false;
            scopeGenRef.current += 1;
            probeGenRef.current += 1;
            recordKnownVersion(
              documentId,
              adopted.versionId,
              adopted.versionNumber,
            );
            loadedScopeRef.current = {
              documentId,
              versionId: adopted.versionId,
            };
            probedVersionFilenameRef.current = {
              documentId,
              versionId: adopted.versionId,
              filename: adopted.latestFilename,
              observedPropTitle: adopted.observedPropTitle,
            };
            replaceActivePreview(adopted.preview);
          },
          onOverwriteSave: (nextMarkdown: string) =>
            performSaveMarkdown(nextMarkdown, {
              expectedCurrentVersionId: remoteUpdate.versionId,
              conflictFilenameInfo: {
                latestFilename: remoteUpdate.latestFilename,
                observedPropTitle: remoteUpdate.observedPropTitle,
              },
            }),
        }
      : undefined;

  return (
    <section className="group/artifact relative flex h-full w-full flex-col overflow-hidden bg-app-surface">
      {variant === "sidebar" ? (
        usesNativeHtmlView ? (
          <div className="shrink-0">
            <FileDownloadProgressBar
              filename={displayName}
              state={effectiveDownloadState}
            />
          </div>
        ) : (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10">
            <FileDownloadProgressBar
              filename={displayName}
              state={effectiveDownloadState}
            />
          </div>
        )
      ) : (
        <ArtifactPreviewHeader
          canShowDiffToggle={canShowDiffToggle}
          client={client}
          desktopActions={desktopActions}
          diffActive={diffActive}
          documentActions={documentActions}
          displayName={displayName}
          downloadState={effectiveDownloadState}
          fullScreen={fullScreen}
          onCancelDownload={effectiveOnCancel}
          onClose={onClose ? close : undefined}
          onDownload={effectiveOnDownload}
          onToggleDiff={toggleDiffMode}
          openDocumentHref={openDocumentHref}
          onToggleFullScreen={onToggleFullScreen}
          preview={preview}
        />
      )}

      {!error && preview && lastViewedSession.baselineVersionNumber !== null ? (
        <ArtifactChangeBanner
          baselineVersionNumber={lastViewedSession.baselineVersionNumber}
          client={client}
          currentText={preview.textContent}
          currentVersion={preview.version}
          diffActive={diffActive}
          diffable={diffable}
          documentId={documentId}
          onMarkAsRead={lastViewedSession.markAsRead}
          onOpenDiff={() => toggleDiffMode(true)}
        />
      ) : null}

      {!error &&
      preview &&
      (downloadError || desktopActions?.actionError) &&
      preview.decision.kind !== "download" ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          role="alert"
        >
          <span className="truncate">
            {desktopActions?.actionError?.message ?? downloadError}
          </span>
          {desktopActions?.actionError?.canRevealFallback ? (
            <Button
              onClick={() => {
                desktopActions.dismissError();
                desktopActions.revealInFolder();
              }}
              size="compact"
              tone="ghost"
            >
              <Icon icon={Folder01Icon} size={14} />
              {desktopActions.revealLabel}
            </Button>
          ) : effectiveOnDownload ? (
            <Button onClick={effectiveOnDownload} size="compact" tone="ghost">
              <Icon icon={RefreshIcon} size={14} />
              {t(m.retryDownload)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {!error && preview ? (
        <PreviewSessionExpiryNotice
          expiresAt={preview.expiresAt}
          key={`${preview.previewUrl ?? ""}:${sessionRefreshCount}`}
          onRefresh={handleRefreshPreviewSession}
        />
      ) : null}
      {!error && backgroundLoadError ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1.5 text-xs text-destructive sm:px-4"
          data-error-source={backgroundLoadError.source}
          data-testid="md-preview-refresh-error"
          role="alert"
        >
          <span>{backgroundLoadError.message}</span>
          {versionId ? (
            <Button
              onClick={() => {
                if (backgroundLoadError.source === "session-refresh") {
                  handleRefreshPreviewSession();
                  return;
                }
                setBackgroundLoadError(null);
                setLoadAttempt((attempt) => attempt + 1);
              }}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(markdownPreviewGuardMessages.retryRefresh)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!error && preview?.decision.kind === "markdown" && isInvalidUtf8 ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-warning sm:px-4"
          data-testid="md-invalid-utf8-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
          <span>{t(markdownPreviewGuardMessages.invalidEncodingReadOnly)}</span>
        </div>
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {variant === "sidebar" && !usesNativeHtmlView ? (
          <ArtifactPreviewSidebarActions
            canShowDiffToggle={canShowDiffToggle}
            client={client}
            desktopActions={desktopActions}
            diffActive={diffActive}
            displayName={displayName}
            downloadState={effectiveDownloadState}
            onCancelDownload={effectiveOnCancel}
            onDownload={effectiveOnDownload}
            onToggleDiff={toggleDiffMode}
            openDocumentHref={openDocumentHref}
            preview={preview}
          />
        ) : null}
        {diffActive && preview ? (
          <ArtifactDiffViewLoader
            canRestore={Boolean(
              fullDocument &&
              fullDocument.status === "active" &&
              fullDocument.capabilities?.write &&
              !isWikiPage,
            )}
            client={client}
            currentText={preview.textContent}
            currentVersion={preview.version}
            documentId={documentId}
            fullDocument={fullDocument}
            initialBaselineVersionNumber={
              lastViewedSession.baselineVersionNumber
            }
            onVersionRestored={(restoredVersion, restoredText) => {
              setDiffModeScope({ active: false, documentId });
              recordKnownVersion(
                documentId,
                restoredVersion.id,
                restoredVersion.version_number,
              );
              loadedScopeRef.current = {
                documentId,
                versionId: restoredVersion.id,
              };
              lastSavedRef.current = {
                documentId,
                markdown: restoredText,
                version: restoredVersion,
              };
              setPreview((current) =>
                current
                  ? {
                      ...current,
                      textContent: restoredText,
                      version: restoredVersion,
                    }
                  : current,
              );
              lastViewedSession.markAsRead(restoredVersion.version_number);
              onVersionSaved?.(restoredVersion);
            }}
          />
        ) : (
          <ArtifactReadingViewport
            position={
              preview && ["text", "markdown"].includes(preview.decision.kind)
                ? preview.readingPosition
                : undefined
            }
          >
            {error ? (
              <PreviewFallback
                description={error}
                desktopActions={preview ? desktopActions : undefined}
                downloadError={downloadError}
                downloadState={effectiveDownloadState}
                filename={displayName}
                onCancelDownload={effectiveOnCancel}
                onDownload={preview ? effectiveOnDownload : undefined}
                onRetry={
                  versionId
                    ? () => setLoadAttempt((attempt) => attempt + 1)
                    : undefined
                }
              />
            ) : !preview ? (
              <div
                className="flex h-full items-center justify-center gap-2 text-sm text-app-muted"
                role="status"
              >
                <Spinner size={16} />
                {t(m.loadingPreview)}
              </div>
            ) : preview.decision.kind === "download" ? (
              <PreviewFallback
                description={
                  desktopActions && !desktopActions.blockedExecutable
                    ? t(m.desktopPreviewFallbackDescription)
                    : (preview.decision.reason ?? t(m.previewUnavailable))
                }
                desktopActions={desktopActions}
                downloadError={downloadError}
                downloadState={effectiveDownloadState}
                filename={preview.version.filename}
                onCancelDownload={effectiveOnCancel}
                onDownload={effectiveOnDownload}
              />
            ) : canEditMarkdownPreview ? (
              <MarkdownPreviewEditorLoader
                ariaLabel={preview.version.filename}
                assetBaseUrl={preview.previewUrl}
                documentId={documentId}
                initialMarkdown={preview.textContent ?? ""}
                leaveGuardRef={leaveGuardRef}
                onDirtyChange={(dirty) => {
                  isDirtyRef.current = dirty;
                }}
                onSave={(nextMarkdown) => performSaveMarkdown(nextMarkdown)}
                remoteConflict={remoteConflict}
                resetKey={documentId}
              />
            ) : (
              <ArtifactContentRendererLoader
                blob={preview.blob}
                documentId={documentId}
                documentVersionId={preview.version.id}
                filename={preview.version.filename}
                hidden={hidden}
                htmlPreviewEngine={htmlPreviewEngine}
                kind={preview.decision.kind}
                mediaType={resolveArtifactPreviewMediaType(
                  preview.version.filename,
                  preview.version.media_type,
                )}
                objectUrl={preview.objectUrl}
                onError={setError}
                onHtmlPreviewEngineChange={setHtmlPreviewEngine}
                onOverlayAction={
                  sidebarOverlaySpec ? handleOverlayAction : undefined
                }
                overlaySpec={sidebarOverlaySpec}
                previewRefreshKey={appliedLoadAttempt}
                previewUrl={preview.previewUrl}
                sourceSizeBytes={preview.sourceSizeBytes}
                readingPosition={preview.readingPosition}
                textContent={preview.textContent}
                versionId={preview.version.id ?? versionId}
              />
            )}
          </ArtifactReadingViewport>
        )}
      </div>
      {desktopActions?.feedbackToast && typeof document !== "undefined"
        ? createPortal(
            <div aria-live="polite" className="folder-deck-toast" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{desktopActions.feedbackToast}</span>
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}

// ratchet-ok: upstream Batch 2A attachment overlay spec builder preserved intact for future merges
function buildAttachmentOverlaySpec({
  dark,
  desktopActions,
  downloadState,
  hasCancelHandler,
  hasDownloadHandler,
  hasOpenDocument,
  hasPreview,
  t,
}: {
  dark: boolean;
  desktopActions?: DesktopArtifactFileActions;
  downloadState: FileDownloadState;
  hasCancelHandler: boolean;
  hasDownloadHandler: boolean;
  hasOpenDocument: boolean;
  hasPreview: boolean;
  t: ReturnType<typeof useT>;
}): DesktopArtifactPreviewOverlaySpec {
  const isDownloading =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isDownloading;

  const buttons: DesktopArtifactPreviewOverlayButton[] = [];
  const menuItems: DesktopArtifactPreviewMenuItem[] = [];

  if (showOpenDefault && desktopActions) {
    buttons.push({
      id: "open-default",
      icon: desktopActions.openingDefault ? "spinner" : "open-default",
      label: t(m.openWithDefaultApp),
      disabled: !hasPreview || desktopActions.openingDefault,
    });
  }

  if (showRevealInPlace && desktopActions) {
    buttons.push({
      id: "reveal",
      icon: desktopActions.revealing ? "spinner" : "reveal",
      label: desktopActions.revealLabel,
      disabled: desktopActions.revealing,
    });
  } else if (isDownloading) {
    buttons.push(
      hasCancelHandler
        ? {
            id: "cancel-download",
            icon: "cancel",
            label: t(m.cancelDownload),
          }
        : {
            id: "downloading",
            icon: "spinner",
            label: t(m.downloading),
            disabled: true,
          },
    );
  } else {
    buttons.push({
      id: "download",
      icon: downloadState.status === "error" ? "retry" : "download",
      label:
        downloadState.status === "error"
          ? t(m.retryDownload)
          : downloadState.status === "done"
            ? t(m.downloadAgain)
            : t(m.download),
      disabled: !hasPreview || !hasDownloadHandler,
    });
  }

  if (hasOpenDocument) {
    menuItems.push({
      id: "open-document",
      icon: "open-document",
      label: t(m.openDocument),
    });
  }
  if (showOpenDefault && desktopActions) {
    menuItems.push({
      id: "open-default",
      icon: desktopActions.openingDefault ? "spinner" : "open-default",
      label: t(m.openWithDefaultApp),
      disabled: !hasPreview || desktopActions.openingDefault,
    });
  }
  if (showRevealInPlace && desktopActions) {
    menuItems.push({
      id: "reveal",
      icon: desktopActions.revealing ? "spinner" : "reveal",
      label: desktopActions.revealLabel,
      disabled: desktopActions.revealing,
    });
  } else if (isDownloading) {
    menuItems.push({
      id: hasCancelHandler ? "cancel-download" : "downloading",
      icon: hasCancelHandler ? "cancel" : "spinner",
      label: hasCancelHandler ? t(m.cancelDownload) : t(m.downloading),
      disabled: !hasCancelHandler,
    });
  } else {
    menuItems.push({
      id: "download",
      icon: downloadState.status === "error" ? "retry" : "download",
      label:
        downloadState.status === "error"
          ? t(m.retryDownload)
          : downloadState.status === "done"
            ? t(m.downloadAgain)
            : t(m.download),
      disabled: !hasPreview || !hasDownloadHandler,
    });
  }

  return {
    buttons,
    menuItems,
    moreLabel: t(m.moreActions),
    keepVisible:
      isDownloading ||
      downloadState.status === "error" ||
      Boolean(downloadState.justCompleted) ||
      Boolean(desktopActions?.openingDefault) ||
      Boolean(desktopActions?.revealing),
    dark,
  };
}

function ArtifactPreviewSidebarActions({
  canShowDiffToggle,
  client,
  desktopActions,
  diffActive,
  displayName,
  downloadState,
  onCancelDownload,
  onDownload,
  onToggleDiff,
  openDocumentHref,
  preview,
}: {
  canShowDiffToggle: boolean;
  client: ReturnType<typeof useTeamHubRuntime>["client"];
  desktopActions?: DesktopArtifactFileActions;
  diffActive: boolean;
  displayName: string;
  downloadState: FileDownloadState;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  onToggleDiff: (next: boolean) => void;
  openDocumentHref?: string;
  preview: LoadedArtifactPreview | null;
}) {
  const t = useT();
  const isDownloading =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const keepVisible =
    isDownloading ||
    downloadState.status === "error" ||
    Boolean(downloadState.justCompleted) ||
    Boolean(desktopActions?.openingDefault) ||
    Boolean(desktopActions?.revealing);
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isDownloading;

  const utilityButtons = (
    <>
      <ArtifactExportMenu
        client={client}
        compact
        displayName={displayName}
        preview={preview}
      />
      {openDocumentHref ? (
        <a
          aria-label={t(m.openDocument)}
          className="flex size-8 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          href={openDocumentHref}
          title={t(m.openDocument)}
        >
          <Icon icon={File01Icon} size={14} />
        </a>
      ) : null}
      {showOpenDefault && desktopActions ? (
        <button
          aria-label={t(m.openFileWithDefaultApp, { name: displayName })}
          className="flex size-8 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-40"
          data-preview-open-default
          disabled={!preview || desktopActions.openingDefault}
          onClick={desktopActions.openWithDefaultApp}
          title={t(m.openWithDefaultApp)}
          type="button"
        >
          {desktopActions.openingDefault ? (
            <Spinner size={14} />
          ) : (
            <Icon icon={LinkSquare02Icon} size={14} />
          )}
        </button>
      ) : null}
      {showRevealInPlace && desktopActions ? (
        <button
          aria-label={desktopActions.revealLabel}
          className="flex size-8 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:pointer-events-none disabled:opacity-40"
          data-preview-reveal-folder
          disabled={desktopActions.revealing}
          onClick={desktopActions.revealInFolder}
          title={desktopActions.revealLabel}
          type="button"
        >
          {desktopActions.revealing ? (
            <Spinner size={14} />
          ) : (
            <Icon icon={Folder01Icon} size={14} />
          )}
        </button>
      ) : (
        <FileDownloadActionButton
          className="size-8 text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:ring-app-focus"
          compact
          disabled={!preview || !onDownload}
          filename={displayName}
          onCancel={onCancelDownload}
          onDownload={() => onDownload?.()}
          state={downloadState}
        />
      )}
    </>
  );

  // Dock actions into an in-flow utility strip during diff mode and HTML
  // workbench previews so they never overlap the diff toolbar or
  // HtmlArtifactWorkbench's top controls.
  const dockActions = diffActive || preview?.decision.kind === "html";
  if (dockActions) {
    return (
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-app-border bg-app-surface px-3 py-1.5"
        data-layout="docked"
        data-preview-sidebar-actions="docked"
        data-testid="artifact-sidebar-actions"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {canShowDiffToggle ? (
            <ArtifactViewModeToggle
              diffActive={diffActive}
              onToggleDiff={onToggleDiff}
            />
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {utilityButtons}
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        keepVisible
          ? "absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-popover p-0.5 opacity-100 shadow-md transition-opacity"
          : "absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md bg-popover p-0.5 opacity-0 shadow-md transition-opacity group-hover/artifact:opacity-100 focus-within:opacity-100"
      }
      data-layout="floating"
      data-preview-sidebar-actions="floating"
      data-testid="artifact-sidebar-actions"
    >
      {canShowDiffToggle ? (
        <ArtifactViewModeToggle
          compact
          diffActive={diffActive}
          onToggleDiff={onToggleDiff}
        />
      ) : null}
      {utilityButtons}
    </div>
  );
}

function ArtifactPreviewHeader({
  canShowDiffToggle,
  client,
  desktopActions,
  diffActive,
  documentActions,
  displayName,
  downloadState,
  fullScreen,
  onCancelDownload,
  onClose,
  onDownload,
  onToggleDiff,
  openDocumentHref,
  onToggleFullScreen,
  preview,
}: {
  canShowDiffToggle: boolean;
  client: ReturnType<typeof useTeamHubRuntime>["client"];
  desktopActions?: DesktopArtifactFileActions;
  diffActive: boolean;
  documentActions?: RoomDocumentMenuActions;
  displayName: string;
  downloadState: FileDownloadState;
  fullScreen?: boolean;
  onCancelDownload?: () => void;
  onClose?: () => void;
  onDownload?: () => void;
  onToggleDiff: (next: boolean) => void;
  openDocumentHref?: string;
  onToggleFullScreen?: () => void;
  preview: LoadedArtifactPreview | null;
}) {
  const t = useT();
  const isDownloading =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isDownloading;

  return (
    <header className="relative flex h-[58px] shrink-0 items-center justify-between gap-3 px-3 sm:px-4">
      <div className="min-w-0">
        <h2 className="truncate text-sm font-semibold">{displayName}</h2>
        {preview ? (
          <p className="mt-0.5 truncate text-[12px] text-app-subtle">
            {t(m.versionDetails, {
              mediaType: preview.version.media_type,
              size: formatBytes(preview.version.size_bytes),
              version: preview.version.version_number,
            })}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {canShowDiffToggle ? (
          <ArtifactViewModeToggle
            diffActive={diffActive}
            onToggleDiff={onToggleDiff}
          />
        ) : null}
        <ArtifactExportMenu
          client={client}
          displayName={displayName}
          preview={preview}
        />
        {openDocumentHref ? (
          <a
            aria-label={t(m.openDocument)}
            className="ui-button-icon relative inline-flex shrink-0 items-center justify-center border border-transparent bg-transparent text-app-muted transition-colors duration-150 hover:bg-app-selected hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus focus-visible:ring-offset-1"
            href={openDocumentHref}
            title={t(m.openDocument)}
          >
            <Icon icon={LinkSquare02Icon} />
          </a>
        ) : null}
        {documentActions ? (
          <DocumentActionsMenu actions={documentActions} />
        ) : null}
        {showOpenDefault && desktopActions ? (
          <>
            <button
              aria-label={t(m.openFileWithDefaultApp, { name: displayName })}
              className="artifact-hdr-btn"
              data-preview-open-default
              disabled={!preview || desktopActions.openingDefault}
              onClick={desktopActions.openWithDefaultApp}
              type="button"
            >
              {desktopActions.openingDefault ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={LinkSquare02Icon} size={14} />
              )}
              <span>{t(m.openWithDefaultAppShort)}</span>
            </button>
            <span aria-hidden="true" className="artifact-hdr-divider" />
          </>
        ) : null}
        {showRevealInPlace && desktopActions ? (
          <span className="artifact-hdr-tip-wrap">
            <button
              aria-label={desktopActions.revealLabel}
              className="ui-button-icon relative inline-flex shrink-0 items-center justify-center font-medium text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-accent hover:text-foreground active:scale-(--chat-press-scale) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none motion-reduce:active:scale-100"
              data-preview-reveal-folder
              disabled={desktopActions.revealing}
              onClick={desktopActions.revealInFolder}
              type="button"
            >
              {desktopActions.revealing ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={Folder01Icon} size={16} />
              )}
            </button>
            <span className="artifact-hdr-tip" role="tooltip">
              {desktopActions.revealLabel}
            </span>
          </span>
        ) : desktopActions ? (
          <span className="artifact-hdr-tip-wrap">
            <FileDownloadActionButton
              disabled={!preview || !onDownload}
              filename={displayName}
              onCancel={onCancelDownload}
              onDownload={() => onDownload?.()}
              state={downloadState}
              suppressTitle
            />
            <span className="artifact-hdr-tip" role="tooltip">
              {t(isDownloading ? m.downloading : m.download)}
            </span>
          </span>
        ) : (
          <FileDownloadActionButton
            disabled={!preview || !onDownload}
            filename={displayName}
            onCancel={onCancelDownload}
            onDownload={() => onDownload?.()}
            state={downloadState}
          />
        )}
        {onToggleFullScreen ? (
          <span className="hidden sm:block">
            <Button
              aria-label={t(fullScreen ? m.exitFullScreen : m.openFullScreen)}
              onClick={onToggleFullScreen}
              size="icon"
              title={t(fullScreen ? m.exitFullScreen : m.fullScreen)}
              tone="ghost"
            >
              {fullScreen ? (
                <Icon icon={ArrowShrink02Icon} />
              ) : (
                <Icon icon={ArrowExpand01Icon} />
              )}
            </Button>
          </span>
        ) : null}
        {onClose ? (
          <Button
            aria-label={t(m.closeFilePreview)}
            data-voice-close
            onClick={onClose}
            size="icon"
            title={t(commonMessages.close)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} />
          </Button>
        ) : null}
      </div>
      <div className="pointer-events-none absolute inset-x-0 bottom-0">
        <FileDownloadProgressBar filename={displayName} state={downloadState} />
      </div>
    </header>
  );
}

function PreviewFallback({
  description,
  desktopActions,
  downloadError,
  downloadState,
  filename,
  onCancelDownload,
  onDownload,
  onRetry,
}: {
  description: string;
  desktopActions?: DesktopArtifactFileActions;
  downloadError?: string | null;
  downloadState: FileDownloadState;
  filename: string;
  onCancelDownload?: () => void;
  onDownload?: () => void;
  onRetry?: () => void;
}) {
  const t = useT();
  const isActive =
    downloadState.status === "preparing" ||
    downloadState.status === "downloading";
  const isDone = downloadState.status === "done";
  const progressText = formatFileDownloadProgressText(downloadState, t);
  const showOpenDefault =
    Boolean(desktopActions) && !desktopActions!.blockedExecutable;
  const showRevealInPlace =
    Boolean(desktopActions) && desktopActions!.downloaded && !isActive;

  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto flex size-12 items-center justify-center rounded-lg bg-app-rail text-app-muted">
          <Icon icon={FileNotFoundIcon} size={20} />
        </span>
        <h3 className="mt-4 truncate text-sm font-semibold">{filename}</h3>
        <p className="mt-2 text-sm leading-6 text-app-muted">{description}</p>
        {desktopActions?.blockedExecutable ? (
          <p
            className="mt-2 text-xs leading-5 text-app-subtle"
            data-executable-safety-note
          >
            {t(m.executableFallbackNote)}
          </p>
        ) : null}
        {desktopActions?.actionError ? (
          <p className="mt-2 text-xs font-medium text-destructive" role="alert">
            {desktopActions.actionError.message}
          </p>
        ) : downloadError ? (
          <p className="mt-2 text-xs font-medium text-destructive" role="alert">
            {downloadError}
          </p>
        ) : isActive ? (
          <p
            className="mt-2 flex items-center justify-center gap-1.5 text-xs text-app-muted tabular-nums"
            role="status"
          >
            <Spinner size={12} />
            {progressText}
          </p>
        ) : isDone ? (
          <p
            className="mt-2 inline-flex items-center justify-center gap-1 text-xs font-medium text-app-success"
            role="status"
          >
            <Icon icon={Tick02Icon} size={14} />
            {t(m.downloaded)}
          </p>
        ) : null}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {onRetry ? (
            <Button
              aria-label={t(m.retryPreview, { name: filename })}
              onClick={onRetry}
              title={t(m.retryPreview, { name: filename })}
              tone="secondary"
            >
              <Icon icon={RefreshIcon} />
              {t(commonMessages.retry)}
            </Button>
          ) : null}
          {showOpenDefault && desktopActions ? (
            <Button
              data-fallback-open-default
              disabled={desktopActions.openingDefault}
              onClick={desktopActions.openWithDefaultApp}
              tone="primary"
            >
              {desktopActions.openingDefault ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={LinkSquare02Icon} size={15} />
              )}
              {t(
                desktopActions.openingDefault
                  ? m.openingWithDefaultApp
                  : m.openWithDefaultApp,
              )}
            </Button>
          ) : null}
          {showRevealInPlace && desktopActions ? (
            <Button
              data-fallback-reveal-folder
              disabled={desktopActions.revealing}
              onClick={desktopActions.revealInFolder}
              tone={showOpenDefault ? "secondary" : "primary"}
            >
              {desktopActions.revealing ? (
                <Spinner size={14} />
              ) : (
                <Icon icon={Folder01Icon} size={15} />
              )}
              {desktopActions.revealLabel}
            </Button>
          ) : onDownload ? (
            isActive ? (
              onCancelDownload ? (
                <Button
                  aria-label={t(m.cancelDownloadFile, { name: filename })}
                  onClick={onCancelDownload}
                  tone="secondary"
                >
                  <Icon icon={Cancel01Icon} />
                  {t(m.cancelDownload)}
                </Button>
              ) : (
                <Button disabled tone="secondary">
                  <Spinner size={14} />
                  {t(m.downloading)}
                </Button>
              )
            ) : (
              <Button
                onClick={onDownload}
                tone={showOpenDefault ? "secondary" : "primary"}
              >
                <Icon icon={Download04Icon} />
                {t(isDone ? m.downloadAgain : m.download)}
              </Button>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
