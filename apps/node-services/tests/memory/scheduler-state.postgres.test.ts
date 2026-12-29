import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  openPostgresCalendarStore,
  postgresSessionTriggerStore,
} from "../../src/memory/scheduler-state.js";

// Explicit opt-in to a disposable database that TeamHub migrations created.
const testDatabase = process.env.MEMORY_SOURCE_TEST_DATABASE_URL;

describe.runIf(Boolean(testDatabase))(
  "Memory scheduler state in PostgreSQL",
  () => {
    let sql: postgres.Sql;
    beforeAll(() => {
      const url = new URL(testDatabase!);
      if (
        url.pathname !== "/memory_source_test" ||
        !["127.0.0.1", "localhost"].includes(url.hostname)
      )
        throw new Error(
          "Use an isolated localhost memory_source_test database",
        );
      sql = postgres(testDatabase!, { max: 2, onnotice: () => undefined });
    });
    beforeEach(async () => {
      await sql`TRUNCATE memory_index.scheduler_state, memory_index.session_trigger_targets`;
    });
    afterAll(async () => {
      await sql?.end({ timeout: 5 });
    });

    it("restores the calendar a restarted scheduler saved", async () => {
      const first = await openPostgresCalendarStore(sql);
      expect(first.saved).toBeUndefined();
      const pending = {
        input: { task: "daily" as const, date: "2026-09-28", concurrency: 1 },
        period: "2026-09-28",
        reason: "daily" as const,
        attempts: 2,
        nextAttemptAt: 1_790_000_000_000,
        retrySubjects: undefined,
      };
      await first.save({
        timeZone: "Asia/Shanghai",
        hour: 497_224,
        completed: ["wiki:2026-09-29T00"],
        pending: [pending],
        failed: [],
      });
      // The trigger cursor shares the row and must not clear the calendar.
      await postgresSessionTriggerStore(sql).saveCursor({
        activatedAt: "2026-09-29T00:00:00.000Z",
      });
      const restarted = await openPostgresCalendarStore(sql);
      expect(restarted.saved).toEqual({
        timeZone: "Asia/Shanghai",
        hour: 497_224,
        completed: ["wiki:2026-09-29T00"],
        pending: [
          {
            input: pending.input,
            period: pending.period,
            reason: pending.reason,
            attempts: 2,
            nextAttemptAt: 1_790_000_000_000,
          },
        ],
        failed: [],
      });
    });

    it("keeps the Session trigger cursor and pending targets across restarts", async () => {
      const store = postgresSessionTriggerStore(sql);
      expect(await store.loadCursor()).toBeUndefined();
      await store.saveCursor({
        activatedAt: "2026-09-29T00:00:00.000Z",
        scannedAt: "2026-09-29T01:00:00.000Z",
      });
      const target = {
        tenantId: "tenant_1",
        memorySubjectKey: "agent_1",
        roomId: "room_1",
        date: "2026-09-29",
        version: "v1",
        messageId: "message_1",
        messageCreatedAt: "2026-09-29T01:00:00.000Z",
        lastActivityAt: "2026-09-29T01:00:00.000Z",
      };
      const key = "a".repeat(64);
      await store.savePending(key, {
        target,
        attempts: 0,
        nextAttemptAt: "2026-09-29T01:10:00.000Z",
      });
      await store.savePending(key, {
        target,
        attempts: 1,
        nextAttemptAt: "2026-09-29T01:11:00.000Z",
        started: true,
      });
      const restarted = postgresSessionTriggerStore(sql);
      expect(await restarted.loadCursor()).toEqual({
        activatedAt: "2026-09-29T00:00:00.000Z",
        scannedAt: "2026-09-29T01:00:00.000Z",
      });
      expect(await restarted.loadPending()).toEqual([
        {
          target,
          attempts: 1,
          nextAttemptAt: "2026-09-29T01:11:00.000Z",
          started: true,
        },
      ]);
      await restarted.removePending(key);
      expect(await restarted.loadPending()).toEqual([]);
    });

    it("allocates strictly monotonic acceptedAt via advisory lock and fences stale runTokens with SQL CAS", async () => {
      const storeA = postgresSessionTriggerStore(sql);
      const storeB = postgresSessionTriggerStore(sql);
      const key = "b".repeat(64);
      const baseTarget = {
        tenantId: "tenant_cas",
        memorySubjectKey: "agent_cas",
        roomId: "room_cas",
        date: "2026-09-29",
        recordingId: "capture_cas_1",
        version: "ver_1:sha_1",
        messageId: "ver_1",
        messageCreatedAt: "2026-09-29T01:00:00.000Z",
        lastActivityAt: "2026-09-29T01:00:00.000Z",
      };
      const frozenClock = "2026-09-29T02:00:00.000000Z";

      // Replica A inserts with token_a under frozen clock.
      const resA = await storeA.savePendingAccepted!(key, {
        recordingId: baseTarget.recordingId,
        clockIso: frozenClock,
        pending: {
          target: {
            ...baseTarget,
            runToken: "token_a",
            forceRegenerate: true,
            summaryOptions: { templateId: "one_on_one", lengthMode: "concise" },
          },
          attempts: 0,
          nextAttemptAt: "2026-09-29T02:00:00.000Z",
        },
      });
      expect(resA.acceptedAt).toBe("2026-09-29T02:00:00.000000Z");

      // Replica B replaces under the exact same frozen clock -> strictly +1us.
      const resB = await storeB.savePendingAccepted!(key, {
        recordingId: baseTarget.recordingId,
        clockIso: frozenClock,
        pending: {
          target: {
            ...baseTarget,
            runToken: "token_b",
            forceRegenerate: true,
            summaryOptions: {
              templateId: "product_review",
              lengthMode: "detailed",
            },
          },
          attempts: 0,
          nextAttemptAt: "2026-09-29T02:00:00.000Z",
        },
      });
      expect(resB.acceptedAt).toBe("2026-09-29T02:00:00.000001Z");

      // Stale token_a cannot overwrite or delete token_b.
      await expect(
        storeA.savePendingIfRunToken!(key, "token_a", {
          target: { ...baseTarget, runToken: "token_a" },
          attempts: 1,
          nextAttemptAt: "2026-09-29T02:01:00.000Z",
          started: true,
        }),
      ).resolves.toBe(false);
      await expect(
        storeA.removePendingIfRunToken!(key, "token_a"),
      ).resolves.toBe(false);

      // Un-tokened discovery savePending must NOT overwrite token_b.
      await storeA.savePending(key, {
        target: baseTarget,
        attempts: 0,
        nextAttemptAt: "2026-09-29T02:00:00.000Z",
      });
      const [rowAfterDiscovery] = await storeB.loadPending();
      expect(rowAfterDiscovery?.target.runToken).toBe("token_b");
      expect(rowAfterDiscovery?.target.summaryOptions).toEqual({
        templateId: "product_review",
        lengthMode: "detailed",
      });

      // Patching existing row while preserving Quick Notes schedule bumps acceptedAt +1us.
      const resPatch = await storeB.savePendingAccepted!(key, {
        recordingId: baseTarget.recordingId,
        clockIso: frozenClock,
        patchExisting: {
          summaryOptions: {
            templateId: "decisions_actions",
            lengthMode: "standard",
          },
          forceRegenerate: true,
          deferredForQuickNotes: true,
          preserveSchedule: true,
          nextAttemptAt: "2026-09-29T02:01:00.000Z",
          runToken: "token_c",
        },
      });
      expect(resPatch.acceptedAt).toBe("2026-09-29T02:00:00.000002Z");
      expect(resPatch.pending?.nextAttemptAt).toBe("2026-09-29T02:01:00.000Z");
      expect(resPatch.pending?.target.runToken).toBe("token_c");

      // Matching token_c updates and deletes cleanly.
      await expect(
        storeB.savePendingIfRunToken!(key, "token_c", {
          ...resPatch.pending!,
          started: true,
        }),
      ).resolves.toBe(true);
      await expect(
        storeB.removePendingIfRunToken!(key, "token_c"),
      ).resolves.toBe(true);
      expect(await storeB.loadPending()).toEqual([]);

      // Real PG clock_timestamp() path (clockIso omitted) produces valid UTC microsecond timestamp.
      const resLive = await storeA.savePendingAccepted!(key, {
        recordingId: baseTarget.recordingId,
      });
      expect(resLive.acceptedAt).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u,
      );
    });
  },
);
