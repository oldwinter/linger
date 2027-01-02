import {
  Add01Icon,
  Delete02Icon,
  SmartPhone01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { desktopPlatform } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  desktopMobileCompanion,
  parseDesktopMobileCompanionState,
} from "./desktop-mobile-companion";
import { DesktopMobileCompanionSection } from "./desktop-mobile-companion-section";
import { SameWifiSection } from "./direct-connection-section";
import { pairedPhoneLabel, pairedPhoneRows } from "./paired-phone-label";
import { pairedPhoneMessages as labels } from "./paired-phone-label.messages";
import { PhonePairingDialog } from "./phone-pairing-dialog";
import {
  approvePairedPhone,
  type PairedPhone,
  pairedPhonesQueryKey,
  pairedPhonesQueryOptions,
  removePairedPhone,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { phonesCompanionUxMessages as ux } from "./phones-companion-ux.messages";
import { AwayFromWifiSection } from "./relay-nodes-section";
import { settingsMessages } from "./settings.messages";
import {
  SettingsCard,
  SettingsPage,
  settingsCardClassName,
} from "./settings-ui";

const toastMs = 4_000;
const phonesListPollMs = 3_000;

/** Settings › Phones: pair the Mobile App with this computer and manage phones. */
export function PhonesSettingsPage() {
  const companion = desktopMobileCompanion();
  const { client } = useTeamHubRuntime();
  const companionMeshEnabled = useCoreModuleEnabled("companion-mesh");
  const relayPhones = useQuery({
    ...pairedPhonesQueryOptions(client),
    enabled: Boolean(companion) && companionMeshEnabled,
  });
  const [desktopTab, setDesktopTab] = useState<"companion" | "relay">(
    "companion",
  );
  const [companionPairedCount, setCompanionPairedCount] = useState(0);
  const t = useT();
  useEffect(() => {
    if (!companion) {
      setCompanionPairedCount(0);
      return undefined;
    }
    let active = true;
    let receivedPush = false;
    const updateCount = (rawNext: unknown): boolean => {
      if (!active) return false;
      const next = parseDesktopMobileCompanionState(rawNext);
      if (!next) return false;
      setCompanionPairedCount(next.devices.length);
      return true;
    };
    const unsubscribe: unknown = companion.onState((next) => {
      if (updateCount(next)) {
        receivedPush = true;
      }
    });
    void companion
      .getState()
      .then((next) => {
        if (!receivedPush) updateCount(next);
      })
      .catch(() => {
        // The companion section owns the detailed error state. Keep the tab count intact.
      });
    return () => {
      active = false;
      if (typeof unsubscribe === "function") (unsubscribe as () => void)();
    };
  }, [companion]);
  if (companion) {
    // In Electron on macOS, inactive tabs expose a writable AXValue that
    // can crash the main process (electron/electron#56395). Ordinary buttons
    // keep the current page stable even on a repeated AXPress.
    const isMacDesktop = desktopPlatform() === "darwin";
    return (
      <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-6">
        <div
          aria-label={t(settingsMessages.phones)}
          className="inline-flex w-fit items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
          role={isMacDesktop ? "group" : "tablist"}
        >
          {(
            [
              ["companion", m.desktopTabLocal],
              ["relay", m.desktopTabRemote],
            ] as const
          ).map(([id, label]) => {
            const active = desktopTab === id;
            const count =
              id === "companion"
                ? companionPairedCount
                : Array.isArray(relayPhones.data?.items)
                  ? relayPhones.data.items.length
                  : 0;
            const tabLabel = t(label);
            return (
              <button
                aria-label={
                  count > 0
                    ? t(ux.tabWithCount, { label: tabLabel, count })
                    : undefined
                }
                aria-current={isMacDesktop && active ? "page" : undefined}
                aria-selected={isMacDesktop ? undefined : active}
                className={
                  active
                    ? "rounded-lg bg-background px-3 py-1.5 text-sm font-medium text-foreground shadow-xs"
                    : "rounded-lg px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
                }
                key={id}
                onClick={() => setDesktopTab(id)}
                role={isMacDesktop ? undefined : "tab"}
                type="button"
              >
                {tabLabel}
                {count > 0 ? (
                  <span
                    aria-hidden="true"
                    className="ml-1 tabular-nums"
                    data-tab-count={id}
                    data-testid={`desktop-tab-count-${id}`}
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        {desktopTab === "companion" ? (
          <DesktopMobileCompanionSection
            bridge={companion}
            onOpenRelayTab={() => setDesktopTab("relay")}
            relayPairedCount={
              Array.isArray(relayPhones.data?.items)
                ? relayPhones.data.items.length
                : 0
            }
          />
        ) : (
          <RelayPhonesSettingsPage embedded />
        )}
      </div>
    );
  }
  return <RelayPhonesSettingsPage />;
}

function RelayPhonesSettingsPage({ embedded = false }: { embedded?: boolean }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    refetchInterval: (query) => (query.state.data ? phonesListPollMs : false),
  });
  const [pairing, setPairing] = useState(false);
  const [removing, setRemoving] = useState<{
    phone: PairedPhone;
    code: string;
  }>();
  const [pairedName, setPairedName] = useState<string>();

  useEffect(() => {
    if (!pairedName) return undefined;
    const timer = window.setTimeout(() => setPairedName(undefined), toastMs);
    return () => window.clearTimeout(timer);
  }, [pairedName]);

  const phoneItems = Array.isArray(phones.data?.items) ? phones.data.items : [];
  const rows = pairedPhoneRows(phoneItems);
  const nameCounts = new Map<string, number>();
  for (const row of rows) {
    nameCounts.set(row.phone.name, (nameCounts.get(row.phone.name) ?? 0) + 1);
  }
  const pairButton = (
    <Button
      disabled={!phones.data}
      onClick={() => {
        setPairedName(undefined);
        setPairing(true);
      }}
      size="compact"
      tone="primary"
    >
      <Icon icon={Add01Icon} size={14} />
      {t(m.pairPhone)}
    </Button>
  );
  const content = (
    <>
      {phones.isPending ? (
        <Skeleton className="h-18 w-full rounded-2xl" />
      ) : phones.isError ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">
            {formatSafeUiError(phones.error, t(m.unreachable))}
          </FormFeedback>
          <Button onClick={() => void phones.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <SettingsCard
          className="px-4 py-8 text-center text-sm text-muted-foreground"
          divided={false}
        >
          {t(m.empty)}
        </SettingsCard>
      ) : (
        <ul aria-label={t(m.listLabel)} className={settingsCardClassName}>
          {rows.map(({ phone, code }) => (
            <PhoneRow
              code={code}
              key={phone.id}
              onRemove={() => setRemoving({ phone, code })}
              phone={phone}
              showPairingTag={(nameCounts.get(phone.name) ?? 0) > 1}
            />
          ))}
        </ul>
      )}

      {phones.data ? (
        <>
          {!embedded ? <SameWifiSection /> : null}
          <AwayFromWifiSection />
        </>
      ) : null}

      {pairing && phones.data ? (
        <PhonePairingDialog
          knownPhoneIds={phoneItems.map((phone) => phone.id)}
          onClose={() => setPairing(false)}
          onPaired={(phone) => {
            setPairing(false);
            setPairedName(phone.name);
            void queryClient.invalidateQueries({
              queryKey: pairedPhonesQueryKey(),
            });
          }}
        />
      ) : null}

      {removing ? (
        <RemovePhoneDialog
          code={removing.code}
          onClose={() => setRemoving(undefined)}
          phone={removing.phone}
        />
      ) : null}

      {pairedName ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex justify-center px-4">
          <p
            className="town-toast-enter flex items-center gap-2 rounded-xl bg-popover px-4 py-2.5 text-sm text-foreground shadow-lg [overflow-wrap:anywhere]"
            role="status"
          >
            <Icon
              className="shrink-0 text-app-success"
              icon={Tick02Icon}
              size={16}
            />
            {t(m.paired, { name: pairedName })}
          </p>
        </div>
      ) : null}
    </>
  );

  if (embedded) {
    return (
      <section
        aria-label={t(m.listLabel)}
        className="flex flex-col gap-4 border-t border-border pt-6"
        data-desktop-relay-phones="true"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-base font-semibold text-foreground">
            {t(m.listLabel)}
          </h1>
          {pairButton}
        </div>
        {content}
      </section>
    );
  }

  return (
    <SettingsPage actions={pairButton} title={t(settingsMessages.phones)}>
      {content}
    </SettingsPage>
  );
}

function PhoneRow({
  code,
  onRemove,
  phone,
  showPairingTag,
}: {
  code: string;
  onRemove: () => void;
  phone: PairedPhone;
  showPairingTag: boolean;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const [approveError, setApproveError] = useState<string | null>(null);
  const { pairing, target } = pairedPhoneLabel(t, phone, code);
  const removeLabel = t(labels.remove, { target });
  return (
    <li
      aria-label={target}
      className="flex min-h-14 flex-wrap items-center gap-3 px-4 py-3"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon icon={SmartPhone01Icon} size={16} />
      </span>
      <div className="min-w-0 flex-[1_1_9rem]">
        <p
          className="truncate text-sm font-medium text-foreground"
          title={pairing}
        >
          {phone.name}
        </p>
        {phone.status === "pending" ? (
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone="neutral" />
            <span>{t(m.waitingApproval)}</span>
            <span className="font-mono tabular-nums">
              {phone.confirmation_code}
            </span>
            {showPairingTag ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[11px] text-muted-foreground/80 tabular-nums">
                  {pairing}
                </span>
              </>
            ) : null}
          </p>
        ) : (
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone={phone.connected ? "success" : "neutral"} />
            <span>
              {phone.connected
                ? t(m.connectedNow)
                : typeof phone.last_seen_at === "string" &&
                    phone.last_seen_at.trim().length > 0 &&
                    Number.isFinite(Date.parse(phone.last_seen_at))
                  ? t(m.lastSeen, {
                      time: relativeTime(phone.last_seen_at, translation),
                    })
                  : t(labels.unknownLastSeen)}
            </span>
            {showPairingTag ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[11px] text-muted-foreground/80 tabular-nums">
                  {pairing}
                </span>
              </>
            ) : null}
          </p>
        )}
      </div>
      <div className="ml-auto flex items-center gap-3">
        {phone.status === "pending" ? (
          <ApprovePhoneButton
            onError={setApproveError}
            phone={phone}
            target={target}
          />
        ) : null}
        <button
          aria-label={removeLabel}
          className="workspace-file-action text-destructive"
          data-voice-risk="never"
          onClick={onRemove}
          title={removeLabel}
          type="button"
        >
          <Icon icon={Delete02Icon} size={14} />
        </button>
      </div>
      {phone.status === "pending" && approveError ? (
        <div className="basis-full">
          <FormFeedback tone="danger">{approveError}</FormFeedback>
        </div>
      ) : null}
    </li>
  );
}

function ApprovePhoneButton({
  onError,
  phone,
  target,
}: {
  onError: (message: string | null) => void;
  phone: PairedPhone;
  target: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const approvingRef = useRef(false);
  const approve = useMutation({
    mutationFn: () => approvePairedPhone(client, phone.id),
    onError: (error) => {
      onError(formatSafeUiError(error, t(m.unreachable)));
    },
    onSuccess: () => {
      onError(null);
    },
    onSettled: () => {
      approvingRef.current = false;
      return queryClient.invalidateQueries({
        queryKey: pairedPhonesQueryKey(),
      });
    },
  });
  return (
    <Button
      aria-label={t(labels.approve, { target })}
      data-voice-risk="confirm"
      disabled={approve.isPending}
      onClick={() => {
        if (approvingRef.current || approve.isPending) return;
        approvingRef.current = true;
        onError(null);
        approve.mutate();
      }}
      size="compact"
      tone="primary"
    >
      {t(m.approve)}
    </Button>
  );
}

function RemovePhoneDialog({
  code,
  onClose,
  phone,
}: {
  code: string;
  onClose: () => void;
  phone: PairedPhone;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const removingRef = useRef(false);
  const { target } = pairedPhoneLabel(t, phone, code);
  const remove = useMutation({
    mutationFn: () => removePairedPhone(client, phone.id),
    onSettled: () => {
      removingRef.current = false;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
      onClose();
    },
  });
  return (
    <ModalDialog
      description={t(m.removeDescription)}
      footer={
        <>
          <Button
            aria-label={t(labels.cancelRemove, { target })}
            disabled={remove.isPending}
            onClick={onClose}
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            aria-label={t(labels.remove, { target })}
            data-voice-risk="never"
            loading={remove.isPending}
            onClick={() => {
              if (removingRef.current || remove.isPending) return;
              removingRef.current = true;
              remove.mutate();
            }}
            tone="danger"
          >
            {t(commonMessages.remove)}
          </Button>
        </>
      }
      onClose={() => {
        if (!remove.isPending && !removingRef.current) onClose();
      }}
      size="sm"
      title={
        <span className="block text-balance [overflow-wrap:anywhere]">
          {t(m.removeTitle, { name: target })}
        </span>
      }
    >
      {remove.isError ? (
        <div className="px-5 py-4">
          <FormFeedback tone="danger">
            {formatSafeUiError(remove.error, t(m.unreachable))}
          </FormFeedback>
        </div>
      ) : null}
    </ModalDialog>
  );
}
