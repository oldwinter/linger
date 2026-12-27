import {
  Cancel01Icon,
  RefreshIcon,
  Maximize01Icon,
  Minimize01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { useT } from "@/i18n/use-translation";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import type { StudioApprovalDrawer as ApprovalDrawer } from "../live-studio/studio-approval-drawer";
import { usePrefersReducedMotion } from "../live-studio/queries";
import { AgentTowerStageController } from "./stage-controller";
import { overview, type Focus } from "./camera";
import {
  localSeason,
  localTime,
  themes,
  type Theme,
  type Day,
  type Season,
} from "./environment";
import { perks, type Perk } from "./fx";
import { homeId, type Layout, type Slot } from "./plan";
import { readOutfits, saveOutfits } from "./preferences";
import { outfits, type Outfit } from "./wardrobe";
import { statusColor } from "./tower-builder";
import { m } from "./tower.messages";
import { useTower } from "./use-tower";

const glass =
  "rounded-2xl border border-border bg-app-surface/75 text-app-ink shadow-lg backdrop-blur-md";
const pillBase =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const pill = pillBase + " hover:bg-app-hover";
const choice = (active: boolean) =>
  active ? pillBase + " bg-app-ink text-app-surface" : pill;
type Panel =
  | "theme"
  | "perks"
  | "outfit"
  | { decisionId: string }
  | "energy"
  | "layout"
  | null;
const roomPath = (tenant: string, id: string) =>
  "/t/" +
  encodeURIComponent(tenant) +
  "/rooms/" +
  encodeURIComponent(id) +
  "/chat";
function useTime() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(id);
  }, []);
  return now;
}
interface StudioProps {
  StudioApprovalDrawer: typeof ApprovalDrawer;
}
export default function AgentTowerView(props: StudioProps) {
  const { tenantId = "" } = useParams();
  return <Headquarters key={tenantId} tenant={tenantId} {...props} />;
}
function Headquarters({
  tenant,
  StudioApprovalDrawer,
}: { tenant: string } & StudioProps) {
  const t = useT(),
    { resolved } = useTheme(),
    location = useLocation();
  const simple = useInterfaceMode()?.simple ?? true;
  const [clothes, setClothes] = useState(() => readOutfits(tenant));
  const [layout, setLayout] = useState<Layout>("auto");
  const [style, setStyle] = useState<Theme | "auto">("auto");
  const [day, setDay] = useState<Day | "auto">("auto");
  const [season, setSeason] = useState<Season | "auto">("auto");
  const [perspective, setPerspective] = useState(false);
  const [zen, setZen] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [focus, setFocus] = useState<Focus>(overview);
  const [panel, setPanel] = useState<Panel>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const { building, inbox, metrics, routines, online, quota } = useTower(
    tenant,
    layout,
    clothes,
    simple,
  );
  const reduce = usePrefersReducedMotion(),
    now = useTime();
  const theme =
    style === "auto" ? (resolved === "dark" ? "midnight" : "loft") : style;
  const daylight =
    day === "auto" ? (theme === "midnight" ? "night" : localTime(now)) : day;
  const weather = season === "auto" ? localSeason(now) : season;
  const host = useRef<HTMLDivElement>(null),
    stage = useRef<AgentTowerStageController | null>(null);
  const pins = useRef(new Map<string, HTMLElement>());
  const actor = building.slots.find((s) => s.key === selected);
  const suite = building.suites.find((s) => s.id === focus.room);
  const current = focus.room
    ? suite
      ? { room: suite.id, floor: suite.floor }
      : overview
    : focus.floor !== null && focus.floor > building.roof
      ? overview
      : focus;
  const decision = actor?.decision
    ? inbox.decisions.find(
        (d) =>
          d?.decision_id === actor.decision &&
          d.card?.status === "pending" &&
          (!d.card.requester?.id || d.card.requester.id === actor.id),
      )
    : undefined;
  const approving = panel !== null && typeof panel === "object";
  const approveOpen =
    approving &&
    !!actor &&
    !!decision &&
    panel.decisionId === decision.decision_id;
  // An inbox refresh can remove this approval or replace it with a different one.
  if (approving && !approveOpen) setPanel(null);
  const popover = panel === "theme" || panel === "layout" || panel === "perks";
  const open = (next: Focus) => {
    setFocus(next);
    setPanel(next.floor === 0 ? "energy" : null);
    setSelected(null);
  };
  const select = (key: string | null) => {
    setSelected(key);
    setPanel(null);
  };
  useLayoutEffect(() => {
    if (!host.current) return;
    const fail = () => setFallback(true);
    try {
      const controller = new AgentTowerStageController(host.current, {
        focus: open,
        select,
        fail,
      });
      stage.current = controller;
      pins.current.forEach((el, key) => controller.bind(key, el));
      return () => {
        stage.current = null;
        controller.dispose();
      };
    } catch {
      fail();
    }
  }, []);
  useLayoutEffect(() => {
    stage.current?.updateScene({
      plan: building,
      theme,
      day: daylight,
      season: weather,
      simple,
      online,
      quota,
      perspective,
      focus: { floor: current.floor, room: current.room },
      reduce,
      selected,
    });
  }, [
    building,
    theme,
    daylight,
    weather,
    simple,
    online,
    quota,
    perspective,
    current.floor,
    current.room,
    reduce,
    selected,
  ]);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || approveOpen) return;
      if (panel) setPanel(null);
      else if (selected) setSelected(null);
      else if (zen) setZen(false);
      else if (current.floor !== null) setFocus(overview);
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [approveOpen, panel, selected, zen, current.floor]);
  function changeOutfit(id: string, outfit?: Outfit) {
    const next = { ...clothes };
    if (outfit) next[id] = outfit;
    else delete next[id];
    saveOutfits(tenant, next);
    setClothes(next);
    setPanel(null);
  }
  function hop(slot: Slot) {
    setFocus({ floor: slot.floor, room: slot.room });
    select(slot.key);
  }
  const toggle = (next: Panel) => {
    setPanel(panel === next ? null : next);
    setSelected(null);
  };
  const close = (
    <button
      type="button"
      aria-label={t(m.close)}
      data-voice-close=""
      className={pill}
      onClick={() => (panel ? setPanel(null) : select(null))}
    >
      <Icon icon={Cancel01Icon} size={16} />
    </button>
  );
  if (fallback)
    return (
      <section
        data-testid="agent-tower-webgl-fallback"
        className="m-auto flex flex-col items-center gap-4 rounded-2xl bg-app-surface p-6 text-app-ink"
      >
        <p>{t(m.fallback)}</p>
        <Link className={pill} to={location.pathname}>
          {t(m.back)}
        </Link>
      </section>
    );
  const optionLabel = (key: Theme | Season | Day | Layout) => t(m[key]);
  const group = <T extends Theme | Season | Day | Layout>(
    title: string,
    keys: readonly T[],
    value: T,
    set: (next: T) => void,
  ) => (
    <div className="flex flex-col gap-1">
      <span className="px-2 text-xs text-app-muted">{title}</span>
      <div className="flex flex-wrap">
        {keys.map((key) => (
          <button
            type="button"
            key={key}
            className={choice(key === value)}
            aria-pressed={key === value}
            onClick={() => set(key)}
          >
            {optionLabel(key)}
          </button>
        ))}
      </div>
    </div>
  );
  const layouts = group(
    t(m.building),
    ["auto", "loft", "tower"],
    layout,
    setLayout,
  );
  const energyName = t(simple ? m.energy : m.compute);
  const metric = metrics?.inference;
  const activeCard = actor && !approveOpen && (!panel || panel === "outfit");
  return (
    <section
      aria-label={t(m.title)}
      data-testid="agent-tower"
      className={
        (zen ? "fixed inset-0 z-50" : "relative h-full min-h-0 w-full flex-1") +
        " isolate overflow-hidden"
      }
      style={{ background: themes[theme].sky }}
      onPointerDownCapture={() => stage.current?.interact()}
      onKeyDownCapture={() => stage.current?.interact()}
    >
      <div ref={host} className="absolute inset-0" />
      {building.slots.map((s) => (
        <button
          key={s.key}
          type="button"
          className="absolute left-0 top-0 flex max-w-32 items-center gap-1 truncate rounded-full border border-white/20 bg-black/70 px-2 py-0.5 text-xs font-medium text-white shadow-sm hover:bg-black/85"
          hidden
          ref={(el) => {
            if (el) pins.current.set(s.key, el);
            else pins.current.delete(s.key);
            stage.current?.bind(s.key, el);
          }}
          onPointerEnter={() => stage.current?.highlight(s.key)}
          onPointerLeave={() => stage.current?.highlight(null)}
          onClick={() => select(s.key)}
          aria-pressed={selected === s.key}
          title={t(m[s.state])}
        >
          <span
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: statusColor(s.state) }}
          />
          <span className="truncate">{s.label}</span>
        </button>
      ))}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-2 p-2 sm:p-4">
        <div
          className={glass + " pointer-events-auto flex items-center gap-1 p-1"}
          aria-label={t(m.switchView)}
        >
          <span className={choice(true)}>3D</span>
          <Link className={pill} to={location.pathname}>
            2D
          </Link>
          <Link className={pill} to="#canvas">
            {t(cm.canvasViewTab)}
          </Link>
          <div className="hidden items-center border-l border-border pl-1 md:flex">
            {(["auto", "loft", "tower"] as const).map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={layout === k}
                className={choice(layout === k)}
                onClick={() => setLayout(k)}
              >
                {t(m[k])}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={pill + " md:hidden"}
            aria-label={t(m.building)}
            aria-expanded={panel === "layout"}
            onClick={() => toggle("layout")}
          >
            {t(m[layout])}
          </button>
        </div>
        <div className={glass + " pointer-events-auto flex items-center p-1"}>
          <button
            type="button"
            className={choice(panel === "theme")}
            aria-expanded={panel === "theme"}
            onClick={() => toggle("theme")}
          >
            {t(m.theme)}
          </button>
          <button
            type="button"
            className={choice(panel === "perks")}
            aria-expanded={panel === "perks"}
            onClick={() => toggle("perks")}
          >
            {t(m.perks)}
          </button>
          <button
            type="button"
            title={t(m.camera)}
            className={pill}
            aria-pressed={perspective}
            onClick={() => setPerspective(!perspective)}
          >
            {t(perspective ? m.cinema : m.iso)}
          </button>
          <button
            type="button"
            aria-label={t(m.reset)}
            className={pill}
            onClick={() => stage.current?.reset()}
          >
            <Icon icon={RefreshIcon} size={15} />
          </button>
          <button
            type="button"
            aria-label={t(zen ? m.exit : m.zen)}
            className={pill}
            onClick={() => setZen(!zen)}
          >
            <Icon icon={zen ? Minimize01Icon : Maximize01Icon} size={15} />
          </button>
        </div>
      </div>
      {!approveOpen && !popover && (
        <nav
          aria-label={t(m.directory)}
          className={
            glass +
            " absolute right-2 top-1/2 flex max-h-[60%] -translate-y-1/2 flex-col gap-1 overflow-y-auto p-1 sm:right-4"
          }
        >
          <button
            type="button"
            aria-pressed={current.floor === null}
            className={choice(current.floor === null)}
            onClick={() => stage.current?.reset()}
          >
            {t(m.all)}
          </button>
          {Array.from(
            { length: building.roof + 1 },
            (_, i) => building.roof - i,
          ).map((floor) => {
            const name =
              floor === building.roof
                ? t(m.garden)
                : floor === 0
                  ? energyName
                  : floor === 1
                    ? t(m.commons)
                    : t(m.floor, { number: floor });
            return (
              <div
                key={floor}
                className="flex shrink-0 flex-col items-stretch border-t border-border pt-1"
              >
                <button
                  type="button"
                  title={name}
                  aria-label={name}
                  aria-pressed={current.floor === floor && !current.room}
                  className={choice(current.floor === floor && !current.room)}
                  onClick={() => open({ floor, room: null })}
                >
                  {floor === building.roof ? "RT" : floor ? floor + "F" : "B1"}
                </button>
                {building.suites
                  .filter((r) => r.floor === floor)
                  .map((r) => (
                    <button
                      type="button"
                      key={r.id}
                      aria-label={r.title}
                      aria-pressed={current.room === r.id}
                      title={r.title}
                      className={choice(current.room === r.id) + " max-w-28"}
                      onClick={() => open({ floor, room: r.id })}
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: statusColor(r.state) }}
                      />
                      <span className="hidden truncate sm:block">
                        {r.title}
                      </span>
                    </button>
                  ))}
              </div>
            );
          })}
        </nav>
      )}
      {popover && (
        <aside
          className={
            glass +
            " absolute inset-x-2 top-28 z-10 flex max-h-[70%] flex-col gap-3 overflow-y-auto p-3 sm:left-auto sm:right-4 sm:top-16 sm:w-80"
          }
        >
          <header className="flex items-center justify-between pl-2 text-sm font-semibold">
            {t(
              panel === "theme"
                ? m.theme
                : panel === "layout"
                  ? m.building
                  : m.perks,
            )}
            {close}
          </header>
          {panel === "theme" ? (
            <>
              {group(
                t(m.materials),
                ["auto", "loft", "california", "minimal", "midnight"],
                style,
                setStyle,
              )}
              {group(
                t(m.clock),
                ["auto", "morning", "afternoon", "dusk", "night"],
                day,
                setDay,
              )}
              {group(
                t(m.season),
                ["auto", "spring", "summer", "autumn", "winter"],
                season,
                setSeason,
              )}
            </>
          ) : panel === "layout" ? (
            layouts
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {(Object.keys(perks) as Perk[]).map((k) => (
                <button
                  type="button"
                  key={k}
                  data-voice-risk="confirm"
                  className="flex flex-col items-center rounded-xl p-2 text-xs hover:bg-app-hover"
                  onClick={() => {
                    stage.current?.treat(k, null);
                    setPanel(null);
                  }}
                >
                  <img src={perks[k]} className="size-14" alt="" />
                  {t(m[k])}
                </button>
              ))}
            </div>
          )}
        </aside>
      )}
      {panel === "energy" && (
        <aside
          className={
            glass +
            " absolute bottom-4 left-4 flex w-60 flex-col gap-2 p-4 text-sm"
          }
        >
          <header className="flex items-center justify-between font-semibold">
            {energyName}
            {close}
          </header>
          <p>{t(online ? m.online : m.offline)}</p>
          <p>
            {t(m.routines)} · {routines}
          </p>
          {!simple && (
            <>
              {(
                [
                  [m.loaded, metric?.loaded_models?.length],
                  [m.slots, metric?.active_slots],
                  [m.rate, metric?.decode_tok_s],
                  [m.cache, metric?.kv_cache_used_pct],
                  [m.gpu, metrics?.hardware?.gpu?.util_pct],
                ] as const
              ).map(([key, value]) => (
                <div key={key.id} className="flex justify-between">
                  <span>{t(key)}</span>
                  {value ?? "—"}
                </div>
              ))}
              <Link
                className={choice(true)}
                to={
                  "/t/" +
                  encodeURIComponent(tenant) +
                  "/settings/resources?tab=hardware"
                }
              >
                {t(m.monitor)}
              </Link>
            </>
          )}
        </aside>
      )}
      {activeCard && (
        <aside
          data-testid="tower-card"
          className={
            glass +
            " absolute bottom-3 left-3 z-10 flex max-h-[75%] w-72 max-w-[75%] flex-col gap-3 overflow-y-auto p-3"
          }
        >
          <header className="flex items-center gap-2">
            <img
              src={outfits[actor.outfit].portrait}
              className="size-12 rounded-full"
              alt=""
            />
            <div className="min-w-0 flex-1">
              <h2 className="truncate font-semibold">{actor.label}</h2>
              <p className="text-xs text-app-muted">{t(m[actor.state])}</p>
            </div>
            {close}
          </header>
          {panel === "outfit" ? (
            <>
              <p className="text-xs">{t(m.wardrobe)}</p>
              <div className="grid grid-cols-4 gap-1">
                {(Object.keys(outfits) as Outfit[]).map((k) => (
                  <button
                    type="button"
                    key={k}
                    title={t(m[k])}
                    aria-pressed={actor.outfit === k}
                    className="rounded-xl p-1 hover:bg-app-hover"
                    data-voice-risk="confirm"
                    onClick={() => changeOutfit(actor.id, k)}
                  >
                    <img
                      src={outfits[k].portrait}
                      className="w-full"
                      alt={t(m[k])}
                    />
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={pill}
                data-voice-risk="confirm"
                onClick={() => changeOutfit(actor.id)}
              >
                {t(m.automatic)}
              </button>
            </>
          ) : (
            <>
              <canvas
                aria-label={t(m.peek)}
                ref={(el) => stage.current?.preview(el)}
                width={256}
                height={144}
                className="hidden w-full rounded-xl sm:block"
              />
              {actor.siblings.length > 1 && (
                <div className="flex flex-col gap-1" aria-label={t(m.siblings)}>
                  {actor.siblings.map((key) => {
                    const sibling = building.slots.find((s) => s.key === key)!;
                    return (
                      <button
                        type="button"
                        key={key}
                        aria-pressed={actor === sibling}
                        className={
                          actor === sibling
                            ? pillBase +
                              " bg-app-hover ring-1 ring-inset ring-border"
                            : pill
                        }
                        onClick={() => hop(sibling)}
                      >
                        <span className="truncate">
                          {sibling.label} ·{" "}
                          {
                            building.suites.find((r) => r.id === sibling.room)
                              ?.title
                          }
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {decision && (
                <button
                  type="button"
                  data-voice-risk="confirm"
                  className={choice(true)}
                  onClick={() => setPanel({ decisionId: decision.decision_id })}
                >
                  {t(m.handle)}
                </button>
              )}
              {actor.target && (
                <Link className={pill} to={roomPath(tenant, actor.target)}>
                  {t(m.enter)}
                </Link>
              )}
              <button
                type="button"
                className={pill}
                onClick={() => setPanel("outfit")}
              >
                {t(m.outfit)}
              </button>
              <div className="flex justify-center" aria-label={t(m.personal)}>
                {(["coffee", "whip"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    data-voice-risk="confirm"
                    className={pill}
                    onClick={() => stage.current?.treat(k, actor.key)}
                  >
                    <img src={perks[k]} alt="" className="size-5" />
                    {t(k === "coffee" ? m.buy : m.nudge)}
                  </button>
                ))}
              </div>
            </>
          )}
        </aside>
      )}
      {approveOpen && actor && decision && (
        <div className="absolute bottom-3 left-3 z-20 max-h-[75%] w-80 max-w-full overflow-y-auto">
          <StudioApprovalDrawer
            key={decision.decision_id}
            tenantId={tenant}
            agent={{
              actor_id: actor.id,
              avatar_key: "",
              display_name: actor.label,
              state: "needs_you",
              decision_id: decision.decision_id,
              room_id: decision.room_id,
              work_item_id: actor.work,
              error_streak: 0,
              compacting: false,
            }}
            onClose={() => setPanel(null)}
            onDecisionResolved={() => select(null)}
          />
        </div>
      )}
      {!selected && !panel && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
          {suite && suite.id !== homeId ? (
            <Link
              className={glass + " " + pill + " pointer-events-auto"}
              to={roomPath(tenant, suite.id)}
            >
              {suite.title} · {t(m.chats)}
            </Link>
          ) : (
            <span className={glass + " hidden px-4 py-2 text-xs sm:block"}>
              {t(quota ? m.lightRest : m.cameraHint)}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
