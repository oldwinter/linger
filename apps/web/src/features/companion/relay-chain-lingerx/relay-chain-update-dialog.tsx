import { Shield01Icon } from "@hugeicons/core-free-icons";
import { Fragment, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  handleRovingKeyDown,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import { useT } from "@/i18n/use-translation";

import {
  formatColonFingerprint,
  isBareIpRelayInput,
  isValidRelayCertPinInput,
  validateRelayUrlInput,
  type RelayChainEntryView,
  type RelayChainFailureCode,
  type RelayChainSelectionPolicy,
  type RelayChainUpdateEndpointInput,
} from "./relay-chain-bridge";
import { relayChainLingerxMessages as m } from "./relay-chain.messages";

export function formatRelayChainFailureMessage(
  t: ReturnType<typeof useT>,
  code: RelayChainFailureCode,
): string {
  switch (code) {
    case "relay_limit_exceeded":
      return t(m.relayLimitExceeded);
    case "enabled_relay_limit_exceeded":
      return t(m.enabledRelayLimitExceeded);
    case "relay_duplicate":
      return t(m.relayDuplicate);
    case "relay_not_found":
      return t(m.relayNotFound);
    case "relay_pin_invalid":
      return t(m.relayPinInvalid);
    case "relay_pin_required":
      return t(m.relayPinRequired);
    case "keychain_unavailable":
      return t(m.keychainUnavailable);
    case "hostOnly":
      return t(m.hostOnly);
    case "unavailable":
      return t(m.unavailable);
    default:
      return t(m.invalid);
  }
}

export function renderColonFingerprint(canonicalHex: string) {
  const formatted = formatColonFingerprint(canonicalHex);
  const segments = formatted.split(":");
  if (segments.length <= 1) return formatted;
  return segments.map((segment, idx) => (
    <Fragment key={`${idx}-${segment}`}>
      {segment}
      {idx < segments.length - 1 ? (
        <>
          :<wbr />
        </>
      ) : null}
    </Fragment>
  ));
}

export function RelayChainPolicyTabs({
  ariaLabel,
  disabled,
  onChange,
  priorityLabel,
  autoLatencyLabel,
  value,
}: {
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly onChange: (next: RelayChainSelectionPolicy) => void;
  readonly priorityLabel: string;
  readonly autoLatencyLabel: string;
  readonly value: RelayChainSelectionPolicy;
}) {
  const items: readonly {
    readonly id: RelayChainSelectionPolicy;
    readonly label: string;
  }[] = [
    { id: "priority", label: priorityLabel },
    { id: "auto_best_latency", label: autoLatencyLabel },
  ];
  const selectedIdx = items.findIndex((item) => item.id === value);
  const tabStop = resolveRovingTabStopIndex(items, selectedIdx, () => disabled);
  return (
    <div
      aria-label={ariaLabel}
      className="inline-flex w-fit items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
      role="tablist"
    >
      {items.map((item, idx) => {
        const selected = value === item.id;
        return (
          <button
            aria-selected={selected}
            className={
              selected
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            }
            data-voice-risk="never"
            disabled={disabled}
            key={item.id}
            onClick={() => {
              if (!disabled) onChange(item.id);
            }}
            onKeyDown={(e) =>
              handleRovingKeyDown(e, {
                containerSelector: '[role="tablist"]',
                currentIndex: idx,
                isDisabled: () => disabled,
                itemSelector: '[role="tab"]',
                items,
                onSelect: (nextItem) => onChange(nextItem.id),
              })
            }
            role="tab"
            tabIndex={idx === tabStop ? 0 : -1}
            type="button"
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export interface RelayChainUpdateDialogProps {
  readonly entry: RelayChainEntryView;
  readonly initialPin?: string;
  readonly pending: boolean;
  readonly serverError?: RelayChainFailureCode;
  readonly onClose: () => void;
  readonly onSubmit: (input: RelayChainUpdateEndpointInput) => void;
}

export function RelayChainUpdateDialog({
  entry,
  initialPin,
  pending,
  serverError,
  onClose,
  onSubmit,
}: RelayChainUpdateDialogProps) {
  const t = useT();
  const formId = useId();
  const urlId = useId();
  const pinId = useId();
  const tokenId = useId();

  const [url, setUrl] = useState(entry.url);
  const [certPin, setCertPin] = useState(
    initialPin
      ? formatColonFingerprint(initialPin)
      : entry.certPinSha256
        ? formatColonFingerprint(entry.certPinSha256)
        : "",
  );
  const [clearPin, setClearPin] = useState(false);
  const [authToken, setAuthToken] = useState("");
  const [clearAuthToken, setClearAuthToken] = useState(false);
  const [localError, setLocalError] = useState<RelayChainFailureCode>();

  const bareIp = isBareIpRelayInput(url);
  const effectiveClearPin = !bareIp && clearPin;
  const activeError = localError ?? serverError;

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!validateRelayUrlInput(url)) {
      setLocalError("invalid");
      return;
    }
    if (bareIp && !certPin.trim()) {
      setLocalError("relay_pin_required");
      return;
    }
    const shouldClearPin =
      !bareIp &&
      (clearPin || (Boolean(entry.certPinSha256) && !certPin.trim()));
    if (!shouldClearPin && !isValidRelayCertPinInput(certPin)) {
      setLocalError("relay_pin_invalid");
      return;
    }
    setLocalError(undefined);
    onSubmit({
      id: entry.id,
      url: url.trim(),
      ...(shouldClearPin
        ? { clearPin: true }
        : certPin.trim()
          ? { certPinSha256: certPin.trim() }
          : {}),
      ...(clearAuthToken
        ? { clearAuthToken: true }
        : authToken.trim()
          ? { authToken: authToken.trim() }
          : {}),
    });
  }

  const trimmedLabel = entry.label.trim();

  return (
    <ModalDialog
      closeDisabled={pending}
      closeOnBackdrop
      description={t(m.updateDialogDescription)}
      onClose={onClose}
      open
      size="md"
      title={
        trimmedLabel
          ? t(m.updateDialogTitleWithName, { name: trimmedLabel })
          : t(m.updateDialogTitle)
      }
      trapFocus
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            disabled={pending}
            onClick={onClose}
            size="compact"
            tone="ghost"
          >
            {t(m.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={pending || !url.trim()}
            form={formId}
            loading={pending}
            size="compact"
            tone="primary"
            type="submit"
          >
            {t(m.confirmUpdate)}
          </Button>
        </div>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        data-testid="relay-chain-update-dialog-form"
        id={formId}
        onSubmit={handleSubmit}
      >
        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-foreground"
            htmlFor={urlId}
          >
            {t(m.urlInputLabel)}
          </label>
          <input
            autoCapitalize="none"
            autoComplete="off"
            className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 font-mono text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            disabled={pending}
            id={urlId}
            maxLength={512}
            onChange={(e) => {
              const nextUrl = e.target.value;
              setUrl(nextUrl);
              if (isBareIpRelayInput(nextUrl)) {
                setClearPin(false);
              }
              setLocalError(undefined);
            }}
            placeholder={t(m.urlInputPlaceholder)}
            spellCheck={false}
            value={url}
          />
        </div>

        {bareIp ? (
          <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <Icon className="mt-0.5 shrink-0" icon={Shield01Icon} size={14} />
            <span>{t(m.bareIpHint)}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-foreground"
            htmlFor={pinId}
          >
            {t(m.pinInputLabel)}
          </label>
          <input
            autoCapitalize="none"
            autoComplete="off"
            className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 font-mono text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            disabled={pending || effectiveClearPin}
            id={pinId}
            maxLength={128}
            onChange={(e) => {
              setCertPin(e.target.value);
              setLocalError(undefined);
            }}
            placeholder={t(m.pinInputPlaceholder)}
            spellCheck={false}
            value={certPin}
          />
          {entry.pinned ? (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                checked={effectiveClearPin}
                data-voice-risk="never"
                disabled={pending || bareIp}
                onChange={(e) => {
                  if (!bareIp) setClearPin(e.target.checked);
                }}
                type="checkbox"
              />
              <span>{t(m.clearPinLabel)}</span>
            </label>
          ) : null}
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-foreground"
            htmlFor={tokenId}
          >
            {t(m.authTokenLabel)}
          </label>
          <input
            autoComplete="new-password"
            className="h-9 w-full rounded-lg border border-border bg-app-surface px-3 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            disabled={pending || clearAuthToken}
            id={tokenId}
            maxLength={2048}
            onChange={(e) => setAuthToken(e.target.value)}
            placeholder={t(m.authTokenPlaceholder)}
            type="password"
            value={authToken}
          />
          {entry.hasAuthToken ? (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                checked={clearAuthToken}
                data-voice-risk="never"
                disabled={pending}
                onChange={(e) => setClearAuthToken(e.target.checked)}
                type="checkbox"
              />
              <span>{t(m.clearTokenLabel)}</span>
            </label>
          ) : null}
        </div>

        {activeError ? (
          <FormFeedback tone="danger">
            {formatRelayChainFailureMessage(t, activeError)}
          </FormFeedback>
        ) : null}
      </form>
    </ModalDialog>
  );
}
