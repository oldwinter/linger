import {
  AudioWave01Icon,
  HeadphonesIcon,
  PauseIcon,
  PlayIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { botFmMessages as m } from "./bot-fm.messages";
import {
  type BotFmDjMode,
  type BotFmEarconKind,
  previewBotFmEarcon,
  resumeSuspendedBotFm,
  setBotFmAmbientEnabled,
  setBotFmAmbientVolume,
  setBotFmDjMode,
  setBotFmEarconsEnabled,
  toggleBotFm,
  toggleBotFmMute,
  useBotFmState,
} from "./store";

const EARCON_PREVIEW_KINDS: readonly BotFmEarconKind[] = [
  "working",
  "done",
  "needs_you",
  "error",
];

/**
 * Calm Tech Three-Track Bot FM Controls mounted inside the Briefing workspace:
 * - Track 1: Procedural Ambient Bed toggle + smooth volume slider
 * - Track 2: Status Earcons toggle + 4 semantic chord preview buttons
 * - Track 3: Local DJ Voice Drops mode selector + live signal summary
 */
export function BotFmControls() {
  const t = useT();
  const botFm = useBotFmState();

  const djModeTabs: readonly SegmentedTab<BotFmDjMode>[] = [
    { id: "off", label: t(m.djModeOff) },
    { id: "milestones_only", label: t(m.djModeMilestonesOnly) },
    { id: "all_key_events", label: t(m.djModeAllKeyEvents) },
  ];

  const earconLabel = (kind: BotFmEarconKind): string => {
    switch (kind) {
      case "working":
        return t(m.earconWorking);
      case "done":
        return t(m.earconDone);
      case "needs_you":
        return t(m.earconNeedsYou);
      case "error":
        return t(m.earconError);
    }
  };

  const statusTone =
    botFm.audioStatus === "playing"
      ? "success"
      : botFm.audioStatus === "suspended"
        ? "warning"
        : botFm.audioStatus === "unsupported"
          ? "danger"
          : "neutral";

  const statusLabel =
    botFm.audioStatus === "playing"
      ? t(m.statusOnAir)
      : botFm.audioStatus === "suspended"
        ? t(m.statusSuspended)
        : botFm.audioStatus === "muted"
          ? t(m.statusMuted)
          : botFm.audioStatus === "unsupported"
            ? t(m.statusUnsupported)
            : botFm.hasActiveSession
              ? t(m.statusPaused)
              : t(m.statusOff);

  return (
    <div
      className="flex flex-col gap-4"
      data-voice-companion-section="bot-fm-controls"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-app-ink">
              {t(m.controlsHeading)}
            </h2>
            <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
          </div>
          <p className="mt-1 text-xs text-app-muted">{t(m.controlsSubtitle)}</p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            data-voice-risk="confirm"
            onClick={() => {
              void toggleBotFm();
            }}
            tone="primary"
          >
            <Icon icon={botFm.enabled ? PauseIcon : PlayIcon} size={14} />
            {botFm.enabled ? t(m.masterToggleOn) : t(m.masterToggleOff)}
          </Button>
          <Button
            aria-label={botFm.muted ? t(m.unmuteButton) : t(m.muteButton)}
            aria-pressed={botFm.muted}
            data-voice-risk="confirm"
            onClick={toggleBotFmMute}
            size="icon"
            tone="secondary"
          >
            <Icon
              icon={botFm.muted ? VolumeMute01Icon : VolumeHighIcon}
              size={15}
            />
          </Button>
        </div>
      </div>

      {botFm.audioStatus === "suspended" ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs text-(--app-status-warning-text)"
          role="status"
        >
          <span>{t(m.statusSuspended)}</span>
          <Button
            data-voice-risk="confirm"
            onClick={() => {
              void resumeSuspendedBotFm();
            }}
            size="compact"
            tone="secondary"
          >
            {t(m.tapToEnableAudio)}
          </Button>
        </div>
      ) : null}

      {/* Track 1: Ambient Bed */}
      <section className="rounded-xl border border-app-border bg-app-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-app-ink">
              {t(m.track1Title)}
            </h3>
            <p className="mt-0.5 text-xs text-app-muted">
              {t(m.track1Description)}
            </p>
          </div>
          <button
            aria-label={t(m.track1ToggleLabel)}
            aria-pressed={botFm.ambientEnabled}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none",
              botFm.ambientEnabled
                ? "border-app-action bg-app-action text-app-action-foreground"
                : "border-app-border bg-app-surface-soft text-app-muted hover:text-app-ink",
            )}
            data-voice-risk="confirm"
            onClick={() => setBotFmAmbientEnabled(!botFm.ambientEnabled)}
            type="button"
          >
            <Icon icon={HeadphonesIcon} size={13} />
            <span>
              {botFm.ambientEnabled ? t(m.statusOnAir) : t(m.statusOff)}
            </span>
          </button>
        </div>

        <div className="mt-3.5 flex items-center gap-3">
          <label
            className="text-xs font-medium text-app-muted"
            htmlFor="bot-fm-ambient-volume"
          >
            {t(m.track1VolumeLabel)}
          </label>
          <input
            aria-label={t(m.track1VolumeLabel)}
            className="h-1.5 flex-1 cursor-pointer accent-primary"
            disabled={!botFm.ambientEnabled}
            id="bot-fm-ambient-volume"
            max={100}
            min={0}
            onChange={(event) => {
              setBotFmAmbientVolume(Number(event.target.value) / 100);
            }}
            type="range"
            value={Math.round(botFm.ambientVolume * 100)}
          />
          <span className="w-9 text-right text-xs tabular-nums text-app-muted">
            {`${Math.round(botFm.ambientVolume * 100)}%`}
          </span>
        </div>
      </section>

      {/* Track 2: Status Earcons */}
      <section className="rounded-xl border border-app-border bg-app-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-app-ink">
              {t(m.track2Title)}
            </h3>
            <p className="mt-0.5 text-xs text-app-muted">
              {t(m.track2Description)}
            </p>
          </div>
          <button
            aria-label={t(m.track2ToggleLabel)}
            aria-pressed={botFm.earconsEnabled}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none",
              botFm.earconsEnabled
                ? "border-app-action bg-app-action text-app-action-foreground"
                : "border-app-border bg-app-surface-soft text-app-muted hover:text-app-ink",
            )}
            data-voice-risk="confirm"
            onClick={() => setBotFmEarconsEnabled(!botFm.earconsEnabled)}
            type="button"
          >
            <Icon icon={AudioWave01Icon} size={13} />
            <span>
              {botFm.earconsEnabled ? t(m.statusOnAir) : t(m.statusOff)}
            </span>
          </button>
        </div>

        <div className="mt-3.5 flex flex-wrap gap-2">
          {EARCON_PREVIEW_KINDS.map((kind) => {
            const label = earconLabel(kind);
            return (
              <Button
                aria-label={t(m.previewEarconLabel, { kind: label })}
                data-voice-risk="confirm"
                key={kind}
                onClick={() => {
                  void previewBotFmEarcon(kind);
                }}
                size="compact"
                tone="secondary"
              >
                <Icon icon={PlayIcon} size={12} />
                <span>{label}</span>
              </Button>
            );
          })}
        </div>
      </section>

      {/* Track 3: Local DJ Voice Drops */}
      <section className="rounded-xl border border-app-border bg-app-surface p-4 shadow-sm">
        <div className="flex flex-col gap-3">
          <div>
            <h3 className="text-sm font-semibold text-app-ink">
              {t(m.track3Title)}
            </h3>
            <p className="mt-0.5 text-xs text-app-muted">
              {t(m.track3Description)}
            </p>
          </div>

          <SegmentedTabs
            items={djModeTabs}
            label={t(m.djModeLabel)}
            onChange={(nextMode) => setBotFmDjMode(nextMode)}
            value={botFm.djMode}
          />
        </div>
      </section>

      {/* Latest live signal */}
      <section className="rounded-xl border border-app-border bg-app-surface-soft px-4 py-3">
        <h3 className="text-xs font-semibold text-app-ink">
          {t(m.recentActivityHeading)}
        </h3>
        {botFm.lastEvent ? (
          <div className="mt-1 space-y-1 text-xs text-app-muted">
            <p className="text-app-ink">{botFm.lastEvent.label}</p>
            {botFm.lastEvent.djText ? (
              <p className="italic">{botFm.lastEvent.djText}</p>
            ) : null}
          </div>
        ) : (
          <p className="mt-1 text-xs text-app-muted">
            {t(m.recentActivityEmpty)}
          </p>
        )}
      </section>
    </div>
  );
}
