import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { showToast } from "@/components/ui/toast-store";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { saveSnippetToHelperMaterials } from "./helper-contract";
import {
  filterAuthorizedHandoffTargets,
  type HelperProfileSummary,
} from "./helper-model";
export {
  HelperMessageSelectionControl,
  type HelperSnippetDraft,
} from "./helper-selection-control";
import type { HelperSnippetDraft } from "./helper-selection-control";
import { helpersMessages as m } from "./helpers.messages";

/**
 * Dialog that saves a user-authored note or selected conversation snippet into
 * an explicitly chosen authorized active helper's materials.
 */
export function HelperSaveSnippetDialog({
  defaultTargetActorId,
  draft,
  helpers,
  onClose,
  tenantId,
}: {
  readonly defaultTargetActorId?: string;
  readonly draft: HelperSnippetDraft;
  readonly helpers: readonly HelperProfileSummary[];
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();

  const writableHelpers = useMemo(
    () => filterAuthorizedHandoffTargets(helpers),
    [helpers],
  );
  const [topic, setTopic] = useState(() => draft.initialTopic ?? "");
  const [content, setContent] = useState(() => draft.content);
  const [targetActorId, setTargetActorId] = useState(() => {
    if (
      defaultTargetActorId &&
      writableHelpers.some((item) => item.actorId === defaultTargetActorId)
    ) {
      return defaultTargetActorId;
    }
    return (
      writableHelpers.find((item) => item.purpose === "reference")?.actorId ??
      writableHelpers[0]?.actorId ??
      ""
    );
  });

  const targetHelper = writableHelpers.find(
    (item) => item.actorId === targetActorId,
  );

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!targetHelper) {
        throw new Error(t(m.saveSnippetNoTarget));
      }
      return saveSnippetToHelperMaterials(client, queryClient, {
        content: content.trim(),
        sourceLabel: draft.sourceLabel,
        sourceMessageId: draft.sourceMessageId,
        sourceRoomId: draft.sourceRoomId,
        targetAgentActorId: targetHelper.actorId,
        tenantId,
        topic: topic.trim(),
      });
    },
    onSuccess: () => {
      if (targetHelper) {
        showToast({
          message: t(m.saveSnippetSuccess, { target: targetHelper.name }),
          tone: "success",
        });
      }
      onClose();
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || saveMutation.isPending) return;
    saveMutation.mutate();
  }

  const canSubmit =
    topic.trim().length > 0 &&
    content.trim().length > 0 &&
    Boolean(targetHelper);

  return (
    <ModalDialog
      onClose={() => {
        if (!saveMutation.isPending) onClose();
      }}
      size="sm"
      title={t(m.saveSnippetDialogTitle)}
      footer={
        <>
          <Button
            disabled={saveMutation.isPending}
            onClick={onClose}
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!canSubmit}
            form={formId}
            loading={saveMutation.isPending}
            tone="primary"
            type="submit"
          >
            {t(m.saveSnippetSubmit)}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4 px-5 py-4"
        data-testid="helper-save-snippet-dialog"
        id={formId}
        onSubmit={handleSubmit}
      >
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.saveSnippetTopicLabel)}
          </span>
          <input
            className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={80}
            onChange={(event) => setTopic(event.target.value)}
            placeholder={t(m.saveSnippetTopicPlaceholder)}
            type="text"
            value={topic}
          />
        </label>

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.saveSnippetContentLabel)}
          </span>
          <textarea
            className="w-full resize-none rounded-xl border border-input bg-card px-3 py-2 text-sm leading-6 text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={1200}
            onChange={(event) => setContent(event.target.value)}
            placeholder={t(m.saveSnippetContentPlaceholder)}
            rows={4}
            value={content}
          />
        </label>

        {writableHelpers.length > 0 ? (
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-app-ink">
              {t(m.saveSnippetTargetLabel)}
            </span>
            <Select
              aria-label={t(m.saveSnippetTargetLabel)}
              onValueChange={setTargetActorId}
              value={targetActorId}
            >
              {writableHelpers.map((helper) => (
                <SelectItem key={helper.actorId} value={helper.actorId}>
                  {helper.name}
                </SelectItem>
              ))}
            </Select>
          </div>
        ) : (
          <p className="text-xs text-app-muted" role="status">
            {t(m.saveSnippetNoTarget)}
          </p>
        )}

        {draft.sourceLabel ? (
          <p className="text-2xs text-app-muted">
            {t(m.saveSnippetSourceLabel, { source: draft.sourceLabel })}
          </p>
        ) : null}

        {saveMutation.error ? (
          <p className="text-xs text-app-danger" role="alert">
            {saveMutation.error instanceof TeamHubError &&
            saveMutation.error.message
              ? saveMutation.error.message
              : t(m.saveSnippetFailed)}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
