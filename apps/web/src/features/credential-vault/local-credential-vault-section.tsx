import {
  Add01Icon,
  Clock01Icon,
  Delete02Icon,
  Edit02Icon,
  Globe02Icon,
  Key01Icon,
  LockKeyIcon,
  Search01Icon,
  ShieldCheckIcon,
  UserIcon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { CredentialVaultEntryDialog } from "./credential-vault-entry-dialog";
import { credentialVaultMessages as m } from "./credential-vault.messages";
import {
  desktopCredentialVault,
  type CredentialVaultEntrySummary,
  type CredentialVaultKind,
  type CredentialVaultRevealedSecret,
  type CredentialVaultSaveInput,
  type CredentialVaultStatus,
  type DesktopCredentialVaultBridge,
} from "./desktop-bridge";
import { vaultErrorMessage } from "./vault-error";
import {
  bridgeInstanceKey,
  isBridgeActionRefused,
  isValidSavedVaultEntry,
  normalizeRevealedSecret,
  normalizeVaultEntries,
  normalizeVaultStatus,
  rawEntryAvailableFields,
  vaultBackendLabelMessage,
  vaultContactFieldLabel,
  vaultKindMessage,
} from "./vault-normalize";

const AUTO_HIDE_REVEALED_MS = 30_000;

export interface LocalCredentialVaultSectionProps {
  /** Optional injected bridge for unit tests. */
  readonly bridgeOverride?: DesktopCredentialVaultBridge | null;
  readonly highlight?: boolean;
}

function kindIcon(kind: string) {
  switch (kind) {
    case "login":
      return Key01Icon;
    case "totp":
      return Clock01Icon;
    case "contact":
      return UserIcon;
    default:
      return LockKeyIcon;
  }
}

export function LocalCredentialVaultSection({
  bridgeOverride,
  highlight = false,
}: LocalCredentialVaultSectionProps = {}) {
  const bridge =
    bridgeOverride !== undefined ? bridgeOverride : desktopCredentialVault();
  return (
    <LocalCredentialVaultSectionBody
      bridge={bridge}
      highlight={highlight}
      key={bridgeInstanceKey(bridge)}
    />
  );
}

function LocalCredentialVaultSectionBody({
  bridge,
  highlight,
}: {
  readonly bridge: DesktopCredentialVaultBridge | null | undefined;
  readonly highlight: boolean;
}) {
  const t = useT();
  const sectionRef = useRef<HTMLElement>(null);

  const [status, setStatus] = useState<CredentialVaultStatus | null>(null);
  const [entries, setEntries] = useState<
    readonly CredentialVaultEntrySummary[]
  >([]);
  const [loading, setLoading] = useState(Boolean(bridge));
  const [error, setError] = useState<Message<string> | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<CredentialVaultKind | "all">(
    "all",
  );
  const [revealed, setRevealed] = useState<
    Readonly<
      Record<
        string,
        {
          readonly secret: CredentialVaultRevealedSecret;
          readonly revealedAt: number;
        }
      >
    >
  >({});
  const [totpNowMs, setTotpNowMs] = useState(() => Date.now());
  const [revealingRef, setRevealingRef] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSessionId, setDialogSessionId] = useState(0);
  const [editingEntry, setEditingEntry] =
    useState<CredentialVaultEntrySummary | null>(null);
  const [editingSecret, setEditingSecret] =
    useState<CredentialVaultRevealedSecret | null>(null);

  const [confirmDeleteRef, setConfirmDeleteRef] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [mutating, setMutating] = useState(false);
  const mountedRef = useRef(true);
  const loadingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const dialogSessionRef = useRef(0);
  const editIntentRef = useRef(0);
  const revealEpochRef = useRef(0);
  const revealingIdsRef = useRef<Set<string>>(new Set());
  const openingEditRef = useRef<number | null>(null);
  const mutatingRef = useRef(false);

  const loadVault = useCallback(
    async (options?: { readonly force?: boolean }) => {
      if (!bridge || !mountedRef.current) {
        loadSeqRef.current += 1;
        loadingRef.current = false;
        setLoading(false);
        return;
      }
      if (loadingRef.current && !options?.force) return;
      loadingRef.current = true;
      const seq = loadSeqRef.current + 1;
      loadSeqRef.current = seq;
      setLoading(true);
      setError(null);
      try {
        const [st, list] = await Promise.all([bridge.status(), bridge.list()]);
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setStatus(normalizeVaultStatus(st));
        setEntries(normalizeVaultEntries(list));
      } catch (cause) {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setError(vaultErrorMessage(cause, m.loadError));
      } finally {
        if (loadSeqRef.current === seq) {
          loadingRef.current = false;
        }
        setLoading(loadingRef.current);
      }
    },
    [bridge],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadVault({ force: true });
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      loadingRef.current = false;
    };
  }, [loadVault]);

  useEffect(() => {
    if (highlight && sectionRef.current?.scrollIntoView) {
      sectionRef.current.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "start",
      });
    }
  }, [highlight]);

  // Auto-clear revealed secrets after 30s and on unmount.
  const revealedEntries = Object.values(revealed);
  const revealedCount = revealedEntries.length;
  useEffect(() => {
    if (revealedCount === 0) return;
    const timer = window.setTimeout(() => {
      setRevealed({});
    }, AUTO_HIDE_REVEALED_MS);
    return () => window.clearTimeout(timer);
  }, [revealedCount]);

  // Tick live TOTP remaining-seconds countdown every second while any TOTP
  // secret is revealed, and clean up interval on hide / unmount.
  const hasRevealedTotpCountdown = revealedEntries.some(
    (item) =>
      item.secret.kind === "totp" &&
      typeof item.secret.totp_remaining_seconds === "number",
  );
  useEffect(() => {
    if (!hasRevealedTotpCountdown) return;
    setTotpNowMs(Date.now());
    const interval = window.setInterval(() => {
      setTotpNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [hasRevealedTotpCountdown]);

  useEffect(() => {
    return () => {
      setRevealed({});
      setEditingSecret(null);
    };
  }, []);

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (kindFilter !== "all" && entry.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.vault_ref.toLowerCase().includes(q) ||
        entry.domains.some((d) => d.toLowerCase().includes(q)) ||
        (entry.tags?.some((tag) => tag.toLowerCase().includes(q)) ?? false)
      );
    });
  }, [entries, kindFilter, searchQuery]);

  async function handleToggleReveal(entry: CredentialVaultEntrySummary) {
    const vaultRef = entry.vault_ref;
    if (!bridge || revealingIdsRef.current.has(vaultRef)) return;
    if (revealed[vaultRef]) {
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[vaultRef];
        return next;
      });
      return;
    }
    revealingIdsRef.current.add(vaultRef);
    const revealEpoch = revealEpochRef.current;
    setRevealingRef(vaultRef);
    setError(null);
    try {
      const rawSecret: unknown = await bridge.reveal(vaultRef);
      if (!mountedRef.current || revealEpochRef.current !== revealEpoch) return;
      const secret = normalizeRevealedSecret(rawSecret, {
        vaultRef,
        kind: entry.kind,
        availableFields: rawEntryAvailableFields(entry),
      });
      if (secret) {
        const revealedAt = Date.now();
        setTotpNowMs(revealedAt);
        setRevealed((prev) => ({
          ...prev,
          [vaultRef]: { secret, revealedAt },
        }));
      } else {
        setError(vaultErrorMessage(rawSecret, m.actionError));
      }
    } catch (cause) {
      if (mountedRef.current && revealEpochRef.current === revealEpoch) {
        setError(vaultErrorMessage(cause));
      }
    } finally {
      revealingIdsRef.current.delete(vaultRef);
      if (mountedRef.current) {
        setRevealingRef((current) => (current === vaultRef ? null : current));
      }
    }
  }

  async function handleOpenEdit(entry: CredentialVaultEntrySummary) {
    if (!bridge || openingEditRef.current !== null || mutatingRef.current) {
      return;
    }
    const intent = editIntentRef.current + 1;
    editIntentRef.current = intent;
    openingEditRef.current = intent;
    setError(null);
    try {
      const rawSecret: unknown = await bridge.reveal(entry.vault_ref);
      if (
        !mountedRef.current ||
        editIntentRef.current !== intent ||
        mutatingRef.current
      ) {
        return;
      }
      const secret = normalizeRevealedSecret(rawSecret, {
        vaultRef: entry.vault_ref,
        kind: entry.kind,
        availableFields: rawEntryAvailableFields(entry),
        requireDeclaredFields: true,
      });
      if (!secret) {
        setError(vaultErrorMessage(rawSecret, m.actionError));
        return;
      }
      setEditingSecret(secret);
      setEditingEntry(entry);
      dialogSessionRef.current += 1;
      setDialogSessionId(dialogSessionRef.current);
      setDialogOpen(true);
    } catch (cause) {
      if (mountedRef.current && editIntentRef.current === intent) {
        setError(vaultErrorMessage(cause));
      }
    } finally {
      if (openingEditRef.current === intent) {
        openingEditRef.current = null;
      }
    }
  }

  async function handleSaveEntry(input: CredentialVaultSaveInput) {
    if (!bridge) throw new Error(t(m.serviceUnavailable));
    let saved: CredentialVaultEntrySummary;
    try {
      const candidate: unknown = await bridge.save(input);
      if (!isValidSavedVaultEntry(candidate)) {
        throw new Error(
          t(vaultErrorMessage(candidate, uxr.vaultSaveFailedFallback)),
        );
      }
      saved = candidate;
    } catch (cause) {
      throw new Error(
        t(vaultErrorMessage(cause, uxr.vaultSaveFailedFallback)),
        { cause },
      );
    }
    if (!mountedRef.current) return saved;
    const savedRef = saved.vault_ref;
    setRevealed((prev) => {
      if (!prev[savedRef]) return prev;
      const next = { ...prev };
      delete next[savedRef];
      return next;
    });
    await loadVault({ force: true });
    return saved;
  }

  function invalidatePendingEdits(targetVaultRef?: string) {
    editIntentRef.current += 1;
    openingEditRef.current = null;
    revealEpochRef.current += 1;
    const shouldClose =
      dialogOpen &&
      editingEntry !== null &&
      (targetVaultRef === undefined ||
        editingEntry.vault_ref === targetVaultRef);
    if (shouldClose) {
      dialogSessionRef.current += 1;
      setDialogOpen(false);
      setEditingEntry(null);
      setEditingSecret(null);
    }
  }

  async function handleDelete(vaultRef: string) {
    if (!bridge || mutatingRef.current || mutating) return;
    mutatingRef.current = true;
    invalidatePendingEdits(vaultRef);
    setMutating(true);
    setError(null);
    try {
      const result: unknown = await bridge.delete(vaultRef);
      if (!mountedRef.current) return;
      if (isBridgeActionRefused(result)) {
        setError(vaultErrorMessage(result, m.actionError));
        return;
      }
      invalidatePendingEdits(vaultRef);
      setConfirmDeleteRef(null);
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[vaultRef];
        return next;
      });
      await loadVault({ force: true });
    } catch (cause) {
      if (mountedRef.current) {
        setError(vaultErrorMessage(cause));
      }
    } finally {
      mutatingRef.current = false;
      if (mountedRef.current) {
        setMutating(false);
      }
    }
  }

  async function handleClearAll() {
    if (!bridge || mutatingRef.current || mutating) return;
    mutatingRef.current = true;
    invalidatePendingEdits();
    setMutating(true);
    setError(null);
    try {
      const result: unknown = await bridge.clearAll();
      if (!mountedRef.current) return;
      if (isBridgeActionRefused(result)) {
        setError(vaultErrorMessage(result, m.actionError));
        return;
      }
      invalidatePendingEdits();
      setConfirmClearAll(false);
      setRevealed({});
      await loadVault({ force: true });
    } catch (cause) {
      if (mountedRef.current) {
        setError(vaultErrorMessage(cause));
      }
    } finally {
      mutatingRef.current = false;
      if (mountedRef.current) {
        setMutating(false);
      }
    }
  }

  return (
    <section
      aria-labelledby="local-credential-vault-heading"
      className={cn(
        "flex flex-col gap-4 rounded-2xl border border-border bg-card p-5",
        highlight && "ring-2 ring-primary/40",
      )}
      data-local-credential-vault="true"
      id="credential-vault"
      ref={sectionRef}
    >
      <div
        className={cn(
          "flex flex-col gap-3",
          "sm:flex-row sm:items-start sm:justify-between",
        )}
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Icon className="text-app-ink" icon={LockKeyIcon} size={18} />
            <h2
              className="text-base font-medium text-foreground"
              id="local-credential-vault-heading"
            >
              {t(m.sectionTitle)}
            </h2>
            <StatusPill tone="success">
              <Icon icon={ShieldCheckIcon} size={12} />
              <span>{t(m.badgeZeroPlaintext)}</span>
            </StatusPill>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(m.sectionSubtitle)}
          </p>
        </div>

        {bridge ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              data-voice-risk="never"
              onClick={() => {
                editIntentRef.current += 1;
                openingEditRef.current = null;
                setEditingEntry(null);
                setEditingSecret(null);
                dialogSessionRef.current += 1;
                setDialogSessionId(dialogSessionRef.current);
                setDialogOpen(true);
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={Add01Icon} size={14} />
              {t(m.addEntry)}
            </Button>
            {entries.length > 0 ? (
              <Button
                data-voice-risk="never"
                disabled={mutating}
                onClick={() => setConfirmClearAll(true)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={Delete02Icon} size={14} />
                {t(m.clearAll)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!bridge ? (
        <div
          className="rounded-xl border border-border/80 bg-muted/30 px-4 py-3.5 text-xs text-muted-foreground"
          data-credential-vault-desktop-only="true"
        >
          <p className="font-medium text-foreground">{t(m.desktopOnlyTitle)}</p>
          <p className="mt-1 leading-relaxed">{t(m.desktopOnlyDescription)}</p>
        </div>
      ) : (
        <>
          {status ? (
            <div
              className={cn(
                "flex flex-wrap items-center gap-2",
                "text-xs text-muted-foreground",
              )}
            >
              <StatusPill
                tone={
                  status.storageBackend === "unavailable" ? "danger" : "neutral"
                }
              >
                <span>
                  {t(vaultBackendLabelMessage(status.storageBackend))}
                </span>
              </StatusPill>
              <span className="tabular-nums">
                {t(m.entryCount, { count: entries.length })}
              </span>
              {status.degradedReason ? (
                <span className="text-destructive">
                  {t(vaultErrorMessage(status.degradedReason, m.degraded))}
                </span>
              ) : null}
            </div>
          ) : null}

          {error ? (
            <div className="flex items-center justify-between gap-2">
              <FormFeedback tone="danger">{t(error)}</FormFeedback>
              <Button
                disabled={loading}
                onClick={() => void loadVault()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.retryAction)}
              </Button>
            </div>
          ) : null}

          {confirmClearAll ? (
            <div
              className="flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/5 p-3.5"
              data-credential-vault-clear-confirm="true"
              role="alert"
            >
              <div className="text-xs">
                <p className="font-medium text-destructive">
                  {t(m.clearAllConfirmTitle)}
                </p>
                <p className="mt-0.5 text-muted-foreground">
                  {t(m.clearAllConfirmBody, { count: entries.length })}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  data-voice-risk="never"
                  loading={mutating}
                  onClick={() => void handleClearAll()}
                  size="compact"
                  tone="danger"
                  type="button"
                >
                  {t(m.clearAllConfirmAction)}
                </Button>
                <Button
                  disabled={mutating}
                  onClick={() => setConfirmClearAll(false)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.cancelAction)}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Icon
                className={cn(
                  "pointer-events-none absolute top-1/2 left-3",
                  "-translate-y-1/2 text-muted-foreground",
                )}
                icon={Search01Icon}
                size={14}
              />
              <input
                aria-label={t(m.searchPlaceholder)}
                className="h-9 w-full rounded-lg border border-border bg-background pr-3 pl-8 text-xs text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t(m.searchPlaceholder)}
                type="search"
                value={searchQuery}
              />
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ["all", m.filterAll],
                  ["login", m.filterLogin],
                  ["totp", m.filterTotp],
                  ["contact", m.filterContact],
                ] as const
              ).map(([filterKey, labelMsg]) => (
                <button
                  aria-pressed={kindFilter === filterKey}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    kindFilter === filterKey
                      ? "bg-app-hover text-app-ink"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                  key={filterKey}
                  onClick={() => setKindFilter(filterKey)}
                  type="button"
                >
                  {t(labelMsg)}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              {t(m.loading)}
            </p>
          ) : entries.length === 0 ? (
            <div
              className="rounded-xl border border-dashed border-border px-4 py-6 text-center"
              data-credential-vault-empty="true"
            >
              <p className="text-sm font-medium text-foreground">
                {t(m.emptyTitle)}
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                {t(m.emptyDescription)}
              </p>
            </div>
          ) : filteredEntries.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {t(m.emptyFiltered)}
            </p>
          ) : (
            <ul
              className="flex flex-col gap-2.5"
              data-credential-vault-list="true"
            >
              {filteredEntries.map((entry) => {
                const revealedRecord = revealed[entry.vault_ref];
                const secret = revealedRecord?.secret;
                const isRevealed = Boolean(secret);
                const isConfirmingDelete = confirmDeleteRef === entry.vault_ref;
                const entryTitle = compactAriaTarget(entry.title);
                const liveTotpRemaining =
                  secret?.kind === "totp" &&
                  typeof secret.totp_remaining_seconds === "number" &&
                  revealedRecord
                    ? Math.max(
                        0,
                        Math.ceil(
                          secret.totp_remaining_seconds -
                            Math.max(0, totpNowMs - revealedRecord.revealedAt) /
                              1000,
                        ),
                      )
                    : null;

                return (
                  <li
                    className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-background p-3.5"
                    data-vault-ref={entry.vault_ref}
                    key={entry.vault_ref}
                  >
                    <div
                      className={cn(
                        "flex flex-col gap-2",
                        "sm:flex-row sm:items-start sm:justify-between",
                      )}
                    >
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Icon
                            className="shrink-0 text-muted-foreground"
                            icon={kindIcon(entry.kind)}
                            size={15}
                          />
                          <span className="min-w-0 truncate text-sm font-medium text-foreground">
                            {entry.title}
                          </span>
                          <code className="min-w-0 max-w-full rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                            {entry.vault_ref}
                          </code>
                          <StatusPill tone="neutral">
                            <span>{t(vaultKindMessage(entry.kind))}</span>
                          </StatusPill>
                          {entry.kind === "contact" ? (
                            <StatusPill
                              tone={
                                entry.allow_agent_read ? "warning" : "success"
                              }
                            >
                              <span>
                                {t(
                                  entry.allow_agent_read
                                    ? m.agentReadAllowed
                                    : m.agentReadFillOnly,
                                )}
                              </span>
                            </StatusPill>
                          ) : null}
                        </div>

                        <div
                          className={cn(
                            "flex flex-wrap items-center gap-1.5",
                            "text-[11px] text-muted-foreground",
                          )}
                        >
                          <Icon icon={Globe02Icon} size={12} />
                          <span className="sr-only">{t(m.domainsLabel)}:</span>
                          {entry.domains.map((domain) => (
                            <span
                              className="min-w-0 max-w-full rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]"
                              key={domain}
                            >
                              {domain}
                            </span>
                          ))}
                          {entry.tags?.map((tag) => (
                            <span
                              className="min-w-0 max-w-full rounded-full bg-primary/10 px-2 py-0.5 text-[11px] text-primary [overflow-wrap:anywhere]"
                              key={tag}
                            >
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          aria-label={
                            entryTitle
                              ? t(
                                  isRevealed
                                    ? a11y.hideCredentialTarget
                                    : a11y.revealCredentialTarget,
                                  { title: entryTitle },
                                )
                              : t(isRevealed ? m.hideAction : m.revealAction)
                          }
                          aria-pressed={isRevealed}
                          data-voice-risk="never"
                          loading={revealingRef === entry.vault_ref}
                          onClick={() => void handleToggleReveal(entry)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon
                            icon={isRevealed ? ViewOffIcon : ViewIcon}
                            size={13}
                          />
                          {isRevealed ? t(m.hideAction) : t(m.revealAction)}
                        </Button>
                        <Button
                          aria-label={
                            entryTitle
                              ? t(a11y.editCredentialTarget, {
                                  title: entryTitle,
                                })
                              : t(m.editAction)
                          }
                          data-voice-risk="never"
                          onClick={() => void handleOpenEdit(entry)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={Edit02Icon} size={13} />
                          {t(m.editAction)}
                        </Button>
                        {isConfirmingDelete ? (
                          <>
                            <Button
                              aria-label={
                                entryTitle
                                  ? t(a11y.confirmDeleteCredentialTarget, {
                                      title: entryTitle,
                                    })
                                  : t(m.deleteConfirmAction)
                              }
                              data-voice-risk="never"
                              loading={mutating}
                              onClick={() => void handleDelete(entry.vault_ref)}
                              size="compact"
                              tone="danger"
                              type="button"
                            >
                              {t(m.deleteConfirmAction)}
                            </Button>
                            <Button
                              aria-label={
                                entryTitle
                                  ? t(uxa.actionOnTarget, {
                                      action: t(m.cancelAction),
                                      target: entryTitle,
                                    })
                                  : undefined
                              }
                              disabled={mutating}
                              onClick={() => setConfirmDeleteRef(null)}
                              size="compact"
                              tone="ghost"
                              type="button"
                            >
                              {t(m.cancelAction)}
                            </Button>
                          </>
                        ) : (
                          <Button
                            aria-label={
                              entryTitle
                                ? t(a11y.deleteCredentialTarget, {
                                    title: entryTitle,
                                  })
                                : t(m.deleteAction)
                            }
                            data-voice-risk="never"
                            onClick={() => setConfirmDeleteRef(entry.vault_ref)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            <Icon icon={Delete02Icon} size={13} />
                            {t(m.deleteAction)}
                          </Button>
                        )}
                      </div>
                    </div>

                    {secret ? (
                      <div
                        className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs"
                        data-credential-vault-revealed={entry.vault_ref}
                      >
                        <p className="text-[11px] font-medium text-muted-foreground">
                          {t(m.revealedNotice)}
                        </p>
                        {secret.kind === "login" ? (
                          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                            {secret.username ? (
                              <>
                                <dt className="text-muted-foreground">
                                  {t(m.fieldUsername)}
                                </dt>
                                <dd className="min-w-0 font-mono text-foreground select-all [overflow-wrap:anywhere]">
                                  {secret.username}
                                </dd>
                              </>
                            ) : null}
                            {secret.password ? (
                              <>
                                <dt className="text-muted-foreground">
                                  {t(m.fieldPassword)}
                                </dt>
                                <dd className="min-w-0 font-mono text-foreground select-all [overflow-wrap:anywhere]">
                                  {secret.password}
                                </dd>
                              </>
                            ) : null}
                          </dl>
                        ) : null}
                        {secret.kind === "totp" ? (
                          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                            {secret.totp_code ? (
                              <>
                                <dt className="text-muted-foreground">
                                  {t(m.fieldTotpCode)}
                                </dt>
                                <dd className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-sm font-semibold tracking-wider text-foreground">
                                  <span>{secret.totp_code}</span>
                                  {liveTotpRemaining !== null ? (
                                    <span
                                      className="text-[11px] font-normal tabular-nums text-muted-foreground"
                                      data-testid={`vault-totp-countdown-${entry.vault_ref}`}
                                    >
                                      {t(m.fieldTotpCountdown, {
                                        seconds: liveTotpRemaining,
                                      })}
                                    </span>
                                  ) : null}
                                </dd>
                              </>
                            ) : null}
                            {secret.totp_secret ? (
                              <>
                                <dt className="text-muted-foreground">
                                  {t(m.fieldTotpSecret)}
                                </dt>
                                <dd className="min-w-0 font-mono text-foreground select-all [overflow-wrap:anywhere]">
                                  {secret.totp_secret}
                                </dd>
                              </>
                            ) : null}
                          </dl>
                        ) : null}
                        {secret.kind === "contact" &&
                        secret.contact_fields &&
                        typeof secret.contact_fields === "object" ? (
                          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                            {Object.entries(secret.contact_fields).map(
                              ([k, v]) => (
                                <div className="contents" key={k}>
                                  <dt className="text-muted-foreground">
                                    {vaultContactFieldLabel(k, t)}
                                  </dt>
                                  <dd className="min-w-0 text-foreground select-all [overflow-wrap:anywhere]">
                                    {v}
                                  </dd>
                                </div>
                              ),
                            )}
                          </dl>
                        ) : null}
                        {secret.notes ? (
                          <p className="mt-1 min-w-0 border-t border-border/60 pt-1 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                            {t(m.fieldNotes)}: {secret.notes}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      {dialogOpen ? (
        <CredentialVaultEntryDialog
          editingEntry={editingEntry}
          initialContactFields={editingSecret?.contact_fields}
          initialNotes={editingSecret?.notes}
          initialUsername={editingSecret?.username}
          key={dialogSessionId}
          onClose={() => {
            if (dialogSessionRef.current !== dialogSessionId) return;
            dialogSessionRef.current += 1;
            editIntentRef.current += 1;
            openingEditRef.current = null;
            setDialogOpen(false);
            setEditingEntry(null);
            setEditingSecret(null);
          }}
          onSave={handleSaveEntry}
        />
      ) : null}
    </section>
  );
}
