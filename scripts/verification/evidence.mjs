import { readFileSync, statSync } from "node:fs";
import { strict as assert } from "node:assert";

function json(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function checkE2E(run, expected, filtered = false) {
  assert.equal(run.status, "passed");
  const executed = run.results.filter((test) => test.selected);
  assert.equal(executed.length, run.summary.selected);
  assert.equal(run.summary.executed, run.summary.selected);
  if (!filtered) assert.equal(run.summary.discovered, run.summary.selected);
  assert.ok(
    executed.length >= expected,
    `expected at least ${expected} cases, got ${executed.length}`,
  );
  for (const test of executed) {
    assert.equal(test.status, "passed", test.titlePath.join(" / "));
    assert.equal(test.attempts.length, 1, "retry detected");
    assert.equal(test.attempts[0].cleanup, "complete");
  }
  return executed.map((test) => test.titlePath.join(" / "));
}

export function checkReport(stage, report, lines, startedAt) {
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
  if (stage.e2e)
    return checkE2E(
      json(report + "/report.json").run,
      stage.e2e,
      stage.filtered,
    );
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
    return results.flatMap((r) =>
      r.assertionResults.map((test) => {
        assert.equal(test.status, "passed", test.fullName);
        return test.fullName;
      }),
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
    const { stats, suites } = json(report);
    assert.ok(
      stats.expected >= 2 &&
        !stats.skipped &&
        !stats.flaky &&
        !stats.unexpected,
      JSON.stringify(stats),
    );
    const cases = suites.flatMap((suite) => suite.specs);
    for (const spec of cases) {
      assert.ok(spec.tests.length);
      for (const test of spec.tests) {
        assert.equal(test.expectedStatus, "passed");
        assert.deepEqual(
          test.results.map((r) => r.status),
          ["passed"],
        );
      }
    }
    assert.ok(cases.length >= 2, "missing Playwright contracts");
    return cases.map((spec) => spec.title);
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
