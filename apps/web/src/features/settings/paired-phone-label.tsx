import type { Translate } from "@/i18n/language";
import { safeString } from "@/lib/payload-records";

import { pairedPhoneMessages as m } from "./paired-phone-label.messages";
import type { PairedPhone } from "./phone-queries";

// A display hint only. Never send this value in place of the actual phone ID.
function pairingTag(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  }
  const hex = (hash >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

export function pairedPhoneRows(phones: PairedPhone[]) {
  const rows = phones
    .filter((phone) => typeof phone.id === "string" && phone.id)
    .map((phone) => ({ phone, code: pairingTag(phone.id) }));
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.code);
    if (group) group.push(row);
    else groups.set(row.code, [row]);
  }

  // Qualify every colliding tag, so no one inherits the original bare tag.
  // Only sort the tie group. The visible rows retain the server's order.
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.phone.id.localeCompare(b.phone.id, "en"));
    group.forEach((row, index) => {
      row.code = `${row.code}-${index + 1}`;
    });
  }
  return rows;
}

export function pairedPhoneLabel(
  t: Translate,
  phone: PairedPhone,
  code: string,
) {
  const pairing = t(m.pairing, { code });
  const name = safeString(phone.name);
  return { pairing, target: t(m.target, { name, pairing }) };
}

export function PairedPhoneName({
  name,
  pairing,
}: {
  name: string;
  pairing: string;
}) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium text-foreground">
      <span className="truncate">{safeString(name)}</span>
      <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
        {pairing}
      </span>
    </p>
  );
}
