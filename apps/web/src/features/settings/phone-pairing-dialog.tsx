import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { safeString } from "@/lib/payload-records";

import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";

import {
  approvePairedPhone,
  type PairedPhone,
  pairedPhonesQueryOptions,
  pairedPhonesQueryKey,
  phonePairingCodeQueryOptions,
  PhonePairingPayloadError,
  relayNodesQueryOptions,
  removePairedPhone,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { phonesCompanionUxMessages as ux } from "./phones-companion-ux.messages";
import { QrCodeGraphic } from "./qr-code-graphic";

// The phone gives no sign to this page when it pairs; only the list shows it.
const pairedPollMs = 2_000;
const qrSizePx = 260;

const TAILSCALE_IPV4_RE =
  /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/u;

function isTailscaleUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    return (
      TAILSCALE_IPV4_RE.test(host) ||
      host.startsWith("fd7a:115c:a1e0:") ||
      host.endsWith(".ts.net")
    );
  } catch {
    return false;
  }
}

/**
 * Shows a one-time pairing code as a QR code. When a phone that was not in
 * `knownPhoneIds` pairs, it waits in the list as pending with a confirmation
 * code; the Human compares it with the phone and approves it here, which is
 * what makes the phone usable. The dialog then reports the phone and closes.
 */
export function PhonePairingDialog({
  knownPhoneIds,
  onClose,
  onPaired,
}: {
  knownPhoneIds: readonly string[];
  onClose: () => void;
  onPaired: (phone: PairedPhone) => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [attempt, setAttempt] = useState(0);
  const [known] = useState(() => new Set(knownPhoneIds));
  const code = useQuery(phonePairingCodeQueryOptions(client, attempt));
  const relayNodes = useQuery(relayNodesQueryOptions(client));
  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    refetchInterval: pairedPollMs,
  });
  const hasTailscale =
    (Array.isArray(relayNodes.data?.tailscale_addresses) &&
      relayNodes.data.tailscale_addresses.length > 0) ||
    (Array.isArray(code.data?.lan_urls) &&
      code.data.lan_urls.some((url) => isTailscaleUrl(url)));
  const hasVirtualLan =
    (Array.isArray(relayNodes.data?.vpn_addresses) &&
      relayNodes.data.vpn_addresses.length > 0) ||
    (Array.isArray(code.data?.vpn_urls) && code.data.vpn_urls.length > 0);
  const phoneItems = Array.isArray(phones.data?.items) ? phones.data.items : [];
  const newPhone = phoneItems.find((phone) => !known.has(phone.id));
  const reportPaired = useEffectEvent((phone: PairedPhone) => onPaired(phone));
  useEffect(() => {
    if (newPhone?.status === "approved") reportPaired(newPhone);
  }, [newPhone]);

  const now = useNow(code.data?.expires_at);
  const expiresAtMs =
    typeof code.data?.expires_at === "string" &&
    code.data.expires_at.trim().length > 0
      ? Date.parse(code.data.expires_at)
      : Number.NaN;
  const hasValidExpiry = Number.isFinite(expiresAtMs);
  const remainingSeconds =
    code.data && hasValidExpiry
      ? Math.max(0, Math.ceil((expiresAtMs - now) / 1_000))
      : 0;
  const expired =
    Boolean(code.data) && (!hasValidExpiry || remainingSeconds === 0);
  const [copiedUri, setCopiedUri] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const pairingUri = code.data?.pairing_uri ?? "";
  const computerName = safeString(code.data?.computer_name).trim();

  useEffect(() => {
    setCopiedUri(false);
    setCopyError(false);
  }, [pairingUri]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPairingUri = async () => {
    if (!pairingUri) return;
    setCopyError(false);
    try {
      await writeClipboardText(pairingUri);
      setCopiedUri(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedUri(false);
      }, 2_000);
    } catch {
      setCopiedUri(false);
      setCopyError(true);
    }
  };

  const newCode = () => setAttempt((value) => value + 1);

  if (newPhone?.status === "pending") {
    return (
      <ModalDialog
        closeOnBackdrop={false}
        onClose={onClose}
        size="sm"
        title={t(m.confirmTitle)}
      >
        <PhoneApproval
          key={newPhone.id}
          onRejected={newCode}
          phone={newPhone}
        />
      </ModalDialog>
    );
  }

  return (
    <ModalDialog
      closeOnBackdrop
      onClose={onClose}
      size="sm"
      title={t(m.pairPhone)}
    >
      <div className="flex flex-col items-center gap-3 px-5 pt-1 pb-5 text-sm">
        {code.isPending ? (
          <p
            aria-label={t(m.creatingCode)}
            className="grid aspect-square w-full max-w-[260px] place-items-center text-muted-foreground"
            role="status"
          >
            <Spinner size={20} />
          </p>
        ) : code.isError || !code.data ? (
          <div className="flex w-full flex-col items-start gap-3">
            <FormFeedback tone="danger">
              {pairingErrorText(code.error, t)}
            </FormFeedback>
            {code.error && isMobileUnavailable(code.error) ? null : (
              <Button onClick={newCode}>{t(m.newCode)}</Button>
            )}
          </div>
        ) : !code.data.relay_url &&
          (!Array.isArray(code.data.lan_urls) ||
            code.data.lan_urls.length === 0) &&
          (!Array.isArray(code.data.vpn_urls) ||
            code.data.vpn_urls.length === 0) ? (
          <div className="w-full">
            <FormFeedback tone="danger">{t(m.unreachable)}</FormFeedback>
          </div>
        ) : (
          <>
            {expired ? (
              <div className="flex aspect-square w-full max-w-[260px] flex-col items-center justify-center gap-3 rounded-lg border border-border p-4 text-center text-muted-foreground">
                <p>{t(m.expired)}</p>
                <Button onClick={newCode} tone="primary">
                  {t(m.newCode)}
                </Button>
              </div>
            ) : (
              <>
                <div className="aspect-square w-full max-w-[260px]">
                  <QrCodeGraphic
                    className="size-full"
                    errorCorrection="L"
                    fallback={
                      <div
                        className="flex size-full flex-col items-center justify-center gap-2 rounded-lg border border-border bg-muted/40 p-4 text-center text-muted-foreground"
                        data-testid="pairing-qr-fallback"
                        role="status"
                      >
                        <p className="font-medium text-foreground">
                          {t(ux.qrUnavailableTitle)}
                        </p>
                        <p className="text-xs leading-relaxed">
                          {t(ux.qrUnavailableHint)}
                        </p>
                      </div>
                    }
                    label={t(m.qrLabel)}
                    sizePx={qrSizePx}
                    value={pairingUri}
                  />
                </div>
                {code.data.pairing_uri ? (
                  <Button
                    data-testid="copy-pairing-uri-button"
                    onClick={() => void handleCopyPairingUri()}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon
                      icon={copiedUri ? Tick02Icon : Copy01Icon}
                      size={14}
                    />
                    <span>
                      {copiedUri
                        ? t(m.companionCopied)
                        : t(m.companionCopyPairingLink)}
                    </span>
                  </Button>
                ) : null}
                {copyError ? (
                  <div className="w-full">
                    <FormFeedback tone="danger">
                      {t(m.companionCopyFailed)}
                    </FormFeedback>
                  </div>
                ) : null}
              </>
            )}
            {computerName.length > 0 ? (
              <p className="text-center text-foreground">
                {t(m.computer, { name: computerName })}
              </p>
            ) : null}
            <p className="text-center text-muted-foreground">{t(m.scanHint)}</p>
            {code.data.relay_url ? null : (
              <div className="w-full">
                <FormFeedback tone="info">
                  {hasTailscale
                    ? t(m.noRelayTailscaleReady)
                    : hasVirtualLan
                      ? t(vl.noRelayVirtualLanReady)
                      : t(m.noRelay)}
                </FormFeedback>
              </div>
            )}
          </>
        )}
      </div>
    </ModalDialog>
  );
}

/**
 * The pending phone's name and confirmation code with Approve and Reject.
 * Rejecting removes it, which also spends the code it used.
 */
function PhoneApproval({
  onRejected,
  phone,
}: {
  onRejected: () => void;
  phone: PairedPhone;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const actionInFlightRef = useRef(false);
  const approvedRef = useRef(false);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
  const approve = useMutation({
    mutationFn: () => approvePairedPhone(client, phone.id),
    onSuccess: () => {
      approvedRef.current = true;
    },
    onSettled: () => {
      actionInFlightRef.current = false;
      return refresh();
    },
  });
  const reject = useMutation({
    mutationFn: () => removePairedPhone(client, phone.id),
    onSuccess: onRejected,
    onSettled: () => {
      actionInFlightRef.current = false;
      return refresh();
    },
  });
  const busy = approve.isPending || reject.isPending || approve.isSuccess;
  const handleApprove = () => {
    if (actionInFlightRef.current || approvedRef.current || busy) return;
    actionInFlightRef.current = true;
    approve.mutate();
  };
  const handleReject = () => {
    if (actionInFlightRef.current || approvedRef.current || busy) return;
    actionInFlightRef.current = true;
    reject.mutate();
  };
  const error = approve.error ?? reject.error;
  return (
    <div className="flex flex-col items-center gap-4 px-5 py-5 text-sm">
      <p className="text-foreground">
        {phone.name} · {phone.platform === "ios" ? t(m.iphone) : t(m.android)}
      </p>
      <p
        aria-label={t(m.confirmCodeLabel)}
        className="font-mono text-3xl tracking-[0.3em] text-foreground tabular-nums"
      >
        {phone.confirmation_code}
      </p>
      <p className="text-center text-muted-foreground">{t(m.confirmHint)}</p>
      {error ? (
        <div className="w-full">
          <FormFeedback tone="danger">
            {pairingErrorText(error, t)}
          </FormFeedback>
        </div>
      ) : null}
      <div className="flex w-full justify-end gap-2">
        <Button data-voice-risk="never" disabled={busy} onClick={handleReject}>
          {t(m.reject)}
        </Button>
        <Button
          data-voice-risk="confirm"
          disabled={busy}
          onClick={handleApprove}
          tone="primary"
        >
          {approve.isPending ? t(m.waitingApproval) : t(m.approve)}
        </Button>
      </div>
    </div>
  );
}

/** The current time, ticking each second while a code is shown. */
function useNow(expiresAt: string | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (
      typeof expiresAt !== "string" ||
      expiresAt.trim().length === 0 ||
      !Number.isFinite(Date.parse(expiresAt))
    ) {
      return undefined;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return now;
}

function isMobileUnavailable(error: Error) {
  return error instanceof TeamHubError && error.code === "MOBILE_UNAVAILABLE";
}

function pairingErrorText(error: Error | null, t: Translate) {
  if (!error || error instanceof PhonePairingPayloadError) {
    return t(m.unreachable);
  }
  if (isMobileUnavailable(error)) return t(m.mobileUnavailable);
  return error instanceof TeamHubError
    ? teamHubErrorText(error, t)
    : error.message || t(m.unreachable);
}
