import {
  AudioWave01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Mic01Icon,
  StopIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { type ChangeEvent, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm/store";
import { useT } from "@/i18n/use-translation";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import type {
  RegisterVoiceProfileRequest,
  VoiceClipQualityMetrics,
  VoiceProfile,
  VoiceProfileRole,
  VoiceRoleAssignments,
} from "./types";
import { voiceCompanionStrings as m } from "./voice-companion.messages";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";
import {
  bytesToBase64,
  encodeMonoPcm16Wav,
  IDEAL_CLIP_DURATION_SEC,
  inspectLocalWavBytes,
  MAX_CLIP_DURATION_SEC,
} from "./wav-utils";

const UNASSIGNED_VALUE = "__unassigned__";
const VOICE_ROLES: readonly VoiceProfileRole[] = [
  "another_me",
  "podcast_host",
  "co_host",
];

export interface VoiceCloneStudioProps {
  readonly profiles: readonly VoiceProfile[];
  readonly assignments: VoiceRoleAssignments;
  readonly isRegistering?: boolean;
  readonly isAssigning?: boolean;
  readonly isDeleting?: boolean;
  readonly simpleMode?: boolean;
  readonly errorMessage?: string | null;
  readonly onRegisterVoice: (
    request: RegisterVoiceProfileRequest,
  ) => Promise<void> | void;
  readonly onAssignRole: (
    role: VoiceProfileRole,
    profileId: string | null,
  ) => Promise<void> | void;
  readonly onDeleteVoice: (profileId: string) => Promise<void> | void;
}

interface ActiveCaptureSession {
  readonly stream: MediaStream;
  readonly audioContext: AudioContext;
  readonly source: MediaStreamAudioSourceNode;
  readonly processor: ScriptProcessorNode;
  readonly zeroGain: GainNode | null;
  readonly chunks: Float32Array[];
  readonly sampleRate: number;
  readonly intervalId: number;
}

interface PendingClipState {
  readonly fileName: string;
  readonly wavBase64: string;
  readonly metrics: VoiceClipQualityMetrics;
}

function qualityMeterColor(score: number): string {
  if (score >= 75) return "bg-app-success";
  if (score >= 50) return "bg-app-warning";
  return "bg-app-danger";
}

function qualityPillTone(score: number): "danger" | "success" | "warning" {
  if (score >= 75) return "success";
  if (score >= 50) return "warning";
  return "danger";
}

function roleLabel(t: ReturnType<typeof useT>, role: VoiceProfileRole): string {
  switch (role) {
    case "another_me":
      return t(m.roleAnotherMe);
    case "podcast_host":
      return t(m.rolePodcastHost);
    case "co_host":
      return t(m.roleCoHost);
  }
}

function stopStreamTracks(stream: MediaStream) {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function teardownCaptureSession(session: ActiveCaptureSession) {
  window.clearInterval(session.intervalId);
  session.processor.onaudioprocess = null;
  try {
    session.source.disconnect();
  } catch {
    // Node may already be disconnected.
  }
  try {
    session.processor.disconnect();
  } catch {
    // Node may already be disconnected.
  }
  if (session.zeroGain) {
    try {
      session.zeroGain.disconnect();
    } catch {
      // Node may already be disconnected.
    }
  }
  stopStreamTracks(session.stream);
  void session.audioContext.close().catch(() => {});
}

/**
 * Local Voice Cloning Studio: 10-second reference clip recorder/uploader with
 * live quality score meter, active voice assignment for Another Me and Commute
 * Briefing podcast hosts, and explicit delete confirmation dialog.
 */
export function VoiceCloneStudio({
  assignments,
  errorMessage,
  isAssigning = false,
  isDeleting = false,
  isRegistering = false,
  onAssignRole,
  onDeleteVoice,
  onRegisterVoice,
  profiles: rawProfiles,
  simpleMode = false,
}: VoiceCloneStudioProps) {
  const t = useT();
  const profiles: readonly VoiceProfile[] = Array.isArray(rawProfiles)
    ? rawProfiles.filter(
        (profile) =>
          typeof profile?.id === "string" &&
          Number.isFinite(profile.durationSec),
      )
    : [];
  const savingRef = useRef(false);
  const deletingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const captureRef = useRef<ActiveCaptureSession | null>(null);
  const mountedRef = useRef(true);
  const startingCaptureRef = useRef(false);

  const [name, setName] = useState("");
  const [role, setRole] = useState<VoiceProfileRole>("another_me");
  const [pendingClip, setPendingClip] = useState<PendingClipState | null>(null);
  const [clipError, setClipError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<VoiceProfile | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startingCaptureRef.current = false;
      const active = captureRef.current;
      if (!active) return;
      captureRef.current = null;
      teardownCaptureSession(active);
    };
  }, []);

  function applyClipBytes(bytes: Uint8Array, fileName: string) {
    const inspection = inspectLocalWavBytes(bytes, t);
    if (!inspection.valid || !inspection.metrics) {
      setPendingClip(null);
      setClipError(inspection.errorMessage ?? t(m.wavValidationFailed));
      return;
    }
    setClipError(null);
    setPendingClip({
      fileName,
      wavBase64: bytesToBase64(bytes),
      metrics: inspection.metrics,
    });
  }

  function finalizeRecordedClip(session: ActiveCaptureSession) {
    if (captureRef.current === session) {
      captureRef.current = null;
    }
    teardownCaptureSession(session);
    if (!mountedRef.current) return;
    setIsRecording(false);

    const totalLength = session.chunks.reduce(
      (sum, chunk) => sum + chunk.length,
      0,
    );
    const merged = new Float32Array(totalLength);
    let offset = 0;
    for (const chunk of session.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    const wavBytes = encodeMonoPcm16Wav(merged, session.sampleRate);
    applyClipBytes(wavBytes, "recorded-reference.wav");
  }

  async function handleStartRecording() {
    if (startingCaptureRef.current || captureRef.current) return;
    setClipError(null);
    pauseBotFmForExclusiveAudio();
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === "undefined"
    ) {
      setClipError(t(m.recordingUnsupported));
      return;
    }

    startingCaptureRef.current = true;
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let zeroGain: GainNode | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      if (!mountedRef.current || !startingCaptureRef.current) {
        stopStreamTracks(stream);
        return;
      }
      audioContext = new AudioContext();
      if (typeof audioContext.resume === "function") {
        await audioContext.resume();
      }
      if (!mountedRef.current || !startingCaptureRef.current) {
        stopStreamTracks(stream);
        void audioContext.close().catch(() => {});
        return;
      }
      source = audioContext.createMediaStreamSource(stream);
      processor = audioContext.createScriptProcessor(4_096, 1, 1);
      zeroGain =
        typeof audioContext.createGain === "function"
          ? audioContext.createGain()
          : null;
      const chunks: Float32Array[] = [];

      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(channel));
      };
      source.connect(processor);
      if (zeroGain) {
        zeroGain.gain.value = 0;
        processor.connect(zeroGain);
        zeroGain.connect(audioContext.destination);
      } else {
        processor.connect(audioContext.destination);
      }

      const startedAt = Date.now();
      setRecordingSeconds(0);
      setIsRecording(true);

      const intervalId = window.setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1_000);
        setRecordingSeconds(elapsed);
        if (elapsed >= MAX_CLIP_DURATION_SEC && captureRef.current) {
          finalizeRecordedClip(captureRef.current);
        }
      }, 250);

      captureRef.current = {
        stream,
        audioContext,
        source,
        processor,
        zeroGain,
        chunks,
        sampleRate: audioContext.sampleRate,
        intervalId,
      };
    } catch {
      if (processor) {
        processor.onaudioprocess = null;
        try {
          processor.disconnect();
        } catch {
          // Ignore disconnect errors on partial setup.
        }
      }
      if (zeroGain) {
        try {
          zeroGain.disconnect();
        } catch {
          // Ignore disconnect errors on partial setup.
        }
      }
      if (source) {
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors on partial setup.
        }
      }
      if (stream) stopStreamTracks(stream);
      if (audioContext) void audioContext.close().catch(() => {});
      if (mountedRef.current) {
        setClipError(t(m.recordingUnsupported));
      }
    } finally {
      startingCaptureRef.current = false;
    }
  }

  function handleStopRecording() {
    if (!captureRef.current) return;
    finalizeRecordedClip(captureRef.current);
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const buffer = await file.arrayBuffer().catch(() => null);
    if (!mountedRef.current) return;
    if (!buffer) {
      setPendingClip(null);
      setClipError(t(m.wavValidationFailed));
      return;
    }
    applyClipBytes(new Uint8Array(buffer), file.name);
    if (!name.trim()) {
      const base = file.name.replace(/\.wav$/iu, "").trim();
      if (base) setName(base);
    }
  }

  async function handleSaveProfile() {
    const trimmedName = name.trim();
    if (!trimmedName || !pendingClip || savingRef.current || isRegistering)
      return;
    savingRef.current = true;
    setClipError(null);
    try {
      await onRegisterVoice({
        name: trimmedName,
        role,
        audioWavBase64: pendingClip.wavBase64,
        activateForRole: true,
      });
    } catch {
      // Preserve draft clip and profile name so the user can retry cleanly.
      return;
    } finally {
      savingRef.current = false;
    }
    if (!mountedRef.current) return;
    setName("");
    setPendingClip(null);
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deletingRef.current || isDeleting) return;
    deletingRef.current = true;
    const targetId = deleteTarget.id;
    setDeleteTarget(null);
    try {
      await onDeleteVoice(targetId);
    } catch {
      // Error surfaced via parent errorMessage.
    } finally {
      deletingRef.current = false;
    }
  }

  const assignedRolesByProfile = new Map<string, VoiceProfileRole[]>();
  for (const assignedRole of VOICE_ROLES) {
    const id = assignments[assignedRole];
    if (!id) continue;
    const list = assignedRolesByProfile.get(id) ?? [];
    list.push(assignedRole);
    assignedRolesByProfile.set(id, list);
  }

  const canSave =
    Boolean(name.trim()) &&
    pendingClip !== null &&
    !isRegistering &&
    !isRecording;

  return (
    <div
      className="flex min-w-0 flex-col gap-5"
      data-voice-companion-section="voice-clone-studio"
    >
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-app-ink">
          {t(m.studioHeading)}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-app-muted">
          {t(m.studioDescription)}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-app-muted">
          {t(m.studioComplianceNotice)}
        </p>
      </div>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {/* 10-second reference clip recorder / uploader card */}
      <section
        aria-label={t(m.recordCardTitle)}
        className="min-w-0 rounded-xl border border-app-border bg-app-surface p-4 shadow-sm"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              className="shrink-0 text-app-ink"
              icon={AudioWave01Icon}
              size={16}
            />
            <h3 className="text-sm font-semibold text-app-ink">
              {t(m.recordCardTitle)}
            </h3>
          </div>
          <StatusPill tone="info">
            {t(m.idealDurationBadge, { seconds: IDEAL_CLIP_DURATION_SEC })}
          </StatusPill>
        </div>

        <p className="mt-2 rounded-lg bg-app-surface-soft px-3 py-2 text-xs leading-relaxed text-app-muted [overflow-wrap:anywhere]">
          {t(m.recordSamplePrompt)}
        </p>

        <div className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
          <Field
            label={t(m.profileNameLabel)}
            onChange={(event) => setName(event.target.value)}
            placeholder={t(m.profileNamePlaceholder)}
            value={name}
          />
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-sm font-medium text-app-ink">
              {t(m.profileRoleLabel)}
            </span>
            <Select
              aria-label={t(m.profileRoleLabel)}
              onValueChange={(nextValue) => {
                if (
                  nextValue === "another_me" ||
                  nextValue === "podcast_host" ||
                  nextValue === "co_host"
                ) {
                  setRole(nextValue);
                }
              }}
              value={role}
            >
              <SelectItem value="another_me">{t(m.roleAnotherMe)}</SelectItem>
              <SelectItem value="podcast_host">
                {t(m.rolePodcastHost)}
              </SelectItem>
              <SelectItem value="co_host">{t(m.roleCoHost)}</SelectItem>
            </Select>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {isRecording ? (
            <Button onClick={handleStopRecording} tone="danger">
              <Icon icon={StopIcon} size={16} />
              {t(m.stopRecording, { seconds: String(recordingSeconds) })}
            </Button>
          ) : (
            <Button
              onClick={() => {
                void handleStartRecording();
              }}
              tone="secondary"
            >
              <Icon icon={Mic01Icon} size={16} />
              {t(m.startRecording)}
            </Button>
          )}

          <input
            accept=".wav,audio/wav"
            aria-label={t(m.uploadWavButton)}
            className="hidden"
            data-testid="voice-clone-wav-input"
            onChange={(event) => {
              void handleFileSelected(event);
            }}
            ref={fileInputRef}
            type="file"
          />
          <Button
            disabled={isRecording}
            onClick={() => fileInputRef.current?.click()}
            tone="secondary"
          >
            <Icon icon={Upload01Icon} size={16} />
            {t(m.uploadWavButton)}
          </Button>

          {pendingClip ? (
            <Button
              disabled={isRegistering}
              onClick={() => {
                setPendingClip(null);
                setClipError(null);
              }}
              size="compact"
              tone="ghost"
            >
              {t(m.clearPendingClip)}
            </Button>
          ) : null}

          <Button
            className="sm:ml-auto"
            disabled={!canSave}
            loading={isRegistering}
            onClick={() => {
              void handleSaveProfile();
            }}
            tone="primary"
          >
            {isRegistering ? t(m.savingVoiceProfile) : t(m.saveVoiceProfile)}
          </Button>
        </div>

        {isRecording ? (
          <p className="mt-2.5 text-xs text-app-warning" role="status">
            {t(m.recordingActiveHint)}
          </p>
        ) : null}

        {clipError ? (
          <div className="mt-3">
            <FormFeedback tone="danger">{clipError}</FormFeedback>
          </div>
        ) : null}

        {pendingClip ? (
          <div
            className="mt-4 min-w-0 rounded-lg border border-app-border bg-app-surface-soft p-3"
            data-testid="clip-quality-meter"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-app-ink">
                <Icon
                  className="shrink-0 text-app-success"
                  icon={CheckmarkCircle02Icon}
                  size={14}
                />
                <span className="shrink-0">{t(m.qualityScoreLabel)}</span>
                <span className="truncate text-app-muted">
                  ({pendingClip.fileName})
                </span>
              </div>
              <StatusPill
                tone={qualityPillTone(pendingClip.metrics.qualityScore)}
              >
                {t(m.qualityScoreValue, {
                  score: String(pendingClip.metrics.qualityScore),
                })}
              </StatusPill>
            </div>
            <div
              aria-label={t(m.qualityScoreLabel)}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={pendingClip.metrics.qualityScore}
              className="mt-2 h-2 w-full overflow-hidden rounded-full bg-border"
              role="progressbar"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-all duration-150 motion-reduce:transition-none",
                  qualityMeterColor(pendingClip.metrics.qualityScore),
                )}
                style={{ width: `${pendingClip.metrics.qualityScore}%` }}
              />
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-app-muted">
              <span className="tabular-nums">
                {simpleMode
                  ? t(ux.qualityMetaSimple, {
                      duration: pendingClip.metrics.durationSec.toFixed(1),
                    })
                  : t(m.qualityMetaSummary, {
                      duration: pendingClip.metrics.durationSec.toFixed(1),
                      sampleRate: (
                        pendingClip.metrics.sampleRateHz / 1_000
                      ).toFixed(1),
                      snr: pendingClip.metrics.snrDb.toFixed(1),
                    })}
              </span>
              <span>
                {pendingClip.metrics.qualityScore >= 75
                  ? t(m.qualityReady)
                  : pendingClip.metrics.qualityScore >= 50
                    ? t(m.qualityFair)
                    : t(m.qualityNeedsRetry)}
              </span>
            </div>
          </div>
        ) : null}
      </section>

      {/* Active voice role assignments */}
      <section
        aria-label={t(m.assignmentsHeading)}
        className="min-w-0 rounded-xl border border-app-border bg-app-surface p-4 shadow-sm"
      >
        <h3 className="text-sm font-semibold text-app-ink">
          {t(m.assignmentsHeading)}
        </h3>
        <p className="mt-0.5 text-xs text-app-muted">
          {t(m.assignmentsDescription)}
        </p>

        <div className="mt-3 divide-y divide-app-border">
          {VOICE_ROLES.map((assignedRole) => {
            const label = roleLabel(t, assignedRole);
            const selectedValue = assignments[assignedRole] ?? UNASSIGNED_VALUE;
            return (
              <div
                className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                key={assignedRole}
              >
                <span className="text-sm font-medium text-app-ink">
                  {label}
                </span>
                <div className="w-full min-w-0 sm:w-56">
                  <Select
                    aria-label={label}
                    disabled={isAssigning}
                    onValueChange={(nextValue) => {
                      void onAssignRole(
                        assignedRole,
                        nextValue === UNASSIGNED_VALUE ? null : nextValue,
                      );
                    }}
                    value={selectedValue}
                  >
                    <SelectItem value={UNASSIGNED_VALUE}>
                      {t(m.roleUnassigned)}
                    </SelectItem>
                    {profiles.map((profile) => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {profile.name}
                      </SelectItem>
                    ))}
                  </Select>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Saved voice profiles list */}
      <section
        aria-label={t(m.profilesListHeading)}
        className="min-w-0 rounded-xl border border-app-border bg-app-surface p-4 shadow-sm"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.profilesListHeading)}
          </h3>
          <span className="text-xs tabular-nums text-app-muted">
            {profiles.length}
          </span>
        </div>

        {profiles.length === 0 ? (
          <p className="mt-3 rounded-lg bg-app-surface-soft px-3 py-4 text-center text-xs text-app-muted">
            {t(m.profilesEmpty)}
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-app-border">
            {profiles.map((profile) => {
              const activeRoles = assignedRolesByProfile.get(profile.id) ?? [];
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  key={profile.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-app-ink">
                        {profile.name}
                      </span>
                      {activeRoles.map((activeRole) => (
                        <StatusPill key={activeRole} tone="info">
                          {roleLabel(t, activeRole)}
                        </StatusPill>
                      ))}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-xs tabular-nums text-app-muted">
                      <span>{`${profile.durationSec.toFixed(1)}s`}</span>
                      {!simpleMode ? (
                        <span>{`${(profile.sampleRateHz / 1_000).toFixed(1)} kHz`}</span>
                      ) : null}
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-1.5 w-14 overflow-hidden rounded-full bg-border">
                          <span
                            className={cn(
                              "block h-full rounded-full",
                              qualityMeterColor(profile.qualityScore),
                            )}
                            style={{ width: `${profile.qualityScore}%` }}
                          />
                        </span>
                        <span>
                          {t(m.qualityScoreValue, {
                            score: String(profile.qualityScore),
                          })}
                        </span>
                      </span>
                    </div>
                  </div>
                  <Button
                    aria-label={
                      compactAriaTarget(profile.name)
                        ? t(ux.deleteProfileAria, {
                            name: compactAriaTarget(profile.name),
                          })
                        : t(m.deleteProfileButton)
                    }
                    data-voice-risk="never"
                    disabled={isDeleting}
                    onClick={() => setDeleteTarget(profile)}
                    size="compact"
                    tone="danger"
                  >
                    <Icon icon={Delete02Icon} size={14} />
                    {t(m.deleteProfileButton)}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {deleteTarget ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close=""
                onClick={() => setDeleteTarget(null)}
                tone="secondary"
              >
                {t(m.cancelButton)}
              </Button>
              <Button
                data-voice-risk="never"
                loading={isDeleting}
                onClick={() => {
                  void handleConfirmDelete();
                }}
                tone="danger"
              >
                {t(m.deleteConfirmButton)}
              </Button>
            </>
          }
          onClose={() => setDeleteTarget(null)}
          size="sm"
          title={t(m.deleteDialogTitle)}
        >
          <p className="px-5 py-4 text-sm text-app-muted [overflow-wrap:anywhere]">
            {t(m.deleteDialogDescription, { name: deleteTarget.name })}
          </p>
        </ModalDialog>
      ) : null}
    </div>
  );
}
