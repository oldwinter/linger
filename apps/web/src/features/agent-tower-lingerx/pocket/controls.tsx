import {
  Album02Icon,
  ArrowLeft02Icon,
  Coffee01Icon,
  Desk01Icon,
  LayoutGridIcon,
  MusicNote03Icon,
  Package01Icon,
  ZoomInIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { ActorAvatar } from "../../rooms/members/actor-avatar";
import { agentAvatarAppearance } from "../../rooms/members/agent-avatar";
import type { Slot } from "../plan";
import { m } from "../tower.messages";
import PocketMini from "./album/mini";

export type Stop = "cafe" | "cabinet" | "album" | "theatre";
export type Destination = Stop | "desk";

const dock =
  "pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-2xl border border-border bg-app-surface/95 p-1 text-app-ink shadow-lg backdrop-blur-md";
const button =
  "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const quiet = button + " hover:bg-app-hover";
const primary = button + " bg-app-ink text-app-surface hover:opacity-90";

export function SeatName({ actor }: { actor: Slot }) {
  const suffix = actor.label.slice(actor.name.length);
  const cloneMatch = /^'(\d+)$/.exec(suffix);
  // Keep clone index cleanly readable as a subtle pill badge when an Agent
  // appears across multiple rooms, even when a long nickname elides.
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <span className="truncate">{actor.name}</span>
      {cloneMatch ? (
        <span
          className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full border border-current/25 bg-current/10 px-1 text-[10px] font-semibold leading-none tabular-nums opacity-85"
          data-clone-index={cloneMatch[1]}
        >
          {cloneMatch[1]}
        </span>
      ) : suffix ? (
        <span className="shrink-0">{suffix}</span>
      ) : null}
    </span>
  );
}

export function Portrait({ actor, small }: { actor: Slot; small?: boolean }) {
  if (actor.figure && actor.avatarKey) {
    return (
      <PocketMini
        figure={actor.figure}
        color={agentAvatarAppearance(actor.avatarKey).color}
        size={small ? 18 : 46}
      />
    );
  }
  return (
    <span aria-hidden="true" className="shrink-0">
      <ActorAvatar
        actorId={actor.id}
        avatarKey={actor.avatarKey}
        kind="agent"
        name={actor.name}
        showTitle={false}
        size={small ? "micro" : "card"}
      />
    </span>
  );
}

export function EnsembleButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      className={
        quiet +
        " border border-border bg-app-surface/75 text-app-ink shadow-sm backdrop-blur-md"
      }
      onClick={onClick}
      data-pocket-entry=""
    >
      <Icon icon={MusicNote03Icon} size={16} />
      {t(m.ensemble)}
    </button>
  );
}

export function DeskButtons({
  closeup,
  stowed,
  zoomDisabled,
  onOpenCanvas,
  toggle,
  zoom,
  visit,
}: {
  closeup: boolean;
  stowed?: boolean;
  zoomDisabled?: boolean;
  onOpenCanvas?: () => void;
  toggle: () => void;
  zoom: () => void;
  visit: () => void;
}) {
  const t = useT();
  return (
    <div
      className={
        closeup
          ? dock
          : "flex flex-wrap items-center justify-center gap-1 border-t border-border pt-1"
      }
    >
      <button
        type="button"
        className={
          zoomDisabled
            ? button + " cursor-not-allowed text-app-muted opacity-50"
            : quiet
        }
        disabled={zoomDisabled}
        aria-disabled={zoomDisabled ? "true" : undefined}
        onClick={zoomDisabled ? undefined : zoom}
        data-pocket-zoom=""
      >
        <Icon icon={closeup ? ArrowLeft02Icon : ZoomInIcon} size={16} />
        {t(closeup ? m.backToCard : m.closeDesk)}
      </button>
      {closeup && stowed !== undefined && (
        <button
          type="button"
          className={quiet}
          onClick={toggle}
          data-voice-risk="confirm"
        >
          <Icon icon={stowed ? Package01Icon : Coffee01Icon} size={16} />
          {t(stowed ? m.display : m.stow)}
        </button>
      )}
      <button
        type="button"
        className={closeup ? primary : quiet}
        onClick={visit}
        data-pocket-entry=""
      >
        <Icon icon={MusicNote03Icon} size={16} />
        {t(m.downstairs)}
      </button>
      {!closeup && onOpenCanvas && (
        <button
          type="button"
          className={quiet}
          data-testid="tower-open-in-canvas"
          data-voice-readonly=""
          onClick={onOpenCanvas}
        >
          <Icon icon={LayoutGridIcon} size={16} />
          {t(m.openInCanvas)}
        </button>
      )}
    </div>
  );
}

export function CabinetButtons({
  near,
  desk,
  go,
  back,
}: {
  near: boolean;
  desk: boolean;
  go: (stop: Stop) => void;
  back?: () => void;
}) {
  const t = useT();
  return (
    <div className={dock}>
      {back && (
        <button type="button" className={quiet} onClick={back}>
          <Icon icon={desk ? Desk01Icon : ArrowLeft02Icon} size={16} />
          {t(desk ? m.returnDesk : m.returnTower)}
        </button>
      )}
      {!near ? (
        <button
          type="button"
          className={primary}
          onClick={() => go("cabinet")}
          data-pocket-entry=""
        >
          <Icon icon={MusicNote03Icon} size={16} />
          {t(m.nearCabinet)}
        </button>
      ) : (
        <>
          <button
            type="button"
            className={quiet}
            onClick={() => go("album")}
            data-pocket-entry=""
          >
            <Icon icon={Album02Icon} size={17} />
            {t(m.album)}
          </button>
          <button
            type="button"
            className={primary}
            onClick={() => go("theatre")}
            data-pocket-play=""
          >
            <Icon icon={MusicNote03Icon} size={17} />
            <span className="flex flex-col items-start leading-tight">
              {t(m.musicBox)}
              <span className="text-xs font-normal">{t(m.seasonal)}</span>
            </span>
          </button>
        </>
      )}
    </div>
  );
}
