import type { Message } from "@/i18n/messages";

import type { StudioStageKeepalivePool } from "../live-studio/studio-stage-keepalive";
import type { Focus } from "./camera";
import type { LoadingProgress } from "./crew-director";
import type { Slot, State } from "./plan";
import type { Destination } from "./pocket/controls";
import { AgentTowerStageController } from "./stage-controller";
import { m } from "./tower.messages";

export interface TowerStageCallbacks {
  focus: (next: Focus) => void;
  select: (key: string | null) => void;
  pocket: (target: Destination) => void;
  loading: (progress: LoadingProgress) => void;
  overflow: (count: number) => void;
  fail: () => void;
}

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

export function stateMessage(state: State): Message<string> {
  return Object.hasOwn(STATE_MESSAGES, state) ? STATE_MESSAGES[state] : m.idle;
}

export function isUnidentifiedPreviewSlot(slot: Slot | undefined): boolean {
  return Boolean(slot && !slot.work && !slot.task && !slot.decision);
}

export function roomOf(slot: Slot) {
  return { floor: slot.floor, room: slot.room };
}

export function soloist(id?: string) {
  return id === "band_01" || id === "note_01" ? id : "beat_12";
}

export function roomPath(tenant: string, id: string) {
  return (
    "/t/" +
    encodeURIComponent(tenant) +
    "/rooms/" +
    encodeURIComponent(id) +
    "/chat"
  );
}

export function makeHandoffKey(
  locationKey: string,
  navigationType: string,
  actorId?: string | null,
  roomId?: string | null,
  cleared?: boolean,
  studioGen?: number,
) {
  return `${locationKey}\0${navigationType}\0${actorId ?? ""}\0${roomId ?? ""}\0${cleared ? "1" : "0"}\0${studioGen ?? ""}`;
}

export function mountOrClaimTowerStage(
  keepalive: StudioStageKeepalivePool | null,
  tenant: string,
  host: HTMLDivElement,
  events: TowerStageCallbacks,
): AgentTowerStageController {
  const claimed = keepalive?.claim<AgentTowerStageController>(tenant);
  if (
    claimed &&
    typeof claimed.attach === "function" &&
    claimed.attach(host, events)
  ) {
    return claimed;
  }
  claimed?.dispose();
  return new AgentTowerStageController(host, events);
}

export function releaseTowerStage(
  keepalive: StudioStageKeepalivePool | null,
  tenant: string,
  controller: AgentTowerStageController,
): void {
  if (
    keepalive &&
    typeof controller.park === "function" &&
    (typeof controller.canPark !== "function" || controller.canPark())
  ) {
    keepalive.park(tenant, controller);
  } else {
    controller.dispose();
  }
}
