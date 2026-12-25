import {
  AirplaneModeIcon,
  Delete02Icon,
  Download01Icon,
  Globe02Icon,
  Logout03Icon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { openKitchenMessages as m } from "./open-kitchen.messages";
import {
  clearAllOpenKitchenSessions,
  clearOpenKitchenSiteSession,
  getOpenKitchenBridge,
  listOpenKitchenProfileSites,
  normalizeOpenKitchenProfileSites,
  refreshOpenKitchenSnapshot,
  useOpenKitchenSnapshot,
} from "./open-kitchen-store";
import type {
  OpenKitchenProfileSite,
  OpenKitchenProfileSitesSnapshot,
  OpenKitchenWindow,
} from "./open-kitchen-types";
import { WatchPipPreferencesCard } from "./watch-pip-lingerx/watch-pip-controls";

function formatCompactBytes(bytes: number): string {
  if (bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Manages saved website sign-ins inside LingerX's isolated local browser
 * profile: sign out of individual sites or clear every browsing session cleanly.
 */
export function OpenKitchenSessionsSection({
  compact = false,
}: {
  compact?: boolean;
}) {
  const t = useT();
  const { supported, snapshot } = useOpenKitchenSnapshot();
  const [data, setData] = useState<OpenKitchenProfileSitesSnapshot | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [signingOutDomain, setSigningOutDomain] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [installPlanSize, setInstallPlanSize] = useState<number | null>(null);
  const [installingPack, setInstallingPack] = useState(false);
  const signingOutRef = useRef(false);
  const clearingAllRef = useRef(false);
  const installingPackRef = useRef(false);

  const loadSites = useCallback(async () => {
    if (!getOpenKitchenBridge()) return;
    setLoading(true);
    setErrorText(null);
    try {
      const next = await listOpenKitchenProfileSites();
      setData(next);
    } catch {
      setErrorText(t(m.sessionsError));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!supported) return;
    void loadSites();
  }, [supported, loadSites]);

  if (!supported) return null;

  const sites = Array.isArray(data?.sites)
    ? data.sites.filter(
        (entry): entry is OpenKitchenProfileSite =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof entry.domain === "string",
      )
    : [];
  const packMissing = Boolean(snapshot && !snapshot.packInstalled);
  const airgapEnabled = Boolean(snapshot?.airgapEnabled);
  const optionalPacks =
    typeof window !== "undefined"
      ? (window as OpenKitchenWindow).lingerDesktop?.optionalPacks
      : undefined;

  async function handleSignOut(domain: string) {
    if (signingOutRef.current || clearingAllRef.current || clearingAll) return;
    signingOutRef.current = true;
    setSigningOutDomain(domain);
    setErrorText(null);
    try {
      const res = await clearOpenKitchenSiteSession(domain);
      if (!res.ok) {
        setErrorText(t(m.sessionsError));
        return;
      }
      if (res.profileSites) {
        setData(normalizeOpenKitchenProfileSites(res.profileSites));
      } else {
        await loadSites();
      }
    } finally {
      signingOutRef.current = false;
      setSigningOutDomain(null);
    }
  }

  async function handleClearAll() {
    if (clearingAllRef.current || clearingAll) return;
    clearingAllRef.current = true;
    setClearingAll(true);
    setErrorText(null);
    try {
      const res = await clearAllOpenKitchenSessions();
      setConfirmClearAll(false);
      if (!res.ok) {
        setErrorText(t(m.sessionsError));
        return;
      }
      if (res.profileSites) {
        setData(normalizeOpenKitchenProfileSites(res.profileSites));
      } else {
        setData({ profileIsolated: true, sites: [] });
      }
      void refreshOpenKitchenSnapshot();
    } finally {
      clearingAllRef.current = false;
      setClearingAll(false);
    }
  }

  async function handlePreviewPackInstall() {
    if (!optionalPacks?.previewInstall) return;
    setErrorText(null);
    try {
      const plan = await optionalPacks.previewInstall("computer-use");
      if (plan) {
        setInstallPlanSize(plan.sizeBytes);
      } else {
        setInstallPlanSize(0);
      }
    } catch {
      setErrorText(t(m.packInstallError));
    }
  }

  async function handleConfirmPackInstall() {
    if (
      !optionalPacks?.install ||
      installingPackRef.current ||
      installingPack
    ) {
      return;
    }
    installingPackRef.current = true;
    setInstallingPack(true);
    setErrorText(null);
    try {
      const res = await optionalPacks.install("computer-use", true);
      if (res.state === "error") {
        setErrorText(t(m.packInstallError));
      } else {
        setInstallPlanSize(null);
        await refreshOpenKitchenSnapshot();
      }
    } catch {
      setErrorText(t(m.packInstallError));
    } finally {
      installingPackRef.current = false;
      setInstallingPack(false);
    }
  }

  return (
    <section
      className={cn(
        "rounded-xl border border-border bg-card",
        compact ? "p-3" : "mt-5 p-4",
      )}
      data-testid="open-kitchen-sessions-section"
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {t(m.sessionsHeading)}
            </h3>
            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-app-surface-soft px-2 py-0.5 text-2xs font-medium text-app-muted">
              <Icon icon={Shield01Icon} size={11} />
              {t(m.sessionsIsolatedBadge)}
            </span>
            {airgapEnabled ? (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-2 py-0.5 text-2xs font-medium text-(--app-status-warning-text)">
                <Icon icon={AirplaneModeIcon} size={11} />
                {t(m.flightModeBadge)}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-5 text-app-muted">
            {t(m.sessionsSubtitle)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            disabled={loading}
            onClick={() => void loadSites()}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.sessionsRefresh)}</span>
          </Button>
          {sites.length > 0 && !confirmClearAll ? (
            <Button
              data-voice-risk="never"
              disabled={clearingAll}
              onClick={() => setConfirmClearAll(true)}
              size="compact"
              tone="subtle"
            >
              <Icon icon={Delete02Icon} size={13} />
              <span>{t(m.sessionsClearAll)}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {packMissing ? (
        <div
          className="mt-3 rounded-lg border border-border bg-app-surface-soft/50 p-3"
          data-testid="open-kitchen-slim-pack-banner"
        >
          <p className="text-xs font-medium text-foreground">
            {t(m.packRequiredTitle)}
          </p>
          <p className="mt-1 text-xs leading-5 text-app-muted">
            {t(m.packRequiredBody)}
          </p>
          {optionalPacks?.install ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {installPlanSize === null ? (
                <Button
                  disabled={installingPack}
                  onClick={() => void handlePreviewPackInstall()}
                  size="compact"
                  tone="primary"
                >
                  <Icon icon={Download01Icon} size={13} />
                  <span>{t(m.packInstallButton)}</span>
                </Button>
              ) : (
                <>
                  <Button
                    data-voice-risk="never"
                    disabled={installingPack}
                    onClick={() => void handleConfirmPackInstall()}
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={Download01Icon} size={13} />
                    <span>
                      {installingPack
                        ? t(m.packInstalling)
                        : t(m.packInstallConfirm, {
                            size: formatCompactBytes(installPlanSize),
                          })}
                    </span>
                  </Button>
                  <Button
                    data-voice-close=""
                    disabled={installingPack}
                    onClick={() => setInstallPlanSize(null)}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.packInstallCancel)}
                  </Button>
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {confirmClearAll ? (
        <div
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-destructive/10 px-3 py-2.5"
          role="alert"
        >
          <p className="text-xs font-medium text-foreground">
            {t(m.sessionsClearAllConfirmTitle)}
          </p>
          <div className="flex items-center gap-2">
            <Button
              data-voice-close=""
              disabled={clearingAll}
              onClick={() => setConfirmClearAll(false)}
              size="compact"
              tone="ghost"
            >
              {t(m.sessionsClearAllCancel)}
            </Button>
            <Button
              data-voice-risk="never"
              disabled={clearingAll}
              onClick={() => void handleClearAll()}
              size="compact"
              tone="danger"
            >
              {clearingAll
                ? t(m.sessionsClearingAll)
                : t(m.sessionsClearAllConfirm)}
            </Button>
          </div>
        </div>
      ) : null}

      {errorText ? (
        <p className="mt-2.5 text-xs text-app-danger" role="alert">
          {errorText}
        </p>
      ) : null}

      {sites.length === 0 ? (
        <p className="mt-3 text-xs text-app-muted">{t(m.sessionsEmpty)}</p>
      ) : (
        <ul className="mt-3 divide-y divide-border rounded-lg border border-border">
          {sites.map((site) => {
            const busy = signingOutDomain === site.domain;
            return (
              <li
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:flex-nowrap"
                key={site.domain}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-app-surface-soft text-app-muted">
                    <Icon icon={Globe02Icon} size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="min-w-0 truncate text-xs font-medium text-foreground">
                        {site.domain}
                      </span>
                      {site.activeSession ? (
                        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-app-status-success-surface px-1.5 py-0.5 text-2xs font-medium text-app-status-success-text">
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                          />
                          {t(m.sessionsActiveBadge)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
                <Button
                  data-voice-risk="never"
                  disabled={busy || clearingAll}
                  onClick={() => void handleSignOut(site.domain)}
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={Logout03Icon} size={13} />
                  <span>
                    {busy
                      ? t(m.sessionsSigningOutSite)
                      : t(m.sessionsSignOutSite)}
                  </span>
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {!compact ? <WatchPipPreferencesCard /> : null}
    </section>
  );
}
