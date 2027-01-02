import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  BASELINE_VERSION as FILE_SIZE_VERSION,
  LEGACY_GROWTH_MARGIN,
  NEW_FILE_MAX_LINES,
  buildIsolatedGitEnv,
  compareCodepoint,
  formatBaselineJson as formatFileSizeBaseline,
  resolveCiPrBaseRef,
} from "../file-size-ratchet.mjs";
import {
  DEFAULT_BASELINE_PATH as CODE_HEALTH_BASELINE_PATH,
  METRIC_NAMES,
  analyzeCodeHealthSource,
  checkCodeHealthRatchet,
  formatBaselineJson as formatCodeHealthBaseline,
  loadBaseline as loadCodeHealthBaseline,
  pruneCodeHealthBaseline,
} from "./code-health-ratchet.mjs";
import {
  MAX_NEW_FUNCTION_LINES,
  analyzeProductionDiffFile,
  analyzeTestDiffFile,
  checkDiffGuards,
  extractFunctions,
  hasRatchetOk,
  parseUnifiedDiffAddedLines,
} from "./diff-guards.mjs";
import {
  DEFAULT_REPO_ROOT,
  parseCliArgs as parseRunnerCliArgs,
  runRatchets,
} from "./run-ratchets.mjs";
import {
  DEFAULT_BASELINE_PATH as SYNC_IO_BASELINE_PATH,
  checkSyncIoRatchet,
  countSyncIoInSource,
  formatBaselineJson as formatSyncIoBaseline,
  loadBaseline as loadSyncIoBaseline,
  pruneSyncIoBaseline,
  stripGoSource,
  stripJsSource,
} from "./sync-io-ratchet.mjs";
import {
  DEFAULT_BASELINE_PATH as VAGUE_NAMES_BASELINE_PATH,
  EXEMPT_PRODUCT_PREFIXES,
  checkVagueNamesRatchet,
  formatBaselineJson as formatVagueNamesBaseline,
  isVagueFilename,
  loadBaseline as loadVagueNamesBaseline,
  pruneVagueNamesBaseline,
} from "./vague-names-ratchet.mjs";

const RUN_RATCHETS_CLI = path.join(
  DEFAULT_REPO_ROOT,
  "scripts/ratchets/run-ratchets.mjs",
);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "ratchets-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(rootDir: string, relPath: string, content: string): void {
  const abs = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function runIsolatedGit(repoDir: string, args: string[]): string {
  const effectiveArgs =
    args[0] === "init" ? ["init", "--template=", ...args.slice(1)] : args;
  return execFileSync(
    "git",
    [
      "-c",
      "core.excludesFile=",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...effectiveArgs,
    ],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: buildIsolatedGitEnv(process.env),
    },
  );
}

function makeFunctionBody(lineCount: number, stmt = "  total += 1;"): string {
  return Array.from({ length: lineCount }, () => stmt).join("\n");
}

describe("source strippers (JS/TS and Go)", () => {
  it("blanks comments, strings, template static text, and regex literals while keeping template expressions and JSX closing tags", () => {
    const src = [
      "const re = /[\"']/g;",
      "const shim = \"execFileSync('ls')\";",
      "// readFileSync('commented')",
      "const tpl = `prefix ${readFileSync(path)} suffix`;",
      "const jsx = <div>{useMyStore()}</div>;",
    ].join("\n");
    const { code, comments } = stripJsSource(src);
    expect(code.split("\n").length).toBe(src.split("\n").length);
    expect(code).not.toContain("execFileSync");
    expect(code).not.toContain("commented");
    expect(code).toContain("readFileSync(path)");
    expect(code).toContain("useMyStore()");
    expect(comments).toContain("readFileSync('commented')");
    expect(comments).not.toContain("useMyStore");
  });

  it("separates Go comments from Go code and ignores raw/interpreted strings", () => {
    const src = [
      "package demo",
      'var s = "//nolint:errcheck"',
      "var raw = `time.Sleep(1)`",
      "func run() { //nolint:errcheck",
      "  time.Sleep(time.Second)",
      "}",
    ].join("\n");
    const { code, comments } = stripGoSource(src);
    expect(comments).toContain("//nolint:errcheck");
    expect(comments.match(/nolint/g)).toHaveLength(1);
    expect(code).toContain("time.Sleep(time.Second)");
    expect(code.match(/time\.Sleep/g)).toHaveLength(1);
  });
});

describe("sync-io-ratchet", () => {
  it("enforces frozen sync IO caps, strictly blocks new execFileSync/spawnSync in desktop main & node-services, and supports --prune", () => {
    const dir = makeTempDir("sync-io-");
    const baselinePath = path.join(dir, "sync-io-baseline.json");

    writeFile(
      dir,
      "apps/desktop/src/main/legacy.ts",
      [
        'import { readFileSync, existsSync } from "node:fs";',
        "export function load(p: string) {",
        "  if (!existsSync(p)) return '';",
        "  return readFileSync(p, 'utf8');",
        "}",
      ].join("\n"),
    );
    writeFile(
      dir,
      "apps/desktop/src/main/shim-string.ts",
      "export const snippet = \"const r = spawnSync('cmd'); readFileSync(x);\";\n",
    );
    writeFile(
      dir,
      "apps/desktop/src/main/legacy.test.ts",
      'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["--version"]);\n',
    );
    fs.writeFileSync(
      baselinePath,
      formatSyncIoBaseline({
        version: 1,
        files: { "apps/desktop/src/main/legacy.ts": 2 },
        strictProcessSyncFiles: {},
      }),
      "utf8",
    );

    const pass = checkSyncIoRatchet({ rootDir: dir, baselinePath });
    expect(pass.ok).toBe(true);
    expect(pass.totalCalls).toBe(2);

    // Replacing a readFileSync with execFileSync keeps total count at 2, yet MUST fail strict process-sync guard!
    writeFile(
      dir,
      "apps/desktop/src/main/legacy.ts",
      [
        'import { execFileSync } from "node:child_process";',
        'import { existsSync } from "node:fs";',
        "export function load(p: string) {",
        "  if (!existsSync(p)) return '';",
        '  return execFileSync("cat", [p], { encoding: "utf8" });',
        "}",
      ].join("\n"),
    );
    const procFail = checkSyncIoRatchet({ rootDir: dir, baselinePath });
    expect(procFail.ok).toBe(false);
    expect(procFail.violations).toEqual([
      expect.objectContaining({
        path: "apps/desktop/src/main/legacy.ts",
        kind: "forbidden_process_sync_io",
        current: 1,
        allowed: 0,
      }),
    ]);

    // Adding spawnSync in apps/node-services/src/ also fails immediately.
    writeFile(
      dir,
      "apps/node-services/src/worker.ts",
      'import { spawnSync } from "node:child_process";\nexport const run = () => spawnSync("ls");\n',
    );
    const nsFail = checkSyncIoRatchet({ rootDir: dir, baselinePath });
    expect(nsFail.ok).toBe(false);
    expect(
      nsFail.violations.some(
        (v) =>
          v.path === "apps/node-services/src/worker.ts" &&
          v.kind === "forbidden_process_sync_io",
      ),
    ).toBe(true);

    // Remove the node-services violation and reduce legacy.ts to 1 sync call -> --prune tightens baseline cleanly.
    fs.rmSync(path.join(dir, "apps/node-services/src/worker.ts"));
    writeFile(
      dir,
      "apps/desktop/src/main/legacy.ts",
      'import { existsSync } from "node:fs";\nexport const ok = (p: string) => existsSync(p);\n',
    );
    const pruned = pruneSyncIoBaseline({ rootDir: dir, baselinePath });
    expect(pruned.ok).toBe(true);
    expect(pruned.written).toBe(true);
    expect(loadSyncIoBaseline(baselinePath).files).toEqual({
      "apps/desktop/src/main/legacy.ts": 1,
    });

    // Dynamic import() at line start must not hide execFileSync calls.
    const dynCounts = countSyncIoInSource(
      'import("x").then(() => {\n  execFileSync("ls");\n});\n',
      "apps/node-services/src/dyn.ts",
    );
    expect(dynCounts.processSync).toBe(1);

    // [N1] Windows CRLF semicolon-less import must not swallow spawnSync on the next line.
    const crlfCounts = countSyncIoInSource(
      'import { foo } from "bar"\r\nspawnSync("ls")\r\n',
      "apps/desktop/src/main/crlf.ts",
    );
    expect(crlfCounts.processSync).toBe(1);
    expect(crlfCounts.total).toBe(1);

    // [N1] Namespace access (`cp.spawnSync`) and destructuring alias (`const { spawnSync: run } = cp`)
    // are caught in strict process-sync paths while type-only signatures stay ignored.
    const nsRefCounts = countSyncIoInSource(
      [
        'import * as cp from "node:child_process";',
        "export interface Opts { readonly spawnSync?: typeof cp.spawnSync; }",
        "export const runner = cp.spawnSync;",
        "export const { spawnSync: aliasedRun } = cp;",
      ].join("\n"),
      "apps/node-services/src/ns-alias.ts",
    );
    expect(nsRefCounts.processSync).toBe(2);

    expect(() =>
      pruneSyncIoBaseline({ rootDir: dir, baselinePath, allowIncrease: true }),
    ).toThrow(/--allow-increase cannot be used with --prune/);
  });
});

describe("vague-names-ratchet", () => {
  it("blocks new catch-all filenames, exempts apps/web/src/features/helpers/, and prunes deleted legacy entries", () => {
    expect(isVagueFilename("apps/web/src/lib/date-utils.ts")).toBe(true);
    expect(isVagueFilename("apps/teamhub/internal/app/misc.go")).toBe(true);
    expect(isVagueFilename("apps/node-services/src/common.ts")).toBe(true);
    expect(isVagueFilename("apps/desktop/src/main/net-helpers.ts")).toBe(true);
    expect(
      isVagueFilename("apps/web/src/features/helpers/helpers-page.tsx"),
    ).toBe(false);
    expect(
      isVagueFilename(
        "apps/web/src/features/local-vaults/helper-local-vaults-section.tsx",
      ),
    ).toBe(false);
    expect(isVagueFilename("apps/web/src/lib/date-utils.test.ts")).toBe(false);

    const dir = makeTempDir("vague-names-");
    const baselinePath = path.join(dir, "vague-names-baseline.json");
    writeFile(dir, "apps/web/src/lib/legacy-utils.ts", "export const a = 1;\n");
    writeFile(
      dir,
      "apps/web/src/features/helpers/helpers-registry.ts",
      "export const h = 1;\n",
    );
    fs.writeFileSync(
      baselinePath,
      formatVagueNamesBaseline({
        version: 1,
        exemptPrefixes: [...EXEMPT_PRODUCT_PREFIXES],
        files: ["apps/web/src/lib/legacy-utils.ts"],
      }),
      "utf8",
    );

    const pass = checkVagueNamesRatchet({ rootDir: dir, baselinePath });
    expect(pass.ok).toBe(true);
    expect(pass.exemptedProductCount).toBe(1);

    // Adding a new vague production file fails check and is refused by --prune.
    writeFile(
      dir,
      "apps/node-services/src/room-helpers.ts",
      "export const b = 2;\n",
    );
    const fail = checkVagueNamesRatchet({ rootDir: dir, baselinePath });
    expect(fail.ok).toBe(false);
    expect(fail.violations).toEqual([
      {
        path: "apps/node-services/src/room-helpers.ts",
        kind: "new_vague_filename",
      },
    ]);
    const refusedPrune = pruneVagueNamesBaseline({
      rootDir: dir,
      baselinePath,
    });
    expect(refusedPrune.ok).toBe(false);
    expect(loadVagueNamesBaseline(baselinePath).files).toEqual([
      "apps/web/src/lib/legacy-utils.ts",
    ]);

    // Removing both the violation and the legacy file lets --prune clean the baseline.
    fs.rmSync(path.join(dir, "apps/node-services/src/room-helpers.ts"));
    fs.rmSync(path.join(dir, "apps/web/src/lib/legacy-utils.ts"));
    writeFile(dir, "apps/web/src/lib/date-format.ts", "export const ok = 1;\n");
    const pruned = pruneVagueNamesBaseline({ rootDir: dir, baselinePath });
    expect(pruned.ok).toBe(true);
    expect(pruned.removed).toEqual(["apps/web/src/lib/legacy-utils.ts"]);
    expect(loadVagueNamesBaseline(baselinePath).files).toEqual([]);
  });
});

describe("code-health-ratchet", () => {
  it("detects all 6 escape-hatch and render-risk metrics accurately without string/comment false positives", () => {
    const tsCounts = analyzeCodeHealthSource(
      [
        "// eslint-disable-next-line no-console",
        "// @ts-expect-error synthetic test",
        "export function useSampleStore() { return 1; }",
        "export function Panel(x: any, opt?: any): any {",
        "  const state = useSampleStore();",
        "  const narrowed = useSampleStore((s) => s.id);",
        "  const val = x as any;",
        '  const safeComment = "eslint-disable @ts-ignore dangerouslySetInnerHTML";',
        "  return <div dangerouslySetInnerHTML={{ __html: String(val + opt + state + narrowed + safeComment) }} />;",
        "}",
      ].join("\n"),
      "apps/web/src/panel.tsx",
    );
    expect(tsCounts).toEqual({
      dangerouslySetInnerHTML: 1,
      eslintDisable: 1,
      goNolint: 0,
      tsAny: 4,
      tsIgnore: 1,
      zeroArgStore: 1,
    });

    const goCounts = analyzeCodeHealthSource(
      [
        "package demo",
        'const text = "//nolint:errcheck"',
        "func a() { //nolint:errcheck",
        "  // nolint:revive",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/demo/a.go",
    );
    expect(goCounts.goNolint).toBe(2);
    expect(goCounts.tsAny).toBe(0);

    // [B5] JSX text apostrophe must not swallow `{useAppStore()}` on the same line.
    const jsxApostropheStore = analyzeCodeHealthSource(
      [
        "export function Banner({ ok }: { ok: boolean }) {",
        "  return <div>{ok && <p>It's fine</p>} {useAppStore()}</div>;",
        "}",
      ].join("\n"),
      "apps/web/src/banner.tsx",
    );
    expect(jsxApostropheStore.zeroArgStore).toBe(1);

    // [N3] Explanatory prose comments mentioning eslint-disable/@ts-ignore are not directives,
    // and interface/type method signatures (`useAppStore(): State;`) are not zero-arg calls.
    const anchoredCounts = analyzeCodeHealthSource(
      [
        "// Avoid adding eslint-disable comments in new modules",
        "/* Do not use @ts-ignore to hide real type errors */",
        "/* eslint-disable no-console */",
        "/* @ts-ignore legacy shim */",
        "export interface StoreHooks {",
        "  useAppStore(): State;",
        "}",
        "export type StoreMap = { useOtherStore(): number };",
        "export function read(cond: boolean) {",
        "  return cond ? useAppStore() : null;",
        "}",
      ].join("\n"),
      "apps/web/src/anchored.ts",
    );
    expect(anchoredCounts.eslintDisable).toBe(1);
    expect(anchoredCounts.tsIgnore).toBe(1);
    expect(anchoredCounts.zeroArgStore).toBe(1);
  });

  it("blocks regressions per metric and tightens baselines monotonically via --prune", () => {
    const dir = makeTempDir("code-health-");
    const baselinePath = path.join(dir, "code-health-baseline.json");
    writeFile(
      dir,
      "apps/web/src/view.tsx",
      "// eslint-disable-next-line no-console\nexport const x = 1;\n",
    );
    fs.writeFileSync(
      baselinePath,
      formatCodeHealthBaseline({
        version: 1,
        metrics: {
          dangerouslySetInnerHTML: {},
          eslintDisable: { "apps/web/src/view.tsx": 1 },
          goNolint: {},
          tsAny: {},
          tsIgnore: {},
          zeroArgStore: {},
        },
      }),
      "utf8",
    );

    expect(checkCodeHealthRatchet({ rootDir: dir, baselinePath }).ok).toBe(
      true,
    );

    writeFile(
      dir,
      "apps/web/src/view.tsx",
      "// eslint-disable-next-line no-console\nexport const x = (1 as any);\n",
    );
    const fail = checkCodeHealthRatchet({ rootDir: dir, baselinePath });
    expect(fail.ok).toBe(false);
    expect(fail.violations).toEqual([
      {
        metric: "tsAny",
        path: "apps/web/src/view.tsx",
        current: 1,
        allowed: 0,
        overage: 1,
      },
    ]);

    // Clean up both escape hatches -> --prune removes view.tsx from baseline.
    writeFile(dir, "apps/web/src/view.tsx", "export const x = 1;\n");
    const pruned = pruneCodeHealthBaseline({ rootDir: dir, baselinePath });
    expect(pruned.ok).toBe(true);
    expect(loadCodeHealthBaseline(baselinePath).metrics.eslintDisable).toEqual(
      {},
    );
  });
});

describe("diff-guards", () => {
  it("blocks newly added oversized functions (> 120 LOC) in TS and Go while ignoring small edits in legacy functions and honoring // ratchet-ok", () => {
    const bigTs = [
      "export function giantHandler(n: number) {",
      "  let total = n;",
      makeFunctionBody(MAX_NEW_FUNCTION_LINES + 5),
      "  return total;",
      "}",
    ].join("\n");
    const allTsLines = new Set(
      Array.from({ length: bigTs.split("\n").length }, (_, i) => i + 1),
    );
    const tsViolations = analyzeProductionDiffFile(
      "apps/web/src/giant.ts",
      bigTs,
      allTsLines,
    );
    expect(tsViolations).toHaveLength(1);
    expect(tsViolations[0]).toMatchObject({
      rule: "diff-oversized-function",
      name: "giantHandler",
      line: 1,
    });

    // Small 1-line edit inside an existing legacy oversized function MUST NOT trigger.
    const legacyEditViolations = analyzeProductionDiffFile(
      "apps/web/src/giant.ts",
      bigTs,
      new Set([50]),
    );
    expect(legacyEditViolations).toEqual([]);

    // Documented `// ratchet-ok: <reason>` above signature exempts the function.
    const exemptedTs = `// ratchet-ok: generated state dispatch table\n${bigTs}`;
    const allExemptLines = new Set(
      Array.from({ length: exemptedTs.split("\n").length }, (_, i) => i + 1),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/giant.ts",
        exemptedTs,
        allExemptLines,
      ),
    ).toEqual([]);

    // Bare or placeholder `// ratchet-ok: todo` MUST NOT exempt.
    expect(hasRatchetOk(["// ratchet-ok: todo", "foo()"], 2)).toBe(false);
    expect(hasRatchetOk(["// ratchet-ok:", "foo()"], 2)).toBe(false);
    expect(
      hasRatchetOk(["// ratchet-ok: polling OS pipe flush", "foo()"], 2),
    ).toBe(true);

    // Go oversized new function is also caught.
    const bigGo = [
      "package demo",
      "func MassiveHandler(n int) int {",
      "  total := n",
      makeFunctionBody(MAX_NEW_FUNCTION_LINES + 3, "  total++"),
      "  return total",
      "}",
    ].join("\n");
    const allGoLines = new Set(
      Array.from({ length: bigGo.split("\n").length }, (_, i) => i + 1),
    );
    const goViolations = analyzeProductionDiffFile(
      "apps/teamhub/internal/demo/handler.go",
      bigGo,
      allGoLines,
    );
    expect(goViolations).toHaveLength(1);
    expect(goViolations[0]).toMatchObject({
      rule: "diff-oversized-function",
      name: "MassiveHandler",
    });

    // [N2] String literal containing "// ratchet-ok: ..." must NOT bypass production guard.
    const fakeOkBigTs = [
      'const fake = "// ratchet-ok: bypass attempt";',
      bigTs,
    ].join("\n");
    const fakeOkLines = new Set(
      Array.from({ length: fakeOkBigTs.split("\n").length }, (_, i) => i + 1),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/fake-ok.ts",
        fakeOkBigTs,
        fakeOkLines,
      ),
    ).toHaveLength(1);
  });

  it("handles JSX apostrophes accurately in short and oversized TSX components (B5)", () => {
    const shortWithApostrophe = [
      "export const ShortBanner = ({ ok }: { ok: boolean }) => {",
      "  return <div>{ok && <p>It's fine</p>}</div>;",
      "};",
      "export const After = () => {",
      makeFunctionBody(10, "  const x = 1;"),
      "  return <span />;",
      "};",
    ].join("\n");
    const shortFns = extractFunctions(
      shortWithApostrophe,
      "apps/web/src/short.tsx",
    );
    expect(shortFns[0]).toEqual({
      name: "ShortBanner",
      startLine: 1,
      endLine: 3,
      length: 3,
    });
    const allShortLines = new Set(
      Array.from(
        { length: shortWithApostrophe.split("\n").length },
        (_, i) => i + 1,
      ),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/short.tsx",
        shortWithApostrophe,
        allShortLines,
      ),
    ).toEqual([]);

    // 148-line TSX component containing JSX apostrophes must be caught.
    const bigTsx = [
      "export const GiantPanel = ({ ok }: { ok: boolean }) => {",
      "  let total = 0;",
      makeFunctionBody(142),
      "  return (",
      "    <div>{ok && <p>It's fine and don't break</p>} {total}</div>",
      "  );",
      "};",
    ].join("\n");
    expect(bigTsx.split("\n").length).toBe(148);
    const allBigLines = new Set(
      Array.from({ length: bigTsx.split("\n").length }, (_, i) => i + 1),
    );
    const bigFindings = analyzeProductionDiffFile(
      "apps/web/src/giant-panel.tsx",
      bigTsx,
      allBigLines,
    );
    expect(bigFindings).toHaveLength(1);
    expect(bigFindings[0]).toMatchObject({
      rule: "diff-oversized-function",
      name: "GiantPanel",
      length: 148,
    });
  });

  it("extracts and blocks >120 LOC functions across complex TS/Go return types, arrows, and class methods (B6)", () => {
    const body150 = makeFunctionBody(150);
    const goBody150 = makeFunctionBody(150, "  total++");

    // 1) TS inline object return types (Promise<{...}> and plain :{...})
    const tsInlineReturn = [
      "export async function fetchPayload(x: string): Promise<{ ok: boolean; v: string }> {",
      "  let total = x.length;",
      body150,
      "  return { ok: total > 0, v: x };",
      "}",
    ].join("\n");
    const tsInlineLines = new Set(
      Array.from(
        { length: tsInlineReturn.split("\n").length },
        (_, i) => i + 1,
      ),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/inline-ret.ts",
        tsInlineReturn,
        tsInlineLines,
      ),
    ).toEqual([
      expect.objectContaining({
        rule: "diff-oversized-function",
        name: "fetchPayload",
        length: 154,
      }),
    ]);

    // 2) Go functions returning map[string]interface{} and chan struct{}
    const goComplexReturn = [
      "package demo",
      "func BuildMap() map[string]interface{} {",
      "  total := 0",
      goBody150,
      "  return map[string]interface{}{}",
      "}",
      "func BuildChan() chan struct{} {",
      "  total := 0",
      goBody150,
      "  return make(chan struct{})",
      "}",
    ].join("\n");
    const goLines = new Set(
      Array.from(
        { length: goComplexReturn.split("\n").length },
        (_, i) => i + 1,
      ),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/teamhub/internal/demo/complex.go",
        goComplexReturn,
        goLines,
      ).map((v) => [v.name, v.length]),
    ).toEqual([
      ["BuildMap", 154],
      ["BuildChan", 154],
    ]);

    // 3) TS arrow functions with callback parameter types and explicit function type annotations
    const tsArrows = [
      "export const withCallback = (cb: (x: number) => string) => {",
      "  let total = cb(1).length;",
      body150,
      "  return total;",
      "};",
      "export const typedArrow: (a: number) => number = (a) => {",
      "  let total = a;",
      body150,
      "  return total;",
      "};",
    ].join("\n");
    const tsArrowLines = new Set(
      Array.from({ length: tsArrows.split("\n").length }, (_, i) => i + 1),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/arrows.ts",
        tsArrows,
        tsArrowLines,
      ).map((v) => [v.name, v.length]),
    ).toEqual([
      ["withCallback", 154],
      ["typedArrow", 154],
    ]);

    // 4) TS class methods with destructured parameters and multiline signatures
    const tsMethods = [
      "export class Handler {",
      "  handle({ id, name }: { id: string; name: string }) {",
      "    let total = id.length + name.length;",
      body150,
      "    return total;",
      "  }",
      "  async multilineMethod(",
      "    a: string,",
      "    b: number,",
      "  ): Promise<{ ok: boolean }> {",
      "    let total = a.length + b;",
      body150,
      "    return { ok: total > 0 };",
      "  }",
      "}",
    ].join("\n");
    const tsMethodLines = new Set(
      Array.from({ length: tsMethods.split("\n").length }, (_, i) => i + 1),
    );
    expect(
      analyzeProductionDiffFile(
        "apps/web/src/methods.ts",
        tsMethods,
        tsMethodLines,
      ).map((v) => [v.name, v.length]),
    ).toEqual([
      ["handle", 154],
      ["multilineMethod", 157],
    ]);
  });

  it("blocks anti-slop test additions (real sleep, Go time.Sleep, >= 5 vi.mock, wall-clock assertions) while allowing fake timers and // ratchet-ok", () => {
    const sloppyTsTest = [
      'import { expect, it, vi } from "vitest";',
      'vi.mock("./a");',
      'vi.mock("./b");',
      'vi.mock("./c");',
      'vi.mock("./d");',
      'vi.mock("./e");',
      'it("sloppy", async () => {',
      "  await new Promise((r) => setTimeout(r, 100));",
      "  await page.waitForTimeout(250);",
      "  const elapsedMs = performance.now() - start;",
      "  expect(elapsedMs).toBeLessThan(3000);",
      "  expect(items.length).toBeLessThan(3000);",
      "});",
    ].join("\n");
    const allLines = new Set(
      Array.from({ length: sloppyTsTest.split("\n").length }, (_, i) => i + 1),
    );
    const tsFindings = analyzeTestDiffFile(
      "apps/web/src/sloppy.test.ts",
      sloppyTsTest,
      allLines,
    );
    const rules = tsFindings.map((f) => f.rule);
    expect(rules).toContain("test-excessive-vi-mock");
    expect(rules).toContain("test-real-sleep");
    expect(rules).toContain("test-wall-clock-assertion");
    // items.length.toBeLessThan(3000) on line 12 must NOT be flagged.
    expect(tsFindings.some((f) => f.line === 12)).toBe(false);

    // Editing an unrelated line in a legacy file with 5 vi.mock() calls does NOT trigger vi.mock guard.
    const unrelatedEdit = analyzeTestDiffFile(
      "apps/web/src/sloppy.test.ts",
      sloppyTsTest,
      new Set([12]),
    );
    expect(unrelatedEdit).toEqual([]);

    // Fake timers permit setTimeout(), while // ratchet-ok: <reason> exempts explicit lines.
    const cleanTsTest = [
      "// ratchet-ok: integration harness isolates 5 platform adapters",
      'vi.mock("./a"); vi.mock("./b"); vi.mock("./c"); vi.mock("./d"); vi.mock("./e");',
      "vi.useFakeTimers();",
      "setTimeout(() => {}, 50);",
      "expect(elapsedMs).toBeLessThan(3000); // ratchet-ok: budget test with controlled stub",
      // [N2] Deterministic non-empty checks & business fields must NOT trigger wall-clock guard.
      "expect(result.durationMs).toBeGreaterThan(0);",
      "expect(audio.duration).toBeLessThan(60);",
      "expect(retry.delayMs).toBeLessThan(5000);",
      "expect(runtimeState).toBeLessThan(10);",
      "expect(waitSlots).toBeLessThan(5);",
    ].join("\n");
    expect(
      analyzeTestDiffFile(
        "apps/web/src/clean.test.ts",
        cleanTsTest,
        new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      ),
    ).toEqual([]);

    // [N2] String literal containing "// ratchet-ok: ..." must NOT bypass test diff-guards.
    const stringBypassTest = [
      'const msg = "// ratchet-ok: fake comment in string"; setTimeout(() => {}, 50);',
    ].join("\n");
    expect(
      analyzeTestDiffFile(
        "apps/web/src/bypass.test.ts",
        stringBypassTest,
        new Set([1]),
      ),
    ).toEqual([expect.objectContaining({ rule: "test-real-sleep", line: 1 })]);

    // Go test guard: blocks time.Sleep and wall-clock < 500 * time.Millisecond, ignores timeout assignment.
    const goTest = [
      "package demo",
      "func TestTiming(t *testing.T) {",
      "  timeout := 500 * time.Millisecond",
      "  time.Sleep(10 * time.Millisecond)",
      "  if elapsed < 500 * time.Millisecond { t.Fatal(timeout) }",
      "  time.Sleep(5 * time.Millisecond) // ratchet-ok: real kernel pipe drain",
      "}",
    ].join("\n");
    const goFindings = analyzeTestDiffFile(
      "apps/teamhub/internal/demo/timing_test.go",
      goTest,
      new Set([3, 4, 5, 6]),
    );
    expect(goFindings.map((f) => [f.rule, f.line])).toEqual([
      ["test-go-time-sleep", 4],
      ["test-wall-clock-assertion", 5],
    ]);

    // Unified diff parser extracts exact added line ranges.
    const parsedDiff = parseUnifiedDiffAddedLines(
      [
        "diff --git a/apps/web/src/a.test.ts b/apps/web/src/a.test.ts",
        "+++ b/apps/web/src/a.test.ts",
        "@@ -10,0 +11,3 @@",
        "+line11",
        "+line12",
        "+line13",
        "@@ -20,1 +23 @@",
        "+line23",
      ].join("\n"),
    );
    expect([...(parsedDiff.get("apps/web/src/a.test.ts") ?? [])]).toEqual([
      11, 12, 13, 23,
    ]);
  });

  it("runs against a real temporary git repo diff via checkDiffGuards", () => {
    const repo = makeTempDir("diff-guards-git-");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);
    writeFile(repo, "apps/web/src/ok.ts", "export const v = 1;\n");
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: base"]);
    const baseSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    writeFile(
      repo,
      "apps/web/src/bad.test.ts",
      'import { it } from "vitest";\nit("sleeps", async () => { await new Promise((r) => setTimeout(r, 25)); });\n',
    );
    const res = checkDiffGuards({ rootDir: repo, base: baseSha });
    expect(res.ok).toBe(false);
    expect(res.violations).toEqual([
      expect.objectContaining({
        rule: "test-real-sleep",
        path: "apps/web/src/bad.test.ts",
      }),
    ]);
  });

  it("ignores pure file renames (-M) for legacy oversized functions while still flagging newly added >120 LOC code (P2-3)", () => {
    const repo = makeTempDir("diff-guards-rename-");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);
    const legacyGiant = [
      "export function legacyGiant(n: number) {",
      "  let total = n;",
      makeFunctionBody(MAX_NEW_FUNCTION_LINES + 10),
      "  return total;",
      "}",
    ].join("\n");
    writeFile(repo, "apps/web/src/legacy-giant.ts", `${legacyGiant}\n`);
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: legacy giant"]);
    const baseSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    // Pure git mv (0 code changes) must NOT be flagged as a new oversized function.
    runIsolatedGit(repo, [
      "mv",
      "apps/web/src/legacy-giant.ts",
      "apps/web/src/legacy-giant-moved.ts",
    ]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "refactor: pure rename"]);

    const pureRename = checkDiffGuards({ rootDir: repo, base: baseSha });
    expect(pureRename.ok).toBe(true);
    expect(pureRename.violations).toEqual([]);
  });
});

describe("unified run-ratchets.mjs orchestrator & live repository checks", () => {
  it("orchestrates check, summary markdown, and monotonic --prune on a synthetic git repository", () => {
    expect(() => parseRunnerCliArgs(["--check", "--prune"])).toThrow(
      /Cannot combine/,
    );
    expect(() => parseRunnerCliArgs(["--head", "HEAD"])).toThrow(
      /--head requires --base/,
    );

    const repo = makeTempDir("run-ratchets-synth-");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);

    writeFile(repo, "apps/web/src/mod.ts", "export const a = 1;\n");
    writeFile(
      repo,
      "packages/service-kit/src/kit.ts",
      "export const kit = 1;\n",
    );
    writeFile(
      repo,
      "scripts/file-size-ratchet-baseline.json",
      formatFileSizeBaseline({
        version: FILE_SIZE_VERSION,
        newFileMaxLines: NEW_FILE_MAX_LINES,
        legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
        files: { "apps/web/src/shrunk.ts": 800 },
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/sync-io-baseline.json",
      formatSyncIoBaseline({
        version: 1,
        files: { "apps/web/src/mod.ts": 2 },
        strictProcessSyncFiles: {},
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/vague-names-baseline.json",
      formatVagueNamesBaseline({
        version: 1,
        exemptPrefixes: [...EXEMPT_PRODUCT_PREFIXES],
        files: ["apps/web/src/old-utils.ts"],
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/code-health-baseline.json",
      formatCodeHealthBaseline({
        version: 1,
        metrics: {
          dangerouslySetInnerHTML: {},
          eslintDisable: { "apps/web/src/mod.ts": 1 },
          goNolint: {},
          tsAny: {},
          tsIgnore: {},
          zeroArgStore: {},
        },
      }),
    );
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: initial"]);
    const baseSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    const summaryPath = path.join(repo, "summary.md");
    const cliCheck = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        baseSha,
        "--root",
        repo,
        "--summary-file",
        summaryPath,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(cliCheck.status, cliCheck.stderr).toBe(0);
    const parsed = JSON.parse(cliCheck.stdout) as {
      ok: boolean;
      checks: Array<{ id: string; ok: boolean }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.map((c) => c.id)).toEqual([
      "file-size-ratchet",
      "sync-io-ratchet",
      "vague-names-ratchet",
      "code-health-ratchet",
      "diff-guards",
      "perf-scan",
    ]);
    expect(fs.readFileSync(summaryPath, "utf8")).toContain(
      "## Code Ratchets (PASS)",
    );

    // Run --prune to tighten all 4 stale baselines at once.
    const pruneReport = runRatchets({ mode: "prune", rootDir: repo });
    expect(pruneReport.ok).toBe(true);
    expect(
      loadSyncIoBaseline(
        path.join(repo, "scripts/ratchets/sync-io-baseline.json"),
      ).files,
    ).toEqual({});
    expect(
      loadVagueNamesBaseline(
        path.join(repo, "scripts/ratchets/vague-names-baseline.json"),
      ).files,
    ).toEqual([]);
    expect(
      loadCodeHealthBaseline(
        path.join(repo, "scripts/ratchets/code-health-baseline.json"),
      ).metrics.eslintDisable,
    ).toEqual({});
  });

  it("enforces touched-file PR scoping with --base, non-blocking untouched warnings, fail-closed invalid --base, and strict --strict-all / full-repo checks across all 4 ratchets", () => {
    expect(() => parseRunnerCliArgs(["--prune", "--strict-all"])).toThrow(
      /--strict-all requires --check/,
    );

    const repo = makeTempDir("run-ratchets-anti-race-");
    runIsolatedGit(repo, ["init", "-q", "-b", "main"]);

    // Commit 1 (base main): contains untouched baseline drift across ALL 4 ratchets,
    // plus a frozen monolith ready to test Case 3 growth.
    writeFile(
      repo,
      "apps/web/src/untouched-big.ts",
      `${Array.from({ length: 520 }, (_, i) => `export const n${i} = ${i};`).join("\n")}\n`,
    );
    writeFile(
      repo,
      "apps/web/src/frozen-monolith.ts",
      `${Array.from({ length: 650 }, (_, i) => `export const f${i} = ${i};`).join("\n")}\n`,
    );
    writeFile(
      repo,
      "apps/desktop/src/main/untouched-sync.ts",
      'import { existsSync } from "node:fs";\nexport const has = (p: string) => existsSync(p);\n',
    );
    writeFile(repo, "apps/web/src/untouched-utils.ts", "export const u = 1;\n");
    writeFile(
      repo,
      "apps/web/src/untouched-health.ts",
      "// eslint-disable-next-line no-console\nexport const h = (1 as any);\n",
    );
    writeFile(repo, "apps/web/src/pr-clean.ts", "export const ok = 1;\n");
    writeFile(
      repo,
      "packages/service-kit/src/kit.ts",
      "export const kit = 1;\n",
    );
    writeFile(
      repo,
      "scripts/file-size-ratchet-baseline.json",
      formatFileSizeBaseline({
        version: FILE_SIZE_VERSION,
        newFileMaxLines: NEW_FILE_MAX_LINES,
        legacyGrowthMargin: LEGACY_GROWTH_MARGIN,
        files: { "apps/web/src/frozen-monolith.ts": 650 },
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/sync-io-baseline.json",
      formatSyncIoBaseline({
        version: 1,
        files: {},
        strictProcessSyncFiles: {},
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/vague-names-baseline.json",
      formatVagueNamesBaseline({
        version: 1,
        exemptPrefixes: [...EXEMPT_PRODUCT_PREFIXES],
        files: [],
      }),
    );
    writeFile(
      repo,
      "scripts/ratchets/code-health-baseline.json",
      formatCodeHealthBaseline({
        version: 1,
        metrics: {
          dangerouslySetInnerHTML: {},
          eslintDisable: {},
          goNolint: {},
          tsAny: {},
          tsIgnore: {},
          zeroArgStore: {},
        },
      }),
    );
    runIsolatedGit(repo, ["add", "."]);
    runIsolatedGit(repo, ["commit", "-q", "-m", "chore: base main with drift"]);
    const baseSha = runIsolatedGit(repo, ["rev-parse", "HEAD"]).trim();

    // Case 2: PR only edits pr-clean.ts; all 4 untouched main drifts warn without blocking (exit 0).
    writeFile(repo, "apps/web/src/pr-clean.ts", "export const ok = 2;\n");
    const summaryPath = path.join(repo, "summary-warn.md");
    const warnCli = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        baseSha,
        "--root",
        repo,
        "--summary-file",
        summaryPath,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(warnCli.status, warnCli.stderr).toBe(0);
    const warnParsed = JSON.parse(warnCli.stdout) as {
      ok: boolean;
      scopeMode: string;
      failedChecks: string[];
      warningCount: number;
      warnings: Array<{ ratchet: string; path: string; scope: string }>;
    };
    expect(warnParsed.ok).toBe(true);
    expect(warnParsed.scopeMode).toBe("pr-touched");
    expect(warnParsed.failedChecks).toEqual([]);
    expect(warnParsed.warningCount).toBeGreaterThanOrEqual(4);
    expect(new Set(warnParsed.warnings.map((w) => w.ratchet))).toEqual(
      new Set([
        "file-size-ratchet",
        "sync-io-ratchet",
        "vague-names-ratchet",
        "code-health-ratchet",
      ]),
    );
    const summaryMd = fs.readFileSync(summaryPath, "utf8");
    expect(summaryMd).toContain(
      "Non-Blocking Warnings (Untouched Baseline Drift)",
    );
    expect(summaryMd).toContain("apps/web/src/untouched-big.ts");
    expect(summaryMd).toContain("apps/desktop/src/main/untouched-sync.ts");
    expect(summaryMd).toContain("apps/web/src/untouched-utils.ts");
    expect(summaryMd).toContain("apps/web/src/untouched-health.ts");

    // Case 5a & 5b: without --base OR with --strict-all, untouched drift fails strictly (exit 1).
    const fullCli = spawnSync(
      process.execPath,
      [RUN_RATCHETS_CLI, "--check", "--root", repo, "--json"],
      { encoding: "utf8" },
    );
    expect(fullCli.status).toBe(1);
    expect(JSON.parse(fullCli.stdout)).toMatchObject({
      ok: false,
      scopeMode: "all",
      warningCount: 0,
      failedChecks: [
        "file-size-ratchet",
        "sync-io-ratchet",
        "vague-names-ratchet",
        "code-health-ratchet",
      ],
    });

    const strictAllCli = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        baseSha,
        "--strict-all",
        "--root",
        repo,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(strictAllCli.status).toBe(1);
    expect(JSON.parse(strictAllCli.stdout)).toMatchObject({
      ok: false,
      scopeMode: "all",
      strictAll: true,
      warningCount: 0,
      failedChecks: [
        "file-size-ratchet",
        "sync-io-ratchet",
        "vague-names-ratchet",
        "code-health-ratchet",
      ],
    });

    // Case 1: PR adds a violating file (vague name + sync IO + tsAny + >500 LOC) -> exit 1.
    writeFile(
      repo,
      "apps/node-services/src/pr-bad-utils.ts",
      [
        'import { spawnSync } from "node:child_process";',
        "export const bad = (x: any) => spawnSync(String(x));",
        ...Array.from({ length: 505 }, (_, i) => `export const p${i} = ${i};`),
      ].join("\n") + "\n",
    );
    const touchedFailCli = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        baseSha,
        "--root",
        repo,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(touchedFailCli.status).toBe(1);
    const touchedFail = JSON.parse(touchedFailCli.stdout) as {
      ok: boolean;
      failedChecks: string[];
      warningCount: number;
    };
    expect(touchedFail.ok).toBe(false);
    expect(touchedFail.failedChecks).toEqual([
      "file-size-ratchet",
      "sync-io-ratchet",
      "vague-names-ratchet",
      "code-health-ratchet",
    ]);
    expect(touchedFail.warningCount).toBeGreaterThanOrEqual(4);
    fs.rmSync(path.join(repo, "apps/node-services/src/pr-bad-utils.ts"));

    // Case 3: PR edits frozen monolith past +50 margin -> exit 1.
    writeFile(
      repo,
      "apps/web/src/frozen-monolith.ts",
      `${Array.from({ length: 701 }, (_, i) => `export const f${i} = ${i};`).join("\n")}\n`,
    );
    const legacyGrowCli = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        baseSha,
        "--root",
        repo,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(legacyGrowCli.status).toBe(1);
    expect(JSON.parse(legacyGrowCli.stdout)).toMatchObject({
      ok: false,
      failedChecks: ["file-size-ratchet"],
    });
    writeFile(
      repo,
      "apps/web/src/frozen-monolith.ts",
      `${Array.from({ length: 650 }, (_, i) => `export const f${i} = ${i};`).join("\n")}\n`,
    );

    // Case 4: Invalid --base ref fails closed with exit 1.
    const badBaseCli = spawnSync(
      process.execPath,
      [
        RUN_RATCHETS_CLI,
        "--check",
        "--base",
        "refs/heads/nonexistent-ratchet-ref",
        "--root",
        repo,
      ],
      { encoding: "utf8" },
    );
    expect(badBaseCli.status).toBe(1);
    expect(badBaseCli.stderr).toContain("Failed to resolve git merge-base");
  });

  it("passes live repository baselines and Windows/cross-platform CLI entrypoint with zero violations", () => {
    // Verify committed JSON baselines are canonical, LF-only, and strictly sorted.
    for (const [baselinePath, loader, formatter] of [
      [SYNC_IO_BASELINE_PATH, loadSyncIoBaseline, formatSyncIoBaseline],
      [
        VAGUE_NAMES_BASELINE_PATH,
        loadVagueNamesBaseline,
        formatVagueNamesBaseline,
      ],
      [
        CODE_HEALTH_BASELINE_PATH,
        loadCodeHealthBaseline,
        formatCodeHealthBaseline,
      ],
    ] as const) {
      const raw = fs
        .readFileSync(baselinePath, "utf8")
        .replaceAll("\r\n", "\n");
      const parsed = loader(baselinePath);
      const canonical = formatter(parsed as never);
      expect(canonical).not.toContain("\r");
      expect(raw).toBe(canonical);
    }

    const vagueBaseline = loadVagueNamesBaseline(VAGUE_NAMES_BASELINE_PATH);
    expect(vagueBaseline.exemptPrefixes).toContain(
      "apps/web/src/features/helpers/",
    );
    expect(vagueBaseline.files).toEqual(
      [...vagueBaseline.files].sort(compareCodepoint),
    );

    const healthBaseline = loadCodeHealthBaseline(CODE_HEALTH_BASELINE_PATH);
    expect(Object.keys(healthBaseline.metrics)).toEqual([...METRIC_NAMES]);

    // Real CLI spawn against the live repository:
    // - In GitHub Actions pull_request context (GITHUB_BASE_REF set), run PR-touched
    //   scoping against the resolved CI base ref so untouched main drift warns without
    //   causing false-red PR CI while PR-touched violations still fail.
    // - Outside PR CI (local runs, push: main, schedule), enforce strict full-repo
    //   baselines (--strict-all) while exercising all 6 checks through the CLI.
    const ciBaseRef = resolveCiPrBaseRef(DEFAULT_REPO_ROOT);
    const cliArgs = ciBaseRef
      ? [RUN_RATCHETS_CLI, "--check", "--base", ciBaseRef, "--json"]
      : [
          RUN_RATCHETS_CLI,
          "--check",
          "--base",
          "HEAD",
          "--head",
          "HEAD",
          "--strict-all",
          "--json",
        ];
    const cli = spawnSync(process.execPath, cliArgs, {
      cwd: DEFAULT_REPO_ROOT,
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    const parsed = JSON.parse(cli.stdout) as {
      ok: boolean;
      scopeMode: string;
      strictAll: boolean;
      failedChecks: string[];
      warnings: unknown[];
      checks: Array<{ id: string; ok: boolean }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.scopeMode).toBe(ciBaseRef ? "pr-touched" : "all");
    expect(parsed.strictAll).toBe(!ciBaseRef);
    if (!ciBaseRef) {
      expect(parsed.warnings).toEqual([]);
    }
    expect(parsed.failedChecks).toEqual([]);
    expect(parsed.checks.map((c) => c.id)).toEqual([
      "file-size-ratchet",
      "sync-io-ratchet",
      "vague-names-ratchet",
      "code-health-ratchet",
      "diff-guards",
      "perf-scan",
    ]);
  });

  it("configures .github/workflows/code-ratchets.yml on ubuntu-slim with draft guard, concurrency, and minimal permissions", () => {
    const wfPath = path.join(
      DEFAULT_REPO_ROOT,
      ".github/workflows/code-ratchets.yml",
    );
    const raw = fs.readFileSync(wfPath, "utf8");
    expect(raw).not.toMatch(/CI_[A-Z_]*RUNNER/);

    interface CodeRatchetsWorkflow {
      permissions?: Record<string, string>;
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      on?: { pull_request?: { types?: string[] } };
      jobs?: Record<
        string,
        {
          if?: string;
          "runs-on"?: string;
          steps?: Array<{
            uses?: string;
            with?: Record<string, unknown>;
            run?: string;
            env?: Record<string, string>;
          }>;
        }
      >;
    }

    const wf = parseYaml(raw) as CodeRatchetsWorkflow;
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.concurrency?.group).toBe(
      "code-ratchets-${{ github.event.pull_request.number }}",
    );
    expect(wf.concurrency?.["cancel-in-progress"]).toBe(true);
    expect(wf.on?.pull_request?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
      "converted_to_draft",
    ]);
    const job = wf.jobs?.["code-ratchets"];
    expect(job?.["runs-on"]).toBe("ubuntu-slim");
    expect(job?.if).toBe("github.event.pull_request.draft != true");
    const checkoutStep = job?.steps?.find((s) =>
      String(s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkoutStep?.with).toEqual({
      "fetch-depth": 0,
      filter: "blob:none",
      "persist-credentials": false,
    });
    const runStep = job?.steps?.find((s) =>
      String(s.run ?? "").includes("scripts/ratchets/run-ratchets.mjs"),
    );
    expect(runStep).toBeDefined();
    expect(runStep?.env?.BASE_REF).toBe("${{ github.base_ref }}");
    expect(runStep?.run).toContain('"$GITHUB_STEP_SUMMARY"');
  });
});
