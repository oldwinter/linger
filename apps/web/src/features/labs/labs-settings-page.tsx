import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  Bug01Icon,
  Building02Icon,
  CursorCircleSelection01Icon,
  HeadphonesIcon,
  InformationCircleIcon,
  JudgeIcon,
  PinIcon,
  Ticket02Icon,
} from "@hugeicons/core-free-icons";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureDefinition,
  type ExperimentalFeatureId,
} from "./experimental-features";
import { labsMessages as m } from "./labs.messages";
import { useExperimentalFeaturesControl } from "./use-labs";

interface FeaturePresentation {
  readonly icon: IconSvgElement;
  readonly title: Message<string>;
  readonly description: Message<string>;
}

const FEATURE_PRESENTATION: Readonly<
  Record<ExperimentalFeatureId, FeaturePresentation>
> = {
  "living-ui": {
    icon: CursorCircleSelection01Icon,
    title: m.featureLivingUiTitle,
    description: m.featureLivingUiDescription,
  },
  "life-alchemy": {
    icon: Ticket02Icon,
    title: m.featureLifeAlchemyTitle,
    description: m.featureLifeAlchemyDescription,
  },
  "tear-off-pinned-cards": {
    icon: PinIcon,
    title: m.featureTearOffPinnedCardsTitle,
    description: m.featureTearOffPinnedCardsDescription,
  },
  "live-studio": {
    icon: Building02Icon,
    title: m.featureLiveStudioTitle,
    description: m.featureLiveStudioDescription,
  },
  "local-jury": {
    icon: JudgeIcon,
    title: m.featureLocalJuryTitle,
    description: m.featureLocalJuryDescription,
  },
  "voice-companion-bot-fm": {
    icon: HeadphonesIcon,
    title: m.featureVoiceCompanionBotFmTitle,
    description: m.featureVoiceCompanionBotFmDescription,
  },
  "instant-replay": {
    icon: Bug01Icon,
    title: m.featureInstantReplayTitle,
    description: m.featureInstantReplayDescription,
  },
};

function platformScopeMessage(
  platforms: ExperimentalFeatureDefinition["platforms"],
): Message<string> {
  return platforms.includes("android")
    ? m.platformCrossPlatform
    : m.platformWebDesktop;
}

/** Settings › Experimental features: opt-in toggles for incubating previews and diagnostics. */
export function LabsSettingsPage() {
  const t = useT();
  const { tenantId } = useParams();
  const labs = useExperimentalFeaturesControl();

  const previewFeatures = EXPERIMENTAL_FEATURES.filter(
    (feature) => feature.stage === "preview",
  );
  const diagnosticFeatures = EXPERIMENTAL_FEATURES.filter(
    (feature) => feature.stage === "diagnostic",
  );

  function notifyStorageFallback() {
    showToast({
      durationMs: 6_000,
      message: t(m.storageFallbackToast),
      tone: "danger",
    });
  }

  function handleToggle(id: ExperimentalFeatureId, next: boolean) {
    const persisted = labs.setEnabled(id, next);
    if (!persisted) {
      notifyStorageFallback();
    }
  }

  function handleDisableAll() {
    const { disabled: previous, persisted } = labs.disableAllWithStatus();
    if (previous.length === 0) return;
    const undoAction = {
      label: t(m.undo),
      onClick: () => {
        const undoPersisted = labs.restore(previous);
        if (!undoPersisted) {
          notifyStorageFallback();
        }
      },
    };
    if (!persisted) {
      showToast({
        action: undoAction,
        durationMs: 6_000,
        message:
          previous.length === 1
            ? t(m.disabledOneSessionOnlyToast)
            : t(m.disabledAllSessionOnlyToast, { count: previous.length }),
        tone: "danger",
      });
      return;
    }
    showToast({
      action: undoAction,
      durationMs: 6_000,
      message:
        previous.length === 1
          ? t(m.disabledOneToast)
          : t(m.disabledAllToast, { count: previous.length }),
      tone: "neutral",
    });
  }

  return (
    <SettingsPage
      actions={
        <Button
          disabled={labs.enabledCount === 0}
          onClick={handleDisableAll}
          size="compact"
          tone="secondary"
        >
          {t(m.disableAll)}
        </Button>
      }
      data-testid="labs-settings-page"
      title={t(m.pageTitle)}
    >
      <p className="-mt-3 text-sm leading-6 text-muted-foreground">
        {t(m.introDescription)}
      </p>

      {labs.storageFallback ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-3 text-xs leading-5 text-[var(--app-status-warning-text)]"
          data-testid="labs-storage-fallback-notice"
          role="alert"
        >
          <Icon
            className="mt-0.5 shrink-0"
            icon={InformationCircleIcon}
            size={15}
          />
          <span>{t(m.storageFallbackBanner)}</span>
        </div>
      ) : null}

      {labs.isSimpleMode ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/45 px-4 py-3 text-xs leading-5 text-muted-foreground"
          data-testid="labs-simple-mode-notice"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0 text-foreground/70"
            icon={InformationCircleIcon}
            size={15}
          />
          <span>{t(m.simpleModeBanner)}</span>
        </div>
      ) : null}

      <SettingsSection
        description={t(m.sectionPreviewsDescription)}
        title={t(m.sectionPreviews)}
      >
        <SettingsCard>
          {previewFeatures.map((feature) => (
            <ExperimentalFeatureRow
              checked={labs.isRawEnabled(feature.id)}
              feature={feature}
              key={feature.id}
              onToggle={(next) => handleToggle(feature.id, next)}
              tenantId={tenantId}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        description={t(m.sectionDiagnosticsDescription)}
        title={t(m.sectionDiagnostics)}
      >
        <SettingsCard>
          {diagnosticFeatures.map((feature) => (
            <ExperimentalFeatureRow
              checked={labs.isRawEnabled(feature.id)}
              feature={feature}
              key={feature.id}
              onToggle={(next) => handleToggle(feature.id, next)}
              tenantId={tenantId}
            />
          ))}
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}

function ExperimentalFeatureRow({
  checked,
  feature,
  onToggle,
  tenantId,
}: {
  readonly checked: boolean;
  readonly feature: ExperimentalFeatureDefinition;
  readonly onToggle: (next: boolean) => void;
  readonly tenantId?: string;
}) {
  const t = useT();
  const presentation = FEATURE_PRESENTATION[feature.id];
  const title = t(presentation.title);
  const targetTitle = compactAriaTarget(title);
  const stageBadge =
    feature.stage === "diagnostic" ? t(m.badgeDiagnostic) : t(m.badgePreview);
  const scopeLabel = t(platformScopeMessage(feature.platforms));
  const openPath =
    checked && feature.routeSuffix && tenantId
      ? `/t/${encodeURIComponent(tenantId)}${feature.routeSuffix}`
      : null;

  return (
    <SettingRow
      data-testid={`lab-row-${feature.id}`}
      description={t(presentation.description)}
      label={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{title}</span>
          <SettingsStatusBadge
            className="h-5 px-2 text-[11px]"
            tone={feature.stage === "diagnostic" ? "warning" : "neutral"}
          >
            {stageBadge}
          </SettingsStatusBadge>
          <span className="text-[11px] font-normal text-muted-foreground/85">
            {scopeLabel}
          </span>
        </span>
      }
      leading={
        <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
          <Icon icon={presentation.icon} size={16} />
        </span>
      }
    >
      {openPath ? (
        <Link
          aria-label={
            targetTitle
              ? t(a11y.openLabFeatureTarget, { feature: targetTitle })
              : t(m.openFeature)
          }
          className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={openPath}
        >
          <span>{t(m.openFeature)}</span>
          <Icon icon={ArrowRight01Icon} size={13} />
        </Link>
      ) : null}
      <input
        aria-label={targetTitle || feature.id}
        checked={checked}
        className="agent-connector-switch"
        data-testid={`lab-toggle-${feature.id}`}
        onChange={(event) => onToggle(event.target.checked)}
        role="switch"
        type="checkbox"
      />
    </SettingRow>
  );
}
