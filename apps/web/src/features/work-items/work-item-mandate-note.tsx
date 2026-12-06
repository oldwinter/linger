import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { workItemsMessages as m } from "./work-items.messages";

/** Explains why Another Me created a Work Item under the Human's delegation rule. */
export function WorkItemMandateNote({
  className,
  mandate,
}: {
  className?: string;
  mandate: NonNullable<TeamHubWorkItem["mandate"]>;
}) {
  const t = useT();
  const message =
    mandate.strength === "create_and_delegate"
      ? mandate.revoked
        ? m.mandateCreatedAndDelegatedRevoked
        : m.mandateCreatedAndDelegated
      : mandate.revoked
        ? m.mandateCreatedRevoked
        : m.mandateCreated;
  return (
    <span
      className={cn(
        "block text-[12px] leading-4 text-app-subtle [overflow-wrap:anywhere]",
        className,
      )}
    >
      {t(message, { rule: mandate.rule_text })}
    </span>
  );
}
