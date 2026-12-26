import {
  ArrowUpRight01Icon,
  AudioWave01Icon,
  Mic01Icon,
  MicOff01Icon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { useMatch, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "../../members/actor-avatar";
import { uxCoreChatW8bMessages as ux } from "../ux-core-chat-w8b.messages";
import { VoiceCallAudioPopover } from "./voice-call-audio-popover";
import { voiceCallMessages as m } from "./voice-call-experience.messages";
import { HANG_UP_ICON as hangUpIcon } from "./voice-hang-up-icon";
import { useOptionalVoiceModeSession } from "./voice-mode-session";
import { formatVoiceCallDuration } from "./voice-call-summary";
import { voiceModeMessages } from "./voice-mode.messages";

/**
 * Compact persistent shell-level capsule shown across the workspace while a
 * hands-free voice call is active. Lets the user browse other chats or panels
 * and jump back to the call in one click, with inline mute, hang-up, and
 * voice/speed settings.
 */
export default function VoiceCallShellCapsule({
  anotherMeActorId,
}: {
  readonly anotherMeActorId?: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const voice = useOptionalVoiceModeSession();
  const session = voice?.session;
  const routeRoom = useMatch("/t/:tenantId/rooms/:roomId/*");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeStartedAt = session?.startedAt;
  useEffect(() => {
    if (!activeStartedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [activeStartedAt]);

  if (!voice || !session || session.closing) return null;

  const { recipient, roomId, roomName, tenantId } = session.target;
  const inVoiceRoom = routeRoom?.params.roomId === roomId;
  const assistantActorId =
    recipient?.kind === "agent" ? recipient.id : anotherMeActorId;
  const assistantName =
    recipient?.kind === "agent"
      ? recipient.display_name
      : roomName || t(ux.voiceCallAssistantFallback);
  const startedMs = Date.parse(session.startedAt);
  const elapsedMs = Number.isFinite(startedMs)
    ? Math.max(0, nowMs - startedMs)
    : 0;
  const soundOff = session.live?.soundOff ?? session.replySoundOff;

  return (
    <div
      aria-label={t(m.capsuleRegionLabel)}
      className="flex shrink-0 items-center justify-center border-b border-app-border bg-app-surface px-3 py-1.5 backdrop-blur-sm"
      data-desktop-no-drag=""
      data-testid="voice-call-shell-capsule"
      role="region"
    >
      <div className="flex max-w-full items-center gap-2 rounded-full border border-app-border bg-app-canvas py-1 pl-2 pr-1.5 shadow-xs">
        <span className="relative flex items-center">
          <ActorAvatar
            actorId={assistantActorId}
            kind="agent"
            name={assistantName}
            size="xs"
          />
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-app-canvas",
              session.muted ? "bg-app-muted" : "bg-app-success",
            )}
            data-calm-status={session.muted ? "idle" : "online"}
          />
        </span>

        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
          <Icon
            className="shrink-0 text-app-success"
            icon={AudioWave01Icon}
            size={13}
          />
          <span className="max-w-36 truncate font-medium text-app-ink">
            {t(m.capsuleInCallWith, { name: assistantName })}
          </span>
          <span
            className="font-mono text-[11px] tabular-nums text-app-muted"
            data-testid="voice-call-capsule-duration"
          >
            {formatVoiceCallDuration(elapsedMs)}
          </span>
        </span>

        {!inVoiceRoom ? (
          <button
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-app-action px-2.5 text-[11px] font-medium text-app-action-foreground transition-colors hover:bg-app-action-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="voice-call-return-button"
            onClick={() =>
              void navigate(
                `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
              )
            }
            type="button"
          >
            <span>{t(m.capsuleReturnToCall)}</span>
            <Icon icon={ArrowUpRight01Icon} size={11} />
          </button>
        ) : null}

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            aria-label={t(session.muted ? m.capsuleUnmute : m.capsuleMute)}
            aria-pressed={session.muted}
            className={cn(
              "grid size-7 place-items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus",
              session.muted
                ? "bg-app-surface-soft text-app-danger"
                : "text-app-muted hover:bg-app-hover hover:text-app-ink",
            )}
            data-testid="voice-call-capsule-mute"
            data-voice-risk="never"
            disabled={!session.state.microphoneActive}
            onClick={() => void voice.setMuted(!session.muted)}
            type="button"
          >
            <Icon icon={session.muted ? MicOff01Icon : Mic01Icon} size={14} />
          </button>

          {soundOff !== undefined ? (
            <button
              aria-label={t(
                soundOff
                  ? voiceModeMessages.replySoundOn
                  : voiceModeMessages.replySoundOff,
              )}
              aria-pressed={soundOff}
              className="grid size-7 place-items-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              data-testid="voice-call-capsule-sound"
              data-voice-risk="never"
              onClick={() => voice.setSoundOff(!soundOff)}
              type="button"
            >
              <Icon
                icon={soundOff ? VolumeOffIcon : VolumeHighIcon}
                size={14}
              />
            </button>
          ) : null}

          <VoiceCallAudioPopover tenantId={tenantId} />

          <button
            aria-label={t(m.capsuleHangUp)}
            className="ml-0.5 grid size-7 place-items-center rounded-full bg-app-voice-end text-white transition-colors hover:bg-app-voice-end-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="voice-call-capsule-hangup"
            data-voice-risk="never"
            onClick={() => voice.exit()}
            type="button"
          >
            <Icon icon={hangUpIcon} size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
