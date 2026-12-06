import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { useCreateWorkItemComment } from "./work-item-queries";
import { workItemsMessages as m } from "./work-items.messages";

export type WorkItemDraftStatus = "clean" | "dirty" | "pending";

/**
 * Adds one Comment to the open Work Item. The text keeps its idempotency key
 * until it changes, so retrying a failed send cannot post it twice.
 */
export function WorkItemCommentComposer({
  onDraftStatusChange,
  tenantId,
  workItemId,
}: {
  onDraftStatusChange: (status: WorkItemDraftStatus) => void;
  tenantId: string;
  workItemId: string;
}) {
  const t = useT();
  const createComment = useCreateWorkItemComment(tenantId, workItemId);
  const [body, setBody] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const intent = useRef<{ body: string; key: string } | undefined>(undefined);
  const submitting = useRef(false);
  const inputId = useId();
  const text = body.trim();
  const draftStatus = createComment.isPending
    ? "pending"
    : text
      ? "dirty"
      : "clean";

  useEffect(() => {
    onDraftStatusChange(draftStatus);
  }, [draftStatus, onDraftStatusChange]);

  useEffect(() => {
    if (createComment.isSuccess) textareaRef.current?.focus();
  }, [createComment.isSuccess]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text || submitting.current) return;
    submitting.current = true;
    if (intent.current?.body !== text) {
      intent.current = { body: text, key: createTeamHubIdempotencyKey() };
    }
    onDraftStatusChange("pending");
    try {
      await createComment.mutateAsync({
        body: text,
        idempotencyKey: intent.current.key,
      });
      // The sent text is done; the next one is a new comment, not a replay.
      intent.current = undefined;
      setBody("");
      onDraftStatusChange("clean");
    } catch {
      // The text and its key stay for a retry; the error line explains why.
      onDraftStatusChange("dirty");
    } finally {
      submitting.current = false;
    }
  }

  return (
    <form className="space-y-2" onSubmit={(event) => void submit(event)}>
      <label
        className="block text-xs font-medium text-app-muted"
        htmlFor={inputId}
      >
        {t(m.addCommentLabel)}
      </label>
      <textarea
        className="block min-h-16 w-full resize-y rounded-lg border border-app-border bg-app-surface px-2.5 py-2 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-app-border-strong focus-visible:ring-2 focus-visible:ring-app-focus"
        disabled={createComment.isPending}
        id={inputId}
        onChange={(event) => setBody(event.target.value)}
        placeholder={t(m.addCommentPlaceholder)}
        ref={textareaRef}
        rows={2}
        value={body}
      />
      <div className="flex justify-end">
        <Button
          data-voice-risk="confirm"
          disabled={!text}
          loading={createComment.isPending}
          size="compact"
          tone="primary"
          type="submit"
        >
          {t(m.submitComment)}
        </Button>
      </div>
      {createComment.error ? (
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {createComment.error instanceof Error && createComment.error.message
            ? createComment.error.message
            : t(m.commentCouldNotBeAdded)}
        </p>
      ) : null}
    </form>
  );
}
