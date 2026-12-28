import { HeadphonesIcon, PlayIcon, StopIcon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  DEFAULT_VOICE_SETTINGS,
  resolveSpeechComputer,
  voiceSettingsQueryOptions,
} from "@/features/voice-settings/voice-settings-queries";
import {
  createVoiceTtsPlayer,
  stripMarkdownForTts,
  type TtsPlaybackStatus,
} from "@/features/voice-settings/voice-tts-player";
import { useTranslation } from "@/i18n/use-translation";

import { personalPulseMessages as m } from "./personal-pulse.messages";

const WAVEFORM_BAR_HEIGHTS = [
  38, 66, 92, 54, 80, 100, 62, 86, 46, 74, 52, 88, 60, 42,
] as const;

export function EditionAudioStrip({
  narration,
  tenantId,
}: {
  readonly narration: string;
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const botFmEnabled = useExperimentalFeature("voice-companion-bot-fm");
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const playerRef = useRef<ReturnType<typeof createVoiceTtsPlayer> | null>(
    null,
  );
  const [status, setStatus] = useState<TtsPlaybackStatus>("idle");
  const [unavailable, setUnavailable] = useState(false);
  const active = status !== "idle";

  useEffect(() => {
    return () => {
      playerRef.current?.stop();
    };
  }, []);

  async function handleToggleListen() {
    if (active) {
      playerRef.current?.stop();
      setStatus("idle");
      return;
    }

    const spoken = stripMarkdownForTts(narration);
    if (!spoken) return;

    setUnavailable(false);
    pauseBotFmForExclusiveAudio();

    const player = (playerRef.current ??= createVoiceTtsPlayer());
    const preferredLanguages =
      language === "zh-CN" ? ["zh-CN", "zh"] : ["en-US", "en"];

    let played = false;
    if (runtime) {
      try {
        const settings = await queryClient
          .ensureQueryData(voiceSettingsQueryOptions(runtime.client, tenantId))
          .catch(() => DEFAULT_VOICE_SETTINGS);

        if (settings.tts_engine === "local") {
          const computersPage = await queryClient
            .ensureQueryData(
              localComputersQueryOptions(runtime.client, tenantId),
            )
            .catch(() => null);
          const computer = computersPage
            ? resolveSpeechComputer({
                computers: computersPage.items,
                configuredComputerId: settings.local_computer_id,
              })
            : undefined;
          if (computer && computer.status === "online") {
            setStatus("synthesizing");
            await player.play({
              client: runtime.client,
              computerId: computer.computer_id,
              engine: "local",
              modelId: settings.tts_model_id,
              onProgress: (next) => setStatus(next.status),
              preferredLanguages,
              speed: settings.tts_speed ?? 1,
              tenantId,
              text: spoken,
              useGpu: settings.use_gpu,
              voice: settings.tts_voice ?? undefined,
              volume: settings.tts_volume ?? 100,
            });
            played = true;
          }
        }
      } catch {
        // Fall back to chunked system speech when local TTS is offline or unloaded.
        player.stop();
      }
    }

    if (!played) {
      if (
        typeof window === "undefined" ||
        typeof window.speechSynthesis === "undefined" ||
        typeof SpeechSynthesisUtterance === "undefined"
      ) {
        setStatus("idle");
        setUnavailable(true);
        return;
      }
      try {
        setStatus("playing");
        await player.play({
          engine: "system",
          onProgress: (next) => setStatus(next.status),
          preferredLanguages,
          speed: 1.02,
          text: spoken,
          volume: 100,
        });
      } catch {
        setUnavailable(true);
      } finally {
        setStatus("idle");
      }
    } else {
      setStatus("idle");
    }
  }

  const trimmedNarration = narration.trim();
  const statusText = unavailable
    ? t(m.listenUnavailable)
    : status === "synthesizing"
      ? t(m.listeningSynthesizing)
      : status === "playing"
        ? t(m.listeningNow)
        : trimmedNarration;

  if (!trimmedNarration) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5 sm:flex-nowrap">
      <Button
        aria-pressed={active}
        className="order-1 shrink-0 rounded-lg"
        onClick={() => void handleToggleListen()}
        size="compact"
        tone={active ? "subtle" : "secondary"}
        type="button"
      >
        <Icon icon={active ? StopIcon : PlayIcon} size={13} />
        {t(active ? m.stopListening : m.listenEdition)}
      </Button>

      <div className="order-3 flex w-full min-w-0 items-center gap-3 sm:order-2 sm:w-auto sm:flex-1">
        <div
          aria-hidden="true"
          className="hidden h-4 shrink-0 items-center gap-[3px] sm:flex"
        >
          {WAVEFORM_BAR_HEIGHTS.map((height, idx) => (
            <span
              className={`w-[2px] rounded-sm transition-[transform,background-color,opacity] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none ${
                active ? "bg-foreground opacity-90" : "bg-muted-foreground/45"
              }`}
              key={idx}
              style={{
                height: "100%",
                transform: `scaleY(${Math.max(24, Math.round(height * (active ? 0.95 : 0.55))) / 100})`,
              }}
            />
          ))}
        </div>

        <p className="min-w-0 flex-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground sm:line-clamp-none sm:truncate">
          {statusText}
        </p>
      </div>

      {botFmEnabled ? (
        <Link
          className={buttonClassName({
            className: "order-2 shrink-0 rounded-lg sm:order-3",
            size: "compact",
            tone: "secondary",
          })}
          to={`/t/${encodeURIComponent(tenantId)}/briefing?tab=bot-fm`}
        >
          <Icon icon={HeadphonesIcon} size={13} />
          {t(m.openBotFm)}
        </Link>
      ) : null}
    </div>
  );
}
