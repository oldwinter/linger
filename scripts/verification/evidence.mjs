import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";
import { strict as assert } from "node:assert";

function json(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

const accepted = json(new URL("./accepted-cases.json", import.meta.url));
accepted.smoke = accepted.web.filter((id) =>
  id.startsWith("web › tests/web-smoke.e2e.ts › "),
);

function checkIdentities(name, actual) {
  const expected = accepted[name];
  assert.ok(expected?.length, "unknown or empty contract " + name);
  assert.equal(
    new Set(expected).size,
    expected.length,
    "duplicate accepted identity in " + name,
  );
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    name + " case identities changed",
  );
  return actual;
}

export function checkE2E(run, name) {
  assert.equal(run.status, "passed");
  const executed = run.results.filter((test) => test.selected);
  assert.equal(executed.length, run.summary.selected);
  assert.equal(run.summary.executed, run.summary.selected);
  if (name !== "smoke")
    assert.equal(run.summary.discovered, run.summary.selected);
  for (const test of executed) {
    assert.equal(test.status, "passed", test.titlePath.join(" / "));
    assert.equal(test.attempts.length, 1, "retry detected");
    assert.equal(test.attempts[0].status, "passed");
    assert.equal(test.attempts[0].cleanup, "complete");
  }
  return checkIdentities(
    name,
    executed.map((test) =>
      [test.targetId, test.file, test.kind, ...test.titlePath].join(" › "),
    ),
  );
}

// Keep the accepted identities separate from discovery. Playwright's list
// reporter also emits "tests" for skipped and never-started cases.
const inventory = json(new URL("./playwright-cases.json", import.meta.url));

function scenarioResults(suites, parents = []) {
  return suites.flatMap((suite) => {
    const path = [...parents, suite.title];
    return [
      ...suite.specs.flatMap((spec) =>
        spec.tests.map((test) => ({
          name: [test.projectName, ...path, spec.title].join(" › "),
          expected: test.expectedStatus,
          outcome: test.status,
          attempts: test.results.map((result) => result.status),
          ms: test.results.reduce((sum, result) => sum + result.duration, 0),
        })),
      ),
      ...scenarioResults(suite.suites ?? [], path),
    ];
  });
}

export function checkPlaywright(shard, report, result) {
  const expected = inventory[shard - 1];
  const cases = scenarioResults(report.suites);
  result.scenarios = cases;
  assert.equal(
    new Set(inventory.flat()).size,
    inventory.flat().length,
    "duplicate accepted Playwright case",
  );
  assert.ok(expected?.length, "empty Playwright shard");
  const names = cases.map((test) => test.name);
  assert.deepEqual(
    [...names].sort(),
    [...expected].sort(),
    "Playwright case identities changed in shard " + shard,
  );
  for (const test of cases) {
    assert.equal(test.expected, "passed", test.name);
    assert.equal(test.outcome, "expected", test.name);
    assert.deepEqual(test.attempts, ["passed"], test.name);
  }
  assert.equal(report.errors.length, 0, "Playwright run errors");
  assert.equal(report.stats.expected, expected.length);
  assert.equal(report.stats.skipped, 0);
  assert.equal(report.stats.unexpected, 0);
  assert.equal(report.stats.flaky, 0);
  return names;
}

export function checkReport(stage, report, lines, startedAt, result) {
  if (stage.asset) {
    const asset = statSync(stage.asset);
    assert.ok(
      asset.size > 0 && asset.mtimeMs >= startedAt,
      "missing fresh Web build",
    );
    return [stage.asset];
  }
  if (stage.violation) {
    assert.ok(
      lines.includes(
        "Confirmed " + stage.violation + " violation in temporary mutation:",
      ),
      "missing TLC counterexample",
    );
    return [stage.violation];
  }
  if (stage.tear) {
    const data = json(report);
    assert.ok(data.discovered_models > 0, "no Tear models");
    assert.equal(data.results.length, data.discovered_models);
    assert.equal(data.passed_models, data.discovered_models);
    assert.equal(data.masked_models, 0);
    return data.results.map((model) => {
      assert.ok(
        model.passed && model.runs > 0,
        "missing Tear runs for " + model.id,
      );
      return model.id;
    });
  }
  if (stage.e2e) return checkE2E(json(report + "/report.json").run, stage.e2e);
  if (stage.vitest) {
    const data = json(report);
    const results = data.testResults;
    for (const file of stage.vitest) {
      assert.ok(
        results.some(
          (r) => r.name.endsWith("/" + file) && r.assertionResults.length,
        ),
        "missing tests in " + file,
      );
    }
    return checkIdentities(
      result.name,
      results.flatMap((r) =>
        r.assertionResults.map((test) => {
          assert.equal(test.status, "passed", test.fullName);
          return [
            relative(process.cwd(), r.name).replaceAll("\\", "/"),
            ...test.ancestorTitles,
            test.title,
          ].join(" › ");
        }),
      ),
    );
  }
  if (stage.go) {
    const events = lines
      .filter((line) => line.startsWith('{"Time":'))
      .map((line) => JSON.parse(line));
    assert.ok(
      !events.some((event) => event.Action === "skip"),
      "unexpected Go skip",
    );
    for (const name of stage.go) {
      assert.ok(
        events.some((event) => event.Test === name && event.Action === "pass"),
        "missing passing Go test " + name,
      );
    }
    return stage.go;
  }
  if (stage.playwright) {
    return checkPlaywright(stage.playwright, json(report), result);
  }
  if (stage.invariants) {
    for (const name of stage.invariants)
      assert.ok(lines.includes("PASS  " + name), "missing TLC check " + name);
    assert.ok(
      lines.some((line) => /^Explored [1-9]/.test(line)),
      "no TLC states",
    );
    return stage.invariants;
  }
  return [];
}

// Only publish stage names, status, timings and a reproduction command.
// Browser reports can contain request bodies, local session files and traces.
export function junit(selected, results) {
  const cases = selected.map((name) => {
    const result = results.find((r) => r.name === name);
    const failure =
      result?.status === "passed"
        ? ""
        : `<failure message="${result ? "Failed" : "Not executed"}">pnpm verify:layer ${name}</failure>`;
    return `  <testcase classname="verification" name="${name}" time="${(result?.ms ?? 0) / 1000}">${failure}</testcase>`;
  });
  const failures =
    selected.length - results.filter((r) => r.status === "passed").length;
  return [
    `<testsuite name="verification" tests="${selected.length}" failures="${failures}">`,
    ...cases,
    "</testsuite>",
  ].join("\n");
}
