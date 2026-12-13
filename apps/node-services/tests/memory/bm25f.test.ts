import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  searchBm25,
  searchBm25f,
  tokenizeBm25f,
  tokenizeSearchText,
  type Bm25fDocument,
} from "../../src/bm25.js";
import { searchRawSources } from "../../src/memory/search/raw-query.js";
import {
  contentHash,
  type RawSource,
} from "../../src/memory/search/source-store.js";

// Unicode escapes keep repository tests English-only while exercising real
// UTF-8 Han text at runtime (matching bm25.test.ts).
const HAN = {
  // "Where is the desk cat named?" / "desk cat"
  deskCatQuery: "\u5de5\u4f4d\u4e0a\u7684\u732b\u53eb\u4ec0\u4e48",
  deskPetTitle: "\u5f20\u6c5f\u65b0\u5de5\u4f4d\u5ba0\u7269\u65e5\u5b89\u6392",
  deskPetBody:
    "\u9648\u6797\u5e26\u6765\u7684\u9ed1\u732b\u53eb\u5c0f\u70ad\uff0c\u5e73\u65f6\u7761\u5728\u5de5\u4f4d\u65c1\u3002",
  // "What tea does Chen Lin usually drink?"
  teaQuery: "\u9648\u6797\u5e73\u65f6\u559d\u4ec0\u4e48\u8336",
  teaTitle: "\u8336\u6c34\u95f4\u996e\u54c1\u91c7\u8d2d\u504f\u597d",
  teaBody:
    "\u9648\u6797\u5e73\u65f6\u53ea\u559d\u6b66\u5937\u5ca9\u8336\u548c\u4e4c\u9f99\u8336\u3002",
  // Mixed Zh-En with fullwidth "OTA" + rollback_triggered
  mixedQuery:
    "\uff2f\uff34\uff21\u56fa\u4ef6\u5065\u5eb7\u68c0\u67e5\u5931\u8d25\u600e\u4e48\u4e0a\u62a5rollback triggered",
  mixedTitleGood: "OTA \u56fa\u4ef6\u53cc\u5206\u533a\u56de\u6eda\u6d41\u7a0b",
  mixedBodyGood:
    "\u65b0\u56fa\u4ef6\u8fde\u7eed\u4e09\u6b21\u5065\u5eb7\u68c0\u67e5\u5931\u8d25\u65f6\u81ea\u52a8\u5207\u56de Slot A \u5e76\u4e0a\u62a5 rollback_triggered \u4e8b\u4ef6\u3002",
  mixedTitleNoise:
    "OTA \u56fa\u4ef6\u5065\u5eb7\u68c0\u67e5\u5931\u8d25\u6f14\u793a\u7b14\u8bb0",
  mixedBodyNoise:
    "\u5f69\u6392\u6f14\u793a\u4e86 OTA \u56fa\u4ef6\u5065\u5eb7\u68c0\u67e5\u5931\u8d25\u65f6\u7684\u8fdb\u5ea6\u6761\u52a8\u6548\u4e0e\u5931\u8d25\u56fe\u6807\u3002",
  // Negative Chinese query sharing real person name "Chen Lin"
  negDriverLicenseQuery:
    "\u9648\u6797\u7684\u673a\u52a8\u8f66\u9a7e\u7167\u4ec0\u4e48\u65f6\u5019\u5230\u671f\u5e74\u68c0",
  chenLin: "\u9648\u6797",
  catChar: "\u732b",
  teaChar: "\u8336",
  reportUp: "\u4e0a\u62a5",
  timeout: "\u8d85\u65f6",
  expire: "\u5230\u671f",
};

describe("tokenizeBm25f bilingual and code-identifier analyzer", () => {
  it("preserves case transitions before lowercasing and splits camelCase, acronyms, snake_case, paths, versions, and tickets", () => {
    expect(tokenizeBm25f("VaultKeyringManager")).toEqual(
      expect.arrayContaining([
        "vaultkeyringmanager",
        ...tokenizeBm25f("vault keyring manager"),
      ]),
    );
    expect(tokenizeBm25f("HTTPServer")).toEqual(
      expect.arrayContaining(["httpserver", "http", "server"]),
    );
    expect(tokenizeBm25f("gateway_auth_token")).toEqual(
      expect.arrayContaining(["gatewayauthtoken", "gateway", "auth", "token"]),
    );
    expect(tokenizeBm25f("apps/edge/src/ble_scanner.ts")).toEqual(
      expect.arrayContaining([
        "app",
        "edge",
        "src",
        "blescanner",
        "ble",
        "scanner",
        "ts",
      ]),
    );
    expect(tokenizeBm25f("v3.4.2")).toEqual(
      expect.arrayContaining(["v3.4.2", "3.4.2", "3", "4", "2"]),
    );

    // Compact and delimited ticket/PR IDs produce identical token sets.
    expect(new Set(tokenizeBm25f("LAB-504"))).toEqual(
      new Set(tokenizeBm25f("LAB504")),
    );
    expect(new Set(tokenizeBm25f("PR#731"))).toEqual(
      new Set(tokenizeBm25f("PR731")),
    );
    expect(new Set(tokenizeBm25f("PR #731"))).toEqual(
      new Set(tokenizeBm25f("PR731")),
    );
    expect(new Set(tokenizeBm25f("INC-209"))).toEqual(
      new Set(tokenizeBm25f("INC209")),
    );
  });

  it("keeps short alphanumeric codes like Q4 atomic without leaking bare single digits", () => {
    const q4Tokens = tokenizeBm25f("Q4");
    expect(q4Tokens).toContain("q4");
    expect(q4Tokens).not.toContain("4");
  });

  it("handles mixed Han/Latin, fullwidth NFKC, single-Han concepts, and preserves domain bigrams", () => {
    const catTokens = tokenizeBm25f(HAN.deskCatQuery);
    expect(catTokens).toContain(HAN.catChar);
    expect(catTokens).not.toContain("\u4ec0\u4e48");

    const teaTokens = tokenizeBm25f(HAN.teaQuery);
    expect(teaTokens).toContain(HAN.chenLin);
    expect(teaTokens).toContain(HAN.teaChar);

    const mixedTokens = tokenizeBm25f(HAN.mixedQuery);
    expect(mixedTokens).toContain("ota");
    expect(mixedTokens).toContain(HAN.reportUp);
    expect(mixedTokens).toContain("rollback");
    expect(mixedTokens).toContain("trigger");

    // Domain bigrams containing common characters remain intact.
    expect(tokenizeBm25f(`${HAN.timeout} ${HAN.expire}`)).toEqual(
      expect.arrayContaining([HAN.timeout, HAN.expire]),
    );
  });

  it("applies light English inflectional stemming while preserving short acronyms", () => {
    expect(tokenizeBm25f("migrating")).toEqual(tokenizeBm25f("migrated"));
    expect(tokenizeBm25f("migrating")).toEqual(tokenizeBm25f("migration"));
    expect(tokenizeBm25f("retrying")).toEqual(tokenizeBm25f("retried"));
    expect(tokenizeBm25f("retrying")).toEqual(tokenizeBm25f("retries"));
    expect(tokenizeBm25f("certificates")).toEqual(
      tokenizeBm25f("certification"),
    );
    expect(tokenizeBm25f("Redis TLS bus status")).toEqual([
      "redis",
      "tls",
      "bus",
      "status",
    ]);
  });
});

describe("searchBm25f fielded BM25F, union-top-2 abstention, and temporal ranking", () => {
  it("ranks concise fielded Wiki/ADR documents above verbose chat distractors", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "chatter",
        title: "Weekly Engineering Standup Chatter",
        heading: "Misc Updates",
        entities: ["Marcus Vance", "standup", "PostgreSQL"],
        text: "We discussed migrating dashboards, migrating Jira boards, migrating alert panels, and PostgreSQL WAL graphs in the admin UI. Everyone asked what we should decide about PostgreSQL dashboards and replication charts next sprint, plus lunch plans.",
      },
      {
        value: "adr",
        title: "ADR-014: PostgreSQL WAL Replication",
        heading: "Decision",
        entities: ["PostgreSQL", "WAL", "replication", "ADR-014"],
        text: "We migrated telemetry replicas to streaming WAL replication with a 4 GB keep-size floor so transient drops avoid full basebackup rebuilds.",
      },
      {
        value: "lunch",
        title: "Office Catering Menu",
        heading: "Tuesday",
        text: "Salads, noodles, and seasonal fruit.",
      },
    ];

    const results = searchBm25f(
      docs,
      "What did we decide about migrating PostgreSQL WAL replication?",
    );
    expect(results[0]?.value).toBe("adr");
  });

  it("matches single-Han concepts and balanced mixed Zh-En code identifiers accurately", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "cat",
        title: HAN.deskPetTitle,
        entities: [HAN.chenLin, "\u9ed1\u732b"],
        text: HAN.deskPetBody,
      },
      {
        value: "tea",
        title: HAN.teaTitle,
        entities: [HAN.chenLin, "\u4e4c\u9f99\u8336"],
        text: HAN.teaBody,
      },
      {
        value: "ota_noise",
        title: HAN.mixedTitleNoise,
        entities: ["OTA"],
        text: HAN.mixedBodyNoise,
      },
      {
        value: "ota_good",
        title: HAN.mixedTitleGood,
        entities: ["OTA", "rollback_triggered"],
        text: HAN.mixedBodyGood,
      },
    ];

    expect(searchBm25f(docs, HAN.deskCatQuery)[0]?.value).toBe("cat");
    expect(searchBm25f(docs, HAN.teaQuery)[0]?.value).toBe("tea");
    expect(searchBm25f(docs, HAN.mixedQuery)[0]?.value).toBe("ota_good");
  });

  it("retrieves code identifiers across camelCase, snake_case, and ticket delimiters", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "ledger",
        title: "SyncLedgerStore Compaction",
        heading: "Persistence Layer",
        entities: ["SyncLedgerStore"],
        text: "SyncLedgerStore appends mutation frames and triggers checkpoint compaction every 500 writes inside apps/edge/src/SyncLedgerStore.ts.",
      },
      {
        value: "inc209",
        title: "gateway_auth_token Incident INC-209",
        heading: "Root Cause",
        entities: ["gateway_auth_token", "INC-209"],
        text: "INC-209 struck when gateway_auth_token rotation overlapped a 30-second clock skew on field boxes.",
      },
      {
        value: "unrelated",
        title: "Office Printer Setup",
        text: "Replace toner cartridge on third floor.",
      },
    ];

    expect(
      searchBm25f(docs, "sync ledger store checkpoint compaction frequency")[0]
        ?.value,
    ).toBe("ledger");
    expect(
      searchBm25f(docs, "INC209 gateway auth token rotation clock skew")[0]
        ?.value,
    ).toBe("inc209");
  });

  it("preserves 2-hop queries via union-top-2 coverage even when each document alone is below threshold", () => {
    // 10+ docs so IDF reflects realistic corpus statistics.
    const filler: Bm25fDocument<string>[] = Array.from(
      { length: 12 },
      (_, idx) => ({
        value: `filler_${idx}`,
        title: `Facility Bulletin ${idx}`,
        text: `Standard lab maintenance procedure item ${idx} for building ventilation and lighting.`,
      }),
    );
    const docs: Bm25fDocument<string>[] = [
      ...filler,
      {
        value: "hop_a",
        title: "Nightly PostgreSQL Backup Schedule",
        entities: ["PostgreSQL", "backup", "02:30 UTC"],
        text: "Automated PostgreSQL snapshots run nightly at 02:30 UTC and verify restore checksums.",
      },
      {
        value: "hop_b",
        title: "Raw Telemetry Retention Policy",
        entities: ["telemetry", "retention", "parquet"],
        text: "Raw telemetry parquet shards stay in object storage for 180 days before hourly rollup compaction.",
      },
      {
        value: "hop_a_duplicate",
        title: "PostgreSQL Backup Cron Notes",
        entities: ["PostgreSQL", "backup"],
        text: "Reminder that nightly PostgreSQL snapshots trigger at 02:30 UTC.",
      },
    ];

    // Query splits evenly across hop_a and hop_b plus extra context words so
    // each document alone falls strictly below the 0.38 single-doc cutoff
    // while their union exceeds 0.65 (directly guarding Track C's 88c50966 bug).
    const query =
      "What exact nightly PostgreSQL backup schedule cadence and raw telemetry parquet retention lifecycle window apply?";
    const ungated = searchBm25f(docs, query, { minUnionCoverage: 0 });
    expect(ungated[0]!.coverage).toBeLessThan(0.38);
    expect(ungated[1]!.coverage).toBeLessThan(0.38);

    const results = searchBm25f(docs, query);
    const top3Ids = results.slice(0, 3).map((r) => r.value);
    expect(top3Ids).toContain("hop_a");
    expect(top3Ids).toContain("hop_b");
  });

  it("abstains on unanswerable English and Chinese negative queries sharing known entity names", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "priya",
        title: "Priya Nair Team Ownership",
        entities: ["Priya Nair", "Helios", "telemetry"],
        text: "Priya Nair leads the Helios telemetry backend team and owns token rotation operations.",
      },
      {
        value: "elena",
        title: "Q4 EMC Certification Budget",
        entities: ["Elena Rostova", "Helios Edge", "Q4", "EMC"],
        text: "Elena Rostova approved 185,000 USD for Q4 pilot tooling and EMC certification testing.",
      },
      {
        value: "chen",
        title: HAN.deskPetTitle,
        entities: [HAN.chenLin, "\u9ed1\u732b"],
        text: HAN.deskPetBody,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        value: `doc_${idx}`,
        title: `Helios Edge Module ${idx}`,
        entities: ["Helios", "Edge"],
        text: `Helios Edge firmware note ${idx} about sensor calibration and queue metrics.`,
      })),
    ];

    expect(
      searchBm25f(docs, "What is Priya Nair's passport expiration date?"),
    ).toEqual([]);
    expect(
      searchBm25f(docs, "When is the Rust rewrite milestone for Helios Edge?"),
    ).toEqual([]);
    expect(
      searchBm25f(
        docs,
        "What stock option strike price did Elena Rostova approve for Q4 hires?",
      ),
    ).toEqual([]);
    expect(searchBm25f(docs, HAN.negDriverLicenseQuery)).toEqual([]);

    // Callers can explicitly opt out of abstention when pure OR-recall is needed.
    const ungated = searchBm25f(
      docs,
      "What is Priya Nair's passport expiration date?",
      { minUnionCoverage: 0 },
    );
    expect(ungated[0]?.value).toBe("priya");
  });

  it("supports alternates without diluting primary query coverage", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "thermal",
        title: "Thermal Duty-Cycle Protection",
        entities: ["thermal", "throttling", "78C"],
        text: "When board temperature crosses 78C, controller throttles neural inference frame rate.",
      },
      {
        value: "pad",
        title: "Hardware Enclosure Thermal Pad Spec",
        entities: ["thermal pad", "silicone"],
        text: "Use 1.5mm silicone thermal pad between the SoC heat spreader and aluminum chassis lid.",
      },
    ];

    const results = searchBm25f(
      docs,
      "board temperature throttling protection",
      {
        alternates: ["heat spreader silicone pad 78C duty cycling"],
      },
    );
    expect(results.map((r) => r.value)).toEqual(["thermal", "pad"]);
  });

  it("ranks temporal updates using continuous asOf decay and suppresses future-dated documents", () => {
    const docs: Bm25fDocument<string>[] = [
      {
        value: "old_pg15",
        title: "Staging Database Port and Engine Config",
        entities: ["staging database", "PostgreSQL 15", "5432"],
        date: "2026-02-10",
        text: "Staging database runs PostgreSQL 15 on staging database port 5432 in ap-east-1.",
      },
      {
        value: "new_pg17",
        title: "Staging Database Upgrade to PG17",
        entities: ["staging database", "PostgreSQL 17", "5433"],
        date: "2026-10-29",
        text: "Completed cutover of staging database to PostgreSQL 17 listening on port 5433.",
      },
    ];

    // Current asOf (> 60 days after old_pg15) prefers the newer superseding fact.
    expect(
      searchBm25f(
        docs,
        "What port and PostgreSQL version does the staging database use?",
        { asOf: "2026-11-20" },
      )[0]?.value,
    ).toBe("new_pg17");

    // Historical asOf suppresses the future upgrade document dated after 2026-03-31.
    expect(
      searchBm25f(
        docs,
        "What port and PostgreSQL version does the staging database use?",
        { asOf: "2026-03-31" },
      )[0]?.value,
    ).toBe("old_pg15");
  });

  it("is strictly deterministic and never reads wall-clock time or Math.random", async () => {
    const dateNowSpy = vi.spyOn(Date, "now");
    const randomSpy = vi.spyOn(Math, "random");

    const docs: Bm25fDocument<string>[] = [
      {
        value: "d1",
        title: "BLE Pairing Retry Policy",
        date: "2026-09-01",
        text: "BLE pairing retries with exponential backoff up to 3 attempts.",
      },
      {
        value: "d2",
        title: "BLE Pairing Retry Policy",
        date: "2026-10-01",
        text: "BLE pairing retries with exponential backoff up to 3 attempts.",
      },
    ];

    const first = searchBm25f(docs, "BLE pairing retry backoff");
    const second = searchBm25f(docs, "BLE pairing retry backoff");
    expect(first).toEqual(second);
    // Deterministic tie-breaking preserves original document index when scores tie.
    expect(first.map((r) => r.value)).toEqual(["d1", "d2"]);
    expect(dateNowSpy).not.toHaveBeenCalled();
    expect(randomSpy).not.toHaveBeenCalled();

    // Static determinism guard on production source files.
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ["../../src/bm25f.ts", "../../src/bm25f-tokenizer.ts"]) {
      const source = await fs.readFile(path.resolve(testDir, rel), "utf8");
      expect(source).not.toMatch(/\bDate\s*\.\s*now\s*\(/u);
      expect(source).not.toMatch(/\bnew\s+Date\s*\(\s*\)/u);
      expect(source).not.toMatch(/\bperformance\s*\.\s*now\s*\(/u);
      expect(source).not.toMatch(/\bMath\s*\.\s*random\s*\(/u);
    }
  });

  it("gracefully degrades on plain-text documents and handles empty, punctuation, stopword, and long queries", () => {
    const plainDocs = [
      { value: "a", text: "apple apple banana" },
      { value: "b", text: "banana carrot" },
      { value: "c", text: "carrot" },
    ];
    const hit = searchBm25f(plainDocs, "apple");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.value).toBe("a");
    expect(hit[0]?.coverage).toBeCloseTo(1, 6);

    for (const edgeQuery of ["", "   ", "?!@#$%^&*()", "\uD83D\uDE80"]) {
      expect(searchBm25f(plainDocs, edgeQuery)).toEqual([]);
    }
    expect(searchBm25f([], "apple")).toEqual([]);
    expect(searchBm25f([{ value: "empty", text: "" }], "apple")).toEqual([]);
    expect(searchBm25f(plainDocs, "apple", { limit: 0 })).toEqual([]);

    // Stopword-only non-empty query falls back cleanly without throwing.
    const stopDocs = [{ value: "s", text: "to be or not to be" }];
    expect(searchBm25f(stopDocs, "to be")).toHaveLength(1);

    // Very long repeated query stays bounded and deterministic.
    const longQuery = "apple banana ".repeat(200);
    const longRes = searchBm25f(plainDocs, longQuery, { limit: 2 });
    expect(longRes).toHaveLength(2);
    expect(longRes[0]?.value).toBe("a");
  });

  it("keeps legacy searchBm25 and tokenizeSearchText APIs 100% backward compatible", () => {
    expect(tokenizeSearchText("SyncLedgerStore")).toEqual(["syncledgerstore"]);
    const legacy = searchBm25(
      [
        { value: "a", text: "apple apple banana" },
        { value: "b", text: "banana carrot" },
      ],
      "apple",
    );
    expect(legacy).toHaveLength(1);
    expect(legacy[0]?.value).toBe("a");
    expect(legacy[0]?.coverage).toBe(1);
  });
});

describe("searchRawSources BM25F fallback integration", () => {
  const identity = {
    agent_id: "agent_1",
    agent_actor_id: "actor_1",
    tenant_id: "tenant_1",
    user_artifact_owner_actor_id: "human_1",
  };

  function makeSource(
    id: string,
    title: string,
    date: string,
    content: string,
  ): { source: RawSource; content: string } {
    return {
      source: {
        schemaVersion: 1,
        id,
        identity,
        anchorPath: `memory-state/raw/${id}.md`,
        anchorHash: contentHash(id),
        contentHash: contentHash(content),
        title,
        sourceUri: `teamhub://documents/${id}`,
        date,
        sourceKind: "document",
        originKind: "my_pages",
      },
      content,
    };
  }

  it("applies BM25F field weights, identifier splitting, as_of recency, and negative abstention in raw fallback", async () => {
    const entries = [
      makeSource(
        "a".repeat(64),
        "Staging Database Port Config",
        "2026-02-10",
        "# Staging Database Port Config\n\n## Initial\n\nStaging database runs PostgreSQL 15 on port 5432.",
      ),
      makeSource(
        "b".repeat(64),
        "Staging Database Upgrade to PG17",
        "2026-10-29",
        "# Staging Database Upgrade\n\n## Cutover\n\nUpgraded staging database to PostgreSQL 17 on port 5433.",
      ),
      makeSource(
        "c".repeat(64),
        "SyncLedgerStore Compaction",
        "2026-10-03",
        "# SyncLedgerStore\n\n## Persistence\n\nSyncLedgerStore compacts checkpoints every 500 writes.",
      ),
    ];
    const provider = {
      search: async () => [],
      resolveRawSources: async () => entries.map((e) => e.source),
      readRawSource: async (_id: unknown, raw: RawSource) =>
        entries.find((e) => e.source.id === raw.id)?.content,
    };

    // Identifier lookup via spaced words finds camelCase SyncLedgerStore.
    const identRes = await searchRawSources(
      "unused",
      { ...identity, query: "sync ledger store checkpoint compaction" },
      provider,
    );
    expect(identRes.matches[0]?.source.id).toBe("c".repeat(64));

    // Temporal as_of selects PG17 for November and PG15 for March.
    const novRes = await searchRawSources(
      "unused",
      {
        ...identity,
        query: "staging database PostgreSQL port",
        as_of: "2026-11-20",
      },
      provider,
    );
    expect(novRes.matches[0]?.source.id).toBe("b".repeat(64));

    const marRes = await searchRawSources(
      "unused",
      {
        ...identity,
        query: "staging database PostgreSQL port",
        as_of: "2026-03-31",
      },
      provider,
    );
    expect(marRes.matches[0]?.source.id).toBe("a".repeat(64));

    // Unanswerable negative query abstains cleanly instead of returning noise.
    const negRes = await searchRawSources(
      "unused",
      {
        ...identity,
        query:
          "What Kubernetes Helm chart values configure Kafka brokers for staging?",
      },
      provider,
    );
    expect(negRes.matches).toEqual([]);
  });
});
