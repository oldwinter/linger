import {
  Alert02Icon,
  Clock01Icon,
  InformationCircleIcon,
  MouseLeftClick01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { CuaHumanTakeoverResumeDelaySeconds } from "@/features/open-kitchen/open-kitchen-types";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaHumanTakeoverMessages as m } from "./cua-human-takeover.messages";
import { CUA_HUMAN_TAKEOVER_DELAY_OPTIONS } from "./cua-human-takeover-model";
import {
  updateCuaHumanTakeoverPrefs,
  useCuaHumanTakeoverPrefs,
} from "./cua-human-takeover-store";
import { CuaTakeoverHintsSettingsCard } from "./cua-takeover-hints-settings-card";

export type CuaHumanTakeoverHostAvailability =
  | "local"
  | "remote"
  | "web"
  | "resolving";

export interface CuaHumanTakeoverSettingsSectionProps {
  /**
   * Indicates whether the Settings panel currently targets this local desktop
   * host (`"local"`), a remote computer (`"remote"`), a plain web browser
   * (`"web"`), or is still resolving host identity (`"resolving"`).
   */
  readonly hostAvailability?: CuaHumanTakeoverHostAvailability;
}

function delayOptionMessage(seconds: CuaHumanTakeoverResumeDelaySeconds) {
  switch (seconds) {
    case 2:
      return m.delay2s;
    case 3:
      return m.delay3sDefault;
    case 5:
      return m.delay5s;
    case 10:
      return m.delay10s;
    case 0:
      return m.delayManualOnly;
  }
}

/**
 * Raycast-styled settings block inside Settings › Tools › Computer Use for
 * auto-pausing computer control on real mouse/keyboard input and configuring
 * hands-off auto-resume timing. Strictly bound to the local desktop daemon so
 * plain Web and remote-computer views never report false saves.
 */
export function CuaHumanTakeoverSettingsSection({
  hostAvailability = "local",
}: CuaHumanTakeoverSettingsSectionProps = {}) {
  const t = useT();
  const delayGroupId = useId();
  const {
    connectedToDaemon,
    hasDaemonPrefs,
    hasDesktopBridge,
    hintsConnectionKey,
    listenerDegraded,
    listenerHealth,
    prefs,
  } = useCuaHumanTakeoverPrefs();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savingRef = useRef(false);

  const effectiveAvailability: CuaHumanTakeoverHostAvailability =
    hostAvailability === "web" || !hasDesktopBridge
      ? "web"
      : hostAvailability === "remote"
        ? "remote"
        : hostAvailability === "resolving" ||
            !connectedToDaemon ||
            !hasDaemonPrefs
          ? "resolving"
          : "local";

  const interactive = effectiveAvailability === "local";

  const availabilityNotice =
    effectiveAvailability === "web"
      ? t(m.unavailableWebNotice)
      : effectiveAvailability === "remote"
        ? t(m.unavailableRemoteNotice)
        : effectiveAvailability === "resolving"
          ? t(m.unavailableConnectingNotice)
          : null;

  const showListenerDegraded = Boolean(interactive && listenerDegraded);
  const listenerNotice =
    listenerHealth === "unavailable"
      ? t(m.listenerUnavailableNotice)
      : t(m.listenerDegradedNotice);

  async function applyPatch(patch: {
    readonly enabled?: boolean;
    readonly resumeDelaySeconds?: CuaHumanTakeoverResumeDelaySeconds;
  }) {
    if (!interactive || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await updateCuaHumanTakeoverPrefs(patch);
      if (!res.ok) {
        setSaveError(t(m.saveError));
      }
    } catch {
      setSaveError(t(m.saveError));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div
      className="min-w-0 max-w-full"
      data-availability={effectiveAvailability}
      data-testid="cua-human-takeover-settings"
    >
      <SettingsSection title={t(m.sectionTitle)}>
        <SettingsCard className="min-w-0 max-w-full">
          <SettingRow
            description={t(m.toggleDescription)}
            label={t(m.toggleLabel)}
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={MouseLeftClick01Icon} size={16} />
              </span>
            }
          >
            <input
              aria-label={t(m.toggleLabel)}
              checked={prefs.enabled}
              className="agent-connector-switch"
              data-testid="cua-human-takeover-toggle"
              disabled={!interactive || saving}
              onChange={(event) =>
                void applyPatch({ enabled: event.target.checked })
              }
              role="switch"
              type="checkbox"
            />
          </SettingRow>

          <div
            className={cn(
              "px-4 py-3.5 transition-opacity duration-150 motion-reduce:transition-none",
              (!prefs.enabled || !interactive) && "opacity-55",
            )}
          >
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={Clock01Icon} size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <div
                  className="text-sm font-medium text-foreground"
                  id={delayGroupId}
                >
                  {t(m.delayLabel)}
                </div>
                <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                  {prefs.resumeDelaySeconds === 0
                    ? t(m.delayManualHint)
                    : t(m.delayAutoHint)}
                </p>

                <div
                  aria-labelledby={delayGroupId}
                  className="mt-3 flex flex-wrap items-center gap-1.5"
                  data-testid="cua-human-takeover-delay-group"
                  role="radiogroup"
                >
                  {CUA_HUMAN_TAKEOVER_DELAY_OPTIONS.map((seconds) => {
                    const selected = prefs.resumeDelaySeconds === seconds;
                    return (
                      <button
                        aria-checked={selected}
                        className={cn(
                          "inline-flex min-h-8 items-center justify-center rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none",
                          selected
                            ? "border-primary bg-primary text-primary-foreground shadow-xs"
                            : "border-border bg-muted/40 text-muted-foreground hover:border-foreground/20 hover:bg-muted hover:text-foreground",
                        )}
                        data-testid={`cua-human-takeover-delay-${seconds}`}
                        data-voice-risk="never"
                        disabled={!interactive || !prefs.enabled || saving}
                        key={seconds}
                        onClick={() =>
                          void applyPatch({ resumeDelaySeconds: seconds })
                        }
                        role="radio"
                        type="button"
                      >
                        {t(delayOptionMessage(seconds))}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {availabilityNotice ? (
            <div
              className="flex items-start gap-2.5 bg-muted/35 px-4 py-3 text-xs leading-5 text-muted-foreground"
              data-testid="cua-human-takeover-unavailable-notice"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0 text-foreground/70"
                icon={InformationCircleIcon}
                size={14}
              />
              <span>{availabilityNotice}</span>
            </div>
          ) : null}

          {showListenerDegraded ? (
            <div
              className="flex items-start gap-2.5 bg-(--app-status-warning-surface)/65 px-4 py-3 text-xs leading-5 text-(--app-status-warning-text)"
              data-listener-health={listenerHealth ?? "degraded"}
              data-testid="cua-human-takeover-degraded-notice"
              role="status"
            >
              <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
              <span>{listenerNotice}</span>
            </div>
          ) : null}

          <div
            className="flex items-start gap-2.5 bg-muted/25 px-4 py-3 text-xs leading-5 text-muted-foreground"
            data-testid="cua-human-takeover-privacy-note"
          >
            <Icon
              className="mt-0.5 shrink-0 text-foreground/70"
              icon={Shield01Icon}
              size={14}
            />
            <span>{t(m.privacyNote)}</span>
          </div>

          <CuaTakeoverHintsSettingsCard
            key={
              hostAvailability === "local"
                ? hintsConnectionKey
                : hostAvailability
            }
            interactive={interactive}
          />

          {saveError ? (
            <p
              className="px-4 py-2.5 text-xs text-app-danger"
              data-testid="cua-human-takeover-save-error"
              role="alert"
            >
              {saveError}
            </p>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
