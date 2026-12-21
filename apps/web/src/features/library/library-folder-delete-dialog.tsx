import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubDocumentFolderSummary } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import { libraryMessages as m } from "./library.messages";

export type SharedFolderDeleteMode =
  | "include_deletable_documents"
  | "folder_only";

export function RecursiveDeleteFolderDialog({
  client,
  error,
  folderId,
  initialSummary,
  name,
  onCancel,
  onConfirm,
  pending,
  scope,
  tenantId,
}: {
  client: TeamHubClient;
  error?: string | null;
  folderId: string;
  initialSummary?: TeamHubDocumentFolderSummary;
  name: string;
  onCancel: () => void;
  onConfirm: (options: {
    recursive: boolean;
    mode?: SharedFolderDeleteMode;
  }) => void;
  pending: boolean;
  scope: "owned" | "shared";
  tenantId: string;
}) {
  const t = useT();
  const [sharedMode, setSharedMode] = useState<SharedFolderDeleteMode>(
    "include_deletable_documents",
  );
  const summaryQuery = useQuery<TeamHubDocumentFolderSummary>({
    ...(initialSummary ? { placeholderData: initialSummary } : {}),
    queryFn: () =>
      scope === "owned"
        ? teamHubData(
            client.api.GET(
              "/v0/tenants/{tenantId}/me/document-folders/{placementId}/summary",
              { params: { path: { placementId: folderId, tenantId } } },
            ),
          )
        : teamHubData(
            client.api.GET(
              "/v0/tenants/{tenantId}/me/shared-document-folders/{folderId}/summary",
              { params: { path: { folderId, tenantId } } },
            ),
          ),
    queryKey: ["teamhub", tenantId, "folder-summary", scope, folderId],
    staleTime: 0,
  });

  const summary = summaryQuery.data ?? initialSummary;
  const nonEmpty =
    Boolean(summary) &&
    ((summary?.folder_count ?? 0) > 0 || (summary?.document_count ?? 0) > 0);
  const detailParts: string[] = [];
  if (summary && summary.folder_count > 0) {
    detailParts.push(t(m.selectedFolderCount, { count: summary.folder_count }));
  }
  if (summary && summary.document_count > 0) {
    detailParts.push(t(m.selectedFileCount, { count: summary.document_count }));
  }
  const keptCount = summary
    ? Math.max(0, summary.document_count - summary.deletable_document_count)
    : 0;

  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={
        nonEmpty ? (
          <RichMessage
            message={m.deleteFolderBodyNonEmpty}
            tags={{ name: (text) => <strong>{text}</strong> }}
            values={{ name }}
          />
        ) : (
          <RichMessage
            message={m.deleteFolderBody}
            tags={{ name: (text) => <strong>{text}</strong> }}
            values={{ name }}
          />
        )
      }
      footer={
        <>
          <Button disabled={pending} onClick={onCancel} tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!summary && summaryQuery.isPending}
            loading={pending}
            onClick={() =>
              onConfirm({
                recursive: nonEmpty,
                ...(scope === "shared" && nonEmpty ? { mode: sharedMode } : {}),
              })
            }
            tone="danger"
          >
            {t(m.deleteFolderConfirm)}
          </Button>
        </>
      }
      onClose={() => {
        if (!pending) onCancel();
      }}
      size={nonEmpty && scope === "shared" ? "md" : "sm"}
      title={t(m.deleteFolderTitle)}
    >
      <div className="space-y-3 px-5 py-4">
        {!summary && summaryQuery.isPending ? (
          <div
            className="flex items-center gap-2 text-xs text-app-muted"
            role="status"
          >
            <Spinner size={14} />
            {t(m.deleteFolderLoadingSummary)}
          </div>
        ) : nonEmpty && summary ? (
          <>
            <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-app-body">
              <p className="font-medium text-app-ink">
                {t(m.deleteFolderContains, {
                  details: detailParts.join(", "),
                  size: formatBytes(summary.total_size_bytes),
                })}
              </p>
              {scope === "owned" ? (
                <p className="mt-1 text-app-muted">
                  {t(m.deleteFolderOwnedRecursiveNote)}
                </p>
              ) : null}
            </div>
            {scope === "shared" ? (
              <fieldset className="space-y-2">
                <label
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card p-3 transition-colors hover:border-border-hover has-[:checked]:border-primary has-[:checked]:bg-primary/5"
                  htmlFor="shared-folder-delete-mode-include"
                >
                  <input
                    checked={sharedMode === "include_deletable_documents"}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    disabled={pending}
                    id="shared-folder-delete-mode-include"
                    name="shared-folder-delete-mode"
                    onChange={() =>
                      setSharedMode("include_deletable_documents")
                    }
                    type="radio"
                    value="include_deletable_documents"
                  />
                  <span className="min-w-0 text-xs font-medium text-app-ink">
                    {t(m.deleteSharedFolderOptionInclude)}
                    <span className="mt-0.5 block font-normal text-app-muted">
                      {keptCount > 0
                        ? t(m.deleteSharedFolderOptionIncludePartial, {
                            deletable: summary.deletable_document_count,
                            kept: keptCount,
                            size: formatBytes(summary.total_size_bytes),
                            total: summary.document_count,
                          })
                        : t(m.deleteSharedFolderOptionIncludeAll, {
                            count: summary.deletable_document_count,
                            size: formatBytes(summary.total_size_bytes),
                          })}
                    </span>
                  </span>
                </label>
                <label
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card p-3 transition-colors hover:border-border-hover has-[:checked]:border-primary has-[:checked]:bg-primary/5"
                  htmlFor="shared-folder-delete-mode-folder-only"
                >
                  <input
                    checked={sharedMode === "folder_only"}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    disabled={pending}
                    id="shared-folder-delete-mode-folder-only"
                    name="shared-folder-delete-mode"
                    onChange={() => setSharedMode("folder_only")}
                    type="radio"
                    value="folder_only"
                  />
                  <span className="min-w-0 text-xs font-medium text-app-ink">
                    {t(m.deleteSharedFolderOptionFolderOnly)}
                    <span className="mt-0.5 block font-normal text-app-muted">
                      {t(m.deleteSharedFolderOptionFolderOnlyHint)}
                    </span>
                  </span>
                </label>
              </fieldset>
            ) : null}
          </>
        ) : null}
        {error ? (
          <p className="text-sm text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
