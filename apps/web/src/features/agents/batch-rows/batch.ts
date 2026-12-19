import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { parseTable, renderInputs } from "./table";

export interface Row {
  attempts: number;
  status: "pending" | "running" | "done" | "failed" | "uncertain" | "cancelled";
  result?: string;
  issue?:
    | "rejected"
    | "blocked"
    | "invalidResult"
    | "offline"
    | "busy"
    | "access";
}
export interface Batch {
  id: string;
  source: string;
  template: string;
  model: string;
  revision: number;
  confirmed: boolean;
  cancelled: boolean;
  rows: Row[];
}

export type Action = "sample" | "remaining" | "retry";

export function eligible(batch: Batch, action: Action) {
  return batch.rows.flatMap((row, i) => {
    if (batch.cancelled) return [];
    if (action === "retry")
      return row.status === "failed" && row.attempts < 3 ? [i] : [];
    if (action === "sample" && i >= 2) return [];
    return row.status === "pending" ? [i] : [];
  });
}

export function restoreBatch(raw: string): Batch {
  const batch: Batch = JSON.parse(raw);
  const table = parseTable(batch.source);
  if (
    typeof table === "string" ||
    typeof batch.template !== "string" ||
    typeof renderInputs(table, batch.template) === "string" ||
    !/^[a-f0-9-]{36}$/u.test(batch.id) ||
    typeof batch.model !== "string" ||
    !Number.isSafeInteger(batch.revision) ||
    typeof batch.confirmed !== "boolean" ||
    typeof batch.cancelled !== "boolean" ||
    !Array.isArray(batch.rows) ||
    batch.rows.length !== table.rows.length
  )
    throw new Error("Invalid saved table");
  for (const row of batch.rows) {
    if (
      ![
        "pending",
        "running",
        "done",
        "failed",
        "uncertain",
        "cancelled",
      ].includes(row.status) ||
      !Number.isInteger(row.attempts) ||
      row.attempts < 0 ||
      row.attempts > 3 ||
      (row.status === "pending" && row.attempts !== 0) ||
      (row.result !== undefined && typeof row.result !== "string") ||
      (row.issue !== undefined &&
        ![
          "rejected",
          "blocked",
          "invalidResult",
          "offline",
          "busy",
          "access",
        ].includes(row.issue))
    )
      throw new Error("Invalid saved row");
    if (row.status === "running") row.status = "uncertain";
  }
  return batch;
}

export function cancelBatch(batch: Batch): Batch {
  return {
    ...batch,
    cancelled: true,
    rows: batch.rows.map((row) => {
      if (row.status === "running") return { ...row, status: "uncertain" };
      if (row.status === "pending") return { ...row, status: "cancelled" };
      return row;
    }),
  };
}

function failure(error: unknown): Pick<Row, "status" | "issue"> {
  if (error instanceof TeamHubError) {
    switch (error.code) {
      case "BATCH_ROW_REJECTED":
        return { status: "failed", issue: "rejected" };
      case "BATCH_TOOL_BLOCKED":
        return { status: "failed", issue: "blocked" };
      case "BATCH_INVALID_RESULT":
        return { status: "failed", issue: "invalidResult" };
      case "BATCH_MODEL_UNAVAILABLE":
        return { status: "failed", issue: "offline" };
      case "BATCH_BUSY":
        return { status: "failed", issue: "busy" };
    }
    if (
      [401, 403, 404].includes(error.status) ||
      error.code === "AGENT_UPDATE_UNAVAILABLE" ||
      error.code === "AGENT_CONFIGURATION_CONFLICT"
    )
      return { status: "uncertain", issue: "access" };
  }
  return { status: "uncertain" };
}

export interface RunControl {
  signal: AbortSignal;
  pause: boolean;
}

// Checkpoint before each request. A crash can leave a row uncertain, never queued.
export async function executeRows(
  start: Batch,
  action: Action,
  inputs: string[],
  control: RunControl,
  save: (batch: Batch) => void,
  send: (key: string, prompt: string) => Promise<string>,
) {
  const queue = eligible(start, action);
  let batch = {
    ...start,
    confirmed: start.confirmed || action === "remaining",
  };
  for (const i of queue) {
    if (control.pause || control.signal.aborted) break;
    const attempts = batch.rows[i]!.attempts + 1;
    function update(row: Row) {
      batch = {
        ...batch,
        rows: batch.rows.map((prev, index) => (index === i ? row : prev)),
      };
      save(batch);
    }
    update({ status: "running", attempts });
    let row: Row;
    try {
      const result = await send(`${batch.id}.${i + 1}.${attempts}`, inputs[i]!);
      row =
        typeof result === "string" && result.trim()
          ? { status: "done", attempts, result }
          : { status: "uncertain", attempts };
    } catch (error) {
      row = { attempts, ...failure(error) };
    }
    if (control.signal.aborted) break;
    update(row);
    if (
      row.status === "uncertain" ||
      row.issue === "offline" ||
      row.issue === "busy"
    )
      break;
  }
}
