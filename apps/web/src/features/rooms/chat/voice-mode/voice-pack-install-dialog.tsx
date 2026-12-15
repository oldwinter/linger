import {
  AudioWave01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  Loading03Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { publishSpeechConfigChanged } from "@/features/rooms/voice-control/use-voice-media-policy";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatBytes } from "@/lib/format-bytes";

import {
  getDesktopOptionalPacksBridge,
  type OptionalVoicePackPlan,
  type OptionalVoicePackStatus,
} from "./use-voice-pack-availability";
import { voiceCallMessages as m } from "./voice-call-experience.messages";

export interface VoicePackInstallDialogProps {
  readonly tenantId: string;
  readonly onClose: () => void;
  readonly onInstalled?: () => void;
}

/**
 * Calm one-click local Voice Pack installer shown on Slim builds when the user
 * taps the empty-composer waveform button before installing `optional-voice`.
 */
export function VoicePackInstallDialog({
  onClose,
  onInstalled,
  tenantId,
}: VoicePackInstallDialogProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const bridge = getDesktopOptionalPacksBridge();
  const [plan, setPlan] = useState<OptionalVoicePackPlan | null>(null);
  const [loadingPlan, setLoadingPlan] = useState(
    Boolean(bridge?.previewInstall),
  );
  const [status, setStatus] = useState<OptionalVoicePackStatus | null>(null);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge?.previewInstall) {
      setLoadingPlan(false);
      return;
    }
    let active = true;
    setLoadingPlan(true);
    void bridge
      .previewInstall("voice")
      .then((nextPlan) => {
        if (!active) return;
        setPlan(nextPlan);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoadingPlan(false);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  // Poll install state while downloading / verifying / extracting.
  useEffect(() => {
    if (!installing || !bridge?.getSnapshot) return;
    let active = true;
    const poll = () => {
      void bridge
        .getSnapshot?.()
        .then((snapshot) => {
          if (!active || !snapshot) return;
          const found = snapshot.packs.find((item) => item.id === "voice");
          if (found) {
            setStatus({
              id: "voice",
              state: found.state,
              supported: found.supported,
              downloadedBytes: found.downloadedBytes,
              totalBytes: found.totalBytes,
              error: found.error,
            });
          }
        })
        .catch(() => undefined);
    };
    const timer = window.setInterval(poll, 800);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [bridge, installing]);

  const isInstalled =
    status?.state === "installed" || status?.state === "bundled";

  const installingRef = useRef(false);

  async function handleInstall() {
    if (!bridge?.install || installingRef.current || installing) return;
    installingRef.current = true;
    setError(null);
    setInstalling(true);
    try {
      const result = await bridge.install("voice", true);
      setStatus(result);
      if (result.state === "installed" || result.state === "bundled") {
        publishSpeechConfigChanged(tenantId);
      } else if (result.error) {
        setError(result.error);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      installingRef.current = false;
      setInstalling(false);
    }
  }

  async function handleCancelDownload() {
    if (!bridge?.cancel) return;
    await bridge.cancel("voice").catch(() => undefined);
    installingRef.current = false;
    setInstalling(false);
  }

  const stateLabel =
    status?.state === "downloading"
      ? t(m.packStateDownloading)
      : status?.state === "verifying"
        ? t(m.packStateVerifying)
        : status?.state === "extracting"
          ? t(m.packStateExtracting)
          : null;

  const encodedTenant = encodeURIComponent(tenantId);

  return (
    <ModalDialog
      description={t(m.packDialogSubtitle)}
      onClose={onClose}
      title={t(m.packDialogTitle)}
    >
      <div
        className="flex flex-col gap-3.5 px-5 pb-5"
        data-testid="voice-pack-install-dialog"
      >
        <div className="flex items-start gap-2.5 rounded-xl border border-app-border bg-app-surface-soft px-3.5 py-3 text-xs text-app-muted">
          <Icon
            className="mt-0.5 shrink-0 text-app-ink"
            icon={Shield01Icon}
            size={15}
          />
          <div className="min-w-0 space-y-1">
            <p className="font-medium text-app-ink">
              {t(m.packLocalGuarantee)}
            </p>
            {loadingPlan ? (
              <p className="inline-flex items-center gap-1.5">
                <Icon
                  className="motion-safe:animate-spin"
                  icon={Loading03Icon}
                  size={12}
                />
                <span>{t(m.packPreviewLoading)}</span>
              </p>
            ) : plan?.sizeBytes ? (
              <p className="tabular-nums">
                {t(m.packPlanDetails, { size: formatBytes(plan.sizeBytes) })}
              </p>
            ) : null}
          </div>
        </div>

        {stateLabel ? (
          <div
            className="flex items-center gap-2 rounded-lg border border-app-border bg-app-surface px-3 py-2 text-xs text-app-ink"
            role="status"
          >
            <Icon
              className="shrink-0 motion-safe:animate-spin"
              icon={Loading03Icon}
              size={14}
            />
            <span>{stateLabel}</span>
          </div>
        ) : null}

        {isInstalled ? (
          <FormFeedback tone="success">
            <span className="inline-flex items-center gap-1.5">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{t(m.packStateInstalled)}</span>
            </span>
          </FormFeedback>
        ) : null}

        {error ? <FormFeedback tone="danger">{error}</FormFeedback> : null}

        {!bridge?.install ? (
          <p className="text-xs leading-5 text-app-muted">
            {t(m.packUnavailableFallback)}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {inRouter ? (
            <Link
              className="mr-auto text-xs font-medium text-app-muted underline-offset-2 hover:text-app-ink hover:underline"
              onClick={onClose}
              to={`/t/${encodedTenant}/settings/voice`}
            >
              {t(m.packOpenVoiceSettings)}
            </Link>
          ) : null}

          {installing && bridge?.cancel ? (
            <Button
              data-voice-risk="never"
              onClick={() => void handleCancelDownload()}
              size="compact"
              tone="secondary"
            >
              {t(m.packCancelButton)}
            </Button>
          ) : (
            <Button
              data-voice-close
              onClick={onClose}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.close)}
            </Button>
          )}

          {isInstalled ? (
            <Button
              data-testid="voice-pack-start-call-button"
              data-voice-risk="never"
              onClick={() => {
                onClose();
                onInstalled?.();
              }}
              size="compact"
              tone="primary"
            >
              <Icon icon={AudioWave01Icon} size={14} />
              <span>{t(m.packStartCallNow)}</span>
            </Button>
          ) : bridge?.install ? (
            <Button
              data-testid="voice-pack-install-confirm"
              data-voice-risk="confirm"
              disabled={installing}
              onClick={() => void handleInstall()}
              size="compact"
              tone="primary"
            >
              <Icon
                className={installing ? "motion-safe:animate-spin" : undefined}
                icon={installing ? Loading03Icon : Download01Icon}
                size={14}
              />
              <span>
                {installing
                  ? t(m.packInstallingButton)
                  : t(m.packInstallButton)}
              </span>
            </Button>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
