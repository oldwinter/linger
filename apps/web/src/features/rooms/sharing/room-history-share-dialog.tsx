import { formatDateTime } from "@/lib/date-format";
import { writeClipboardText } from "@/lib/clipboard";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Clock01Icon,
  Comment01Icon,
  Copy01Icon,
  Link04Icon,
  LinkSquare02Icon,
  SecurityCheckIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Spinner } from "@/components/ui/spinner";
import { Icon } from "@/components/ui/icon";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { roomSettingsMessages as m } from "../room-settings.messages";
import type { ExcerptScope } from "./offline-excerpt-source";
import { excerptMessages } from "./offline-excerpt.messages";

const OfflineExcerptDialog = lazy(() => import("./offline-excerpt-dialog"));

export function RoomHistoryShareDialog({
  excerptScope,
  roomId,
  canCreate = true,
  onClose,
}: {
  excerptScope?: ExcerptScope;
  roomId: string;
  canCreate?: boolean;
  onClose: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const queryClient = useQueryClient();
  const [offline, setOffline] = useState(false);
  const queryKey = ["room-history-shares", roomId];
  const history = useQuery({
    queryKey,
    queryFn: () => client.roomHistory.list(roomId),
  });
  const [link, setLink] = useState("");
  const [snapshotLinks, setSnapshotLinks] = useState<Record<string, string>>(
    {},
  );
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy(value: string) {
    try {
      await writeClipboardText(value);
      setCopied(true);
      setCopyError(false);
    } catch {
      setCopied(false);
      setCopyError(true);
    }
  }
  const createPendingRef = useRef(false);
  const revokePendingRef = useRef(false);
  const issueLinkPendingRef = useRef(false);

  const create = useMutation({
    mutationFn: () => client.roomHistory.create(roomId),
    onSuccess: async (share) => {
      const value = shareUrl(share.token);
      if (!value) return;
      setLink(value);
      // Remember it against its snapshot too: issuing a link replaces the
      // stored token, so reusing this one keeps the shared address stable.
      setSnapshotLinks((current) => ({ ...current, [share.id]: value }));
      await copy(value);
      await queryClient.invalidateQueries({ queryKey });
    },
    onSettled: () => {
      createPendingRef.current = false;
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => client.roomHistory.revoke(roomId, id),
    onSuccess: () => {
      setConfirmingRevokeId(null);
      return queryClient.invalidateQueries({ queryKey });
    },
    onSettled: () => {
      revokePendingRef.current = false;
    },
  });
  // Opening a snapshot whose token this session already holds must not issue a
  // new one; the server keeps a single token per snapshot, so reissuing would
  // break the link that was already copied.
  const [pendingOpen, setPendingOpen] = useState<Window | null>(null);
  const issueLink = useMutation({
    mutationFn: (shareId: string) => client.roomHistory.link(roomId, shareId),
    onSuccess: (share) => {
      const value = shareUrl(share.token);
      if (!value) return;
      setSnapshotLinks((current) => ({ ...current, [share.id]: value }));
      openShare(value, pendingOpen);
      setPendingOpen(null);
    },
    onError: () => {
      pendingOpen?.close();
      setPendingOpen(null);
    },
    onSettled: () => {
      issueLinkPendingRef.current = false;
    },
  });
  const shareItems = Array.isArray(history.data?.items)
    ? history.data.items.filter(
        (entry): entry is NonNullable<typeof entry> =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const activeError = create.error ?? revoke.error ?? issueLink.error;
  const activeErrorMessage = activeError
    ? revoke.error &&
      revoke.error instanceof TeamHubError &&
      revoke.error.status === 409
      ? t(m.shareAlreadyRevoked)
      : t(m.shareActionFailed)
    : null;
  if (offline && excerptScope && canCreate) {
    return (
      <Suspense
        fallback={
          <ModalDialog
            size="md"
            title={t(commonMessages.loading)}
            onClose={onClose}
          >
            <Spinner size={16} />
          </ModalDialog>
        }
      >
        <OfflineExcerptDialog
          scope={excerptScope}
          onBack={() => setOffline(false)}
          onClose={onClose}
        />
      </Suspense>
    );
  }
  return (
    <ModalDialog
      onClose={() => {
        if (!create.isPending && !revoke.isPending) onClose();
      }}
      size="md"
      title={t(m.shareConversation)}
    >
      <div className="px-5 py-4">
        <div className="rounded-xl border border-app-border bg-app-surface-soft p-4">
          <div className="flex items-start gap-3">
            <Icon
              icon={SecurityCheckIcon}
              className="mt-0.5 shrink-0 text-app-info"
            />
            <p className="text-sm leading-6 text-app-body">
              {t(m.shareNotice)}
            </p>
          </div>
        </div>
        {link ? (
          <div className="mt-4 rounded-xl border border-app-info/30 bg-app-info/5 p-4">
            <div className="mb-2 flex items-center justify-between gap-3">
              <label
                className="text-xs font-medium uppercase tracking-[0.06em] text-app-info"
                htmlFor="room-share-link"
              >
                {t(m.conversationLink)}
              </label>
              {copied ? (
                <span
                  className="flex items-center gap-1 text-xs text-app-info"
                  role="status"
                >
                  <Icon icon={Tick02Icon} size={14} />{" "}
                  {t(commonMessages.copied)}
                </span>
              ) : null}
            </div>
            <div className="flex gap-2">
              <input
                id="room-share-link"
                className="h-9 min-w-0 flex-1 rounded-md border border-input bg-card px-3 text-sm outline-none transition-colors hover:border-border-hover focus:border-foreground focus:ring-2 focus:ring-ring"
                readOnly
                value={link}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                aria-label={t(m.copyConversationLink)}
                size="compactIcon"
                tone="secondary"
                onClick={() => void copy(link)}
              >
                <Icon icon={Copy01Icon} />
              </Button>
            </div>
            {copyError ? (
              <p role="status" className="mt-2 text-xs text-app-muted">
                {t(m.selectToCopy)}
              </p>
            ) : null}
          </div>
        ) : (
          <Button
            className="mt-4 w-full"
            data-voice-risk="never"
            tone="primary"
            disabled={create.isPending || !canCreate}
            onClick={() => {
              if (!canCreate || createPendingRef.current || create.isPending) {
                return;
              }
              createPendingRef.current = true;
              create.mutate();
            }}
          >
            {create.isPending ? (
              <Spinner size={16} />
            ) : (
              <Icon icon={Link04Icon} />
            )}
            {t(create.isPending ? m.creatingSnapshot : m.createShareLink)}
          </Button>
        )}
        {excerptScope && canCreate ? (
          <Button
            className="mt-2 w-full"
            disabled={
              create.isPending || revoke.isPending || issueLink.isPending
            }
            onClick={() => setOffline(true)}
          >
            <Icon icon={SecurityCheckIcon} />
            {t(excerptMessages.open)}
          </Button>
        ) : null}
        {activeErrorMessage ? (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-app-danger/30 bg-app-danger/5 px-3 py-2 text-sm text-app-danger"
          >
            {activeErrorMessage}
          </p>
        ) : null}
        <section className="mt-7 pt-5">
          <div>
            <h3 className="text-sm font-semibold text-app-ink">
              {t(m.sharedSnapshots)}
              <span className="ml-1.5 text-xs font-normal text-app-muted">
                {shareItems.length}
              </span>
            </h3>
            <p className="mt-1 text-xs leading-5 text-app-muted">
              {t(m.sharedSnapshotsHint)}
            </p>
          </div>
          {history.isPending ? (
            <div
              aria-label={t(m.loadingSnapshots)}
              className="mt-4 flex items-center gap-2 rounded-lg border border-dashed border-muted-foreground/30 px-3 py-4 text-sm text-app-muted"
              role="status"
            >
              <Spinner size={16} className="text-app-info" />
              {t(m.loadingSnapshots)}
            </div>
          ) : null}
          {history.error ? (
            <div
              role="alert"
              className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-app-danger/30 bg-app-danger/5 px-3 py-2 text-sm text-app-danger"
            >
              <span>{t(m.snapshotsLoadFailed)}</span>
              <Button
                loading={history.isFetching}
                onClick={() => void history.refetch()}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : null}
          <ul className="mt-4 max-h-72 space-y-2 overflow-y-auto">
            {shareItems.map((item) => {
              const createdAt = formatDateTime(
                item.created_at,
                undefined,
                formatLocale(),
              );
              const isConfirming = confirmingRevokeId === item.id;
              const isRevokingRow =
                revoke.isPending && revoke.variables === item.id;
              const isIssuingRow =
                issueLink.isPending && issueLink.variables === item.id;
              return (
                <li
                  key={item.id}
                  className="rounded-lg border border-app-border bg-card p-3 text-sm transition-colors hover:bg-accent/50"
                >
                  <div className="flex items-start justify-between gap-3">
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-app-ink">
                        <Icon
                          icon={Clock01Icon}
                          size={14}
                          className="text-app-muted"
                        />
                        {createdAt}
                      </span>
                      <small className="mt-1 flex items-center gap-1.5 text-xs text-app-muted">
                        <Icon icon={Comment01Icon} size={14} />
                        {t(m.messageCount, { count: item.message_count })}
                      </small>
                      {!item.revoked ? (
                        <Button
                          aria-label={t(m.openSharedLinkFrom, {
                            date: createdAt,
                          })}
                          className="mt-2 self-start"
                          disabled={issueLink.isPending}
                          loading={isIssuingRow}
                          size="compactIcon"
                          title={t(m.openSharedLink)}
                          tone="ghost"
                          onClick={() => {
                            const known = snapshotLinks[item.id];
                            if (known) {
                              openShare(known);
                              return;
                            }
                            if (
                              issueLinkPendingRef.current ||
                              issueLink.isPending
                            ) {
                              return;
                            }
                            issueLinkPendingRef.current = true;
                            // Reserve the tab inside the click so the browser does
                            // not treat the post-request open as a popup.
                            setPendingOpen(reserveShareTab());
                            issueLink.mutate(item.id);
                          }}
                        >
                          <Icon icon={LinkSquare02Icon} size={14} />
                        </Button>
                      ) : null}
                    </span>
                    {item.revoked ? (
                      <span className="rounded-sm bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {t(m.revoked)}
                      </span>
                    ) : isConfirming ? null : (
                      <Button
                        aria-label={
                          compactAriaTarget(createdAt)
                            ? t(uxa.revokeSnapshotTarget, {
                                date: compactAriaTarget(createdAt),
                              })
                            : undefined
                        }
                        data-voice-risk="never"
                        disabled={revoke.isPending}
                        loading={isRevokingRow}
                        onClick={() => setConfirmingRevokeId(item.id)}
                        size="compact"
                        tone="danger"
                      >
                        {t(m.revoke)}
                      </Button>
                    )}
                  </div>
                  {!item.revoked && isConfirming ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-app-danger/30 bg-app-danger/5 px-2.5 py-2">
                      <p className="text-xs text-app-danger">
                        {t(m.revokeWarning)}
                      </p>
                      <div className="flex items-center gap-1.5">
                        <Button
                          aria-label={
                            compactAriaTarget(createdAt)
                              ? t(uxa.cancelRevokeSnapshotTarget, {
                                  date: compactAriaTarget(createdAt),
                                })
                              : undefined
                          }
                          data-voice-close=""
                          disabled={revoke.isPending}
                          onClick={() => setConfirmingRevokeId(null)}
                          size="compact"
                          tone="ghost"
                        >
                          {t(commonMessages.cancel)}
                        </Button>
                        <Button
                          aria-label={
                            compactAriaTarget(createdAt)
                              ? t(uxa.confirmRevokeSnapshotTarget, {
                                  date: compactAriaTarget(createdAt),
                                })
                              : undefined
                          }
                          data-voice-risk="never"
                          disabled={revoke.isPending && !isRevokingRow}
                          loading={isRevokingRow}
                          onClick={() => {
                            if (revokePendingRef.current || revoke.isPending) {
                              return;
                            }
                            revokePendingRef.current = true;
                            revoke.mutate(item.id);
                          }}
                          size="compact"
                          tone="danger"
                        >
                          {t(m.confirmRevoke)}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </ModalDialog>
  );
}

/** Reserved inside the click so issuing a token first is not blocked. */
function reserveShareTab() {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return tab;
}

function openShare(value: string, reserved?: Window | null) {
  if (reserved && !reserved.closed) {
    reserved.location.replace(value);
    return;
  }
  window.open(value, "_blank", "noopener,noreferrer");
}

function shareUrl(token?: string | null) {
  if (!token) return undefined;
  const value = new URL("/shared-room-history", window.location.origin);
  value.hash = token;
  return value.toString();
}
