import { Pulse01Icon } from "@hugeicons/core-free-icons";

import { useLiveAtmosphere } from "@/app/live-atmosphere";
import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { ActorAvatar } from "../members/actor-avatar";
import { navInboxLingerxMessages as nim } from "../nav-inbox-lingerx.messages";
import { sidebarMessages as tm } from "./live-center-ui";

function LiveCenterQuietInboxZero({
  avatarSeed,
  title,
}: {
  readonly avatarSeed: string;
  readonly title?: string;
}) {
  const { t } = useTranslation();
  const { phase } = useLiveAtmosphere();
  const solarGreeting =
    phase === "dawn"
      ? t(nim.inboxZeroMorning)
      : phase === "noon"
        ? t(nim.inboxZeroAfternoon)
        : phase === "dusk"
          ? t(nim.inboxZeroEvening)
          : t(nim.inboxZeroNight);

  return (
    <div
      className="my-6 flex flex-col items-center justify-center px-5 py-8 text-center"
      data-atmosphere-phase={phase}
      data-inbox-zero="quiet"
      data-testid="live-center-empty-state"
    >
      <ActorAvatar
        actorId={avatarSeed}
        kind="agent"
        name="LingerX"
        showTitle={false}
        size="rail"
      />
      <p className="mt-3 text-sm font-medium text-foreground">
        {title ?? t(nim.inboxZeroTitle)}
      </p>
      <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
        {solarGreeting}
      </p>
    </div>
  );
}

export function LiveCenterEmptyState({
  actionLabel,
  avatarSeed = "lingerx-inbox-zero",
  description,
  onAction,
  onClearFilter,
  quiet = false,
  title,
}: {
  actionLabel?: string;
  avatarSeed?: string;
  description?: string;
  onAction?: () => void;
  onClearFilter?: () => void;
  quiet?: boolean;
  title?: string;
}) {
  const { t } = useTranslation();

  if (quiet && !onClearFilter) {
    return <LiveCenterQuietInboxZero avatarSeed={avatarSeed} title={title} />;
  }

  return (
    <div
      className="my-2 flex flex-col items-center justify-center rounded-xl border border-border/70 bg-app-surface-soft/35 px-4 py-7 text-center"
      data-testid="live-center-empty-state"
    >
      <div className="flex size-8 items-center justify-center rounded-lg bg-app-surface-soft text-muted-foreground">
        <Icon icon={Pulse01Icon} size={15} />
      </div>
      <p className="mt-2.5 text-sm font-medium text-foreground">{title}</p>
      {description ? (
        <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
          {description}
        </p>
      ) : null}
      {onClearFilter ? (
        <button
          className="mt-3 inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          onClick={onClearFilter}
          type="button"
        >
          {t(tm.filterClearAll)}
        </button>
      ) : actionLabel && onAction ? (
        <button
          className="mt-3 inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          onClick={onAction}
          type="button"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
