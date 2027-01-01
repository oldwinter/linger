import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import {
  DEMO_CREW_PERSONAS,
  LEAD_MASCOT_PERSONA,
  type FactoryBoardSnapshot,
  type FactoryCardView,
  type FactoryColumnId,
  type FactoryCrewSlotState,
  type FactoryHourlyBucket,
  type FactoryTagTone,
} from "./factory-model";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

interface DemoTaskTemplate {
  readonly file: string;
  readonly tagKey: Message<string>;
  readonly tagTone: FactoryTagTone;
  readonly titleKey: Message<string>;
}

const DEMO_TASK_POOL: readonly DemoTaskTemplate[] = [
  {
    file: "skills/local-dedup.ts",
    tagKey: fm.tagBug,
    tagTone: "bug",
    titleKey: fm.demoTask01,
  },
  {
    file: "work-items/factory.tsx",
    tagKey: fm.tagDesign,
    tagTone: "design",
    titleKey: fm.demoTask02,
  },
  {
    file: "agent-tower/power.ts",
    tagKey: fm.tagSpeed,
    tagTone: "speed",
    titleKey: fm.demoTask03,
  },
  {
    file: "desktop/titlebar.ts",
    tagKey: fm.tagDesign,
    tagTone: "design",
    titleKey: fm.demoTask04,
  },
  {
    file: "local-models/warm.ts",
    tagKey: fm.tagSpeed,
    tagTone: "speed",
    titleKey: fm.demoTask05,
  },
  {
    file: "teamhub/wal-guard.go",
    tagKey: fm.tagSafety,
    tagTone: "safety",
    titleKey: fm.demoTask06,
  },
  {
    file: "rooms/approval-card.tsx",
    tagKey: fm.tagFeature,
    tagTone: "feature",
    titleKey: fm.demoTask07,
  },
  {
    file: "wiki/backlinks.ts",
    tagKey: fm.tagInfra,
    tagTone: "infra",
    titleKey: fm.demoTask08,
  },
  {
    file: "work-items/batch.ts",
    tagKey: fm.tagFeature,
    tagTone: "feature",
    titleKey: fm.demoTask09,
  },
  {
    file: "rooms/paste-hook.ts",
    tagKey: fm.tagBug,
    tagTone: "bug",
    titleKey: fm.demoTask10,
  },
  {
    file: "app/visual-theme.css",
    tagKey: fm.tagDesign,
    tagTone: "design",
    titleKey: fm.demoTask11,
  },
  {
    file: "storage/lru-trim.ts",
    tagKey: fm.tagInfra,
    tagTone: "infra",
    titleKey: fm.demoTask12,
  },
  {
    file: "voice/captions.tsx",
    tagKey: fm.tagFeature,
    tagTone: "feature",
    titleKey: fm.demoTask13,
  },
  {
    file: "core/flags.ts",
    tagKey: fm.tagSafety,
    tagTone: "safety",
    titleKey: fm.demoTask14,
  },
  {
    file: "work-items/kbd-nav.ts",
    tagKey: fm.tagBug,
    tagTone: "bug",
    titleKey: fm.demoTask15,
  },
  {
    file: "work-items/timelapse.ts",
    tagKey: fm.tagFeature,
    tagTone: "feature",
    titleKey: fm.demoTask16,
  },
  {
    file: "desktop/notify-bus.ts",
    tagKey: fm.tagSpeed,
    tagTone: "speed",
    titleKey: fm.demoTask17,
  },
  {
    file: "secguard/verify.go",
    tagKey: fm.tagSafety,
    tagTone: "safety",
    titleKey: fm.demoTask18,
  },
];

export interface DemoCardRecord {
  addLines: number;
  agentId: string | null;
  approvedBy: string | null;
  col: FactoryColumnId;
  delLines: number;
  file: string;
  freshShipped: boolean;
  id: string;
  inFlight: boolean;
  justSpawned: boolean;
  num: number;
  placeholder: boolean;
  progress: number;
  reviewerId: string | null;
  reviewing: boolean;
  shippedAt: string;
  stepIndex: number;
  tagKey: Message<string>;
  tagTone: FactoryTagTone;
  titleKey: Message<string>;
}

export interface DemoAgentState {
  cardId: string | null;
  progress: number;
  status: "idle" | "flying" | "working" | "reviewing" | "returning";
}

export interface DemoFactoryState {
  agentState: Map<string, DemoAgentState>;
  approvingBatch: boolean;
  cards: Map<string, DemoCardRecord>;
  columns: Record<FactoryColumnId, string[]>;
  hourly: { agent: number; you: number }[];
  nextTicketNum: number;
  poolIdx: number;
  shippedTotal: number;
  simMinutes: number;
}

export function formatSimClock(simMinutes: number): string {
  const h = Math.floor(simMinutes / 60) % 24;
  const m = Math.floor(simMinutes % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function createDemoCardRecord(
  state: DemoFactoryState,
  col: FactoryColumnId,
): DemoCardRecord {
  const tpl = DEMO_TASK_POOL[state.poolIdx % DEMO_TASK_POOL.length]!;
  state.poolIdx += 1;
  const num = state.nextTicketNum;
  state.nextTicketNum += 1;
  const record: DemoCardRecord = {
    addLines: Math.floor(24 + ((num * 37) % 145)),
    agentId: null,
    approvedBy: null,
    col,
    delLines: Math.floor(4 + ((num * 13) % 38)),
    file: tpl.file,
    freshShipped: false,
    id: `demo-card-${num}`,
    inFlight: false,
    justSpawned: false,
    num,
    placeholder: false,
    progress: 0,
    reviewerId: null,
    reviewing: false,
    shippedAt: formatSimClock(state.simMinutes),
    stepIndex: 0,
    tagKey: tpl.tagKey,
    tagTone: tpl.tagTone,
    titleKey: tpl.titleKey,
  };
  state.cards.set(record.id, record);
  return record;
}

/** Creates an isolated, seeded Sandbox Demo board mirroring the approved prototype. */
export function createInitialDemoState(): DemoFactoryState {
  const state: DemoFactoryState = {
    agentState: new Map(
      DEMO_CREW_PERSONAS.map((agent) => [
        agent.id,
        { cardId: null, progress: 0, status: "idle" as const },
      ]),
    ),
    approvingBatch: false,
    cards: new Map(),
    columns: { todo: [], working: [], ready: [], shipped: [] },
    hourly: Array.from({ length: 24 }, (_, h) => ({
      agent: h < 9 ? Math.floor(2 + Math.sin(h * 0.7) * 2 + (h % 3)) : 0,
      you: h < 9 ? (h % 4 === 0 ? 2 : 1) : 0,
    })),
    nextTicketNum: 408,
    poolIdx: 0,
    shippedTotal: 18,
    simMinutes: 8 * 60 + 40,
  };

  for (let i = 0; i < 6; i += 1) {
    const c = createDemoCardRecord(state, "todo");
    state.columns.todo.push(c.id);
  }
  for (let i = 0; i < 3; i += 1) {
    const c = createDemoCardRecord(state, "ready");
    c.approvedBy = i % 2 === 0 ? "Biscuit" : "Pebble";
    state.columns.ready.push(c.id);
  }
  const shippedTimes = ["08:30", "08:10", "07:45", "07:20"] as const;
  for (let i = 0; i < shippedTimes.length; i += 1) {
    const c = createDemoCardRecord(state, "shipped");
    c.shippedAt = shippedTimes[i]!;
    state.columns.shipped.push(c.id);
  }
  const initialBuilders = [DEMO_CREW_PERSONAS[0]!, DEMO_CREW_PERSONAS[1]!];
  initialBuilders.forEach((agent, idx) => {
    const c = createDemoCardRecord(state, "working");
    c.agentId = agent.id;
    c.progress = idx === 0 ? 0.62 : 0.28;
    c.stepIndex = idx === 0 ? 1 : 0;
    state.columns.working.push(c.id);
    state.agentState.set(agent.id, {
      cardId: c.id,
      progress: c.progress,
      status: "working",
    });
  });

  return state;
}

export function demoStepLabel(
  stepIndex: number,
  file: string,
  t: Translate,
): string {
  switch (stepIndex) {
    case 0:
      return t(fm.demoStepReading, { file });
    case 1:
      return t(fm.demoStepEditing, { file });
    case 2:
      return t(fm.demoStepWiring);
    case 3:
      return t(fm.demoStepTesting);
    case 4:
      return t(fm.demoStepVerifying);
    default:
      return t(fm.demoStepCheckingPr);
  }
}

export function findFreeDemoAgent(
  state: DemoFactoryState,
  role: "builder" | "reviewer",
) {
  const free = DEMO_CREW_PERSONAS.filter(
    (agent) =>
      agent.role === role && state.agentState.get(agent.id)?.status === "idle",
  );
  if (free.length === 0) return null;
  return free[Math.floor(Math.random() * free.length)] ?? null;
}

export function bumpDemoHourlyChart(
  state: DemoFactoryState,
  who: "agent" | "you",
): void {
  const hour = Math.floor(state.simMinutes / 60) % 24;
  const bucket = state.hourly[hour];
  if (!bucket) return;
  bucket[who] = Math.min(18, bucket[who] + 1);
}

/** Projects mutable sandbox demo state into an immutable FactoryBoardSnapshot for rendering. */
export function snapshotDemoFactoryState(
  state: DemoFactoryState,
  t: Translate,
): FactoryBoardSnapshot {
  const cardsById = new Map<string, FactoryCardView>();
  const toCardView = (record: DemoCardRecord): FactoryCardView => {
    const reviewer = record.reviewerId
      ? DEMO_CREW_PERSONAS.find((a) => a.id === record.reviewerId)
      : undefined;
    let statusText = t(fm.statusNextInLine);
    let statusTone: FactoryCardView["statusTone"] = "muted";

    if (record.col === "working") {
      statusText = demoStepLabel(record.stepIndex, record.file, t);
      statusTone = "mono";
    } else if (record.col === "ready") {
      if (record.reviewing && reviewer) {
        statusText = t(fm.statusReviewing, { name: reviewer.name });
        statusTone = "muted";
      } else {
        statusText = record.approvedBy
          ? t(fm.statusApproved)
          : t(fm.statusTestsPass);
        statusTone = "pass";
      }
    } else if (record.col === "shipped") {
      statusText = t(fm.statusShippedAt, { time: record.shippedAt });
      statusTone = "pass";
    }

    const view: FactoryCardView = {
      addLines: record.addLines,
      agentId: record.agentId,
      approvable:
        record.col === "ready" && !record.inFlight && !record.reviewing,
      col: record.col,
      delLines: record.delLines,
      freshShipped: record.freshShipped,
      id: record.id,
      inFlight: record.inFlight,
      justSpawned: record.justSpawned,
      num: record.num,
      placeholder: record.placeholder,
      progress: record.progress,
      reviewerId: record.reviewerId,
      reviewing: record.reviewing,
      shippedAt: record.shippedAt,
      statusText,
      statusTone,
      tagLabel: t(record.tagKey),
      tagTone: record.tagTone,
      title: t(record.titleKey),
      waitingForApproval: false,
    };
    cardsById.set(view.id, view);
    return view;
  };

  const columns: Record<FactoryColumnId, FactoryCardView[]> = {
    todo: state.columns.todo
      .map((id) => state.cards.get(id))
      .filter((c): c is DemoCardRecord => Boolean(c))
      .map(toCardView),
    working: state.columns.working
      .map((id) => state.cards.get(id))
      .filter((c): c is DemoCardRecord => Boolean(c))
      .map(toCardView),
    ready: state.columns.ready
      .map((id) => state.cards.get(id))
      .filter((c): c is DemoCardRecord => Boolean(c))
      .map(toCardView),
    shipped: state.columns.shipped
      .map((id) => state.cards.get(id))
      .filter((c): c is DemoCardRecord => Boolean(c))
      .map(toCardView),
  };

  const crew: FactoryCrewSlotState[] = DEMO_CREW_PERSONAS.map((persona) => {
    const st = state.agentState.get(persona.id);
    const card = st?.cardId ? state.cards.get(st.cardId) : undefined;
    return {
      cardId: st?.cardId ?? null,
      persona,
      progress: st?.progress ?? 0,
      status: st?.status ?? "idle",
      ticketNum: card?.num ?? null,
    };
  });

  const hourly: FactoryHourlyBucket[] = state.hourly.map((bucket) => ({
    agent: bucket.agent,
    you: bucket.you,
  }));

  return {
    approvableReadyCount: columns.ready.filter((c) => c.approvable).length,
    cardsById,
    columns,
    crew,
    currentHour: Math.floor(state.simMinutes / 60) % 24,
    hourly,
    lead: {
      ...LEAD_MASCOT_PERSONA,
      harness: t(fm.leadRoleBadge),
    },
    readyCount: columns.ready.length,
    shippedTotal: state.shippedTotal,
    workingCount: columns.working.length,
  };
}
