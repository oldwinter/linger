import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { desktopPlatform } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentMemoryRevision,
  TeamHubAgentMemoryRevisionSource,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { teamHubQueryRoot } from "../room-queries";
import {
  AGENT_INFO_CARD_SURFACE_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "../task-sidebar/right-sidebar-layout";
import { MemoryReviewPanel } from "./agent-memory-review-panel";
import { memoryReviewMessages } from "./agent-memory-review.messages";
import type { Review } from "./agent-memory-review";
import { agentMemoryMessages } from "./agent-memory.messages";

export function agentMemoryQueryKey(tenantId: string, agentActorId: string) {
  return [...teamHubQueryRoot, tenantId, "agent-memory", agentActorId] as const;
}

export function agentMemoryHistoryQueryKey(
  tenantId: string,
  agentActorId: string,
) {
  return [
    ...teamHubQueryRoot,
    tenantId,
    "agent-memory-history",
    agentActorId,
  ] as const;
}

export function agentMemoryQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentActorId: string,
) {
  return queryOptions({
    queryKey: agentMemoryQueryKey(tenantId, agentActorId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
          params: { path: { tenantId, agentId: agentActorId } },
        }),
      ),
    retry: false,
  });
}

export function agentMemoryHistoryQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentActorId: string,
) {
  return queryOptions({
    queryKey: agentMemoryHistoryQueryKey(tenantId, agentActorId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
          {
            params: {
              path: { tenantId, agentId: agentActorId },
              query: { limit: 50 },
            },
          },
        ),
      ),
    retry: false,
  });
}

type MemorySubTab = "editor" | "history" | "journal";

const MEMORY_SUBTABS = [
  ["editor", agentMemoryMessages.subtabEditor],
  ["history", agentMemoryMessages.subtabHistory],
  ["journal", agentMemoryMessages.subtabJournal],
] as const;

const SOURCE_LABELS: Record<
  TeamHubAgentMemoryRevisionSource,
  Message<string>
> = {
  runtime_consolidation: agentMemoryMessages.sourceRuntime,
  human_edit: agentMemoryMessages.sourceHuman,
  undo: agentMemoryMessages.sourceUndo,
  journal: agentMemoryMessages.sourceJournal,
  import: agentMemoryMessages.sourceImport,
  salvage: agentMemoryMessages.sourceSalvage,
  forget: agentMemoryMessages.sourceForget,
};

function formatRevisionSourceLabel(
  source: unknown,
  t: (message: Message<string>) => string,
): string | null {
  if (typeof source !== "string") return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(SOURCE_LABELS, trimmed)) {
    return t(SOURCE_LABELS[trimmed as TeamHubAgentMemoryRevisionSource]);
  }
  return trimmed;
}

interface DiffLine {
  id: string;
  kind: "added" | "removed" | "context";
  text: string;
}

function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const before =
    beforeText === "" ? [] : beforeText.replace(/\r\n/g, "\n").split("\n");
  const after =
    afterText === "" ? [] : afterText.replace(/\r\n/g, "\n").split("\n");
  if (before.length === 0 && after.length === 0) return [];
  if (before.length * after.length <= 160_000) {
    const n = before.length;
    const m = after.length;
    const dp: number[][] = Array.from({ length: n + 1 }, () =>
      new Array<number>(m + 1).fill(0),
    );
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (before[i] === after[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
    }
    const out: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (before[i] === after[j]) {
        out.push({ id: `ctx-${i}-${j}`, kind: "context", text: before[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push({ id: `rem-${i}`, kind: "removed", text: before[i]! });
        i++;
      } else {
        out.push({ id: `add-${j}`, kind: "added", text: after[j]! });
        j++;
      }
    }
    while (i < n) {
      out.push({ id: `rem-${i}`, kind: "removed", text: before[i]! });
      i++;
    }
    while (j < m) {
      out.push({ id: `add-${j}`, kind: "added", text: after[j]! });
      j++;
    }
    return out;
  }

  // Fallback for very large files: multiset diff preserving order.
  const afterCounts = new Map<string, number>();
  for (const line of after) {
    afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  }
  const beforeCounts = new Map<string, number>();
  for (const line of before) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  const out: DiffLine[] = [];
  let beforeLine = 0;
  for (const line of before) {
    beforeLine++;
    const remaining = afterCounts.get(line) ?? 0;
    if (remaining > 0) {
      afterCounts.set(line, remaining - 1);
    } else {
      out.push({ id: `rem-fb-${beforeLine}`, kind: "removed", text: line });
    }
  }
  let afterLine = 0;
  for (const line of after) {
    afterLine++;
    const remaining = beforeCounts.get(line) ?? 0;
    if (remaining > 0) {
      beforeCounts.set(line, remaining - 1);
    } else {
      out.push({ id: `add-fb-${afterLine}`, kind: "added", text: line });
    }
  }
  return out;
}

function summarizeDiff(lines: readonly DiffLine[]) {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added++;
    else if (line.kind === "removed") removed++;
  }
  return { added, removed };
}

export function AgentMemoryPanel({
  agentActorId,
  tenantId,
  roomId,
}: {
  agentActorId: string;
  roomId?: string | undefined;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [reviewOpen, setReviewOpen] = useState(false);
  const [subTab, setSubTab] = useState<MemorySubTab>("editor");
  const subTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isMacDesktop = desktopPlatform() === "darwin";
  const [showDiffPreview, setShowDiffPreview] = useState(false);
  const [expandedRevisionId, setExpandedRevisionId] = useState<string | null>(
    null,
  );
  const [draft, setDraft] = useState<{
    baseRevision: number;
    summary: string;
    memory: string;
    note: string;
  } | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [undoConflicts, setUndoConflicts] = useState<string[]>([]);

  const memoryQuery = useQuery(
    agentMemoryQueryOptions(client, tenantId, agentActorId),
  );
  const historyQuery = useQuery({
    ...agentMemoryHistoryQueryOptions(client, tenantId, agentActorId),
    enabled:
      (subTab === "history" || (subTab === "editor" && reviewOpen)) &&
      Boolean(memoryQuery.data),
  });

  const serverState = memoryQuery.data;
  const activeDraft =
    draft && serverState && draft.baseRevision === serverState.revision
      ? draft
      : null;
  const summaryValue = activeDraft
    ? activeDraft.summary
    : (serverState?.summary ?? "");
  const memoryValue = activeDraft
    ? activeDraft.memory
    : (serverState?.memory ?? "");
  const noteValue = activeDraft ? activeDraft.note : "";
  const isDirty = Boolean(
    serverState &&
    (summaryValue !== serverState.summary ||
      memoryValue !== serverState.memory),
  );

  const previewDiff = useMemo(
    () =>
      serverState && showDiffPreview
        ? computeLineDiff(serverState.memory, memoryValue)
        : [],
    [serverState, showDiffPreview, memoryValue],
  );
  const previewDiffStats = useMemo(
    () => summarizeDiff(previewDiff),
    [previewDiff],
  );

  const memoryWriteInFlightRef = useRef(false);

  const saveMutation = useMutation({
    mutationFn: (review: Review | undefined) => {
      if (!serverState) {
        throw new Error("Memory state is not loaded");
      }
      return teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
          params: { path: { tenantId, agentId: agentActorId } },
          body: {
            expected_revision: serverState.revision,
            memory: memoryValue,
            ...(review ? { review } : {}),
            summary: summaryValue,
            ...(noteValue.trim() ? { note: noteValue.trim() } : {}),
          },
        }),
      );
    },
    onSuccess: (result, review) => {
      queryClient.setQueryData(
        agentMemoryQueryKey(tenantId, agentActorId),
        result.state,
      );
      void queryClient.invalidateQueries({
        queryKey: agentMemoryHistoryQueryKey(tenantId, agentActorId),
      });
      setDraft(null);
      setShowDiffPreview(false);
      setConflictDetected(false);
      setErrorNotice(null);
      setUndoConflicts([]);
      setStatusNotice(
        review
          ? t(memoryReviewMessages.saved)
          : t(agentMemoryMessages.savedStatus, {
              revision: result.state.revision,
            }),
      );
    },
    onError: (error) => {
      setStatusNotice(null);
      if (
        error instanceof TeamHubError &&
        error.code === "MEMORY_SOURCE_LOCKED"
      ) {
        setConflictDetected(false);
        setErrorNotice(t(memoryReviewMessages.lockedError));
      } else if (error instanceof TeamHubError && error.status === 409) {
        setConflictDetected(true);
        setErrorNotice(t(agentMemoryMessages.saveConflict));
      } else {
        setConflictDetected(false);
        setErrorNotice(t(agentMemoryMessages.saveError));
      }
    },
    onSettled: () => {
      memoryWriteInFlightRef.current = false;
    },
  });

  const undoMutation = useMutation({
    mutationFn: (revision: { id: string; revision?: number }) => {
      if (!serverState) {
        throw new Error("Memory state is not loaded");
      }
      return teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/memory/undo", {
          params: { path: { tenantId, agentId: agentActorId } },
          body: {
            expected_revision: serverState.revision,
            revision_id: revision.id,
          },
        }),
      );
    },
    onSuccess: (result, revision) => {
      queryClient.setQueryData(
        agentMemoryQueryKey(tenantId, agentActorId),
        result.state,
      );
      void queryClient.invalidateQueries({
        queryKey: agentMemoryHistoryQueryKey(tenantId, agentActorId),
      });
      setDraft(null);
      setConflictDetected(false);
      setErrorNotice(null);
      setUndoConflicts(result.skipped_conflicts);
      setStatusNotice(
        revision.revision === undefined
          ? t(memoryReviewMessages.undone)
          : t(agentMemoryMessages.undoSuccess, { revision: revision.revision }),
      );
    },
    onError: (error) => {
      setStatusNotice(null);
      setUndoConflicts([]);
      if (
        error instanceof TeamHubError &&
        error.code === "MEMORY_SOURCE_LOCKED"
      ) {
        setConflictDetected(false);
        setErrorNotice(t(memoryReviewMessages.lockedError));
      } else if (error instanceof TeamHubError && error.status === 409) {
        setConflictDetected(true);
        setErrorNotice(t(agentMemoryMessages.saveConflict));
      } else {
        setErrorNotice(t(agentMemoryMessages.undoError));
      }
    },
    onSettled: () => {
      memoryWriteInFlightRef.current = false;
    },
  });

  function updateDraft(patch: {
    summary?: string;
    memory?: string;
    note?: string;
  }) {
    if (!serverState) return;
    setStatusNotice(null);
    setErrorNotice(null);
    setConflictDetected(false);
    setDraft({
      baseRevision: serverState.revision,
      summary: patch.summary ?? summaryValue,
      memory: patch.memory ?? memoryValue,
      note: patch.note ?? noteValue,
    });
  }

  if (memoryQuery.isPending) {
    return (
      <div
        className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-muted-foreground"
        role="status"
      >
        <Spinner size={14} />
        <span>{t(agentMemoryMessages.loading)}</span>
      </div>
    );
  }

  if (memoryQuery.error) {
    const forbidden =
      memoryQuery.error instanceof TeamHubError &&
      memoryQuery.error.status === 403;
    return (
      <div className="space-y-3 px-4 py-6 text-center text-xs" role="alert">
        <p className={forbidden ? "text-muted-foreground" : "text-app-danger"}>
          {t(
            forbidden
              ? agentMemoryMessages.forbidden
              : agentMemoryMessages.loadError,
          )}
        </p>
        {!forbidden ? (
          <Button onClick={() => void memoryQuery.refetch()} size="compact">
            {t(agentMemoryMessages.retry)}
          </Button>
        ) : null}
      </div>
    );
  }

  if (!serverState) return null;

  const journals = Array.isArray(serverState.journal_months)
    ? serverState.journal_months
    : [];
  const historyItems = Array.isArray(historyQuery.data?.items)
    ? historyQuery.data.items.filter(
        (item): item is TeamHubAgentMemoryRevision =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      )
    : [];

  function handleSubTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % MEMORY_SUBTABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + MEMORY_SUBTABS.length) % MEMORY_SUBTABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = MEMORY_SUBTABS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextEntry = MEMORY_SUBTABS[nextIndex];
    if (!nextEntry) return;
    setSubTab(nextEntry[0]);
    subTabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className={`space-y-4 ${AGENT_INFO_SECTION_INSET_CLASS}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-1.5">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              {t(agentMemoryMessages.title)}
            </h3>
            <span className="rounded-full bg-sidebar-muted px-2 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
              {t(agentMemoryMessages.revisionBadge, {
                revision: serverState.revision,
              })}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
            {t(agentMemoryMessages.subtitle)}
          </p>
        </div>

        <div
          aria-label={t(agentMemoryMessages.title)}
          className="flex items-center gap-1 rounded-full bg-sidebar-muted/80 p-0.5"
          role={isMacDesktop ? "group" : "tablist"}
        >
          {MEMORY_SUBTABS.map(([id, label], index) => {
            const selected = subTab === id;
            return (
              <button
                aria-current={isMacDesktop && selected ? "page" : undefined}
                aria-selected={isMacDesktop ? undefined : selected}
                className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "bg-app-surface text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                key={id}
                onClick={() => setSubTab(id)}
                onKeyDown={(event) => handleSubTabKeyDown(event, index)}
                ref={(node) => {
                  subTabRefs.current[index] = node;
                }}
                role={isMacDesktop ? undefined : "tab"}
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                {t(label)}
              </button>
            );
          })}
        </div>
      </div>

      {statusNotice ? (
        <div
          className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-foreground"
          role="status"
        >
          <p>{statusNotice}</p>
          {undoConflicts.length > 0 ? (
            <div className="mt-1.5 space-y-1">
              <p className="text-[11px] text-muted-foreground">
                {t(agentMemoryMessages.undoConflictsNotice, {
                  count: undoConflicts.length,
                })}
              </p>
              <ul className="list-disc space-y-0.5 pl-4 font-mono text-[11px] text-muted-foreground">
                {undoConflicts.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {errorNotice ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-body"
          role="alert"
        >
          <span>{errorNotice}</span>
          {conflictDetected ? (
            <Button
              onClick={() => {
                setDraft(null);
                setConflictDetected(false);
                setErrorNotice(null);
                void memoryQuery.refetch();
                void historyQuery.refetch();
              }}
              size="compact"
            >
              {t(agentMemoryMessages.reloadLatest)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {subTab === "editor" ? (
        <div className="space-y-3">
          {serverState.review_facts && serverState.reviews ? (
            <MemoryReviewPanel
              state={serverState}
              history={historyItems}
              {...(roomId ? { roomId } : {})}
              busy={saveMutation.isPending || undoMutation.isPending}
              dirty={isDirty || Boolean(noteValue.trim())}
              loading={historyQuery.isPending}
              error={Boolean(historyQuery.error)}
              retry={() => void historyQuery.refetch()}
              open={reviewOpen}
              toggle={() => setReviewOpen((value) => !value)}
              sourceLabel={(revision) =>
                formatRevisionSourceLabel(revision.source, t)
              }
              save={(review) => {
                if (memoryWriteInFlightRef.current) return;
                memoryWriteInFlightRef.current = true;
                saveMutation.mutate(review);
              }}
              undo={(id) => {
                if (memoryWriteInFlightRef.current) return;
                memoryWriteInFlightRef.current = true;
                undoMutation.mutate({ id });
              }}
            />
          ) : null}
          <div className="space-y-1.5">
            <label
              className="block px-1 text-xs font-medium text-app-muted"
              htmlFor={`agent-memory-summary-${agentActorId}`}
            >
              {t(agentMemoryMessages.summaryLabel)}
            </label>
            <input
              className="h-8 w-full rounded-lg border border-app-border bg-app-surface px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={`agent-memory-summary-${agentActorId}`}
              maxLength={8000}
              onChange={(event) => updateDraft({ summary: event.target.value })}
              placeholder={t(agentMemoryMessages.summaryPlaceholder)}
              type="text"
              value={summaryValue}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <label
                className="block text-xs font-medium text-app-muted"
                htmlFor={`agent-memory-body-${agentActorId}`}
              >
                {t(agentMemoryMessages.memoryLabel)}
              </label>
              <button
                aria-expanded={showDiffPreview}
                className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setShowDiffPreview((open) => !open)}
                type="button"
              >
                {t(
                  showDiffPreview
                    ? agentMemoryMessages.hideDiffToggle
                    : agentMemoryMessages.previewDiffToggle,
                )}
              </button>
            </div>
            <textarea
              className="min-h-48 w-full resize-y rounded-xl border border-app-border bg-app-surface p-3 font-mono text-xs leading-5 text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={`agent-memory-body-${agentActorId}`}
              onChange={(event) => updateDraft({ memory: event.target.value })}
              placeholder={t(agentMemoryMessages.memoryPlaceholder)}
              rows={10}
              value={memoryValue}
            />
          </div>

          {showDiffPreview ? (
            <div className={`p-3 ${AGENT_INFO_CARD_SURFACE_CLASS}`}>
              <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                <span>{t(agentMemoryMessages.previewDiffToggle)}</span>
                <span className="font-mono">
                  {t(agentMemoryMessages.diffStats, previewDiffStats)}
                </span>
              </div>
              {previewDiffStats.added === 0 &&
              previewDiffStats.removed === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  {t(agentMemoryMessages.diffEmpty)}
                </p>
              ) : (
                <DiffPreview lines={previewDiff} />
              )}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label
              className="block px-1 text-xs font-medium text-app-muted"
              htmlFor={`agent-memory-note-${agentActorId}`}
            >
              {t(agentMemoryMessages.noteLabel)}
            </label>
            <input
              className="h-8 w-full rounded-lg border border-app-border bg-app-surface px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={`agent-memory-note-${agentActorId}`}
              maxLength={500}
              onChange={(event) => updateDraft({ note: event.target.value })}
              placeholder={t(agentMemoryMessages.notePlaceholder)}
              type="text"
              value={noteValue}
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {isDirty ? (
              <Button
                data-voice-risk="never"
                disabled={saveMutation.isPending}
                onClick={() => {
                  setDraft(null);
                  setShowDiffPreview(false);
                  setErrorNotice(null);
                  setConflictDetected(false);
                }}
                size="compact"
              >
                {t(agentMemoryMessages.discardButton)}
              </Button>
            ) : null}
            <Button
              data-voice-risk="never"
              disabled={!isDirty || saveMutation.isPending}
              onClick={() => {
                if (memoryWriteInFlightRef.current) return;
                memoryWriteInFlightRef.current = true;
                saveMutation.mutate(undefined);
              }}
              size="compact"
              tone="primary"
            >
              {t(
                saveMutation.isPending
                  ? agentMemoryMessages.savingButton
                  : agentMemoryMessages.saveButton,
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {subTab === "history" ? (
        <div className="space-y-2.5">
          <p className="text-[11px] text-muted-foreground">
            {t(agentMemoryMessages.historyRetentionHint)}
          </p>
          {historyQuery.isPending ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
              <Spinner size={14} />
              <span>{t(agentMemoryMessages.loading)}</span>
            </div>
          ) : historyQuery.error ? (
            <div
              className="space-y-2 py-3 text-xs text-app-danger"
              role="alert"
            >
              <p>{t(agentMemoryMessages.loadError)}</p>
              <Button
                onClick={() => void historyQuery.refetch()}
                size="compact"
              >
                {t(agentMemoryMessages.retry)}
              </Button>
            </div>
          ) : historyItems.length === 0 ? (
            <p className="rounded-lg border border-border bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground">
              {t(agentMemoryMessages.historyEmpty)}
            </p>
          ) : (
            <ul className="space-y-2">
              {historyItems.map((rev) => {
                const expanded = expandedRevisionId === rev.id;
                const revDiff = expanded
                  ? computeLineDiff(
                      typeof rev.before_memory === "string"
                        ? rev.before_memory
                        : "",
                      typeof rev.after_memory === "string"
                        ? rev.after_memory
                        : "",
                    )
                  : [];
                const sourceLabel = formatRevisionSourceLabel(rev.source, t);
                return (
                  <li
                    className={`p-3 text-xs ${AGENT_INFO_CARD_SURFACE_CLASS}`}
                    key={rev.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">
                          {t(agentMemoryMessages.revisionBadge, {
                            revision: rev.revision,
                          })}
                        </span>
                        {sourceLabel ? (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {sourceLabel}
                          </span>
                        ) : null}
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {t(agentMemoryMessages.diffStats, {
                            added: rev.added_lines ?? 0,
                            removed: rev.removed_lines ?? 0,
                          })}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          aria-expanded={expanded}
                          className="rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() =>
                            setExpandedRevisionId(expanded ? null : rev.id)
                          }
                          type="button"
                        >
                          {t(
                            expanded
                              ? agentMemoryMessages.hideChanges
                              : agentMemoryMessages.showChanges,
                          )}
                        </button>
                        <Button
                          data-voice-risk="never"
                          disabled={
                            rev.source === "forget" ||
                            (rev.before_memory === rev.after_memory &&
                              rev.before_summary === rev.after_summary &&
                              !serverState.reviews?.some(
                                (review) => review.id === rev.id,
                              )) ||
                            undoMutation.isPending ||
                            serverState.revision < 1
                          }
                          onClick={() => {
                            if (memoryWriteInFlightRef.current) return;
                            memoryWriteInFlightRef.current = true;
                            undoMutation.mutate(rev);
                          }}
                          size="compact"
                        >
                          {t(
                            undoMutation.isPending &&
                              undoMutation.variables?.id === rev.id
                              ? agentMemoryMessages.undoingButton
                              : agentMemoryMessages.undoButton,
                          )}
                        </Button>
                      </div>
                    </div>
                    {rev.note ? (
                      <p className="mt-1 text-[11px] text-foreground">
                        {rev.note}
                      </p>
                    ) : null}
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      {formatDateTime(
                        rev.created_at,
                        undefined,
                        formatLocale(language),
                      )}
                    </p>
                    {expanded ? (
                      <div className="mt-2 border-t border-border pt-2">
                        <DiffPreview lines={revDiff} />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {subTab === "journal" ? (
        <div className="space-y-2.5">
          <p className="text-[11px] text-muted-foreground">
            {t(agentMemoryMessages.journalHint)}
          </p>
          {journals.length === 0 ? (
            <p className="rounded-lg border border-border bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground">
              {t(agentMemoryMessages.journalEmpty)}
            </p>
          ) : (
            <div className="space-y-2.5">
              {journals.map((journal) => (
                <section
                  className="rounded-xl border border-border bg-background p-2.5"
                  key={journal.month}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground tabular-nums">
                      {t(agentMemoryMessages.journalMonthLabel, {
                        month: journal.month,
                      })}
                    </span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                      {t(agentMemoryMessages.journalEntryCount, {
                        count: journal.entry_count,
                      })}
                    </span>
                  </div>
                  <pre className="workspace-scrollbar max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-2 font-mono text-[11px] leading-5 text-foreground">
                    {journal.markdown}
                  </pre>
                </section>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function DiffPreview({ lines }: { lines: readonly DiffLine[] }) {
  const changed = lines.filter((line) => line.kind !== "context");
  if (changed.length === 0) return null;
  return (
    <pre className="workspace-scrollbar max-h-48 overflow-auto rounded-lg bg-background p-2 font-mono text-[11px] leading-5">
      {lines.map((line) => {
        const prefix =
          line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  ";
        const className =
          line.kind === "added"
            ? "block bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
            : line.kind === "removed"
              ? "block bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
              : "block text-muted-foreground";
        return (
          <span className={className} key={line.id}>
            {prefix}
            {line.text}
          </span>
        );
      })}
    </pre>
  );
}
