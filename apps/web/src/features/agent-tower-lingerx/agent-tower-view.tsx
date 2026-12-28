import {
  Album02Icon,
  Cancel01Icon,
  RefreshIcon,
  Maximize01Icon,
  Minimize01Icon,
  Moon02Icon,
  Sun01Icon,
  Shirt01Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
} from "react-router";
import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { figureKey, storeAgentAvatarKey } from "../rooms/members/agent-avatar";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import type { StudioApprovalDrawer as ApprovalDrawer } from "../live-studio/studio-approval-drawer";
import {
  buildStudioUrl,
  buildTowerHash,
  isUnmodifiedPrimaryClick,
  parseStudioHash,
  readStudioHistoryState,
  type StudioHistoryState,
  type StudioSelectionHandoff,
  type StudioSelectionStore,
} from "../live-studio/studio-hash";
import { usePrefersReducedMotion } from "../live-studio/queries";
import { AgentTowerStageController, nextApprovalKey } from "./stage-controller";
import type { LoadingProgress } from "./crew-director";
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
import { homeId, type Layout, type Slot, type State, type Suite } from "./plan";
import {
  readCharacterMode,
  readFigureOverrides,
  readOutfits,
  saveCharacterMode,
  saveFigureOverrides,
  saveOutfits,
  readStowed,
  saveStowed,
  type CharacterMode,
} from "./preferences";
import { FigurePicker } from "./figure-picker";
import type { Player } from "./pocket/album/seating";
import { deskIdentity, findDesk, pendingFor, type Desk } from "./pocket/return";
import PocketDialog from "./pocket/dialog";
import {
  CabinetButtons,
  DeskButtons,
  EnsembleButton,
  Portrait,
  SeatName,
  type Destination,
  type Stop,
} from "./pocket/controls";
import { outfits, type Outfit } from "./wardrobe";
import { statusColor } from "./tower-builder";
import { m } from "./tower.messages";
import { useTower } from "./use-tower";

const STATE_MESSAGES: Readonly<Record<State, Message<string>>> = {
  needs_you: m.needs_you,
  error: m.error,
  working: m.working,
  waiting_quota: m.waiting_quota,
  done: m.done,
  conference: m.conference,
  look_around: m.look_around,
  idle: m.idle,
};

function stateMessage(state: State): Message<string> {
  return Object.hasOwn(STATE_MESSAGES, state) ? STATE_MESSAGES[state] : m.idle;
}

const glass =
  "rounded-2xl border border-border bg-app-surface/75 text-app-ink shadow-lg backdrop-blur-md";
const pillBase =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-full px-3 py-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const pill = pillBase + " hover:bg-app-hover";
const compact =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-full px-1.5 text-xs font-medium hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring";
const choice = (active: boolean) =>
  active ? pillBase + " bg-app-ink text-app-surface" : pill;
type Panel =
  | "theme"
  | "perks"
  | "outfit"
  | { decisionId: string; roomId: string }
  | "energy"
  | "layout"
  | null;
interface Visit {
  stop: Stop | "checking";
  guest: string;
  seen?: Set<string>;
  originLocationKey?: string;
  originActorId?: string | null;
  originRoomId?: string | null;
}
interface ProvisionalOrigin {
  originActorId: string;
  originRoomId: string;
}
interface TowerPosition {
  focus: Focus;
  desk?: Desk;
  lastSlot?: Slot;
  provisional?: ProvisionalOrigin;
  zoom?: boolean;
  visit?: Visit;
}
function isUnidentifiedPreviewSlot(slot: Slot | undefined): boolean {
  return Boolean(slot && !slot.work && !slot.task && !slot.decision);
}
function roomOf(slot: Slot) {
  return { floor: slot.floor, room: slot.room };
}
function soloist(id?: string) {
  return id === "band_01" || id === "note_01" ? id : "beat_12";
}
const roomPath = (tenant: string, id: string) =>
  "/t/" +
  encodeURIComponent(tenant) +
  "/rooms/" +
  encodeURIComponent(id) +
  "/chat";
function useTime(enabled: boolean) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!enabled) return;
    setNow(new Date());
    const id = window.setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(id);
  }, [enabled]);
  return now;
}
function makeHandoffKey(
  locationKey: string,
  navigationType: string,
  actorId?: string | null,
  roomId?: string | null,
  cleared?: boolean,
  studioGen?: number,
) {
  return `${locationKey}\0${navigationType}\0${actorId ?? ""}\0${roomId ?? ""}\0${cleared ? "1" : "0"}\0${studioGen ?? ""}`;
}
interface StudioProps {
  StudioApprovalDrawer: typeof ApprovalDrawer;
  initialSelection?: StudioSelectionHandoff;
  onSelectionChange?: (selection: StudioSelectionHandoff) => void;
  selectionStore?: StudioSelectionStore;
}
export default function AgentTowerView(props: StudioProps) {
  const { tenantId = "" } = useParams();
  return <Headquarters key={tenantId} tenant={tenantId} {...props} />;
}
function Headquarters({
  tenant,
  StudioApprovalDrawer,
  initialSelection,
  onSelectionChange,
  selectionStore,
}: { tenant: string } & StudioProps) {
  const t = useT(),
    { resolved } = useTheme(),
    location = useLocation(),
    navigate = useNavigate(),
    navigationType = useNavigationType();
  const simple = useInterfaceMode()?.simple ?? true;
  const [clothes, setClothes] = useState(() => readOutfits(tenant));
  const [characterMode, setCharacterMode] = useState<CharacterMode>(() =>
    readCharacterMode(tenant),
  );
  const [figureOverrides, setFigureOverrides] = useState(() =>
    readFigureOverrides(tenant),
  );
  const [appearanceTab, setAppearanceTab] = useState<"minis" | "outfits">(() =>
    readCharacterMode(tenant) === "minis" ? "minis" : "outfits",
  );
  const [layout, setLayout] = useState<Layout>("auto");
  const [style, setStyle] = useState<Theme | "auto">("auto");
  const [day, setDay] = useState<Day | "auto">("auto");
  const [season, setSeason] = useState<Season | "auto">("auto");
  const [perspective, setPerspective] = useState(false);
  const [zen, setZen] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [position, setPosition] = useState<TowerPosition>({ focus: overview });
  const { focus, desk, visit, zoom = false } = position;
  const [panel, setPanel] = useState<Panel>(null);
  const [stowed, setStowed] = useState(() => readStowed(tenant));
  const [loading, setLoading] = useState<LoadingProgress>({
    loaded: 0,
    total: 0,
  });
  const [hiddenPins, setHiddenPins] = useState(0);
  const [pendingInvalidation, setPendingInvalidation] = useState<{
    seq: number;
    actorId: string | null;
    roomId: string;
    actorRemoved: boolean;
  } | null>(null);
  const lastHandledInvalidation = useRef(0);
  const explicitRoomSelection = useRef(false);
  const appliedHandoffKey = useRef<string | null>(null);
  const expectedSyncRef = useRef<{
    prevLocationKey: string;
    prevHash: string;
    hash: string;
    studioGen?: number;
    studioCleared?: boolean;
    pendingCanonical?: StudioSelectionHandoff;
  } | null>(null);
  const {
    building,
    inbox,
    metrics,
    routines,
    online,
    quota,
    canReview,
    visible = true,
    ready = true,
    fresh = true,
    snapshotActorIds,
    inboxReady = true,
    refreshDesks,
  } = useTower(tenant, layout, clothes, simple, figureOverrides);
  const reduce = usePrefersReducedMotion(),
    now = useTime(day === "auto" || season === "auto");
  const theme =
    style === "auto" ? (resolved === "dark" ? "midnight" : "loft") : style;
  const daylight =
    day === "auto" ? (theme === "midnight" ? "night" : localTime(now)) : day;
  const weather = season === "auto" ? localSeason(now) : season;
  const host = useRef<HTMLDivElement>(null),
    stage = useRef<AgentTowerStageController | null>(null);
  const surface = useRef<HTMLElement>(null);
  const pins = useRef(new Map<string, HTMLElement>());
  const parsedHash = parseStudioHash(location.hash);
  const historyState = readStudioHistoryState(location.state);
  // A provisional selection only remains owned while the active route still
  // belongs to its originating `(actor, room)` (so pushing a newer `#tower?actor=a&room=rb`
  // or `#tower?room=rb` before hydration completes is NEVER overwritten).
  const provisionalMatchesRoute =
    !position.provisional ||
    parsedHash.view !== "#tower" ||
    (parsedHash.selection.actorId === position.provisional.originActorId &&
      (parsedHash.selection.roomId ?? null) ===
        position.provisional.originRoomId);
  // Unconditionally validate route ownership for ANY desk (provisional or
  // validated/suspended): navigating via POP or PUSH to a different actor,
  // room, or explicitly cleared `#tower` immediately disowns the old desk so
  // obsolete cards and stale 2D handoffs can never leak under the newer URL.
  const routeDisagreesWithDesk =
    Boolean(desk) &&
    parsedHash.view === "#tower" &&
    ((parsedHash.hasSelectionParams &&
      (parsedHash.selection.actorId !== desk!.id ||
        (Boolean(parsedHash.selection.roomId) &&
          parsedHash.selection.roomId !== desk!.room))) ||
      (!parsedHash.hasSelectionParams && Boolean(historyState.studioCleared)));
  const deskMatchesRoute = !routeDisagreesWithDesk;
  const activeDesk = desk && deskMatchesRoute ? desk : undefined;
  const actorMissingFromSnapshot =
    !!activeDesk &&
    snapshotActorIds !== undefined &&
    !snapshotActorIds.has(activeDesk.id);
  const owner = activeDesk ? findDesk(building, activeDesk) : undefined;
  // When a previously validated active desk's room-activity query transiently
  // fails (`!ready`) while staying on the SAME route, keep the card mounted
  // strictly for the validated `(actor, room)` station (never falling back
  // across rooms to another room's slot for the same actor!).
  const sameRoomSuspendedSlot =
    !owner && activeDesk && !ready && !actorMissingFromSnapshot
      ? building.slots.find(
          (s) => s.id === activeDesk.id && s.room === activeDesk.room,
        )
      : undefined;
  const cachedSuspendedSlot =
    !owner &&
    !sameRoomSuspendedSlot &&
    activeDesk &&
    !ready &&
    !actorMissingFromSnapshot &&
    position.lastSlot &&
    position.lastSlot.id === activeDesk.id &&
    position.lastSlot.room === activeDesk.room
      ? position.lastSlot
      : undefined;
  const suspendedOwner = sameRoomSuspendedSlot ?? cachedSuspendedSlot;
  const isSuspendedDesk = !visit && !owner && Boolean(suspendedOwner);
  const actor = visit ? undefined : (owner ?? suspendedOwner);
  const selected = owner && !visit ? owner.key : null;
  const closeDesk = !!owner && !visit && zoom;
  const cabinet = visit?.stop === "cabinet";
  const checking = visit?.stop === "checking";
  const modal = visit?.stop === "album" || visit?.stop === "theatre";
  const closeup: "cabinet" | "desk" | undefined = cabinet
    ? "cabinet"
    : closeDesk
      ? "desk"
      : undefined;
  const physical = actor?.state === "conference" ? undefined : actor?.figure;
  const figure = actor && !stowed.has(actor.id) ? physical : undefined;
  const floors: Suite[][] = [];
  const rooms = new Map<string, Suite>();
  const floorApprovals = new Map<number, number>();
  const approvalSlots: Slot[] = [];
  for (const room of building.suites) {
    (floors[room.floor] ??= []).push(room);
    rooms.set(room.id, room);
  }
  for (const slot of building.slots) {
    if (
      canReview !== false &&
      pendingFor(slot, inbox.decisions) !== undefined
    ) {
      floorApprovals.set(slot.floor, (floorApprovals.get(slot.floor) ?? 0) + 1);
      approvalSlots.push(slot);
    }
  }
  const suite = focus.room ? rooms.get(focus.room) : undefined;
  const current =
    visit && (visit.stop === "cafe" || visit.stop === "cabinet")
      ? { floor: 1, room: null }
      : focus.room
        ? suite
          ? { room: suite.id, floor: suite.floor }
          : overview
        : focus.floor !== null && focus.floor > building.roof
          ? overview
          : focus;
  const pending =
    owner && canReview !== false
      ? pendingFor(owner, inbox.decisions)
      : undefined;
  const decision = actor ? pending : undefined;
  const approving = panel !== null && typeof panel === "object";
  const approveOpen =
    approving &&
    !!actor &&
    !!decision &&
    panel.decisionId === decision.decision_id &&
    panel.roomId === decision.room_id;
  // An inbox refresh can remove this approval or replace it with a different one.
  if ((approving && !approveOpen) || (panel === "outfit" && !actor)) {
    setPanel(null);
  }
  // Rebind a provisional selection (clicked from member_preview before ready,
  // or opened via actor/room-only URL handoff during `!fresh`) once
  // authoritative fresh data arrives, so work/task/decision identity is locked.
  const provisionalRebind =
    !visit &&
    Boolean(position.provisional) &&
    provisionalMatchesRoute &&
    !!activeDesk &&
    ready &&
    fresh;
  const provisionalHistoricalInvalidated =
    provisionalRebind &&
    navigationType === "POP" &&
    Boolean(
      selectionStore?.isEntryInvalidated(
        position.provisional?.originActorId ?? activeDesk.id,
        position.provisional?.originRoomId ?? activeDesk.room,
        historyState.studioGen ?? 0,
      ),
    );
  const authoritativeProvisionalSlot = provisionalRebind
    ? ((activeDesk.work || activeDesk.task || activeDesk.decision
        ? findDesk(building, activeDesk)
        : undefined) ??
      building.slots.find(
        (s) =>
          s.id === activeDesk.id &&
          s.room === activeDesk.room &&
          Boolean(s.work || s.task || s.decision),
      ) ??
      (provisionalHistoricalInvalidated
        ? undefined
        : (building.slots.find(
            (s) => s.id === activeDesk.id && s.room === activeDesk.room,
          ) ??
          building.slots.find(
            (s) =>
              s.id === activeDesk.id && Boolean(s.work || s.task || s.decision),
          ) ??
          building.slots.find((s) => s.id === activeDesk.id))))
    : undefined;

  // When a cross-room provisional URL replacement (`ra -> rb`) lands on `rb`
  // with `ready && fresh`, synchronously upgrade `position` during render so
  // React commits `URL=rb`, `store=rb`, card DOM, and 3D `selected` together
  // before any parent `useLayoutEffect` runs (zero intermediate empty-desk frame).
  const crossRoomProvisionalTarget =
    !visit &&
    Boolean(position.provisional) &&
    ready &&
    fresh &&
    parsedHash.view === "#tower" &&
    parsedHash.selection.actorId === position.provisional!.originActorId &&
    Boolean(parsedHash.selection.roomId) &&
    parsedHash.selection.roomId !== position.provisional!.originRoomId &&
    (snapshotActorIds === undefined ||
      snapshotActorIds.has(position.provisional!.originActorId))
      ? (building.slots.find(
          (s) =>
            s.id === position.provisional!.originActorId &&
            s.room === parsedHash.selection.roomId &&
            Boolean(s.work || s.task || s.decision),
        ) ??
        building.slots.find(
          (s) =>
            s.id === position.provisional!.originActorId &&
            s.room === parsedHash.selection.roomId,
        ))
      : undefined;

  // A suspended activity query briefly has no running tasks. Keep the desk
  // identity, not the disappearing projection, until we have a fresh read.
  // For provisional selections, defer `!owner` invalidation until `ready && fresh`
  // so warm-cache room removal before activity settles never destroys recovery.
  // Authoritative actor removal ALWAYS takes precedence over provisional recovery.
  const provisionalRecovering =
    provisionalRebind &&
    Boolean(authoritativeProvisionalSlot) &&
    !actorMissingFromSnapshot;
  const deskMissing = !owner && (position.provisional ? ready && fresh : ready);
  const deskRemoved =
    !visit &&
    !!activeDesk &&
    provisionalMatchesRoute &&
    (actorMissingFromSnapshot || (!provisionalRecovering && deskMissing));
  const roomRemoved =
    !visit &&
    !activeDesk &&
    Boolean(focus.room) &&
    !suite &&
    ready &&
    fresh &&
    explicitRoomSelection.current;
  if (crossRoomProvisionalTarget) {
    setPosition({
      ...position,
      focus: roomOf(crossRoomProvisionalTarget),
      desk: deskIdentity(crossRoomProvisionalTarget),
      lastSlot: crossRoomProvisionalTarget,
      provisional: undefined,
    });
  } else if (!visible && activeDesk && !visit && !fallback) {
    setPanel(null);
    setPosition({
      ...position,
      visit: {
        stop: "checking",
        guest: soloist(),
        originLocationKey: location.key,
        originActorId: activeDesk.id,
        originRoomId: activeDesk.room,
      },
    });
  } else if (deskRemoved) {
    setPosition({
      focus: suite && !actorMissingFromSnapshot ? focus : overview,
    });
    setPanel(null);
    setPendingInvalidation((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      actorId: activeDesk.id,
      roomId: activeDesk.room,
      actorRemoved: actorMissingFromSnapshot,
    }));
  } else if (roomRemoved) {
    setPosition({ focus: overview });
    setPanel(null);
    setPendingInvalidation((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      actorId: null,
      roomId: focus.room!,
      actorRemoved: false,
    }));
  }
  const inboxIds = () => new Set(inbox.decisions.map((d) => d.decision_id));
  if (visit && !checking && !visit.seen && inboxReady) {
    setPosition({ ...position, visit: { ...visit, seen: inboxIds() } });
  }
  const replaceTowerUrl = (targetHash: string, state?: StudioHistoryState) => {
    if (parsedHash.view !== "#tower") return;
    const prevState = readStudioHistoryState(location.state);
    if (
      location.hash === targetHash &&
      prevState.studioGen === state?.studioGen &&
      Boolean(prevState.studioCleared) === Boolean(state?.studioCleared)
    ) {
      return;
    }
    expectedSyncRef.current = {
      prevLocationKey: location.key,
      prevHash: location.hash,
      hash: targetHash,
      studioGen: state?.studioGen,
      studioCleared: state?.studioCleared,
    };
    void navigate(buildStudioUrl(location, targetHash), {
      replace: true,
      state,
    });
  };
  const syncSelection = (next: StudioSelectionHandoff) => {
    selectionStore?.set(next);
    onSelectionChange?.(next);
  };
  const popover = panel === "theme" || panel === "layout" || panel === "perks";
  const open = (next: Focus) => {
    const nextSel: StudioSelectionHandoff = {
      actorId: null,
      roomId: next.room ?? null,
    };
    explicitRoomSelection.current = Boolean(next.room);
    setPosition({ focus: next });
    setPanel(next.floor === 0 ? "energy" : null);
    syncSelection(nextSel);
    replaceTowerUrl(
      buildTowerHash(nextSel),
      nextSel.roomId
        ? { studioGen: selectionStore?.currentGen() ?? 0 }
        : { studioCleared: true },
    );
  };
  const select = (key: string | null, next = focus) => {
    const slot = key ? building.slots.find((s) => s.key === key) : undefined;
    if (visit && !slot) return;
    const nextActor = slot?.id ?? null;
    const nextRoom = slot?.room ?? next.room ?? null;
    const nextSel: StudioSelectionHandoff = {
      actorId: nextActor,
      roomId: nextRoom,
    };
    explicitRoomSelection.current = Boolean(!nextActor && nextRoom);
    setPosition({
      focus: next,
      desk: slot ? deskIdentity(slot) : undefined,
      lastSlot: slot,
      // Only genuinely unidentified preview desks (no work/task/decision ID)
      // need provisional rebinding; explicit active desks stay pinned.
      provisional:
        slot && isUnidentifiedPreviewSlot(slot) && !(ready && fresh)
          ? { originActorId: slot.id, originRoomId: slot.room }
          : undefined,
    });
    setPanel(null);
    syncSelection(nextSel);
    replaceTowerUrl(
      buildTowerHash(nextSel),
      nextActor || nextRoom
        ? { studioGen: selectionStore?.currentGen() ?? 0 }
        : { studioCleared: true },
    );
  };
  const jumpNextApproval = () => {
    if (!approvalSlots.length) return;
    const currentIdx = approvalSlots.findIndex((s) => s.key === selected);
    const nextSlot = approvalSlots[(currentIdx + 1) % approvalSlots.length]!;
    select(nextSlot.key, roomOf(nextSlot));
  };
  const resolvedSelection =
    initialSelection ??
    (parsedHash.hasSelectionParams ? parsedHash.selection : undefined);
  const handoffKey = makeHandoffKey(
    location.key,
    navigationType,
    resolvedSelection?.actorId,
    resolvedSelection?.roomId,
    Boolean(historyState.studioCleared && !parsedHash.hasSelectionParams),
    historyState.studioGen,
  );
  // Commit provisional rebinding atomically before paint: when the URL hash
  // changes across rooms (`ra -> rb`), queue `navigate(..., { replace: true })`
  // first; on the commit where `useLocation().hash` transitions to `rb`,
  // `crossRoomProvisionalTarget` has already updated `position` synchronously
  // during render, so `selectionStore.set` here aligns URL, store, card DOM,
  // and 3D scene selection before any parent `useLayoutEffect` runs.
  useLayoutEffect(() => {
    const expected = expectedSyncRef.current;
    if (
      expected?.pendingCanonical &&
      location.hash === expected.hash &&
      historyState.studioGen === expected.studioGen &&
      Boolean(historyState.studioCleared) === Boolean(expected.studioCleared)
    ) {
      const canonical = expected.pendingCanonical;
      expected.pendingCanonical = undefined;
      selectionStore?.set(canonical);
      return;
    }
    // Discard stale local desk and obsolete store state whenever ordinary
    // navigation (POP or PUSH) moves the route away from the currently held
    // desk (including during `!ready` activity failures without visibility change).
    if (desk && routeDisagreesWithDesk && !visit) {
      const expectedOwnHash = buildTowerHash({
        actorId: desk.id,
        roomId: desk.room,
      });
      if (expected?.hash !== expectedOwnHash && !expected?.pendingCanonical) {
        const currentStore = selectionStore?.get();
        if (
          currentStore?.actorId === desk.id &&
          (!currentStore.roomId || currentStore.roomId === desk.room)
        ) {
          selectionStore?.set({ actorId: null, roomId: null });
        }
        setPosition((prev) =>
          prev.desk === desk && !prev.visit ? { focus: overview } : prev,
        );
        return;
      }
    }
    if (
      !provisionalRebind ||
      !authoritativeProvisionalSlot ||
      actorMissingFromSnapshot ||
      !position.provisional
    ) {
      return;
    }
    const { originActorId, originRoomId } = position.provisional;
    const currentHash = parseStudioHash(location.hash);
    if (
      currentHash.view === "#tower" &&
      (currentHash.selection.actorId !== originActorId ||
        (currentHash.selection.roomId ?? null) !== originRoomId)
    ) {
      return;
    }
    const canonical: StudioSelectionHandoff = {
      actorId: authoritativeProvisionalSlot.id,
      roomId: authoritativeProvisionalSlot.room,
    };
    const nextFocus = roomOf(authoritativeProvisionalSlot);
    const nextDesk = deskIdentity(authoritativeProvisionalSlot);
    if (currentHash.view === "#tower") {
      const canonicalHash = buildTowerHash(canonical);
      const nextGen = Math.max(
        historyState.studioGen ?? 0,
        selectionStore?.currentGen() ?? 0,
      );
      if (location.hash !== canonicalHash) {
        expectedSyncRef.current = {
          prevLocationKey: location.key,
          prevHash: location.hash,
          hash: canonicalHash,
          studioGen: nextGen,
          pendingCanonical: canonical,
        };
        void navigate(buildStudioUrl(location, canonicalHash), {
          replace: true,
          state: { studioGen: nextGen } satisfies StudioHistoryState,
        });
        return;
      }
      if (historyState.studioGen !== nextGen || historyState.studioCleared) {
        expectedSyncRef.current = {
          prevLocationKey: location.key,
          prevHash: location.hash,
          hash: canonicalHash,
          studioGen: nextGen,
        };
        void navigate(buildStudioUrl(location, canonicalHash), {
          replace: true,
          state: { studioGen: nextGen } satisfies StudioHistoryState,
        });
      }
    }
    setPosition((prev) => ({
      ...prev,
      focus: nextFocus,
      desk: nextDesk,
      lastSlot: authoritativeProvisionalSlot,
      provisional: undefined,
    }));
    selectionStore?.set(canonical);
  }, [
    actorMissingFromSnapshot,
    authoritativeProvisionalSlot,
    desk,
    historyState.studioCleared,
    historyState.studioGen,
    location,
    location.hash,
    navigate,
    position.provisional,
    provisionalRebind,
    routeDisagreesWithDesk,
    selectionStore,
    visit,
  ]);
  // Consume each desk/actor/room invalidation strictly ONCE and ONLY mutate
  // store/URL if they still belong to the invalidated target (never stripping
  // an unrelated newer pending navigation such as #tower?actor=b&room=rb).
  useEffect(() => {
    if (
      !pendingInvalidation ||
      pendingInvalidation.seq === lastHandledInvalidation.current
    ) {
      return;
    }
    lastHandledInvalidation.current = pendingInvalidation.seq;
    explicitRoomSelection.current = false;
    const { actorId, roomId, actorRemoved } = pendingInvalidation;
    if (actorId) {
      selectionStore?.markInvalidated(actorId, roomId);
      const currentStore = selectionStore?.get();
      if (
        currentStore?.actorId === actorId &&
        (actorRemoved || !currentStore.roomId || currentStore.roomId === roomId)
      ) {
        selectionStore?.set({ actorId: null, roomId: null });
      }
      const currentHash = parseStudioHash(location.hash);
      if (
        currentHash.view === "#tower" &&
        currentHash.selection.actorId === actorId &&
        (actorRemoved ||
          !currentHash.selection.roomId ||
          currentHash.selection.roomId === roomId)
      ) {
        expectedSyncRef.current = {
          prevLocationKey: location.key,
          prevHash: location.hash,
          hash: "#tower",
          studioCleared: true,
        };
        void navigate(buildStudioUrl(location, "#tower"), {
          replace: true,
          state: { studioCleared: true } satisfies StudioHistoryState,
        });
      }
    } else {
      const currentStore = selectionStore?.get();
      if (!currentStore?.actorId && currentStore?.roomId === roomId) {
        selectionStore?.set({ actorId: null, roomId: null });
      }
      const currentHash = parseStudioHash(location.hash);
      if (
        currentHash.view === "#tower" &&
        !currentHash.selection.actorId &&
        currentHash.selection.roomId === roomId
      ) {
        expectedSyncRef.current = {
          prevLocationKey: location.key,
          prevHash: location.hash,
          hash: "#tower",
          studioCleared: true,
        };
        void navigate(buildStudioUrl(location, "#tower"), {
          replace: true,
          state: { studioCleared: true } satisfies StudioHistoryState,
        });
      }
    }
  }, [location, location.hash, navigate, pendingInvalidation, selectionStore]);
  useEffect(() => {
    const expected = expectedSyncRef.current;
    if (expected !== null) {
      if (
        location.hash === expected.hash &&
        historyState.studioGen === expected.studioGen &&
        Boolean(historyState.studioCleared) === Boolean(expected.studioCleared)
      ) {
        expectedSyncRef.current = null;
        appliedHandoffKey.current = handoffKey;
        return;
      }
      if (
        location.key === expected.prevLocationKey &&
        location.hash === expected.prevHash
      ) {
        // Wait for our own queued `replace: true` navigation to commit before
        // reconciling against intermediate parent selection updates.
        return;
      }
      expectedSyncRef.current = null;
    }
    const targetActor = resolvedSelection?.actorId;
    const targetRoom = resolvedSelection?.roomId;
    const isClearedEntry =
      Boolean(historyState.studioCleared) && !parsedHash.hasSelectionParams;
    if (!targetActor && !targetRoom) {
      if (isClearedEntry && appliedHandoffKey.current !== handoffKey) {
        appliedHandoffKey.current = handoffKey;
        explicitRoomSelection.current = false;
        setPosition((prev) =>
          !prev.desk &&
          prev.focus.floor === null &&
          prev.focus.room === null &&
          !prev.visit
            ? prev
            : { focus: overview },
        );
        selectionStore?.set({ actorId: null, roomId: null });
      } else {
        appliedHandoffKey.current = handoffKey;
      }
      return;
    }
    if (appliedHandoffKey.current === handoffKey) return;
    // Wait until ALL station-producing sources have succeeded so provisional
    // `member_preview` desks or failed fetches never lock the wrong desk.
    if (!ready) return;

    const liveSlots =
      snapshotActorIds === undefined
        ? building.slots
        : building.slots.filter((s) => snapshotActorIds.has(s.id));
    const currentValidOwner =
      owner &&
      (snapshotActorIds === undefined || snapshotActorIds.has(owner.id))
        ? owner
        : undefined;
    const ownerMatchesTarget =
      currentValidOwner &&
      targetActor &&
      currentValidOwner.id === targetActor &&
      (targetRoom
        ? currentValidOwner.room === targetRoom
        : currentValidOwner.room !== homeId);
    const exactSlot = targetActor
      ? ownerMatchesTarget
        ? currentValidOwner
        : targetRoom
          ? liveSlots.find((s) => s.id === targetActor && s.room === targetRoom)
          : liveSlots.find((s) => s.id === targetActor && s.room !== homeId)
      : undefined;
    const fallbackSlot = targetActor
      ? liveSlots.find((s) => s.id === targetActor)
      : undefined;
    const matchingRoom = targetRoom
      ? building.suites.find((s) => s.id === targetRoom && s.id !== homeId)
      : undefined;

    // If a warm-cache background refetch is still in flight (`!fresh`), wait
    // before falling back to an alternate room or rejecting a missing target.
    if (!fresh) {
      if (targetActor && !exactSlot) return;
      if (!targetActor && targetRoom && !matchingRoom) return;
    }
    appliedHandoffKey.current = handoffKey;

    const entryGen = historyState.studioGen ?? 0;
    const currentGen = selectionStore?.currentGen() ?? 0;

    // Check historical invalidation against the ORIGINAL `(actor, room)` from
    // the popped URL BEFORE falling back to an alternate room (so deleting the
    // original room cannot bypass an earlier invalidation on POP).
    const originalStationInvalidated =
      navigationType === "POP" &&
      Boolean(targetActor) &&
      Boolean(targetRoom) &&
      Boolean(
        selectionStore?.isEntryInvalidated(targetActor!, targetRoom, entryGen),
      ) &&
      (!exactSlot ||
        (!exactSlot.work && !exactSlot.task && !exactSlot.decision));

    const chosenSlot = originalStationInvalidated
      ? undefined
      : (exactSlot ?? fallbackSlot);

    // Only reject older POP (Back/Forward/remount) entries for an invalidated
    // (actor, room) workstation when the actor now has only an idle replacement.
    // Fresh untagged PUSH/REPLACE navigations represent brand-new user intent
    // and are accepted & stamped with the current generation.
    const invalidatedIdle =
      originalStationInvalidated ||
      (navigationType === "POP" &&
        Boolean(targetActor) &&
        Boolean(
          selectionStore?.isEntryInvalidated(
            targetActor!,
            chosenSlot?.room ?? targetRoom,
            entryGen,
          ),
        ) &&
        (!chosenSlot ||
          (!chosenSlot.work && !chosenSlot.task && !chosenSlot.decision)));

    if (chosenSlot && !invalidatedIdle) {
      explicitRoomSelection.current = false;
      const canonical: StudioSelectionHandoff = {
        actorId: chosenSlot.id,
        roomId: chosenSlot.room,
      };
      // URL handoffs specify `(actor, room)` only, never a specific work ID:
      // while `!fresh`, keep them provisional so a stale work ID replaced by
      // a fresh active task on refetch rebinds smoothly instead of clearing.
      const provisionalOrigin: ProvisionalOrigin | undefined = !fresh
        ? { originActorId: chosenSlot.id, originRoomId: chosenSlot.room }
        : undefined;
      setPosition((prev) =>
        !prev.visit &&
        prev.desk?.id === chosenSlot.id &&
        prev.desk.room === chosenSlot.room &&
        prev.desk.work === chosenSlot.work &&
        prev.desk.task === chosenSlot.task &&
        prev.desk.decision === chosenSlot.decision &&
        prev.lastSlot?.key === chosenSlot.key &&
        prev.provisional?.originActorId === provisionalOrigin?.originActorId &&
        prev.provisional?.originRoomId === provisionalOrigin?.originRoomId
          ? prev
          : {
              focus: roomOf(chosenSlot),
              desk: deskIdentity(chosenSlot),
              lastSlot: chosenSlot,
              ...(provisionalOrigin ? { provisional: provisionalOrigin } : {}),
            },
      );
      selectionStore?.set(canonical);
      const currentHash = parseStudioHash(location.hash);
      if (currentHash.view === "#tower") {
        const canonicalHash = buildTowerHash(canonical);
        const targetGen = Math.max(entryGen, currentGen);
        const needsGenStamp =
          navigationType !== "POP" &&
          historyState.studioGen === undefined &&
          currentGen > 0;
        if (location.hash !== canonicalHash || needsGenStamp) {
          expectedSyncRef.current = {
            prevLocationKey: location.key,
            prevHash: location.hash,
            hash: canonicalHash,
            studioGen: targetGen,
          };
          void navigate(buildStudioUrl(location, canonicalHash), {
            replace: true,
            state: {
              studioGen: targetGen,
            } satisfies StudioHistoryState,
          });
        }
      }
      return;
    }

    if (!targetActor && matchingRoom) {
      explicitRoomSelection.current = true;
      const canonical: StudioSelectionHandoff = {
        actorId: null,
        roomId: matchingRoom.id,
      };
      setPosition((prev) =>
        !prev.desk &&
        prev.focus.floor === matchingRoom.floor &&
        prev.focus.room === matchingRoom.id
          ? prev
          : { focus: { floor: matchingRoom.floor, room: matchingRoom.id } },
      );
      selectionStore?.set(canonical);
      const currentHash = parseStudioHash(location.hash);
      if (currentHash.view === "#tower") {
        const canonicalHash = buildTowerHash(canonical);
        const targetGen = Math.max(entryGen, currentGen);
        const needsGenStamp =
          navigationType !== "POP" &&
          historyState.studioGen === undefined &&
          currentGen > 0;
        if (location.hash !== canonicalHash || needsGenStamp) {
          expectedSyncRef.current = {
            prevLocationKey: location.key,
            prevHash: location.hash,
            hash: canonicalHash,
            studioGen: targetGen,
          };
          void navigate(buildStudioUrl(location, canonicalHash), {
            replace: true,
            state: {
              studioGen: targetGen,
            } satisfies StudioHistoryState,
          });
        }
      }
      return;
    }

    // Rejected handoff (actor absent, room absent, or invalidated history entry):
    // clear local card, shared selection store, and stale URL params together.
    explicitRoomSelection.current = false;
    setPosition((prev) =>
      !prev.desk &&
      prev.focus.floor === null &&
      prev.focus.room === null &&
      !prev.visit
        ? prev
        : { focus: overview },
    );
    selectionStore?.set({ actorId: null, roomId: null });
    const currentHash = parseStudioHash(location.hash);
    if (currentHash.view === "#tower" && currentHash.hasSelectionParams) {
      expectedSyncRef.current = {
        prevLocationKey: location.key,
        prevHash: location.hash,
        hash: "#tower",
        studioCleared: true,
      };
      void navigate(buildStudioUrl(location, "#tower"), {
        replace: true,
        state: { studioCleared: true } satisfies StudioHistoryState,
      });
    }
  }, [
    building.slots,
    building.suites,
    fresh,
    handoffKey,
    historyState.studioCleared,
    historyState.studioGen,
    location,
    location.hash,
    navigate,
    navigationType,
    owner,
    parsedHash.hasSelectionParams,
    ready,
    resolvedSelection?.actorId,
    resolvedSelection?.roomId,
    selectionStore,
    snapshotActorIds,
  ]);
  const slotKeys = building.slots.map((s) => s.key).join("\0");
  const pinRefs = useMemo(() => {
    const map = new Map<string, (el: HTMLButtonElement | null) => void>();
    if (!slotKeys) return map;
    for (const key of slotKeys.split("\0")) {
      map.set(key, (el) => {
        if (el) pins.current.set(key, el);
        else pins.current.delete(key);
        stage.current?.bind(key, el);
      });
    }
    return map;
  }, [slotKeys]);
  function travel(target: Destination, guest?: string) {
    if (approveOpen) return;
    setPanel(null);
    if (target === "desk") {
      if (owner)
        setPosition({
          focus: roomOf(owner),
          desk,
          lastSlot: owner,
          ...(position.provisional
            ? { provisional: position.provisional }
            : {}),
          zoom: true,
        });
      return;
    }
    setPosition({
      focus: owner ? roomOf(owner) : focus,
      desk: owner ? deskIdentity(owner) : desk,
      lastSlot: owner ?? position.lastSlot,
      ...(position.provisional ? { provisional: position.provisional } : {}),
      visit: {
        stop: target,
        guest: soloist(guest ?? visit?.guest ?? owner?.figure),
        seen: visit?.seen ?? (inboxReady ? inboxIds() : undefined),
      },
    });
  }
  function leave() {
    if (!visit || visit.stop === "checking") return;
    const originLocationKey = location.key;
    setPosition((current) => {
      if (current.visit !== visit) return current;
      return {
        ...current,
        visit:
          (!current.desk && !current.focus.room) || fallback
            ? undefined
            : {
                ...visit,
                stop: "checking",
                originLocationKey,
                originActorId: current.desk?.id ?? null,
                originRoomId: current.desk?.room ?? current.focus.room ?? null,
              },
      };
    });
  }
  const refresh = useEffectEvent(() => refreshDesks());
  const onRefreshFailed = useEffectEvent(
    (
      originLocationKey: string | undefined,
      originActorId: string | null,
      originRoomId: string | null,
    ): "clear-all" | "clear-obsolete" | "preserve-same-station" => {
      const currentHash = parseStudioHash(location.hash);
      const entryMatchesOrigin =
        !originLocationKey || location.key === originLocationKey;
      const routeMatchesOrigin =
        currentHash.view === "#tower" &&
        currentHash.hasSelectionParams &&
        (originActorId
          ? currentHash.selection.actorId === originActorId &&
            (!currentHash.selection.roomId ||
              currentHash.selection.roomId === originRoomId)
          : Boolean(
              originRoomId &&
              !currentHash.selection.actorId &&
              currentHash.selection.roomId === originRoomId,
            ));
      // User navigated Back/Forward to a DIFFERENT history entry for the SAME
      // station (`A -> B -> A` Back twice): preserve its card, store, and URL.
      if (!entryMatchesOrigin && routeMatchesOrigin) {
        return "preserve-same-station";
      }
      explicitRoomSelection.current = false;
      const currentStore = selectionStore?.get();
      const storeMatchesOrigin = originActorId
        ? currentStore?.actorId === originActorId &&
          (!currentStore.roomId || currentStore.roomId === originRoomId)
        : Boolean(
            originRoomId &&
            !currentStore?.actorId &&
            currentStore?.roomId === originRoomId,
          );
      if (storeMatchesOrigin) {
        selectionStore?.set({ actorId: null, roomId: null });
      }
      // User already navigated to a DIFFERENT destination (e.g. B or room-only
      // rb) while readiness was blocked: clear the obsolete A desk & store
      // without touching the newer destination's URL.
      if (!entryMatchesOrigin) {
        return "clear-obsolete";
      }
      if (routeMatchesOrigin) {
        expectedSyncRef.current = {
          prevLocationKey: location.key,
          prevHash: location.hash,
          hash: "#tower",
          studioCleared: true,
        };
        void navigate(buildStudioUrl(location, "#tower"), {
          replace: true,
          state: { studioCleared: true } satisfies StudioHistoryState,
        });
      }
      return "clear-all";
    },
  );
  useEffect(() => {
    if (visit?.stop !== "checking" || !visible || fallback) return;
    let active = true;
    const originLocationKey = visit.originLocationKey;
    const originActorId = visit.originActorId ?? null;
    const originRoomId = visit.originRoomId ?? null;
    void refresh()
      .catch(() => false)
      .then((ok) => {
        if (!active) return;
        // A late response belongs to one return, even if another desk
        // entered the same checking state before React committed it.
        const disposition = ok
          ? "preserve-same-station"
          : onRefreshFailed(originLocationKey, originActorId, originRoomId);
        setPosition((current) => {
          if (current.visit !== visit) return current;
          return disposition === "preserve-same-station"
            ? { ...current, visit: undefined }
            : { focus: overview };
        });
      });
    return () => {
      active = false;
    };
  }, [visit, visible, fallback]);
  function toggleStowed() {
    if (!actor || !physical) return;
    const next = new Set(stowed);
    if (next.has(actor.id)) next.delete(actor.id);
    else next.add(actor.id);
    saveStowed(tenant, next);
    setStowed(next);
  }
  const onFocus = useEffectEvent(open);
  const onSelect = useEffectEvent(select);
  const onPocket = useEffectEvent(travel);
  // Travelling unmounts the launching button. Restore its replacement in
  // the current view, even when the return seat acquired a different key.
  const destination = visit?.stop ?? closeup;
  const previous = useRef(destination);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = destination;
    if (from === destination || modal || destination === "checking") return;
    const button = surface.current?.querySelector<HTMLElement>(
      from === "desk" || destination === "desk"
        ? "[data-pocket-zoom]"
        : "[data-pocket-entry]",
    );
    button?.focus({ preventScroll: true });
  }, [destination, modal]);
  useLayoutEffect(() => {
    if (!host.current) return;
    const fail = () => setFallback(true);
    try {
      const events = {
        focus: (next: Focus) => onFocus(next),
        select: (key: string | null) => onSelect(key),
        pocket: (target: Destination) => onPocket(target),
        loading: (progress: LoadingProgress) => setLoading(progress),
        overflow: (count: number) => setHiddenPins(count),
        fail,
      };
      const controller = new AgentTowerStageController(host.current, events);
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
    const scene = {
      plan: building,
      theme,
      day: daylight,
      season: weather,
      simple,
      online,
      quota,
      perspective,
      focus: { floor: current.floor, room: current.room },
      characterMode,
      stowed,
      controls: Array.from(
        surface.current?.querySelectorAll("[data-tower-overlay]") ?? [],
      ),
      reduce,
      selected,
      pocket: { figure, closeup, suspended: modal || fallback || checking },
    };
    stage.current?.updateScene(scene);
  }, [
    building,
    theme,
    daylight,
    weather,
    simple,
    online,
    quota,
    perspective,
    characterMode,
    stowed,
    current.floor,
    current.room,
    panel,
    zen,
    reduce,
    selected,
    figure,
    closeup,
    modal,
    checking,
    fallback,
  ]);
  const exitCloseDesk = () =>
    setPosition({
      focus,
      desk,
      lastSlot: owner ?? position.lastSlot,
      ...(position.provisional ? { provisional: position.provisional } : {}),
    });
  const escapeAction = useEffectEvent(() => {
    if (panel) setPanel(null);
    else if (closeDesk) exitCloseDesk();
    else if (checking) open(overview);
    else if (visit) leave();
    else if (selected || isSuspendedDesk) select(null);
    else if (zen) setZen(false);
    else if (current.floor !== null) open(overview);
    else return false;
    return true;
  });
  const nextApprovalAction = useEffectEvent(() => {
    if (!approvalSlots.length || closeup || visit || approveOpen || modal)
      return false;
    jumpNextApproval();
    return true;
  });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !e.isComposing &&
        !approveOpen &&
        !modal &&
        !hasOpenModalDialog()
      ) {
        if (escapeAction()) e.preventDefault();
        return;
      }
      if (!approveOpen && !modal && nextApprovalKey(e)) {
        if (nextApprovalAction()) e.preventDefault();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [approveOpen, modal]);
  function changeOutfit(id: string, outfit?: Outfit) {
    const next = { ...clothes };
    if (outfit) next[id] = outfit;
    else delete next[id];
    saveOutfits(tenant, next);
    setClothes(next);
    setPanel(null);
  }
  function changeCharacterMode(nextMode: CharacterMode) {
    saveCharacterMode(tenant, nextMode);
    setCharacterMode(nextMode);
  }
  function changeFigure(actorId: string, figureId?: Player) {
    const next = { ...figureOverrides };
    if (figureId) {
      next[actorId] = figureId;
      storeAgentAvatarKey(actorId, figureKey(figureId));
    } else {
      delete next[actorId];
    }
    saveFigureOverrides(tenant, next);
    setFigureOverrides(next);
  }
  function openAppearancePanel(tab?: "minis" | "outfits") {
    setAppearanceTab(tab ?? (characterMode === "minis" ? "minis" : "outfits"));
    setPanel("outfit");
  }
  function hop(slot: Slot) {
    select(slot.key, roomOf(slot));
  }
  // Keep canonical desk identity intact while Theme/Perks/Building popover
  // overlays hide the card (`activeCard` already gates on `!panel`).
  const toggle = (next: Panel) => {
    setPanel(panel === next ? null : next);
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
  const sceneDialog = visit &&
    (visit.stop === "album" || visit.stop === "theatre") && (
      <PocketDialog
        view={visit.stop}
        guest={visit.guest}
        figure={owner?.figure}
        season={weather}
        reduce={reduce}
        notify={
          canReview !== false &&
          !!visit.seen &&
          inbox.decisions.some(
            (d) =>
              d?.card?.status === "pending" &&
              !d.snoozed &&
              (!desk || d === pending) &&
              !visit.seen?.has(d.decision_id),
          )
        }
        hasDesk={!!desk}
        onClose={leave}
        onPlay={(id) => travel("theatre", id)}
      />
    );
  const buttons = (
    <CabinetButtons
      near={fallback || cabinet}
      desk={!!desk}
      back={fallback ? undefined : leave}
      go={travel}
    />
  );
  if (fallback)
    return (
      <section
        ref={surface}
        data-testid="agent-tower-webgl-fallback"
        className="m-auto flex max-h-full min-w-0 flex-col items-center gap-4 overflow-auto rounded-2xl bg-app-surface p-6 text-center text-app-ink"
      >
        <p>{t(m.fallback)}</p>
        <h2 className="font-semibold">{t(m.ensemble)}</h2>
        {buttons}
        <Link className={pill} to={buildStudioUrl(location, "")}>
          {t(m.back)}
        </Link>
        {sceneDialog}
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
  const activeCard =
    actor && !closeDesk && !approveOpen && (!panel || panel === "outfit");
  const deskButtons = (
    <DeskButtons
      closeup={closeDesk}
      stowed={physical ? !figure : undefined}
      zoomDisabled={!closeDesk && isSuspendedDesk}
      zoom={() => (closeDesk ? exitCloseDesk() : travel("desk"))}
      toggle={toggleStowed}
      visit={() => travel("cafe")}
    />
  );
  return (
    <section
      ref={surface}
      aria-label={t(m.title)}
      data-testid="agent-tower"
      data-character-mode={characterMode}
      className={
        (zen ? "fixed inset-0 z-50" : "relative h-full min-h-0 w-full flex-1") +
        " isolate overflow-hidden"
      }
      style={{ background: themes[theme].sky }}
      onPointerDownCapture={() => stage.current?.interact()}
      onKeyDownCapture={() => stage.current?.interact()}
    >
      <div
        ref={host}
        className="absolute inset-0"
        inert={approveOpen || modal || checking}
      />
      {!closeup &&
        !approveOpen &&
        !visit &&
        building.slots.map((s) => {
          const isSelected = selected === s.key;
          return (
            <button
              key={s.key}
              type="button"
              className={
                "absolute left-0 top-0 flex min-h-6 max-w-28 items-center gap-1 rounded-full border px-2 text-xs font-medium shadow-sm backdrop-blur-md focus-visible:ring-2 focus-visible:ring-ring " +
                (isSelected
                  ? "border-border bg-app-ink text-app-surface shadow-md"
                  : "border-border bg-app-surface/90 text-app-ink hover:bg-app-surface")
              }
              hidden
              ref={pinRefs.get(s.key)}
              onPointerEnter={() => stage.current?.highlight(s.key)}
              onPointerLeave={() => stage.current?.highlight(null)}
              onFocus={() => stage.current?.interact()}
              onBlur={() => stage.current?.interact()}
              onClick={() => select(s.key)}
              aria-label={s.label}
              aria-pressed={isSelected}
              title={s.label + " · " + t(stateMessage(s.state))}
            >
              <span
                className="size-1.5 shrink-0 rounded-full ring-1 ring-border"
                style={{ backgroundColor: statusColor(s.state) }}
              />
              <SeatName actor={s} />
            </button>
          );
        })}
      {!closeup && !approveOpen && !checking && (
        <div
          data-tower-overlay=""
          className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-start justify-between gap-2 p-2 sm:p-4"
        >
          <div
            className={
              glass + " pointer-events-auto flex items-center gap-1 p-1"
            }
            aria-label={t(m.switchView)}
          >
            <span className={choice(true)}>3D</span>
            <Link
              className={pill}
              onClick={() => {
                // Only publish active selection (live actor, route-owned
                // validated desk preserved through a temporary activity
                // failure, or explicitly chosen room) — never republish
                // retained camera focus or a disowned desk after navigation.
                const nextSelection: StudioSelectionHandoff = owner
                  ? { actorId: owner.id, roomId: owner.room }
                  : activeDesk && !actorMissingFromSnapshot
                    ? { actorId: activeDesk.id, roomId: activeDesk.room }
                    : explicitRoomSelection.current && current.room
                      ? { actorId: null, roomId: current.room }
                      : { actorId: null, roomId: null };
                syncSelection(nextSelection);
              }}
              to={buildStudioUrl(location, "")}
            >
              2D
            </Link>
            <Link
              className={pill}
              onClick={(event) => {
                if (isUnmodifiedPrimaryClick(event)) {
                  selectionStore?.set({ actorId: null, roomId: null });
                }
              }}
              to={buildStudioUrl(location, "#canvas")}
            >
              {t(cm.canvasViewTab)}
            </Link>
            <div className="hidden items-center border-l border-border pl-1 xl:flex">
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
              className={pill + " xl:hidden"}
              aria-label={t(m.building)}
              aria-expanded={panel === "layout"}
              onClick={() => toggle("layout")}
            >
              {t(m[layout])}
            </button>
            <div
              role="group"
              aria-label={t(m.characterMode)}
              data-testid="tower-character-mode"
              className="flex items-center border-l border-border pl-1"
            >
              <button
                type="button"
                data-testid="tower-mode-bots"
                title={t(m.modeBotsFull)}
                aria-pressed={characterMode === "bots"}
                className={choice(characterMode === "bots")}
                onClick={() => changeCharacterMode("bots")}
              >
                {t(m.modeBots)}
              </button>
              <button
                type="button"
                data-testid="tower-mode-minis"
                title={t(m.modeMinisFull)}
                aria-pressed={characterMode === "minis"}
                className={choice(characterMode === "minis")}
                onClick={() => changeCharacterMode("minis")}
              >
                <span>{t(m.modeMinis)}</span>
                <span className="tabular-nums opacity-75">81</span>
              </button>
            </div>
          </div>
          <div
            className={
              glass +
              " pointer-events-auto flex max-w-full flex-wrap items-center p-1"
            }
          >
            {approvalSlots.length > 0 && !visit && (
              <button
                type="button"
                data-testid="tower-next-approval"
                aria-label={`${t(m.nextApproval)} (${approvalSlots.length})`}
                title={`${t(m.nextApproval)} (N)`}
                className={
                  pillBase +
                  " border border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:opacity-90"
                }
                onClick={jumpNextApproval}
              >
                <span className="size-1.5 shrink-0 rounded-full bg-current" />
                <span className="hidden sm:inline">{t(m.nextApproval)}</span>
                <span className="tabular-nums">{approvalSlots.length}</span>
                <kbd className="hidden rounded border border-current/25 px-1 text-xs sm:inline">
                  N
                </kbd>
              </button>
            )}
            <button
              type="button"
              data-testid="tower-81-gallery-button"
              aria-label={t(m.gallery81Label)}
              title={t(m.gallery81Label)}
              className={pill}
              onClick={() => travel("album", owner?.figure)}
            >
              <Icon icon={Album02Icon} size={15} />
              <span className="tabular-nums">{t(m.gallery81)}</span>
            </button>
            <button
              type="button"
              className={choice(panel === "theme")}
              aria-expanded={panel === "theme"}
              onClick={() => toggle("theme")}
            >
              <Icon
                icon={
                  daylight === "night" || daylight === "dusk"
                    ? Moon02Icon
                    : Sun01Icon
                }
                size={15}
              />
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
          {!visit &&
            ((loading.total > 0 && loading.loaded < loading.total) ||
              hiddenPins > 0) && (
              <div className="flex w-full flex-wrap items-center gap-1.5">
                {loading.total > 0 && loading.loaded < loading.total && (
                  <div
                    data-testid="tower-loading-pill"
                    role="status"
                    aria-live="polite"
                    className={
                      glass +
                      " flex items-center gap-2 px-3 py-1.5 text-xs font-medium tabular-nums"
                    }
                  >
                    <span className="size-1.5 shrink-0 rounded-full bg-app-ink" />
                    <span>
                      {t(m.loadingModels, {
                        loaded: loading.loaded,
                        total: loading.total,
                      })}
                    </span>
                  </div>
                )}
                {hiddenPins > 0 && (
                  <div
                    data-testid="tower-pin-overflow"
                    className={
                      glass +
                      " px-2.5 py-1 text-xs font-medium tabular-nums text-app-muted"
                    }
                  >
                    {t(m.moreAgents, { count: hiddenPins })}
                  </div>
                )}
              </div>
            )}
        </div>
      )}
      {!approveOpen && !popover && !closeup && !checking && (
        <nav
          data-tower-overlay=""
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
                className="flex shrink-0 flex-col items-stretch gap-1 border-t border-border pt-1"
              >
                <button
                  type="button"
                  title={name}
                  aria-label={name}
                  aria-pressed={current.floor === floor && !current.room}
                  className={choice(current.floor === floor && !current.room)}
                  onClick={() => open({ floor, room: null })}
                >
                  <span>
                    {floor === building.roof
                      ? "RT"
                      : floor
                        ? floor + "F"
                        : "B1"}
                  </span>
                  {(floorApprovals.get(floor) ?? 0) > 0 && (
                    <span
                      aria-hidden="true"
                      data-testid={`floor-approval-badge-${floor}`}
                      className="inline-flex min-w-4 items-center justify-center rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1 text-xs font-semibold tabular-nums text-(--app-status-warning-text)"
                    >
                      {floorApprovals.get(floor)}
                    </span>
                  )}
                </button>
                {floors[floor]?.map((r) => (
                  <button
                    type="button"
                    key={r.id}
                    aria-label={r.title}
                    aria-pressed={current.room === r.id}
                    title={r.title}
                    className={
                      choice(current.room === r.id) +
                      " min-h-10 max-w-28 sm:min-h-9 sm:max-w-36"
                    }
                    onClick={() => open({ floor, room: r.id })}
                  >
                    <span
                      className="size-3 shrink-0 rounded-full ring-1 ring-border sm:size-2"
                      style={{ backgroundColor: statusColor(r.state) }}
                    />
                    <span className="hidden truncate sm:block">{r.title}</span>
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
      )}
      {popover && (
        <aside
          data-tower-overlay=""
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
          data-tower-overlay=""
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
          data-tower-overlay=""
          className={
            glass +
            " absolute bottom-3 left-3 z-10 flex max-h-[58%] max-w-[calc(100%-100px)] flex-col gap-1.5 overflow-y-auto overscroll-contain p-3 sm:max-h-[78%] " +
            (panel === "outfit" ? "w-80" : "w-72")
          }
        >
          <header className="flex items-center gap-2">
            <Portrait actor={actor} />
            <div className="min-w-0 flex-1">
              <h2
                className="flex font-semibold"
                title={actor.label}
                aria-label={actor.label}
              >
                <SeatName actor={actor} />
              </h2>
              <p className="text-xs text-app-muted">
                {t(stateMessage(actor.state))}
              </p>
            </div>
            {close}
          </header>
          {panel === "outfit" ? (
            <>
              <div
                role="tablist"
                aria-label={t(m.characterMode)}
                className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-app-surface-soft/75 p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={appearanceTab === "minis"}
                  data-testid="tower-tab-minis"
                  className={
                    "rounded-lg px-2 py-1.5 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
                    (appearanceTab === "minis"
                      ? "bg-app-ink text-app-surface shadow-xs"
                      : "text-app-muted hover:text-app-ink")
                  }
                  onClick={() => setAppearanceTab("minis")}
                >
                  {t(m.tabMinis)}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={appearanceTab === "outfits"}
                  data-testid="tower-tab-outfits"
                  className={
                    "rounded-lg px-2 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring " +
                    (appearanceTab === "outfits"
                      ? "bg-app-ink text-app-surface shadow-xs"
                      : "text-app-muted hover:text-app-ink")
                  }
                  onClick={() => setAppearanceTab("outfits")}
                >
                  {t(m.tabOutfits)}
                </button>
              </div>
              {appearanceTab === "minis" ? (
                <FigurePicker
                  currentFigure={actor.figure}
                  hasOverride={Object.hasOwn(figureOverrides, actor.id)}
                  characterMode={characterMode}
                  onSelect={(figureId) => changeFigure(actor.id, figureId)}
                  onReset={() => changeFigure(actor.id)}
                  onSwitchToMinis={() => changeCharacterMode("minis")}
                />
              ) : (
                <>
                  <p className="text-xs text-app-muted">{t(m.wardrobe)}</p>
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
              )}
            </>
          ) : (
            <>
              {(decision || (owner && actor.target)) && (
                <div className="flex flex-wrap gap-1">
                  {decision && (
                    <button
                      type="button"
                      data-voice-risk="confirm"
                      className={choice(true) + " min-h-10 flex-1"}
                      onClick={() =>
                        setPanel({
                          decisionId: decision.decision_id,
                          roomId: decision.room_id,
                        })
                      }
                    >
                      {t(m.handle)}
                    </button>
                  )}
                  {owner && actor.target && (
                    <Link
                      className={choice(!decision) + " min-h-10 flex-1"}
                      to={roomPath(tenant, actor.target)}
                    >
                      {t(m.enter)}
                    </Link>
                  )}
                </div>
              )}
              <canvas
                aria-label={t(m.peek)}
                ref={(el) => stage.current?.preview(el)}
                width={256}
                height={144}
                className="hidden w-full rounded-xl sm:block"
              />
              {owner && actor.siblings.length > 1 && (
                <div
                  className="grid shrink-0 grid-cols-2 gap-1"
                  aria-label={t(m.siblings)}
                >
                  {actor.siblings.map((key) => {
                    const sibling = building.slots.find((s) => s.key === key)!;
                    const room = rooms.get(sibling.room)?.title;
                    const label = sibling.label + " · " + room;
                    return (
                      <button
                        type="button"
                        key={key}
                        title={label}
                        aria-label={label}
                        aria-pressed={actor === sibling}
                        className={
                          "flex min-w-0 flex-col items-center rounded-xl px-2 py-1 text-xs hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring" +
                          (actor === sibling
                            ? " bg-app-hover ring-1 ring-inset ring-border"
                            : "")
                        }
                        onClick={() => hop(sibling)}
                      >
                        <SeatName actor={sibling} />
                        <span className="max-w-full truncate text-app-muted">
                          {room}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {deskButtons}
              <div
                className="flex flex-wrap justify-center"
                aria-label={t(m.personal)}
              >
                <button
                  type="button"
                  className={compact}
                  onClick={() => openAppearancePanel()}
                >
                  <Icon icon={Shirt01Icon} size={16} />
                  {t(m.outfit)}
                </button>
                {(["coffee", "whip"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    data-voice-risk="confirm"
                    disabled={isSuspendedDesk}
                    aria-disabled={isSuspendedDesk ? "true" : undefined}
                    className={
                      isSuspendedDesk
                        ? "inline-flex min-h-9 cursor-not-allowed items-center justify-center gap-1 rounded-full px-1.5 text-xs font-medium text-app-muted opacity-50"
                        : compact
                    }
                    onClick={
                      isSuspendedDesk
                        ? undefined
                        : () => stage.current?.treat(k, actor.key)
                    }
                  >
                    <img src={perks[k]} alt="" className="size-4" />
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
              avatar_key: actor.avatarKey ?? "",
              display_name: actor.label,
              state: "needs_you",
              decision_id: decision.decision_id,
              room_id: decision.room_id,
              work_item_id: actor.work,
              error_streak: 0,
              compacting: false,
            }}
            onClose={() => setPanel((open) => (open === panel ? null : open))}
            onDecisionResolved={() =>
              setPanel((open) => (open === panel ? null : open))
            }
          />
        </div>
      )}
      {closeDesk && actor && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center px-4 sm:justify-start">
          <div
            className={
              glass +
              " flex max-w-[85%] items-center gap-2 px-3 py-1.5 text-xs sm:max-w-[30%]"
            }
          >
            <Portrait actor={actor} small />
            <strong className="flex min-w-0">
              <SeatName actor={actor} />
            </strong>
            <span className="shrink-0">{t(stateMessage(actor.state))}</span>
          </div>
        </div>
      )}
      {(closeDesk || (visit && !modal && !panel)) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-2">
          {closeDesk ? (
            deskButtons
          ) : visit?.stop === "checking" ? (
            <div
              className={
                glass +
                " pointer-events-auto flex items-center gap-2 px-3 py-1 text-xs"
              }
            >
              <span role="status">{t(m.checking)}</span>
              <button
                className={pill}
                type="button"
                onClick={() => open(overview)}
              >
                {t(m.returnTower)}
              </button>
            </div>
          ) : (
            buttons
          )}
        </div>
      )}
      {!selected && !actor && !panel && !visit && (
        <div
          data-tower-overlay=""
          className="pointer-events-none absolute inset-x-2 bottom-3 flex flex-wrap items-center justify-center gap-2"
        >
          {suite && suite.id !== homeId ? (
            <Link
              className={glass + " " + pill + " pointer-events-auto"}
              style={{ maxWidth: "52%" }}
              to={roomPath(tenant, suite.id)}
            >
              <span className="truncate">
                {suite.title} · {t(m.chats)}
              </span>
            </Link>
          ) : (
            <span className={glass + " hidden px-4 py-2 text-xs sm:block"}>
              {t(quota ? m.lightRest : m.cameraHint)}
            </span>
          )}
          <div className="pointer-events-auto">
            <EnsembleButton onClick={() => travel("cafe")} />
          </div>
        </div>
      )}
      {sceneDialog}
    </section>
  );
}
