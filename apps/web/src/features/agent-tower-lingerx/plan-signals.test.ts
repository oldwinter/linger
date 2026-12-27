import { describe, expect, it } from "vitest";
import type { LiveStudioAgentEntry } from "../live-studio/types";
import { normalizeNeedsYouInbox } from "../rooms/action-center/normalize-needs-you-inbox";
import type { TenantRunningTask } from "../rooms/use-room-activity";
import type { TeamHubActorRef } from "../teamhub/teamhub-types";
import { plan, type Signal } from "./plan";
import { deskIdentity, findDesk, pendingFor } from "./pocket/return";
import { adapt } from "./tower-data-adapter";

const time = "2026-12-27T02:00:00Z";
const actor: TeamHubActorRef = {
  id: "a",
  kind: "agent",
  display_name: "Ada",
  tenant_id: "t",
};
const running: TenantRunningTask = {
  task_id: "W",
  work_item_id: "W",
  origin_room_id: "origin",
  assignee_room_id: "direct",
  assignee_agent_id: actor.id,
  assignee_name: actor.display_name,
  status: "running",
  started_at: time,
  title: "Draft",
};
const studio: LiveStudioAgentEntry = {
  actor_id: actor.id,
  display_name: actor.display_name,
  avatar_key: "",
  state: "needs_you",
  room_id: "origin",
  work_item_id: "W",
  decision_id: "D1",
  compacting: false,
  error_streak: 0,
  updated_at: time,
};
function decision(id: string, room = "origin", task = "W") {
  return {
    decision_id: id,
    room_id: room,
    alter_ego_task_id: task,
    card: { status: "pending", requester: actor },
  };
}
function waiting(
  id: string,
  pending: string[] = [],
  origin: string | null = "origin",
) {
  return {
    work_item: {
      id,
      kind: pending.length ? "task" : "issue",
      state: "waiting",
      origin_room_id: origin ?? undefined,
      work_room_id: "work",
      assignees: [{ actor }],
    },
    pending_decision_ids: pending,
  };
}
function source({
  tasks = [],
  cards = [],
  items = [],
  counts,
  terminals,
  tracking,
  entry,
  generated = time,
  bothRooms = false,
}: {
  tasks?: TenantRunningTask[];
  cards?: unknown[];
  items?: ReturnType<typeof waiting>[];
  counts?: { needs_you?: number; snoozed?: number; waiting?: number };
  terminals?: unknown[];
  tracking?: unknown[];
  entry?: LiveStudioAgentEntry;
  generated?: string;
  bothRooms?: boolean;
} = {}) {
  const inbox = normalizeNeedsYouInbox({
    counts,
    herdr_terminals: terminals,
    due_tracking_items: tracking,
    decisions: cards,
    waiting_work_items: items,
  });
  return adapt({
    agents: [],
    rooms: ["origin", "work"].map((id) => ({
      id,
      name: id,
      kind: "room",
      tenant_id: "t",
      created_by: actor,
      created_at: time,
      updated_at: time,
      latest_room_seq: 0,
      read_through_room_seq: 0,
      unread_message_count: 0,
      unread_mention_count: 0,
      member_preview: bothRooms || id === "origin" ? [actor] : [],
    })),
    snapshot: entry && {
      agents: [entry],
      generated_at: generated,
      studio_lighting: "day",
      handoff_edges: [],
    },
    activity: {
      runningTasks: tasks,
      runningRoomIds: [],
      failedRoomIds: [],
      failedRooms: [],
    },
    inbox,
    home: "Studio",
    fallback: "Assistant",
    untitled: "Room",
    simple: true,
    clothes: {},
  });
}
const build = (data: Parameters<typeof source>[0]) =>
  plan(source(data), "auto");

describe("Tower quota waits", () => {
  const paused = {
    ...studio,
    state: "waiting_quota" as const,
    decision_id: undefined,
  };
  const wait = waiting("W");
  const quota = {
    ...wait,
    work_item: { ...wait.work_item, wake_source: "quota_reset" },
  };

  it("keeps a Studio quota wait and an unrelated human wait on different desks", () => {
    for (const items of [
      [quota, waiting("X")],
      [waiting("X"), quota],
    ]) {
      const { slots } = build({ items, entry: paused });
      expect(slots).toHaveLength(2);
      expect(slots.find((s) => s.work === "W")).toMatchObject({
        state: "waiting_quota",
        decision: undefined,
      });
      expect(slots.find((s) => s.work === "X")?.state).toBe("needs_you");
    }
  });

  it("uses structured wake and stop reasons without an active Studio projection", () => {
    for (const fields of [
      { wake_source: " Quota_Reset " },
      { task_execution: { status: "idle", reason_code: "quota_rate_limited" } },
    ]) {
      const item = { ...wait, work_item: { ...wait.work_item, ...fields } };
      expect(build({ items: [item] }).slots).toMatchObject([
        { work: "W", state: "waiting_quota" },
      ]);
    }
  });

  it("can use matching Studio evidence without guessing from prose or downgrading escalations", () => {
    const legacy = {
      ...wait,
      work_item: {
        ...wait.work_item,
        wait_reason: "Quota reset needs follow-up",
      },
    };
    expect(build({ items: [legacy] }).slots[0]?.state).toBe("needs_you");
    expect(build({ items: [legacy], entry: paused }).slots[0]?.state).toBe(
      "waiting_quota",
    );
    const manual = {
      ...wait,
      work_item: {
        ...wait.work_item,
        wake_source: "manual",
        task_execution: {
          status: "idle",
          reason_code: "quota_resume_limit_reached",
        },
      },
    };
    expect(build({ items: [manual], entry: paused }).slots[0]?.state).toBe(
      "needs_you",
    );
  });

  it("never demotes explicit or paginated approvals, even when Studio still shows quota", () => {
    for (const item of [
      { ...quota, needs_approval: true },
      { ...quota, pending_decision_ids: ["not-loaded"] },
      {
        ...quota,
        work_item: {
          ...quota.work_item,
          task_execution: { status: "waiting_for_approval" },
        },
      },
    ]) {
      expect(build({ items: [item], entry: paused }).slots).toMatchObject([
        { work: "W", state: "needs_you" },
      ]);
    }
    const input = { items: [quota], entry: paused };
    expect(
      build({
        ...input,
        tasks: [{ ...running, status: "waiting_for_approval" }],
      }).slots[0]?.state,
    ).toBe("needs_you");
    expect(
      build({ ...input, cards: [decision("D1", "work")] }).slots,
    ).toMatchObject([
      { room: "origin", work: "W", state: "needs_you", decision: "D1" },
    ]);
  });

  it("does not raise a snoozed wait but keeps its link for an existing review", () => {
    const items = [{ ...wait, snoozed: true, pending_decision_ids: ["D1"] }];
    expect(build({ items }).slots).toMatchObject([{ state: "idle" }]);
    const cards = [{ ...decision("D1", "work"), snoozed: true }];
    const next = build({ items, cards });
    expect(next.slots).toMatchObject([
      { room: "origin", work: "W", decision: "D1" },
    ]);
    const pending = pendingFor(
      next.slots[0]!,
      normalizeNeedsYouInbox({ decisions: cards }).decisions,
    );
    expect(pending?.snoozed).toBe(true);
  });
});

describe("Returning with a partial inbox", () => {
  const tasks = [running];
  const origin = deskIdentity(build({ tasks }).slots[0]!);
  const others = Array.from({ length: 99 }, (_, i) => {
    const card = decision("other-" + i, "work", "X");
    return {
      ...card,
      card: { ...card.card, requester: { ...actor, id: "b" } },
    };
  });
  const cards = [...others, decision("D1")];

  it.each(["D1", "D2"])(
    "does not select or notify for a running W with only %s on page one",
    (id) => {
      const page = [...others, decision(id)];
      const inbox = normalizeNeedsYouInbox({ decisions: page });
      const locked = deskIdentity(
        build({ tasks, cards: [decision(id)] }).slots[0]!,
      );
      for (const counts of [
        { needs_you: 102, waiting: 0 },
        { needs_you: 100 },
        undefined,
      ]) {
        const next = build({
          tasks,
          cards: page,
          counts,
          entry: { ...studio, decision_id: id },
        });
        expect(next.slots.filter((s) => s.work === "W")).toMatchObject([
          { task: "W", decision: id },
        ]);
        const selected = findDesk(next, origin);
        expect(
          selected && pendingFor(selected, inbox.decisions),
        ).toBeUndefined();
        expect(selected).toBeUndefined();
        const exact = findDesk(next, locked);
        expect(exact && pendingFor(exact, inbox.decisions)?.decision_id).toBe(
          id,
        );
      }
    },
  );

  it("requires matching evidence below the per-task cap on a full page", () => {
    const row = waiting("W");
    const item = { ...row, work_item: { ...row.work_item, kind: "task" } };
    const select = (ids: string[]) =>
      findDesk(
        build({
          tasks,
          cards,
          entry: studio,
          counts: { needs_you: 102 },
          items: [
            { ...item, pending_decision_ids: ids },
            waiting("X", ["other-0"]),
          ],
        }),
        origin,
      );
    expect(select(["D1"])?.decision).toBe("D1");
    expect(select(["D1", "D1"])?.decision).toBe("D1");
    expect(select(["D1", "D2"])).toBeUndefined();
    expect(select(["D2"])).toBeUndefined();
    expect(select([])).toBeUndefined();
    expect(select(Array.from({ length: 50 }, () => "D1"))).toBeUndefined();
  });

  it("accounts for active terminals, tracking items and snoozed rows before interpreting short pages", () => {
    const input = {
      tasks,
      entry: studio,
      cards: [decision("D1"), { ...others[0]!, snoozed: true }],
      terminals: [{ id: "t" }, { id: "t2", snoozed: true }],
      tracking: [{ id: "p" }, { id: "p2", snoozed: true }],
      items: [{ ...waiting("Y"), snoozed: true }],
    };
    const counts = { needs_you: 3, snoozed: 4, waiting: 102 };
    expect(findDesk(build({ ...input, counts }), origin)?.decision).toBe("D1");
    for (const gap of [{ needs_you: 4 }, { snoozed: 5 }]) {
      const partial = { ...input, counts: { ...counts, ...gap } };
      expect(findDesk(build(partial), origin)).toBeUndefined();
      expect(
        findDesk(
          build({ ...partial, items: [...input.items, waiting("W", ["D1"])] }),
          origin,
        )?.decision,
      ).toBe("D1");
    }
  });

  it("does not let duplicate rows fill a gap or certify two different tasks", () => {
    const short = [decision("D1"), others[0]!, others[0]!];
    const select = (needs_you: number) =>
      findDesk(build({ tasks, cards: short, counts: { needs_you } }), origin);
    expect(select(2)?.decision).toBe("D1");
    expect(select(3)).toBeUndefined();
    const shared = [waiting("X", ["D1"]), waiting("W", ["D1"])];
    for (const items of [shared, [...shared].reverse()]) {
      expect(findDesk(build({ tasks, cards, items }), origin)).toBeUndefined();
    }
  });

  it("requires positive evidence even when most cards in a full window are snoozed", () => {
    const next = build({
      tasks,
      cards: [decision("D1"), ...others.map((d) => ({ ...d, snoozed: true }))],
      counts: { needs_you: 1, snoozed: 99 },
    });
    expect(findDesk(next, origin)).toBeUndefined();
  });

  it("leaves the original job alone when the full queue concerns only another Room or other work", () => {
    for (const room of ["origin", "work"]) {
      const next = build({
        tasks,
        cards: [...others, decision("D2", room, "X")],
        counts: { needs_you: 102 },
      });
      expect(findDesk(next, origin)).toMatchObject({
        room: "origin",
        task: "W",
        work: "W",
        state: "working",
        decision: undefined,
      });
    }
  });
});

describe("Tower work and approval identities", () => {
  it.each(["D1", "D2"])(
    "does not preselect or notify when only %s fits on the inbox page",
    (id) => {
      const tasks = [running];
      const origin = deskIdentity(build({ tasks }).slots[0]!);
      const locked = deskIdentity(
        build({ tasks, cards: [decision(id)] }).slots[0]!,
      );
      const others = Array.from({ length: 99 }, (_, i) =>
        decision("other-" + i, "work", "X"),
      );
      for (const ids of [
        ["D1", "D2"],
        ["D2", "D1"],
      ]) {
        const cards = [...others, decision(id)];
        const inbox = normalizeNeedsYouInbox({ decisions: cards });
        const next = build({
          tasks,
          cards,
          items: [waiting("W", ids)],
          entry: { ...studio, decision_id: id },
        });
        expect(inbox.decisions).toHaveLength(100);
        expect(next.slots.filter((s) => s.work === "W")).toMatchObject([
          { decision: id },
        ]);
        const selected = findDesk(next, origin);
        expect(
          selected && pendingFor(selected, inbox.decisions),
        ).toBeUndefined();
        expect(selected).toBeUndefined();
        const exact = findDesk(next, locked);
        expect(exact && pendingFor(exact, inbox.decisions)?.decision_id).toBe(
          id,
        );
      }
    },
  );

  it("counts distinct IDs per work, including across copies, without creating phantom seats", () => {
    const tasks = [running];
    const origin = deskIdentity(build({ tasks }).slots[0]!);
    for (const ids of [[], ["D1"], ["D1", "D1", ""]]) {
      const next = build({
        tasks,
        cards: [decision("D1")],
        entry: studio,
        items: [waiting("W", ids), waiting("X", ["D2", "D3"])],
      });
      expect(findDesk(next, origin)?.decision).toBe("D1");
      expect(next.slots).toHaveLength(2);
    }
    const unloaded = build({ tasks, items: [waiting("W", ["D1", "D2"])] });
    expect(unloaded.slots).toHaveLength(1);
    expect(findDesk(unloaded, origin)).toBeUndefined();
    const split = build({
      tasks,
      cards: [decision("D1")],
      items: [waiting("W", ["D2"])],
    });
    expect(findDesk(split, origin)).toBeUndefined();
    expect(split.structureSignature).toBe(build({ tasks }).structureSignature);
    const single = build({ tasks, items: [waiting("W")] });
    expect(findDesk(single, origin)).toMatchObject({ work: "W", task: "W" });
  });

  it("returns to neither approval when two cards arrive for the departing task in either order", () => {
    const tasks = [running];
    const origin = deskIdentity(build({ tasks }).slots[0]!);
    const cards = [decision("D1"), decision("D2")];
    const first = build({ tasks, cards });
    const reversed = build({ tasks, cards: [...cards].reverse() });
    expect([first, reversed].map((p) => findDesk(p, origin)?.decision)).toEqual(
      [undefined, undefined],
    );
    for (const next of [first, reversed]) {
      expect(next.slots).toMatchObject([
        { task: "W", work: "W", decision: "D1" },
        { task: "W", work: "W", decision: "D2" },
      ]);
      expect(findDesk(next, { ...origin, decision: "D2" })).toBe(next.slots[1]);
    }
    expect(reversed).toEqual(first);
  });

  it("keeps both Room memberships and stable sibling labels when Studio follows the first pending card", () => {
    const data = { tasks: [running], bothRooms: true };
    const before = build({
      ...data,
      entry: { ...studio, state: "working", decision_id: undefined },
    });
    expect(before.slots).toHaveLength(2);
    const origin = deskIdentity(before.slots.find((s) => s.task === "W")!);
    const pair = (first: string, second: string) =>
      build({
        ...data,
        cards: [decision(first), decision(second)],
        entry: { ...studio, decision_id: first },
      });
    const forward = pair("D1", "D2");
    const reverse = pair("D2", "D1");
    for (const next of [forward, reverse]) {
      expect(findDesk(next, origin)).toBeUndefined();
      expect(next.slots).toMatchObject([
        { room: "origin", decision: "D1", task: "W", work: "W" },
        { room: "origin", decision: "D2", task: "W", work: "W" },
        { room: "work", state: "idle", decision: undefined },
      ]);
    }
    expect(reverse).toEqual(forward);
  });

  it("merges complementary copies after activity disappears and retains the work Room for approval", () => {
    const origin = deskIdentity(build({ tasks: [running] }).slots[0]!);
    const cards = [decision("D1", "work")];
    const items = [waiting("W", ["D1"])];
    for (const room_id of ["origin", "work"]) {
      const next = build({ entry: { ...studio, room_id }, items, cards });
      expect(next.slots).toHaveLength(1);
      const seat = findDesk(next, origin)!;
      expect(seat).toMatchObject({
        room: "origin",
        target: "origin",
        work: "W",
        task: "W",
        decision: "D1",
      });
      expect(
        pendingFor(seat, normalizeNeedsYouInbox({ decisions: cards }).decisions)
          ?.room_id,
      ).toBe("work");
    }
  });

  it("keeps task and work evidence from different copies even with no running task", () => {
    const input = source();
    const copy: Signal = {
      actor: "a",
      room: "origin",
      state: "needs_you",
      decision: "D1",
      work: "W",
      active: true,
    };
    const card = { ...copy, active: false, work: undefined, task: "task" };
    const other = { ...card, decision: "D2" };
    for (const signals of [
      [copy, card, other],
      [other, card, copy],
    ]) {
      expect(plan({ ...input, signals }, "tower").slots).toMatchObject([
        { task: "task", work: "W", decision: "D1" },
        { task: "task", work: "W", decision: "D2" },
      ]);
    }
  });

  it("uses every linked, loaded decision even without a requester, without turning a page of IDs into desks", () => {
    const ids = Array.from({ length: 50 }, (_, i) => "D" + i);
    const cards = ["D2", "D1"].map((id) => ({
      ...decision(id, "work"),
      card: { status: "pending" },
    }));
    const next = build({ cards, items: [waiting("W", ids)] });
    expect(next.slots).toMatchObject([
      { id: "a", room: "origin", task: "W", work: "W", decision: "D1" },
      { id: "a", room: "origin", task: "W", work: "W", decision: "D2" },
    ]);
    expect(build({ cards, items: [waiting("W", ids.reverse())] })).toEqual(
      next,
    );
    expect(build({ items: [waiting("W", ids)] }).slots).toHaveLength(1);
  });

  it("never attributes another requester's approval to the waiting assignee", () => {
    const card = decision("D1", "work");
    const cards = [
      { ...card, card: { ...card.card, requester: { ...actor, id: "b" } } },
    ];
    const next = build({ cards, items: [waiting("W", ["D1"])], entry: studio });
    expect(next.slots.filter((s) => s.decision)).toMatchObject([
      { id: "b", decision: "D1" },
    ]);
    expect(next.slots.find((s) => s.id === "a")).toMatchObject({
      state: "needs_you",
      work: "W",
    });
  });

  it("does not guess a requester among several assignees or reuse a conflicting work link", () => {
    const shared = waiting("W", ["D1"]);
    const other = { ...actor, id: "b" };
    const item = {
      ...shared,
      work_item: {
        ...shared.work_item,
        assignees: [{ actor }, { actor: other }],
      },
    };
    const noRequester = {
      ...decision("D1", "work"),
      card: { status: "pending" },
    };
    const next = build({ cards: [noRequester], items: [item] });
    expect(next.slots).toHaveLength(2);
    expect(next.slots.some((s) => s.decision)).toBe(false);
    const conflict = build({
      entry: studio,
      cards: [decision("D1", "work", "X")],
      items: [shared],
    });
    expect(conflict.slots.some((s) => s.work === "W" && s.decision)).toBe(
      false,
    );
    expect(conflict.slots.some((s) => s.task === "X" && s.work === "W")).toBe(
      false,
    );
  });

  it("bridges only linked cards to a running task even with no waiting origin", () => {
    const next = build({
      tasks: [running],
      items: [waiting("W", ["D1"], null)],
      cards: [decision("D1", "work"), decision("D2", "work")],
    });
    expect(next.slots).toMatchObject([
      { room: "origin", task: "W", work: "W", decision: "D1" },
      { room: "origin", task: "W", work: "W", decision: "D2" },
    ]);
  });

  it("keeps distinct work independent in both directions and never borrows an unrelated Room", () => {
    const tasks = [running],
      items = [waiting("X")];
    const w = deskIdentity(build({ tasks }).slots[0]!);
    const x = deskIdentity(build({ items }).slots[0]!);
    const next = build({ tasks, items });
    expect(next.slots).toHaveLength(2);
    expect(findDesk(next, w)).toMatchObject({
      task: "W",
      work: "W",
      state: "working",
    });
    expect(findDesk(next, x)).toMatchObject({
      task: undefined,
      work: "X",
      state: "needs_you",
    });
    const other = build({ tasks, cards: [decision("D2", "work", "X")] });
    expect(findDesk(other, w)?.decision).toBeUndefined();
    expect(other.slots.filter((s) => s.decision)).toMatchObject([
      { room: "work", decision: "D2" },
    ]);
  });

  it("gives different work-only seats unique stable keys and collapses copies of the same work", () => {
    const items = [waiting("X"), waiting("Y"), waiting("X")];
    const entry = { ...studio, work_item_id: "Y", decision_id: undefined };
    const next = build({ items, entry });
    expect(next.slots).toHaveLength(2);
    expect(new Set(next.slots.map((s) => s.key)).size).toBe(2);
    expect(build({ items: items.reverse(), entry })).toEqual(next);
    expect(
      build({ tasks: [running], items: [waiting("W")] }).slots,
    ).toMatchObject([{ task: "W", work: "W", state: "needs_you" }]);
  });
});

it("carries snapshot and completion times only on the relevant projection, outside layout identity", () => {
  const entry = { ...studio, state: "done" as const, decision_id: undefined };
  const later = "2026-12-27T02:00:04Z";
  const input = source({ entry, generated: later, items: [waiting("X")] });
  expect(input.snapshotAt).toBe(later);
  expect(input.signals.find((s) => s.work === "W")?.completedAt).toBe(time);
  const next = plan(input, "auto");
  expect(next.snapshotAt).toBe(later);
  expect(next.slots.find((s) => s.work === "W")?.completedAt).toBe(time);
  expect(next.slots.find((s) => s.work === "X")?.completedAt).toBeUndefined();
  expect(build({ entry: studio }).slots[0]?.completedAt).toBeUndefined();
  expect(
    build({ entry, tasks: [running] }).slots[0]?.completedAt,
  ).toBeUndefined();
  expect(
    build({ entry: { ...entry, updated_at: later }, items: [waiting("X")] })
      .structureSignature,
  ).toBe(next.structureSignature);
});
