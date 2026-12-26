import { LockIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  formatMeetingWorkspaceError,
  getMeetingMemo,
  isWorkspaceErrorCode,
  isWorkspaceUnsupportedError,
  putMeetingMemo,
} from "./meeting-workspace-api";
import { MAX_MEMO_MARKDOWN_LENGTH } from "./meeting-workspace-contract";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

const LIVE_MEMO_DEBOUNCE_MS = 1200;

export interface RecordingMemoPanelProps {
  captureId: string;
  tenantId?: string;
}

/**
 * Lightweight private Memo tab shown inside the live RecordingWindow.
 * Persists drafts directly to `PUT .../meetings/{captureId}/memo` with
 * StrictMode-safe debouncing and graceful degradation on older servers.
 */
export function RecordingMemoPanel({
  captureId,
  tenantId,
}: RecordingMemoPanelProps) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const [draft, setDraft] = useState("");
  const [version, setVersion] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const debounceRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const versionRef = useRef(0);
  const updatedAtRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(debounceRef.current);
    };
  }, []);

  // Load any existing memo once per capture without clobbering typed notes.
  useEffect(() => {
    if (!runtime || !tenantId || !captureId) return;
    const controller = new AbortController();
    void getMeetingMemo(runtime.client, tenantId, captureId, controller.signal)
      .then((memo) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        versionRef.current = memo.version;
        updatedAtRef.current = memo.updated_at;
        setVersion(memo.version);
        setUpdatedAt(memo.updated_at);
        setDraft((current) => (current ? current : memo.memo_markdown));
        setUnsupported(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        if (isWorkspaceUnsupportedError(error)) {
          setUnsupported(true);
        }
      });
    return () => controller.abort();
  }, [captureId, runtime, tenantId]);

  const flushSave = useCallback(
    async (text: string) => {
      if (!runtime || !tenantId || !captureId || unsupported) return;
      window.clearTimeout(debounceRef.current);
      setSaving(true);
      setErrorText(null);
      try {
        const saved = await putMeetingMemo(
          runtime.client,
          tenantId,
          captureId,
          {
            memo_markdown: text,
            expected_version: versionRef.current,
            ...(updatedAtRef.current
              ? { expected_updated_at: updatedAtRef.current }
              : {}),
          },
        );
        if (!mountedRef.current) return;
        versionRef.current = saved.version;
        updatedAtRef.current = saved.updated_at;
        setVersion(saved.version);
        setUpdatedAt(saved.updated_at);
        setDirty(false);
      } catch (error) {
        if (!mountedRef.current) return;
        if (isWorkspaceUnsupportedError(error)) {
          setUnsupported(true);
          return;
        }
        if (isWorkspaceErrorCode(error, "MEETING_MEMO_CONFLICT")) {
          // Sync latest server version so the user's next save succeeds cleanly.
          try {
            const latest = await getMeetingMemo(
              runtime.client,
              tenantId,
              captureId,
            );
            if (!mountedRef.current) return;
            versionRef.current = latest.version;
            updatedAtRef.current = latest.updated_at;
            setVersion(latest.version);
            setUpdatedAt(latest.updated_at);
          } catch {
            // Surface conflict error below.
          }
        }
        setErrorText(formatMeetingWorkspaceError(error, t));
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [captureId, runtime, t, tenantId, unsupported],
  );

  function handleChange(nextValue: string) {
    const clamped = nextValue.slice(0, MAX_MEMO_MARKDOWN_LENGTH);
    setDraft(clamped);
    setDirty(true);
    setErrorText(null);
    window.clearTimeout(debounceRef.current);
    if (!runtime || !tenantId || unsupported) return;
    debounceRef.current = window.setTimeout(() => {
      void flushSave(clamped);
    }, LIVE_MEMO_DEBOUNCE_MS);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!saving) void flushSave(draft);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-4 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-app-muted">
          <Icon className="shrink-0 text-app-ink" icon={LockIcon} size={12} />
          <span className="truncate">{t(m.memoPrivateBadge)}</span>
        </span>
        <span
          className="inline-flex shrink-0 items-center gap-1 text-[11px] text-app-muted"
          role="status"
        >
          {!dirty && !saving && version > 0 ? (
            <Icon className="text-app-success" icon={Tick02Icon} size={11} />
          ) : null}
          {saving
            ? t(m.memoStatusSaving)
            : dirty
              ? t(m.memoStatusUnsaved)
              : version > 0 || updatedAt
                ? t(m.memoStatusSaved)
                : t(m.memoStatusReady)}
        </span>
      </div>
      {unsupported ? (
        <p className="text-xs text-app-muted">{t(m.memoUnsupportedHint)}</p>
      ) : null}
      {errorText ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorText}
        </p>
      ) : null}
      <textarea
        aria-label={t(m.memoSectionLabel)}
        className="min-h-40 w-full flex-1 resize-none rounded-lg border border-app-border bg-app-surface px-3 py-2 text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        maxLength={MAX_MEMO_MARKDOWN_LENGTH}
        onChange={(event) => handleChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t(m.memoLivePlaceholder)}
        value={draft}
      />
    </div>
  );
}
