import { Alert02Icon, LockIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  formatMeetingWorkspaceError,
  getMeetingMemo,
  isWorkspaceErrorCode,
} from "./meeting-workspace-api";
import {
  MAX_MEMO_MARKDOWN_LENGTH,
  type MeetingMemo,
} from "./meeting-workspace-contract";
import {
  useMeetingMemoQuery,
  useSaveMeetingMemo,
} from "./meeting-workspace-queries";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

const MEMO_AUTOSAVE_DEBOUNCE_MS = 1200;

export interface MeetingMemoPanelProps {
  captureId: string;
  compact?: boolean;
  tenantId: string;
}

export function MeetingMemoPanel({
  captureId,
  compact = false,
  tenantId,
}: MeetingMemoPanelProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const memoQuery = useMeetingMemoQuery(tenantId, captureId);
  const saveMutation = useSaveMeetingMemo(tenantId, captureId);

  const [draft, setDraft] = useState("");
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const [knownVersion, setKnownVersion] = useState(0);
  const [knownUpdatedAt, setKnownUpdatedAt] = useState<string | undefined>();
  const [dirty, setDirty] = useState(false);
  const [conflictActive, setConflictActive] = useState(false);
  const [serverLatest, setServerLatest] = useState<MeetingMemo | null>(null);
  const [viewingServer, setViewingServer] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const debounceRef = useRef<number | undefined>(undefined);
  const saveRef = useRef<
    (nextDraft: string, version: number, updatedAt?: string) => Promise<void>
  >(async () => undefined);

  const scopeKey = `${tenantId}:${captureId}`;

  // Hydrate initial server memo once per meeting scope without overwriting active edits.
  if (memoQuery.data && hydratedKey !== scopeKey) {
    setHydratedKey(scopeKey);
    setDraft(memoQuery.data.memo_markdown);
    setKnownVersion(memoQuery.data.version);
    setKnownUpdatedAt(memoQuery.data.updated_at);
    setDirty(false);
    setConflictActive(false);
    setServerLatest(null);
    setViewingServer(false);
    setErrorText(null);
  } else if (
    !memoQuery.data &&
    hydratedKey !== null &&
    hydratedKey !== scopeKey
  ) {
    setHydratedKey(null);
    setDraft("");
    setKnownVersion(0);
    setKnownUpdatedAt(undefined);
    setDirty(false);
    setConflictActive(false);
    setServerLatest(null);
    setViewingServer(false);
    setErrorText(null);
  }

  const commitSave = useCallback(
    async (
      nextDraft: string,
      expectedVersion: number,
      expectedUpdatedAt?: string,
    ) => {
      window.clearTimeout(debounceRef.current);
      setErrorText(null);
      try {
        const saved = await saveMutation.mutateAsync({
          memo_markdown: nextDraft,
          expected_version: expectedVersion,
          ...(expectedUpdatedAt
            ? { expected_updated_at: expectedUpdatedAt }
            : {}),
        });
        setKnownVersion(saved.version);
        setKnownUpdatedAt(saved.updated_at);
        setDirty(false);
        setConflictActive(false);
        setServerLatest(null);
        setViewingServer(false);
      } catch (error) {
        if (isWorkspaceErrorCode(error, "MEETING_MEMO_CONFLICT")) {
          setConflictActive(true);
          try {
            const latest = await getMeetingMemo(client, tenantId, captureId);
            setServerLatest(latest);
          } catch {
            // Keep conflict recovery bar available even if preview fetch fails.
          }
          return;
        }
        setErrorText(formatMeetingWorkspaceError(error, t));
      }
    },
    [captureId, client, saveMutation, t, tenantId],
  );

  useEffect(() => {
    saveRef.current = commitSave;
  }, [commitSave]);

  useEffect(() => {
    return () => {
      window.clearTimeout(debounceRef.current);
    };
  }, []);

  function handleDraftChange(nextValue: string) {
    const clamped = nextValue.slice(0, MAX_MEMO_MARKDOWN_LENGTH);
    setDraft(clamped);
    setDirty(true);
    setErrorText(null);
    window.clearTimeout(debounceRef.current);
    if (conflictActive) return;
    debounceRef.current = window.setTimeout(() => {
      void saveRef.current(clamped, knownVersion, knownUpdatedAt);
    }, MEMO_AUTOSAVE_DEBOUNCE_MS);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!saveMutation.isPending && !conflictActive) {
        void commitSave(draft, knownVersion, knownUpdatedAt);
      }
    }
  }

  async function handleViewServerLatest() {
    if (viewingServer) {
      setViewingServer(false);
      return;
    }
    try {
      const latest =
        serverLatest ?? (await getMeetingMemo(client, tenantId, captureId));
      setServerLatest(latest);
      setViewingServer(true);
    } catch (error) {
      setErrorText(formatMeetingWorkspaceError(error, t));
    }
  }

  async function handlePullLatest() {
    try {
      const latest = await getMeetingMemo(client, tenantId, captureId);
      setDraft(latest.memo_markdown);
      setKnownVersion(latest.version);
      setKnownUpdatedAt(latest.updated_at);
      setDirty(false);
      setConflictActive(false);
      setServerLatest(null);
      setViewingServer(false);
      setErrorText(null);
    } catch (error) {
      setErrorText(formatMeetingWorkspaceError(error, t));
    }
  }

  async function handleOverwriteSave() {
    try {
      const latest =
        serverLatest ?? (await getMeetingMemo(client, tenantId, captureId));
      await commitSave(draft, latest.version, latest.updated_at);
    } catch (error) {
      setErrorText(formatMeetingWorkspaceError(error, t));
    }
  }

  if (memoQuery.workspaceUnsupported) {
    return (
      <section
        aria-label={t(m.memoSectionLabel)}
        className="rounded-xl border border-app-border bg-app-surface px-4 py-3 text-sm text-app-muted"
      >
        <p>{t(m.memoUnsupportedHint)}</p>
      </section>
    );
  }

  const statusLabel = saveMutation.isPending
    ? t(m.memoStatusSaving)
    : dirty
      ? t(m.memoStatusUnsaved)
      : knownVersion > 0
        ? t(m.memoStatusSaved)
        : t(m.memoStatusReady);

  return (
    <section
      aria-label={t(m.memoSectionLabel)}
      className="flex flex-col gap-3 rounded-xl border border-app-border bg-app-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-app-surface-soft px-2.5 py-1 text-xs text-app-muted">
          <Icon className="shrink-0 text-app-ink" icon={LockIcon} size={13} />
          <span>{t(m.memoPrivateBadge)}</span>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="inline-flex items-center gap-1 text-xs text-app-muted"
            role="status"
          >
            {!dirty && !saveMutation.isPending && knownVersion > 0 ? (
              <Icon className="text-app-success" icon={Tick02Icon} size={12} />
            ) : null}
            {statusLabel}
          </span>
          <Button
            data-voice-risk="confirm"
            disabled={saveMutation.isPending || conflictActive || !dirty}
            onClick={() => void commitSave(draft, knownVersion, knownUpdatedAt)}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.memoSaveButton)}
          </Button>
        </div>
      </div>

      {conflictActive ? (
        <div
          className="flex flex-col gap-2.5 rounded-lg border border-app-border bg-[var(--app-status-warning-surface)] px-3 py-2.5 text-xs text-app-ink"
          role="alert"
        >
          <div className="flex items-start gap-2">
            <Icon
              className="mt-0.5 shrink-0 text-app-warning"
              icon={Alert02Icon}
              size={14}
            />
            <p className="min-w-0 flex-1 leading-5">
              {t(m.memoConflictBanner)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-close={viewingServer ? "" : undefined}
              onClick={() => void handleViewServerLatest()}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(
                viewingServer
                  ? m.memoConflictHideServer
                  : m.memoConflictViewServer,
              )}
            </Button>
            <Button
              data-voice-risk="confirm"
              onClick={() => void handlePullLatest()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.memoConflictPullLatest)}
            </Button>
            <Button
              data-voice-risk="never"
              disabled={saveMutation.isPending}
              onClick={() => void handleOverwriteSave()}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.memoConflictOverwrite)}
            </Button>
          </div>
          {viewingServer && serverLatest ? (
            <div className="rounded-lg border border-app-border bg-app-canvas p-3">
              <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                {t(m.memoConflictServerHeading, {
                  version: serverLatest.version,
                })}
              </p>
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-5 text-app-ink">
                {serverLatest.memo_markdown.trim()
                  ? serverLatest.memo_markdown
                  : t(m.memoConflictEmptyServer)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {errorText ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorText}
        </p>
      ) : null}

      <textarea
        aria-label={t(m.memoSectionLabel)}
        className={`w-full resize-y rounded-lg border border-app-border bg-app-canvas px-3 py-2.5 text-sm leading-6 text-app-ink outline-none transition-colors placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40 ${
          compact ? "min-h-64" : "min-h-80"
        }`}
        maxLength={MAX_MEMO_MARKDOWN_LENGTH}
        onChange={(event) => handleDraftChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t(m.memoPlaceholder)}
        value={draft}
      />

      <div className="flex items-center justify-end text-[11px] tabular-nums text-app-muted">
        {t(m.memoCharCount, {
          count: draft.length,
          max: MAX_MEMO_MARKDOWN_LENGTH,
        })}
      </div>
    </section>
  );
}
