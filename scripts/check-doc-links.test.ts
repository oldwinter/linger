import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  findBrokenBacktickPaths,
  findBrokenLinks,
  headingAnchors,
  isBacktickCheckedDoc,
} from "./check-doc-links.mjs";

const root = path.resolve("/repo");
const repoPath = (rel: string) => path.resolve(root, rel);
const present = new Set([
  repoPath("docs/a.md"),
  repoPath("docs/with space.md"),
  repoPath("docs/café.md"),
  repoPath("README.md"),
  repoPath("mobile/README.md"),
  repoPath("scripts/ci/check-agent-context-budget.mjs"),
  repoPath("apps/desktop"),
  repoPath("apps/desktop/scripts/build-daemon.mjs"),
  repoPath("apps/teamhub/tests/testsupport/database"),
  repoPath(".agents/skills/verify-linger/scripts/verify.sh"),
]);
const headings: Record<string, string> = {
  [repoPath("docs/with space.md")]: "# H",
  [repoPath("README.md")]: "# Read me\n## Set-up `make` (v2)",
};
const options = {
  root,
  exists: (file: string) => present.has(file),
  anchors: (file: string) => headingAnchors(headings[file] ?? ""),
};
const check = (markdown: string, file = "docs/index.md") =>
  findBrokenLinks(markdown, file, options);
const checkBackticks = (markdown: string, file = "AGENTS.md") =>
  findBrokenBacktickPaths(markdown, file, options);

describe("findBrokenLinks", () => {
  it("resolves relative and root-absolute links", () => {
    expect(check("[a](./a.md) [r](/README.md) [up](../README.md)")).toEqual([]);
  });

  it("reports missing files with the original target", () => {
    expect(check("[x](missing.md#top) ![i](img.png)")).toEqual([
      "missing.md#top",
      "img.png",
    ]);
  });

  it("ignores fenced and inline code", () => {
    const markdown = [
      "```md",
      "[a](nope.md)",
      "```",
      "~~~",
      "[b](nope.md)",
      "~~~",
      "`[c](nope.md)` and ``[d](nope.md)``",
    ].join("\n");
    expect(check(markdown)).toEqual([]);
  });

  it("checks links after a closed fence", () => {
    expect(check("```\nx\n```\n[a](nope.md)")).toEqual(["nope.md"]);
  });

  it("skips schemes, empty fragments, angle brackets, and placeholders", () => {
    const markdown = [
      "[a](https://example.com/x#section) [b](mailto:a@b.c) [c](#)",
      "[d](<nope file.md>) [e](./{name}.md) [f](./<id>.md) [g]($VAR/x.md)",
    ].join("\n");
    expect(check(markdown)).toEqual([]);
  });

  it("checks same-page fragments against the supplied Markdown", () => {
    const markdown = [
      "[setup](#set-up-make) [encoded](#caf%C3%A9)",
      "[stale](#old-title) [invalid](#bad%ZZ) [example](#example)",
      "## Set up `make`",
      "### Café",
      "```md",
      "# Example",
      "```",
    ].join("\n");
    expect(check(markdown)).toEqual(["#old-title", "#bad%ZZ", "#example"]);
  });

  it("numbers repeated headings without colliding with existing anchors", () => {
    const markdown = [
      "# Setup",
      "## Setup-1",
      "## Setup",
      "[second](#setup-2) [missing](#setup-3)",
    ].join("\n");
    expect(check(markdown)).toEqual(["#setup-3"]);
  });

  it("decodes percent-encoded names and strips fragments and queries", () => {
    expect(check("[a](with%20space.md#h) [b](caf%C3%A9.md?x=1)")).toEqual([]);
  });

  it("reports undecodable targets as broken", () => {
    expect(check("[a](bad%E0%A4%A.md)")).toEqual(["bad%E0%A4%A.md"]);
  });

  it("accepts titles and nested image links", () => {
    expect(check('[a](a.md "title") [![alt](a.md)](a.md)')).toEqual([]);
  });

  it("checks fragments against the linked Markdown file's headings", () => {
    expect(
      check("[a](../README.md#read-me) [b](/README.md#set-up-make-v2)"),
    ).toEqual([]);
    expect(check("[a](../README.md#missing) [b](./a.md#any)")).toEqual([
      "../README.md#missing",
      "./a.md#any",
    ]);
  });

  it("ignores headings inside fenced code", () => {
    expect([...headingAnchors("```\n# Not a heading\n```\n# Real")]).toEqual([
      "real",
    ]);
  });

  it("matches GitHub heading anchors around removed punctuation such as ampersands and slashes", () => {
    const markdown = [
      "[arch](#1-architecture--isolation) [keys](#2-key--spki-pinning)",
      "## 1. Architecture & Isolation",
      "## 2. Key / SPKI Pinning",
    ].join("\n");
    expect(check(markdown)).toEqual([]);
  });
});

describe("isBacktickCheckedDoc", () => {
  it("selects root AGENTS.md, scoped rules, architecture docs, refs, and skill definitions", () => {
    expect(isBacktickCheckedDoc("AGENTS.md")).toBe(true);
    expect(isBacktickCheckedDoc(".claude/rules/formal-verification.md")).toBe(
      true,
    );
    expect(
      isBacktickCheckedDoc(
        "docs/architecture/teamhub/http-security-and-previews.md",
      ),
    ).toBe(true);
    expect(isBacktickCheckedDoc("docs/agents-md-refs/where-does-x-go.md")).toBe(
      true,
    );
    expect(
      isBacktickCheckedDoc(".agents/skills/linger-perf-audit/SKILL.md"),
    ).toBe(true);
    expect(
      isBacktickCheckedDoc(
        ".agents/skills/linger-perf-audit/references/ci-and-benchmarks.md",
      ),
    ).toBe(true);
    expect(isBacktickCheckedDoc("README.md")).toBe(false);
    expect(isBacktickCheckedDoc("docs/manual/01-quickstart.md")).toBe(false);
  });
});

describe("findBrokenBacktickPaths", () => {
  it("passes on existing root-relative, skill-relative, and architecture-owner paths", () => {
    expect(
      checkBackticks(
        "Read `mobile/README.md` and run `node scripts/ci/check-agent-context-budget.mjs`.",
      ),
    ).toEqual([]);
    expect(
      checkBackticks(
        "Run `scripts/verify.sh`.",
        ".agents/skills/verify-linger/SKILL.md",
      ),
    ).toEqual([]);
    expect(
      checkBackticks(
        "Uses `scripts/build-daemon.mjs`.",
        "docs/architecture/desktop/dev-env-and-packaging.md",
      ),
    ).toEqual([]);
    expect(
      checkBackticks(
        "Uses `tests/testsupport/database.Suite`.",
        "docs/architecture/teamhub/persistence-migrations-and-testing.md",
      ),
    ).toEqual([]);
  });

  it("reports missing repo paths in standalone spans and inline commands", () => {
    expect(
      checkBackticks(
        "See `docs/mobile.md` and run `node scripts/ci/readiness-gates.mjs all`.",
      ),
    ).toEqual(["docs/mobile.md", "scripts/ci/readiness-gates.mjs"]);
  });

  it("ignores non-path slash tokens, placeholders, globs, URLs, build outputs, and fenced blocks", () => {
    const markdown = [
      "Ignore `application/json`, `L0/L1/L2`, `origin/main`, `/v0/rooms`, `@linger/web`, `--config=docs/nope.md`.",
      "Ignore `docs/<slug>.md`, `apps/{web,desktop}/src/`, `docs/architecture/**`, `apps/.../foo.ts`, `apps/web/dist/app.js`.",
      "Ignore `https://example.com/docs/nope.md` and `mailto:a@b.c`.",
      "```sh",
      "`docs/missing-in-fence.md`",
      "```",
    ].join("\n");
    expect(checkBackticks(markdown)).toEqual([]);
  });

  it("resolves paths with and without ./ relative to a preceding cd directory in inline commands", () => {
    expect(
      checkBackticks(
        "Run `cd apps/desktop && node ./scripts/build-daemon.mjs`, `cd apps/desktop && node scripts/build-daemon.mjs --all`, and `cd apps/desktop && node ./scripts/missing.mjs`.",
      ),
    ).toEqual(["scripts/missing.mjs"]);
    expect(
      checkBackticks(
        "Run `cd apps/desktop && node scripts/missing-no-dot.mjs --all`.",
      ),
    ).toEqual(["scripts/missing-no-dot.mjs"]);
    expect(
      checkBackticks("Run `cd apps/nonexistent && node ./scripts/run.mjs`."),
    ).toEqual(["apps/nonexistent", "scripts/run.mjs"]);
  });

  it("strips single line, line:column, and line-range suffixes and skips trailing ellipsis wildcards", () => {
    expect(
      checkBackticks(
        "Inspect `scripts/ci/check-agent-context-budget.mjs:193`, `scripts/ci/check-agent-context-budget.mjs:193:5`, `scripts/ci/check-agent-context-budget.mjs:193-197`, and `cd apps/desktop && go test ./scripts/missing/...`.",
      ),
    ).toEqual([]);
    expect(
      checkBackticks("Missing range `scripts/ci/missing.mjs:10-20`."),
    ).toEqual(["scripts/ci/missing.mjs"]);
  });
});
