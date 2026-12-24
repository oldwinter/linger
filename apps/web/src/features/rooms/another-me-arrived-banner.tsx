import { Cancel01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { ActorAvatar } from "./members/actor-avatar";
import type { AnotherMeArrival } from "./another-me-arrived";
import { roomListMessages as m } from "./room-list.messages";

/** Another Me's new words, sitting where the person already is. */
export function AnotherMeArrivedBanner({
  arrival,
  onDismiss,
  onOpen,
}: {
  arrival: AnotherMeArrival;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  const t = useT();
  return (
    <aside
      aria-label={t(m.anotherMeArrived)}
      className="flex min-w-0 shrink-0 items-center gap-3 border-t border-app-border bg-app-surface px-3 py-2"
    >
      <ActorAvatar
        actorId={arrival.actorId}
        kind="agent"
        name={arrival.name}
        size="sm"
      />
      <div className="min-w-0 flex-1" role="status" aria-live="polite">
        <p className="truncate text-sm font-medium text-foreground">
          {arrival.name}
        </p>
        <p className="line-clamp-3 text-sm wrap-anywhere text-muted-foreground">
          {arrival.text}
        </p>
      </div>
      <Button onClick={onOpen} size="compact" type="button">
        {t(commonMessages.open)}
      </Button>
      <button
        aria-label={t(m.dismiss)}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-voice-close
        onClick={onDismiss}
        type="button"
      >
        <Icon icon={Cancel01Icon} size={14} />
      </button>
    </aside>
  );
}
