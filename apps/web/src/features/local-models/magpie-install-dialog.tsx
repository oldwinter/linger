import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useState } from "react";

import { isDesktopShell } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  canUseDesktopHomebrewInstall,
  type DesktopLocalGatewayInstallSpec,
  getDefaultMagpieInstallSpec,
  getDesktopLocalGatewayApi,
  isAllowedMagpieHomebrewCommand,
  isAllowedMagpieReleasesUrl,
  MAGPIE_HOMEBREW_COMMAND,
  MAGPIE_RELEASES_URL,
  type MagpieInstallDisclosureId,
  REQUIRED_MAGPIE_DISCLOSURE_IDS,
} from "./desktop-local-gateway";
import type { LocalGatewayStatus } from "./local-gateway-queries";
import { magpieGatewayMessages as m } from "./magpie-gateway.messages";

function disclosureCopy(
  id: MagpieInstallDisclosureId,
  t: Translate,
): { readonly summary: string; readonly title: string } {
  switch (id) {
    case "posthog_telemetry":
      return {
        summary: t(m.disclosureTelemetrySummary),
        title: t(m.disclosureTelemetryTitle),
      };
    case "macos_keychain_discovery":
      return {
        summary: t(m.disclosureKeychainSummary),
        title: t(m.disclosureKeychainTitle),
      };
    case "auto_update":
      return {
        summary: t(m.disclosureAutoUpdateSummary),
        title: t(m.disclosureAutoUpdateTitle),
      };
    default: {
      const raw: unknown = id;
      const fallback = typeof raw === "string" ? raw : "";
      return {
        summary: fallback,
        title: fallback,
      };
    }
  }
}

export function MagpieInstallDialog({
  isLocalDesktop,
  onClose,
  onStartedWaiting,
  status,
}: {
  readonly isLocalDesktop: boolean;
  readonly onClose: () => void;
  readonly onStartedWaiting: () => void;
  readonly status: LocalGatewayStatus | undefined;
}) {
  const t = useT();
  const desktopApi = useMemo(
    () => getDesktopLocalGatewayApi({ isLocalDesktop }),
    [isLocalDesktop],
  );
  const canBrew = useMemo(
    () => canUseDesktopHomebrewInstall({ isLocalDesktop }),
    [isLocalDesktop],
  );
  const inDesktopViewingRemote = isDesktopShell() && !isLocalDesktop;

  const disclosureIdPrefix = useId();
  const [desktopSpec, setDesktopSpec] =
    useState<DesktopLocalGatewayInstallSpec | null>(null);
  const [acknowledged, setAcknowledged] = useState<
    Record<MagpieInstallDisclosureId, boolean>
  >({
    auto_update: false,
    macos_keychain_discovery: false,
    posthog_telemetry: false,
  });
  const [installing, setInstalling] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!desktopApi) return;
    let cancelled = false;
    void desktopApi
      .getInstallSpec()
      .then((spec) => {
        if (!cancelled) setDesktopSpec(spec);
      })
      .catch(() => {
        // Fallback to hardcoded install specification.
      });
    return () => {
      cancelled = true;
    };
  }, [desktopApi]);

  const fallbackSpec = useMemo(() => getDefaultMagpieInstallSpec(), []);
  const homebrewCommandText = useMemo(() => {
    const candidate =
      desktopSpec?.homebrewCommand ?? status?.install?.homebrew_command;
    return isAllowedMagpieHomebrewCommand(candidate)
      ? candidate.join(" ")
      : MAGPIE_HOMEBREW_COMMAND.join(" ");
  }, [desktopSpec?.homebrewCommand, status?.install?.homebrew_command]);

  const releasesUrl = useMemo(() => {
    const candidate =
      desktopSpec?.releasesUrl ??
      status?.install?.releases_url ??
      fallbackSpec.releasesUrl;
    return isAllowedMagpieReleasesUrl(candidate)
      ? candidate
      : MAGPIE_RELEASES_URL;
  }, [
    desktopSpec?.releasesUrl,
    fallbackSpec.releasesUrl,
    status?.install?.releases_url,
  ]);

  const allAcknowledged = REQUIRED_MAGPIE_DISCLOSURE_IDS.every(
    (id) => acknowledged[id],
  );

  async function runHomebrewInstall() {
    if (!desktopApi || !canBrew || !allAcknowledged || installing) return;
    setInstalling(true);
    setFeedback(null);
    try {
      const result = await desktopApi.installMagpie({
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
        method: "homebrew_cask",
        sponsorConfirmed: true,
      });
      if (result.ok && result.status === "installed") {
        onStartedWaiting();
        return;
      }
      if (result.status === "cancelled") {
        setFeedback(t(m.installCancelledNotice));
        return;
      }
      if (result.status === "unsupported_platform") {
        setFeedback(t(m.installUnsupportedNotice));
        return;
      }
      if (result.code === "INSTALL_ALREADY_IN_PROGRESS") {
        setFeedback(t(m.installInProgressNotice));
        return;
      }
      setFeedback(t(m.installFailedFallback));
    } catch {
      setFeedback(t(m.installFailedFallback));
    } finally {
      setInstalling(false);
    }
  }

  async function openOfficialReleases() {
    if (!allAcknowledged || installing) return;
    setFeedback(null);
    if (desktopApi) {
      setInstalling(true);
      try {
        const result = await desktopApi.installMagpie({
          acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
          method: "open_releases",
          sponsorConfirmed: true,
        });
        if (result.ok) {
          onStartedWaiting();
          return;
        }
        setFeedback(t(m.releasesOpenFailed));
      } catch {
        setFeedback(t(m.releasesOpenFailed));
      } finally {
        setInstalling(false);
      }
      return;
    }
    window.open(releasesUrl, "_blank", "noopener,noreferrer");
    onStartedWaiting();
  }

  return (
    <ModalDialog
      description={t(m.installDialogDescription)}
      footer={
        <>
          <Button
            data-voice-close
            disabled={installing}
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.cancel)}
          </Button>
          {canBrew ? (
            <>
              <Button
                data-voice-risk="confirm"
                disabled={!allAcknowledged || installing}
                onClick={() => void openOfficialReleases()}
                size="compact"
                tone="subtle"
              >
                <Icon icon={ArrowUpRight01Icon} size={14} />
                {t(m.openReleasesAction)}
              </Button>
              <Button
                className="rounded-lg"
                data-voice-risk="confirm"
                disabled={!allAcknowledged || installing}
                loading={installing}
                onClick={() => void runHomebrewInstall()}
                size="compact"
                tone="primary"
              >
                {t(
                  installing ? m.installingBrewLabel : m.authorizeInstallAction,
                )}
              </Button>
            </>
          ) : (
            <Button
              className="rounded-lg"
              data-voice-risk="confirm"
              disabled={!allAcknowledged || installing}
              loading={installing}
              onClick={() => void openOfficialReleases()}
              size="compact"
              tone="primary"
            >
              <Icon icon={ArrowUpRight01Icon} size={14} />
              {t(m.confirmOpenReleasesAction)}
            </Button>
          )}
        </>
      }
      onClose={installing ? () => {} : onClose}
      size="md"
      title={t(m.installDialogTitle)}
    >
      <div className="space-y-4 px-5 py-4 text-sm">
        {canBrew ? (
          <div>
            <span className="block text-xs font-medium text-muted-foreground">
              {t(m.installCommandLabel)}
            </span>
            <pre className="mt-1.5 overflow-x-auto rounded-xl border border-border/60 bg-muted/45 px-3.5 py-2.5 font-mono text-xs text-foreground">
              {homebrewCommandText}
            </pre>
          </div>
        ) : (
          <p className="rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground">
            {t(
              inDesktopViewingRemote
                ? m.installRemoteDesktopHint
                : m.installReleasesHint,
            )}
          </p>
        )}

        <div>
          <p className="text-xs font-medium text-foreground">
            {t(m.installDisclosureHeading)}
          </p>
          <div className="mt-2 space-y-2">
            {REQUIRED_MAGPIE_DISCLOSURE_IDS.map((id) => {
              const copy = disclosureCopy(id, t);
              const checked = acknowledged[id];
              const inputId = `${disclosureIdPrefix}-${id}`;
              return (
                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs transition-colors duration-150 motion-reduce:transition-none",
                    checked
                      ? "border-border-hover bg-muted/45 text-foreground"
                      : "border-border/55 bg-card text-muted-foreground hover:bg-muted/30",
                  )}
                  htmlFor={inputId}
                  key={id}
                >
                  <input
                    checked={checked}
                    className="mt-0.5 size-4 shrink-0 cursor-pointer rounded-[4px] border-app-border-strong accent-[var(--app-action)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={installing}
                    id={inputId}
                    onChange={(event) =>
                      setAcknowledged((current) => ({
                        ...current,
                        [id]: event.target.checked,
                      }))
                    }
                    type="checkbox"
                  />
                  <span className="min-w-0 flex-1 font-medium text-foreground">
                    {copy.title}
                    <span className="mt-0.5 block font-normal text-muted-foreground">
                      {copy.summary}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {feedback ? (
          <FormFeedback tone="warning">{feedback}</FormFeedback>
        ) : null}
      </div>
    </ModalDialog>
  );
}
