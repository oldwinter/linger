import {
  Add01Icon,
  AirplaneModeIcon,
  Delete02Icon,
  Download01Icon,
  Edit02Icon,
  Globe02Icon,
  LockKeyIcon,
  Logout03Icon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { getBrowserEnvColorStyle } from "./browser-env-lingerx/browser-env-colors";
import { BrowserEnvCookieImportModal } from "./browser-env-lingerx/browser-env-cookie-import-modal";
import { resolveBrowserEnvErrorMessage } from "./browser-env-lingerx/browser-env-errors";
import { browserEnvMessages as bm } from "./browser-env-lingerx/browser-env-lingerx.messages";
import {
  BrowserEnvDeleteDialog,
  BrowserEnvEditModal,
} from "./browser-env-lingerx/browser-env-manager";
import { openKitchenMessages as m } from "./open-kitchen.messages";
import {
  clearAllOpenKitchenSessions,
  clearOpenKitchenSiteSession,
  createBrowserEnvironment,
  deleteBrowserEnvironment,
  getOpenKitchenBridge,
  listBrowserEnvironments,
  listOpenKitchenProfileSites,
  normalizeOpenKitchenProfileSites,
  refreshOpenKitchenSnapshot,
  updateBrowserEnvironment,
  useOpenKitchenSnapshot,
} from "./open-kitchen-store";
import type {
  BrowserEnvironment,
  BrowserEnvironmentColor,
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
  const [environments, setEnvironments] = useState<
    readonly BrowserEnvironment[]
  >(() => [
    { id: "default", name: "Default", color: "neutral", isDefault: true },
  ]);
  const [selectedEnvId, setSelectedEnvId] = useState("default");
  const [editingEnv, setEditingEnv] = useState<
    BrowserEnvironment | "create" | null
  >(null);
  const [deletingEnv, setDeletingEnv] = useState<BrowserEnvironment | null>(
    null,
  );
  const [cookieImportOpen, setCookieImportOpen] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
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
  const loadSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const envTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const bridge = getOpenKitchenBridge();
  const supportsEnvs = Boolean(bridge?.listEnvironments);
  const supportsCookieImport = Boolean(
    bridge?.previewCookieImport && bridge?.importCookies,
  );

  const loadEnvironments = useCallback(async () => {
    if (!getOpenKitchenBridge()?.listEnvironments) return;
    const snap = await listBrowserEnvironments();
    setEnvironments(snap.environments);
    setSelectedEnvId((prev) =>
      snap.environments.some((env) => env.id === prev) ? prev : "default",
    );
  }, []);

  const loadSites = useCallback(
    async (envIdOverride?: string) => {
      if (!getOpenKitchenBridge()) return;
      const targetEnvId = envIdOverride ?? selectedEnvId;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setErrorText(null);
      try {
        const next = await listOpenKitchenProfileSites(
          supportsEnvs ? targetEnvId : undefined,
        );
        if (seq === loadSeqRef.current) {
          setData(next);
        }
      } catch {
        if (seq === loadSeqRef.current) {
          setErrorText(t(m.sessionsError));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [selectedEnvId, supportsEnvs, t],
  );

  useEffect(() => {
    if (!supported) return;
    void loadEnvironments();
  }, [supported, loadEnvironments]);

  useEffect(() => {
    // Retire pending mutations even when a user switches back to the same tab.
    selectionSeqRef.current++;
    loadSeqRef.current++;
    setData(null);
    setStatusNotice(null);
    setSigningOutDomain(null);
    setClearingAll(false);
    signingOutRef.current = false;
    clearingAllRef.current = false;
  }, [selectedEnvId]);

  useEffect(() => {
    if (!supported) return;
    void loadSites(selectedEnvId);
  }, [supported, selectedEnvId, loadSites]);

  if (!supported) return null;

  const activeEnv: BrowserEnvironment = environments.find(
    (env) => env.id === selectedEnvId,
  ) ??
    environments[0] ?? {
      id: "default",
      name: "Default",
      color: "neutral",
      isDefault: true,
    };
  const activeEnvLabel = activeEnv.isDefault
    ? t(bm.defaultEnvName)
    : activeEnv.name;
  const customEnvCount = environments.filter((env) => !env.isDefault).length;

  const sites =
    (!data?.envId || data.envId === selectedEnvId) && Array.isArray(data?.sites)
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
    const selection = selectionSeqRef.current;
    signingOutRef.current = true;
    setSigningOutDomain(domain);
    setErrorText(null);
    setStatusNotice(null);
    try {
      const res = await clearOpenKitchenSiteSession(
        domain,
        supportsEnvs ? selectedEnvId : undefined,
      );
      if (selection !== selectionSeqRef.current) return;
      if (!res.ok) {
        setErrorText(
          res.code
            ? resolveBrowserEnvErrorMessage(t, res.code)
            : t(m.sessionsError),
        );
        return;
      }
      if (res.profileSites) {
        setData(normalizeOpenKitchenProfileSites(res.profileSites));
      } else {
        await loadSites(selectedEnvId);
      }
    } finally {
      if (selection === selectionSeqRef.current) {
        signingOutRef.current = false;
        setSigningOutDomain(null);
      }
    }
  }

  async function handleClearAll() {
    if (signingOutRef.current || clearingAllRef.current || clearingAll) return;
    const selection = selectionSeqRef.current;
    clearingAllRef.current = true;
    setClearingAll(true);
    setErrorText(null);
    setStatusNotice(null);
    try {
      const res = await clearAllOpenKitchenSessions(
        supportsEnvs ? selectedEnvId : undefined,
      );
      if (selection !== selectionSeqRef.current) return;
      setConfirmClearAll(false);
      if (!res.ok) {
        setErrorText(
          res.code
            ? resolveBrowserEnvErrorMessage(t, res.code)
            : t(m.sessionsError),
        );
        return;
      }
      if (res.profileSites) {
        setData(normalizeOpenKitchenProfileSites(res.profileSites));
      } else {
        setData({ envId: selectedEnvId, profileIsolated: true, sites: [] });
      }
      void refreshOpenKitchenSnapshot();
    } finally {
      if (selection === selectionSeqRef.current) {
        clearingAllRef.current = false;
        setClearingAll(false);
      }
    }
  }

  async function handleSaveEnv(input: {
    readonly name: string;
    readonly color: BrowserEnvironmentColor;
  }) {
    setErrorText(null);
    setStatusNotice(null);
    if (editingEnv && editingEnv !== "create") {
      const res = await updateBrowserEnvironment({
        id: editingEnv.id,
        name: input.name,
        color: input.color,
      });
      if (res.ok && res.snapshot) {
        setEnvironments(res.snapshot.environments);
      }
      return { ok: res.ok, code: res.code, error: res.error };
    }
    const res = await createBrowserEnvironment(input);
    if (res.ok && res.snapshot) {
      setEnvironments(res.snapshot.environments);
      if (res.environment) {
        setSelectedEnvId(res.environment.id);
        setConfirmClearAll(false);
      }
    }
    return { ok: res.ok, code: res.code, error: res.error };
  }

  async function handleDeleteEnv(envId: string) {
    setErrorText(null);
    setStatusNotice(null);
    const res = await deleteBrowserEnvironment(envId);
    const snapshot = res.snapshot;
    if (snapshot) {
      setEnvironments(snapshot.environments);
      // The pre-delete check may report an environment that was already removed.
      if (!snapshot.environments.some((env) => env.id === envId)) {
        setSelectedEnvId((current) =>
          current === envId ? snapshot.defaultEnvId : current,
        );
        setConfirmClearAll(false);
        void refreshOpenKitchenSnapshot();
      }
    }
    return { ok: res.ok, code: res.code, error: res.error };
  }

  function handleEnvTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) {
    if (environments.length <= 1) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (idx + 1) % environments.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx = (idx - 1 + environments.length) % environments.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = environments.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextEnv = environments[nextIdx];
    if (!nextEnv) return;
    setSelectedEnvId(nextEnv.id);
    setConfirmClearAll(false);
    setStatusNotice(null);
    envTabRefs.current[nextEnv.id]?.focus();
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
          {supportsCookieImport ? (
            <Button
              data-testid="browser-env-paste-cookies-button"
              onClick={() => {
                setStatusNotice(null);
                setCookieImportOpen(true);
              }}
              size="compact"
              tone="subtle"
            >
              <Icon icon={LockKeyIcon} size={13} />
              <span>{t(bm.pasteCookiesAction)}</span>
            </Button>
          ) : null}
          <Button
            disabled={loading || clearingAll || signingOutDomain !== null}
            onClick={() => void loadSites(selectedEnvId)}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.sessionsRefresh)}</span>
          </Button>
          {sites.length > 0 && !confirmClearAll ? (
            <Button
              data-voice-risk="never"
              disabled={clearingAll || signingOutDomain !== null}
              onClick={() => setConfirmClearAll(true)}
              size="compact"
              tone="subtle"
            >
              <Icon icon={Delete02Icon} size={13} />
              <span>
                {supportsEnvs ? t(bm.clearEnvSessions) : t(m.sessionsClearAll)}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      {supportsEnvs ? (
        <div
          className="mt-3 border-t border-border pt-3"
          data-testid="browser-env-bar"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <div
                aria-label={t(bm.envTabListAria)}
                className="flex min-w-0 flex-wrap items-center gap-1.5"
                role="tablist"
              >
                {environments.map((env, idx) => {
                  const selected = env.id === activeEnv.id;
                  const label = env.isDefault ? t(bm.defaultEnvName) : env.name;
                  const style = getBrowserEnvColorStyle(
                    env.isDefault ? "neutral" : env.color,
                  );
                  return (
                    <button
                      aria-controls="browser-env-sites-panel"
                      aria-selected={selected}
                      className={cn(
                        "inline-flex min-h-7 max-w-40 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus",
                        selected
                          ? "border-border bg-app-surface-soft text-foreground shadow-xs"
                          : "border-border bg-background text-app-muted hover:bg-accent hover:text-foreground",
                      )}
                      data-testid={`browser-env-tab-${env.id}`}
                      id={`browser-env-tab-${env.id}`}
                      key={env.id}
                      onClick={() => {
                        setSelectedEnvId(env.id);
                        setConfirmClearAll(false);
                        setStatusNotice(null);
                      }}
                      onKeyDown={(event) => handleEnvTabKeyDown(event, idx)}
                      ref={(node) => {
                        envTabRefs.current[env.id] = node;
                      }}
                      role="tab"
                      style={selected ? style.badgeStyle : undefined}
                      tabIndex={selected ? 0 : -1}
                      type="button"
                    >
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full"
                        style={style.dotStyle}
                      />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
              <Button
                data-testid="browser-env-add-button"
                disabled={customEnvCount >= 16}
                onClick={() => {
                  setStatusNotice(null);
                  setEditingEnv("create");
                }}
                size="compact"
                tone="ghost"
              >
                <Icon icon={Add01Icon} size={13} />
                <span>{t(bm.newEnvironment)}</span>
              </Button>
            </div>
            {!activeEnv.isDefault ? (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  data-testid="browser-env-edit-button"
                  onClick={() => setEditingEnv(activeEnv)}
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={Edit02Icon} size={13} />
                  <span>{t(bm.editEnvironment)}</span>
                </Button>
                <Button
                  data-testid="browser-env-delete-button"
                  data-voice-risk="never"
                  onClick={() => setDeletingEnv(activeEnv)}
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={Delete02Icon} size={13} />
                  <span>{t(bm.deleteEnvironment)}</span>
                </Button>
              </div>
            ) : null}
          </div>
          <p
            className="mt-2 text-[11px] leading-4 text-app-muted"
            data-testid="browser-env-manage-hint"
          >
            {t(bm.envManageHint)}
          </p>
        </div>
      ) : null}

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
            {supportsEnvs
              ? t(bm.clearEnvConfirmTitle, { name: activeEnvLabel })
              : t(m.sessionsClearAllConfirmTitle)}
          </p>
          <div className="flex items-center gap-2">
            <Button
              data-voice-close=""
              disabled={clearingAll || signingOutDomain !== null}
              onClick={() => setConfirmClearAll(false)}
              size="compact"
              tone="ghost"
            >
              {t(m.sessionsClearAllCancel)}
            </Button>
            <Button
              data-voice-risk="never"
              disabled={clearingAll || signingOutDomain !== null}
              onClick={() => void handleClearAll()}
              size="compact"
              tone="danger"
            >
              {clearingAll
                ? t(m.sessionsClearingAll)
                : supportsEnvs
                  ? t(bm.clearEnvConfirm)
                  : t(m.sessionsClearAllConfirm)}
            </Button>
          </div>
        </div>
      ) : null}

      {statusNotice ? (
        <p
          className="mt-2.5 text-xs text-app-status-success-text"
          data-testid="browser-env-status-notice"
          role="status"
        >
          {statusNotice}
        </p>
      ) : null}

      {errorText ? (
        <p className="mt-2.5 text-xs text-app-danger" role="alert">
          {errorText}
        </p>
      ) : null}

      <div
        aria-labelledby={
          supportsEnvs ? `browser-env-tab-${activeEnv.id}` : undefined
        }
        id={supportsEnvs ? "browser-env-sites-panel" : undefined}
        role={supportsEnvs ? "tabpanel" : undefined}
      >
        {sites.length === 0 ? (
          <p className="mt-3 text-xs text-app-muted">
            {supportsEnvs
              ? t(bm.emptyInEnv, { name: activeEnvLabel })
              : t(m.sessionsEmpty)}
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-border rounded-lg border border-border">
            {sites.map((site) => {
              const signOutLabel =
                signingOutDomain === site.domain
                  ? t(m.sessionsSigningOutSite)
                  : t(m.sessionsSignOutSite);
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
                              className="size-1.5 shrink-0 rounded-full bg-app-success"
                            />
                            {t(m.sessionsActiveBadge)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  <Button
                    aria-label={`${signOutLabel}: ${site.domain}`}
                    data-voice-risk="never"
                    disabled={signingOutDomain !== null || clearingAll}
                    onClick={() => void handleSignOut(site.domain)}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={Logout03Icon} size={13} />
                    <span>{signOutLabel}</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {!compact ? <WatchPipPreferencesCard /> : null}

      {editingEnv ? (
        <BrowserEnvEditModal
          editing={editingEnv === "create" ? null : editingEnv}
          onClose={() => setEditingEnv(null)}
          onSubmit={handleSaveEnv}
        />
      ) : null}

      {deletingEnv ? (
        <BrowserEnvDeleteDialog
          environment={deletingEnv}
          onClose={() => setDeletingEnv(null)}
          onConfirm={handleDeleteEnv}
        />
      ) : null}

      {cookieImportOpen ? (
        <BrowserEnvCookieImportModal
          environment={activeEnv}
          onClose={() => setCookieImportOpen(false)}
          onImported={(nextSites, summary) => {
            if (nextSites) {
              setData(normalizeOpenKitchenProfileSites(nextSites));
            } else {
              void loadSites(selectedEnvId);
            }
            setStatusNotice(
              t(bm.pasteCookiesSuccess, {
                count: summary.count,
                domain: summary.domain,
                name: activeEnvLabel,
              }),
            );
          }}
        />
      ) : null}
    </section>
  );
}
