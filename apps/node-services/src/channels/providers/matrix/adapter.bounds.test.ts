import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import { MatrixAdapter } from "./adapter.js";
import type { MatrixRoomEvent, MatrixSyncResponse } from "./protocol.js";

const PUBLIC_LOOKUP = async () => [{ address: "8.8.8.8", family: 4 as const }];
const ROOM_ID = "!dm:example.test";
const BOT_USER_ID = "@bot:example.test";
const OWNER_USER_ID = "@owner:example.test";
const BASE_TS = Date.parse("2026-12-28T00:00:00Z");

function silentLogger(records?: Array<{ level: string; event: string }>) {
  return createJsonLogger({
    service: "test",
    write: (line) => {
      if (!records) return;
      const parsed = JSON.parse(line) as { level?: string; event?: string };
      if (parsed.level && parsed.event) {
        records.push({ level: parsed.level, event: parsed.event });
      }
    },
  });
}

function makeDirectSync(
  nextBatch: string,
  events: readonly MatrixRoomEvent[],
): MatrixSyncResponse {
  return {
    next_batch: nextBatch,
    account_data: {
      events: [
        {
          type: "m.direct",
          content: { [OWNER_USER_ID]: [ROOM_ID] },
        },
      ],
    },
    rooms: {
      join: {
        [ROOM_ID]: {
          timeline: { events },
        },
      },
    },
  };
}

function makeTextEvent(
  eventId: string,
  body: string,
  sender = OWNER_USER_ID,
): MatrixRoomEvent {
  return {
    type: "m.room.message",
    event_id: eventId,
    sender,
    origin_server_ts: BASE_TS,
    content: { msgtype: "m.text", body },
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("MatrixAdapter bounded dedup and retry maps", () => {
  it("bounds #completed to 2000 entries when unpaired messages lack a pairing code", async () => {
    const controller = new AbortController();
    const responses: MatrixSyncResponse[] = [
      makeDirectSync("batch-1", [makeTextEvent("$seed-nocode", "ABC234")]),
      makeDirectSync(
        "batch-2",
        Array.from({ length: 2_000 }, (_, i) =>
          makeTextEvent(`$pad-nocode-${String(i)}`, "plain chat message"),
        ),
      ),
      makeDirectSync("batch-3", [
        makeTextEvent("$seed-nocode", "ABC234"),
        makeTextEvent("$pad-nocode-1999", "ABC234"),
      ]),
    ];
    let syncIndex = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    let claimCalls = 0;
    const adapter = new MatrixAdapter({
      bindingId: "mx-bound-unpaired-nocode",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      initialState: { sync_since: "batch-0" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onClaimPairing: async () => {
        claimCalls += 1;
        return { claimed: false };
      },
    });

    // $seed-nocode was evicted after 2,000 unpaired non-code events, so Sync 3
    // re-evaluates $seed-nocode (2nd claim call) while $pad-nocode-1999 stays
    // deduplicated inside the 2,000-entry window.
    expect(claimCalls).toBe(2);
  });

  it("bounds #completed to 2000 entries across pairing-claim completions", async () => {
    const controller = new AbortController();
    const responses: MatrixSyncResponse[] = [
      makeDirectSync(
        "batch-1",
        Array.from({ length: 2_001 }, (_, i) =>
          makeTextEvent(`$claim-${String(i)}`, "ABC234"),
        ),
      ),
      makeDirectSync("batch-2", [
        makeTextEvent("$claim-0", "ABC234"),
        makeTextEvent("$claim-2000", "ABC234"),
      ]),
    ];
    let syncIndex = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    let claimCalls = 0;
    const adapter = new MatrixAdapter({
      bindingId: "mx-bound-pairing-claim",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      initialState: { sync_since: "batch-0" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onClaimPairing: async () => {
        claimCalls += 1;
        return { claimed: false };
      },
    });

    // 2,001 unique events in batch-1 + 1 re-processed $claim-0 (evicted) in
    // batch-2; $claim-2000 remains deduplicated.
    expect(claimCalls).toBe(2_002);
  });

  it("bounds #completed to 2000 entries across paired empty-body events", async () => {
    const controller = new AbortController();
    const responses: MatrixSyncResponse[] = [
      makeDirectSync("batch-1", [makeTextEvent("$paired-seed", "hello")]),
      makeDirectSync(
        "batch-2",
        Array.from({ length: 2_000 }, (_, i) =>
          makeTextEvent(`$empty-${String(i)}`, ""),
        ),
      ),
      makeDirectSync("batch-3", [
        makeTextEvent("$paired-seed", "hello again"),
        makeTextEvent("$empty-1999", "non-empty replay"),
      ]),
    ];
    let syncIndex = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const deliveredIds: string[] = [];
    const adapter = new MatrixAdapter({
      bindingId: "mx-bound-empty-body",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: OWNER_USER_ID,
      initialState: { room_id: ROOM_ID, sync_since: "batch-0" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        deliveredIds.push(msg.externalId);
        return true;
      },
      onStatus: async () => true,
    });

    // $paired-seed was evicted by the 2,000 empty events while $empty-1999
    // remained in #completed and was deduplicated.
    expect(deliveredIds).toEqual(["$paired-seed", "$paired-seed"]);
  });

  it("bounds #retryAttempts with deterministic eviction when failing events exceed cap", async () => {
    const controller = new AbortController();
    const logs: Array<{ level: string; event: string }> = [];
    const responses: MatrixSyncResponse[] = [
      // Attempt 1 & 2 on $retry-seed -> reaches attempts=2.
      makeDirectSync("batch-1", [makeTextEvent("$retry-seed", "retry me")]),
      makeDirectSync("batch-1", [makeTextEvent("$retry-seed", "retry me")]),
      // 2,000 distinct failing events push $retry-seed out of #retryAttempts.
      makeDirectSync(
        "batch-1",
        Array.from({ length: 2_000 }, (_, i) =>
          makeTextEvent(`$retry-pad-${String(i)}`, "pad"),
        ),
      ),
      // $retry-seed fails once more; if evicted, it starts at attempt 1 rather
      // than immediately dropping at attempt 3 and advancing sync_since.
      makeDirectSync("batch-1", [makeTextEvent("$retry-seed", "retry me")]),
    ];
    let syncIndex = 0;
    const seenSince: Array<string | null> = [];
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        seenSince.push(new URL(url).searchParams.get("since"));
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const adapter = new MatrixAdapter({
      bindingId: "mx-bound-retries",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: OWNER_USER_ID,
      initialState: { room_id: ROOM_ID, sync_since: "batch-0" },
      logger: silentLogger(logs),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => false,
      onStatus: async () => true,
    });

    expect(
      logs.filter((entry) => entry.event === "channels.matrix_inbound_dropped"),
    ).toHaveLength(0);
    // Sync cursor never advanced to batch-1 because $retry-seed restarted at attempt 1.
    expect(seenSince).toEqual([
      "batch-0",
      "batch-0",
      "batch-0",
      "batch-0",
      "batch-0",
    ]);
  });

  it("clears #retryAttempts on event completion and when sync cursor advances past vanished events", async () => {
    const controller = new AbortController();
    const logs: Array<{ level: string; event: string }> = [];
    const responses: MatrixSyncResponse[] = [
      // $vanished-ev fails twice (attempts=2), holding batch-0.
      makeDirectSync("batch-1", [makeTextEvent("$vanished-ev", "first")]),
      makeDirectSync("batch-1", [makeTextEvent("$vanished-ev", "first")]),
      // Next sync advances past batch-0 without $vanished-ev -> clears orphan.
      makeDirectSync("batch-1", []),
      // Later sync delivers $vanished-ev failing once; must NOT drop immediately.
      makeDirectSync("batch-2", [makeTextEvent("$vanished-ev", "reappeared")]),
    ];
    let syncIndex = 0;
    const seenSince: Array<string | null> = [];
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        seenSince.push(new URL(url).searchParams.get("since"));
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const adapter = new MatrixAdapter({
      bindingId: "mx-retry-cleanup",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: OWNER_USER_ID,
      initialState: { room_id: ROOM_ID, sync_since: "batch-0" },
      logger: silentLogger(logs),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => false,
      onStatus: async () => true,
    });

    expect(
      logs.filter((entry) => entry.event === "channels.matrix_inbound_dropped"),
    ).toHaveLength(0);
    // batch-0 advanced to batch-1 on sync 3, then held at batch-1 on sync 4.
    expect(seenSince).toEqual([
      "batch-0",
      "batch-0",
      "batch-0",
      "batch-1",
      "batch-1",
    ]);
  });

  it("clears #retryAttempts in #markEventCompleted even without sync cursor advance", async () => {
    const controller = new AbortController();
    const logs: Array<{ level: string; event: string }> = [];
    const responses: MatrixSyncResponse[] = [
      // $recover-ev fails twice (attempts = 2) while holding batch-0.
      makeDirectSync("batch-1", [makeTextEvent("$recover-ev", "first")]),
      makeDirectSync("batch-1", [makeTextEvent("$recover-ev", "first")]),
      // Sync 3 completes $recover-ev via empty-body path while $hold-cursor fails
      // so processed=false and sync_since does NOT advance.
      makeDirectSync("batch-1", [
        makeTextEvent("$recover-ev", ""),
        makeTextEvent("$hold-cursor", "still failing"),
      ]),
      // Sync 4 evicts $recover-ev from #completed via 2,000 empty events while
      // still holding sync_since (never advancing cursor or filling #retryAttempts).
      makeDirectSync("batch-1", [
        ...Array.from({ length: 2_000 }, (_, i) =>
          makeTextEvent(`$evict-pad-${String(i)}`, ""),
        ),
        makeTextEvent("$hold-cursor-2", "still failing"),
      ]),
      // $recover-ev re-enters and fails once; must NOT drop at attempt 3 because
      // #markEventCompleted deleted its #retryAttempts entry on Sync 3.
      makeDirectSync("batch-1", [
        makeTextEvent("$recover-ev", "retried later"),
      ]),
    ];
    let syncIndex = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: BOT_USER_ID });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        const next = responses[syncIndex];
        syncIndex += 1;
        if (!next) {
          controller.abort();
          return Response.json({ next_batch: "batch-done" });
        }
        return Response.json(next);
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const adapter = new MatrixAdapter({
      bindingId: "mx-retry-clear-on-complete",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: OWNER_USER_ID,
      initialState: { room_id: ROOM_ID, sync_since: "batch-0" },
      logger: silentLogger(logs),
      fetchImpl,
      lookupImpl: PUBLIC_LOOKUP,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => false,
      onStatus: async () => true,
    });

    expect(
      logs.filter((entry) => entry.event === "channels.matrix_inbound_dropped"),
    ).toHaveLength(0);
  });
});
