import {
  Add01Icon,
  Alert02Icon,
  BookOpen01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Folder01Icon,
  LinkSquare01Icon,
  LockIcon,
  PencilEdit01Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { computeMeshMessages } from "@/features/local-computer/compute-mesh.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { writeClipboardText } from "@/lib/clipboard";
import { dateTimeFormat } from "@/lib/date-format";

import {
  filterLocalVaultStatuses,
  finiteNonNegativeInt,
  listMountedLocalVaults,
  reindexMountedLocalVault,
  updateMountedLocalVaultAccess,
  useVaultInterfaceMode,
} from "./api";
import { desktopLocalVaults } from "./desktop-bridge";
import { formatActionError } from "./local-vault-error";
import { LocalVaultSearchBox } from "./local-vault-search-box";
import { localVaultsMessages as m } from "./local-vaults.messages";
import {
  buildLingerAskDeepLink,
  buildLingerVaultDeepLink,
  vaultStatusBadgeClass,
  type LocalVaultAccessMode,
  type LocalVaultStatus,
} from "./types";

export const localVaultsQueryKey = (tenantId: string, computerId?: string) =>
  ["local-vaults", tenantId, computerId ?? "desktop"] as const;

function indexInstant(value: string | undefined) {
  if (typeof value !== "string") return null;
  const date =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    )?.[1];
  if (!date) return null;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return null;
  // Date silently rolls impossible days into the next month.
  return new Date(date).toISOString().startsWith(date) ? instant : null;
}

export interface LocalVaultsPanelProps {
  readonly tenantId: string;
  readonly computerId?: string;
  readonly highlightedVaultId?: string;
  readonly agentRef?: string;
  readonly attachedVaultIds?: ReadonlySet<string>;
  readonly onToggleAttach?: (
    vault: LocalVaultStatus,
    attach: boolean,
  ) => Promise<void>;
  readonly showSearchBox?: boolean;
  readonly compact?: boolean;
}

export function LocalVaultsPanel(props: LocalVaultsPanelProps) {
  return (
    <LocalVaultsPanelBody
      key={`${props.tenantId}:${props.computerId ?? "desktop"}`}
      {...props}
    />
  );
}

function LocalVaultsPanelBody({
  tenantId,
  computerId,
  highlightedVaultId,
  agentRef,
  attachedVaultIds,
  onToggleAttach,
  showSearchBox = true,
  compact = false,
}: LocalVaultsPanelProps) {
  const { language, t } = useTranslation();
  const indexFormat = useMemo(
    () =>
      dateTimeFormat(
        {
          year: "numeric",
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          timeZoneName: "shortOffset",
        },
        formatLocale(language),
      ),
    [language],
  );
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useVaultInterfaceMode();
  const isExpert = !interfaceMode?.simple;
  const desktop = desktopLocalVaults();

  const [mounting, setMounting] = useState(false);
  const [busyVaultId, setBusyVaultId] = useState<string | null>(null);
  const mountingRef = useRef(false);
  const busyVaultIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingVaultId, setEditingVaultId] = useState<string | null>(null);
  const [draftAccessMode, setDraftAccessMode] =
    useState<LocalVaultAccessMode>("read_only");
  const [draftInboxSubpath, setDraftInboxSubpath] = useState("Inbox/LingerX");
  const [confirmUnmountVault, setConfirmUnmountVault] =
    useState<LocalVaultStatus | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const vaultsQuery = useQuery({
    queryKey: localVaultsQueryKey(tenantId, computerId),
    queryFn: ({ signal }) =>
      listMountedLocalVaults({
        client: client.api,
        tenantId,
        computerId,
        signal,
      }),
  });

  const vaults = filterLocalVaultStatuses(vaultsQuery.data?.items);
  const isVaultsReady =
    !vaultsQuery.isPending &&
    !vaultsQuery.isError &&
    vaultsQuery.data?.online === true &&
    vaultsQuery.data?.supported !== false;

  const refreshVaults = async (
    targetTenantId: string,
    targetComputerId?: string,
  ) => {
    await queryClient.invalidateQueries({
      queryKey: localVaultsQueryKey(targetTenantId, targetComputerId),
    });
  };

  const handleMount = async () => {
    if (!desktop || mountingRef.current) return;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    mountingRef.current = true;
    setMounting(true);
    setActionError(null);
    try {
      const mounted = await desktop.pickAndMount({ accessMode: "read_only" });
      if (mounted) {
        await refreshVaults(capturedTenantId, capturedComputerId);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(formatActionError(error, t));
    } finally {
      mountingRef.current = false;
      if (mountedRef.current) {
        setMounting(false);
      }
    }
  };

  const handleReindex = async (vaultId: string) => {
    if (busyVaultIdsRef.current.has(vaultId)) return;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    busyVaultIdsRef.current.add(vaultId);
    setBusyVaultId(vaultId);
    setActionError(null);
    try {
      await reindexMountedLocalVault({
        client: client.api,
        tenantId: capturedTenantId,
        computerId: capturedComputerId,
        vaultId,
        full: false,
      });
      await refreshVaults(capturedTenantId, capturedComputerId);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(formatActionError(error, t));
    } finally {
      busyVaultIdsRef.current.delete(vaultId);
      if (mountedRef.current) {
        setBusyVaultId((current) => (current === vaultId ? null : current));
      }
    }
  };

  const handleUnmount = async (vaultId: string) => {
    if (!desktop || busyVaultIdsRef.current.has(vaultId)) return;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    busyVaultIdsRef.current.add(vaultId);
    setBusyVaultId(vaultId);
    setActionError(null);
    try {
      const res: unknown = await desktop.unmount(vaultId);
      if (
        !res ||
        typeof res !== "object" ||
        Array.isArray(res) ||
        !(res as { readonly ok?: unknown }).ok
      ) {
        if (!mountedRef.current) return;
        setActionError(formatActionError(res, t, t(m.unmountFailed)));
      } else {
        await queryClient.invalidateQueries({ queryKey: ["vault-impact"] });
        if (mountedRef.current) {
          setConfirmUnmountVault((current) =>
            current?.vault_id === vaultId ? null : current,
          );
        }
        await refreshVaults(capturedTenantId, capturedComputerId);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(formatActionError(error, t));
    } finally {
      busyVaultIdsRef.current.delete(vaultId);
      if (mountedRef.current) {
        setBusyVaultId((current) => (current === vaultId ? null : current));
      }
    }
  };

  const handleSaveAccess = async (vaultId: string) => {
    if (busyVaultIdsRef.current.has(vaultId)) return;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    busyVaultIdsRef.current.add(vaultId);
    setBusyVaultId(vaultId);
    setActionError(null);
    try {
      await updateMountedLocalVaultAccess({
        client: client.api,
        tenantId: capturedTenantId,
        computerId: capturedComputerId,
        vaultId,
        accessMode: draftAccessMode,
        writableSubpath:
          draftAccessMode === "append_inbox" &&
          typeof draftInboxSubpath === "string"
            ? draftInboxSubpath.trim()
            : "",
      });
      if (mountedRef.current) {
        setEditingVaultId(null);
      }
      await refreshVaults(capturedTenantId, capturedComputerId);
    } catch (error) {
      if (!mountedRef.current) return;
      setActionError(formatActionError(error, t));
    } finally {
      busyVaultIdsRef.current.delete(vaultId);
      if (mountedRef.current) {
        setBusyVaultId((current) => (current === vaultId ? null : current));
      }
    }
  };

  return (
    <div className="min-w-0 space-y-4" data-local-vaults-panel="true">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {desktop ? (
          <Button
            data-local-vault-mount-btn="true"
            disabled={mounting}
            onClick={() => void handleMount()}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={Add01Icon} size={14} />
            <span>{mounting ? t(m.mountingVault) : t(m.mountVaultButton)}</span>
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t(m.mountDesktopHint)}
          </p>
        )}
        <Button
          loading={vaultsQuery.isFetching}
          onClick={() => void vaultsQuery.refetch({ cancelRefetch: false })}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={RefreshIcon} size={14} />
          <span>{t(computeMeshMessages.refresh)}</span>
        </Button>
      </div>

      {actionError ? (
        <div
          className="rounded-lg border border-destructive/30 bg-card px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          {actionError}
        </div>
      ) : null}

      {vaultsQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(commonMessages.loading)}
          className="space-y-2.5 rounded-xl border border-border bg-card p-4"
          data-local-vaults-loading="true"
          role="status"
        >
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : vaultsQuery.isError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-card px-4 py-4 text-xs text-destructive"
          data-local-vaults-error="true"
          role="alert"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={16} />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">{t(m.loadFailedTitle)}</p>
              <p className="break-words text-xs text-muted-foreground">
                {formatActionError(
                  vaultsQuery.error,
                  t,
                  t(m.loadFailedDescription),
                )}
              </p>
            </div>
          </div>
          <Button
            loading={vaultsQuery.isFetching}
            onClick={() => void vaultsQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(commonMessages.retry)}</span>
          </Button>
        </div>
      ) : vaultsQuery.data?.online !== true ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-4 text-xs"
          data-local-vaults-offline="true"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0 text-muted-foreground"
              icon={Alert02Icon}
              size={16}
            />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.offlineTitle)}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.offlineDescription)}
              </p>
            </div>
          </div>
          <Button
            loading={vaultsQuery.isFetching}
            onClick={() => void vaultsQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(commonMessages.retry)}</span>
          </Button>
        </div>
      ) : vaultsQuery.data?.supported === false ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-4 text-xs"
          data-local-vaults-unsupported="true"
          role="status"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0 text-muted-foreground"
              icon={Alert02Icon}
              size={16}
            />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.unsupportedTitle)}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.unsupportedDescription)}
              </p>
            </div>
          </div>
          <Button
            loading={vaultsQuery.isFetching}
            onClick={() => void vaultsQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(commonMessages.retry)}</span>
          </Button>
        </div>
      ) : vaults.length === 0 ? (
        <div
          className="rounded-xl border border-dashed border-border bg-card px-5 py-7 text-center"
          data-local-vaults-empty="true"
        >
          <div className="mx-auto mb-2 flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Icon icon={BookOpen01Icon} size={18} />
          </div>
          <h3 className="text-sm font-medium text-foreground">
            {t(m.emptyTitle)}
          </h3>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
            {t(m.emptyDescription)}
          </p>
        </div>
      ) : (
        <div className="space-y-3" data-local-vault-cards="true">
          {vaults.map((vault) => {
            const vaultName = vault.label || vault.vault_name || vault.vault_id;
            const isHighlighted = highlightedVaultId === vault.vault_id;
            const indexedAt = indexInstant(vault.indexed_at);
            const isBusy = busyVaultId === vault.vault_id;
            const isAttached = attachedVaultIds?.has(vault.vault_id) ?? false;
            const deepLinkUri = agentRef
              ? buildLingerAskDeepLink({
                  agent: agentRef,
                  vault: vault.vault_id,
                })
              : buildLingerVaultDeepLink(vault.vault_id);

            const statusLabel =
              vault.status === "ready"
                ? t(m.statusReady)
                : vault.status === "indexing"
                  ? t(m.statusIndexing)
                  : vault.status === "missing"
                    ? t(m.statusMissing)
                    : t(m.statusError);

            return (
              <article
                aria-label={vaultName}
                className={`min-w-0 rounded-xl border bg-card p-3.5 ${
                  isHighlighted ? "border-primary" : "border-border"
                }`}
                data-local-vault-card={vault.vault_id}
                key={vault.vault_id}
              >
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="min-w-0 grow basis-88 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground">
                        <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-primary">
                          <Icon
                            icon={
                              vault.is_obsidian_vault
                                ? BookOpen01Icon
                                : Folder01Icon
                            }
                            size={14}
                          />
                        </span>
                        <span className="text-balance wrap-anywhere">
                          {vaultName}
                        </span>
                      </h3>
                      <span
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-foreground"
                        data-vault-kind-badge={
                          vault.is_obsidian_vault ? "obsidian" : "markdown"
                        }
                      >
                        {vault.is_obsidian_vault
                          ? t(m.obsidianBadge)
                          : t(m.markdownBadge)}
                      </span>
                      <span
                        className={vaultStatusBadgeClass(
                          vault.access_mode === "append_inbox",
                        )}
                        data-vault-access-badge={vault.access_mode}
                      >
                        <Icon
                          className="shrink-0"
                          icon={
                            vault.access_mode === "append_inbox"
                              ? PencilEdit01Icon
                              : LockIcon
                          }
                          size={11}
                        />
                        <span
                          className={
                            vault.access_mode === "append_inbox"
                              ? "wrap-anywhere"
                              : "whitespace-nowrap"
                          }
                        >
                          {vault.access_mode === "append_inbox"
                            ? t(m.appendInboxBadge, {
                                subpath:
                                  typeof vault.writable_subpath === "string" &&
                                  vault.writable_subpath.trim().length > 0
                                    ? vault.writable_subpath
                                    : "Inbox",
                              })
                            : t(m.readOnlyBadge)}
                        </span>
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] whitespace-nowrap text-muted-foreground">
                        <Icon icon={CheckmarkCircle02Icon} size={11} />
                        <span>{statusLabel}</span>
                      </span>
                    </div>

                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                      <span>
                        {t(m.noteCountLabel, {
                          count: finiteNonNegativeInt(vault.note_count),
                        })}
                      </span>
                      <span>
                        {t(m.wikilinkCountLabel, {
                          count: finiteNonNegativeInt(vault.link_count),
                        })}
                      </span>
                      <span>
                        {t(m.tagCountLabel, {
                          count: finiteNonNegativeInt(vault.tag_count),
                        })}
                      </span>
                      {indexedAt ? (
                        <time
                          className="max-w-full flex-none text-balance whitespace-normal"
                          dateTime={indexedAt.toISOString()}
                        >
                          {t(m.lastIndexed, {
                            time: indexFormat.format(indexedAt),
                          })}
                        </time>
                      ) : null}
                      {isExpert ? (
                        <span className="font-mono text-[11px] wrap-anywhere whitespace-normal opacity-80">
                          {vault.vault_id}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                    {onToggleAttach ? (
                      <Button
                        aria-label={t(
                          isAttached
                            ? a11y.detachVaultTarget
                            : a11y.attachVaultTarget,
                          { name: vaultName },
                        )}
                        data-vault-attach-toggle={vault.vault_id}
                        disabled={isBusy}
                        onClick={() => {
                          if (busyVaultIdsRef.current.has(vault.vault_id)) {
                            return;
                          }
                          busyVaultIdsRef.current.add(vault.vault_id);
                          setBusyVaultId(vault.vault_id);
                          void onToggleAttach(vault, !isAttached)
                            .catch((error: unknown) => {
                              if (!mountedRef.current) return;
                              setActionError(formatActionError(error, t));
                            })
                            .finally(() => {
                              busyVaultIdsRef.current.delete(vault.vault_id);
                              if (mountedRef.current) {
                                setBusyVaultId((current) =>
                                  current === vault.vault_id ? null : current,
                                );
                              }
                            });
                        }}
                        size="compact"
                        tone={isAttached ? "subtle" : "primary"}
                        type="button"
                      >
                        <span>
                          {isAttached
                            ? t(m.helperDetachButton)
                            : t(m.helperAttachButton)}
                        </span>
                      </Button>
                    ) : null}
                    <Button
                      aria-label={t(a11y.copyVaultLinkTarget, {
                        name: vaultName,
                      })}
                      className="h-8 px-2.5 text-xs"
                      data-vault-copy-deeplink={vault.vault_id}
                      onClick={() => {
                        void writeClipboardText(deepLinkUri).then(() => {
                          if (!mountedRef.current) return;
                          setCopiedId(vault.vault_id);
                          if (copiedTimerRef.current !== null) {
                            clearTimeout(copiedTimerRef.current);
                          }
                          copiedTimerRef.current = setTimeout(() => {
                            copiedTimerRef.current = null;
                            if (!mountedRef.current) return;
                            setCopiedId(null);
                          }, 1600);
                        });
                      }}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon
                        icon={
                          copiedId === vault.vault_id
                            ? Tick02Icon
                            : LinkSquare01Icon
                        }
                        size={13}
                      />
                      <span>
                        {copiedId === vault.vault_id
                          ? t(m.copiedLinkButton)
                          : t(m.copyLinkButton)}
                      </span>
                    </Button>
                    <Button
                      aria-label={t(a11y.reindexVaultTarget, {
                        name: vaultName,
                      })}
                      className="h-8 px-2.5 text-xs"
                      data-vault-reindex={vault.vault_id}
                      disabled={isBusy}
                      onClick={() => void handleReindex(vault.vault_id)}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                      <span>
                        {isBusy ? t(m.reindexingButton) : t(m.reindexButton)}
                      </span>
                    </Button>
                    {isExpert ? (
                      <Button
                        aria-expanded={editingVaultId === vault.vault_id}
                        aria-label={t(a11y.editVaultAccessTarget, {
                          name: vaultName,
                        })}
                        className="h-8 px-2.5 text-xs"
                        onClick={() => {
                          if (editingVaultId === vault.vault_id) {
                            setEditingVaultId(null);
                          } else {
                            setEditingVaultId(vault.vault_id);
                            setDraftAccessMode(vault.access_mode);
                            setDraftInboxSubpath(
                              typeof vault.writable_subpath === "string" &&
                                vault.writable_subpath.trim().length > 0
                                ? vault.writable_subpath
                                : "Inbox/LingerX",
                            );
                          }
                        }}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={PencilEdit01Icon} size={13} />
                        <span>{t(m.accessPolicyTitle)}</span>
                      </Button>
                    ) : null}
                    {desktop && !onToggleAttach ? (
                      <Button
                        aria-label={t(a11y.unmountVaultTarget, {
                          name: vaultName,
                        })}
                        className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive"
                        data-vault-unmount={vault.vault_id}
                        data-voice-risk="never"
                        disabled={isBusy}
                        onClick={() => setConfirmUnmountVault(vault)}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={13} />
                      </Button>
                    ) : null}
                  </div>
                </div>

                {editingVaultId === vault.vault_id ? (
                  <div className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted p-3 text-xs">
                    <div className="flex flex-wrap gap-3">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          checked={draftAccessMode === "read_only"}
                          name={`access-${vault.vault_id}`}
                          onChange={() => setDraftAccessMode("read_only")}
                          type="radio"
                        />
                        <span>{t(m.accessReadOnlyOption)}</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          checked={draftAccessMode === "append_inbox"}
                          name={`access-${vault.vault_id}`}
                          onChange={() => setDraftAccessMode("append_inbox")}
                          type="radio"
                        />
                        <span>{t(m.accessAppendInboxOption)}</span>
                      </label>
                    </div>
                    {draftAccessMode === "append_inbox" ? (
                      <div className="flex flex-col gap-1 sm:max-w-sm">
                        <label
                          className="text-[11px] font-medium text-muted-foreground"
                          htmlFor={`inbox-${vault.vault_id}`}
                        >
                          {t(m.inboxSubpathLabel)}
                        </label>
                        <input
                          className="h-8 rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground"
                          id={`inbox-${vault.vault_id}`}
                          onChange={(event) =>
                            setDraftInboxSubpath(event.target.value)
                          }
                          placeholder={t(m.inboxSubpathPlaceholder)}
                          type="text"
                          value={draftInboxSubpath}
                        />
                      </div>
                    ) : null}
                    <div className="flex items-center gap-2">
                      <Button
                        data-voice-risk="never"
                        disabled={isBusy}
                        onClick={() => void handleSaveAccess(vault.vault_id)}
                        size="compact"
                        tone="primary"
                        type="button"
                      >
                        {t(m.saveAccessButton)}
                      </Button>
                      <Button
                        className="h-8 px-2.5 text-xs"
                        data-voice-close="true"
                        onClick={() => setEditingVaultId(null)}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        {t(commonMessages.cancel)}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}

      {showSearchBox && isVaultsReady && vaults.length > 0 ? (
        <LocalVaultSearchBox
          compact={compact}
          computerId={computerId}
          tenantId={tenantId}
          vaults={vaults}
        />
      ) : null}

      {confirmUnmountVault ? (
        <ModalDialog
          closeOnBackdrop={busyVaultId !== confirmUnmountVault.vault_id}
          description={t(m.unmountConfirmDescription)}
          footer={
            <>
              <Button
                disabled={busyVaultId === confirmUnmountVault.vault_id}
                onClick={() => setConfirmUnmountVault(null)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-local-vault-unmount-confirm="true"
                data-voice-risk="never"
                loading={busyVaultId === confirmUnmountVault.vault_id}
                onClick={() => void handleUnmount(confirmUnmountVault.vault_id)}
                size="compact"
                tone="danger"
                type="button"
              >
                {t(m.unmountConfirmAction)}
              </Button>
            </>
          }
          onClose={() => {
            if (busyVaultId !== confirmUnmountVault.vault_id) {
              setConfirmUnmountVault(null);
            }
          }}
          size="sm"
          title={t(m.unmountConfirmTitle, {
            name: confirmUnmountVault.label || confirmUnmountVault.vault_name,
          })}
        >
          {actionError ? (
            <p className="px-5 py-3 text-xs text-destructive" role="alert">
              {actionError}
            </p>
          ) : null}
        </ModalDialog>
      ) : null}
    </div>
  );
}
