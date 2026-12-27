import type { LiveStudioSnapshotResponse } from "../live-studio/types";
import type {
  TeamHubTenantAgent,
  TeamHubRoomListItem,
  TeamHubNeedsYouInbox,
} from "../teamhub/teamhub-types";
import type { useRoomActivity } from "../rooms/use-room-activity";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "../rooms/members/agent-avatar";
import { uniform } from "./wardrobe";
import type { Clothes } from "./preferences";
import type { Signal, Room, Input, Person } from "./plan";

interface Source {
  agents?: TeamHubTenantAgent[];
  rooms: TeamHubRoomListItem[];
  snapshot?: LiveStudioSnapshotResponse;
  lead?: string;
  leadRoom?: string;
  activity: Pick<
    ReturnType<typeof useRoomActivity>,
    "runningRoomIds" | "runningTasks" | "failedRooms" | "failedRoomIds"
  >;
  inbox: TeamHubNeedsYouInbox;
  clothes: Clothes;
  simple: boolean;
  home: string;
  fallback: string;
  untitled: string;
}
// Never surface arbitrary role, activity, error or task prose on an Everyday card.
export function safeTitle(value: string, fallback: string, simple: boolean) {
  const clean = value
    .normalize("NFKC")
    .replace(/[\p{Cc}\u202a-\u202e]/gu, " ")
    .trim();
  const jargon =
    /(?:^|[^a-z0-9])(?:git|worktree|daemon|project|repo(?:sitory)?|omlx|kv[ _-]*cache|pid|sse|harness|work[ _-]*item|compacting|webgl2?|graphics[ _-]*context|tok\/s|gpu|api|cli|fps|telemetry)(?:$|[^a-z0-9])|\u4ed3\u5e93|\u5de5\u4f5c\u6811|\u5b88\u62a4\u8fdb\u7a0b|\u9879\u76ee|\u663e\u5361|\u9065\u6d4b|\u547d\u4ee4\u884c|\u5de5\u4f5c\u9879|\u7f13\u5b58|\u56fe\u5f62\u4e0a\u4e0b\u6587|\u538b\u7f29\u4e2d|\u5e27\u7387|\u63a5\u53e3/i;
  return !clean || (simple && jargon.test(clean)) ? fallback : clean;
}
export function adapt(src: Source): Input {
  const people = new Map<string, Person>(),
    signals: Signal[] = [];
  const archived = new Set(
    src.rooms.filter((r) => r?.archived_at).map((r) => r.id),
  );
  const removed = new Set(
    (src.agents ?? [])
      .filter((a) => a?.archived_at || a?.status === "archived")
      .map((a) => a.actor.id),
  );
  const management = new Map<string, string>();
  const snapshotKeys = new Map<string, string>();
  for (const a of src.snapshot?.agents ?? []) {
    if (a?.actor_id && a.avatar_key) snapshotKeys.set(a.actor_id, a.avatar_key);
  }
  function person(
    id: string,
    name: string,
    engine = "",
    direct?: string,
    rosterKey?: string,
  ) {
    if (!id || people.has(id) || removed.has(id)) return;
    const lead = id === src.lead;
    const avatarKey = resolveAgentAvatarKey({
      actorId: id,
      name,
      avatarKey: rosterKey,
      storedKey: snapshotKeys.get(id),
    });
    const appearance = agentAvatarAppearance(avatarKey);
    people.set(id, {
      id,
      avatarKey,
      figure: appearance.kind === "figure" ? appearance.figure : undefined,
      name: safeTitle(name || "", src.fallback, src.simple),
      engine,
      direct: lead ? src.leadRoom : direct,
      lead,
      outfit: Object.hasOwn(src.clothes, id)
        ? src.clothes[id]!
        : uniform(id, engine, lead),
    });
  }
  for (const a of src.agents ?? [])
    if (a?.actor) {
      management.set(a.agent_management_id, a.actor.id);
      person(
        a.actor.id,
        a.actor.display_name,
        a.runtime?.placement?.runtime_type,
        a.direct_room_id,
        a.avatar_key,
      );
    }
  for (const a of src.snapshot?.agents ?? [])
    if (a?.actor_id) {
      person(a.actor_id, a.display_name);
      if (!archived.has(a.room_id ?? ""))
        signals.push({
          actor: a.actor_id,
          room: a.room_id,
          state: a.state,
          ...(a.work_item_id && { work: a.work_item_id }),
          ...(a.decision_id && { decision: a.decision_id }),
          active: true,
        });
    }
  if (src.lead) person(src.lead, src.fallback);
  for (const d of src.inbox.decisions)
    if (
      d?.card?.status === "pending" &&
      d.card.requester?.kind === "agent" &&
      d.card.requester.id
    ) {
      person(d.card.requester.id, d.card.requester.display_name);
      signals.push({
        actor: d.card.requester.id,
        room: d.room_id,
        state: "needs_you",
        decision: d.decision_id,
        task: d.alter_ego_task_id,
      });
    }
  for (const entry of src.inbox.waiting_work_items)
    for (const assignment of entry?.work_item?.assignees ?? []) {
      const a = assignment?.actor;
      if (a?.kind !== "agent") continue;
      person(a.id, a.display_name);
      signals.push({
        actor: a.id,
        room: entry.work_item.origin_room_id ?? entry.work_item.work_room_id,
        state: "needs_you",
        work: entry.work_item.id,
        decision: entry.pending_decision_ids?.[0],
      });
    }
  for (const t of src.activity.runningTasks) {
    // Management IDs and actor IDs differ. Wait for the roster before joining them.
    if (!src.agents) break;
    const actor = management.get(t.assignee_agent_id) ?? t.assignee_agent_id;
    person(actor, t.assignee_name ?? "");
    signals.push({
      actor,
      room: t.origin_room_id || t.assignee_room_id,
      state: t.status === "waiting_for_approval" ? "needs_you" : "working",
      task: t.task_id,
      work: t.work_item_id,
    });
  }
  for (const f of src.activity.failedRooms) {
    person(f.agent_actor_id, f.agent_display_name);
    signals.push({ actor: f.agent_actor_id, room: f.room_id, state: "error" });
  }
  const activeRooms = new Set(
    signals.filter((s) => s.state !== "idle").map((s) => s.room),
  );
  const rooms: Room[] = [];
  for (const r of src.rooms)
    if (r?.id && !r.archived_at) {
      const members = (r.member_preview ?? []).filter(
        (m) => m?.kind === "agent" && !removed.has(m.id),
      );
      const running = src.activity.runningRoomIds.includes(r.id),
        failed = src.activity.failedRoomIds.includes(r.id);
      if (
        r.kind !== "room" &&
        !activeRooms.has(r.id) &&
        !running &&
        !failed &&
        !members.length
      )
        continue;
      for (const a of members) person(a.id, a.display_name);
      rooms.push({
        id: r.id,
        title: safeTitle(r.name || "", src.untitled, false),
        members: members.map((m) => m.id),
        state: failed ? "error" : running ? "working" : "idle",
      });
    }
  return {
    people: [...people.values()],
    rooms,
    signals: signals.filter((s) => !archived.has(s.room ?? "")),
    home: src.home,
  };
}
