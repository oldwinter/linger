import {
  ArrowLeft01Icon,
  BeakerIcon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useMemo, type ComponentType } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  getExperimentalFeatureDefinition,
  type ExperimentalFeatureId,
} from "./experimental-features";
import { labsMessages as m } from "./labs.messages";
import { useExperimentalFeaturesControl } from "./use-labs";

const FEATURE_TITLE_MESSAGES: Readonly<
  Record<ExperimentalFeatureId, Message<string>>
> = {
  "living-ui": m.featureLivingUiTitle,
  "life-alchemy": m.featureLifeAlchemyTitle,
  "tear-off-pinned-cards": m.featureTearOffPinnedCardsTitle,
  "live-studio": m.featureLiveStudioTitle,
  "local-jury": m.featureLocalJuryTitle,
  "voice-companion-bot-fm": m.featureVoiceCompanionBotFmTitle,
  "instant-replay": m.featureInstantReplayTitle,
};

function ExperimentalRouteLoading() {
  const t = useT();
  return (
    <main
      aria-busy="true"
      aria-label={t(commonMessages.loading)}
      className="flex h-full min-h-0 flex-1 items-center justify-center gap-2 bg-app-canvas text-sm text-app-muted"
    >
      <Spinner />
      <span>{t(commonMessages.loading)}</span>
    </main>
  );
}

/**
 * Direct-URL gate for standalone experimental routes.
 * Keeps the target route chunk unloaded while the feature is disabled, and
 * mounts it in-place immediately when the person clicks "Enable and open".
 */
export function ExperimentalRouteGate({
  featureId,
  load,
}: {
  readonly featureId: ExperimentalFeatureId;
  readonly load: () => Promise<{ Component: ComponentType }>;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId } = useParams();
  const labs = useExperimentalFeaturesControl();
  const definition = getExperimentalFeatureDefinition(featureId);
  const enabled = labs.isRawEnabled(featureId);
  const showSimpleNotice = labs.isSimpleMode && !definition.allowInSimpleMode;
  const featureName = t(FEATURE_TITLE_MESSAGES[featureId]);

  const LazyTarget = useMemo(
    () =>
      lazy(async () => {
        const mod = await load();
        return { default: mod.Component };
      }),
    [load],
  );

  const labsSettingsPath = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/settings/labs`
    : "/";

  if (!enabled) {
    const stageLabel =
      definition.stage === "diagnostic"
        ? t(m.badgeDiagnostic)
        : t(m.badgePreview);
    return (
      <main
        className="flex h-full min-h-0 flex-1 flex-col items-center justify-center bg-app-canvas px-6 py-12 text-center text-app-ink"
        data-testid={`experimental-route-gate-${featureId}`}
      >
        <div className="flex max-w-md flex-col items-center gap-4">
          <div
            aria-hidden="true"
            className={cn(
              "flex size-11 items-center justify-center rounded-xl",
              "border border-border/70 bg-card text-muted-foreground shadow-xs",
            )}
          >
            <Icon icon={BeakerIcon} size={20} />
          </div>
          <div className="flex items-center gap-1.5">
            <SettingsStatusBadge tone="neutral">
              {t(m.routeGateBadge)}
            </SettingsStatusBadge>
            <SettingsStatusBadge
              tone={definition.stage === "diagnostic" ? "warning" : "neutral"}
            >
              {stageLabel}
            </SettingsStatusBadge>
          </div>
          <div className="space-y-1.5">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {t(m.routeGateTitle, { feature: featureName })}
            </h1>
            <p className="text-sm leading-6 text-muted-foreground">
              {t(m.routeGateDescription)}
            </p>
            {showSimpleNotice ? (
              <p className="mt-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
                {t(m.routeGateSimpleModeHint)}
              </p>
            ) : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
            <Button
              onClick={() => {
                const persisted = labs.setEnabled(featureId, true);
                if (!persisted) {
                  showToast({
                    durationMs: 6_000,
                    message: t(m.storageFallbackToast),
                    tone: "danger",
                  });
                }
              }}
              tone="primary"
            >
              {t(m.routeGateEnableAndOpen)}
            </Button>
            <Button
              onClick={() => {
                void navigate(labsSettingsPath);
              }}
              tone="secondary"
            >
              {t(m.routeGateOpenSettings)}
            </Button>
            <Button
              onClick={() => {
                void navigate(-1);
              }}
              tone="ghost"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{t(m.routeGateGoBack)}</span>
            </Button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {showSimpleNotice ? (
        <div
          className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-muted/45 px-4 py-2 text-xs text-muted-foreground"
          data-testid="experimental-route-simple-banner"
          role="status"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon className="shrink-0" icon={InformationCircleIcon} size={14} />
            <span className="truncate">{t(m.routeSimpleBanner)}</span>
          </span>
          <Link
            className="shrink-0 font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={labsSettingsPath}
          >
            {t(m.routeSimpleManage)}
          </Link>
        </div>
      ) : null}
      <Suspense fallback={<ExperimentalRouteLoading />}>
        <LazyTarget />
      </Suspense>
    </div>
  );
}

export function createExperimentalRouteComponent(
  featureId: ExperimentalFeatureId,
  load: () => Promise<{ Component: ComponentType }>,
): ComponentType {
  function GatedExperimentalRoute() {
    return <ExperimentalRouteGate featureId={featureId} load={load} />;
  }
  GatedExperimentalRoute.displayName = `GatedExperimentalRoute(${featureId})`;
  return GatedExperimentalRoute;
}
