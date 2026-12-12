import fs from "node:fs/promises";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import { SavingsLedger } from "./savings-ledger.js";

const MONTHS = [
  { key: "2026-01", ts: Date.parse("2026-01-15T00:00:00Z") },
  { key: "2026-02", ts: Date.parse("2026-02-15T00:00:00Z") },
  { key: "2026-03", ts: Date.parse("2026-03-15T00:00:00Z") },
] as const;

const MAX_RETAINED_MONTHS = 2;

type Action =
  | {
      readonly op: "record";
      readonly monthIndex: 0 | 1 | 2;
      readonly executedOn: "local" | "cloud";
      readonly tokens: number;
    }
  | { readonly op: "load" }
  | { readonly op: "resetMonth"; readonly monthIndex: 0 | 1 | 2 }
  | {
      readonly op: "setRefModel";
      readonly modelId: "gpt-5" | "claude-sonnet-4-5";
    };

interface ActionReply {
  readonly ok: boolean;
  readonly snapshotCalls?: number;
}

interface MonthTotals {
  readonly monthKey: string;
  readonly localCalls: number;
  readonly cloudCalls: number;
  readonly totalSavedTokens: number;
}

interface Snapshot {
  readonly memory: readonly MonthTotals[];
  readonly disk: readonly MonthTotals[];
  readonly refModel: string;
  readonly diskRefModel: string;
}

interface LedgerApp {
  readonly rootDir: string;
  readonly stateFilePath: string;
  readonly ledger: SavingsLedger;
}

let trialCounter = 0;

function silentLogger() {
  return createJsonLogger({ service: "hybrid-router", level: "off" });
}

function readTotals(ledger: SavingsLedger): readonly MonthTotals[] {
  return MONTHS.map(({ key }) => {
    const snap = ledger.getSnapshot(key);
    return {
      monthKey: key,
      localCalls: snap.total_local_calls,
      cloudCalls: snap.total_cloud_calls,
      totalSavedTokens: snap.total_saved_tokens,
    };
  });
}

async function perform(app: LedgerApp, action: Action): Promise<ActionReply> {
  switch (action.op) {
    case "record": {
      const m = MONTHS[action.monthIndex];
      const snap = await app.ledger.record({
        taskKind: "interactive_chat",
        executedOn: action.executedOn,
        inputTokens: action.tokens,
        outputTokens: action.tokens,
        timestamp: m.ts,
      });
      const calls =
        action.executedOn === "local"
          ? snap.total_local_calls
          : snap.total_cloud_calls;
      return { ok: true, snapshotCalls: calls };
    }
    case "load": {
      await app.ledger.load();
      return { ok: true };
    }
    case "resetMonth": {
      const m = MONTHS[action.monthIndex];
      await app.ledger.resetMonth(m.key);
      return { ok: true };
    }
    case "setRefModel": {
      await app.ledger.setDefaultReferenceModel(action.modelId);
      return { ok: true };
    }
  }
}

const ledgerHost = host<LedgerApp, Action, ActionReply, Snapshot>({
  async open(ctx) {
    const rootDir = path.join(ctx.dataDir, `trial-${String(++trialCounter)}`);
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.mkdir(rootDir, { recursive: true });
    const stateFilePath = path.join(rootDir, "savings-ledger.json");
    const ledger = new SavingsLedger({
      stateFilePath,
      maxRetainedMonths: MAX_RETAINED_MONTHS,
      logger: silentLogger(),
      now: () => MONTHS[2].ts,
    });
    return {
      rootDir,
      stateFilePath,
      ledger,
    };
  },
  act: (app, action) => perform(app, action),
  round: (app, actions) => Promise.all(actions.map((a) => perform(app, a))),
  async observe(app) {
    const reloaded = new SavingsLedger({
      stateFilePath: app.stateFilePath,
      maxRetainedMonths: MAX_RETAINED_MONTHS,
      logger: silentLogger(),
      now: () => MONTHS[2].ts,
    });
    await reloaded.load();
    return {
      memory: readTotals(app.ledger),
      disk: readTotals(reloaded),
      refModel: app.ledger.getSnapshot(MONTHS[2].key).referenceModelId,
      diskRefModel: reloaded.getSnapshot(MONTHS[2].key).referenceModelId,
    };
  },
  async close(app) {
    await fs.rm(app.rootDir, { recursive: true, force: true });
  },
});

export default test<Action, undefined, { ledger: typeof ledgerHost }>({
  id: "savings-ledger",
  description:
    "SavingsLedger concurrent record/load/reset persistence and month-retention invariants",
  maxSteps: 12,
  concurrency: 2,
  hosts: { ledger: ledgerHost },
  choices(): Choice<Action>[] {
    return [
      choice<Action>(
        { op: "record", monthIndex: 0, executedOn: "local", tokens: 100 },
        2,
      ),
      choice<Action>(
        { op: "record", monthIndex: 1, executedOn: "local", tokens: 200 },
        3,
      ),
      choice<Action>(
        { op: "record", monthIndex: 2, executedOn: "local", tokens: 300 },
        3,
      ),
      choice<Action>(
        { op: "record", monthIndex: 2, executedOn: "cloud", tokens: 150 },
        2,
      ),
      choice<Action>({ op: "load" }, 2),
      choice<Action>({ op: "resetMonth", monthIndex: 1 }),
      choice<Action>({ op: "resetMonth", monthIndex: 2 }),
      choice<Action>({ op: "setRefModel", modelId: "gpt-5" }),
      choice<Action>({ op: "setRefModel", modelId: "claude-sonnet-4-5" }),
    ];
  },
  act(w, action) {
    w.hosts.ledger.send(action);
  },
  check(w) {
    const snap = w.snapshots.ledger;

    const populatedMonths = snap.memory.filter(
      (m) => m.localCalls + m.cloudCalls > 0,
    ).length;
    assert(
      populatedMonths <= MAX_RETAINED_MONTHS,
      "retained-months-bounded",
      `populated months (${String(populatedMonths)}) exceeded maxRetainedMonths (${String(MAX_RETAINED_MONTHS)})`,
    );

    expect(snap.disk, "disk-matches-memory").toEqual(snap.memory);
    expect(snap.diskRefModel, "disk-ref-model-matches-memory").toEqual(
      snap.refModel,
    );
  },
});
