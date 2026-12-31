import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { NavigateFunction } from "react-router";

import { documentFileName } from "@/features/library/document-display-name";
import { myDocumentTreeQueryKey } from "@/features/library/library-queries";
import { documentAfterRemoval } from "@/features/library/document-tree-order";
import { removeRecentDocument } from "@/features/library/recent-documents";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubCurrentIdentity,
  TeamHubDocument,
  TeamHubDocumentPlacementNode,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import { documentPageMessages as m } from "./document-page.messages";

import { documentDownloadContent } from "./document-download-content";

const RUNTIME_ERROR_NAME_RE =
  /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error$/;

function safeDocumentActionError(error: unknown, fallback: string): string {
  if (error instanceof Error && RUNTIME_ERROR_NAME_RE.test(error.name)) {
    return fallback;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  return message && !hasUnsafeErrorDetail(message) ? message : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

interface UnifiedDocumentActionsInput {
  client: TeamHubClient;
  closeSession: () => void;
  document: TeamHubDocument | undefined;
  navigate: NavigateFunction;
  queryClient: QueryClient;
  tenantId: string;
}

/** Trash, export, and duplicate actions of the Document page menu. */
export function useUnifiedDocumentActions({
  client,
  closeSession,
  document,
  navigate,
  queryClient,
  tenantId,
}: UnifiedDocumentActionsInput) {
  const [documentActionError, setDocumentActionError] = useState<string | null>(
    null,
  );
  const [duplicatePending, setDuplicatePending] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportPending, setExportPending] = useState(false);
  const [trashConfirmOpen, setTrashConfirmOpen] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashPending, setTrashPending] = useState(false);
  const trashInFlightRef = useRef(false);
  const exportInFlightRef = useRef(false);
  const duplicateInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const libraryPath = `/t/${encodeURIComponent(tenantId)}/library`;

  async function trashDocument() {
    if (!document || trashInFlightRef.current || trashPending) return;
    trashInFlightRef.current = true;
    setTrashPending(true);
    setTrashError(null);
    try {
      await teamHubDone(
        client.api.DELETE("/v0/documents/{documentId}", {
          params: { path: { documentId: document.id } },
        }),
      );
      const accountId = queryClient.getQueryData<TeamHubCurrentIdentity>(
        teamHubIdentityQueryKey,
      )?.account?.id;
      removeRecentDocument(accountId, tenantId, document.id);
      closeSession();
      // Move on to the Document listed next in My pages, as the tree does.
      const nextDocumentId = documentAfterRemoval(
        queryClient.getQueryData<{ items: TeamHubDocumentPlacementNode[] }>(
          myDocumentTreeQueryKey(tenantId),
        )?.items ?? [],
        document.id,
      );
      void navigate(
        nextDocumentId
          ? `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(nextDocumentId)}`
          : libraryPath,
        { replace: true },
      );
      void queryClient.invalidateQueries({
        queryKey: myDocumentTreeQueryKey(tenantId),
      });
    } catch (trashDocumentError) {
      if (mountedRef.current) {
        setTrashError(
          safeDocumentActionError(trashDocumentError, translate(m.trashFailed)),
        );
      }
    } finally {
      trashInFlightRef.current = false;
      setTrashPending(false);
    }
  }

  async function exportDocument() {
    if (!document || exportInFlightRef.current || exportPending) return;
    exportInFlightRef.current = true;
    setExportPending(true);
    setExportError(null);
    try {
      const filename = documentFileName(document).replaceAll(
        /[\\/:*?"<>|]/g,
        "-",
      );
      const content = await documentDownloadContent(client, document.id);
      triggerArtifactDownload(content.blob, filename);
    } catch (exportDocumentError) {
      if (mountedRef.current) {
        setExportError(
          safeDocumentActionError(
            exportDocumentError,
            translate(m.exportFailed),
          ),
        );
      }
    } finally {
      exportInFlightRef.current = false;
      setExportPending(false);
    }
  }

  async function duplicateDocument() {
    if (
      !document ||
      duplicateInFlightRef.current ||
      trashInFlightRef.current ||
      duplicatePending
    ) {
      return;
    }
    duplicateInFlightRef.current = true;
    setDuplicatePending(true);
    setDocumentActionError(null);
    try {
      const duplicate = await teamHubData(
        client.api.POST("/v0/documents/{documentId}/duplicates", {
          params: { path: { documentId: document.id } },
          body: {},
        }),
      );
      if (
        !isPlainObject(duplicate) ||
        typeof duplicate.id !== "string" ||
        !duplicate.id.trim()
      ) {
        throw new Error(translate(m.duplicateFailed));
      }
      closeSession();
      await queryClient.invalidateQueries({
        queryKey: myDocumentTreeQueryKey(tenantId),
      });
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(duplicate.id)}`,
      );
    } catch (duplicateError) {
      if (mountedRef.current) {
        setDocumentActionError(
          safeDocumentActionError(duplicateError, translate(m.duplicateFailed)),
        );
      }
    } finally {
      duplicateInFlightRef.current = false;
      setDuplicatePending(false);
    }
  }

  return {
    documentActionError,
    duplicateDocument,
    duplicatePending,
    exportDocument,
    exportError,
    exportPending,
    setTrashConfirmOpen,
    trashConfirmOpen,
    trashDocument,
    trashError,
    trashPending,
  };
}
