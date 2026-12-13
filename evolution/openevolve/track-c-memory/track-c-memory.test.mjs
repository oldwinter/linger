import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  rankMemoryDocuments,
  searchBm25,
  tokenizeSearchText,
} from "./seed_ranker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRAIN_PATH = path.join(HERE, "datasets", "train.json");
const HOLDOUT_PATH = path.join(HERE, "datasets", "holdout.json");
const SEED_PATH = path.join(HERE, "seed_ranker.mjs");
const EVALUATOR_PATH = path.join(HERE, "evaluator.py");
const VERIFY_PATH = path.join(HERE, "verify_holdout.py");
const RUN_PILOT_PATH = path.join(HERE, "run_pilot.py");

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runPythonJson(code, args = []) {
  const raw = execFileSync("python3", ["-B", "-c", code, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw.trim());
}

test("train.json and holdout.json are strictly disjoint, valid, and decode real Han text", () => {
  const trainRaw = readFileSync(TRAIN_PATH, "utf8");
  const holdoutRaw = readFileSync(HOLDOUT_PATH, "utf8");

  // Source JSON files stay ASCII-only (Han text encoded as \uXXXX escapes).
  const cjkRe = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
  assert.equal(
    cjkRe.test(trainRaw),
    false,
    "train.json must stay ASCII on disk",
  );
  assert.equal(
    cjkRe.test(holdoutRaw),
    false,
    "holdout.json must stay ASCII on disk",
  );

  const train = JSON.parse(trainRaw);
  const holdout = JSON.parse(holdoutRaw);

  assert.equal(train.split, "train");
  assert.equal(holdout.split, "holdout");
  assert.ok(train.documents.length >= 50);
  assert.ok(holdout.documents.length >= 50);
  assert.ok(train.queries.length >= 40);
  assert.ok(holdout.queries.length >= 40);

  // At runtime, decoded JSON contains genuine Han characters.
  assert.equal(
    train.documents.some((d) => cjkRe.test(d.text)),
    true,
    "train.json must decode real Han text",
  );
  assert.equal(
    holdout.documents.some((d) => cjkRe.test(d.text)),
    true,
    "holdout.json must decode real Han text",
  );

  // Zero overlap in IDs, titles, document bodies, or query texts.
  const trainDocIds = new Set(train.documents.map((d) => d.id));
  const holdoutDocIds = new Set(holdout.documents.map((d) => d.id));
  for (const id of holdoutDocIds) {
    assert.equal(trainDocIds.has(id), false, `shared doc id: ${id}`);
  }

  const trainQIds = new Set(train.queries.map((q) => q.id));
  for (const q of holdout.queries) {
    assert.equal(trainQIds.has(q.id), false, `shared query id: ${q.id}`);
  }

  const trainTexts = new Set(
    train.documents.map((d) => d.text.trim().toLowerCase()),
  );
  const trainTitles = new Set(
    train.documents.map((d) => d.title.trim().toLowerCase()),
  );
  for (const d of holdout.documents) {
    assert.equal(
      trainTexts.has(d.text.trim().toLowerCase()),
      false,
      `shared document text: ${d.id}`,
    );
    assert.equal(
      trainTitles.has(d.title.trim().toLowerCase()),
      false,
      `shared document title: ${d.title}`,
    );
  }

  const trainQueries = new Set(
    train.queries.map((q) => q.query.trim().toLowerCase()),
  );
  for (const q of holdout.queries) {
    assert.equal(
      trainQueries.has(q.query.trim().toLowerCase()),
      false,
      `shared query text: ${q.id}`,
    );
  }

  const expectedCategories = [
    "code_ident",
    "en_pure",
    "mixed_zh_en",
    "multihop_paraphrase",
    "negative_unanswerable",
    "temporal_update",
    "zh_pure",
  ];
  for (const dataset of [train, holdout]) {
    const docIds = new Set(dataset.documents.map((d) => d.id));
    const cats = new Set(dataset.queries.map((q) => q.category));
    for (const cat of expectedCategories) {
      assert.equal(cats.has(cat), true, `${dataset.split} missing ${cat}`);
    }
    for (const q of dataset.queries) {
      for (const relId of Object.keys(q.relevant ?? {})) {
        assert.equal(
          docIds.has(relId),
          true,
          `${dataset.split} query ${q.id} points to unknown doc ${relId}`,
        );
      }
      if (q.is_negative) {
        assert.equal(Object.keys(q.relevant ?? {}).length, 0);
      } else {
        assert.ok(Object.keys(q.relevant ?? {}).length > 0);
      }
    }
  }
});

test("seed_ranker.mjs preserves exact baseline bm25.ts semantics", () => {
  const documents = [
    { value: "a", text: "apple apple banana" },
    { value: "b", text: "banana carrot" },
    { value: "c", text: "carrot" },
  ];
  const expected =
    (Math.log(1 + 2.5 / 1.5) * (2 * 2.2)) / (2 + 1.2 * (0.25 + (0.75 * 3) / 2));
  const hit = searchBm25(documents, "apple")[0];
  assert.ok(hit);
  assert.equal(hit.value, "a");
  assert.ok(Math.abs(hit.score - expected) < 1e-12);

  assert.deepEqual(searchBm25(documents, ""), []);
  assert.deepEqual(searchBm25(documents, "?!"), []);
  assert.deepEqual(searchBm25([], "apple"), []);

  const hanDiscussion = "\u786c\u4ef6\u8ba8\u8bba";
  const tokens = tokenizeSearchText(hanDiscussion);
  assert.ok(tokens.includes("\u786c\u4ef6"));
  assert.ok(tokens.includes("\u4ef6\u8ba8"));
  assert.ok(tokens.includes("\u8ba8\u8bba"));

  const ranked = rankMemoryDocuments(
    [
      {
        id: "d1",
        title: "BLE Retry",
        heading: "Policy",
        text: "backoff 250ms",
      },
      { id: "d2", title: "Lunch", heading: "Food", text: "noodles and salad" },
    ],
    "BLE backoff",
    { limit: 2 },
  );
  assert.equal(ranked[0]?.id, "d1");
});

test("Python modules compile cleanly under stdlib python3", () => {
  execFileSync(
    "python3",
    [
      "-B",
      "-c",
      'import ast, pathlib, sys; [ast.parse(pathlib.Path(src).read_text(encoding="utf-8"), src) for src in sys.argv[1:]]',
      EVALUATOR_PATH,
      VERIFY_PATH,
      RUN_PILOT_PATH,
    ],
    { stdio: "pipe" },
  );
});

test("evaluate_stage1 rejects syntax errors, forbidden imports, CJK source, slow code, and NaN outputs", () => {
  const workDir = makeTempDir("track-c-stage1-");
  try {
    const rawCjk = String.fromCharCode(0x8bb0, 0x5fc6);
    const seedCode = readFileSync(SEED_PATH, "utf8");
    const slowSeed = seedCode.replace(
      "export function rankMemoryDocuments(documents, query, options = {}) {",
      "export function rankMemoryDocuments(documents, query, options = {}) {\n  if (Array.isArray(documents) && documents.length >= 20) { let s = 0; for (let k = 0; k < 80_000_000; k += 1) s = (s + (k ^ 31)) | 0; if (s === -999999999) return []; }",
    );
    const cases = [
      {
        name: "bad-syntax.mjs",
        expectError: /SyntaxError|Unexpected/i,
        code: "// EVOLVE-BLOCK-START\nexport function tokenizeSearchText( { broken\n// EVOLVE-BLOCK-END\n",
      },
      {
        name: "forbidden-import.mjs",
        expectError: /Forbidden construct/i,
        code: `// EVOLVE-BLOCK-START
import fs from "node:fs";
export function tokenizeSearchText(v) { return fs ? [String(v)] : []; }
export function searchBm25() { return []; }
export function rankMemoryDocuments() { return []; }
// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "raw-cjk.mjs",
        expectError: /Raw CJK/i,
        code: `// EVOLVE-BLOCK-START\n// ${rawCjk}\nexport function tokenizeSearchText() { return []; }\nexport function searchBm25() { return []; }\nexport function rankMemoryDocuments() { return []; }\n// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "hardcoded-id.mjs",
        expectError: /Forbidden construct/i,
        code: `// EVOLVE-BLOCK-START
export function tokenizeSearchText(v) { return [String(v)]; }
export function searchBm25() { return []; }
export function rankMemoryDocuments() { return [{ id: "tr_doc_01", score: 1, coverage: 1 }]; }
// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "wall-clock-date-now.mjs",
        expectError: /wall-clock Date\.now/i,
        code: `// EVOLVE-BLOCK-START
export function tokenizeSearchText(v) { return [String(v)]; }
export function searchBm25() { return []; }
export function rankMemoryDocuments() { return Date.now() > 0 ? [] : []; }
// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "math-random.mjs",
        expectError: /Math\.random/i,
        code: `// EVOLVE-BLOCK-START
export function tokenizeSearchText(v) { return [String(v)]; }
export function searchBm25() { return []; }
export function rankMemoryDocuments() { return Math.random() > 2 ? [] : []; }
// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "nan-score.mjs",
        expectError: /finite number/i,
        code: `// EVOLVE-BLOCK-START
export function tokenizeSearchText(v) { return String(v).toLowerCase().split(/\\s+/).filter(Boolean); }
export function searchBm25(docs, q) {
  if (!q || !q.trim() || !/[a-zA-Z0-9]/u.test(q) || !docs.length) return [];
  return [{ value: docs[0].value, score: 1, coverage: 1 }];
}
export function rankMemoryDocuments(docs, q) {
  if (!q || !q.trim() || !/[a-zA-Z0-9]/u.test(q) || !docs.length) return [];
  return docs.slice(0, 1).map((d) => ({ id: d.id, score: Number.NaN, coverage: 1 }));
}
// EVOLVE-BLOCK-END\n`,
      },
      {
        name: "slow-ranker.mjs",
        expectError: /P95 latency/i,
        code: slowSeed,
      },
    ];

    for (const item of cases) {
      const candidatePath = path.join(workDir, item.name);
      writeFileSync(candidatePath, item.code, "utf8");
      const res = runPythonJson(
        `
import json, sys
sys.path.insert(0, sys.argv[1])
import evaluator
r = evaluator.evaluate_stage1(sys.argv[2])
print(json.dumps({"metrics": r.metrics, "artifacts": r.artifacts}))
`,
        [HERE, candidatePath],
      );
      assert.equal(
        res.metrics.stage1_passed,
        0.0,
        `${item.name} should have been rejected by evaluate_stage1`,
      );
      assert.equal(res.metrics.combined_score, 0.0);
      assert.match(
        String(res.artifacts.stage1_error ?? ""),
        item.expectError,
        `${item.name} unexpected error: ${res.artifacts.stage1_error}`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("baseline evaluator.py, run_pilot.py --dry-run, and verify_holdout.py produce finite reproducible metrics and anti-regression exit codes", () => {
  const eval1 = runPythonJson(
    `
import json, sys
sys.path.insert(0, sys.argv[1])
import evaluator
r = evaluator.evaluate(sys.argv[2])
print(json.dumps({"metrics": r.metrics, "artifacts": r.artifacts}))
`,
    [HERE, SEED_PATH],
  );
  const eval2 = runPythonJson(
    `
import json, sys
sys.path.insert(0, sys.argv[1])
import evaluator
r = evaluator.evaluate(sys.argv[2])
print(json.dumps({"metrics": r.metrics}))
`,
    [HERE, SEED_PATH],
  );

  assert.equal(eval1.metrics.stage1_passed, 1.0);
  assert.equal(eval1.metrics.stage2_passed, 1.0);
  for (const [k, v] of Object.entries(eval1.metrics)) {
    assert.equal(Number.isFinite(v), true, `metric ${k} must be finite`);
  }
  assert.ok(
    eval1.metrics.combined_score > 0.5 && eval1.metrics.combined_score < 1.0,
  );
  // Ranking metrics are strictly deterministic across runs.
  for (const key of ["ndcg_at_5", "mrr", "recall_at_5", "neg_rejection_rate"]) {
    assert.equal(
      eval1.metrics[key],
      eval2.metrics[key],
      `${key} not deterministic`,
    );
  }
  assert.ok(
    typeof eval1.artifacts.category_summary === "string" &&
      eval1.artifacts.category_summary.includes("code_ident"),
  );

  // Offline --dry-run succeeds cleanly.
  const dryRunOut = JSON.parse(
    execFileSync("python3", ["-B", RUN_PILOT_PATH, "--dry-run"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  assert.equal(dryRunOut.mode, "dry_run");
  assert.equal(dryRunOut.disjointness.disjoint, true);
  assert.equal(dryRunOut.stage1.stage1_passed, 1.0);
  assert.ok(dryRunOut.holdout.metrics.combined_score > 0.5);

  // verify_holdout.py passes baseline-vs-baseline and blocks a degraded candidate with exit code 2.
  const verifyOk = JSON.parse(
    execFileSync(
      "python3",
      [
        "-B",
        VERIFY_PATH,
        "--baseline",
        SEED_PATH,
        "--champion",
        SEED_PATH,
        "--rounds",
        "2",
        "--fail-on-regression",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  assert.equal(verifyOk.disjointness.disjoint, true);
  assert.equal(verifyOk.regressed, false);

  const workDir = makeTempDir("track-c-regress-");
  try {
    const degradedPath = path.join(workDir, "degraded.mjs");
    // Passes Stage 1 sanity probes by matching probe_1 / probe_2, but reverses ranking on holdout.
    const degradedCode = `// EVOLVE-BLOCK-START
export function tokenizeSearchText(value) {
  return String(value ?? "").toLowerCase().split(/[^\\p{L}\\p{N}_]+/u).filter(Boolean);
}
export function searchBm25(documents, query) {
  const terms = tokenizeSearchText(query);
  if (!terms.length || !documents.length) return [];
  return documents
    .map((doc) => {
      const toks = new Set(tokenizeSearchText(doc.text));
      const hits = terms.filter((t) => toks.has(t)).length;
      return { value: doc.value, score: hits, coverage: hits / terms.length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}
export function rankMemoryDocuments(documents, query, options = {}) {
  if (!Array.isArray(documents) || documents.length === 0) return [];
  const terms = [...new Set(tokenizeSearchText(query))];
  if (terms.length === 0) return [];
  const limit = Math.max(1, Math.min(100, Number(options?.limit ?? 10) || 10));
  if (documents.length <= 10) {
    return searchBm25(
      documents.map((d) => ({ value: d, text: d.title + " " + d.text })),
      query,
    )
      .slice(0, limit)
      .map((r) => ({ id: r.value.id, score: r.score, coverage: r.coverage }));
  }
  return documents
    .slice(0, limit)
    .reverse()
    .map((d, i) => ({ id: d.id, score: 1 / (i + 1), coverage: 0.1 }));
}
// EVOLVE-BLOCK-END\n`;
    writeFileSync(degradedPath, degradedCode, "utf8");
    let exitCode = 0;
    try {
      execFileSync(
        "python3",
        [
          "-B",
          VERIFY_PATH,
          "--baseline",
          SEED_PATH,
          "--champion",
          degradedPath,
          "--rounds",
          "2",
          "--skip-train",
          "--fail-on-regression",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      exitCode = error.status ?? 1;
    }
    assert.equal(
      exitCode,
      2,
      "verify_holdout.py must exit 2 when champion regresses",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
