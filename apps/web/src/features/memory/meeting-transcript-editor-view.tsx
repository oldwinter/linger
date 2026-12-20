import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  PauseIcon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  downloadArtifactPreview,
  loadArtifactPreview,
  triggerArtifactDownload,
  type LoadedArtifactPreview,
} from "@/features/rooms/files/artifact-preview-loader";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { meetingsMessages as m } from "./meetings.messages";
import {
  buildTranscriptWebVtt,
  buildSourceTranscriptWebVtt,
  encodeSelectedWav,
  formatEditTime,
  moveTranscriptSegment,
  segmentDuration,
  transcriptEditSegments,
  updateTranscriptBoundary,
  type TranscriptEditSegment,
} from "./meeting-transcript-editor";

interface MeetingTranscriptEditorProps {
  client: TeamHubClient;
  recordingDocumentId?: string;
  recordingFilename: string;
  recordingVersionId?: string;
  transcriptDocumentId?: string;
  transcriptVersionId?: string;
}

/**
 * A local, read-only-source editor. Every edit stays in component state until
 * the person downloads the derived WAV and WebVTT files.
 */
export function MeetingTranscriptEditor({
  client,
  recordingDocumentId,
  recordingFilename,
  recordingVersionId,
  transcriptDocumentId,
  transcriptVersionId,
}: MeetingTranscriptEditorProps) {
  const t = useT();
  const [transcriptText, setTranscriptText] = useState<string>();
  const [segments, setSegments] = useState<TranscriptEditSegment[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [transcriptError, setTranscriptError] = useState<string>();
  const [trackError, setTrackError] = useState<string>();
  const [trackPreview, setTrackPreview] = useState<LoadedArtifactPreview>();
  const [trackDuration, setTrackDuration] = useState(0);
  const [trackCaptionUrl, setTrackCaptionUrl] = useState<string>();
  const [previewIndex, setPreviewIndex] = useState<number>();
  const [previewSegment, setPreviewSegment] = useState<TranscriptEditSegment>();
  const [previewing, setPreviewing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const previewAudio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let loadedTranscript: LoadedArtifactPreview | undefined;
    let loadedTrack: LoadedArtifactPreview | undefined;
    setTranscriptText(undefined);
    setSegments([]);
    setSelectedIds(new Set());
    setTranscriptError(undefined);
    setTrackError(
      recordingDocumentId && recordingVersionId
        ? undefined
        : translate(m.missingAudioTrack),
    );
    setTrackPreview(undefined);
    setTrackDuration(0);
    setPreviewIndex(undefined);
    setPreviewSegment(undefined);
    setPreviewing(false);
    setActionError(undefined);

    async function loadFiles() {
      if (transcriptDocumentId && transcriptVersionId) {
        try {
          loadedTranscript = await loadArtifactPreview({
            client,
            documentId: transcriptDocumentId,
            signal: controller.signal,
            versionId: transcriptVersionId,
          });
          const text = loadedTranscript.textContent ?? "";
          if (active) {
            const next = transcriptEditSegments(text);
            setTranscriptText(text);
            setSegments(next);
            setSelectedIds(new Set(next.map((segment) => segment.id)));
          }
        } catch (error) {
          if (active && !controller.signal.aborted)
            setTranscriptError(formatEditorError(error, false));
        }
      } else if (active) {
        setTranscriptError(translate(m.fileUnavailable));
      }

      if (!recordingDocumentId || !recordingVersionId) return;
      try {
        loadedTrack = await loadArtifactPreview({
          client,
          documentId: recordingDocumentId,
          signal: controller.signal,
          versionId: recordingVersionId,
        });
        const mediaType = loadedTrack.version.media_type.toLowerCase();
        if (
          active &&
          loadedTrack.objectUrl &&
          loadedTrack.decision.kind === "media" &&
          mediaType.startsWith("audio/")
        ) {
          setTrackPreview(loadedTrack);
        } else if (active) {
          setTrackError(translate(m.audioTrackUnavailable));
          loadedTrack.dispose();
          loadedTrack = undefined;
        }
      } catch (error) {
        if (active && !controller.signal.aborted)
          setTrackError(formatEditorError(error, true));
      }
    }

    void loadFiles();
    return () => {
      active = false;
      controller.abort();
      loadedTranscript?.dispose();
      loadedTrack?.dispose();
    };
  }, [
    client,
    recordingDocumentId,
    recordingVersionId,
    transcriptDocumentId,
    transcriptVersionId,
  ]);

  const selectedSegments = useMemo(
    () => segments.filter((segment) => selectedIds.has(segment.id)),
    [segments, selectedIds],
  );
  const sourceReady = Boolean(trackPreview?.objectUrl);

  useEffect(() => {
    if (segments.length === 0) {
      setTrackCaptionUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(
      new Blob([buildSourceTranscriptWebVtt(segments)], {
        type: "text/vtt;charset=utf-8",
      }),
    );
    setTrackCaptionUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [segments]);

  function toggleSelected(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setActionError(undefined);
  }

  function changeBoundary(
    id: string,
    boundary: "start" | "end",
    value: string,
  ) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return;
    setSegments((current) =>
      current.map((segment) =>
        segment.id === id
          ? updateTranscriptBoundary(
              segment,
              boundary,
              parsed,
              trackDuration > 0 ? trackDuration : undefined,
            )
          : segment,
      ),
    );
  }

  function move(index: number, direction: -1 | 1) {
    setSegments((current) => moveTranscriptSegment(current, index, direction));
    setActionError(undefined);
  }

  function playSegment(segment: TranscriptEditSegment, index: number) {
    const audio = previewAudio.current;
    if (!audio || !sourceReady) {
      setActionError(translate(m.audioTrackUnavailable));
      return;
    }
    audio.currentTime = Math.min(
      Math.max(segment.start, 0),
      Number.isFinite(audio.duration) ? audio.duration : segment.start,
    );
    setPreviewIndex(index);
    setPreviewSegment(segment);
    setPreviewing(true);
    void audio.play().catch(() => {
      setPreviewing(false);
      setActionError(translate(m.audioTrackUnavailable));
    });
  }

  function stopPreview() {
    previewAudio.current?.pause();
    setPreviewing(false);
    setPreviewIndex(undefined);
    setPreviewSegment(undefined);
  }

  function playSelected() {
    const first = selectedSegments[0];
    if (!first) return;
    playSegment(first, 0);
  }

  function advancePreview() {
    if (previewIndex === -1) {
      stopPreview();
      return;
    }
    const nextIndex = (previewIndex ?? -1) + 1;
    const next = selectedSegments[nextIndex];
    if (!next) {
      stopPreview();
      return;
    }
    playSegment(next, nextIndex);
  }

  function keepInsideSegment() {
    const audio = previewAudio.current;
    const segment =
      previewIndex === undefined
        ? undefined
        : previewIndex < 0
          ? previewSegment
          : selectedSegments[previewIndex];
    if (!audio || !segment || !previewing) return;
    if (audio.currentTime >= segment.end) advancePreview();
  }

  async function exportSelection() {
    if (!trackPreview || !sourceReady || selectedSegments.length === 0) return;
    const controller = new AbortController();
    setExporting(true);
    setActionError(undefined);
    try {
      const source = await downloadArtifactPreview({
        client,
        preview: trackPreview,
        signal: controller.signal,
      });
      const AudioContextConstructor = getAudioContextConstructor();
      if (!AudioContextConstructor)
        throw new Error("Audio export is unavailable.");
      const context = new AudioContextConstructor();
      try {
        const decoded = await context.decodeAudioData(
          await source.arrayBuffer(),
        );
        const wav = encodeSelectedWav(decoded, selectedSegments);
        const base =
          recordingFilename.replace(/\.[^./]+$/u, "") || "meeting-cut";
        triggerArtifactDownload(wav, `${base}-cut.wav`);
        triggerArtifactDownload(
          new Blob([buildTranscriptWebVtt(selectedSegments)], {
            type: "text/vtt;charset=utf-8",
          }),
          `${base}-cut.vtt`,
        );
      } finally {
        await context.close();
      }
    } catch (error) {
      setActionError(
        error instanceof TeamHubError && [401, 403].includes(error.status)
          ? translate(m.authorizationLost)
          : translate(m.exportFailed),
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <section
      aria-label={t(m.transcriptEditor)}
      className="meeting-transcript-editor mt-5 rounded-xl border border-app-border bg-app-surface p-4"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.transcriptEditor)}
          </h3>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-app-muted">
            {t(m.transcriptEditorDescription)}
          </p>
        </div>
        <span className="text-xs text-app-muted">{t(m.sourceUnchanged)}</span>
      </header>
      {transcriptError ? (
        <p className="mt-4 text-sm text-app-danger" role="alert">
          {transcriptError}
        </p>
      ) : transcriptText === undefined ? (
        <p className="mt-4 text-sm text-app-muted" role="status">
          {t(m.loadingTranscript)}
        </p>
      ) : segments.length === 0 ? (
        <p className="mt-4 text-sm text-app-muted" role="status">
          {t(m.noTimestampedUtterances)}
        </p>
      ) : (
        <>
          {trackError ? (
            <p className="mt-4 text-sm text-app-danger" role="alert">
              {trackError}
            </p>
          ) : null}
          {sourceReady ? (
            <audio
              aria-label={t(m.recording)}
              className="mt-4 w-full"
              controls
              onDurationChange={(event) =>
                setTrackDuration(event.currentTarget.duration)
              }
              onEnded={advancePreview}
              onLoadedMetadata={(event) =>
                setTrackDuration(event.currentTarget.duration)
              }
              onPause={() => setPreviewing(false)}
              onTimeUpdate={keepInsideSegment}
              ref={previewAudio}
              src={trackPreview?.objectUrl}
            >
              <track
                default
                kind="captions"
                label={t(m.transcript)}
                src={trackCaptionUrl ?? "data:text/vtt,WEBVTT"}
                srcLang="en"
              />
            </audio>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="text-xs tabular-nums text-app-muted">
              {t(m.selectedUtterances, { count: selectedSegments.length })}
            </span>
            <Button
              disabled={!sourceReady || selectedSegments.length === 0}
              onClick={previewing ? stopPreview : playSelected}
              size="compact"
              tone="secondary"
            >
              <Icon icon={previewing ? PauseIcon : PlayIcon} size={14} />
              {t(previewing ? m.stopPreview : m.previewSelection)}
            </Button>
            <Button
              disabled={
                exporting || !sourceReady || selectedSegments.length === 0
              }
              onClick={() => void exportSelection()}
              size="compact"
              tone="primary"
            >
              {t(exporting ? m.exportingSelection : m.exportSelection)}
            </Button>
          </div>
          {actionError ? (
            <p className="mt-2 text-xs text-app-danger" role="alert">
              {actionError}
            </p>
          ) : null}
          <ol className="mt-4 flex flex-col gap-2">
            {segments.map((segment, index) => {
              const selected = selectedIds.has(segment.id);
              return (
                <li
                  className={`rounded-lg border p-3 ${
                    selected
                      ? "border-app-ink/35 bg-app-selected/35"
                      : "border-app-border bg-app-surface"
                  }`}
                  key={segment.id}
                >
                  <div className="flex items-start gap-3">
                    <input
                      aria-label={t(m.selectUtterance, { position: index + 1 })}
                      checked={selected}
                      className="mt-1 size-4 accent-[var(--app-ink)]"
                      onChange={() => toggleSelected(segment.id)}
                      type="checkbox"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-5 text-app-ink">
                        {segment.text}
                      </p>
                      <div className="mt-2 grid grid-cols-2 gap-2 sm:max-w-sm">
                        <label className="flex flex-col gap-1 text-[11px] text-app-muted">
                          {t(m.startBoundary, { position: index + 1 })}
                          <input
                            aria-label={t(m.startBoundary, {
                              position: index + 1,
                            })}
                            className="h-8 rounded-md border border-app-border bg-app-surface px-2 text-xs tabular-nums text-app-ink"
                            min={0}
                            max={trackDuration || undefined}
                            onChange={(event) =>
                              changeBoundary(
                                segment.id,
                                "start",
                                event.target.value,
                              )
                            }
                            step={0.01}
                            type="number"
                            value={segment.start.toFixed(2)}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-[11px] text-app-muted">
                          {t(m.endBoundary, { position: index + 1 })}
                          <input
                            aria-label={t(m.endBoundary, {
                              position: index + 1,
                            })}
                            className="h-8 rounded-md border border-app-border bg-app-surface px-2 text-xs tabular-nums text-app-ink"
                            min={0}
                            max={trackDuration || undefined}
                            onChange={(event) =>
                              changeBoundary(
                                segment.id,
                                "end",
                                event.target.value,
                              )
                            }
                            step={0.01}
                            type="number"
                            value={segment.end.toFixed(2)}
                          />
                        </label>
                      </div>
                      <span className="mt-2 block text-[11px] tabular-nums text-app-muted">
                        {formatEditTime(segment.start)} –{" "}
                        {formatEditTime(segment.end)}
                        {" · "}
                        {segmentDuration(segment).toFixed(2)}s
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-col gap-1">
                      <Button
                        aria-label={t(m.playUtterance, {
                          time: formatEditTime(segment.start),
                        })}
                        disabled={!sourceReady}
                        onClick={() =>
                          playSegment(
                            segment,
                            selectedSegments.findIndex(
                              (item) => item.id === segment.id,
                            ),
                          )
                        }
                        size="compactIcon"
                        tone="ghost"
                      >
                        <Icon icon={PlayIcon} size={14} />
                      </Button>
                      <Button
                        aria-label={t(m.moveUtteranceEarlier, {
                          position: index + 1,
                        })}
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                        size="compactIcon"
                        tone="ghost"
                      >
                        <Icon icon={ArrowUp01Icon} size={14} />
                      </Button>
                      <Button
                        aria-label={t(m.moveUtteranceLater, {
                          position: index + 1,
                        })}
                        disabled={index === segments.length - 1}
                        onClick={() => move(index, 1)}
                        size="compactIcon"
                        tone="ghost"
                      >
                        <Icon icon={ArrowDown01Icon} size={14} />
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

function getAudioContextConstructor() {
  if (typeof window === "undefined") return undefined;
  const audioWindow = window as Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
}

function formatEditorError(error: unknown, source: boolean): string {
  if (error instanceof TeamHubError && [401, 403].includes(error.status))
    return translate(m.authorizationLost);
  if (error instanceof TeamHubError && error.status === 404)
    return translate(source ? m.audioTrackUnavailable : m.fileUnavailable);
  if (error instanceof Error && error.message.trim()) return error.message;
  return translate(source ? m.audioTrackUnavailable : m.fileUnavailable);
}
