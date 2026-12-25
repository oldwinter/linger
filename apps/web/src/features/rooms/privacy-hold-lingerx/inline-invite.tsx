import {
  Loading03Icon,
  PlusSignIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { isLocalClient } from "@/features/teamhub/network-observation";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useT } from "@/i18n/use-translation";
import { privacyMessages as m } from "./privacy-hold.messages";

export type InviteState = "joined" | "invited";

export function InviteStatus({
  status,
  busy = false,
}: {
  status?: InviteState;
  busy?: boolean;
}) {
  const t = useT();
  if (!status && !busy)
    return (
      <Icon className="text-muted-foreground" icon={PlusSignIcon} size={16} />
    );
  return (
    <span
      role="status"
      className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-app-ink"
    >
      <Icon
        className={busy ? "motion-safe:animate-spin" : undefined}
        icon={busy ? Loading03Icon : Tick02Icon}
        size={15}
      />
      {t(busy ? m.inviting : status === "joined" ? m.member : m.invited)}
    </span>
  );
}

export function useInlineInvite(api: object) {
  const t = useT();
  const airgap = useAirgap();
  const held = useRef(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  async function submit(
    id: string,
    send: () => Promise<InviteState>,
    confirmed: (state: InviteState) => void,
  ) {
    if (held.current) return;
    setError(undefined);
    if (!isLocalClient(api)) {
      if (airgap.enabled) {
        setError(t(m.flight));
        return;
      }
      if (navigator.onLine === false) {
        setError(t(m.offline));
        return;
      }
    }
    held.current = true;
    setBusy(id);
    try {
      confirmed(await send());
    } catch (cause) {
      if (
        cause instanceof TeamHubError &&
        (cause.code === "ALREADY_MEMBER" || cause.code === "ALREADY_JOINED")
      )
        confirmed("joined");
      else if (
        cause instanceof TeamHubError &&
        cause.code === "ALREADY_INVITED"
      )
        confirmed("invited");
      else
        setError(cause instanceof TeamHubError ? cause.message : t(m.failed));
    } finally {
      held.current = false;
      setBusy(undefined);
    }
  }
  return { busy, error, submit, reset: () => setError(undefined) };
}
