import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  relayNodesQueryKey,
  updateManualVirtualNetHosts,
} from "./phone-queries";
import {
  formatManualVirtualNetHostsInput,
  parseManualVirtualNetHostsInput,
} from "./virtual-lan-manual-hosts";

interface DesktopCompanionManualHostsBridge {
  updateSettings?: (patch: {
    readonly manualVirtualNetHosts?: readonly string[] | string | null;
  }) => Promise<unknown>;
}

function desktopCompanionManualHostsBridge():
  | DesktopCompanionManualHostsBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { companion?: DesktopCompanionManualHostsBridge };
    }
  ).lingerDesktop?.companion;
}

export interface VirtualLanManualHostsFieldProps {
  readonly detectedVpnAddresses: readonly string[];
  readonly disabled?: boolean;
  readonly idPrefix: string;
  readonly onSaved?: (hosts: readonly string[]) => void;
  readonly savedManualHosts: readonly string[];
  readonly showDetectedAddresses?: boolean;
  readonly testIdPrefix?: string;
}

export function VirtualLanManualHostsField({
  detectedVpnAddresses,
  disabled = false,
  idPrefix,
  onSaved,
  savedManualHosts,
  showDetectedAddresses = true,
  testIdPrefix = "virtual-lan-manual",
}: VirtualLanManualHostsFieldProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const savedSerialized = useMemo(
    () => formatManualVirtualNetHostsInput(savedManualHosts),
    [savedManualHosts],
  );
  const [draft, setDraft] = useState(savedSerialized);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const lastSyncedRef = useRef(savedSerialized);

  useEffect(() => {
    if (lastSyncedRef.current !== savedSerialized) {
      lastSyncedRef.current = savedSerialized;
      setDraft(savedSerialized);
    }
  }, [savedSerialized]);

  const saveMutation = useMutation({
    mutationFn: (hosts: readonly string[]) =>
      updateManualVirtualNetHosts(client, hosts),
    onSuccess: (updated, hosts) => {
      queryClient.setQueryData(relayNodesQueryKey(), updated);
      void queryClient.invalidateQueries({ queryKey: relayNodesQueryKey() });
      const normalized = Array.isArray(updated?.manual_virtual_net_hosts)
        ? updated.manual_virtual_net_hosts.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : [...hosts];
      const nextSerialized = formatManualVirtualNetHostsInput(normalized);
      lastSyncedRef.current = nextSerialized;
      setDraft(nextSerialized);
      setValidationError(null);
      setSavedNotice(t(vl.virtualLanManualSaved));
      void desktopCompanionManualHostsBridge()
        ?.updateSettings?.({ manualVirtualNetHosts: normalized })
        ?.catch(() => undefined);
      onSaved?.(normalized);
    },
    onError: (error: unknown) => {
      setSavedNotice(null);
      if (error instanceof TeamHubError) {
        if (error.code === "RELAY_PRIVATE_FROM_PHONE") {
          setValidationError(t(vl.virtualLanManualPhoneForbidden));
          return;
        }
        if (error.code === "TOO_MANY_VIRTUAL_NET_HOSTS") {
          setValidationError(t(vl.virtualLanManualTooMany));
          return;
        }
      }
      setValidationError(t(vl.virtualLanManualSaveFailed));
    },
  });

  const inputId = `${idPrefix}-manual-virtual-lan-input`;
  const hintId = `${idPrefix}-manual-virtual-lan-hint`;
  const errorId = `${idPrefix}-manual-virtual-lan-error`;

  const hasChanges = draft.trim() !== savedSerialized.trim();
  const hasAnyValue = draft.trim().length > 0 || savedManualHosts.length > 0;

  const submitHosts = (raw: string) => {
    const parsed = parseManualVirtualNetHostsInput(raw);
    if (!parsed.ok) {
      setSavedNotice(null);
      setValidationError(
        parsed.code === "TOO_MANY_HOSTS"
          ? t(vl.virtualLanManualTooMany)
          : t(vl.virtualLanManualInvalidHost, { value: parsed.invalidValue }),
      );
      return;
    }
    setValidationError(null);
    setSavedNotice(null);
    saveMutation.mutate(parsed.hosts);
  };

  return (
    <div className="space-y-2.5" data-testid={`${testIdPrefix}-container`}>
      {showDetectedAddresses && detectedVpnAddresses.length > 0 ? (
        <div className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">
            {t(vl.virtualLanDetectedAddressesLabel)}
          </p>
          <div
            className="flex flex-wrap gap-1.5"
            data-testid={`${testIdPrefix}-detected-list`}
          >
            {detectedVpnAddresses.map((address) => (
              <span
                className="max-w-full break-all rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground"
                key={address}
              >
                {address}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <label
          className="block text-xs font-medium text-foreground"
          htmlFor={inputId}
        >
          {t(vl.virtualLanManualLabel)}
        </label>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            aria-describedby={validationError ? `${hintId} ${errorId}` : hintId}
            aria-invalid={Boolean(validationError)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
            data-testid={`${testIdPrefix}-input`}
            disabled={disabled || saveMutation.isPending}
            id={inputId}
            maxLength={2048}
            onChange={(event) => {
              setDraft(event.target.value);
              if (validationError) setValidationError(null);
              if (savedNotice) setSavedNotice(null);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !disabled &&
                !saveMutation.isPending
              ) {
                event.preventDefault();
                submitHosts(draft);
              }
            }}
            placeholder={t(vl.virtualLanManualPlaceholder)}
            type="text"
            value={draft}
          />
          <div className="flex shrink-0 items-center gap-2">
            <Button
              data-testid={`${testIdPrefix}-save`}
              disabled={disabled || (!hasChanges && !validationError)}
              loading={saveMutation.isPending}
              onClick={() => submitHosts(draft)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(vl.virtualLanManualSave)}
            </Button>
            {hasAnyValue ? (
              <Button
                data-testid={`${testIdPrefix}-clear`}
                disabled={disabled || saveMutation.isPending}
                onClick={() => submitHosts("")}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(vl.virtualLanManualClear)}
              </Button>
            ) : null}
          </div>
        </div>
        <p
          className="text-xs leading-relaxed text-muted-foreground"
          id={hintId}
        >
          {t(vl.virtualLanManualHint)}
        </p>
        {validationError ? (
          <div data-testid={`${testIdPrefix}-error`} id={errorId}>
            <FormFeedback tone="danger">{validationError}</FormFeedback>
          </div>
        ) : null}
        {savedNotice ? (
          <div data-testid={`${testIdPrefix}-saved`}>
            <FormFeedback tone="success">{savedNotice}</FormFeedback>
          </div>
        ) : null}
      </div>
    </div>
  );
}
