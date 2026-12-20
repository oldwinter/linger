// @vitest-environment jsdom
import Papa from "papaparse";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";

import {
  cancelBatch,
  eligible,
  executeRows,
  restoreBatch,
  type Batch,
} from "./batch";
import {
  batchStorageKey,
  clearBatchRows,
  hasBatchRows,
  openBatchStorage,
} from "./batch-storage";
import { exportTable, parseTable, renderInputs } from "./table";

const inputs = ["one", "two", "three", "four"];
function create(): Batch {
  return {
    id: "41e48758-dd89-42a9-ba1b-0879854cbcc6",
    source: "Text\n" + inputs.join("\n"),
    model: "local",
    revision: 1,
    template: "{{Text}}",
    cancelled: false,
    confirmed: false,
    rows: inputs.map(() => ({ status: "pending", attempts: 0 })),
  };
}
function runner() {
  const controller = new AbortController();
  const control = { signal: controller.signal, pause: false };
  let saved = create();
  const save = (value: Batch) => {
    saved = value;
  };
  return {
    controller,
    control,
    save,
    get saved() {
      return saved;
    },
  };
}
function error(code: string, status = 503) {
  return new TeamHubError({ code, status, message: "failure" });
}

describe("table mapping and export", () => {
  it("keeps quoted multiline fields, escaped quotes and literal nested tokens", () => {
    const table = parseTable(
      '\uFEFFId,Text\r\n01,"one, ""two""\r\n{{Id}}"\r\n',
    );
    expect(table).toEqual({
      headers: ["Id", "Text"],
      rows: [["01", 'one, "two"\n{{Id}}']],
    });
    if (typeof table === "string") throw new Error(table);
    expect(renderInputs(table, "{{Id}} - {{Text}}")).toEqual([
      '01 - one, "two"\n{{Id}}',
    ]);
    expect(renderInputs(table, "{{Id}} {{Missing}}")).toBe("mapColumn");
    expect(renderInputs(table, "{{Id}} {{")).toBe("mapColumn");
    expect(parseTable('A\tB\n1\t"x,y"')).toEqual({
      headers: ["A", "B"],
      rows: [["1", "x,y"]],
    });
  });
  it("rejects invalid headers, quotes, shapes and unbounded input", () => {
    expect(parseTable("X, X\na,b")).toBe("invalidHeader");
    expect(parseTable('X\n"oops')).toBe("invalidTable");
    expect(parseTable("X,Y\nx")).toBe("invalidShape");
    expect(parseTable("X\n" + "a\n".repeat(101))).toBe("tooLarge");
    expect(parseTable("a".repeat(262145))).toBe("tooLarge");
    expect(
      renderInputs(
        { headers: ["X"], rows: [["a".repeat(240000)]] },
        "{{X}}".repeat(750),
      ),
    ).toBe("invalidInput");
  });
  it("round trips quotes and neutralizes formulas in headers, source, result and error", () => {
    const csv = exportTable(
      {
        headers: ["=name", "text", "code"],
        rows: [["\t@x", 'one, "two"\nthree', " \u200b-4"]],
      },
      [["+CMD", "\r=1", "\uff1d1"]],
      ["result", "reason", "fullwidth"],
    );
    expect(Papa.parse(csv).data).toEqual([
      ["'=name", "text", "code", "result", "reason", "fullwidth"],
      [
        "'\t@x",
        'one, "two"\nthree',
        "' \u200b-4",
        "'+CMD",
        "'\r=1",
        "'\uff1d1",
      ],
    ]);
  });
});

describe("row execution", () => {
  it("stops at two, saves before sending, pauses and resumes without replaying samples", async () => {
    const r = runner();
    const send = vi.fn(async (key: string, input: string) => {
      const index = inputs.indexOf(input);
      expect(key).toBe(r.saved.id + "." + (index + 1) + ".1");
      expect(r.saved.rows[index]?.status).toBe("running");
      if (index === 2) r.control.pause = true;
      return input;
    });
    await executeRows(r.saved, "sample", inputs, r.control, r.save, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(r.saved.confirmed).toBe(false);
    expect(eligible(r.saved, "sample")).toEqual([]);
    await executeRows(r.saved, "remaining", inputs, r.control, r.save, send);
    expect(r.saved.confirmed).toBe(true);
    expect(eligible(r.saved, "remaining")).toEqual([3]);
    r.control.pause = false;
    await executeRows(
      restoreBatch(JSON.stringify(r.saved)),
      "remaining",
      inputs,
      r.control,
      r.save,
      send,
    );
    expect(send.mock.calls.map((args) => args[1])).toEqual(inputs);
    expect(r.saved.rows.map((row) => row.result)).toEqual(inputs);
  });
  it("continues through a known row error and only retries that row up to the cap", async () => {
    const r = runner();
    const send = vi.fn(async (_key: string, input: string) => {
      if (input === "one") throw error("BATCH_ROW_REJECTED");
      return input;
    });
    await executeRows(r.saved, "sample", inputs, r.control, r.save, send);
    expect(r.saved.rows.map((row) => row.status)).toEqual([
      "failed",
      "done",
      "pending",
      "pending",
    ]);
    for (let i = 0; i < 3; i++)
      await executeRows(r.saved, "retry", inputs, r.control, r.save, send);
    expect(send.mock.calls.map(([key]) => key.slice(-3))).toEqual([
      "1.1",
      "2.1",
      "1.2",
      "1.3",
    ]);
    expect(eligible(r.saved, "retry")).toEqual([]);
  });
  it("keeps interruption and cancellation terminal despite late success", async () => {
    const r = runner();
    const send = vi.fn(async () => {
      const recovered = restoreBatch(JSON.stringify(r.saved));
      expect(recovered.rows[0]?.status).toBe("uncertain");
      expect(eligible(recovered, "sample")).toEqual([1]);
      expect(eligible(recovered, "retry")).toEqual([]);
      r.controller.abort();
      r.save(cancelBatch(r.saved));
      return "late";
    });
    await executeRows(r.saved, "sample", inputs, r.control, r.save, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.saved.rows.map((row) => row.status)).toEqual([
      "uncertain",
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(eligible(r.saved, "remaining")).toEqual([]);
  });
  it.each([
    [error("BATCH_ATTEMPT_SPENT", 409), "uncertain"],
    [error("AGENT_SPONSOR_REQUIRED", 403), "uncertain"],
    [new Error("lost"), "uncertain"],
    [error("BATCH_MODEL_UNAVAILABLE"), "failed"],
  ] as const)("stops dispatch on %s", async (failure, status) => {
    const r = runner(),
      send = vi.fn().mockRejectedValue(failure);
    await executeRows(r.saved, "sample", inputs, r.control, r.save, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.saved.rows[0]?.status).toBe(status);
    expect(eligible(r.saved, "retry")).toEqual(status === "failed" ? [0] : []);
  });
  it("never sends after a failed checkpoint", async () => {
    const r = runner(),
      send = vi.fn();
    await expect(
      executeRows(
        r.saved,
        "sample",
        inputs,
        r.control,
        () => {
          throw new Error("full");
        },
        send,
      ),
    ).rejects.toThrow("full");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("local table copies", () => {
  afterEach(clearAccountPreferenceKeys);
  it("clears only the current account's saved tables from browser settings", () => {
    const actor = [{ kind: "human", account_id: "a" }] as const;
    const other = [{ kind: "human", account_id: "a:other" }] as const;
    openBatchStorage(batchStorageKey("a", "t", "x")).write(create());
    openBatchStorage(batchStorageKey("a:other", "t", "x")).write(create());
    clearBatchRows(undefined);
    expect(hasBatchRows(actor)).toBe(true);
    clearBatchRows(actor);
    expect(hasBatchRows(actor)).toBe(false);
    expect(hasBatchRows(other)).toBe(true);
  });
  it("isolates accounts, spaces and Agents, rejects stale writes and clears on logout", () => {
    const key = batchStorageKey("a", "t", "x");
    const first = openBatchStorage(key),
      stale = openBatchStorage(key);
    first.write(create());
    expect(openBatchStorage(key).raw).toBeTruthy();
    for (const other of [
      batchStorageKey("b", "t", "x"),
      batchStorageKey("a", "s", "x"),
      batchStorageKey("a", "t", "y"),
    ])
      expect(openBatchStorage(other).raw).toBeNull();
    expect(() => stale.write(create())).toThrow();
    clearAccountPreferenceKeys();
    expect(openBatchStorage(key).raw).toBeNull();
    expect(() => first.write(create())).toThrow();
  });
});
