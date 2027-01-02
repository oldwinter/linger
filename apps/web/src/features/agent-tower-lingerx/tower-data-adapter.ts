import type {
  LiveStudioSnapshotResponse,
  StudioAgentState,
} from "../live-studio/types";
import type {
  TeamHubTenantAgent,
  TeamHubRoomListItem,
  TeamHubNeedsYouInbox,
  TeamHubWorkItem,
} from "../teamhub/teamhub-types";
import type { useRoomActivity } from "../rooms/use-room-activity";
import {
  agentAvatarAppearance,
  figureKey,
  resolveAgentAvatarKey,
} from "../rooms/members/agent-avatar";
import { uniform } from "./wardrobe";
import type { Clothes, FigureOverrides } from "./preferences";
import type { HandoffLink, Signal, Room, Input, Person } from "./plan";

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
  figures?: FigureOverrides;
  simple: boolean;
  home: string;
  fallback: string;
  untitled: string;
}

// useNeedsYouInbox requests 100 per category, including snoozes. TeamHub
// counts before card hydration, and caps the separate task ID lists at 50.
const decisionPageSize = 100;
const pendingIdLimit = 50;

function mayOmitDecisions(inbox: TeamHubNeedsYouInbox) {
  if (inbox.decisions.length >= decisionPageSize) return true;
  const distinct = new Map<string, { snoozed: boolean }>();
  for (const row of inbox.decisions) {
    if (!row?.decision_id) continue;
    const prior = distinct.get(row.decision_id);
    if (prior && prior.snoozed !== row.snoozed) return true;
    distinct.set(row.decision_id, row);
  }
  const rows = [
    ...distinct.values(),
    ...(inbox.herdr_terminals ?? []),
    ...(inbox.due_tracking_items ?? []),
  ];
  const snoozed = rows.filter((row) => row?.snoozed).length;
  // Active waits have their own count. Snoozed waits share the total.
  return (
    inbox.counts?.needs_you > rows.length - snoozed ||
    inbox.counts?.snoozed >
      snoozed + inbox.waiting_work_items.filter((row) => row?.snoozed).length
  );
}

const VALID_STUDIO_AGENT_STATES: ReadonlySet<string> =
  new Set<StudioAgentState>([
    "idle",
    "working",
    "look_around",
    "needs_you",
    "error",
    "waiting_quota",
    "done",
  ]);

export function normalizeAgentState(raw: unknown): StudioAgentState {
  if (typeof raw === "string" && VALID_STUDIO_AGENT_STATES.has(raw)) {
    return raw as StudioAgentState;
  }
  return "idle";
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
  const quotaWork = new Map<string, string>();
  for (const a of src.snapshot?.agents ?? []) {
    if (a?.actor_id && a.avatar_key) snapshotKeys.set(a.actor_id, a.avatar_key);
    if (
      a?.actor_id &&
      a.state === "waiting_quota" &&
      a.work_item_id &&
      !archived.has(a.room_id ?? "")
    )
      quotaWork.set(a.actor_id, a.work_item_id);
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
    const overrideFigure =
      src.figures && Object.hasOwn(src.figures, id)
        ? src.figures[id]
        : undefined;
    const avatarKey = overrideFigure
      ? figureKey(overrideFigure)
      : resolveAgentAvatarKey({
          actorId: id,
          name,
          avatarKey: rosterKey,
          storedKey: snapshotKeys.get(id),
        });
    const appearance = agentAvatarAppearance(avatarKey);
    people.set(id, {
      id,
      avatarKey,
      figure:
        overrideFigure ??
        (appearance.kind === "figure" ? appearance.figure : undefined),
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
    if (a?.actor_id) person(a.actor_id, a.display_name);
  if (src.lead) person(src.lead, src.fallback);
  const tasks = new Map<string, Signal>();
  for (const t of src.activity.runningTasks) {
    // Management IDs and actor IDs differ. Wait for the roster before joining them.
    if (!src.agents) break;
    const actor = management.get(t.assignee_agent_id) ?? t.assignee_agent_id;
    person(actor, t.assignee_name ?? "");
    const signal: Signal = {
      actor,
      room: t.origin_room_id || t.assignee_room_id,
      state: t.status === "waiting_for_approval" ? "needs_you" : "working",
      task: t.task_id,
      work: t.work_item_id,
    };
    tasks.set(t.task_id, signal);
    signals.push(signal);
  }
  // TeamHub projects item.id as both task_id and work_item_id. A decision
  // may live in a different Room. Keep the inbox row intact for review.
  const waiting = new Map<string, TeamHubWorkItem>();
  const workByDecision = new Map<string, string>();
  // The waiting item can name pending decisions beyond the inbox page.
  // Only the first distinct pair matters. Neither ID creates a seat here.
  const firstDecision = new Map<string, string>();
  const multiDecisionWorkIds = new Set<string>();
  const partial = mayOmitDecisions(src.inbox);
  const unverifiedDecisionIds = new Set<string>();
  function notePending(work: string, decision: string) {
    if (!decision) return;
    const first = firstDecision.get(work);
    if (!first) firstDecision.set(work, decision);
    else if (first !== decision) multiDecisionWorkIds.add(work);
  }
  function origin(actor: string, work?: string) {
    if (!work) return;
    const job = tasks.get(work);
    if (job?.actor === actor) return job.room;
    const item = waiting.get(work);
    if (item?.assignees?.some((a) => a?.actor?.id === actor))
      return item.origin_room_id || item.work_room_id;
  }
  for (const entry of src.inbox.waiting_work_items) {
    const item = entry?.work_item;
    if (!item?.id) continue;
    waiting.set(item.id, item);
    // IDs can outnumber hydrated cards. They link evidence, not extra seats.
    const ids = entry.pending_decision_ids ?? [];
    for (const id of ids) {
      notePending(item.id, id);
      const previous = workByDecision.get(id);
      if (ids.length >= pendingIdLimit || (previous && previous !== item.id))
        unverifiedDecisionIds.add(id);
      workByDecision.set(id, item.id);
    }
    // Keep identity evidence for a manual review, but do not raise a snoozed wait.
    if (entry.snoozed) continue;
    const job = tasks.get(item.id);
    const approval =
      entry.needs_approval ||
      entry.pending_decision_ids?.length ||
      item.task_execution?.status === "waiting_for_approval";
    const wake =
      typeof item.wake_source === "string"
        ? item.wake_source.trim().toLowerCase()
        : undefined;
    const reason = item.task_execution?.reason_code;
    for (const assignment of item.assignees ?? []) {
      const a = assignment?.actor;
      if (a?.kind !== "agent") continue;
      person(a.id, a.display_name);
      // Older waits may have only a free-form reason. Trust Studio's exact
      // actor/work projection in that case, never infer quota from its prose.
      const quota =
        wake === "quota_reset" ||
        reason === "quota_rate_limited" ||
        (!wake && !reason && quotaWork.get(a.id) === item.id);
      signals.push({
        actor: a.id,
        room:
          job?.actor === a.id
            ? job.room
            : item.origin_room_id || item.work_room_id,
        state: quota && !approval ? "waiting_quota" : "needs_you",
        work: item.id,
      });
    }
  }

  // Studio projects at most one card per agent. The same waiting item can
  // appear under several assignees; an explicit requester takes precedence.
  const snapshots = new Map<string, Signal[]>();
  for (const a of src.snapshot?.agents ?? []) {
    if (!a?.actor_id || archived.has(a.room_id ?? "")) continue;
    const work =
      a.work_item_id ?? (a.decision_id && workByDecision.get(a.decision_id));
    const state = normalizeAgentState(a.state);
    const signal: Signal = {
      actor: a.actor_id,
      room: origin(a.actor_id, work) ?? a.room_id,
      state,
      ...(work && { work }),
      ...(a.decision_id && { decision: a.decision_id }),
      active: true,
      completedAt: state === "done" ? (a.updated_at ?? undefined) : undefined,
    };
    if (!a.decision_id) signals.push(signal);
    else {
      const copies = snapshots.get(a.decision_id) ?? [];
      copies.push(signal);
      snapshots.set(a.decision_id, copies);
    }
  }
  for (const d of src.inbox.decisions) {
    if (!d?.decision_id) continue;
    const copies = snapshots.get(d.decision_id) ?? [];
    snapshots.delete(d.decision_id);
    if (d.card?.status !== "pending" || archived.has(d.room_id)) continue;
    const requester = d.card.requester;
    if (requester?.id && requester.kind !== "agent") continue;
    const task = d.alter_ego_task_id;
    const linked = task || workByDecision.get(d.decision_id);
    const item = linked ? waiting.get(linked) : undefined;
    const assignees = item?.assignees?.filter(
      (a) => a?.actor?.kind === "agent",
    );
    const projected = copies.length === 1 ? copies[0] : undefined;
    const actor =
      requester?.id ||
      (projected &&
        (!linked || !projected.work || projected.work === linked) &&
        projected.actor) ||
      (assignees?.length === 1 && assignees[0]?.actor.id);
    if (!actor) continue;
    person(actor, requester?.display_name ?? "");
    const job = task ? tasks.get(task) : undefined;
    const assigned = job?.actor === actor ? job : undefined;
    const work = assigned?.work ?? linked;
    const copy = copies.find(
      (s) => s.actor === actor && (!work || !s.work || s.work === work),
    );
    signals.push({
      actor,
      room: assigned?.room ?? origin(actor, work) ?? copy?.room ?? d.room_id,
      state: "needs_you",
      decision: d.decision_id,
      task,
      work: work ?? copy?.work,
      active: copy?.active,
    });
  }
  for (const copies of snapshots.values()) signals.push(...copies);
  for (const s of signals) {
    if (!s.decision) continue;
    if (s.work) notePending(s.work, s.decision);
    // A running task may have no waiting row at all. Studio's representative
    // card cannot establish uniqueness when another card may be off-page.
    if (partial && (!s.work || workByDecision.get(s.decision) !== s.work))
      unverifiedDecisionIds.add(s.decision);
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
  const handoffs: HandoffLink[] = [];
  for (const edge of src.snapshot?.handoff_edges ?? []) {
    if (
      !edge ||
      typeof edge.from_actor_id !== "string" ||
      typeof edge.to_actor_id !== "string" ||
      !edge.from_actor_id ||
      !edge.to_actor_id ||
      edge.from_actor_id === edge.to_actor_id ||
      archived.has(edge.room_id ?? "")
    ) {
      continue;
    }
    const kind = edge.kind === "recent_handoff" ? "recent_handoff" : "protocol";
    handoffs.push({
      fromActor: edge.from_actor_id,
      toActor: edge.to_actor_id,
      kind,
      ...(edge.room_id ? { room: edge.room_id } : {}),
      ...(edge.occurred_at ? { occurredAt: edge.occurred_at } : {}),
    });
  }

  return {
    people: [...people.values()],
    rooms,
    signals: signals.filter((s) => !archived.has(s.room ?? "")),
    ...(handoffs.length > 0 ? { handoffs } : {}),
    home: src.home,
    snapshotAt: src.snapshot?.generated_at,
    multiDecisionWorkIds,
    unverifiedDecisionIds,
  };
}
