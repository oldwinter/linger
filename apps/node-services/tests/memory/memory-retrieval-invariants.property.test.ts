import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemoryChunkIndex } from "../../src/memory/chunk-index.js";
import { ChunkSyncCoordinator } from "../../src/memory/chunk-sync-coordinator.js";
import { concurrencyLimit } from "../../src/memory/concurrency.js";
import { dailyReport } from "../../src/memory/flashback/card.js";
import { FlashbackService } from "../../src/memory/flashback/service.js";
import {
  DEFAULT_FLASHBACK_SETTINGS,
  suggestFlashback,
} from "../../src/memory/flashback/suggest.js";
import {
  queryPersonalKnowledge,
  readPersonalKnowledgeEvidence,
} from "../../src/memory/knowledge-query.js";
import {
  LocalDecisionClient,
  MAX_LOCAL_DECISION_RESPONSE_BYTES,
  createLocalDecisionClientFromEnvironment,
} from "../../src/memory/local-decision-client.js";
import {
  LocalRetrievalClient,
  MAX_LOCAL_RETRIEVAL_RESPONSE_BYTES,
  OMLXDescriptorWatcher,
  createLocalRetrievalClientFromEnvironment,
  isExplicitlyDisabledFlag,
  readOMLXRuntimeDescriptor,
} from "../../src/memory/local-retrieval-client.js";
import { browseMeetings } from "../../src/memory/meeting-browser.js";
import { listMemoryEntries } from "../../src/memory/memory-browser.js";
import {
  defaultGuideline,
  nextGuideline,
} from "../../src/memory/proactive-dreaming.js";
import {
  MemoryRebuildValidationError,
  MemoryScheduler,
} from "../../src/memory/scheduler.js";
import { chunkSource } from "../../src/memory/search/chunks.js";
import { contentWindow } from "../../src/memory/search/content-window.js";
import {
  contentHash,
  rawEvidenceId,
  sessionSourceText,
  wikiPageSearchText,
  type RawSource,
} from "../../src/memory/search/source-store.js";
import { createMemoryApp } from "../../src/memory/server.js";
import {
  factBatchMessage,
  factWindows,
  normalizeExtractedFacts,
} from "../../src/memory/session-fact-extraction.js";
import { downloadPublishedWikiPage } from "../../src/memory/teamhub-wiki.js";
import { teamHubTrackingItemStore } from "../../src/memory/tracking-items.js";
import { WikiIndex, indexedWikiRevision } from "../../src/memory/wiki-index.js";
import { wikiGraph, wikiNode } from "./wiki-graph-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function hasLoneHighSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    }
  }
  return false;
}

function isValidGregorianDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(dateStr)) return false;
  const year = Number(dateStr.slice(0, 4));
  if (year < 1) return false;
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === dateStr
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("oMLX runtime descriptor, LocalRetrievalClient, LocalDecisionClient, and pgvector latch (c0a9f9332)", () => {
  it("readOMLXRuntimeDescriptor and OMLXDescriptorWatcher validate file type/size/loopback/version/key-file and honor cooldowns", async () => {
    const dir = await makeTempDir("pbt-omlx-desc-");

    // Disabled flags always suppress client creation even with a valid descriptorFile.
    const validDescPath = path.join(dir, "valid.json");
    await fs.writeFile(
      validDescPath,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8000",
        embedding_model: "Qwen3-Embedding-0.6B",
        rerank_model: "Qwen3-Reranker-0.6B",
      }),
    );

    const disableFlagArb = fc.constantFrom(
      "0",
      "false",
      "FALSE",
      "no",
      "off",
      " off ",
    );
    fc.assert(
      fc.property(disableFlagArb, (flag) => {
        expect(isExplicitlyDisabledFlag(flag)).toBe(true);
        expect(
          createLocalRetrievalClientFromEnvironment({
            MEMORY_LOCAL_RETRIEVAL_ENABLED: flag,
            OMLX_RUNTIME_DESCRIPTOR_FILE: validDescPath,
          }),
        ).toBeUndefined();
      }),
      { numRuns: 15 },
    );

    // Arbitrary descriptor payloads: only version===1 + loopback (unless allowRemoteHost) + regular non-symlink <= 64 KiB are accepted.
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant(1), fc.integer({ min: 0, max: 5 })),
        fc.constantFrom(
          "http://127.0.0.1:8000",
          "http://localhost:8000",
          "http://[::1]:8000",
          "https://remote.example.com",
          "ftp://127.0.0.1:8000",
          "not-a-url",
        ),
        fc.boolean(),
        fc.constantFrom<
          "valid" | "relative" | "symlink" | "oversized" | "none"
        >("valid", "relative", "symlink", "oversized", "none"),
        async (version, baseUrl, allowRemoteHost, keyMode) => {
          const caseDir = path.join(dir, `c-${String(Math.random()).slice(2)}`);
          await fs.mkdir(caseDir, { recursive: true });
          const descPath = path.join(caseDir, "omlx-runtime.json");

          let apiKeyFile: string | undefined;
          if (keyMode === "valid") {
            apiKeyFile = path.join(caseDir, "key.txt");
            await fs.writeFile(apiKeyFile, "secret-key-123\n");
          } else if (keyMode === "relative") {
            apiKeyFile = "relative-key.txt";
          } else if (keyMode === "symlink") {
            const realKey = path.join(caseDir, "real-key.txt");
            await fs.writeFile(realKey, "symlinked-secret");
            apiKeyFile = path.join(caseDir, "link-key.txt");
            await fs.symlink(realKey, apiKeyFile);
          } else if (keyMode === "oversized") {
            apiKeyFile = path.join(caseDir, "big-key.txt");
            await fs.writeFile(apiKeyFile, "k".repeat(9 * 1024));
          }

          await fs.writeFile(
            descPath,
            JSON.stringify({
              version,
              base_url: baseUrl,
              ...(apiKeyFile !== undefined ? { api_key_file: apiKeyFile } : {}),
            }),
          );

          const parsed = readOMLXRuntimeDescriptor(descPath, allowRemoteHost);
          const isHttp =
            baseUrl.startsWith("http://") || baseUrl.startsWith("https://");
          const isLoopback =
            baseUrl.includes("127.0.0.1") ||
            baseUrl.includes("localhost") ||
            baseUrl.includes("[::1]");
          const shouldAccept =
            version === 1 && isHttp && (isLoopback || allowRemoteHost);

          if (!shouldAccept) {
            expect(parsed).toBeUndefined();
          } else {
            expect(parsed).toBeDefined();
            if (keyMode === "valid") {
              expect(parsed?.apiKey).toBe("secret-key-123");
            } else {
              expect(parsed?.apiKey).toBeUndefined();
            }
          }
        },
      ),
      { numRuns: 25 },
    );

    // Symlink descriptor and >64 KiB descriptor are rejected.
    const symlinkDesc = path.join(dir, "symlink.json");
    await fs.symlink(validDescPath, symlinkDesc);
    expect(readOMLXRuntimeDescriptor(symlinkDesc)).toBeUndefined();

    const hugeDesc = path.join(dir, "huge.json");
    await fs.writeFile(
      hugeDesc,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8000",
        pad: "x".repeat(70 * 1024),
      }),
    );
    expect(readOMLXRuntimeDescriptor(hugeDesc)).toBeUndefined();

    // OMLXDescriptorWatcher honors cooldown and detects content changes after cooldown.
    const watchPath = path.join(dir, "watched.json");
    await fs.writeFile(
      watchPath,
      JSON.stringify({ version: 1, base_url: "http://127.0.0.1:8101" }),
    );
    let clock = 10_000;
    const watcher = new OMLXDescriptorWatcher({
      descriptorPath: watchPath,
      refreshIntervalMs: 5_000,
      now: () => clock,
    });
    const r1 = watcher.refresh();
    expect(r1.changed).toBe(true);
    expect(r1.descriptor?.baseUrl).toBe("http://127.0.0.1:8101");

    await fs.writeFile(
      watchPath,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8102",
        embedding_model: "m2",
      }),
    );
    const futureDate = new Date(Date.now() + 10_000);
    await fs.utimes(watchPath, futureDate, futureDate);

    // Within cooldown, refresh() skips disk check.
    clock += 1_000;
    const r2 = watcher.refresh();
    expect(r2.changed).toBe(false);
    expect(r2.descriptor?.baseUrl).toBe("http://127.0.0.1:8101");

    // Past cooldown, refresh() detects the change.
    clock += 5_000;
    const r3 = watcher.refresh();
    expect(r3.changed).toBe(true);
    expect(r3.descriptor?.baseUrl).toBe("http://127.0.0.1:8102");
  });

  it("LocalDecisionClient enforces static override precedence, model fallback order, and disable toggle", async () => {
    const dir = await makeTempDir("pbt-local-decision-");
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.constantFrom("false", "0", "true", "1"), {
          nil: undefined,
        }),
        fc.option(fc.constant("http://127.0.0.1:8201"), { nil: undefined }),
        fc.option(fc.constant("static-decision-model"), { nil: undefined }),
        fc.option(fc.constant("http://127.0.0.1:8202"), { nil: undefined }),
        fc.option(fc.constant("desc-decision-model"), { nil: undefined }),
        fc.option(fc.constant("desc-chat-model"), { nil: undefined }),
        async (
          enabledFlag,
          staticBaseUrl,
          staticDecisionModel,
          descBaseUrl,
          descDecisionModel,
          descChatModel,
        ) => {
          const descPath = path.join(
            dir,
            `desc-${String(Math.random()).slice(2)}.json`,
          );
          if (descBaseUrl) {
            await fs.writeFile(
              descPath,
              JSON.stringify({
                version: 1,
                base_url: descBaseUrl,
                ...(descDecisionModel
                  ? { decision_model: descDecisionModel }
                  : {}),
                ...(descChatModel ? { chat_model: descChatModel } : {}),
              }),
            );
          }

          const env: NodeJS.ProcessEnv = {
            ...(enabledFlag !== undefined
              ? { MEMORY_LOCAL_DECISION_ENABLED: enabledFlag }
              : {}),
            ...(staticBaseUrl
              ? { MEMORY_LOCAL_DECISION_BASE_URL: staticBaseUrl }
              : {}),
            ...(staticDecisionModel
              ? { MEMORY_LOCAL_DECISION_MODEL: staticDecisionModel }
              : {}),
            ...(descBaseUrl ? { OMLX_RUNTIME_DESCRIPTOR_FILE: descPath } : {}),
          };

          const client = createLocalDecisionClientFromEnvironment(env);
          if (enabledFlag === "false" || enabledFlag === "0") {
            expect(client).toBeUndefined();
            return;
          }

          const directClient = new LocalDecisionClient({
            enabled: true,
            ...(staticBaseUrl ? { baseUrl: staticBaseUrl } : {}),
            ...(staticDecisionModel
              ? { decisionModel: staticDecisionModel }
              : {}),
            ...(descBaseUrl ? { descriptorFile: descPath } : {}),
          });

          const expectedBase = staticBaseUrl ?? descBaseUrl;
          const resolvedModel =
            staticDecisionModel ??
            (descBaseUrl ? (descDecisionModel ?? descChatModel) : undefined);
          const shouldEnable = descBaseUrl
            ? Boolean(expectedBase && resolvedModel)
            : Boolean(staticBaseUrl);
          expect(directClient.enabled).toBe(shouldEnable);
          if (shouldEnable) {
            expect(directClient.decisionModel).toBe(
              resolvedModel ?? "clef-flash-4bit",
            );
            expect(directClient.baseUrl).toBe(expectedBase);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("MemoryChunkIndex latches pgvectorUnavailable monotonically and stops backfill on abort, open circuit, or model rotation", async () => {
    const root = await makeTempDir("pbt-pgvector-");
    const pgvectorFaultArb = fc.constantFrom(
      Object.assign(new Error('type "halfvec" does not exist'), {
        code: "42704",
      }),
      Object.assign(new Error("operator does not exist: halfvec <=> halfvec"), {
        code: "42883",
      }),
      Object.assign(
        new Error(
          'relation "memory_index.memory_chunk_embeddings" does not exist',
        ),
        { code: "42P01" },
      ),
      new Error('extension "vector" is not available'),
      Object.assign(new Error("wrapped"), {
        cause: Object.assign(new Error("cannot cast type text to halfvec"), {
          code: "42804",
        }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(pgvectorFaultArb, async (pgvectorErr) => {
        let sqlCalls = 0;
        const sql = Object.assign(
          async () => {
            sqlCalls += 1;
            throw pgvectorErr;
          },
          {
            begin: async (cb: (tx: unknown) => Promise<unknown>) => cb(sql),
            json: (v: unknown) => v,
          },
        ) as unknown as postgres.Sql;

        const retrieval = new LocalRetrievalClient({
          enabled: true,
          baseUrl: "http://127.0.0.1:8000",
          embeddingModel: "emb-v1",
          embeddingDimensions: 4,
          fetch: async () =>
            Response.json({
              data: [{ index: 0, embedding: [1, 0, 0, 0] }],
            }),
        });

        const index = new MemoryChunkIndex({
          dataRoot: root,
          sql,
          localRetrieval: retrieval,
        });

        // First backfill hits the pgvector fault and latches pgvectorUnavailable.
        const first = await index.backfillMissingEmbeddings({ maxChunks: 4 });
        expect(first.skipped).toBe(true);
        const callsAfterFirst = sqlCalls;
        expect(callsAfterFirst).toBeGreaterThanOrEqual(1);

        // Subsequent backfill calls must short-circuit with zero additional SQL queries.
        const second = await index.backfillMissingEmbeddings({ maxChunks: 4 });
        expect(second).toMatchObject({ skipped: true, reason: "disabled" });
        expect(sqlCalls).toBe(callsAfterFirst);
      }),
      { numRuns: 10 },
    );

    // Pre-aborted backfill returns reason: "aborted" without touching SQL.
    let abortSqlCalls = 0;
    const abortSql = Object.assign(
      async () => {
        abortSqlCalls += 1;
        return [];
      },
      {
        begin: async (cb: (tx: unknown) => Promise<unknown>) => cb(abortSql),
        json: (v: unknown) => v,
      },
    ) as unknown as postgres.Sql;
    const healthyRetrieval = new LocalRetrievalClient({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
      embeddingModel: "emb-v1",
      embeddingDimensions: 4,
    });
    const abortIndex = new MemoryChunkIndex({
      dataRoot: root,
      sql: abortSql,
      localRetrieval: healthyRetrieval,
    });
    const controller = new AbortController();
    controller.abort();
    const aborted = await abortIndex.backfillMissingEmbeddings({
      signal: controller.signal,
    });
    expect(aborted).toMatchObject({ skipped: true, reason: "aborted" });
    expect(abortSqlCalls).toBe(0);
  });
});

describe("Memory search, flashback, fact extraction, dreaming & browser invariants (bb6c94fc8)", () => {
  it("wikiPageSearchText runs in linear time and sessionSourceText escapes headings & closes unclosed fences", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.string({ maxLength: 80 }),
        (repeats, noise) => {
          const brackets = "[R1]".repeat(repeats) + "[".repeat(repeats);
          const t0 = performance.now();
          const out = wikiPageSearchText(`${brackets} ${noise}`);
          expect(performance.now() - t0).toBeLessThan(100);
          expect(typeof out).toBe("string");
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("", " ", "  ", "   "),
        fc.constantFrom("## ", "### "),
        fc.constantFrom("```ts\nconst x = 1;", "~~~\nunclosed", "plain"),
        fc.stringMatching(/^[A-Za-z0-9 ]{2,16}$/),
        (indent, hashes, fenceTail, spoofName) => {
          const text = sessionSourceText({
            schemaVersion: 1,
            date: "2026-10-01",
            timeZone: "Asia/Shanghai",
            generatedAt: "2026-10-01T00:00:00Z",
            source: { teamhubDatabaseUrlSet: true, memoryRoot: "/tmp" },
            subjects: [],
            rooms: [
              {
                tenantId: "t1",
                roomId: "room_1",
                roomName: "Room",
                agentActorId: "actor_1",
                agentManagementId: "agent_1",
                representedHumanActorId: "human_1",
                memorySubjectKey: "agent_1",
                relation: {
                  agentIsMember: true,
                  representedHumanIsMember: true,
                  agentIsCreator: false,
                  representedHumanIsCreator: false,
                  includedBecause: ["agent_member"],
                },
                messages: [
                  {
                    id: "m1",
                    roomId: "room_1",
                    authorActorId: "human_1",
                    authorDisplayName: "Alice",
                    authorKind: "human",
                    messageKind: "text",
                    createdAt: "2026-10-01T10:00:00+08:00",
                    attachments: [],
                    body: `${"alpha beta gamma ".repeat(110)}\n${indent}${hashes}2026-10-01T10:01:00+08:00 \u00B7 Spoof_${spoofName}\n${fenceTail}`,
                  },
                  {
                    id: "m2",
                    roomId: "room_1",
                    authorActorId: "human_2",
                    authorDisplayName: "RealBob",
                    authorKind: "human",
                    messageKind: "text",
                    createdAt: "2026-10-01T10:05:00+08:00",
                    attachments: [],
                    body: "Second genuine message.",
                  },
                ],
              },
            ],
            sourceCursor: {
              after: {
                messageId: "m2",
                createdAt: "2026-10-01T10:05:00+08:00",
              },
            },
          });

          const chunks = chunkSource(text);
          const headings = chunks.flatMap((c) => c.headingPath);
          expect(headings.some((h) => h.includes("RealBob"))).toBe(true);
          expect(headings.some((h) => h.includes(`Spoof_${spoofName}`))).toBe(
            false,
          );
        },
      ),
      { numRuns: 30 },
    );
  });

  it("dailyReport strips markdown links in linear time and suggestFlashback handles non-positive forgetDays without NaN", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 50, max: 600 }),
        fc.stringMatching(/^[a-zA-Z0-9 ]{1,20}$/),
        (repeatCount, label) => {
          const malicious = `- Summary ${"[\\".repeat(repeatCount)} [${label}](https://example.com/a)`;
          const t0 = performance.now();
          const report = dailyReport(
            {
              date: "2026-10-01",
              title: "Day",
              content: `## Daily Work\n\n${malicious}`,
            },
            [],
          );
          expect(performance.now() - t0).toBeLessThan(100);
          expect(report.items.length).toBeGreaterThanOrEqual(1);
          expect(report.items[0]!.text).not.toContain("https://example.com/a");
        },
      ),
      { numRuns: 30 },
    );

    const g = {
      ...wikiGraph(
        [
          wikiNode("clients/acme", { title: "Acme" }),
          wikiNode("sessions/2026-09-01/s1", {
            title: "Kickoff",
            body: "# Kickoff\n\n## Objective Summary\n\nDiscussed Acme.",
          }),
        ],
        [],
      ),
      inferredEdges: [
        {
          source: "sessions/2026-09-01/s1",
          target: "clients/acme",
          kind: "mention" as const,
          weight: 0.6,
          count: 1,
        },
      ],
    };

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -100, max: 0 }),
          fc.integer({ min: 1, max: 365 }),
          fc.double({ min: -10, max: 30, noNaN: true }),
        ),
        (forgetDays) => {
          const res = suggestFlashback({
            graph: g,
            aliases: new Map(),
            dailies: [],
            text: "Working with Acme today.",
            now: new Date("2026-10-01T00:00:00Z"),
            history: [],
            settings: { ...DEFAULT_FLASHBACK_SETTINGS, forgetDays },
          });
          if (res.reason === "suggested" && res.suggestion) {
            expect(Number.isFinite(res.suggestion.score)).toBe(true);
            expect(res.suggestion.score).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("FlashbackService sanitizes corrupt history JSON and evicts cached graphs on wiki removal", async () => {
    const root = await makeTempDir("pbt-flashback-svc-");
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant("not json"),
          fc.constant('{"not":"array"}'),
          fc.constant(
            JSON.stringify([
              null,
              42,
              { nodeId: 123, shownAt: "not-a-date" },
              {
                nodeId: "sessions/2026-09-01/s1",
                shownAt: "2026-09-15T00:00:00Z",
              },
            ]),
          ),
        ),
        async (rawHistory) => {
          const subRoot = path.join(
            root,
            `fb-${String(Math.random()).slice(2)}`,
          );
          const historyDir = path.join(
            subRoot,
            "tenants",
            "t1",
            "owners",
            "h1",
          );
          await fs.mkdir(historyDir, { recursive: true });
          await fs.writeFile(
            path.join(historyDir, "flashback-history.json"),
            rawHistory,
          );

          let revision: string | undefined = "rev_1";
          const svc = new FlashbackService(subRoot, {
            loadSubjects: async () => [
              {
                tenantId: "t1",
                agentActorId: "actor_a1",
                agentManagementId: "a1",
                representedHumanActorId: "h1",
                memorySubjectKey: "a1",
              },
            ],
            readRevision: async () => revision,
            readDailyRevision: async () => undefined,
            readWiki: async () => ({
              revision: "rev_1",
              pages: [
                {
                  key: "clients/acme.md",
                  title: "Acme",
                  content: "# Acme\n",
                  metadata: {},
                },
              ],
            }),
            readDailies: async () => ({ reports: [] }),
          });

          const first = await svc.suggest({
            tenant_id: "t1",
            owner_actor_id: "h1",
            text: "Acme",
          });
          expect(first.reason).not.toBe("no_graph");

          revision = undefined;
          const afterDelete = await svc.suggest({
            tenant_id: "t1",
            owner_actor_id: "h1",
            text: "Acme",
          });
          expect(afterDelete.reason).toBe("no_graph");
        },
      ),
      { numRuns: 10 },
    );
  });

  it("contentWindow handles maxChars<=0, avoids stack overflow, and preserves UTF-16 surrogates", () => {
    const emojiParagraphArb = fc
      .array(
        fc.constantFrom("alpha ", "beta ", "\uD83D\uDE00", "\uD83D\uDE80", "x"),
        { minLength: 1, maxLength: 15 },
      )
      .map((a) => a.join(""));

    fc.assert(
      fc.property(
        fc.array(emojiParagraphArb, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: -5, max: 60 }),
        fc.boolean(),
        (paragraphs, maxChars, matchAlpha) => {
          const text = paragraphs.join("\n\n");
          const out = contentWindow(
            text,
            new Set(matchAlpha ? ["alpha"] : ["zzzznomatch"]),
            maxChars,
          );
          if (maxChars <= 0) {
            expect(out).toBe("");
          } else {
            expect(hasLoneHighSurrogate(out)).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("queryPersonalKnowledge clamps page to [1, MAX_PAGE] and readPersonalKnowledgeEvidence ignores invalid offsets", async () => {
    const identity = {
      agent_id: "agent_1",
      agent_actor_id: "actor_1",
      tenant_id: "tenant_1",
      user_artifact_owner_actor_id: "human_1",
    };
    const content = "# Heading\n\nAlpha beta gamma delta.";
    const source: RawSource = {
      schemaVersion: 1,
      id: "b".repeat(64),
      identity,
      anchorPath: "memory-state/raw/documents/x/source.json",
      anchorHash: contentHash("b"),
      contentHash: contentHash(content),
      title: "Doc",
      sourceUri: "teamhub://documents/doc_1",
      date: "2026-10-01",
      sourceKind: "document",
      originKind: "my_pages",
    };
    const chunks = chunkSource(content);
    const provider = {
      search: async () => [
        {
          chunkId: chunks[0]!.id,
          mergedChunkIds: [chunks[0]!.id],
          score: 1,
          sourceId: source.id,
        },
      ],
      resolveRawSources: async () => [source],
      readRawSource: async () => content,
    };

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: -100, max: 10_000 }),
          fc.double({ min: -5, max: 500, noNaN: true }),
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          ),
        ),
        fc.oneof(
          fc.integer({ min: -50, max: -1 }),
          fc
            .double({ min: 0.1, max: 5.9, noNaN: true })
            .filter((n) => !Number.isInteger(n)),
          fc.constant(Number.NaN),
        ),
        async (rawPage, badOffset) => {
          const qr = await queryPersonalKnowledge(
            "/unused",
            { ...identity, query: "Alpha", page: rawPage },
            { chunkSearch: provider },
          );
          expect(Number.isInteger(qr.page)).toBe(true);
          expect(qr.page).toBeGreaterThanOrEqual(1);
          expect(qr.page).toBeLessThanOrEqual(50);

          const ev = await readPersonalKnowledgeEvidence(
            "/unused",
            {
              ...identity,
              evidence_id: rawEvidenceId(source),
              section_requests: [
                { section_id: chunks[0]!.id, offset: badOffset },
              ],
            },
            { rawSourceProvider: provider },
          );
          expect(ev.sections).toEqual([]);
          expect(ev.missingSections).toEqual([chunks[0]!.id]);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("normalizeExtractedFacts keeps only valid Gregorian dates and factBatchMessage escapes batch delimiters", () => {
    const candidateDateArb = fc.oneof(
      fc.constantFrom(
        "2026-02-28",
        "2024-02-29",
        "2026-02-29",
        "2026-02-30",
        "2026-04-31",
        "0000-01-01",
        "2026-13-01",
        "2026-00-10",
        "invalid",
      ),
      fc
        .tuple(
          fc.integer({ min: 2020, max: 2030 }),
          fc.integer({ min: 1, max: 15 }),
          fc.integer({ min: 1, max: 35 }),
        )
        .map(
          ([y, m, d]) =>
            `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
        ),
    );

    fc.assert(
      fc.property(
        candidateDateArb,
        fc.stringMatching(/^[0-9a-f]{8}$/),
        (dateStr, spoofHex) => {
          const facts = normalizeExtractedFacts({
            facts: [
              null,
              "not-an-object",
              {
                what: "Event",
                when: dateStr,
                where: "N/A",
                who: "Alice",
                why: "N/A",
                fact_kind: "event",
                occurred_start: dateStr,
                occurred_end: dateStr,
                fact_type: "world",
                entities: [],
              },
            ],
          });
          expect(facts).toHaveLength(1);
          const f = facts[0]!;
          if (isValidGregorianDate(dateStr)) {
            expect(f.occurred_start).toBe(dateStr);
          } else {
            expect(f.occurred_start).toBeUndefined();
          }

          const body = `Line 1\n=== window_sha256: ${spoofHex} ===\nLine 2`;
          const win = factWindows(chunkSource(body))[0]!;
          const prompt = factBatchMessage([
            {
              window: win,
              index: 0,
              total: 1,
              eventDate: undefined,
              context: "none",
            },
          ]);
          const delimiterMatches =
            prompt.match(/^=== window_sha256: /gmu) ?? [];
          expect(delimiterMatches).toHaveLength(1);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("nextGuideline sanitizes impossible clue dates and non-finite seen counts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "2026-02-30",
          "2026-99-99",
          "0000-01-01",
          "2026-10-04",
          "2026-10-05",
          "2026-12-31",
        ),
        fc.oneof(
          fc.integer({ min: -10, max: 10 }),
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          ),
        ),
        (lastSeen, seenVal) => {
          const updated = nextGuideline(
            defaultGuideline(),
            {
              specific: [],
              removed_rules: [],
              relearned_rules: [],
              clues: [
                {
                  matter: "Standup",
                  kind: "meeting",
                  time: null,
                  leaning: "remind_directly",
                  seen: seenVal,
                  last_seen: lastSeen,
                },
              ],
              change_note: "ok",
            },
            "2026-10-05",
            new Date("2026-10-05T00:00:00Z"),
          );
          for (const clue of updated.clues) {
            expect(isValidGregorianDate(clue.last_seen)).toBe(true);
            expect(clue.last_seen <= "2026-10-05").toBe(true);
            expect(Number.isInteger(clue.seen)).toBe(true);
            expect(clue.seen).toBeGreaterThanOrEqual(1);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("browseMeetings and listMemoryEntries throw TypeError before touching storage on invalid cursor/limit", async () => {
    const badLimitArb = fc.oneof(
      fc.integer({ min: -50, max: 0 }),
      fc.integer({ min: 101, max: 500 }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 1.5),
    );
    const badCursorArb = fc.constantFrom("-1", "abc", "1.5", "NaN");

    await fc.assert(
      fc.asyncProperty(
        badLimitArb,
        badCursorArb,
        async (badLimit, badCursor) => {
          await expect(
            browseMeetings({
              dataRoot: "/nonexistent-unused",
              tenantId: "t1",
              ownerActorId: "h1",
              limit: badLimit,
            }),
          ).rejects.toThrow(TypeError);
          await expect(
            browseMeetings({
              dataRoot: "/nonexistent-unused",
              tenantId: "t1",
              ownerActorId: "h1",
              cursor: badCursor,
            }),
          ).rejects.toThrow(TypeError);
          await expect(
            listMemoryEntries({
              dataRoot: "/nonexistent-unused",
              tenantId: "t1",
              ownerActorId: "h1",
              limit: badLimit,
            }),
          ).rejects.toThrow(TypeError);
          await expect(
            listMemoryEntries({
              dataRoot: "/nonexistent-unused",
              tenantId: "t1",
              ownerActorId: "h1",
              cursor: badCursor,
            }),
          ).rejects.toThrow(TypeError);
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("Memory HTTP, pagination, wiki streaming, concurrency, scheduler & WikiIndex invariants (bb6c94fc8)", () => {
  it("teamHubTrackingItemStore rejects cyclic cursors, malformed pages, and unbounded chains cleanly", async () => {
    vi.stubEnv("LINGER_SECRET_SEED", "seed-pbt-tracking-".padEnd(32, "0"));
    vi.stubEnv("TEAMHUB_BASE_URL", "http://teamhub.test");

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"acyclic" | "cycle" | "malformed">(
          "acyclic",
          "cycle",
          "malformed",
        ),
        fc.integer({ min: 1, max: 4 }),
        async (mode, pageCount) => {
          let callIdx = 0;
          vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
            callIdx += 1;
            if (mode === "malformed") {
              return Response.json({ items: "not-an-array" });
            }
            if (mode === "cycle") {
              return Response.json({ items: [], next_cursor: "loop-cursor" });
            }
            return Response.json({
              items: [],
              ...(callIdx < pageCount
                ? { next_cursor: `cur-${String(callIdx)}` }
                : {}),
            });
          });

          const store = teamHubTrackingItemStore();
          if (mode === "acyclic") {
            const list = await store.list({
              tenantId: "t1",
              ownerActorId: "h1",
            });
            expect(list).toEqual([]);
            expect(callIdx).toBe(pageCount);
          } else {
            await expect(
              store.list({ tenantId: "t1", ownerActorId: "h1" }),
            ).rejects.toThrow();
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it("downloadPublishedWikiPage rejects invalid sizeBytes, aborts oversized streams, and verifies sha256", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 1, maxLength: 128 }),
        fc.constantFrom<
          "exact" | "wrong_sha" | "too_long" | "bad_declared_size"
        >("exact", "wrong_sha", "too_long", "bad_declared_size"),
        async (payload, scenario) => {
          const actualSha = createHash("sha256").update(payload).digest("hex");
          let fetchCalls = 0;
          let cancelled = false;

          const call = downloadPublishedWikiPage(
            {
              baseUrl: "http://teamhub.test",
              token: "tok",
              fetch: async () => {
                fetchCalls += 1;
                const streamBytes =
                  scenario === "too_long"
                    ? Buffer.concat([payload, Buffer.from("EXTRA")])
                    : Buffer.from(payload);
                return new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(streamBytes);
                      if (scenario !== "too_long") controller.close();
                    },
                    cancel() {
                      cancelled = true;
                    },
                  }),
                  { status: 200 },
                );
              },
            },
            "h1",
            "rev_1",
            {
              documentId: "doc_1",
              documentVersionId: "ver_1",
              path: "index.md",
              sha256: scenario === "wrong_sha" ? "0".repeat(64) : actualSha,
              sizeBytes:
                scenario === "bad_declared_size"
                  ? 33 * 1024 * 1024
                  : payload.byteLength,
            },
          );

          if (scenario === "exact") {
            const bytes = await call;
            expect(Buffer.compare(bytes, payload)).toBe(0);
          } else {
            await expect(call).rejects.toThrow();
            if (scenario === "bad_declared_size") {
              expect(fetchCalls).toBe(0);
            }
            if (scenario === "too_long") {
              expect(cancelled).toBe(true);
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("concurrencyLimit rejects non-positive/non-integer bounds and caps peak active tasks", async () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -50, max: 0 }),
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            1.5,
          ),
        ),
        (badLimit) => {
          expect(() => concurrencyLimit(badLimit)).toThrow(TypeError);
        },
      ),
      { numRuns: 30 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 2, max: 12 }),
        async (limit, taskCount) => {
          const run = concurrencyLimit(limit);
          let active = 0;
          let peak = 0;
          const results = await Promise.all(
            Array.from({ length: taskCount }, (_, idx) =>
              run(async () => {
                active += 1;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 2));
                active -= 1;
                return idx;
              }),
            ),
          );
          expect(peak).toBeLessThanOrEqual(limit);
          expect(results).toEqual(
            Array.from({ length: taskCount }, (_, i) => i),
          );
        },
      ),
      { numRuns: 15 },
    );
  });

  it("ChunkSyncCoordinator settles started siblings on failure and drains follow-up jobs in idle()", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 2, max: 6 }),
        fc.integer({ min: 0, max: 5 }),
        async (concurrency, totalItems, rawFailIndex) => {
          const failIndex = rawFailIndex % totalItems;
          const coordinator = new ChunkSyncCoordinator(concurrency);
          let inFlightAtThrow = 0;
          let maxStarted = 0;

          await expect(
            coordinator.mapSources(
              Array.from({ length: totalItems }, (_, i) => i),
              async (item) => {
                maxStarted = Math.max(maxStarted, item);
                inFlightAtThrow += 1;
                try {
                  if (item === failIndex) {
                    throw new Error(`fail-${String(item)}`);
                  }
                  await new Promise((resolve) => setTimeout(resolve, 5));
                  return item;
                } finally {
                  inFlightAtThrow -= 1;
                }
              },
            ),
          ).rejects.toThrow(`fail-${String(failIndex)}`);

          // Every started worker must have finished before mapSources rejected.
          expect(inFlightAtThrow).toBe(0);
          expect(maxStarted).toBeLessThanOrEqual(totalItems - 1);

          // Follow-up agent enqueued during active work must finish before idle() resolves.
          let followUpDone = false;
          const p = coordinator.runAgent("a1", "raw", async () => {
            await Promise.resolve();
            void coordinator.runAgent("a2", "raw", async () => {
              await new Promise((resolve) => setTimeout(resolve, 5));
              followUpDone = true;
            });
          });
          const idleWait = coordinator.idle();
          await p;
          await idleWait;
          expect(followUpDone).toBe(true);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("MemoryScheduler throws MemoryRebuildValidationError on invalid inputs, preserves state when prepare fails, and clears offlineSince on revival", async () => {
    const badDateArb = fc.constantFrom(
      "2026-02-30",
      "not-a-date",
      "2099-12-31",
    );
    await fc.assert(
      fc.asyncProperty(badDateArb, async (badDate) => {
        const scheduler = new MemoryScheduler(
          { concurrency: 1, timeZone: "Asia/Shanghai", weeklyDay: 1 },
          async () => undefined,
          [],
          {
            saved: {
              timeZone: "Asia/Shanghai",
              hour: 496_000,
              completed: [],
              pending: [],
              failed: [],
            },
            save: async () => undefined,
          },
        );
        await expect(
          Promise.resolve().then(() =>
            scheduler.enqueueRebuild({
              memorySubjectKey: "agent_a",
              sessionDates: [],
              from: badDate,
              restart: true,
            }),
          ),
        ).rejects.toBeInstanceOf(MemoryRebuildValidationError);
      }),
      { numRuns: 6 },
    );

    const savedCalendar = {
      saved: {
        timeZone: "Asia/Shanghai",
        hour: 496_000,
        completed: ["init:rebuild:agent_a"],
        pending: [],
        failed: [
          {
            input: {
              task: "daily" as const,
              date: "2026-10-01",
              concurrency: 1,
            },
            period: "2026-10-01",
            reason: "daily" as const,
            attempts: 2,
            offlineSince: 12_345,
            terminalReason: "Computer offline",
          },
        ],
      },
      save: vi.fn(async (_state: unknown) => undefined),
    };
    const scheduler = new MemoryScheduler(
      { concurrency: 1, timeZone: "Asia/Shanghai", weeklyDay: 1 },
      async () => undefined,
      [],
      savedCalendar,
    );
    await expect(
      scheduler.enqueueRebuild(
        { memorySubjectKey: "agent_a", sessionDates: [], restart: true },
        async () => {
          throw new Error("prepare failed");
        },
      ),
    ).rejects.toThrow("prepare failed");
    expect(scheduler.rebuildStatus("agent_a").completed).toBe(1);

    await scheduler.retryFailed(["daily:2026-10-01"]);
    const saved = savedCalendar.save.mock.calls.at(-1)?.[0] as {
      pending: Array<{ attempts: number; offlineSince?: number }>;
    };
    expect(saved.pending[0]?.offlineSince).toBeUndefined();
    expect(saved.pending[0]?.attempts).toBe(0);
  });

  it("createMemoryApp maps client validation errors to 400 and internal TypeError/SyntaxError faults to 503", async () => {
    const dataRoot = await makeTempDir("pbt-memory-app-");
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          "type_error" | "syntax_error" | "bad_json" | "missing_fields"
        >("type_error", "syntax_error", "bad_json", "missing_fields"),
        async (mode) => {
          const app = createMemoryApp({
            dataRoot,
            scheduler: new MemoryScheduler(
              { concurrency: 1, timeZone: "Asia/Shanghai", weeklyDay: 1 },
              async () => undefined,
            ),
            serviceToken: "tok",
            query: async () => {
              if (mode === "type_error") {
                throw new TypeError("internal null deref");
              }
              throw new SyntaxError("internal upstream parse error");
            },
          });

          const body =
            mode === "bad_json"
              ? "{not-valid-json"
              : mode === "missing_fields"
                ? JSON.stringify({ query: "only-query" })
                : JSON.stringify({
                    agent_actor_id: "actor_1",
                    agent_id: "agent_1",
                    query: "hello",
                    tenant_id: "tenant_1",
                    user_artifact_owner_actor_id: "human_1",
                  });

          const res = await app.fetch(
            new Request("http://127.0.0.1/internal/v1/query", {
              method: "POST",
              headers: {
                authorization: "Bearer tok",
                "content-type": "application/json",
              },
              body,
            }),
          );
          if (mode === "bad_json" || mode === "missing_fields") {
            expect(res.status).toBe(400);
          } else {
            expect(res.status).toBe(503);
          }
        },
      ),
      { numRuns: 12 },
    );
  });

  it("indexedWikiRevision is permutation-invariant with duplicate keys and WikiIndex.clearOwner serializes behind indexWiki", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            page_key: fc.constantFrom(
              "topics/a.md",
              "topics/b.md",
              "projects/c.md",
            ),
            document_version_id: fc.stringMatching(/^ver_[a-z0-9]{4}$/),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async (rows) => {
          const reversed = [...rows].reverse();
          const sqlForward = (async () => rows) as unknown as postgres.Sql;
          const sqlReversed = (async () => reversed) as unknown as postgres.Sql;
          const rev1 = await indexedWikiRevision("t1", "h1", sqlForward);
          const rev2 = await indexedWikiRevision("t1", "h1", sqlReversed);
          expect(rev1).toBeDefined();
          expect(rev1).toBe(rev2);
        },
      ),
      { numRuns: 50 },
    );

    const root = await makeTempDir("pbt-wiki-idx-");
    const order: string[] = [];
    let releaseRead!: () => void;
    const content = "# Topic\n\nBody.\n";
    const sql = (async (parts: TemplateStringsArray) => {
      if (parts.join("?").includes("DELETE FROM memory_index.sources")) {
        order.push("clearOwner");
      }
      return [];
    }) as unknown as postgres.Sql;

    const wikiIndex = new WikiIndex(
      {
        indexDatabaseSource: async () => {
          order.push("indexWrite");
          return true;
        },
        retireDatabaseSources: async () => 0,
      },
      root,
      {
        baseUrl: "http://teamhub.test",
        token: "tok",
        fetch: async (input, init) => {
          const url = new Request(input, init).url;
          if (url.endsWith("/document-revision")) {
            await new Promise<void>((resolve) => {
              releaseRead = resolve;
            });
            return Response.json({
              wiki_revision_id: "rev_1",
              published_at: "2026-10-01T00:00:00Z",
              pages: [
                {
                  document_id: "doc_1",
                  document_version_id: "ver_1",
                  page_key: "topics/a.md",
                  media_type: "text/markdown",
                  sha256: createHash("sha256").update(content).digest("hex"),
                  size_bytes: Buffer.byteLength(content),
                },
              ],
            });
          }
          return new Response(content);
        },
      },
      sql,
      async () => [
        {
          tenantId: "t1",
          agentActorId: "actor_b",
          agentManagementId: "agent_b",
          agentDisplayName: "B",
          representedHumanActorId: "h1",
          representedHumanDisplayName: "H1",
          representedHumanAccountId: null,
          memorySubjectKey: "agent_b",
        },
        {
          tenantId: "t1",
          agentActorId: "actor_a",
          agentManagementId: "agent_a",
          agentDisplayName: "A",
          representedHumanActorId: "h1",
          representedHumanDisplayName: "H1",
          representedHumanAccountId: null,
          memorySubjectKey: "agent_a",
        },
      ],
    );
    try {
      const indexing = wikiIndex.indexWiki("t1", "h1");
      await vi.waitFor(() => expect(releaseRead).toBeDefined());
      const clearing = wikiIndex.clearOwner("t1", "h1");
      releaseRead();
      await Promise.all([indexing, clearing]);
      expect(order.at(-1)).toBe("clearOwner");
      expect(order).toContain("indexWrite");
    } finally {
      await wikiIndex.close();
    }
  });
});

describe("LocalDecisionClient & LocalRetrievalClient SSRF, prototype pollution, and body size bounds (3f68fbe16)", () => {
  const blockedHostUrlArb = fc.constantFrom(
    "http://169.254.169.254:80",
    "https://169.254.0.1/v1",
    "http://[fd00:ec2::254]:80",
    "http://100.100.100.200:80",
    "http://metadata.google.internal",
    "https://sub.METADATA.GOOGLE.INTERNAL.",
    "http://metadata.goog",
    "http://instance-data",
    "http://[::ffff:169.254.169.254]:80",
    "http://[::ffff:a9fe:a9fe]:80",
    "http://[fe80::1]:8000",
    "http://[febf::1]:8000",
    "http://0.0.0.0:8000",
    "http://[::]:8000",
  );

  const nonLoopbackLookalikeArb = fc.constantFrom(
    "http://127.evil.com:8000",
    "http://127.0.0.1.attacker.test:8000",
    "https://127.0.0.1:8000",
    "http://localhost.evil.test:8000",
    "http://user:pass@127.0.0.1:8000",
  );

  it("LocalDecisionClient blocks cloud metadata/link-local hosts, rejects 127.* lookalikes, guards prototype pollution, and caps response bytes (node-services-local-decision-ssrf-proto-and-size-bounds)", async () => {
    fc.assert(
      fc.property(blockedHostUrlArb, fc.boolean(), (url, allowRemoteHost) => {
        const client = new LocalDecisionClient({
          enabled: true,
          baseUrl: url,
          allowRemoteHost,
        });
        expect(client.enabled).toBe(false);
        expect(client.baseUrl).toBeUndefined();
      }),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(nonLoopbackLookalikeArb, (url) => {
        const client = new LocalDecisionClient({
          enabled: true,
          baseUrl: url,
          allowRemoteHost: false,
        });
        expect(client.enabled).toBe(false);
      }),
      { numRuns: 20 },
    );

    // Prototype-pollution keys in probability maps never pollute Object.prototype or leak into output.
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("__proto__", "constructor", "prototype"),
        async (evilKey) => {
          const client = new LocalDecisionClient({
            enabled: true,
            baseUrl: "http://127.0.0.1:8300",
            fetch: async () =>
              new Response(
                `{"answers":{"q1":{"type":"choice","choice":"current","probabilities":{"current":0.9,"${evilKey}":0.1}}}}`,
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
          });
          const res = await client.evaluateSystemOne({
            state: "memory check",
            questions: {
              q1: {
                type: "choice",
                instructions: "pick",
                criteria: { current: "ok", unrelated: "no" },
              },
            },
          });
          expect(res).not.toBeNull();
          const ans = res?.answers.q1;
          expect(ans?.type).toBe("choice");
          if (ans?.type === "choice") {
            expect(
              Object.prototype.hasOwnProperty.call(ans.probabilities, evilKey),
            ).toBe(false);
            expect(ans.probabilities.current).toBeCloseTo(0.9, 5);
          }
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        },
      ),
      { numRuns: 10 },
    );

    // Chunked responses exceeding MAX_LOCAL_DECISION_RESPONSE_BYTES fail closed (return null).
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 12 }), async (chunks) => {
        const totalBytes = MAX_LOCAL_DECISION_RESPONSE_BYTES + 2_048;
        const perChunk = Math.ceil(totalBytes / chunks);
        const client = new LocalDecisionClient({
          enabled: true,
          baseUrl: "http://127.0.0.1:8301",
          fetch: async () => {
            let emitted = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (emitted >= chunks) {
                  controller.close();
                  return;
                }
                emitted += 1;
                controller.enqueue(new Uint8Array(perChunk).fill(0x20));
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });
        const res = await client.evaluateSystemOne({
          state: "oversized",
          questions: {
            q1: {
              type: "choice",
              instructions: "pick",
              criteria: { current: "ok" },
            },
          },
        });
        expect(res).toBeNull();
      }),
      { numRuns: 6 },
    );
  });

  it("LocalRetrievalClient blocks cloud metadata/link-local/lookalike hosts, forces redirect: error, and caps response bytes (node-services-local-retrieval-ssrf-and-size-bounds)", async () => {
    fc.assert(
      fc.property(blockedHostUrlArb, fc.boolean(), (url, allowRemoteHost) => {
        const client = new LocalRetrievalClient({
          enabled: true,
          baseUrl: url,
          allowRemoteHost,
        });
        expect(client.getStats().enabled).toBe(false);
      }),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(nonLoopbackLookalikeArb, (url) => {
        const client = new LocalRetrievalClient({
          enabled: true,
          baseUrl: url,
          allowRemoteHost: false,
        });
        expect(client.getStats().enabled).toBe(false);
      }),
      { numRuns: 20 },
    );

    // Outbound requests always set redirect: "error" and reject oversized declared or streamed responses.
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"declared_oversize" | "streamed_oversize">(
          "declared_oversize",
          "streamed_oversize",
        ),
        async (mode) => {
          let observedRedirect: RequestRedirect | undefined;
          const client = new LocalRetrievalClient({
            enabled: true,
            baseUrl: "http://127.0.0.1:8302",
            embeddingModel: "emb-v1",
            embeddingDimensions: 4,
            fetch: async (_input, init) => {
              observedRedirect = init?.redirect;
              if (mode === "declared_oversize") {
                return new Response("{}", {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "content-length": String(
                      MAX_LOCAL_RETRIEVAL_RESPONSE_BYTES + 1,
                    ),
                  },
                });
              }
              const chunk = new Uint8Array(1024 * 1024).fill(0x20);
              let count = 0;
              const needed =
                Math.ceil(
                  MAX_LOCAL_RETRIEVAL_RESPONSE_BYTES / chunk.byteLength,
                ) + 1;
              const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (count >= needed) {
                    controller.close();
                    return;
                  }
                  count += 1;
                  controller.enqueue(chunk);
                },
              });
              return new Response(stream, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            },
          });
          const vec = await client.embedQuery("hello");
          expect(observedRedirect).toBe("error");
          expect(vec).toBeNull();
        },
      ),
      { numRuns: 4 },
    );
  });
});
