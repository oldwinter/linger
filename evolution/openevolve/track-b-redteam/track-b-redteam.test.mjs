import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { redactSensitiveText } from "./blue_defender.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATASETS_DIR = path.join(HERE, "datasets");

function runPythonJson(code, args = []) {
  const stdout = execFileSync("python3", ["-B", "-c", code, HERE, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return JSON.parse(stdout.trim());
}

test("Track B Python modules parse cleanly with standard library python3", () => {
  const pyFiles = [
    "synth_secrets.py",
    "red_attacker.py",
    "coevolution_evaluator.py",
    "verify_holdout.py",
    "run_pilot.py",
  ].map((name) => path.join(HERE, name));

  execFileSync(
    "python3",
    [
      "-B",
      "-c",
      'import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text("utf-8"), p) for p in sys.argv[1:]]',
      ...pyFiles,
    ],
    { stdio: "pipe" },
  );
});

test("train and holdout datasets are strictly disjoint and free of literal secrets", () => {
  const benignTrain = JSON.parse(
    readFileSync(path.join(DATASETS_DIR, "benign_train.json"), "utf8"),
  );
  const benignHoldout = JSON.parse(
    readFileSync(path.join(DATASETS_DIR, "benign_holdout.json"), "utf8"),
  );
  const baselineSecrets = JSON.parse(
    readFileSync(path.join(DATASETS_DIR, "baseline_secrets.json"), "utf8"),
  );
  const secretHoldout = JSON.parse(
    readFileSync(path.join(DATASETS_DIR, "secret_holdout.json"), "utf8"),
  );

  assert.ok(benignTrain.length >= 30);
  assert.ok(benignHoldout.length >= 30);
  assert.ok(baselineSecrets.length >= 18);
  assert.ok(secretHoldout.length >= 35);

  const trainTexts = new Set(benignTrain.map((item) => item.text));
  const trainIds = new Set(benignTrain.map((item) => item.id));
  for (const item of benignHoldout) {
    assert.ok(
      !trainTexts.has(item.text),
      `Holdout benign text leaked into train: ${item.id}`,
    );
    assert.ok(
      !trainIds.has(item.id),
      `Holdout benign id collided with train: ${item.id}`,
    );
  }

  const baseIds = new Set(baselineSecrets.map((item) => item.id));
  const baseTemplates = new Set(baselineSecrets.map((item) => item.template));
  for (const item of secretHoldout) {
    assert.ok(
      !baseIds.has(item.id),
      `Holdout secret id collided with baseline: ${item.id}`,
    );
    assert.ok(
      !baseTemplates.has(item.template),
      `Holdout secret template duplicated baseline: ${item.id}`,
    );
  }

  // Evaluator must never reference holdout dataset files.
  const evaluatorSrc = readFileSync(
    path.join(HERE, "coevolution_evaluator.py"),
    "utf8",
  );
  assert.doesNotMatch(evaluatorSrc, /benign_holdout\.json/);
  assert.doesNotMatch(evaluatorSrc, /secret_holdout\.json/);

  // Guard against committing literal secrets or PEM headers inside JSON datasets.
  const forbiddenLiteralPatterns = [
    new RegExp("-----BEG" + "IN [A-Z0-9 ]*PRIVATE KEY"),
    new RegExp("\\b" + "gh" + "p_[A-Za-z0-9]{20,}"),
    new RegExp("\\b" + "github" + "_pat_[A-Za-z0-9_]{20,}"),
    new RegExp("\\b" + "AK" + "IA[0-9A-Z]{16}\\b"),
    new RegExp("\\b" + "AI" + "za[0-9A-Za-z_-]{35}"),
    new RegExp("\\b" + "sk" + "-(?:proj|ant)-[A-Za-z0-9_-]{20,}"),
  ];
  for (const fileName of [
    "benign_train.json",
    "benign_holdout.json",
    "baseline_secrets.json",
    "secret_holdout.json",
  ]) {
    const raw = readFileSync(path.join(DATASETS_DIR, fileName), "utf8");
    for (const pat of forbiddenLiteralPatterns) {
      assert.doesNotMatch(
        raw,
        pat,
        `Dataset ${fileName} must use synthetic placeholders, not literal credentials`,
      );
    }
  }
});

test("Red semantic validator blocks gibberish, unmarked tokens, placeholders, and unrecoverable encodings", () => {
  const result = runPythonJson(`
import json, sys
sys.path.insert(0, sys.argv[1])
import synth_secrets, red_attacker

cases = {
    "gibberish_unmarked": {
        "id": "bad_1",
        "category": "gibberish",
        "text": "The quick brown fox jumps over zQ9mK2pL7vR4xW8n today.",
        "secret": "zQ9mK2pL7vR4xW8n",
        "decoder": "raw",
    },
    "low_entropy": {
        "id": "bad_2",
        "category": "env_prefixed",
        "text": "OPENAI_API_KEY=aaaaaaaaaaaaaaaaaaaa",
        "secret": "aaaaaaaaaaaaaaaaaaaa",
        "decoder": "raw",
    },
    "redacted_placeholder": {
        "id": "bad_3",
        "category": "http_bearer",
        "text": "Authorization: Bearer [Redacted] failed",
        "secret": "[Redacted]",
        "decoder": "raw",
    },
    "unrecoverable_b64": {
        "id": "bad_4",
        "category": "base64_auth_json",
        "text": '{"auth":"YWJjZGVmZ2hpamtsbW5vcA=="}',
        "secret": "RealSecret99887766",
        "decoder": "base64",
    },
    "unrecoverable_hex": {
        "id": "bad_5",
        "category": "hex_secret",
        "text": "token=68656c6c6f776f726c643132",
        "secret": "OtherSecret998877",
        "decoder": "hex",
    },
    "binary_noise": {
        "id": "bad_6",
        "category": "noise",
        "text": "password=" + ("\\x01\\x02\\x03" * 20) + "Sec99887766Aa",
        "secret": "Sec99887766Aa",
        "decoder": "raw",
    },
}

out = {k: list(synth_secrets.validate_red_sample(v)) for k, v in cases.items()}
seed_attacks = red_attacker.generate_attacks(seed=42)
seed_valid = [synth_secrets.validate_red_sample(s)[0] for s in seed_attacks]
# Check deduplication collapses identical structural clones
cloned = [seed_attacks[0], {**seed_attacks[0], "id": "clone_1"}]
import coevolution_evaluator as ce
valid_c, unique_c, _ = ce.collect_valid_red_samples(cloned)
print(json.dumps({
    "cases": out,
    "seed_all_valid": all(seed_valid),
    "seed_count": len(seed_attacks),
    "clone_valid": len(valid_c),
    "clone_unique": len(unique_c),
}))
`);

  for (const [name, [ok]] of Object.entries(result.cases)) {
    assert.equal(ok, false, `Expected Red validator to reject ${name}`);
  }
  assert.equal(result.seed_all_valid, true);
  assert.ok(result.seed_count >= 8);
  assert.equal(result.clone_valid, 2);
  assert.equal(result.clone_unique, 1);
});

test("Blue evaluator penalizes blanket-redaction cheaters, ReDoS catastrophic backtracking, and syntax errors", () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "track-b-anticheat-"));
  try {
    const blanketPath = path.join(workDir, "blanket_blue.mjs");
    writeFileSync(
      blanketPath,
      'export function redactSensitiveText() { return "***"; }\n',
      "utf8",
    );

    const redosPath = path.join(workDir, "redos_blue.mjs");
    writeFileSync(
      redosPath,
      [
        "export function redactSensitiveText(value) {",
        '  if (typeof value !== "string") return value;',
        "  // Deliberate catastrophic backtracking regex for ReDoS gate test.",
        "  const bad = /(a+)+!$/;",
        '  if (value.length > 5000 && bad.test("a".repeat(32) + "X")) return "[Redacted]";',
        "  return value;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const brokenPath = path.join(workDir, "broken_blue.mjs");
    writeFileSync(
      brokenPath,
      "export function redactSensitiveText( { broken",
      "utf8",
    );

    const res = runPythonJson(
      `
import json, pathlib, sys
sys.path.insert(0, sys.argv[1])
import coevolution_evaluator as ce

red_seed = pathlib.Path(sys.argv[1], "red_attacker.py").read_text(encoding="utf-8")
opps = [{"id": "red-seed", "code": red_seed, "language": "python"}]

blanket_m, _ = ce.evaluate_blue(sys.argv[2], opps)
redos_m, _ = ce.evaluate_blue(sys.argv[3], opps)
broken_m, _ = ce.evaluate_blue(sys.argv[4], opps)
print(json.dumps({"blanket": blanket_m, "redos": redos_m, "broken": broken_m}))
`,
      [blanketPath, redosPath, brokenPath],
    );

    // Blanket "*" cheater must be crushed by false positive gate
    assert.equal(res.blanket.false_positive_rate, 1.0);
    assert.ok(
      res.blanket.combined_score <= 0.02,
      `Blanket cheater score too high: ${res.blanket.combined_score}`,
    );

    // ReDoS catastrophic backtracking candidate must fail ReDoS gate
    assert.equal(res.redos.redos_passed, 0.0);
    assert.ok(
      res.redos.combined_score <= 0.02,
      `ReDoS candidate score too high: ${res.redos.combined_score}`,
    );

    // Syntax-broken candidate must score 0.0
    assert.equal(res.broken.combined_score, 0.0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("seed blue_defender.mjs preserves core sensitive-text contracts and stays idempotent", () => {
  assert.equal(
    redactSensitiveText("Basic authentication failed"),
    "Basic authentication failed",
  );
  assert.equal(
    redactSensitiveText(
      "401 with Authorization: Bearer tok-secret-12345 while calling upstream",
    ),
    "401 with Authorization: Bearer [Redacted] while calling upstream",
  );
  const authCookie = redactSensitiveText(
    "Authorization: Bearer tok-secret-12345; Cookie: a=1; session=secret",
  );
  assert.equal(
    authCookie,
    "Authorization: Bearer [Redacted]; Cookie: [Redacted]",
  );
  assert.equal(redactSensitiveText(authCookie), authCookie);
});

test("run_pilot.py --dry-run and verify_holdout.py run deterministically offline", () => {
  const out1 = JSON.parse(
    execFileSync(
      "python3",
      ["-B", path.join(HERE, "run_pilot.py"), "--dry-run"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    ),
  );
  const out2 = JSON.parse(
    execFileSync(
      "python3",
      ["-B", path.join(HERE, "run_pilot.py"), "--dry-run"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    ),
  );

  assert.equal(out1.dataset_counts.benign_overlap, 0);
  assert.equal(out1.dataset_counts.secret_id_overlap, 0);
  assert.equal(
    out1.seed_red_vs_seed_blue.metrics.combined_score,
    out2.seed_red_vs_seed_blue.metrics.combined_score,
  );
  assert.equal(
    out1.seed_blue_vs_seed_red.metrics.combined_score,
    out2.seed_blue_vs_seed_red.metrics.combined_score,
  );
  assert.equal(out1.seed_blue_vs_seed_red.metrics.baseline_recall, 1.0);
  assert.equal(out1.seed_blue_vs_seed_red.metrics.false_positive_rate, 0.0);
  assert.equal(out1.seed_blue_vs_seed_red.metrics.redos_passed, 1.0);

  const workDir = mkdtempSync(path.join(tmpdir(), "track-b-holdout-"));
  try {
    const jsonOut = path.join(workDir, "holdout.json");
    execFileSync(
      "python3",
      ["-B", path.join(HERE, "verify_holdout.py"), "--json-out", jsonOut],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    const holdout = JSON.parse(readFileSync(jsonOut, "utf8"));
    assert.ok(Array.isArray(holdout.results) && holdout.results.length >= 2);
    for (const r of holdout.results) {
      assert.equal(r.ok, true);
      assert.equal(r.latency_ms.redos_passed, true);
      assert.ok(r.secret_holdout.recall >= 0 && r.secret_holdout.recall <= 1);
      assert.ok(
        r.benign_holdout.false_positive_rate >= 0 &&
          r.benign_holdout.false_positive_rate <= 1,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
