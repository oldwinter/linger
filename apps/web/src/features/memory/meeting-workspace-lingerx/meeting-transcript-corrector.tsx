import {
  Alert02Icon,
  Edit02Icon,
  GitCompareIcon,
  GitMergeIcon,
  RefreshIcon,
  RotateLeft01Icon,
  SplitIcon,
  UserEdit01Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { MeetingSpeakerPopover } from "./meeting-speaker-popover";
import {
  formatMeetingWorkspaceError,
  isWorkspaceErrorCode,
} from "./meeting-workspace-api";
import {
  buildSpeakerMap,
  canMergeAdjacentSegments,
  coerceWorkspaceString,
  filterWorkspaceObjects,
  formatOffsetTimestamp,
  MAX_TRANSCRIPT_SEGMENT_TEXT_LENGTH,
  type MeetingOriginalTranscriptSegment,
  type MeetingSpeakerBinding,
  type MeetingTranscriptSegment,
} from "./meeting-workspace-contract";
import {
  useApplyMeetingTranscriptEdit,
  useDeleteMeetingSpeaker,
  useMeetingTranscriptWorkspaceQuery,
  useUpsertMeetingSpeaker,
} from "./meeting-workspace-queries";
import { meetingWorkspaceMessages as m } from "./meeting-workspace.messages";

export type TranscriptWorkspaceMode = "reading" | "correcting";

export interface MeetingTranscriptCorrectorProps {
  captureId: string;
  mode: TranscriptWorkspaceMode;
  onModeChange: (mode: TranscriptWorkspaceMode) => void;
  onSeek?: (seconds: number) => void;
  spokenSeconds?: number;
  tenantId: string;
}

export function MeetingTranscriptCorrector({
  captureId,
  mode,
  onModeChange,
  onSeek,
  spokenSeconds,
  tenantId,
}: MeetingTranscriptCorrectorProps) {
  const t = useT();
  const transcriptQuery = useMeetingTranscriptWorkspaceQuery(
    tenantId,
    captureId,
  );
  const editMutation = useApplyMeetingTranscriptEdit();
  const upsertSpeakerMutation = useUpsertMeetingSpeaker();
  const deleteSpeakerMutation = useDeleteMeetingSpeaker();

  const scopeKey = `${tenantId}:${captureId}`;
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [splittingSegmentId, setSplittingSegmentId] = useState<string | null>(
    null,
  );
  const [splitFirstText, setSplitFirstText] = useState("");
  const [splitSecondText, setSplitSecondText] = useState("");
  const [speakerPopoverSegmentId, setSpeakerPopoverSegmentId] = useState<
    string | null
  >(null);
  const [conflictActive, setConflictActive] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  const editInFlightTokenRef = useRef<number | null>(null);
  const editLockSeqRef = useRef(0);
  const speakerTriggerRefs = useRef<Map<string, HTMLButtonElement | null>>(
    new Map(),
  );

  // Reset all local editor state synchronously when switching meetings or tenants.
  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setCompareOriginal(false);
    setConfirmResetOpen(false);
    setEditingSegmentId(null);
    setEditDraft("");
    setSplittingSegmentId(null);
    setSplitFirstText("");
    setSplitSecondText("");
    setSpeakerPopoverSegmentId(null);
    setConflictActive(false);
    setErrorMessage(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    scopeKeyRef.current = scopeKey;
    editInFlightTokenRef.current = null;
    return () => {
      mountedRef.current = false;
      editInFlightTokenRef.current = null;
    };
  }, [scopeKey]);

  const workspace = transcriptQuery.data;
  const segments = useMemo(
    () => filterWorkspaceObjects<MeetingTranscriptSegment>(workspace?.segments),
    [workspace?.segments],
  );
  const originalSegments = useMemo(
    () =>
      filterWorkspaceObjects<MeetingOriginalTranscriptSegment>(
        workspace?.original_segments,
      ),
    [workspace?.original_segments],
  );
  const speakers = useMemo(
    () => filterWorkspaceObjects<MeetingSpeakerBinding>(workspace?.speakers),
    [workspace?.speakers],
  );
  const speakerMap = useMemo(() => buildSpeakerMap(speakers), [speakers]);

  // Degrade calmly when the backend does not expose Wave 1 transcript APIs yet.
  if (transcriptQuery.workspaceUnsupported) {
    return null;
  }

  const busy =
    editMutation.isPending ||
    upsertSpeakerMutation.isPending ||
    deleteSpeakerMutation.isPending;

  async function runEdit(
    action: () => Promise<unknown>,
    onSuccess?: () => void,
  ): Promise<string | null> {
    if (editInFlightTokenRef.current !== null) return null;
    const token = ++editLockSeqRef.current;
    editInFlightTokenRef.current = token;
    const boundScope = scopeKey;
    setErrorMessage(null);
    try {
      await action();
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) {
        return null;
      }
      setConflictActive(false);
      onSuccess?.();
      return null;
    } catch (error) {
      if (!mountedRef.current || scopeKeyRef.current !== boundScope) {
        return null;
      }
      if (isWorkspaceErrorCode(error, "MEETING_TRANSCRIPT_CONFLICT")) {
        setConflictActive(true);
        return t(m.transcriptConflictBanner);
      }
      const formatted = formatMeetingWorkspaceError(error, t);
      setErrorMessage(formatted);
      return formatted;
    } finally {
      if (editInFlightTokenRef.current === token) {
        editInFlightTokenRef.current = null;
      }
    }
  }

  function startEditing(segment: MeetingTranscriptSegment) {
    setSplittingSegmentId(null);
    setSpeakerPopoverSegmentId(null);
    setEditingSegmentId(segment.id);
    setEditDraft(coerceWorkspaceString(segment.text));
    setErrorMessage(null);
  }

  function startSplitting(segment: MeetingTranscriptSegment) {
    setEditingSegmentId(null);
    setSpeakerPopoverSegmentId(null);
    setSplittingSegmentId(segment.id);
    const trimmed = coerceWorkspaceString(segment.text).trim();
    const midpoint = Math.max(1, Math.floor(trimmed.length / 2));
    const spaceAfter = trimmed.indexOf(" ", midpoint);
    const splitAt = spaceAfter > 0 ? spaceAfter : midpoint;
    setSplitFirstText(trimmed.slice(0, splitAt).trim());
    setSplitSecondText(trimmed.slice(splitAt).trim());
    setErrorMessage(null);
  }

  function handleInlineKeyDown(
    event: KeyboardEvent<HTMLTextAreaElement>,
    segment: MeetingTranscriptSegment,
  ) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setEditingSegmentId(null);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!workspace || busy) return;
      const boundTenantId = tenantId;
      const boundCaptureId = captureId;
      void runEdit(
        () =>
          editMutation.mutateAsync({
            tenantId: boundTenantId,
            captureId: boundCaptureId,
            body: {
              operation: "edit_text",
              expected_version: workspace.revision_version,
              segment_id: segment.id,
              text: editDraft,
            },
          }),
        () => setEditingSegmentId(null),
      );
    }
  }

  return (
    <div className="mb-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs
          items={[
            { id: "reading", label: t(m.transcriptModeReading) },
            { id: "correcting", label: t(m.transcriptModeCorrecting) },
          ]}
          label={t(m.transcriptModeLabel)}
          onChange={onModeChange}
          value={mode}
        />

        {mode === "correcting" && workspace ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-close={compareOriginal ? "" : undefined}
              onClick={() => setCompareOriginal((current) => !current)}
              size="compact"
              tone={compareOriginal ? "secondary" : "ghost"}
              type="button"
            >
              <Icon icon={GitCompareIcon} size={14} />
              {t(
                compareOriginal
                  ? m.transcriptHideOriginal
                  : m.transcriptCompareOriginal,
              )}
            </Button>
            {workspace.has_edits ? (
              <Button
                data-voice-risk="never"
                disabled={busy}
                onClick={() => setConfirmResetOpen(true)}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon icon={RotateLeft01Icon} size={14} />
                {t(m.transcriptResetAll)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {mode === "correcting" ? (
        <section
          aria-label={t(m.transcriptCorrectorLabel)}
          className="space-y-3 rounded-xl border border-app-border bg-app-surface p-4"
        >
          <p className="text-xs text-app-muted">
            {t(m.transcriptOriginalSafeHint)}
          </p>

          {conflictActive ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-app-border bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-ink"
              role="alert"
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  className="shrink-0 text-app-warning"
                  icon={Alert02Icon}
                  size={14}
                />
                {t(m.transcriptConflictBanner)}
              </span>
              <Button
                onClick={() => {
                  setConflictActive(false);
                  void transcriptQuery.refetch();
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={13} />
                {t(m.transcriptConflictRefresh)}
              </Button>
            </div>
          ) : null}

          {errorMessage ? (
            <p className="text-xs text-app-danger" role="alert">
              {errorMessage}
            </p>
          ) : null}

          {transcriptQuery.isPending ? (
            <p className="text-xs text-app-muted" role="status">
              {t(commonMessages.loading)}
            </p>
          ) : !workspace || segments.length === 0 ? (
            <p className="text-xs text-app-muted">
              {t(m.transcriptEmptySegments)}
            </p>
          ) : (
            <div
              className={
                compareOriginal
                  ? "grid grid-cols-1 gap-4 lg:grid-cols-2"
                  : "space-y-2.5"
              }
            >
              <div className="space-y-2.5">
                {segments.map((segment, index) => {
                  const nextSegment = segments[index + 1];
                  const mergeAllowed = canMergeAdjacentSegments(
                    segment,
                    nextSegment,
                  );
                  const binding = segment.speaker_id
                    ? speakerMap.get(segment.speaker_id)
                    : undefined;
                  const speakerLabel =
                    segment.speaker_name ||
                    binding?.display_name ||
                    binding?.fallback_label ||
                    segment.speaker_id ||
                    t(m.transcriptDefaultSpeaker);
                  const startMs =
                    typeof segment.start_offset_ms === "number" &&
                    Number.isFinite(segment.start_offset_ms) &&
                    segment.start_offset_ms >= 0
                      ? segment.start_offset_ms
                      : 0;
                  const endMs =
                    typeof segment.end_offset_ms === "number" &&
                    Number.isFinite(segment.end_offset_ms) &&
                    segment.end_offset_ms >= 0
                      ? segment.end_offset_ms
                      : startMs;
                  const startSec = startMs / 1000;
                  const endSec = endMs / 1000;
                  const isActiveSpoken =
                    spokenSeconds !== undefined &&
                    spokenSeconds >= startSec &&
                    spokenSeconds < Math.max(endSec, startSec + 0.5);
                  const isEditing = editingSegmentId === segment.id;
                  const isSplitting = splittingSegmentId === segment.id;
                  const isSpeakerOpen = speakerPopoverSegmentId === segment.id;
                  const formattedTime = formatOffsetTimestamp(
                    segment.start_offset_ms,
                  );

                  return (
                    <div
                      className={`rounded-lg border border-app-border bg-app-canvas px-3 py-2.5 transition-colors ${
                        isActiveSpoken ? "border-l-[3px] border-l-lake-500" : ""
                      }`}
                      data-active-segment={isActiveSpoken || undefined}
                      key={segment.id}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            aria-label={t(m.transcriptSeekTimestamp, {
                              time: formattedTime,
                            })}
                            className="rounded bg-app-surface-soft px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                            onClick={() => onSeek?.(startSec)}
                            type="button"
                          >
                            [{formattedTime}]
                          </button>

                          <button
                            className="inline-flex items-center gap-1 rounded-full bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-ink hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                            onClick={() =>
                              setSpeakerPopoverSegmentId((current) =>
                                current === segment.id ? null : segment.id,
                              )
                            }
                            ref={(node) => {
                              speakerTriggerRefs.current.set(segment.id, node);
                            }}
                            type="button"
                          >
                            <Icon icon={UserEdit01Icon} size={12} />
                            <span>{speakerLabel}</span>
                            {segment.speaker_is_self ? (
                              <span className="rounded-full bg-app-canvas px-1.5 text-[10px] text-app-muted">
                                {t(m.transcriptSegmentSelfBadge)}
                              </span>
                            ) : null}
                          </button>

                          {segment.edited ? (
                            <span className="rounded-full bg-app-surface-soft px-2 py-0.5 text-[10px] font-medium text-app-muted">
                              {t(m.transcriptSegmentEditedBadge)}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            disabled={busy}
                            onClick={() => startEditing(segment)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            <Icon icon={Edit02Icon} size={13} />
                            {t(m.transcriptSegmentEdit)}
                          </Button>
                          <Button
                            disabled={busy}
                            onClick={() => startSplitting(segment)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            <Icon icon={SplitIcon} size={13} />
                            {t(m.transcriptSegmentSplit)}
                          </Button>
                          {nextSegment ? (
                            <Button
                              data-voice-risk="confirm"
                              disabled={!mergeAllowed || busy}
                              onClick={() => {
                                const boundTenantId = tenantId;
                                const boundCaptureId = captureId;
                                void runEdit(() =>
                                  editMutation.mutateAsync({
                                    tenantId: boundTenantId,
                                    captureId: boundCaptureId,
                                    body: {
                                      operation: "merge_segments",
                                      expected_version:
                                        workspace.revision_version,
                                      segment_ids: [segment.id, nextSegment.id],
                                    },
                                  }),
                                );
                              }}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              <Icon icon={GitMergeIcon} size={13} />
                              {t(m.transcriptSegmentMerge)}
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {isEditing ? (
                        <div className="mt-2 space-y-2">
                          <textarea
                            aria-label={t(m.transcriptSegmentEdit)}
                            className="w-full resize-y rounded-lg border border-app-border bg-app-surface px-2.5 py-2 text-sm leading-6 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                            maxLength={MAX_TRANSCRIPT_SEGMENT_TEXT_LENGTH}
                            onChange={(event) =>
                              setEditDraft(event.target.value)
                            }
                            onKeyDown={(event) =>
                              handleInlineKeyDown(event, segment)
                            }
                            rows={3}
                            value={editDraft}
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              data-voice-close=""
                              disabled={busy}
                              onClick={() => setEditingSegmentId(null)}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              {t(commonMessages.cancel)}
                            </Button>
                            <Button
                              data-voice-risk="confirm"
                              disabled={busy || editDraft.trim().length === 0}
                              loading={editMutation.isPending}
                              onClick={() => {
                                const boundTenantId = tenantId;
                                const boundCaptureId = captureId;
                                void runEdit(
                                  () =>
                                    editMutation.mutateAsync({
                                      tenantId: boundTenantId,
                                      captureId: boundCaptureId,
                                      body: {
                                        operation: "edit_text",
                                        expected_version:
                                          workspace.revision_version,
                                        segment_id: segment.id,
                                        text: editDraft,
                                      },
                                    }),
                                  () => setEditingSegmentId(null),
                                );
                              }}
                              size="compact"
                              tone="primary"
                              type="button"
                            >
                              {t(m.transcriptSegmentSave)}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <p className="mt-1.5 text-sm leading-6 text-app-ink">
                          {segment.text}
                        </p>
                      )}

                      {isSplitting ? (
                        <div className="mt-2.5 space-y-2 rounded-lg border border-app-border bg-app-surface p-3">
                          <p className="text-xs font-medium text-app-ink">
                            {t(m.transcriptSplitTitle)}
                          </p>
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <div className="space-y-1">
                              <label className="block text-[11px] text-app-muted">
                                {t(m.transcriptSplitFirstLabel)}
                              </label>
                              <textarea
                                aria-label={t(m.transcriptSplitFirstLabel)}
                                className="w-full rounded-md border border-app-border bg-app-canvas px-2 py-1.5 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                                maxLength={MAX_TRANSCRIPT_SEGMENT_TEXT_LENGTH}
                                onChange={(event) =>
                                  setSplitFirstText(event.target.value)
                                }
                                rows={2}
                                value={splitFirstText}
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="block text-[11px] text-app-muted">
                                {t(m.transcriptSplitSecondLabel)}
                              </label>
                              <textarea
                                aria-label={t(m.transcriptSplitSecondLabel)}
                                className="w-full rounded-md border border-app-border bg-app-canvas px-2 py-1.5 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                                maxLength={MAX_TRANSCRIPT_SEGMENT_TEXT_LENGTH}
                                onChange={(event) =>
                                  setSplitSecondText(event.target.value)
                                }
                                rows={2}
                                value={splitSecondText}
                              />
                            </div>
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              data-voice-close=""
                              disabled={busy}
                              onClick={() => setSplittingSegmentId(null)}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              {t(commonMessages.cancel)}
                            </Button>
                            <Button
                              data-voice-risk="confirm"
                              disabled={
                                busy ||
                                !splitFirstText.trim() ||
                                !splitSecondText.trim()
                              }
                              onClick={() => {
                                const boundTenantId = tenantId;
                                const boundCaptureId = captureId;
                                void runEdit(
                                  () =>
                                    editMutation.mutateAsync({
                                      tenantId: boundTenantId,
                                      captureId: boundCaptureId,
                                      body: {
                                        operation: "split_segment",
                                        expected_version:
                                          workspace.revision_version,
                                        segment_id: segment.id,
                                        first_text: splitFirstText.trim(),
                                        second_text: splitSecondText.trim(),
                                      },
                                    }),
                                  () => setSplittingSegmentId(null),
                                );
                              }}
                              size="compact"
                              tone="primary"
                              type="button"
                            >
                              {t(m.transcriptSplitApply)}
                            </Button>
                          </div>
                        </div>
                      ) : null}

                      {isSpeakerOpen ? (
                        <MeetingSpeakerPopover
                          busy={busy}
                          onAssignSegmentSpeaker={(segmentId, speakerId) => {
                            const boundTenantId = tenantId;
                            const boundCaptureId = captureId;
                            return runEdit(() =>
                              editMutation.mutateAsync({
                                tenantId: boundTenantId,
                                captureId: boundCaptureId,
                                body: {
                                  operation: "assign_segment_speaker",
                                  expected_version: workspace.revision_version,
                                  segment_id: segmentId,
                                  speaker_id: speakerId,
                                },
                              }),
                            );
                          }}
                          onClose={() => setSpeakerPopoverSegmentId(null)}
                          onResetSpeaker={(speakerId) => {
                            const boundTenantId = tenantId;
                            const boundCaptureId = captureId;
                            return runEdit(() =>
                              deleteSpeakerMutation.mutateAsync({
                                tenantId: boundTenantId,
                                captureId: boundCaptureId,
                                speakerId,
                              }),
                            );
                          }}
                          onUpsertSpeaker={({
                            speakerId,
                            displayName,
                            isSelf,
                            wikiContactId,
                            contactDocumentId,
                          }) => {
                            const boundTenantId = tenantId;
                            const boundCaptureId = captureId;
                            return runEdit(() =>
                              upsertSpeakerMutation.mutateAsync({
                                tenantId: boundTenantId,
                                captureId: boundCaptureId,
                                speakerId,
                                body: {
                                  display_name: displayName,
                                  is_self: isSelf,
                                  ...(isSelf
                                    ? { save_as_self_profile: true }
                                    : {}),
                                  ...(wikiContactId
                                    ? { wiki_contact_id: wikiContactId }
                                    : {}),
                                  ...(contactDocumentId
                                    ? {
                                        contact_document_id: contactDocumentId,
                                      }
                                    : {}),
                                },
                              }),
                            );
                          }}
                          returnFocusTo={
                            speakerTriggerRefs.current.get(segment.id) ?? null
                          }
                          segment={segment}
                          speakers={speakers}
                          tenantId={tenantId}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {compareOriginal ? (
                <aside
                  aria-label={t(m.transcriptOriginalColumnTitle)}
                  className="space-y-2 rounded-lg border border-app-border bg-app-canvas p-3"
                >
                  <h3 className="text-xs font-medium text-app-muted">
                    {t(m.transcriptOriginalColumnTitle)}
                  </h3>
                  {originalSegments.length === 0 ? (
                    <p className="text-xs text-app-muted">
                      {t(m.transcriptEmptySegments)}
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {originalSegments.map((orig, index) => {
                        const origSpeakerLabel = orig.speaker_id
                          ? (speakerMap.get(orig.speaker_id)?.fallback_label ??
                            orig.speaker_id)
                          : undefined;
                        return (
                          <div
                            className="rounded-md bg-app-surface px-2.5 py-2 text-xs leading-5 text-app-muted"
                            key={orig.id || `orig-${index}`}
                          >
                            <div className="mb-0.5 flex items-center gap-2 font-mono text-[11px] tabular-nums">
                              <span>
                                [{formatOffsetTimestamp(orig.start_offset_ms)}]
                              </span>
                              {origSpeakerLabel ? (
                                <span className="font-sans font-medium">
                                  {origSpeakerLabel}
                                </span>
                              ) : null}
                            </div>
                            <p className="text-app-ink">
                              {coerceWorkspaceString(orig.text)}
                            </p>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </aside>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {confirmResetOpen && workspace ? (
        <ConfirmDialog
          confirmLabel={t(m.transcriptResetConfirmAction)}
          confirmTone="danger"
          description={t(m.transcriptResetConfirmBody)}
          onCancel={() => setConfirmResetOpen(false)}
          onConfirm={() => {
            const boundTenantId = tenantId;
            const boundCaptureId = captureId;
            void runEdit(
              () =>
                editMutation.mutateAsync({
                  tenantId: boundTenantId,
                  captureId: boundCaptureId,
                  body: {
                    operation: "reset_to_original",
                    expected_version: workspace.revision_version,
                  },
                }),
              () => setConfirmResetOpen(false),
            );
          }}
          pending={editMutation.isPending}
          title={t(m.transcriptResetConfirmTitle)}
          voiceRisk="never"
        />
      ) : null}
    </div>
  );
}
