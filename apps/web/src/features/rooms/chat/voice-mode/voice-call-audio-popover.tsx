import { ArrowRight01Icon, Settings01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  DEFAULT_VOICE_SETTINGS,
  updateVoiceSettings,
  voiceSettingsQueryKey,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { voiceCallMessages as m } from "./voice-call-experience.messages";

const SPEED_PRESETS = [0.8, 1, 1.2, 1.4] as const;

function readSystemVoiceOptions(): readonly { id: string; label: string }[] {
  if (
    typeof window === "undefined" ||
    typeof window.speechSynthesis?.getVoices !== "function"
  ) {
    return [];
  }
  const voices = window.speechSynthesis.getVoices();
  const seen = new Set<string>();
  const options: { id: string; label: string }[] = [];
  for (const voice of voices) {
    const id = voice.voiceURI || voice.name;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label: voice.lang ? `${voice.name} (${voice.lang})` : voice.name,
    });
    if (options.length >= 16) break;
  }
  return options;
}

export interface VoiceCallAudioPopoverProps {
  readonly tenantId: string;
  readonly buttonClassName?: string;
  readonly align?: "left" | "right";
}

/**
 * Compact mid-call speech speed and voice tone popover shared by the
 * persistent topbar call capsule and the floating Voice Mode island.
 */
export function VoiceCallAudioPopover({
  align = "right",
  buttonClassName,
  tenantId,
}: VoiceCallAudioPopoverProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const settingsQuery = useQuery({
    ...(runtime
      ? voiceSettingsQueryOptions(runtime.client, tenantId)
      : {
          queryKey: voiceSettingsQueryKey(tenantId),
          queryFn: async () => DEFAULT_VOICE_SETTINGS,
        }),
    enabled: Boolean(runtime && tenantId && open),
  });

  const updateMutation = useMutation({
    mutationFn: async (patch: { tts_speed?: number; tts_voice?: string }) => {
      if (!runtime) throw new Error(t(m.audioSaveError));
      return updateVoiceSettings(runtime.client, tenantId, patch);
    },
    onSuccess: (updated) => {
      setSaveError(null);
      queryClient.setQueryData(voiceSettingsQueryKey(tenantId), updated);
    },
    onError: () => {
      setSaveError(t(m.audioSaveError));
    },
    onSettled: () => {
      updatingRef.current = false;
    },
  });
  const updatingRef = useRef(false);

  const commitVoiceSetting = (patch: {
    tts_speed?: number;
    tts_voice?: string;
  }) => {
    if (updatingRef.current || updateMutation.isPending) return;
    updatingRef.current = true;
    updateMutation.mutate(patch);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const settings = settingsQuery.data ?? DEFAULT_VOICE_SETTINGS;
  const currentSpeed =
    settings.tts_speed ?? DEFAULT_VOICE_SETTINGS.tts_speed ?? 1;
  const currentVoice = settings.tts_voice ?? "";
  const voiceOptions = useMemo(
    () => (open ? readSystemVoiceOptions() : []),
    [open],
  );

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t(m.capsuleAudioSettings)}
        className={cn(
          "grid size-7 place-items-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
          open && "bg-app-hover text-app-ink",
          buttonClassName,
        )}
        data-testid="voice-call-audio-settings-trigger"
        data-voice-risk="never"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        title={t(m.capsuleAudioSettings)}
        type="button"
      >
        <Icon icon={Settings01Icon} size={14} />
      </button>

      {open ? (
        <div
          aria-label={t(m.audioPopoverTitle)}
          className={cn(
            "app-popover-card absolute top-full z-[120] mt-2 w-64 rounded-2xl border border-app-border bg-app-surface p-3 shadow-lg",
            align === "right" ? "right-0" : "left-0",
          )}
          data-testid="voice-call-audio-popover"
          onPointerDown={(event) => event.stopPropagation()}
          role="dialog"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <span className="text-xs font-semibold text-app-ink">
              {t(m.audioPopoverTitle)}
            </span>
            {updateMutation.isPending ? (
              <span className="text-[11px] text-app-muted">
                {t(m.audioSaving)}
              </span>
            ) : null}
          </div>

          <div className="space-y-3">
            <div>
              <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                {t(m.audioSpeedLabel)}
              </p>
              <div
                aria-label={t(m.audioSpeedLabel)}
                className="grid grid-cols-4 gap-1 rounded-lg bg-app-surface-soft p-0.5"
                role="group"
              >
                {SPEED_PRESETS.map((speed) => {
                  const active = Math.abs(currentSpeed - speed) < 0.05;
                  return (
                    <button
                      aria-pressed={active}
                      className={cn(
                        "rounded-md py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
                        active
                          ? "bg-app-surface text-app-ink shadow-xs"
                          : "text-app-muted hover:text-app-ink",
                      )}
                      data-testid={`voice-call-speed-${speed}`}
                      data-voice-risk="never"
                      disabled={updateMutation.isPending}
                      key={speed}
                      onClick={() => commitVoiceSetting({ tts_speed: speed })}
                      type="button"
                    >
                      {`${speed}×`}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <p className="mb-1.5 text-[11px] font-medium text-app-muted">
                {t(m.audioVoiceLabel)}
              </p>
              <Select
                align="left"
                aria-label={t(m.audioVoiceLabel)}
                onValueChange={(value) => {
                  commitVoiceSetting({
                    tts_voice: value === "__default__" ? "" : value,
                  });
                }}
                value={currentVoice || "__default__"}
                variant="pill"
              >
                <SelectItem value="__default__">
                  {t(m.audioVoiceDefault)}
                </SelectItem>
                {currentVoice &&
                !voiceOptions.some((option) => option.id === currentVoice) ? (
                  <SelectItem value={currentVoice}>{currentVoice}</SelectItem>
                ) : null}
                {voiceOptions.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </Select>
            </div>

            {saveError ? (
              <p className="text-[11px] text-app-danger" role="alert">
                {saveError}
              </p>
            ) : null}

            {inRouter ? (
              <Link
                className="flex items-center justify-between rounded-lg border border-app-border px-2.5 py-1.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
                onClick={() => setOpen(false)}
                to={`/t/${encodeURIComponent(tenantId)}/settings/voice`}
              >
                <span>{t(m.audioOpenFullSettings)}</span>
                <Icon icon={ArrowRight01Icon} size={12} />
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
