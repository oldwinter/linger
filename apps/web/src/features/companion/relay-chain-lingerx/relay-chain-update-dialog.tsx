import { Shield01Icon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";

import {
  formatColonFingerprint,
  isBareIpRelayInput,
  isValidRelayCertPinInput,
  validateRelayUrlInput,
  type RelayChainEntryView,
  type RelayChainFailureCode,
  type RelayChainUpdateEndpointInput,
} from "./relay-chain-bridge";
import { relayChainLingerxMessages as m } from "./relay-chain.messages";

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
  const activeError = localError ?? serverError;

  function errorText(code: RelayChainFailureCode): string {
    switch (code) {
      case "relay_duplicate":
        return t(m.relayDuplicate);
      case "relay_pin_invalid":
        return t(m.relayPinInvalid);
      case "relay_pin_required":
        return t(m.relayPinRequired);
      case "keychain_unavailable":
        return t(m.keychainUnavailable);
      case "relay_not_found":
        return t(m.relayNotFound);
      case "hostOnly":
        return t(m.hostOnly);
      case "unavailable":
        return t(m.unavailable);
      default:
        return t(m.invalid);
    }
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!validateRelayUrlInput(url)) {
      setLocalError("invalid");
      return;
    }
    const shouldClearPin =
      clearPin || (Boolean(entry.certPinSha256) && !certPin.trim());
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
              setUrl(e.target.value);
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
            disabled={pending || clearPin}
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
                checked={clearPin}
                data-voice-risk="never"
                disabled={pending}
                onChange={(e) => setClearPin(e.target.checked)}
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
          <FormFeedback tone="danger">{errorText(activeError)}</FormFeedback>
        ) : null}
      </form>
    </ModalDialog>
  );
}
