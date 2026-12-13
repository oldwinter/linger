import LockIcon from "@hugeicons/core-free-icons/LockIcon";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { airgapMessages as m } from "./airgap.messages";

export function AirgapOrgLockBadge() {
  const t = useT();
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
      data-enterprise-airgap-lock-badge="true"
    >
      <Icon icon={LockIcon} size={10} />
      <span>{t(m.orgPolicyLockedBadge)}</span>
    </span>
  );
}
