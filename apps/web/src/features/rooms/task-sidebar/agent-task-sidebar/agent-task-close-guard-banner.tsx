import {
  ArrowRight01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import {
  type FormEvent,
  type KeyboardEvent,
  useId,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTranslation } from "@/i18n/use-translation";

import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";

interface AgentTaskCloseGuardBannerProps {
  error: TeamHubError;
  isSubmitting: boolean;
  onDismiss: () => void;
  onForceClose: (reason: string) => void;
  onOpenItem?: (workItemId: string) => void;
}

interface ParsedChildBlocker {
  id?: string;
  label: string;
}

function parseChildReason(reason: string): ParsedChildBlocker {
  const match = /\(([^()\s]+)\)\s*$/.exec(reason);
  if (!match) {
    return { label: reason };
  }
  const label = reason.slice(0, match.index).trim() || reason;
  return { id: match[1], label };
}

export function AgentTaskCloseGuardBanner({
  error,
  isSubmitting,
  onDismiss,
  onForceClose,
  onOpenItem,
}: AgentTaskCloseGuardBannerProps) {
  const { t } = useTranslation();
  const reasonId = useId();
  const [forceFormOpen, setForceFormOpen] = useState(false);
  const [reason, setReason] = useState("");
  const forceTriggerRef = useRef<HTMLButtonElement>(null);

  function collapseForceForm() {
    setForceFormOpen(false);
    setReason("");
    requestAnimationFrame(() => forceTriggerRef.current?.focus());
  }

  function handleForceFormKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    collapseForceForm();
  }

  const details = error.details ?? [];
  const decisionIds = details
    .filter((d) => d.code === "pending_decision")
    .map((d) => d.reason);
  const childBlockers = details
    .filter((d) => d.code === "open_child_work_item")
    .map((d) => parseChildReason(d.reason));
  const activeTaskStatuses = details
    .filter((d) => d.code === "active_task_execution")
    .map((d) => d.reason);
  const hasStructuredDetails =
    decisionIds.length > 0 ||
    childBlockers.length > 0 ||
    activeTaskStatuses.length > 0;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = reason.trim();
    if (!trimmed || isSubmitting) return;
    onForceClose(trimmed);
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-2.5 text-xs text-foreground"
      data-testid="close-guard-banner"
      role="alert"
    >
      <div className="flex items-start gap-1.5">
        <Icon
          className="mt-0.5 shrink-0 text-app-warning"
          icon={InformationCircleIcon}
          size={14}
        />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-foreground">
            {t(m.closeGuardTitle)}
          </p>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
            {hasStructuredDetails
              ? t(m.closeGuardSubtitle)
              : error.message || t(m.closeGuardSubtitle)}
          </p>
        </div>
      </div>

      {hasStructuredDetails ? (
        <ul className="flex flex-col gap-1 pl-5 text-[11px] text-foreground/90">
          {decisionIds.map((decisionId) => (
            <li className="list-disc" key={`dec:${decisionId}`}>
              <span>{t(m.closeGuardPendingDecision, { id: decisionId })}</span>
            </li>
          ))}
          {childBlockers.map((child, idx) => (
            <li className="list-disc" key={`child:${child.id ?? idx}`}>
              {child.id && onOpenItem ? (
                <button
                  className="inline-flex items-center gap-1 text-left font-medium text-foreground underline-offset-2 hover:underline"
                  onClick={() => onOpenItem(child.id!)}
                  type="button"
                >
                  <span>{child.label}</span>
                  <Icon icon={ArrowRight01Icon} size={11} />
                </button>
              ) : (
                <span>{child.label}</span>
              )}
            </li>
          ))}
          {activeTaskStatuses.map((status) => (
            <li className="list-disc" key={`task:${status}`}>
              <span>{t(m.closeGuardActiveTask, { status })}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {!forceFormOpen ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <button
            className="inline-flex h-7 items-center rounded-md border border-(--app-status-warning-border) bg-app-surface px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-voice-risk="never"
            disabled={isSubmitting}
            onClick={() => setForceFormOpen(true)}
            ref={forceTriggerRef}
            type="button"
          >
            {t(m.closeGuardForceAction)}
          </button>
          <button
            className="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            data-voice-close=""
            disabled={isSubmitting}
            onClick={onDismiss}
            type="button"
          >
            {t(m.closeGuardCancel)}
          </button>
        </div>
      ) : (
        <form className="flex flex-col gap-1.5 pt-0.5" onSubmit={handleSubmit}>
          <label
            className="text-[11px] font-medium text-foreground"
            htmlFor={reasonId}
          >
            {t(m.closeGuardForceReasonLabel)}
          </label>
          <textarea
            className="min-h-[56px] w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus:outline-none focus:ring-1 focus:ring-ring"
            disabled={isSubmitting}
            id={reasonId}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={handleForceFormKeyDown}
            placeholder={t(m.closeGuardForceReasonPlaceholder)}
            rows={2}
            value={reason}
          />
          <div className="flex items-center gap-1.5">
            <button
              className="inline-flex h-7 items-center rounded-md bg-[var(--app-danger)] px-2.5 text-xs font-medium text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
              data-voice-risk="never"
              disabled={!reason.trim() || isSubmitting}
              onKeyDown={handleForceFormKeyDown}
              type="submit"
            >
              {t(m.closeGuardConfirmForce)}
            </button>
            <button
              className="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              data-voice-close=""
              disabled={isSubmitting}
              onClick={collapseForceForm}
              onKeyDown={handleForceFormKeyDown}
              type="button"
            >
              {t(m.closeGuardCancel)}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
