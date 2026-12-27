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
  coerceWorkspaceString,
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
  const saveMutation = useSaveMeetingMemo();

  const [draft, setDraft] = useState("");
  const [hydratedKey, setHydratedKey] = useState<string | null>(null);
  const [knownVersion, setKnownVersion] = useState(0);
  const [knownUpdatedAt, setKnownUpdatedAt] = useState<string | undefined>();
  const [dirty, setDirty] = useState(false);
  const [conflictActive, setConflictActive] = useState(false);
  const [serverLatest, setServerLatest] = useState<MeetingMemo | null>(null);
  const [viewingServer, setViewingServer] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const scopeKey = `${tenantId}:${captureId}`;
  const debounceRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  const saveSeqRef = useRef(0);
  const saveInFlightTokenRef = useRef<number | null>(null);
  const saveLockSeqRef = useRef(0);
  const overwriteInFlightRef = useRef(false);
  const knownVersionRef = useRef(knownVersion);
  const knownUpdatedAtRef = useRef(knownUpdatedAt);
  const saveRef = useRef<
    (
      nextDraft: string,
      version: number,
      updatedAt: string | undefined,
      requestSeq: number,
      boundTenantId: string,
      boundCaptureId: string,
    ) => Promise<void>
  >(async () => undefined);

  // Cancel any pending debounce timer immediately when switching meetings or tenants.
  useEffect(() => {
    mountedRef.current = true;
    scopeKeyRef.current = scopeKey;
    saveSeqRef.current += 1;
    saveInFlightTokenRef.current = null;
    overwriteInFlightRef.current = false;
    knownVersionRef.current = 0;
    knownUpdatedAtRef.current = undefined;
    window.clearTimeout(debounceRef.current);
    return () => {
      mountedRef.current = false;
      saveInFlightTokenRef.current = null;
      overwriteInFlightRef.current = false;
      window.clearTimeout(debounceRef.current);
    };
  }, [scopeKey]);

  // Keep version refs synced after hydration or scope transitions.
  useEffect(() => {
    knownVersionRef.current = knownVersion;
    knownUpdatedAtRef.current = knownUpdatedAt;
  }, [scopeKey, knownVersion, knownUpdatedAt]);

  // Hydrate initial server memo once per meeting scope without overwriting active edits.
  if (memoQuery.data && hydratedKey !== scopeKey) {
    setHydratedKey(scopeKey);
    setDraft(coerceWorkspaceString(memoQuery.data.memo_markdown));
    setKnownVersion(
      typeof memoQuery.data.version === "number" &&
        Number.isFinite(memoQuery.data.version)
        ? memoQuery.data.version
        : 0,
    );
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
      expectedUpdatedAt: string | undefined,
      requestSeq: number,
      boundTenantId: string,
      boundCaptureId: string,
    ) => {
      const boundScope = `${boundTenantId}:${boundCaptureId}`;
      window.clearTimeout(debounceRef.current);
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      if (saveInFlightTokenRef.current !== null) return;
      const token = ++saveLockSeqRef.current;
      saveInFlightTokenRef.current = token;
      setErrorText(null);
      try {
        const saved = await saveMutation.mutateAsync({
          tenantId: boundTenantId,
          captureId: boundCaptureId,
          body: {
            memo_markdown: coerceWorkspaceString(nextDraft),
            expected_version: expectedVersion,
            ...(expectedUpdatedAt
              ? { expected_updated_at: expectedUpdatedAt }
              : {}),
          },
        });
        if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
        knownVersionRef.current = saved.version;
        knownUpdatedAtRef.current = saved.updated_at;
        setKnownVersion(saved.version);
        setKnownUpdatedAt(saved.updated_at);
        if (saveSeqRef.current === requestSeq) {
          setDirty(false);
        }
        setConflictActive(false);
        setServerLatest(null);
        setViewingServer(false);
      } catch (error) {
        if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
        if (isWorkspaceErrorCode(error, "MEETING_MEMO_CONFLICT")) {
          setConflictActive(true);
          try {
            const latest = await getMeetingMemo(
              client,
              boundTenantId,
              boundCaptureId,
            );
            if (!mountedRef.current || scopeKeyRef.current !== boundScope) {
              return;
            }
            setServerLatest(latest);
          } catch {
            // Keep conflict recovery bar available even if preview fetch fails.
          }
          return;
        }
        setErrorText(formatMeetingWorkspaceError(error, t));
      } finally {
        if (saveInFlightTokenRef.current === token) {
          saveInFlightTokenRef.current = null;
        }
      }
    },
    [client, saveMutation, t],
  );

  useEffect(() => {
    saveRef.current = commitSave;
  }, [commitSave]);

  function handleDraftChange(nextValue: string) {
    const clamped = nextValue.slice(0, MAX_MEMO_MARKDOWN_LENGTH);
    const requestSeq = ++saveSeqRef.current;
    const boundTenantId = tenantId;
    const boundCaptureId = captureId;
    setDraft(clamped);
    setDirty(true);
    setErrorText(null);
    window.clearTimeout(debounceRef.current);
    if (conflictActive) return;
    debounceRef.current = window.setTimeout(() => {
      void saveRef.current(
        clamped,
        knownVersionRef.current,
        knownUpdatedAtRef.current,
        requestSeq,
        boundTenantId,
        boundCaptureId,
      );
    }, MEMO_AUTOSAVE_DEBOUNCE_MS);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (
        saveInFlightTokenRef.current === null &&
        !saveMutation.isPending &&
        !conflictActive
      ) {
        const requestSeq = ++saveSeqRef.current;
        void commitSave(
          coerceWorkspaceString(draft),
          knownVersionRef.current,
          knownUpdatedAtRef.current,
          requestSeq,
          tenantId,
          captureId,
        );
      }
    }
  }

  async function handleViewServerLatest() {
    if (viewingServer) {
      setViewingServer(false);
      return;
    }
    const boundScope = scopeKey;
    const boundTenantId = tenantId;
    const boundCaptureId = captureId;
    try {
      const latest =
        serverLatest ??
        (await getMeetingMemo(client, boundTenantId, boundCaptureId));
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setServerLatest(latest);
      setViewingServer(true);
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorText(formatMeetingWorkspaceError(error, t));
    }
  }

  async function handlePullLatest() {
    const boundScope = scopeKey;
    const boundTenantId = tenantId;
    const boundCaptureId = captureId;
    const requestSeq = ++saveSeqRef.current;
    try {
      const latest = await getMeetingMemo(
        client,
        boundTenantId,
        boundCaptureId,
      );
      if (
        !mountedRef.current ||
        scopeKeyRef.current !== boundScope ||
        saveSeqRef.current !== requestSeq
      ) {
        return;
      }
      knownVersionRef.current = latest.version;
      knownUpdatedAtRef.current = latest.updated_at;
      setDraft(coerceWorkspaceString(latest.memo_markdown));
      setKnownVersion(latest.version);
      setKnownUpdatedAt(latest.updated_at);
      setDirty(false);
      setConflictActive(false);
      setServerLatest(null);
      setViewingServer(false);
      setErrorText(null);
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorText(formatMeetingWorkspaceError(error, t));
    }
  }

  async function handleOverwriteSave() {
    if (overwriteInFlightRef.current || saveInFlightTokenRef.current !== null) {
      return;
    }
    overwriteInFlightRef.current = true;
    const boundScope = scopeKey;
    const boundTenantId = tenantId;
    const boundCaptureId = captureId;
    const requestSeq = ++saveSeqRef.current;
    try {
      const latest =
        serverLatest ??
        (await getMeetingMemo(client, boundTenantId, boundCaptureId));
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      knownVersionRef.current = latest.version;
      knownUpdatedAtRef.current = latest.updated_at;
      setKnownVersion(latest.version);
      setKnownUpdatedAt(latest.updated_at);
      await commitSave(
        coerceWorkspaceString(draft),
        latest.version,
        latest.updated_at,
        requestSeq,
        boundTenantId,
        boundCaptureId,
      );
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) return;
      setErrorText(formatMeetingWorkspaceError(error, t));
    } finally {
      overwriteInFlightRef.current = false;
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

  const safeDraft = coerceWorkspaceString(draft);
  const serverLatestMarkdown = coerceWorkspaceString(
    serverLatest?.memo_markdown,
  );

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
            onClick={() => {
              if (
                saveInFlightTokenRef.current !== null ||
                conflictActive ||
                !dirty
              ) {
                return;
              }
              const requestSeq = ++saveSeqRef.current;
              void commitSave(
                safeDraft,
                knownVersionRef.current,
                knownUpdatedAtRef.current,
                requestSeq,
                tenantId,
                captureId,
              );
            }}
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
              data-voice-risk="never"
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
                {serverLatestMarkdown.trim()
                  ? serverLatestMarkdown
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
        value={safeDraft}
      />

      <div className="flex items-center justify-end text-[11px] tabular-nums text-app-muted">
        {t(m.memoCharCount, {
          count: safeDraft.length,
          max: MAX_MEMO_MARKDOWN_LENGTH,
        })}
      </div>
    </section>
  );
}
