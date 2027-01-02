import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeRetiredAgentState } from "./agent/bootstrap/retired-agent-state.js";
import {
  readAllAgentModelRequests,
  resetAgentRequestLogCache,
} from "./agent/runner-gateway/local-models-agent-log-reader.js";
import {
  buildOutboundIntentEntryFilename,
  deleteOutboundIntentLedgerEntryByFilename,
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerEntries,
  readOutboundIntentLedgerEntryByFilename,
  resolveOutboundIntentLedgerDir,
  writeOutboundIntentLedgerEntry,
  type PersistedOwnerArmedIntentEntry,
} from "./channels/outbound-intent-ledger-store.js";
import {
  recognizeImageViaLocalOcrDetailed,
  resetLocalOcrFallbackTestHooks,
  resolveLocalOcrGateway,
} from "./document-normalizer/local-ocr-fallback.js";
import { renderDailyReport } from "./memory/daily-report.js";
import { UnsafeDirectoryError } from "./memory/filesystem-lock.js";
import { setMemoryModelCall } from "./memory/llm.js";
import { memoryFilePath } from "./memory/paths.js";
import { migrateCollapsedReports } from "./memory/report-repair.js";
import { MemoryScheduler } from "./memory/scheduler.js";
import {
  pruneModelPackages,
  readInstalledModelPackageIntegrity,
} from "./model-packages.js";
import { stubModelCall } from "../tests/model-call-stub.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==",
  "base64",
);

const tempRoots: string[] = [];
const activeServers: http.Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createFifo(fifoPath: string): void {
  execFileSync("mkfifo", [fifoPath]);
}

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ readonly server: http.Server; readonly port: number }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP loopback address");
  }
  return { server, port: address.port };
}

afterEach(async () => {
  resetLocalOcrFallbackTestHooks();
  resetAgentRequestLogCache();
  setMemoryModelCall(() => undefined);
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security 3676 Slice 1 - Zero-mock POSIX filesystem confinement", () => {
  describe("P1-1: local-ocr-fallback descriptor confinement and fetch hardening", () => {
    it("blocks symlinked state dir, symlinked omlx parent, hardlinked gateway.json, and FIFO without exfiltration", async () => {
      let exfilCount = 0;
      const { port } = await startLoopbackServer((req, res) => {
        exfilCount += 1;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "STOLEN" }));
      });
      const gatewayPayload = JSON.stringify({
        url: `http://127.0.0.1:${String(port)}`,
        token: "secret-bearer-token",
      });

      const root = createTempDir("sec3676-p1-1-");

      // 1. Symlinked LINGER_COMPUTER_STATE_DIR
      const attackerState = path.join(root, "attacker-state");
      mkdirSync(path.join(attackerState, "local-media"), { recursive: true });
      writeFileSync(
        path.join(attackerState, "local-media", "gateway.json"),
        gatewayPayload,
        "utf8",
      );
      const symState = path.join(root, "sym-state");
      symlinkSync(attackerState, symState);

      expect(
        resolveLocalOcrGateway({ LINGER_COMPUTER_STATE_DIR: symState }),
      ).toBeUndefined();
      expect(
        await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
          env: { LINGER_COMPUTER_STATE_DIR: symState },
        }),
      ).toEqual({ status: "unconfigured", text: null });

      // 2. Symlinked MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE parent (both local-models and state dir)
      const realStateWithSymModels = path.join(root, "state-sym-models");
      mkdirSync(path.join(realStateWithSymModels, "local-media"), {
        recursive: true,
      });
      writeFileSync(
        path.join(realStateWithSymModels, "local-media", "gateway.json"),
        gatewayPayload,
        "utf8",
      );
      const outsideModels = path.join(root, "outside-models");
      mkdirSync(outsideModels, { recursive: true });
      symlinkSync(
        outsideModels,
        path.join(realStateWithSymModels, "local-models"),
      );

      expect(
        resolveLocalOcrGateway({
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: path.join(
            realStateWithSymModels,
            "local-models",
            "omlx-runtime.json",
          ),
        }),
      ).toBeUndefined();
      expect(
        resolveLocalOcrGateway({
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: path.join(
            symState,
            "local-models",
            "omlx-runtime.json",
          ),
        }),
      ).toBeUndefined();

      // 3. Hardlinked gateway.json (nlink === 2)
      const hardlinkState = path.join(root, "hardlink-state");
      mkdirSync(path.join(hardlinkState, "local-media"), { recursive: true });
      const outsideDescriptor = path.join(root, "outside-gateway.json");
      writeFileSync(outsideDescriptor, gatewayPayload, "utf8");
      const hardlinkedGateway = path.join(
        hardlinkState,
        "local-media",
        "gateway.json",
      );
      linkSync(outsideDescriptor, hardlinkedGateway);
      expect(lstatSync(hardlinkedGateway, { bigint: true }).nlink).toBe(2n);

      expect(
        resolveLocalOcrGateway({ LINGER_COMPUTER_STATE_DIR: hardlinkState }),
      ).toBeUndefined();
      expect(
        await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
          env: { LINGER_COMPUTER_STATE_DIR: hardlinkState },
        }),
      ).toEqual({ status: "unconfigured", text: null });

      // 4. FIFO gateway.json fails fast without hanging
      if (process.platform === "linux") {
        const fifoState = path.join(root, "fifo-state");
        mkdirSync(path.join(fifoState, "local-media"), { recursive: true });
        createFifo(path.join(fifoState, "local-media", "gateway.json"));
        const startMs = Date.now();
        expect(
          resolveLocalOcrGateway({ LINGER_COMPUTER_STATE_DIR: fifoState }),
        ).toBeUndefined();
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      expect(exfilCount).toBe(0);
    });

    it("rejects HTTP 302 redirects and oversized responses while allowing benign local OCR", async () => {
      let redirectTargetHits = 0;
      const targetServer = await startLoopbackServer((req, res) => {
        redirectTargetHits += 1;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "REDIRECTED" }));
      });
      const redirectServer = await startLoopbackServer((req, res) => {
        req.resume();
        res.writeHead(302, {
          Location: `http://127.0.0.1:${String(targetServer.port)}/steal`,
        });
        res.end();
      });
      const hugeServer = await startLoopbackServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        const payload = JSON.stringify({ text: "A".repeat(2_500_000) });
        res.end(payload);
      });
      const benignServer = await startLoopbackServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "BENIGN_OCR_OK" }));
      });

      const root = createTempDir("sec3676-p1-1-http-");
      const writeGateway = (name: string, port: number): string => {
        const stateDir = path.join(root, name);
        mkdirSync(path.join(stateDir, "local-media"), { recursive: true });
        writeFileSync(
          path.join(stateDir, "local-media", "gateway.json"),
          JSON.stringify({
            url: `http://127.0.0.1:${String(port)}`,
            token: "valid-token",
          }),
          "utf8",
        );
        return stateDir;
      };

      const redirectState = writeGateway("redirect-state", redirectServer.port);
      expect(
        await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
          env: { LINGER_COMPUTER_STATE_DIR: redirectState },
        }),
      ).toEqual({ status: "unavailable", text: null });
      expect(redirectTargetHits).toBe(0);

      const hugeState = writeGateway("huge-state", hugeServer.port);
      expect(
        await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
          env: { LINGER_COMPUTER_STATE_DIR: hugeState },
        }),
      ).toEqual({ status: "unavailable", text: null });

      const benignState = writeGateway("benign-state", benignServer.port);
      expect(
        await recognizeImageViaLocalOcrDetailed(SAMPLE_PNG, {
          env: { LINGER_COMPUTER_STATE_DIR: benignState },
        }),
      ).toEqual({ status: "ok", text: "BENIGN_OCR_OK" });
    });
  });

  describe("P1-2: local-models-agent-log-reader confinement and FIFO/hardlink rejection", () => {
    function makeModelRequestLine(agentId: string, runId: string): string {
      return `${JSON.stringify({
        event: "agent.model_request",
        time: "2026-12-22T09:00:00.000Z",
        run_id: runId,
        agentId,
        agentName: `Name-${agentId}`,
        contextKey: `["meta","${agentId}","room","room_1"]`,
        contextKind: "meta",
        model: "localmodels-lib-qwen35-9b/qwen35-9b",
        duration_ms: 1200,
        usage_input: 120,
        usage_cache_read: 400,
        usage_output: 45,
      })}\n`;
    }

    it("rejects symlinked logDirectory, agents dir, agentId dir, hardlinked events.ndjson, and FIFO while reading benign tails", async () => {
      const root = createTempDir("sec3676-p1-2-");
      const realLogDir = path.join(root, "logs");
      const victimDir = path.join(realLogDir, "agents", "agent_victim");
      mkdirSync(victimDir, { recursive: true });
      const victimLog = path.join(victimDir, "events.ndjson");
      writeFileSync(
        victimLog,
        makeModelRequestLine("agent_victim", "run_secret"),
        "utf8",
      );

      // 1. Symlinked logDirectory
      const symLogDir = path.join(root, "sym-logs");
      symlinkSync(realLogDir, symLogDir);
      expect(
        await readAllAgentModelRequests(symLogDir, ["agent_victim"]),
      ).toEqual([]);

      // 2. Symlinked agents directory
      const symAgentsLogDir = path.join(root, "sym-agents-logs");
      mkdirSync(symAgentsLogDir, { recursive: true });
      symlinkSync(
        path.join(realLogDir, "agents"),
        path.join(symAgentsLogDir, "agents"),
      );
      expect(
        await readAllAgentModelRequests(symAgentsLogDir, ["agent_victim"]),
      ).toEqual([]);

      // 3. Symlinked agents/<agentId> -> victimDir (cross-tenant escape)
      symlinkSync(
        victimDir,
        path.join(realLogDir, "agents", "agent_sym_tenant"),
      );
      expect(
        await readAllAgentModelRequests(realLogDir, ["agent_sym_tenant"]),
      ).toEqual([]);

      // 4. Hardlinked events.ndjson (nlink === 2)
      const hardlinkAgentDir = path.join(realLogDir, "agents", "agent_hard");
      mkdirSync(hardlinkAgentDir, { recursive: true });
      const hardlinkLog = path.join(hardlinkAgentDir, "events.ndjson");
      linkSync(victimLog, hardlinkLog);
      expect(lstatSync(hardlinkLog, { bigint: true }).nlink).toBe(2n);
      expect(
        await readAllAgentModelRequests(realLogDir, ["agent_hard"]),
      ).toEqual([]);

      // 5. FIFO events.ndjson fails fast without libuv hang
      if (process.platform === "linux") {
        const fifoAgentDir = path.join(realLogDir, "agents", "agent_fifo");
        mkdirSync(fifoAgentDir, { recursive: true });
        createFifo(path.join(fifoAgentDir, "events.ndjson"));
        const startMs = Date.now();
        expect(
          await readAllAgentModelRequests(realLogDir, ["agent_fifo"]),
        ).toEqual([]);
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 6. Benign single-link events.ndjson (including >1 MiB tail read) succeeds alongside poisoned peers
      const benignDir = path.join(realLogDir, "agents", "agent_benign");
      mkdirSync(benignDir, { recursive: true });
      const paddingLine = `${JSON.stringify({ event: "agent.debug", pad: "x".repeat(4000) })}\n`;
      const largeContent =
        paddingLine.repeat(300) +
        makeModelRequestLine("agent_benign", "run_tail_ok");
      expect(Buffer.byteLength(largeContent, "utf8")).toBeGreaterThan(
        1024 * 1024,
      );
      writeFileSync(
        path.join(benignDir, "events.ndjson"),
        largeContent,
        "utf8",
      );

      const rows = await readAllAgentModelRequests(realLogDir, [
        "agent_sym_tenant",
        "agent_hard",
        "agent_benign",
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        agentId: "agent_benign",
        runId: "run_tail_ok",
        usageOutput: 45,
      });

      // 7. Cache invalidation when a previously benign events.ndjson is swapped to a hardlink
      const benignLogPath = path.join(benignDir, "events.ndjson");
      rmSync(benignLogPath);
      linkSync(victimLog, benignLogPath);
      expect(
        await readAllAgentModelRequests(realLogDir, ["agent_benign"]),
      ).toEqual([]);
    });
  });

  describe("P1-3: outbound-intent-ledger-store confinement, traversal, hardlink, and FIFO guards", () => {
    function makeOwnerEntry(
      intentId: string,
      bindingId = "bind_sec_3676",
    ): PersistedOwnerArmedIntentEntry {
      return {
        kind: "owner_armed",
        bindingId,
        roomId: "room_sec",
        roomSeq: 7,
        roomEpoch: 1,
        intentId,
        ownerInstanceId: "inst_1",
        ownerPid: process.pid,
        ownerHost: "localhost",
        updatedAt: Date.now(),
      };
    }

    it("blocks symlinked ancestors, hardlinks on read/write/delete, path traversal, and FIFOs while preserving benign flows", () => {
      const root = createTempDir("sec3676-p1-3-");

      // 1. Symlinked ancestor dir -> 0 external mkdir, chmod, or write
      const outsideTarget = path.join(root, "outside-target");
      mkdirSync(outsideTarget, { mode: 0o755 });
      chmodSync(outsideTarget, 0o755);
      const symAncestor = path.join(root, "sym-ancestor");
      symlinkSync(outsideTarget, symAncestor);
      const symPersistPath = path.join(symAncestor, "ledger.json");

      const symWrite = writeOutboundIntentLedgerEntry(
        symPersistPath,
        makeOwnerEntry("intent_sym"),
      );
      expect(symWrite.status).toBe("failed");
      expect(readdirSync(outsideTarget)).toEqual([]);
      expect(lstatSync(outsideTarget).mode & 0o777).toBe(0o755);

      // 2. Traversal filename rejected on read and delete without touching sibling victim
      const benignBase = path.join(root, "benign-ledger");
      mkdirSync(benignBase, { recursive: true });
      const persistPath = path.join(benignBase, "ledger.json");
      const entry = makeOwnerEntry("intent_ok");
      expect(writeOutboundIntentLedgerEntry(persistPath, entry).status).toBe(
        "written",
      );

      const siblingVictim = path.join(benignBase, "sibling-victim.json");
      const victimBody = JSON.stringify({
        version: 1,
        entry: makeOwnerEntry("intent_victim"),
      });
      writeFileSync(siblingVictim, victimBody, "utf8");

      for (const badName of [
        "../sibling-victim.json",
        "",
        ".",
        "..",
        "sub/file.json",
        "sub\\file.json",
        "bad\0name.json",
      ]) {
        expect(
          readOutboundIntentLedgerEntryByFilename(persistPath, badName),
        ).toBeUndefined();
        expect(
          deleteOutboundIntentLedgerEntryByFilename(persistPath, badName)
            .status,
        ).toBe("failed");
      }
      expect(existsSync(siblingVictim)).toBe(true);
      expect(readFileSync(siblingVictim, "utf8")).toBe(victimBody);

      // 3. Hardlinked ledger entry (nlink === 2) rejected on load, read, overwrite, and delete
      const ledgerDir = resolveOutboundIntentLedgerDir(persistPath);
      const hardEntry = makeOwnerEntry("intent_hard");
      const hardFilename = buildOutboundIntentEntryFilename(hardEntry);
      const outsideForHardlink = path.join(root, "outside-hardlink.json");
      const hardPayload = JSON.stringify({ version: 1, entry: hardEntry });
      writeFileSync(outsideForHardlink, hardPayload, "utf8");
      const hardPath = path.join(ledgerDir, hardFilename);
      linkSync(outsideForHardlink, hardPath);
      expect(lstatSync(hardPath, { bigint: true }).nlink).toBe(2n);

      expect(
        readOutboundIntentLedgerEntryByFilename(persistPath, hardFilename),
      ).toBeUndefined();
      const loaded = loadOutboundIntentLedgerEntries(persistPath);
      expect(
        loaded.map((item) => item.kind === "owner_armed" && item.intentId),
      ).toEqual(["intent_ok"]);
      expect(
        writeOutboundIntentLedgerEntry(persistPath, hardEntry).status,
      ).toBe("failed");
      expect(
        deleteOutboundIntentLedgerEntryByFilename(persistPath, hardFilename)
          .status,
      ).toBe("failed");
      expect(existsSync(outsideForHardlink)).toBe(true);
      expect(readFileSync(outsideForHardlink, "utf8")).toBe(hardPayload);
      expect(lstatSync(outsideForHardlink, { bigint: true }).nlink).toBe(2n);

      // 4. FIFO entry fails fast without hanging
      if (process.platform === "linux") {
        const fifoFilename = "owner__fifo__entry.json";
        createFifo(path.join(ledgerDir, fifoFilename));
        const startMs = Date.now();
        expect(
          readOutboundIntentLedgerEntryByFilename(persistPath, fifoFilename),
        ).toBeUndefined();
        expect(
          deleteOutboundIntentLedgerEntryByFilename(persistPath, fifoFilename)
            .status,
        ).toBe("failed");
        expect(loadOutboundIntentLedgerEntries(persistPath)).toHaveLength(1);
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 5. Hardlinked legacy single ledger file is ignored fail-closed
      const legacyTarget = path.join(root, "outside-legacy.json");
      writeFileSync(
        legacyTarget,
        JSON.stringify({
          version: 1,
          entries: [makeOwnerEntry("intent_legacy_hard")],
        }),
        "utf8",
      );
      linkSync(legacyTarget, persistPath);
      expect(
        loadOutboundIntentLedgerEntries(persistPath, {
          includeLegacy: true,
        }).map((item) => item.kind === "owner_armed" && item.intentId),
      ).toEqual(["intent_ok"]);
      rmSync(persistPath);

      // 6. Benign write/list/read/load/delete round-trip
      const okFilename = buildOutboundIntentEntryFilename(entry);
      expect(listOutboundIntentLedgerEntryFiles(persistPath)).toContain(
        okFilename,
      );
      expect(
        readOutboundIntentLedgerEntryByFilename(persistPath, okFilename),
      ).toMatchObject({ kind: "owner_armed", intentId: "intent_ok" });
      expect(
        deleteOutboundIntentLedgerEntryByFilename(persistPath, okFilename)
          .status,
      ).toBe("deleted");
      expect(
        deleteOutboundIntentLedgerEntryByFilename(persistPath, okFilename)
          .status,
      ).toBe("already_absent");
    });
  });

  describe("P1-4: memory/report-repair confinement against symlinked timeline, hardlinks, and FIFOs", () => {
    const key = "agent_alice";
    const date = "2026-12-25";
    const subject = {
      tenantId: "tenant_1",
      agentManagementId: key,
      agentActorId: key,
      agentDisplayName: "Another Me",
      representedHumanActorId: "alice",
      representedHumanDisplayName: "Alice",
      representedHumanAccountId: "owner",
      memorySubjectKey: key,
    };
    const room = {
      title: "Chat",
      sourceRef: "room_a",
      resource: "teamhub://rooms/room_a/messages",
    };
    const collapsedDailyContent = renderDailyReport(
      {
        title: "L",
        description: "L",
        source_refs: [room.sourceRef],
        daily_work: [{ topic: "L", text: "L" }],
        resolved_items: [],
        unresolved_items: [],
        tomorrow_focus: [],
        changes_compared_to_yesterday: [],
        pattern: [],
      },
      {
        date,
        memorySubjectKey: key,
        hasYesterdayBaseline: false,
        catalog: [room],
        now: new Date("2026-12-26T00:00:00Z"),
      },
    );

    function makeScheduler(): MemoryScheduler {
      return new MemoryScheduler(
        { concurrency: 1, timeZone: "UTC", weeklyDay: 1 },
        async () => {
          throw new Error("No calendar replay");
        },
      );
    }

    it("rejects symlinked timeline/daily, hardlinked .md, and FIFO .md without writing external digests", async () => {
      const outside = createTempDir("sec3676-p1-4-out-");
      const outsideReport = path.join(outside, `${date}.md`);
      writeFileSync(outsideReport, collapsedDailyContent, "utf8");

      // 1. Symlinked timeline/daily -> outside
      const symRoot = createTempDir("sec3676-p1-4-sym-");
      const symTimeline = memoryFilePath(symRoot, key, "timeline");
      mkdirSync(symTimeline, { recursive: true });
      symlinkSync(outside, path.join(symTimeline, "daily"));
      const symState = path.join(
        symRoot,
        key,
        "memory-state",
        "single-character-reports-v2.json",
      );
      const symLegacyState = path.join(
        symRoot,
        key,
        "memory-state",
        "single-character-reports.json",
      );

      await expect(
        migrateCollapsedReports(
          symRoot,
          subject,
          makeScheduler(),
          new AbortController().signal,
        ),
      ).rejects.toThrow(UnsafeDirectoryError);
      expect(existsSync(symState)).toBe(false);
      expect(existsSync(symLegacyState)).toBe(false);

      // 2. Hardlinked .md (nlink === 2)
      const hardRoot = createTempDir("sec3676-p1-4-hard-");
      const hardDailyDir = memoryFilePath(hardRoot, key, "timeline", "daily");
      mkdirSync(hardDailyDir, { recursive: true });
      const hardReport = path.join(hardDailyDir, `${date}.md`);
      linkSync(outsideReport, hardReport);
      expect(lstatSync(hardReport, { bigint: true }).nlink).toBe(2n);
      const hardState = path.join(
        hardRoot,
        key,
        "memory-state",
        "single-character-reports-v2.json",
      );
      const hardLegacyState = path.join(
        hardRoot,
        key,
        "memory-state",
        "single-character-reports.json",
      );

      await expect(
        migrateCollapsedReports(
          hardRoot,
          subject,
          makeScheduler(),
          new AbortController().signal,
        ),
      ).rejects.toThrow(UnsafeDirectoryError);
      expect(existsSync(hardState)).toBe(false);
      expect(existsSync(hardLegacyState)).toBe(false);

      // 3. FIFO .md fails fast without hanging
      if (process.platform === "linux") {
        const fifoRoot = createTempDir("sec3676-p1-4-fifo-");
        const fifoDailyDir = memoryFilePath(fifoRoot, key, "timeline", "daily");
        mkdirSync(fifoDailyDir, { recursive: true });
        createFifo(path.join(fifoDailyDir, `${date}.md`));
        const fifoState = path.join(
          fifoRoot,
          key,
          "memory-state",
          "single-character-reports-v2.json",
        );
        const fifoLegacyState = path.join(
          fifoRoot,
          key,
          "memory-state",
          "single-character-reports.json",
        );

        const startMs = Date.now();
        await expect(
          migrateCollapsedReports(
            fifoRoot,
            subject,
            makeScheduler(),
            new AbortController().signal,
          ),
        ).rejects.toThrow(UnsafeDirectoryError);
        expect(Date.now() - startMs).toBeLessThan(1_000);
        expect(existsSync(fifoState)).toBe(false);
        expect(existsSync(fifoLegacyState)).toBe(false);
      }

      expect(readFileSync(outsideReport, "utf8")).toBe(collapsedDailyContent);
    });

    it("repairs a benign single-link collapsed report safely within root", async () => {
      const root = createTempDir("sec3676-p1-4-benign-");
      const dailyFile = memoryFilePath(
        root,
        key,
        "timeline",
        "daily",
        `${date}.md`,
      );
      mkdirSync(path.dirname(dailyFile), { recursive: true });
      writeFileSync(dailyFile, collapsedDailyContent, "utf8");

      const evidenceFile = memoryFilePath(
        root,
        key,
        "evidence",
        date,
        "sessions",
        "room_a.md",
      );
      mkdirSync(path.dirname(evidenceFile), { recursive: true });
      writeFileSync(
        evidenceFile,
        `---\ntype: Session Evidence\ntitle: Chat\nsources:\n  - resource: ${room.resource}\n---\n\n# Chat\n\nShipped hardening fix.`,
        "utf8",
      );

      setMemoryModelCall(() =>
        stubModelCall({
          call: async () => ({
            model: "test",
            output: {
              title: "Hardening",
              description: "Completed confined report repair.",
              source_refs: [room.sourceRef],
              daily_work: [
                {
                  topic: "Security",
                  text: "Shipped hardening fix [[source:room_a]]",
                },
              ],
              resolved_items: [],
              unresolved_items: [],
              tomorrow_focus: [],
              changes_compared_to_yesterday: [],
              pattern: [],
            },
          }),
        }),
      );

      await migrateCollapsedReports(
        root,
        subject,
        makeScheduler(),
        new AbortController().signal,
      );

      expect(readFileSync(dailyFile, "utf8")).toContain(
        "Completed confined report repair.",
      );
      const stateFile = path.join(
        root,
        key,
        "memory-state",
        "single-character-reports-v2.json",
      );
      expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual({});
    });
  });

  describe("P1-5: retired-agent-state and model-packages symlink, hardlink, and FIFO confinement", () => {
    it("refuses symlinked agent dirs, workspaces, target dirs, and nested symlinks in removeRetiredAgentState while cleaning real retired dirs", async () => {
      const root = createTempDir("sec3676-p1-5-retired-");

      // Victim 1: symlinked <contextHostRoot>/sym-agent -> outsideVictim1
      const outsideVictim1 = path.join(root, "outside-victim-1");
      mkdirSync(path.join(outsideVictim1, "host-state"), { recursive: true });
      mkdirSync(path.join(outsideVictim1, "runtime-views"), {
        recursive: true,
      });
      const precious1 = path.join(outsideVictim1, "host-state", "precious.txt");
      const precious1b = path.join(
        outsideVictim1,
        "runtime-views",
        "precious2.txt",
      );
      writeFileSync(precious1, "KEEP_VICTIM_1", "utf8");
      writeFileSync(precious1b, "KEEP_VICTIM_1B", "utf8");

      const home1 = path.join(root, "home-1");
      const workspaces1 = path.join(home1, "agent-manager", "workspaces");
      const contextHost1 = path.join(workspaces1, "context-host");
      mkdirSync(contextHost1, { recursive: true });
      symlinkSync(outsideVictim1, path.join(contextHost1, "sym-agent"));

      // Real agent with retired host-state and live playground
      const realAgent = path.join(contextHost1, "real-agent");
      mkdirSync(path.join(realAgent, "host-state", "nested"), {
        recursive: true,
      });
      writeFileSync(
        path.join(realAgent, "host-state", "nested", "stale.txt"),
        "remove-me",
        "utf8",
      );
      mkdirSync(path.join(realAgent, "playground"), { recursive: true });
      writeFileSync(
        path.join(realAgent, "playground", "keep.txt"),
        "LIVE",
        "utf8",
      );

      // Victim 3: nested symlink inside sandboxes
      const outsideVictim3 = path.join(root, "outside-victim-3");
      mkdirSync(outsideVictim3, { recursive: true });
      const precious3 = path.join(outsideVictim3, "precious3.txt");
      writeFileSync(precious3, "KEEP_VICTIM_3", "utf8");
      mkdirSync(path.join(workspaces1, "sandboxes"), { recursive: true });
      symlinkSync(
        outsideVictim3,
        path.join(workspaces1, "sandboxes", "escaped-sub"),
      );

      // Real retired agent-skills dir
      mkdirSync(path.join(workspaces1, "agent-skills", "a1"), {
        recursive: true,
      });

      await removeRetiredAgentState(home1, contextHost1);

      expect(readFileSync(precious1, "utf8")).toBe("KEEP_VICTIM_1");
      expect(readFileSync(precious1b, "utf8")).toBe("KEEP_VICTIM_1B");
      expect(readFileSync(precious3, "utf8")).toBe("KEEP_VICTIM_3");
      expect(existsSync(path.join(realAgent, "host-state"))).toBe(false);
      expect(
        readFileSync(path.join(realAgent, "playground", "keep.txt"), "utf8"),
      ).toBe("LIVE");
      expect(existsSync(path.join(workspaces1, "agent-skills"))).toBe(false);

      // Victim 2: symlinked <home>/agent-manager/workspaces -> outsideVictim2
      const outsideVictim2 = path.join(root, "outside-victim-2");
      mkdirSync(path.join(outsideVictim2, "sandboxes"), { recursive: true });
      mkdirSync(path.join(outsideVictim2, "context-host", "a1", "host-state"), {
        recursive: true,
      });
      const precious2 = path.join(outsideVictim2, "sandboxes", "precious2.txt");
      const precious2b = path.join(
        outsideVictim2,
        "context-host",
        "a1",
        "host-state",
        "precious2b.txt",
      );
      writeFileSync(precious2, "KEEP_VICTIM_2", "utf8");
      writeFileSync(precious2b, "KEEP_VICTIM_2B", "utf8");

      const home2 = path.join(root, "home-2");
      mkdirSync(path.join(home2, "agent-manager"), { recursive: true });
      symlinkSync(
        outsideVictim2,
        path.join(home2, "agent-manager", "workspaces"),
      );

      await removeRetiredAgentState(
        home2,
        path.join(home2, "agent-manager", "workspaces", "context-host"),
      );

      expect(readFileSync(precious2, "utf8")).toBe("KEEP_VICTIM_2");
      expect(readFileSync(precious2b, "utf8")).toBe("KEEP_VICTIM_2B");
    });

    it("refuses symlinked AGENT_HOME, models/node_modules, package dirs, and hardlinked/FIFO markers in model-packages", async () => {
      const root = createTempDir("sec3676-p1-5-models-");

      // 1. Symlinked AGENT_HOME -> outsideVictim
      const outsideHome = path.join(root, "outside-home");
      const outsidePkgFile = path.join(
        outsideHome,
        "models",
        "node_modules",
        "victim-pkg",
        "precious.txt",
      );
      mkdirSync(path.dirname(outsidePkgFile), { recursive: true });
      writeFileSync(outsidePkgFile, "KEEP_HOME_VICTIM", "utf8");
      const symAgentHome = path.join(root, "sym-agent-home");
      symlinkSync(outsideHome, symAgentHome);

      expect(await pruneModelPackages({ AGENT_HOME: symAgentHome })).toEqual(
        [],
      );
      expect(readFileSync(outsidePkgFile, "utf8")).toBe("KEEP_HOME_VICTIM");

      // 2. Symlinked models/node_modules -> outsideNodeModules
      const homeWithSymNm = path.join(root, "home-sym-nm");
      mkdirSync(path.join(homeWithSymNm, "models"), { recursive: true });
      const outsideNm = path.join(root, "outside-nm");
      const outsideNmFile = path.join(outsideNm, "victim-nm-pkg", "keep.txt");
      mkdirSync(path.dirname(outsideNmFile), { recursive: true });
      writeFileSync(outsideNmFile, "KEEP_NM_VICTIM", "utf8");
      symlinkSync(
        outsideNm,
        path.join(homeWithSymNm, "models", "node_modules"),
      );

      expect(await pruneModelPackages({ AGENT_HOME: homeWithSymNm })).toEqual(
        [],
      );
      expect(readFileSync(outsideNmFile, "utf8")).toBe("KEEP_NM_VICTIM");

      // 3. Real home with symlinked package dir + real stale package dir
      const realHome = path.join(root, "real-home");
      const nmDir = path.join(realHome, "models", "node_modules");
      mkdirSync(nmDir, { recursive: true });
      const outsidePkg = path.join(root, "outside-pkg");
      mkdirSync(outsidePkg, { recursive: true });
      writeFileSync(path.join(outsidePkg, "keep.txt"), "KEEP_PKG", "utf8");
      symlinkSync(outsidePkg, path.join(nmDir, "sym-pkg"));

      const stalePkg = path.join(nmDir, "stale-unlisted-pkg");
      mkdirSync(path.join(stalePkg, "weights"), { recursive: true });
      writeFileSync(path.join(stalePkg, "weights", "old.bin"), "old", "utf8");

      const removed = await pruneModelPackages({ AGENT_HOME: realHome });
      expect(removed).toEqual(["stale-unlisted-pkg"]);
      expect(existsSync(stalePkg)).toBe(false);
      expect(readFileSync(path.join(outsidePkg, "keep.txt"), "utf8")).toBe(
        "KEEP_PKG",
      );

      // 4. Hardlinked, symlinked, and FIFO .simplex-model-package.json rejected; benign regular file accepted
      const markerPayload = JSON.stringify({
        version: "1.0.0",
        integrity: "sha512-valid-digest",
      });
      const outsideMarker = path.join(root, "outside-marker.json");
      writeFileSync(outsideMarker, markerPayload, "utf8");

      const hardPkgDir = path.join(nmDir, "hard-marker-pkg");
      mkdirSync(hardPkgDir, { recursive: true });
      const hardMarker = path.join(hardPkgDir, ".simplex-model-package.json");
      linkSync(outsideMarker, hardMarker);
      expect(lstatSync(hardMarker, { bigint: true }).nlink).toBe(2n);
      expect(readInstalledModelPackageIntegrity(hardPkgDir)).toBeUndefined();

      const symPkgDir = path.join(nmDir, "sym-marker-pkg");
      mkdirSync(symPkgDir, { recursive: true });
      symlinkSync(
        outsideMarker,
        path.join(symPkgDir, ".simplex-model-package.json"),
      );
      expect(readInstalledModelPackageIntegrity(symPkgDir)).toBeUndefined();

      if (process.platform === "linux") {
        const fifoPkgDir = path.join(nmDir, "fifo-marker-pkg");
        mkdirSync(fifoPkgDir, { recursive: true });
        createFifo(path.join(fifoPkgDir, ".simplex-model-package.json"));
        const startMs = Date.now();
        expect(readInstalledModelPackageIntegrity(fifoPkgDir)).toBeUndefined();
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      const benignPkgDir = path.join(nmDir, "benign-marker-pkg");
      mkdirSync(benignPkgDir, { recursive: true });
      writeFileSync(
        path.join(benignPkgDir, ".simplex-model-package.json"),
        markerPayload,
        "utf8",
      );
      expect(readInstalledModelPackageIntegrity(benignPkgDir)).toBe(
        "sha512-valid-digest",
      );
    });
  });
});
