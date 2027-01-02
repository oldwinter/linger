import { Button } from "@/components/ui/button";
import { authMessages } from "@/features/auth/auth.messages";
import { useCoreModuleEnabled } from "@/features/core-modules/core-modules-context";
import { useT } from "@/i18n/use-translation";

import { EngineeringRouteBanner } from "../../interface-mode/engineering-route-banner";
import { isEngineeringOnlyRoute } from "../../interface-mode/layout-policy";
import { roomSurfaceMessages } from "../../room-surface.messages";
import { VoiceCallCapsuleHost } from "../voice-mode/voice-call-capsule-host";
import { useOptionalVoiceModeSession } from "../voice-mode/voice-mode-session";
import { composerArbiterMessages } from "./composer-arbiter-lingerx.messages";
import {
  arbitrateShellBanners,
  type ShellBannerArbitrationResult,
} from "./shell-banner-arbiter";

export function useShellBannerArbitration(input: {
  readonly carriedMeeting: boolean;
  readonly hasConnectComputer: boolean;
  readonly hasLogoutError: boolean;
  readonly pathname: string;
  readonly search: string;
  readonly settingsOpen: boolean;
  readonly simpleMode: boolean;
  readonly tenantId: string;
}): ShellBannerArbitrationResult {
  const voiceTranscriptionEnabled = useCoreModuleEnabled("voice-transcription");
  const activeVoiceSession = useOptionalVoiceModeSession()?.session;
  const hasActiveVoiceCall = Boolean(
    voiceTranscriptionEnabled &&
    activeVoiceSession &&
    !activeVoiceSession.closing,
  );
  const hasEngineeringRouteNotice = Boolean(
    !input.settingsOpen &&
    input.simpleMode &&
    isEngineeringOnlyRoute(input.pathname, input.tenantId, input.search),
  );
  return arbitrateShellBanners([
    { kind: "disconnect_read_only", active: input.hasConnectComputer },
    { kind: "logout_failure", active: input.hasLogoutError },
    { kind: "active_call", active: hasActiveVoiceCall },
    { kind: "meeting_handoff", active: input.carriedMeeting },
    { kind: "engineering_mode", active: hasEngineeringRouteNotice },
  ]);
}

export interface ShellTopBannerHostProps {
  readonly activeBanner: ShellBannerArbitrationResult["activeBanner"];
  readonly anotherMeActorId?: string;
  readonly logoutError: boolean;
  readonly logoutPending: boolean;
  readonly onConnectComputer?: () => void;
  readonly onRetryLogout: () => void;
  readonly tenantId: string;
}

/**
 * Single-slot global shell top banner host. Enforces at most one top banner
 * while keeping `VoiceCallCapsuleHost` permanently visible whenever a live
 * voice call is active (never hiding live microphone / hangup controls behind
 * disconnect or logout alerts).
 */
export function ShellTopBannerHost({
  activeBanner,
  anotherMeActorId,
  logoutError,
  logoutPending,
  onConnectComputer,
  onRetryLogout,
  tenantId,
}: ShellTopBannerHostProps) {
  const t = useT();
  const hasNonCallTopBanner = Boolean(
    activeBanner &&
    activeBanner !== "meeting_handoff" &&
    activeBanner !== "active_call",
  );

  return (
    <>
      {hasNonCallTopBanner ? (
        <div
          className="contents"
          data-active-shell-banner={activeBanner ?? undefined}
          data-testid="shell-top-banner-slot"
        >
          {activeBanner === "disconnect_read_only" && onConnectComputer ? (
            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-2 text-xs text-foreground"
              role="status"
            >
              <span>{t(roomSurfaceMessages.readOnlyModeBanner)}</span>
              <Button
                onClick={onConnectComputer}
                size="compact"
                tone="secondary"
              >
                {t(roomSurfaceMessages.connectComputer)}
              </Button>
            </div>
          ) : null}
          {activeBanner === "logout_failure" && logoutError ? (
            <div
              className="flex shrink-0 items-center gap-3 px-4 py-3 text-sm text-app-danger"
              role="alert"
            >
              <span>{t(authMessages.logoutUnconfirmed)}</span>
              <Button
                data-voice-risk="never"
                loading={logoutPending}
                onClick={onRetryLogout}
                tone="ghost"
              >
                {logoutPending
                  ? t(roomSurfaceMessages.loggingOut)
                  : t(roomSurfaceMessages.retryLogout)}
              </Button>
            </div>
          ) : null}
          {activeBanner === "engineering_mode" ? (
            <EngineeringRouteBanner tenantId={tenantId} />
          ) : null}
        </div>
      ) : null}
      {/* Always keep the live voice-call capsule mounted outside top-banner
          suppression so mic status and hang-up remain reachable at all times. */}
      <VoiceCallCapsuleHost anotherMeActorId={anotherMeActorId} />
    </>
  );
}

/**
 * Quiet recovery chip placed inside the work surface bottom-right corner so
 * demoted Engineering route notices never collide with the left sidebar avatar.
 */
export function ShellDemotedEngineeringChip({
  onSwitchToEngineering,
}: {
  readonly onSwitchToEngineering: () => void;
}) {
  const t = useT();
  return (
    <div
      className="pointer-events-auto absolute bottom-3 right-3 z-30 inline-flex items-center gap-2 rounded-full border border-border bg-app-surface px-3 py-1.5 text-xs text-app-muted shadow-sm"
      data-testid="shell-demoted-banner-chip"
      role="status"
    >
      <span>{t(composerArbiterMessages.shellDemotedEngineeringLabel)}</span>
      <button
        className="font-medium text-app-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        onClick={onSwitchToEngineering}
        type="button"
      >
        {t(composerArbiterMessages.shellDemotedEngineeringAction)}
      </button>
    </div>
  );
}
