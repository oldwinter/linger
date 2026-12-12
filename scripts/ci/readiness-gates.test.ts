import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkDependencyPolicy,
  checkDuplicates,
  checkSizeAndComplexity,
  MINIMUM_RELEASE_AGE_MINUTES,
} from "./readiness-gates.mjs";

const roots: string[] = [];

function fixtureRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "linger-readiness-"));
  roots.push(root);
  mkdirSync(path.join(root, "scripts/ci"), { recursive: true });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("readiness gates", () => {
  it("rejects a file past its line and decision-point ratchet", () => {
    const root = fixtureRoot();
    writeFileSync(
      path.join(root, "scripts/ci/readiness-baseline.json"),
      JSON.stringify({
        maxLines: 3,
        maxDecisionPoints: 1,
        lines: {},
        complexity: {},
      }),
    );
    writeFileSync(
      path.join(root, "sample.ts"),
      "export const value = flag && other && extra ? 1 : 0;\nsecond\nthird\nfourth\n",
    );
    const failures = checkSizeAndComplexity(root);
    expect(failures.some((failure) => failure.includes("lines, above"))).toBe(
      true,
    );
    expect(
      failures.some((failure) => failure.includes("decision points")),
    ).toBe(true);
  });

  it("accepts a linked debt marker and rejects a bare one", () => {
    const root = fixtureRoot();
    writeFileSync(
      path.join(root, "scripts/ci/readiness-baseline.json"),
      JSON.stringify({
        maxLines: 20,
        maxDecisionPoints: 20,
        lines: {},
        complexity: {},
      }),
    );
    writeFileSync(
      path.join(root, "marked.ts"),
      "// TODO(#123) tracked\n// TODO bare marker\n",
    );
    const failures = checkSizeAndComplexity(root);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("bare marker");
  });

  it("rejects a new duplicate line that is not in the baseline", () => {
    const root = fixtureRoot();
    writeFileSync(
      path.join(root, "scripts/ci/readiness-duplicates.json"),
      JSON.stringify({ groups: {} }),
    );
    const line = 'export const shared = "'.padEnd(80, "x") + '";';
    writeFileSync(path.join(root, "a.ts"), line + "\n");
    writeFileSync(path.join(root, "b.ts"), line + "\n");
    expect(checkDuplicates(root).length).toBeGreaterThan(0);
  });

  it("requires the seven day release delay and the recorded Go toolchains", () => {
    const root = fixtureRoot();
    writeFileSync(
      path.join(root, "pnpm-workspace.yaml"),
      "minimumReleaseAge: 1\n",
    );
    writeFileSync(
      path.join(root, "renovate.json"),
      '{"minimumReleaseAge":"1 day"}\n',
    );
    for (const relativePath of [
      "apps/teamhub/go.mod",
      "apps/relay/go.mod",
      "apps/computer/local-daemon/go.mod",
      "mobile/go.mod",
    ]) {
      mkdirSync(path.dirname(path.join(root, relativePath)), {
        recursive: true,
      });
      writeFileSync(
        path.join(root, relativePath),
        "module example\n\ngo 1.26.0\n\ntoolchain go1.26.5\n",
      );
    }
    const failures = checkDependencyPolicy(root);
    expect(
      failures.some((failure) =>
        failure.includes(String(MINIMUM_RELEASE_AGE_MINUTES)),
      ),
    ).toBe(true);
    expect(readFileSync(path.join(root, "renovate.json"), "utf8")).toContain(
      "1 day",
    );
  });
});
