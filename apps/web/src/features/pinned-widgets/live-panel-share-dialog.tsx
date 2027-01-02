import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Globe02Icon,
  LinkSquare02Icon,
  LockIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useAirgap } from "@/features/airgap/airgap-context";
import { downloadLocalGardenBundle } from "@/features/companion/companion-garden-export";
import { companionGardenUrlMessages as urlM } from "@/features/companion/companion-garden-url.messages";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { wikiGardenShareMessages as shareM } from "@/features/wiki/wiki-share-url.messages";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { formatDateTime } from "@/lib/date-format";
import {
  isRejectedUrlInput,
  sanitizeCompanionPublicUrl,
} from "@/lib/garden-payload-guards";
import { safeString } from "@/lib/payload-records";

import {
  LIVE_PANEL_DANGER_ALERT_CLASS,
  LIVE_PANEL_DIALOG_INPUT_CLASS,
} from "./live-panel-styles";
import {
  buildSharedLivePanelUrl,
  createLivePanelShare,
  livePanelSharesQueryKey,
  livePanelSharesQueryOptions,
  revokeLivePanelShare,
  sanitizeSharedLivePanelUrl,
  type CompanionSecretBlockedResponse,
  type LivePanelShare,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";
import type { PinnedWidget } from "./pinned-widgets-api";

export interface LivePanelShareDialogProps {
  readonly onClose: () => void;
  readonly open: boolean;
  readonly tenantId: string;
  readonly widget: PinnedWidget;
}

export function LivePanelShareDialog(props: LivePanelShareDialogProps) {
  if (!props.open) return null;
  return (
    <LivePanelShareDialogContent
      key={`${props.tenantId}\0${props.widget.id}`}
      {...props}
    />
  );
}

function LivePanelShareDialogContent({
  onClose,
  open,
  tenantId,
  widget,
}: LivePanelShareDialogProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const airgap = useAirgap();
  const liveToggleId = useId();
  const companionToggleId = useId();

  const scopeKey = `${tenantId}\0${widget.id}`;
  const activeScopeRef = useRef(scopeKey);
  const scopeSeqRef = useRef(0);
  const publishSeqRef = useRef(0);
  const revokeSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const [title, setTitle] = useState(() => safeString(widget.title));
  const [description, setDescription] = useState(() =>
    safeString(widget.panel_spec?.subtitle),
  );
  const [allowTeamLiveRefresh, setAllowTeamLiveRefresh] = useState(true);
  const [publishToCompanion, setPublishToCompanion] = useState(false);
  const [busy, setBusy] = useState<"create" | "bundle" | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const publishPendingRef = useRef(false);
  const revokePendingRef = useRef(false);
  const [freshShare, setFreshShare] = useState<LivePanelShare | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [secretBlocked, setSecretBlocked] =
    useState<CompanionSecretBlockedResponse | null>(null);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
    scopeSeqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      publishPendingRef.current = false;
      revokePendingRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [scopeKey]);

  const sharesQuery = useQuery({
    ...livePanelSharesQueryOptions(client, tenantId, widget.id),
    enabled: open,
  });

  async function handlePublish(localOnly: boolean) {
    if (publishPendingRef.current || busy) return;
    const reqScope = scopeKey;
    const reqScopeSeq = scopeSeqRef.current;
    const reqPublishSeq = ++publishSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== reqScopeSeq ||
      publishSeqRef.current !== reqPublishSeq;
    const targetTenantId = tenantId;
    const targetWidgetId = widget.id;
    publishPendingRef.current = true;
    setBusy(localOnly ? "bundle" : "create");
    setErrorMessage(null);
    setStatusMessage(null);
    setSecretBlocked(null);

    try {
      const outcome = await createLivePanelShare(
        client,
        targetTenantId,
        targetWidgetId,
        {
          title: title.trim() || safeString(widget.title),
          description: description.trim() || undefined,
          allow_team_live_refresh: allowTeamLiveRefresh,
          publish_to_companion:
            localOnly || (publishToCompanion && !airgap.enabled),
          local_only: localOnly,
        },
      );

      if (outcome.blocked) {
        if (isStale()) return;
        setSecretBlocked(outcome.response);
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: livePanelSharesQueryKey(targetTenantId, targetWidgetId),
      });

      if (isStale()) return;

      setFreshShare(outcome.data.share);

      if (localOnly && outcome.data.companion_files?.length) {
        const downloaded = await downloadLocalGardenBundle({
          slug: outcome.data.share.companion_slug || targetWidgetId,
          title: outcome.data.share.title,
          local_only: true,
          public_url:
            sanitizeCompanionPublicUrl(
              outcome.data.share.companion_public_url,
            ) ?? "",
          page_count: 1,
          bundle_sha256: outcome.data.companion_files[0]?.sha256 || "",
          csp_policy:
            "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          published_at: outcome.data.share.created_at,
          files: outcome.data.companion_files,
        });
        if (isStale()) return;
        if (downloaded.fileCount > 0) {
          setStatusMessage(
            t(m.shareBundleDownloaded, { count: downloaded.fileCount }),
          );
        }
      }
    } catch (error) {
      if (isStale()) return;
      if (
        error instanceof TeamHubError &&
        error.code === "COMPANION_AIR_GAPPED"
      ) {
        setErrorMessage(t(m.errorAirgapBlocked));
      } else {
        setErrorMessage(t(m.errorGeneric));
      }
    } finally {
      if (!isStale()) {
        publishPendingRef.current = false;
        setBusy(null);
      }
    }
  }

  async function handleRevoke(shareId: string) {
    if (revokePendingRef.current || revokingId) return;
    const reqScope = scopeKey;
    const reqScopeSeq = scopeSeqRef.current;
    const reqRevokeSeq = ++revokeSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== reqScopeSeq ||
      revokeSeqRef.current !== reqRevokeSeq;
    const targetTenantId = tenantId;
    const targetWidgetId = widget.id;
    revokePendingRef.current = true;
    setRevokingId(shareId);
    setErrorMessage(null);
    try {
      await revokeLivePanelShare(
        client,
        targetTenantId,
        targetWidgetId,
        shareId,
      );
      await queryClient.invalidateQueries({
        queryKey: livePanelSharesQueryKey(targetTenantId, targetWidgetId),
      });
      if (isStale()) return;
      setFreshShare((current) => (current?.id === shareId ? null : current));
    } catch {
      if (isStale()) return;
      setErrorMessage(t(m.errorGeneric));
    } finally {
      if (!isStale()) {
        revokePendingRef.current = false;
        setRevokingId(null);
      }
    }
  }

  async function copyUrl(id: string, url: string) {
    const safeUrl = sanitizeSharedLivePanelUrl(url);
    if (!safeUrl) return;
    const reqScope = scopeKey;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(safeUrl);
      if (activeScopeRef.current !== reqScope) return;
      setErrorMessage(null);
      setCopiedId(id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (activeScopeRef.current !== reqScope) return;
        setCopiedId((current) => (current === id ? null : current));
      }, 2000);
    } catch {
      if (activeScopeRef.current !== reqScope) return;
      setErrorMessage(t(uxr.copyFailed));
    }
  }

  const shares = Array.isArray(sharesQuery.data?.items)
    ? sharesQuery.data.items.filter(
        (share): share is LivePanelShare =>
          Boolean(share) && typeof share === "object",
      )
    : [];
  const freshUrl = freshShare ? buildSharedLivePanelUrl(freshShare) : "";
  const hasRejectedShareUrl = freshShare
    ? isRejectedUrlInput(freshShare.share_url, freshUrl || null) ||
      (!freshUrl && isRejectedUrlInput(freshShare.share_token, null))
    : false;
  const freshCompanionUrl = freshShare
    ? sanitizeCompanionPublicUrl(freshShare.companion_public_url)
    : null;
  const hasRejectedCompanionUrl = freshShare
    ? isRejectedUrlInput(freshShare.companion_public_url, freshCompanionUrl)
    : false;

  return (
    <ModalDialog
      description={t(m.shareDialogDescription)}
      footer={
        <>
          <Button
            data-voice-close
            disabled={busy !== null}
            onClick={onClose}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(commonMessages.close)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={busy !== null}
            onClick={() => void handlePublish(true)}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.shareLocalOnlyBundle)}
          </Button>
          <Button
            data-testid="live-panel-share-submit"
            data-voice-risk="never"
            disabled={busy !== null}
            onClick={() => void handlePublish(false)}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={Globe02Icon} size={13} />
            {busy === "create" ? t(m.shareCreating) : t(m.shareCreateButton)}
          </Button>
        </>
      }
      onClose={onClose}
      open={open}
      size="lg"
      title={t(m.shareDialogTitle)}
    >
      <div className="space-y-4 px-5 py-4 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-foreground">
              {t(m.shareTitleLabel)}
            </span>
            <input
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
              type="text"
              value={title}
            />
          </label>
          <label className="block space-y-1">
            <span className="font-medium text-foreground">
              {t(m.shareDescLabel)}
            </span>
            <input
              className={LIVE_PANEL_DIALOG_INPUT_CLASS}
              maxLength={240}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t(m.shareDescPlaceholder)}
              type="text"
              value={description}
            />
          </label>
        </div>

        <div className="space-y-2.5 rounded-xl border border-border bg-app-surface-soft/70 p-3">
          <div className="flex items-start gap-2">
            <input
              checked={allowTeamLiveRefresh}
              className="mt-0.5 size-4 cursor-pointer accent-primary"
              id={liveToggleId}
              onChange={(event) =>
                setAllowTeamLiveRefresh(event.target.checked)
              }
              type="checkbox"
            />
            <label
              className="min-w-0 flex-1 cursor-pointer"
              htmlFor={liveToggleId}
            >
              <span className="block font-medium text-foreground">
                {t(m.shareAllowTeamLive)}
              </span>
              <span className="block text-[11px] text-muted-foreground">
                {t(m.shareAllowTeamLiveHint)}
              </span>
            </label>
          </div>

          <div className="flex items-start gap-2">
            <input
              checked={publishToCompanion && !airgap.enabled}
              className="mt-0.5 size-4 cursor-pointer accent-primary"
              disabled={airgap.enabled}
              id={companionToggleId}
              onChange={(event) => setPublishToCompanion(event.target.checked)}
              type="checkbox"
            />
            <label
              className="min-w-0 flex-1 cursor-pointer"
              htmlFor={companionToggleId}
            >
              <span
                className={
                  airgap.enabled
                    ? "block font-medium text-muted-foreground"
                    : "block font-medium text-foreground"
                }
              >
                {t(m.sharePublishCompanion)}
              </span>
              {airgap.enabled ? (
                <span
                  className="mt-0.5 block text-[11px] text-(--app-status-warning-text)"
                  data-testid="live-panel-share-airgap-notice"
                >
                  {t(m.sharePublishCompanionAirgap)}
                </span>
              ) : null}
            </label>
          </div>
        </div>

        {secretBlocked ? (
          <div
            className="space-y-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-(--app-status-danger-text)"
            data-testid="live-panel-share-secret-blocked"
            role="alert"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <Icon icon={Shield01Icon} size={14} />
              <span>{t(m.shareSecretBlockedTitle)}</span>
            </div>
            <p className="text-[11px]">{t(m.shareSecretBlockedBody)}</p>
            {secretBlocked.findings.length > 0 ? (
              <ul className="space-y-1 text-[11px]">
                {secretBlocked.findings.map((finding, idx) => (
                  <li className="font-mono" key={`${finding.rule}-${idx}`}>
                    {finding.rule} ({finding.masked_location})
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {errorMessage ? (
          <p className={LIVE_PANEL_DANGER_ALERT_CLASS} role="alert">
            {errorMessage}
          </p>
        ) : null}

        {statusMessage ? (
          <p
            className="rounded-lg border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
            role="status"
          >
            {statusMessage}
          </p>
        ) : null}

        {freshShare &&
        (freshUrl ||
          hasRejectedShareUrl ||
          freshCompanionUrl ||
          hasRejectedCompanionUrl) ? (
          <div
            className="space-y-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) p-3 text-(--app-status-success-text)"
            data-testid="live-panel-fresh-share-link"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{freshShare.title}</span>
            </div>
            {freshUrl ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-md bg-background/80 px-2 py-1 font-mono text-[11px] text-foreground">
                  {freshUrl}
                </code>
                <Button
                  onClick={() => void copyUrl(freshShare.id, freshUrl)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={Copy01Icon} size={12} />
                  {copiedId === freshShare.id
                    ? t(m.shareCopied)
                    : t(m.shareCopyLink)}
                </Button>
                <a
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-app-hover"
                  href={freshUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <Icon icon={LinkSquare02Icon} size={12} />
                  {t(m.shareOpenLink)}
                </a>
              </div>
            ) : hasRejectedShareUrl ? (
              <p
                className={LIVE_PANEL_DANGER_ALERT_CLASS}
                data-testid="live-panel-unsafe-share-url-notice"
                role="alert"
              >
                {t(shareM.unsafeSharePathNotice)}
              </p>
            ) : null}
            {freshCompanionUrl ? (
              <div className="flex items-center gap-2 text-[11px]">
                <a
                  className="inline-flex items-center gap-1 underline"
                  href={freshCompanionUrl}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <Icon icon={Globe02Icon} size={12} />
                  {t(m.shareOpenCompanion)}: {freshCompanionUrl}
                </a>
              </div>
            ) : hasRejectedCompanionUrl ? (
              <p
                className={LIVE_PANEL_DANGER_ALERT_CLASS}
                data-testid="live-panel-unsafe-companion-url-notice"
                role="alert"
              >
                {t(urlM.unsafePublicUrlNotice)}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-2 border-t border-border pt-3">
          <h3 className="font-semibold text-foreground">
            {t(m.shareActiveHeading)}
          </h3>
          {sharesQuery.isError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              data-testid="live-panel-shares-load-error"
              role="alert"
            >
              <span>{t(uxr.livePanelSharesLoadFailed)}</span>
              <Button
                loading={sharesQuery.isFetching}
                onClick={() => void sharesQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(uxr.retryAction)}
              </Button>
            </div>
          ) : shares.length === 0 ? (
            <p className="text-muted-foreground">{t(m.shareNoActive)}</p>
          ) : (
            <ul className="space-y-2">
              {shares.map((share) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
                  key={share.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {share.title}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                        <Icon
                          icon={
                            share.allow_team_live_refresh
                              ? Globe02Icon
                              : LockIcon
                          }
                          size={10}
                        />
                        {t(
                          share.allow_team_live_refresh
                            ? m.shareTeamLiveEnabled
                            : m.shareSnapshotOnly,
                        )}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {formatDateTime(share.created_at, undefined, locale)}
                    </p>
                  </div>
                  <Button
                    aria-label={
                      compactAriaTarget(share.title)
                        ? t(uxa.revokePanelShareTarget, {
                            title: compactAriaTarget(share.title),
                          })
                        : undefined
                    }
                    data-voice-risk="never"
                    disabled={revokingId === share.id}
                    onClick={() => void handleRevoke(share.id)}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    <Icon icon={Delete02Icon} size={12} />
                    {revokingId === share.id
                      ? t(m.shareRevoking)
                      : t(m.shareRevoke)}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </ModalDialog>
  );
}
