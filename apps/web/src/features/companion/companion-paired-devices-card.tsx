import { Delete02Icon, SmartPhone01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/features/local-computer/computer-row";
import {
  pairedPhoneLabel,
  PairedPhoneName,
  pairedPhoneRows,
} from "@/features/settings/paired-phone-label";
import { pairedPhoneMessages as labels } from "@/features/settings/paired-phone-label.messages";
import type { PairedPhone } from "@/features/settings/phone-queries";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { safeString } from "@/lib/payload-records";

import { companionMessages as m } from "./companion.messages";
import { CompanionCard } from "./companion-ui";
import {
  evaluateLocalInactivity,
  type DeviceInactivityStatus,
} from "./device-audit-lingerx/device-audit-bridge";
import { DeviceInactivityBadge } from "./device-audit-lingerx/device-inactivity-badge-lingerx";

function PairedDeviceRow({
  approvePending,
  auditStatus,
  code,
  confirming,
  onApprove,
  onConfirmRevoke,
  onToggleConfirmRevoke,
  phone,
  revokePending,
}: {
  approvePending: boolean;
  auditStatus: DeviceInactivityStatus | undefined;
  code: string;
  confirming: boolean;
  onApprove: (phoneId: string) => void;
  onConfirmRevoke: (phoneId: string) => void;
  onToggleConfirmRevoke: (nextId: string | null) => void;
  phone: PairedPhone;
  revokePending: boolean;
}) {
  const t = useT();
  const { pairing, target } = pairedPhoneLabel(t, phone, code);
  const inactivity =
    phone.status === "pending"
      ? null
      : (auditStatus ??
        evaluateLocalInactivity(
          phone.id,
          safeString(phone.name),
          safeString(phone.last_seen_at),
          safeString(phone.paired_at),
          Boolean(phone.connected),
        ));

  return (
    <li
      aria-label={target}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
    >
      <div className="min-w-0 flex-[1_1_9rem]">
        <PairedPhoneName name={phone.name} pairing={pairing} />
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={phone.connected ? "success" : "neutral"} />
          {phone.status === "pending"
            ? t(m.remoteDevicePending, {
                code: phone.confirmation_code ?? "",
              })
            : phone.connected
              ? t(m.remoteDeviceConnected)
              : t(m.remoteDeviceOffline)}
        </p>
        <DeviceInactivityBadge status={inactivity} />
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        {phone.status === "pending" ? (
          <Button
            aria-label={t(labels.approve, { target })}
            data-voice-risk="confirm"
            loading={approvePending}
            onClick={() => onApprove(phone.id)}
            size="compact"
            tone="primary"
          >
            {t(m.remoteDeviceApproveAction)}
          </Button>
        ) : null}
        <Button
          aria-label={
            confirming
              ? t(labels.cancelRevoke, { target })
              : t(labels.revoke, { target })
          }
          data-voice-risk={confirming ? undefined : "never"}
          disabled={confirming && revokePending}
          onClick={() => onToggleConfirmRevoke(confirming ? null : phone.id)}
          size="compact"
          tone="ghost"
        >
          {confirming ? (
            t(commonMessages.cancel)
          ) : (
            <>
              <Icon icon={Delete02Icon} size={13} />
              <span>{t(m.remoteDeviceRevokeAction)}</span>
            </>
          )}
        </Button>
        {confirming ? (
          <Button
            aria-label={t(labels.confirmRevoke, { target })}
            data-voice-risk="never"
            loading={revokePending}
            onClick={() => onConfirmRevoke(phone.id)}
            size="compact"
            tone="danger"
          >
            {t(m.remoteDeviceRevokeConfirm)}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function CompanionPairedDevicesCard({
  approvePending,
  auditDevicesById,
  confirmRevokeId,
  deviceNotice,
  onApprove,
  onConfirmRevoke,
  onToggleConfirmRevoke,
  phones,
  revokePending,
}: {
  approvePending: boolean;
  auditDevicesById: ReadonlyMap<string, DeviceInactivityStatus>;
  confirmRevokeId: string | null;
  deviceNotice: string | null;
  onApprove: (phoneId: string) => void;
  onConfirmRevoke: (phoneId: string) => void;
  onToggleConfirmRevoke: (nextId: string | null) => void;
  phones: PairedPhone[];
  revokePending: boolean;
}) {
  const t = useT();

  return (
    <CompanionCard>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex items-center gap-2">
          <Icon
            className="text-muted-foreground"
            icon={SmartPhone01Icon}
            size={16}
          />
          <h3 className="text-sm font-medium text-foreground">
            {t(m.remoteDevicesHeading)}
          </h3>
        </div>
        {deviceNotice ? (
          <FormFeedback tone="success">{deviceNotice}</FormFeedback>
        ) : null}
      </div>

      {phones.length === 0 ? (
        <p className="px-4 py-4 text-xs text-muted-foreground">
          {t(m.remoteDevicesEmpty)}
        </p>
      ) : (
        <ul
          aria-label={t(m.remoteDevicesHeading)}
          className="divide-y divide-border"
        >
          {pairedPhoneRows(phones).map(({ phone, code }) => (
            <PairedDeviceRow
              approvePending={approvePending}
              auditStatus={auditDevicesById.get(phone.id)}
              code={code}
              confirming={confirmRevokeId === phone.id}
              key={phone.id}
              onApprove={onApprove}
              onConfirmRevoke={onConfirmRevoke}
              onToggleConfirmRevoke={onToggleConfirmRevoke}
              phone={phone}
              revokePending={revokePending}
            />
          ))}
        </ul>
      )}
    </CompanionCard>
  );
}
