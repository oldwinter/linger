import {
  Add01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  SecurityLockIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Link } from "react-router";

import type {
  DesktopPointChatPrivacyExclusion,
  DesktopPointChatPrivacyExclusionPolicy,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { pointChatSettingsMessages as m } from "./point-chat-settings.messages";
import {
  createSafeItemId,
  normalizeAndValidateExclusionPattern,
  POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS,
  POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
} from "./point-chat-settings-model";
import { SettingRow, SettingsCard, SettingsSection } from "./settings-ui";

export interface PointChatPrivacySectionProps {
  readonly exclusions: readonly DesktopPointChatPrivacyExclusion[];
  readonly airgapEnabled: boolean;
  readonly privacyAirlockHref?: string;
  readonly saving: boolean;
  readonly onUpdateExclusions: (
    next: readonly DesktopPointChatPrivacyExclusion[],
  ) => Promise<boolean> | boolean | void;
}

export function PointChatPrivacySection({
  exclusions,
  airgapEnabled,
  privacyAirlockHref,
  saving,
  onUpdateExclusions,
}: PointChatPrivacySectionProps) {
  const t = useT();
  const [pattern, setPattern] = useState("");
  const [policy, setPolicy] =
    useState<DesktopPointChatPrivacyExclusionPolicy>("no_screenshot");
  const [error, setError] = useState<string | null>(null);

  const atLimit = exclusions.length >= POINT_CHAT_MAX_PRIVACY_EXCLUSIONS;

  const layers = [
    { title: t(m.privacyLayer1Title), desc: t(m.privacyLayer1Desc) },
    { title: t(m.privacyLayer2Title), desc: t(m.privacyLayer2Desc) },
    { title: t(m.privacyLayer3Title), desc: t(m.privacyLayer3Desc) },
    { title: t(m.privacyLayer4Title), desc: t(m.privacyLayer4Desc) },
  ];

  async function handleAddExclusion() {
    const trimmed = pattern
      .trim()
      .slice(0, POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS);
    if (!trimmed) return;
    const validated = normalizeAndValidateExclusionPattern(trimmed);
    if (!validated.ok) {
      setError(t(m.privacyExclusionInvalidPattern));
      return;
    }
    if (atLimit) {
      setError(
        t(m.privacyExclusionLimitReached, {
          max: POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
        }),
      );
      return;
    }
    if (
      exclusions.some((item) => {
        const existing = normalizeAndValidateExclusionPattern(item.pattern);
        return existing.ok
          ? existing.normalized === validated.normalized
          : item.pattern.trim().toLowerCase() === validated.rawNormalized;
      })
    ) {
      setError(t(m.privacyExclusionDuplicate));
      return;
    }
    setError(null);
    const ok = await onUpdateExclusions([
      ...exclusions,
      {
        id: createSafeItemId("excl"),
        pattern: trimmed,
        policy,
      },
    ]);
    if (ok === false) return;
    setPattern("");
  }

  function handleChangePolicy(
    id: string,
    nextPolicy: DesktopPointChatPrivacyExclusionPolicy,
  ) {
    void onUpdateExclusions(
      exclusions.map((item) =>
        item.id === id ? { ...item, policy: nextPolicy } : item,
      ),
    );
  }

  function handleRemove(id: string) {
    setError(null);
    void onUpdateExclusions(exclusions.filter((item) => item.id !== id));
  }

  return (
    <SettingsSection
      data-testid="point-chat-privacy-section"
      hint={t(m.privacySectionHint)}
      title={t(m.privacySectionTitle)}
    >
      {/* Built-in 4-Layer Privacy Shield */}
      <SettingsCard divided={false} className="p-4">
        <div className="grid gap-2.5 sm:grid-cols-2">
          {layers.map((layer, idx) => (
            <div
              className="rounded-xl border border-border/75 bg-background/70 p-3"
              key={layer.title}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-(--app-status-success-surface) text-app-success">
                    <Icon
                      icon={idx === 0 ? SecurityLockIcon : Shield01Icon}
                      size={13}
                    />
                  </span>
                  <p className="text-xs font-medium text-foreground">
                    {layer.title}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[10px] font-medium text-app-success">
                  {t(m.privacyAlwaysOnBadge)}
                </span>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                {layer.desc}
              </p>
            </div>
          ))}
        </div>

        {/* Network Mode & Privacy Airlock Link */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-muted/35 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">
              {t(m.privacyNetworkLabel)}
            </span>
            <span
              className={cn(
                "inline-flex items-center rounded-full px-2 py-0.5 font-medium",
                airgapEnabled
                  ? "bg-(--app-status-success-surface) text-app-success"
                  : "bg-background text-foreground shadow-outline",
              )}
              data-testid="point-chat-privacy-network-badge"
            >
              {airgapEnabled
                ? t(m.privacyNetworkAirgap)
                : t(m.privacyNetworkStandard)}
            </span>
          </div>
          {privacyAirlockHref ? (
            <Link
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
              to={privacyAirlockHref}
            >
              <span>{t(m.privacyOpenAirlock)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          ) : null}
        </div>
      </SettingsCard>

      {/* Custom Sensitive App Exclusions */}
      <SettingsCard>
        <SettingRow
          description={t(m.privacyExclusionsDescription)}
          label={t(m.privacyExclusionsTitle)}
        />

        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
          <input
            aria-label={t(m.privacyExclusionsTitle)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-foreground/70"
            data-testid="point-chat-exclusion-input"
            disabled={saving || atLimit}
            maxLength={POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS}
            onChange={(ev) => {
              setPattern(ev.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(ev) => {
              if (
                ev.nativeEvent.isComposing ||
                ev.keyCode === 229 ||
                ev.repeat
              ) {
                return;
              }
              if (ev.key === "Enter") {
                ev.preventDefault();
                void handleAddExclusion();
              }
            }}
            placeholder={t(m.privacyExclusionPlaceholder)}
            type="text"
            value={pattern}
          />
          <Select
            aria-label={t(m.privacyExclusionPolicyLabel)}
            className="h-9 shrink-0 rounded-lg border border-input bg-background px-2.5 text-sm sm:w-56"
            disabled={saving}
            onValueChange={(val) =>
              setPolicy(val as DesktopPointChatPrivacyExclusionPolicy)
            }
            value={policy}
            variant="field"
          >
            <SelectItem value="no_screenshot">
              {t(m.privacyPolicyNoScreenshot)}
            </SelectItem>
            <SelectItem data-voice-risk="confirm" value="block_all">
              {t(m.privacyPolicyBlockAll)}
            </SelectItem>
          </Select>
          <Button
            data-testid="point-chat-exclusion-add"
            disabled={saving || atLimit || !pattern.trim()}
            onClick={() => void handleAddExclusion()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Add01Icon} size={13} />
            <span>{t(m.privacyAddExclusion)}</span>
          </Button>
        </div>

        {error ? (
          <p
            className="px-4 pb-3 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            {error}
          </p>
        ) : null}

        {exclusions.length === 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">
            {t(m.privacyExclusionEmpty)}
          </p>
        ) : (
          exclusions.map((item) => (
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
              data-testid={`point-chat-exclusion-row-${item.id}`}
              key={item.id}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                {item.pattern}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <Select
                  aria-label={item.pattern}
                  className="h-8 rounded-lg border border-input bg-background px-2 text-xs sm:w-52"
                  disabled={saving}
                  onValueChange={(val) =>
                    handleChangePolicy(
                      item.id,
                      val as DesktopPointChatPrivacyExclusionPolicy,
                    )
                  }
                  value={item.policy}
                  variant="field"
                >
                  <SelectItem value="no_screenshot">
                    {t(m.privacyPolicyNoScreenshot)}
                  </SelectItem>
                  <SelectItem data-voice-risk="confirm" value="block_all">
                    {t(m.privacyPolicyBlockAll)}
                  </SelectItem>
                </Select>
                <button
                  aria-label={t(m.privacyRemoveExclusion)}
                  className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-(--app-status-danger-surface) hover:text-app-danger disabled:opacity-35"
                  data-voice-risk="never"
                  disabled={saving}
                  onClick={() => handleRemove(item.id)}
                  title={t(m.privacyRemoveExclusion)}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={13} />
                </button>
              </div>
            </div>
          ))
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
