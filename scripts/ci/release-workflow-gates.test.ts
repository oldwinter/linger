import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { isValidVersion } from "../../apps/desktop/src/main/update-manifest.js";
import {
  renderLingerXReleaseNotes,
  renderPacksReleaseNotes,
} from "./changelog.mjs";
import {
  MAX_MAIN_RELEASE_ASSETS,
  expectedDeliverablesForVersion,
  expectedMainDeliverablesForVersion,
  verifyReleaseAssembly,
} from "./verify-release-assembly.mjs";
import { planChecks, readWorkspace } from "../check-plan.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflowsDir = path.join(repoRoot, ".github/workflows");
const actionsDir = path.join(repoRoot, ".github/actions");
const desktopReleaseScript = path.join(
  repoRoot,
  "scripts/ci/desktop-release.sh",
);
const catalogSource = path.join(
  repoRoot,
  "apps/desktop/scripts/optional-packs-catalog.mjs",
);

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  shell?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  uses?: string;
  "runs-on"?: unknown;
  needs?: string | string[];
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  env?: Record<string, unknown>;
  services?: Record<string, Record<string, unknown>>;
  strategy?: {
    matrix?: Record<string, unknown>;
  };
  defaults?: {
    run?: {
      shell?: string;
    };
  };
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  name?: string;
  "run-name"?: string;
  on?: Record<string, unknown>;
  jobs?: Record<string, WorkflowJob>;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(repoRoot, relPath), "utf8");
}

function readWorkflow(relPath: string): ParsedWorkflow {
  return parseYaml(readRepoFile(relPath)) as ParsedWorkflow;
}

function isMacosRunner(job: WorkflowJob): boolean {
  const runsOnText = JSON.stringify(job["runs-on"] ?? "").toLowerCase();
  if (runsOnText.includes("macos")) return true;
  if (runsOnText.includes("matrix.")) {
    const matrixText = JSON.stringify(job.strategy?.matrix ?? "").toLowerCase();
    if (matrixText.includes("macos")) return true;
  }
  return false;
}

function isBashStep(job: WorkflowJob, step: WorkflowStep): boolean {
  if (typeof step.run !== "string") return false;
  const rawShell = (step.shell ?? job.defaults?.run?.shell ?? "")
    .trim()
    .toLowerCase();
  if (rawShell) {
    return (
      rawShell === "bash" ||
      rawShell.startsWith("bash ") ||
      rawShell === "sh" ||
      rawShell.startsWith("sh ")
    );
  }
  const runsOnText = JSON.stringify(job["runs-on"] ?? "").toLowerCase();
  if (runsOnText.includes("windows")) return false;
  return true;
}

/**
 * Strips heredoc bodies (e.g. `<<'EOF' ... EOF`) so embedded Python, JS, SQL,
 * or Gradle snippets are not misparsed as Bash array expansions.
 */
function stripBashHeredocs(script: string): string {
  const lines = script.split(/\r?\n/);
  const output: string[] = [];
  let activeDelimiter: string | null = null;
  for (const line of lines) {
    if (activeDelimiter !== null) {
      if (line.trim() === activeDelimiter) {
        activeDelimiter = null;
      }
      output.push("");
      continue;
    }
    output.push(line);
    const heredoc = /<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))/.exec(line);
    if (heredoc) {
      activeDelimiter = heredoc[1] ?? heredoc[2] ?? heredoc[3] ?? null;
    }
  }
  return output.join("\n");
}

/**
 * Returns every unguarded empty-array expansion under `set -u` in a bash script.
 * Under macOS stock /bin/bash 3.2 with `set -u`, expanding an empty array via
 * `"${foo[@]}"` or `"${foo[*]}"` crashes with `unbound variable` unless guarded
 * via `${foo[@]+"${foo[@]}"}` or an enclosing `${#foo[@]} -gt 0` check.
 */
function findUnguardedEmptyArrayExpansions(script: string): string[] {
  if (!/\bset\s+-[A-Za-z]*u[A-Za-z]*\b|\bset\s+-o\s+nounset\b/.test(script)) {
    return [];
  }
  const stripped = stripBashHeredocs(script);
  const lines = stripped.split(/\r?\n/);
  const emptyArrays = new Set<string>();
  const violations: string[] = [];

  // Track active `if [ "${#arr[@]}" -gt 0 ]` length-guard blocks by nesting depth.
  const guardedByDepth: Array<Set<string>> = [];
  const activeGuarded = (arr: string): boolean =>
    guardedByDepth.some((set) => set.has(arr));

  for (const [idx, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Detect `if ...` blocks and whether the condition checks non-empty length of an array.
    if (/^if\b/.test(trimmed)) {
      const guarded = new Set<string>();
      for (const m of trimmed.matchAll(
        /\$\{#([A-Za-z_]\w*)\[[@*]\]\}["']?\s*(?:-gt\s*0|-ne\s*0|>\s*0|!=\s*0)/g,
      )) {
        if (m[1]) guarded.add(m[1]);
      }
      guardedByDepth.push(guarded);
    }

    // Track arrays declared empty: `foo=()` or `local foo=()`.
    for (const m of trimmed.matchAll(
      /(?:^|[;\s])(?:local\s+)?([A-Za-z_]\w*)=\(\s*\)/g,
    )) {
      if (m[1]) emptyArrays.add(m[1]);
    }

    // Check expansions of every empty-initialized array on this line.
    for (const arr of emptyArrays) {
      if (activeGuarded(arr)) continue;
      // Remove legitimate Bash 3.2 guards `${arr[@]+"${arr[@]}"}` / `${arr[@]:+...}`
      // and length queries `${#arr[@]}` before scanning for unguarded expansions.
      const withoutGuards = trimmed
        .replace(
          new RegExp(
            `\\$\\{${arr}\\[[@*]\\]:?\\+"\\$\\{${arr}\\[[@*]\\]\\}"\\}`,
            "g",
          ),
          "",
        )
        .replace(new RegExp(`\\$\\{${arr}\\[[@*]\\]:?\\+[^}]+\\}`, "g"), "")
        .replace(new RegExp(`\\$\\{#${arr}\\[[@*]\\]\\}`, "g"), "");

      const unguardedRe = new RegExp(`\\$\\{${arr}\\[[@*]\\]\\}`);
      if (unguardedRe.test(withoutGuards)) {
        violations.push(
          `line ${idx + 1}: unguarded expansion of empty-initialized array "${arr}" under set -u; use \${${arr}[@]+"\${${arr}[@]}"}`,
        );
      }
    }

    if (/(?:^|[;\s])fi(?:$|[;\s])/.test(trimmed) && guardedByDepth.length > 0) {
      guardedByDepth.pop();
    }
  }
  return violations;
}

function collectPythonArgparseFlags(scriptSource: string): {
  allFlags: Set<string>;
  requiredFlags: Set<string>;
} {
  const allFlags = new Set<string>();
  const requiredFlags = new Set<string>();
  const callRe = /parser\.add_argument\(([\s\S]*?)\)/g;
  for (const match of scriptSource.matchAll(callRe)) {
    const body = match[1] ?? "";
    const flags = [
      ...body.matchAll(/["'](--[A-Za-z0-9][A-Za-z0-9-]*)["']/g),
    ].map((m) => m[1] ?? "");
    const isRequired = /\brequired\s*=\s*True\b/.test(body);
    for (const flag of flags) {
      allFlags.add(flag);
      if (isRequired) requiredFlags.add(flag);
    }
  }
  return { allFlags, requiredFlags };
}

function collectNodeCliFlags(scriptSource: string): Set<string> {
  const flags = new Set<string>();
  for (const match of scriptSource.matchAll(
    /(?:===|case)\s*["'](--[A-Za-z0-9][A-Za-z0-9-]*)["']/g,
  )) {
    if (match[1]) flags.add(match[1]);
  }
  return flags;
}

function collectPowerShellParams(scriptSource: string): {
  allParams: Set<string>;
  mandatoryParams: Set<string>;
} {
  const paramBlock = /param\s*\(([\s\S]*?)\n\)/i.exec(scriptSource)?.[1] ?? "";
  const allParams = new Set<string>();
  const mandatoryParams = new Set<string>();
  for (const line of paramBlock.split(/\r?\n/)) {
    const m = /\$([A-Za-z_]\w*)/.exec(line);
    if (!m?.[1]) continue;
    const lower = m[1].toLowerCase();
    allParams.add(lower);
    if (/\[Parameter\([^\]]*Mandatory/i.test(line)) {
      mandatoryParams.add(lower);
    }
  }
  return { allParams, mandatoryParams };
}

function collectDesktopReleaseSubcommands(scriptSource: string): Set<string> {
  const dispatch = /case "\$command" in([\s\S]*?)esac/.exec(scriptSource)?.[1];
  const subcommands = new Set<string>();
  for (const match of (dispatch ?? "").matchAll(/^\s*([a-z][a-z0-9-]*)\)/gm)) {
    if (match[1]) subcommands.add(match[1]);
  }
  return subcommands;
}

/**
 * Joins bash line continuations (`\\\n`) and collects array-variable flag values
 * defined in the same step so invocations like `python3 script.py "${args[@]}"`
 * or `${sign_args[@]+"${sign_args[@]}"}` can be validated statically.
 */
function extractStepArrayFlags(script: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const arrayAssignRe = /\b([A-Za-z_]\w*)\+?=\(([\s\S]*?)\)/g;
  for (const match of script.matchAll(arrayAssignRe)) {
    const name = match[1];
    const body = match[2] ?? "";
    if (!name) continue;
    const flags = [
      ...body.matchAll(/(?:^|[\s"'])(--[A-Za-z0-9][A-Za-z0-9-]*)/g),
    ]
      .map((m) => m[1] ?? "")
      .filter(Boolean);
    const existing = map.get(name) ?? [];
    map.set(name, [...existing, ...flags]);
  }
  // Also track simple flag variables such as `sign_flag="--require-signature"`.
  for (const match of script.matchAll(
    /\b([A-Za-z_]\w*)=["'](--[A-Za-z0-9][A-Za-z0-9-]*)["']/g,
  )) {
    const name = match[1];
    const flag = match[2];
    if (!name || !flag) continue;
    const existing = map.get(name) ?? [];
    map.set(name, [...existing, flag]);
  }
  return map;
}

function extractCommandInvocations(
  script: string,
  targetPath: string,
): Array<{ commandLine: string; flags: string[] }> {
  const joined = script.replace(/\\\r?\n\s*/g, " ");
  const arrayFlags = extractStepArrayFlags(script);
  const invocations: Array<{ commandLine: string; flags: string[] }> = [];
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lineRe = new RegExp(`^.*\\b${escaped}\\b(.*)$`, "gm");
  for (const match of joined.matchAll(lineRe)) {
    const line = match[0] ?? "";
    if (line.trim().startsWith("#")) continue;
    const argsPart = match[1] ?? "";
    const flags: string[] = [];
    for (const fm of argsPart.matchAll(
      /(?:^|\s)(--[A-Za-z0-9][A-Za-z0-9-]*)(?=\s|=|$)/g,
    )) {
      if (fm[1]) flags.push(fm[1]);
    }
    for (const am of argsPart.matchAll(/\$\{?([A-Za-z_]\w*)(?:\[[@*]\])?/g)) {
      const varName = am[1];
      if (varName && arrayFlags.has(varName)) {
        flags.push(...(arrayFlags.get(varName) ?? []));
      }
    }
    invocations.push({ commandLine: line.trim(), flags });
  }
  return invocations;
}

function sanitizeGitHubExpressionsForBash(script: string): string {
  return script.replace(/\$\{\{[\s\S]*?\}\}/g, "__GHA_EXPR__");
}

function listFilesRecursive(dir: string, suffix: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__") continue;
      found.push(...listFilesRecursive(full, suffix));
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      found.push(full);
    }
  }
  return found.sort();
}

function createReleaseFixtures(releaseDir: string, version: string): void {
  mkdirSync(releaseDir, { recursive: true });
  for (const name of expectedDeliverablesForVersion(version)) {
    const content =
      name === "voice-pack-manifest-arm64-v8a.json"
        ? `{"apk_filename":"LingerX-${version}-android-arm64-voice-pack.apk"}\n`
        : `fixture:${name}\n`;
    writeFileSync(path.join(releaseDir, name), content);
  }
}

describe("Release workflow & packaging static gates", () => {
  it("guards empty-array expansions under set -u across macOS jobs and fork workflows (Bash 3.2 compatibility)", () => {
    // Prove the detector catches the exact v0.6.0 macOS Bash 3.2 regression.
    const buggy = [
      "set -euo pipefail",
      "sign_args=()",
      'python3 apps/desktop/packaging/mac/package.py "${sign_args[@]}"',
    ].join("\n");
    expect(findUnguardedEmptyArrayExpansions(buggy).length).toBeGreaterThan(0);

    const fixed = [
      "set -euo pipefail",
      "sign_args=()",
      'python3 apps/desktop/packaging/mac/package.py ${sign_args[@]+"${sign_args[@]}"}',
    ].join("\n");
    expect(findUnguardedEmptyArrayExpansions(fixed)).toEqual([]);

    const lengthGuarded = [
      "set -euo pipefail",
      "missing=()",
      'if [ "${#missing[@]}" -gt 0 ]; then',
      '  echo "missing: ${missing[*]}"',
      "fi",
    ].join("\n");
    expect(findUnguardedEmptyArrayExpansions(lengthGuarded)).toEqual([]);

    const forkStrictWorkflows = new Set([
      "release.yml",
      "release-channels.yml",
      "computer-go-race-stress.yml",
      "web-installer.yml",
      "mobile-ci.yml",
      "evolution-ratchet.yml",
    ]);

    const workflowFiles = readdirSync(workflowsDir)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .sort();
    expect(workflowFiles.length).toBeGreaterThan(0);

    for (const fileName of workflowFiles) {
      const workflow = readWorkflow(`.github/workflows/${fileName}`);
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        const mustCheck =
          isMacosRunner(job) || forkStrictWorkflows.has(fileName);
        if (!mustCheck) continue;
        for (const [stepIndex, step] of (job.steps ?? []).entries()) {
          if (!isBashStep(job, step) || !step.run) continue;
          const issues = findUnguardedEmptyArrayExpansions(step.run);
          expect(
            issues,
            `.github/workflows/${fileName} jobs.${jobId}.steps[${stepIndex}] (${step.name ?? "unnamed"}) has Bash 3.2 unsafe empty-array expansions`,
          ).toEqual([]);
        }
      }
    }

    // Also scan composite actions under .github/actions/*/action.yml.
    for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const actionPath = path.join(actionsDir, entry.name, "action.yml");
      if (!existsSync(actionPath)) continue;
      const action = parseYaml(readFileSync(actionPath, "utf8")) as {
        runs?: { steps?: WorkflowStep[] };
      };
      for (const [stepIndex, step] of (action.runs?.steps ?? []).entries()) {
        if (!step.run || (step.shell && step.shell !== "bash")) continue;
        const issues = findUnguardedEmptyArrayExpansions(step.run);
        expect(
          issues,
          `.github/actions/${entry.name}/action.yml steps[${stepIndex}] (${step.name ?? "unnamed"})`,
        ).toEqual([]);
      }
    }
  });

  it("validates every CLI flag passed from release.yml against each script's declared interface", () => {
    const releaseYml = readWorkflow(".github/workflows/release.yml");
    const desktopBuildAction = parseYaml(
      readRepoFile(".github/actions/desktop-build/action.yml"),
    ) as { runs?: { steps?: WorkflowStep[] } };

    const allReleaseRuns = Object.entries(releaseYml.jobs ?? {}).flatMap(
      ([jobId, job]) =>
        (job.steps ?? [])
          .filter((step) => typeof step.run === "string")
          .map((step, index) => ({
            location: `release.yml jobs.${jobId}.steps[${index}] (${step.name ?? "unnamed"})`,
            run: step.run ?? "",
          })),
    );

    // 1. apps/desktop/packaging/mac/package.py (invoked directly by release.yml or via desktop-release.sh)
    const macPackageSpec = collectPythonArgparseFlags(
      readRepoFile("apps/desktop/packaging/mac/package.py"),
    );
    const desktopReleaseText = readRepoFile("scripts/ci/desktop-release.sh");
    const packageDarwinMatch = /^package_darwin\(\)\s*\{[\s\S]*?^\}/m.exec(
      desktopReleaseText,
    );
    expect(
      packageDarwinMatch?.[0],
      "scripts/ci/desktop-release.sh should define package_darwin()",
    ).toBeTruthy();
    const macPackageRuns = [
      ...allReleaseRuns,
      {
        location: "scripts/ci/desktop-release.sh (package_darwin)",
        run: packageDarwinMatch?.[0] ?? "",
      },
    ];
    let macPackageCount = 0;
    for (const step of macPackageRuns) {
      for (const inv of [
        ...extractCommandInvocations(
          step.run,
          "apps/desktop/packaging/mac/package.py",
        ),
        ...extractCommandInvocations(step.run, "packaging/mac/package.py"),
      ]) {
        macPackageCount += 1;
        for (const flag of inv.flags) {
          expect(
            macPackageSpec.allFlags.has(flag),
            `${step.location}: mac/package.py does not declare flag ${flag} (declared: ${[...macPackageSpec.allFlags].sort().join(", ")})`,
          ).toBe(true);
        }
      }
    }
    expect(macPackageCount).toBeGreaterThan(0);

    // 2. scripts/ci/desktop-release.sh (in release.yml and desktop-build/action.yml)
    const desktopReleaseSubcommands = collectDesktopReleaseSubcommands(
      readRepoFile("scripts/ci/desktop-release.sh"),
    );
    const desktopReleaseRuns = [
      ...allReleaseRuns,
      ...(desktopBuildAction.runs?.steps ?? [])
        .filter((step) => typeof step.run === "string")
        .map((step, index) => ({
          location: `desktop-build/action.yml steps[${index}] (${step.name ?? "unnamed"})`,
          run: step.run ?? "",
        })),
    ];
    let desktopReleaseCount = 0;
    for (const step of desktopReleaseRuns) {
      for (const inv of extractCommandInvocations(
        step.run,
        "scripts/ci/desktop-release.sh",
      )) {
        desktopReleaseCount += 1;
        const subMatch =
          /scripts\/ci\/desktop-release\.sh\s+([a-z][a-z0-9-]*)/.exec(
            inv.commandLine,
          );
        expect(
          subMatch?.[1],
          `${step.location}: missing desktop-release.sh subcommand in "${inv.commandLine}"`,
        ).toBeTruthy();
        expect(
          desktopReleaseSubcommands.has(subMatch?.[1] ?? ""),
          `${step.location}: unknown desktop-release.sh subcommand "${subMatch?.[1]}"`,
        ).toBe(true);
      }
    }
    expect(desktopReleaseCount).toBeGreaterThanOrEqual(4);

    // 3. scripts/ci/windows-desktop-smoke.ps1
    const winSmokeSpec = collectPowerShellParams(
      readRepoFile("scripts/ci/windows-desktop-smoke.ps1"),
    );
    let winSmokeCount = 0;
    for (const step of allReleaseRuns) {
      for (const inv of extractCommandInvocations(
        step.run,
        "scripts/ci/windows-desktop-smoke.ps1",
      )) {
        winSmokeCount += 1;
        const passed = [
          ...inv.commandLine.matchAll(/windows-desktop-smoke\.ps1[\s\S]*$/g),
        ]
          .flatMap((m) => [...m[0].matchAll(/\s-([A-Za-z][A-Za-z0-9_]*)\b/g)])
          .map((m) => (m[1] ?? "").toLowerCase());
        expect(passed.length).toBeGreaterThan(0);
        for (const param of passed) {
          expect(
            winSmokeSpec.allParams.has(param),
            `${step.location}: windows-desktop-smoke.ps1 does not declare -${param}`,
          ).toBe(true);
        }
        for (const mandatory of winSmokeSpec.mandatoryParams) {
          expect(
            passed,
            `${step.location}: windows-desktop-smoke.ps1 missing mandatory -${mandatory}`,
          ).toContain(mandatory);
        }
      }
    }
    expect(winSmokeCount).toBeGreaterThan(0);

    // 4. Node helper scripts called by release.yml
    const nodeFlagScripts = [
      "scripts/ci/verify-release-assembly.mjs",
      "scripts/ci/prune-actions-caches.mjs",
    ];
    for (const relPath of nodeFlagScripts) {
      const declared = collectNodeCliFlags(readRepoFile(relPath));
      let count = 0;
      for (const step of allReleaseRuns) {
        for (const inv of extractCommandInvocations(step.run, relPath)) {
          count += 1;
          for (const flag of inv.flags) {
            expect(
              declared.has(flag),
              `${step.location}: ${relPath} does not declare flag ${flag}`,
            ).toBe(true);
          }
        }
      }
      expect(
        count,
        `Expected ${relPath} to be called by release.yml`,
      ).toBeGreaterThan(0);
    }
  });

  it("enforces release.yml and release-channels.yml dry_run safety invariants", () => {
    const releaseYml = readWorkflow(".github/workflows/release.yml");
    const channelsYml = readWorkflow(".github/workflows/release-channels.yml");

    // 1. workflow_dispatch inputs: dry_run defaults true; version is optional for dry_run.
    const dispatch = releaseYml.on?.workflow_dispatch as
      | {
          inputs?: Record<
            string,
            { type?: string; default?: unknown; required?: boolean }
          >;
        }
      | undefined;
    expect(dispatch?.inputs?.dry_run?.type).toBe("boolean");
    expect(dispatch?.inputs?.dry_run?.default).toBe(true);
    expect(dispatch?.inputs?.version?.required).toBe(false);
    expect(releaseYml["run-name"]).toContain("[dry-run]");

    // 2. prepare job strictly forces dry_run=false on tag pushes and publish=false on dry_run.
    const prepare = releaseYml.jobs?.prepare;
    expect(prepare?.outputs?.dry_run).toBe(
      "${{ steps.version.outputs.dry_run }}",
    );
    expect(prepare?.outputs?.publish).toBe(
      "${{ steps.version.outputs.publish }}",
    );
    const prepareRun = (prepare?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    const versionStep = (prepare?.steps ?? []).find((s) => s.id === "version");
    expect(
      String(versionStep?.env?.INPUT_VERSION ?? ""),
      "INPUT_VERSION must not fall back to github.ref_name when workflow_dispatch omits inputs.version",
    ).not.toContain("github.ref_name");
    expect(String(versionStep?.env?.REF_NAME ?? "")).toContain(
      "github.ref_name",
    );
    expect(prepareRun).toContain('if [ "$EVENT_NAME" = "push" ]; then');
    expect(prepareRun).toContain("DRY_RUN=false");
    expect(prepareRun).toContain("PUBLISH=true");
    expect(prepareRun).toContain('INPUT="$REF_NAME"');
    expect(prepareRun).toContain('if [ "$INPUT_DRY_RUN" = "true" ]; then');
    expect(prepareRun).toContain("DRY_RUN=true");
    expect(prepareRun).toContain("PUBLISH=false");
    expect(prepareRun).toContain('INPUT="0.0.0-dryrun.${GITHUB_SHA:0:6}"');
    expect(prepareRun).toContain(
      'node scripts/ci/changelog.mjs validate --require-version "$RELEASE_VERSION"',
    );

    // Synthetic dry-run version satisfies desktop-release.sh, SemVer, HFS+ alias <= 27 chars, Windows PE, and Android versionCode.
    const syntheticVersion = "0.0.0-dryrun.b97d1b";
    expect(isValidVersion(syntheticVersion)).toBe(true);
    expect(`LingerX ${syntheticVersion}`.length).toBeLessThanOrEqual(27);
    const versionOut = execFileSync(
      "bash",
      [desktopReleaseScript, "version", syntheticVersion],
      { encoding: "utf8" },
    );
    expect(versionOut).toBe(
      `tag=v${syntheticVersion}\nversion=${syntheticVersion}\nprerelease=true\n`,
    );

    // 3. release job runs on dry_run=true, never mutates releases/tags, and uploads 3-day verification artifact.
    const releaseJob = releaseYml.jobs?.release;
    expect(releaseJob?.if).toContain("needs.prepare.outputs.publish == 'true'");
    expect(releaseJob?.if).toContain("needs.prepare.outputs.dry_run == 'true'");

    const releaseSteps = releaseJob?.steps ?? [];
    const buildChangelogStep = releaseSteps.find((step) =>
      (step.run ?? "").includes("scripts/ci/changelog.mjs build"),
    );
    expect(buildChangelogStep?.run ?? "").toContain(
      'node scripts/ci/changelog.mjs validate --require-version "$RELEASE_VERSION"',
    );
    expect(buildChangelogStep?.env?.RELEASE_PRERELEASE).toBe(
      "${{ needs.prepare.outputs.prerelease }}",
    );
    const mutatingRe =
      /\b(?:github-(?:packs-)?release|gh\s+release\s+(?:create|edit|upload|delete)|git\s+push)\b/;
    const mutatingSteps = releaseSteps.filter((step) =>
      mutatingRe.test(step.run ?? ""),
    );
    expect(mutatingSteps.length).toBeGreaterThan(0);
    for (const step of mutatingSteps) {
      expect(
        step.if ?? "",
        `Step "${step.name ?? "unnamed"}" mutates GitHub Releases and must require publish==true and dry_run!=true`,
      ).toContain("needs.prepare.outputs.publish == 'true'");
      expect(
        step.if ?? "",
        `Step "${step.name ?? "unnamed"}" mutates GitHub Releases and must require dry_run!=true`,
      ).toContain("needs.prepare.outputs.dry_run != 'true'");
      expect(step.run ?? "").toContain(
        'if [ "$RELEASE_DRY_RUN" = "true" ]; then',
      );
    }

    const dryRunUpload = releaseSteps.find(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        String(step.with?.name ?? "").startsWith(
          "release-dry-run-verification-",
        ),
    );
    expect(dryRunUpload).toBeDefined();
    expect(dryRunUpload?.if).toBe("needs.prepare.outputs.dry_run == 'true'");
    expect(dryRunUpload?.with?.["retention-days"]).toBe(3);

    // 4. release-channels.yml skips [dry-run] LingerX Release workflow_run completions.
    const promoteIf = channelsYml.jobs?.["promote-channels"]?.if ?? "";
    expect(promoteIf).toContain("display_title");
    expect(promoteIf).toContain("[dry-run]");

    // 5. desktop-release.sh github-release itself fails closed when RELEASE_DRY_RUN=true.
    const root = makeTempDir("linger-dryrun-guard-");
    const releaseDir = path.join(root, "release");
    const binDir = path.join(root, "bin");
    const ghCalledFlag = path.join(root, "gh-called");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      path.join(binDir, "gh"),
      `#!/usr/bin/env bash\ntouch "${ghCalledFlag}"\nexit 0\n`,
    );
    chmodSync(path.join(binDir, "gh"), 0o755);
    createReleaseFixtures(releaseDir, syntheticVersion);
    writeFileSync(path.join(releaseDir, "SHA256SUMS.txt"), "deadbeef  file\n");

    const blocked = spawnSync(
      "bash",
      [
        desktopReleaseScript,
        "github-release",
        releaseDir,
        `v${syntheticVersion}`,
        syntheticVersion,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GH_TOKEN: "dummy-token",
          RELEASE_DRY_RUN: "true",
        },
      },
    );
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("RELEASE_DRY_RUN=true");
    expect(existsSync(ghCalledFlag)).toBe(false);
  });

  it("verifies signed and unsigned dry-run release assembly contracts via verify-release-assembly.mjs", () => {
    const root = makeTempDir("linger-verify-assembly-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey
      .export({ type: "pkcs8", format: "pem" })
      .toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const scriptCopy = path.join(root, "scripts/ci/desktop-release.sh");
    mkdirSync(path.dirname(scriptCopy), { recursive: true });
    writeFileSync(scriptCopy, readFileSync(desktopReleaseScript), {
      mode: 0o755,
    });
    const updateManifestStub = path.join(
      root,
      "apps/desktop/src/main/update-manifest.ts",
    );
    mkdirSync(path.dirname(updateManifestStub), { recursive: true });
    writeFileSync(
      updateManifestStub,
      `export const UPDATE_PUBLIC_KEY = \`${pubPem}\`;\n`,
    );
    const catalogDest = path.join(
      root,
      "apps/desktop/scripts/optional-packs-catalog.mjs",
    );
    mkdirSync(path.dirname(catalogDest), { recursive: true });
    writeFileSync(catalogDest, readFileSync(catalogSource));

    const version = "0.0.0-dryrun.b97d1b";
    const releaseDir = path.join(root, "release");
    createReleaseFixtures(releaseDir, version);

    // Unsigned dry-run path (no DESKTOP_UPDATE_KEY): writes Schema 2 manifest.json without .sig.
    const conflict = spawnSync(
      "bash",
      [scriptCopy, "manifest", releaseDir, version],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          DESKTOP_REQUIRE_UPDATE_KEY: "true",
          DESKTOP_DRY_RUN_UNSIGNED_MANIFEST: "true",
        },
      },
    );
    expect(conflict.status).not.toBe(0);

    execFileSync("bash", [scriptCopy, "manifest", releaseDir, version], {
      env: { ...process.env, DESKTOP_DRY_RUN_UNSIGNED_MANIFEST: "true" },
      encoding: "utf8",
    });
    expect(existsSync(path.join(releaseDir, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(releaseDir, "manifest.json.sig"))).toBe(false);
    execFileSync("bash", [scriptCopy, "checksums", releaseDir, version], {
      encoding: "utf8",
    });

    const unsignedResult = verifyReleaseAssembly({
      dir: releaseDir,
      version,
      dryRun: true,
      allowUnsignedDryRun: true,
      publicKeyPem: pubPem,
    });
    expect(unsignedResult.ok).toBe(true);
    expect(unsignedResult.deliverableCount).toBe(24);
    expect(unsignedResult.signatureStatus).toBe("skipped-dry-run-no-key");
    expect(unsignedResult.componentIds).toEqual([
      "core",
      "voice",
      "computer-use",
      "windows-shell",
    ]);

    // Refuses unsigned manifest when signature is required.
    expect(() =>
      verifyReleaseAssembly({
        dir: releaseDir,
        version,
        dryRun: true,
        allowUnsignedDryRun: false,
        publicKeyPem: pubPem,
      }),
    ).toThrow(/manifest\.json\.sig/);

    // Signed path (with key): verifies Ed25519 signature + full Schema 2 parity.
    const keyFile = path.join(root, "update.pem");
    writeFileSync(keyFile, privPem, { mode: 0o600 });
    execFileSync("bash", [scriptCopy, "manifest", releaseDir, version], {
      env: {
        ...process.env,
        DESKTOP_UPDATE_KEY: keyFile,
        DESKTOP_REQUIRE_UPDATE_KEY: "true",
      },
      encoding: "utf8",
    });
    execFileSync("bash", [scriptCopy, "checksums", releaseDir, version], {
      encoding: "utf8",
    });
    const signedResult = verifyReleaseAssembly({
      dir: releaseDir,
      version,
      dryRun: true,
      allowUnsignedDryRun: false,
      publicKeyPem: pubPem,
    });
    expect(signedResult.ok).toBe(true);
    expect(signedResult.signatureStatus).toBe("verified");

    // Enforces <= 10 MB Web Installer ceiling.
    expect(() =>
      verifyReleaseAssembly({
        dir: releaseDir,
        version,
        dryRun: true,
        allowUnsignedDryRun: false,
        publicKeyPem: pubPem,
        maxWebInstallerBytes: 5,
      }),
    ).toThrow(/ceiling/);

    // Plan A split-tag assembly contract (<= 10 main assets, 19 packs assets, isolated checksums, notes contract).
    const splitStaging = path.join(root, "split-staging");
    const splitMain = path.join(root, "split-main");
    const splitPacks = path.join(root, "split-packs");
    createReleaseFixtures(splitStaging, version);
    writeFileSync(
      path.join(splitStaging, "changelog.json"),
      JSON.stringify({
        schema: 1,
        generatedAt: "2026-12-15T00:00:00.000Z",
        releases: [],
      }),
    );
    execFileSync("bash", [scriptCopy, "manifest", splitStaging, version], {
      env: {
        ...process.env,
        DESKTOP_UPDATE_KEY: keyFile,
        DESKTOP_REQUIRE_UPDATE_KEY: "true",
        DESKTOP_PACKS_TAG: `packs-v${version}`,
      },
      encoding: "utf8",
    });
    execFileSync(
      "bash",
      [scriptCopy, "partition", splitStaging, splitMain, splitPacks, version],
      { encoding: "utf8" },
    );
    execFileSync("bash", [scriptCopy, "checksums", splitMain, version], {
      encoding: "utf8",
    });
    execFileSync("bash", [scriptCopy, "checksums-packs", splitPacks, version], {
      encoding: "utf8",
    });
    const mainNotesPath = path.join(root, "RELEASE_NOTES.md");
    const packsNotesPath = path.join(root, "PACKS_RELEASE_NOTES.md");
    writeFileSync(
      mainNotesPath,
      renderLingerXReleaseNotes(null, {
        version,
        tag: `v${version}`,
        packsTag: `packs-v${version}`,
        prerelease: true,
      }),
    );
    writeFileSync(
      packsNotesPath,
      renderPacksReleaseNotes({
        version,
        tag: `v${version}`,
        packsTag: `packs-v${version}`,
      }),
    );

    const splitResult = verifyReleaseAssembly({
      mainDir: splitMain,
      packsDir: splitPacks,
      version,
      tag: `v${version}`,
      packsTag: `packs-v${version}`,
      notesFile: mainNotesPath,
      packsNotesFile: packsNotesPath,
      dryRun: true,
      allowUnsignedDryRun: false,
      publicKeyPem: pubPem,
    });
    expect(splitResult.ok).toBe(true);
    expect(splitResult.layout).toBe("split");
    expect(splitResult.mainAssetCount).toBeLessThanOrEqual(
      MAX_MAIN_RELEASE_ASSETS,
    );
    expect(splitResult.mainAssetCount).toBe(10);
    expect(splitResult.packsAssetCount).toBe(19);
    expect(splitResult.manifestPackageKeys).not.toContain("darwin-arm64-zst");
    expect(splitResult.manifestPackageKeys).not.toContain("linux-x64-zst");

    // Rejects any auxiliary asset leaking into mainDir.
    writeFileSync(
      path.join(
        splitMain,
        `LingerX-${version}-optional-voice-linux-x64.tar.zst`,
      ),
      "leak",
    );
    expect(() =>
      verifyReleaseAssembly({
        mainDir: splitMain,
        packsDir: splitPacks,
        version,
        tag: `v${version}`,
        packsTag: `packs-v${version}`,
        dryRun: true,
        allowUnsignedDryRun: false,
        publicKeyPem: pubPem,
      }),
    ).toThrow(/forbidden auxiliary assets/);

    // Stable production assembly (`dryRun: false`, `X.Y.Z`) requires target version in changelog.json.
    const stableVersion = "0.10.2";
    const stableStaging = path.join(root, "stable-staging");
    const stableMain = path.join(root, "stable-main");
    const stablePacks = path.join(root, "stable-packs");
    createReleaseFixtures(stableStaging, stableVersion);
    writeFileSync(
      path.join(stableStaging, "changelog.json"),
      JSON.stringify({
        schema: 1,
        generatedAt: "2026-12-20T00:00:00.000Z",
        releases: [
          {
            version: "0.10.0",
            publishedAt: "2026-12-19",
            zh: { headline: "0.10.0", highlights: [], fixes: ["fix"] },
            en: { headline: "0.10.0", highlights: [], fixes: ["fix"] },
          },
        ],
      }),
    );
    execFileSync(
      "bash",
      [scriptCopy, "manifest", stableStaging, stableVersion],
      {
        env: {
          ...process.env,
          DESKTOP_UPDATE_KEY: keyFile,
          DESKTOP_REQUIRE_UPDATE_KEY: "true",
          DESKTOP_PACKS_TAG: `packs-v${stableVersion}`,
        },
        encoding: "utf8",
      },
    );
    execFileSync(
      "bash",
      [
        scriptCopy,
        "partition",
        stableStaging,
        stableMain,
        stablePacks,
        stableVersion,
      ],
      { encoding: "utf8" },
    );
    execFileSync("bash", [scriptCopy, "checksums", stableMain, stableVersion], {
      encoding: "utf8",
    });
    execFileSync(
      "bash",
      [scriptCopy, "checksums-packs", stablePacks, stableVersion],
      { encoding: "utf8" },
    );
    expect(() =>
      verifyReleaseAssembly({
        mainDir: stableMain,
        packsDir: stablePacks,
        version: stableVersion,
        tag: `v${stableVersion}`,
        packsTag: `packs-v${stableVersion}`,
        dryRun: false,
        allowUnsignedDryRun: false,
        publicKeyPem: pubPem,
      }),
    ).toThrow(/missing an entry for stable release 0\.10\.2/);

    // Adding the 0.10.2 entry and updating checksums satisfies the production gate.
    writeFileSync(
      path.join(stableMain, "changelog.json"),
      JSON.stringify({
        schema: 1,
        generatedAt: "2026-12-20T00:00:00.000Z",
        releases: [
          {
            version: "0.10.2",
            publishedAt: "2026-12-20",
            zh: { headline: "0.10.2", highlights: [], fixes: ["fix"] },
            en: { headline: "0.10.2", highlights: [], fixes: ["fix"] },
          },
        ],
      }),
    );
    execFileSync("bash", [scriptCopy, "checksums", stableMain, stableVersion], {
      encoding: "utf8",
    });
    const stableOk = verifyReleaseAssembly({
      mainDir: stableMain,
      packsDir: stablePacks,
      version: stableVersion,
      tag: `v${stableVersion}`,
      packsTag: `packs-v${stableVersion}`,
      dryRun: false,
      allowUnsignedDryRun: false,
      publicKeyPem: pubPem,
    });
    expect(stableOk.ok).toBe(true);

    // Single-release main-dir contract (<= 10 assets, 6 core deliverables, zero packs-v* clutter).
    const singleVersion = "0.10.5";
    const singleDir = path.join(root, "single-main");
    mkdirSync(singleDir, { recursive: true });
    for (const name of expectedMainDeliverablesForVersion(singleVersion)) {
      writeFileSync(path.join(singleDir, name), `fixture:${name}\n`);
    }
    writeFileSync(
      path.join(singleDir, "changelog.json"),
      JSON.stringify({
        schema: 1,
        generatedAt: "2026-12-20T00:00:00.000Z",
        releases: [
          {
            version: singleVersion,
            publishedAt: "2026-12-20",
            zh: { headline: "0.10.5", highlights: [], fixes: ["fix"] },
            en: { headline: "0.10.5", highlights: [], fixes: ["fix"] },
          },
        ],
      }),
    );
    execFileSync("bash", [scriptCopy, "manifest", singleDir, singleVersion], {
      env: {
        ...process.env,
        DESKTOP_UPDATE_KEY: keyFile,
        DESKTOP_REQUIRE_UPDATE_KEY: "true",
      },
      encoding: "utf8",
    });
    execFileSync("bash", [scriptCopy, "checksums", singleDir, singleVersion], {
      encoding: "utf8",
    });
    const singleNotesPath = path.join(root, "SINGLE_RELEASE_NOTES.md");
    writeFileSync(
      singleNotesPath,
      renderLingerXReleaseNotes(null, {
        version: singleVersion,
        tag: `v${singleVersion}`,
      }),
    );
    const singleResult = verifyReleaseAssembly({
      mainDir: singleDir,
      version: singleVersion,
      tag: `v${singleVersion}`,
      notesFile: singleNotesPath,
      dryRun: false,
      allowUnsignedDryRun: false,
      publicKeyPem: pubPem,
    });
    expect(singleResult.ok).toBe(true);
    expect(singleResult.layout).toBe("single");
    expect(singleResult.deliverableCount).toBe(6);
    expect(singleResult.mainAssetCount).toBe(10);
    expect(singleResult.componentIds).toEqual([]);
    expect(singleResult.manifestPackageKeys).toEqual([
      "darwin-arm64",
      "linux-x64",
      "win32-x64",
      "win32-x64-archive",
    ]);

    // Rejects legacy packs links in single-release notes.
    const badSingleNotesPath = path.join(root, "BAD_SINGLE_NOTES.md");
    writeFileSync(
      badSingleNotesPath,
      renderLingerXReleaseNotes(null, {
        version: singleVersion,
        tag: `v${singleVersion}`,
        packsTag: `packs-v${singleVersion}`,
      }),
    );
    expect(() =>
      verifyReleaseAssembly({
        mainDir: singleDir,
        version: singleVersion,
        tag: `v${singleVersion}`,
        notesFile: badSingleNotesPath,
        dryRun: false,
        allowUnsignedDryRun: false,
        publicKeyPem: pubPem,
      }),
    ).toThrow(/Single-release notes must not reference/);
  });

  it("passes bash -n on every extracted bash run block in release workflows and py_compile on all packaging Python scripts", () => {
    let checkedBashBlocks = 0;
    for (const relPath of [
      ".github/workflows/release.yml",
      ".github/workflows/release-channels.yml",
      ".github/workflows/computer-go-race-stress.yml",
      ".github/workflows/p0-agent-runtime-gate.yml",
    ]) {
      const workflow = readWorkflow(relPath);
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        for (const [index, step] of (job.steps ?? []).entries()) {
          if (!isBashStep(job, step) || !step.run) continue;
          checkedBashBlocks += 1;
          const sanitized = sanitizeGitHubExpressionsForBash(step.run);
          const result = spawnSync("bash", ["-n"], {
            input: sanitized,
            encoding: "utf8",
          });
          expect(
            result.status,
            `bash -n failed for ${relPath} jobs.${jobId}.steps[${index}] (${step.name ?? "unnamed"}):\n${result.stderr}`,
          ).toBe(0);
        }
      }
    }
    expect(checkedBashBlocks).toBeGreaterThanOrEqual(15);

    const pythonScripts = [
      ...listFilesRecursive(
        path.join(repoRoot, "apps/desktop/packaging"),
        ".py",
      ),
      ...listFilesRecursive(
        path.join(repoRoot, "apps/web-installer/scripts"),
        ".py",
      ),
    ];
    expect(pythonScripts.length).toBeGreaterThanOrEqual(5);

    const compileOutDir = makeTempDir("linger-py-compile-");
    const compileCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        [
          "import os, py_compile, sys",
          "out_dir = sys.argv[1]",
          "for idx, src in enumerate(sys.argv[2:]):",
          "    py_compile.compile(src, cfile=os.path.join(out_dir, f'{idx}.pyc'), doraise=True)",
        ].join("\n"),
        compileOutDir,
        ...pythonScripts,
      ],
      { encoding: "utf8" },
    );
    expect(
      compileCheck.status,
      `python3 py_compile failed:\n${compileCheck.stderr}`,
    ).toBe(0);
  });

  it("wires actionlint + shellcheck in repository-gate and nightly computer-go-race-stress.yml", () => {
    const ciYml = readWorkflow(".github/workflows/ci.yml");
    const repoGateRuns = (ciYml.jobs?.["repository-gate"]?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(repoGateRuns).toContain("scripts/ci/check-workflows.sh");

    const checkWorkflowsSh = readRepoFile("scripts/ci/check-workflows.sh");
    expect(checkWorkflowsSh).toContain("ACTIONLINT_VERSION=");
    expect(checkWorkflowsSh).toContain("ACTIONLINT_SHA256_LINUX_AMD64=");
    expect(checkWorkflowsSh).toContain("-shellcheck");

    const stressYml = readWorkflow(
      ".github/workflows/computer-go-race-stress.yml",
    );
    expect(stressYml.on?.schedule).toBeDefined();
    expect(stressYml.on?.workflow_dispatch).toBeDefined();
    expect(stressYml.on?.pull_request).toBeUndefined();
    expect(stressYml.on?.push).toBeUndefined();
    const stressRuns = (stressYml.jobs?.["race-stress"]?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(stressRuns).toContain("go test -race");
    expect(stressRuns).toContain('-count="$STRESS_COUNT"');
    const matrixJson = JSON.stringify(
      stressYml.jobs?.["race-stress"]?.strategy?.matrix ?? {},
    );
    expect(matrixJson).toContain("./internal/daemon/...");
    expect(matrixJson).toContain("./internal/linger/mcpproxy/...");
  });

  it("wires the P0 Agent Runtime OS sandbox & E2E pre-flight gate into PR CI and both release workflows", () => {
    const p0Gate = readWorkflow(".github/workflows/p0-agent-runtime-gate.yml");
    expect(p0Gate.on?.workflow_call).toBeDefined();
    expect(p0Gate.on?.workflow_dispatch).toBeDefined();
    const macJob = p0Gate.jobs?.["p0-agent-runtime-macos"];
    const linuxJob = p0Gate.jobs?.["p0-agent-runtime-linux"];
    expect(macJob && isMacosRunner(macJob)).toBe(true);
    expect(String(linuxJob?.["runs-on"] ?? "")).toContain("ubuntu");
    const macRuns = (macJob?.steps ?? []).map((s) => s.run ?? "").join("\n");
    const linuxRuns = (linuxJob?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(macRuns).toContain("go mod download");
    expect(macRuns).toContain("is_usable_pg_bin");
    expect(macRuns).toContain("falling back to SHA-256 pinned PostgreSQL");
    expect(macRuns).toContain("LINGER_P0_PG_BIN=");
    expect(macRuns).toContain("LINGER_P0_DAEMON_BINARY=");
    expect(macRuns).toContain("LINGER_P0_TEAMHUB_BINARY=");
    expect(macRuns).toContain("LINGER_P0_TEAMHUB_MIGRATE_BINARY=");
    expect(macRuns).toContain("LINGER_P0_TEAMHUB_ACCOUNT_BINARY=");
    expect(macRuns).toContain("LINGER_P0_TEAMHUB_CLI_DIR=");
    expect(macRuns).toContain("pnpm test:p0:agent-runtime");
    expect(macRuns.indexOf("LINGER_P0_DAEMON_BINARY=")).toBeLessThan(
      macRuns.indexOf("pnpm test:p0:agent-runtime"),
    );
    expect(macRuns.indexOf("LINGER_P0_TEAMHUB_BINARY=")).toBeLessThan(
      macRuns.indexOf("pnpm test:p0:agent-runtime"),
    );
    expect(linuxJob?.services?.postgres?.image).toContain(
      "pgvector/pgvector:0.8.6-pg17-bookworm",
    );
    expect(linuxRuns).toContain(
      "LINGER_P0_POSTGRES_ADMIN_URL=postgres://teamhub:teamhub@127.0.0.1:${POSTGRES_PORT}/postgres",
    );
    const pgUrlStep = (linuxJob?.steps ?? []).find((s) =>
      String(s.run ?? "").includes("LINGER_P0_POSTGRES_ADMIN_URL="),
    );
    expect(pgUrlStep?.env?.POSTGRES_PORT).toBe(
      "${{ job.services.postgres.ports['5432'] }}",
    );
    expect(linuxRuns).toContain("go mod download");
    expect(linuxRuns).toContain("LINGER_P0_DAEMON_BINARY=");
    expect(linuxRuns).toContain("LINGER_P0_TEAMHUB_BINARY=");
    expect(linuxRuns).toContain("LINGER_P0_TEAMHUB_MIGRATE_BINARY=");
    expect(linuxRuns).toContain("LINGER_P0_TEAMHUB_ACCOUNT_BINARY=");
    expect(linuxRuns).toContain("LINGER_P0_TEAMHUB_CLI_DIR=");
    expect(linuxRuns).toContain("pnpm test:p0:agent-runtime");
    expect(linuxRuns.indexOf("LINGER_P0_DAEMON_BINARY=")).toBeLessThan(
      linuxRuns.indexOf("pnpm test:p0:agent-runtime"),
    );
    expect(linuxRuns.indexOf("LINGER_P0_TEAMHUB_BINARY=")).toBeLessThan(
      linuxRuns.indexOf("pnpm test:p0:agent-runtime"),
    );

    const ciYml = readWorkflow(".github/workflows/ci.yml");
    expect(ciYml.jobs?.changes?.outputs?.["p0-agent-runtime"]).toBe(
      "${{ steps.filter.outputs['p0-agent-runtime'] }}",
    );
    expect(ciYml.jobs?.p0_agent_runtime_gate?.uses).toBe(
      "./.github/workflows/p0-agent-runtime-gate.yml",
    );
    expect(String(ciYml.jobs?.p0_agent_runtime_gate?.if ?? "")).toContain(
      "needs.changes.outputs['p0-agent-runtime'] == 'true'",
    );
    expect(ciYml.jobs?.p0_agent_runtime?.needs).toEqual([
      "changes",
      "p0_agent_runtime_gate",
    ]);
    const p0CheckStep = ciYml.jobs?.p0_agent_runtime?.steps?.[0];
    expect(p0CheckStep?.env?.P0_AGENT_RUNTIME_CHANGED).toBe(
      "${{ needs.changes.outputs['p0-agent-runtime'] }}",
    );
    expect(p0CheckStep?.run ?? "").toContain(
      '"$P0_AGENT_RUNTIME_CHANGED" = true',
    );

    // Regression: editing only P0 gate scripts MUST select p0-agent-runtime.
    const workspace = readWorkspace(repoRoot);
    for (const file of [
      "scripts/ci/p0-agent-runtime-gate.sh",
      "scripts/ci/p0-agent-runtime-local-smoke.mjs",
    ]) {
      const gateScriptOnlyPlan = planChecks([file], workspace);
      expect(
        gateScriptOnlyPlan.selected.some(
          (entry) => entry.ci === "p0-agent-runtime",
        ),
        `expected p0-agent-runtime gate for ${file}`,
      ).toBe(true);
    }

    for (const relWorkflow of [
      ".github/workflows/release.yml",
      ".github/workflows/desktop-release.yml",
    ]) {
      const wf = readWorkflow(relWorkflow);
      expect(wf.jobs?.["preflight-p0-agent-runtime"]?.uses).toBe(
        "./.github/workflows/p0-agent-runtime-gate.yml",
      );
      const prepareNeeds = wf.jobs?.prepare?.needs;
      const needsList = Array.isArray(prepareNeeds)
        ? prepareNeeds
        : prepareNeeds
          ? [prepareNeeds]
          : [];
      expect(needsList).toContain("preflight-p0-agent-runtime");
    }

    const gateScriptPath = path.join(
      repoRoot,
      "scripts/ci/p0-agent-runtime-gate.sh",
    );
    const gateScript = readFileSync(gateScriptPath, "utf8");
    expect(gateScript).toContain(
      "tests/agent/runner-gateway/p0-agent-runtime-e2e.test.ts",
    );
    expect(gateScript).toContain(
      "tests/agent/runner-gateway/upgrade-resume-e2e.test.ts",
    );
    expect(gateScript).toContain("--upgrade-resume-only");
    expect(findUnguardedEmptyArrayExpansions(gateScript)).toEqual([]);
    const syntax = spawnSync("bash", ["-n", gateScriptPath], {
      encoding: "utf8",
    });
    expect(syntax.status, syntax.stderr).toBe(0);

    const rootPkg = JSON.parse(readRepoFile("package.json")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["test:p0:agent-runtime"]).toBe(
      "bash scripts/ci/p0-agent-runtime-gate.sh",
    );
    expect(rootPkg.scripts?.["test:e2e:upgrade-resume"]).toBe(
      "bash scripts/ci/p0-agent-runtime-gate.sh --upgrade-resume-only",
    );
    expect(rootPkg.scripts?.["test:e2e:upgrade-resume:live"]).toBe(
      "node scripts/ci/test-upgrade-resume-live.mjs",
    );
  });

  it("wires formal:check and evolution/evaluator-guard.mjs as required Linux fast gates in ci.yml (C9-4)", () => {
    const ciYml = readWorkflow(".github/workflows/ci.yml");

    const formalJob = ciYml.jobs?.formal_check;
    expect(formalJob).toBeDefined();
    expect(formalJob?.name).toBe("check (formal)");
    expect(formalJob?.["runs-on"]).toBe("ubuntu-latest");
    expect(String(formalJob?.if ?? "")).toContain("draft != true");
    const formalSteps = formalJob?.steps ?? [];
    expect(
      formalSteps.some((step) =>
        String(step.uses ?? "").startsWith("actions/setup-java@"),
      ),
    ).toBe(true);
    const formalRestore = formalSteps.find(
      (step) =>
        step.id === "formal-tlc-cache" &&
        String(step.uses ?? "").startsWith("actions/cache/restore@"),
    );
    expect(formalRestore).toBeDefined();
    expect(String(formalRestore?.with?.path ?? "")).toContain(
      "linger-formal-verification",
    );
    const formalSave = formalSteps.find((step) =>
      String(step.uses ?? "").startsWith("actions/cache/save@"),
    );
    expect(formalSave).toBeDefined();
    expect(String(formalSave?.if ?? "")).toContain(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
    const formalRuns = formalSteps.map((s) => s.run ?? "").join("\n");
    expect(formalRuns).toContain("pnpm formal:check");

    const pruneNeeds = ciYml.jobs?.["prune-caches"]?.needs;
    const pruneNeedsList = Array.isArray(pruneNeeds)
      ? pruneNeeds
      : pruneNeeds
        ? [pruneNeeds]
        : [];
    expect(pruneNeedsList).toContain("formal_check");

    const evalGuardJob = ciYml.jobs?.evaluator_guard;
    expect(evalGuardJob).toBeDefined();
    expect(evalGuardJob?.name).toBe("check (evaluator-guard)");
    expect(evalGuardJob?.["runs-on"]).toBe("ubuntu-latest");
    expect(String(evalGuardJob?.if ?? "")).toContain("draft != true");
    const evalSteps = evalGuardJob?.steps ?? [];
    const evalCheckout = evalSteps.find((step) =>
      String(step.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(evalCheckout?.with?.["fetch-depth"]).toBe(0);
    const evalStep = evalSteps.find((step) =>
      String(step.run ?? "").includes("evolution/evaluator-guard.mjs"),
    );
    expect(evalStep).toBeDefined();
    expect(evalStep?.run).toContain('--base "$BASE"');
    expect(evalStep?.run).toContain('--approved-label "$pr_labels"');
    expect(evalStep?.run).toContain("/pulls/${PR_NUMBER}");
    expect(evalStep?.env).toMatchObject({
      EVENT_NAME: "${{ github.event_name }}",
      PR_NUMBER: "${{ github.event.pull_request.number || '' }}",
      GH_TOKEN: "${{ github.token }}",
    });
  });

  it(
    "preserves android-infer-pack staging artifact across release pruning until publish-android-infer-pack completes",
    { timeout: 20_000 },
    () => {
      const releaseYml = readWorkflow(".github/workflows/release.yml");
      const buildAndroidJob = releaseYml.jobs?.["build-android"];
      const releaseJob = releaseYml.jobs?.release;
      const publishPackJob = releaseYml.jobs?.["publish-android-infer-pack"];

      expect(buildAndroidJob).toBeDefined();
      expect(releaseJob).toBeDefined();
      expect(publishPackJob).toBeDefined();

      // 1. Verify upload/download artifact name parity, job/step reachability matrix, and permissions.
      const inferPackUpload = (buildAndroidJob?.steps ?? []).find(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          String(step.with?.name ?? "").startsWith(
            "android-infer-pack-base-arm64-",
          ),
      );
      expect(inferPackUpload?.name).toBe("Upload Android infer-pack artifact");
      expect(inferPackUpload?.with?.name).toBe(
        "android-infer-pack-base-arm64-${{ env.RELEASE_VERSION }}",
      );
      expect(inferPackUpload?.if).toBe(
        "needs.prepare.outputs.publish == 'true' || needs.prepare.outputs.dry_run == 'true'",
      );

      const evaluatePrepareIf = (
        rawIf: string | undefined,
        outputs: { publish: "true" | "false"; dry_run: "true" | "false" },
      ): boolean => {
        expect(typeof rawIf).toBe("string");
        let expr = String(rawIf).trim();
        expr = expr
          .replaceAll(
            "needs.prepare.outputs.publish",
            JSON.stringify(outputs.publish),
          )
          .replaceAll(
            "needs.prepare.outputs.dry_run",
            JSON.stringify(outputs.dry_run),
          );
        expect(expr).toMatch(/^[\s"'A-Za-z0-9_!=&|()]+$/);
        const fn = new Function(`return Boolean(${expr});`) as () => boolean;
        return fn();
      };

      // Full (publish, dry_run) reachability matrix proves zero unconsumed upload on publish=false && dry_run=false.
      const reachabilityCases: ReadonlyArray<{
        publish: "true" | "false";
        dry_run: "true" | "false";
        expectUpload: boolean;
        expectRelease: boolean;
        expectPublishPack: boolean;
      }> = [
        {
          publish: "true",
          dry_run: "false",
          expectUpload: true,
          expectRelease: true,
          expectPublishPack: true,
        },
        {
          publish: "false",
          dry_run: "true",
          expectUpload: true,
          expectRelease: true,
          expectPublishPack: false,
        },
        {
          publish: "false",
          dry_run: "false",
          expectUpload: false,
          expectRelease: false,
          expectPublishPack: false,
        },
        {
          publish: "true",
          dry_run: "true",
          expectUpload: true,
          expectRelease: true,
          expectPublishPack: false,
        },
      ];
      for (const tc of reachabilityCases) {
        const label = `publish=${tc.publish}, dry_run=${tc.dry_run}`;
        expect(
          evaluatePrepareIf(inferPackUpload?.if, tc),
          `upload (${label})`,
        ).toBe(tc.expectUpload);
        expect(
          evaluatePrepareIf(releaseJob?.if, tc),
          `release (${label})`,
        ).toBe(tc.expectRelease);
        expect(
          evaluatePrepareIf(publishPackJob?.if, tc),
          `publish-android-infer-pack (${label})`,
        ).toBe(tc.expectPublishPack);
        // Invariant: whenever infer-pack is uploaded, either release (dry-run) or publish-android-infer-pack prunes it.
        if (tc.expectUpload) {
          expect(tc.expectRelease || tc.expectPublishPack, label).toBe(true);
        }
      }

      const releasePruneStep = (releaseJob?.steps ?? []).find(
        (step) => step.name === "Prune published staging artifacts",
      );
      expect(releasePruneStep).toBeDefined();
      expect(releasePruneStep?.env).toMatchObject({
        GH_TOKEN: "${{ github.token }}",
        RELEASE_VERSION: "${{ needs.prepare.outputs.version }}",
        RELEASE_PUBLISH: "${{ needs.prepare.outputs.publish }}",
        RELEASE_DRY_RUN: "${{ needs.prepare.outputs.dry_run }}",
        RUN_ID: "${{ github.run_id }}",
      });

      expect(publishPackJob?.needs).toEqual([
        "prepare",
        "build-android",
        "release",
      ]);
      expect(publishPackJob?.if).toBe(
        "needs.prepare.outputs.publish == 'true' && needs.prepare.outputs.dry_run != 'true'",
      );
      expect(publishPackJob?.permissions).toEqual({
        contents: "write",
        actions: "write",
      });

      const packSteps = publishPackJob?.steps ?? [];
      const packPreflightIdx = packSteps.findIndex(
        (step) => step.name === "Verify release runner tools and clean staging",
      );
      const packDownloadIdx = packSteps.findIndex(
        (step) =>
          step.uses?.startsWith("actions/download-artifact@") &&
          step.with?.name ===
            "android-infer-pack-base-arm64-${{ needs.prepare.outputs.version }}",
      );
      const packPublishIdx = packSteps.findIndex(
        (step) =>
          step.name ===
          "Publish signed infer_pack_base_arm64 Split APK to companion packs tag",
      );
      const packCleanupIdx = packSteps.findIndex(
        (step) => step.name === "Clean up infer-pack staging artifacts",
      );
      const packPruneIdx = packSteps.findIndex(
        (step) =>
          step.name === "Prune published android-infer-pack staging artifact",
      );

      expect(packPreflightIdx).toBe(0);
      expect(packDownloadIdx).toBeGreaterThan(packPreflightIdx);
      expect(packPublishIdx).toBeGreaterThan(packDownloadIdx);
      expect(packCleanupIdx).toBeGreaterThan(packPublishIdx);
      expect(packPruneIdx).toBe(packSteps.length - 1);
      expect(packPruneIdx).toBeGreaterThan(packCleanupIdx);

      const packPreflightRun = packSteps[packPreflightIdx]?.run ?? "";
      expect(packPreflightRun).toMatch(
        /for tool in(?=.*\bgh\b)(?=.*\bjq\b)(?=.*\bsha256sum\b)(?=.*\btimeout\b)[^;]+;/,
      );

      const packCleanupStep = packSteps[packCleanupIdx];
      expect(packCleanupStep?.if).toBe("always()");
      expect(packCleanupStep?.run ?? "").toContain("rm -rf infer-pack");

      const packPruneStep = packSteps[packPruneIdx];
      expect(
        packPruneStep?.if,
        "publish-android-infer-pack remote pruning must run AFTER local cleanup and strictly on success()",
      ).toBe("success()");
      expect(packPruneStep?.env).toMatchObject({
        GH_TOKEN: "${{ github.token }}",
        RELEASE_VERSION: "${{ needs.prepare.outputs.version }}",
        RUN_ID: "${{ github.run_id }}",
      });

      // Confirm compound prerelease version (1.2.3-0.15.0) is accepted by desktop-release.sh version.
      const compoundVersionOut = execFileSync(
        "bash",
        [desktopReleaseScript, "version", "1.2.3-0.15.0"],
        { encoding: "utf8" },
      );
      expect(compoundVersionOut).toBe(
        "tag=v1.2.3-0.15.0\nversion=1.2.3-0.15.0\nprerelease=true\n",
      );

      // 2. Extract and execute the REAL jq filter expressions against synthetic paginated artifact JSON.
      const releasePruneRun = releasePruneStep?.run ?? "";
      const packPruneRun = packPruneStep?.run ?? "";

      // Verify Loop 1 restricts same-tag prior runs strictly to `event == "push"` (both API query and jq).
      expect(releasePruneRun).toContain("-f event=push");
      expect(releasePruneRun).toContain('.event == "push"');

      const releaseJqMatch =
        /jq -rs[\s\S]*?--arg version "\$match_version"[\s\S]*?--arg preserve_name "\$preserve_name" '([\s\S]*?)'/.exec(
          releasePruneRun,
        );
      expect(
        releaseJqMatch?.[1],
        "Could not extract release prune jq filter from release.yml",
      ).toBeTruthy();
      const releaseJqFilter = releaseJqMatch?.[1] ?? "";

      const packJqMatch =
        /jq -r --arg version "\$RELEASE_VERSION" '([\s\S]*?)'/.exec(
          packPruneRun,
        );
      expect(
        packJqMatch?.[1],
        "Could not extract publish-android-infer-pack prune jq filter from release.yml",
      ).toBeTruthy();
      const packJqFilter = packJqMatch?.[1] ?? "";

      // Two concatenated JSON pages mimic `gh api --paginate` output, including compound prereleases & unversioned checksums.
      const mixedPaginatedArtifactsJson = [
        JSON.stringify({
          total_count: 21,
          artifacts: [
            { id: 101, name: "LingerX-0.15.0-macos-arm64.dmg", expired: false },
            {
              id: 102,
              name: "LingerX-0.15.0-macos-arm64.app.tar.gz",
              expired: false,
            },
            {
              id: 103,
              name: "LingerX-0.15.0-linux-x64.tar.gz",
              expired: false,
            },
            {
              id: 104,
              name: "LingerX-0.15.0-windows-x64-setup.exe",
              expired: false,
            },
            {
              id: 105,
              name: "LingerX-0.15.0-windows-x64-portable.zip",
              expired: false,
            },
            {
              id: 106,
              name: "LingerX-0.15.0-android-arm64.apk",
              expired: false,
            },
            { id: 107, name: "windows-setup.sha256", expired: false },
            {
              id: 108,
              name: "android-infer-pack-base-arm64-0.15.0",
              expired: false,
            },
            {
              id: 109,
              name: "android-infer-pack-base-arm64-1.2.3-0.15.0",
              expired: false,
            },
            { id: 113, name: "macos-arm64.sha256", expired: false },
            { id: 114, name: "linux-x64.sha256", expired: false },
          ],
        }),
        JSON.stringify({
          total_count: 21,
          artifacts: [
            {
              id: 110,
              name: "release-dry-run-verification-0.15.0",
              expired: false,
            },
            { id: 111, name: "LingerX-0.15.0-macos-arm64.dmg", expired: true },
            {
              id: 112,
              name: "android-infer-pack-base-arm64-0.15.0",
              expired: true,
            },
            {
              id: 201,
              name: "LingerX-0.15.0-rc.1-macos-arm64.dmg",
              expired: false,
            },
            {
              id: 202,
              name: "android-infer-pack-base-arm64-0.15.0-rc.1",
              expired: false,
            },
            {
              id: 203,
              name: "android-infer-pack-base-arm64-10.15.0",
              expired: false,
            },
            {
              id: 204,
              name: "android-infer-pack-base-arm64-0.14.9",
              expired: false,
            },
            {
              id: 205,
              name: "LingerX-0.14.9-android-arm64.apk",
              expired: false,
            },
            {
              id: 206,
              name: "LingerX-1.2.3-0.15.0-macos-arm64.dmg",
              expired: false,
            },
            {
              id: 207,
              name: "LingerX-0.15.0-macos-1-linux-x64.tar.gz",
              expired: false,
            },
          ],
        }),
      ].join("\n");

      // Pure 0.15.0 run spread across two pages (page 1 has unversioned checksums; page 2 has 0.15.0 deliverables)
      // proves slurped cross-page ownership verification cleans all 10/10 artifacts (7 versioned + 3 unversioned checksums).
      const pure0150PaginatedJson = [
        JSON.stringify({
          total_count: 10,
          artifacts: [
            { id: 311, name: "macos-arm64.sha256", expired: false },
            { id: 312, name: "linux-x64.sha256", expired: false },
            { id: 313, name: "windows-setup.sha256", expired: false },
            { id: 314, name: "LingerX-0.15.0-macos-arm64.dmg", expired: false },
            {
              id: 315,
              name: "LingerX-0.15.0-macos-arm64.app.tar.gz",
              expired: false,
            },
          ],
        }),
        JSON.stringify({
          total_count: 10,
          artifacts: [
            {
              id: 316,
              name: "LingerX-0.15.0-linux-x64.tar.gz",
              expired: false,
            },
            {
              id: 317,
              name: "LingerX-0.15.0-windows-x64-setup.exe",
              expired: false,
            },
            {
              id: 318,
              name: "LingerX-0.15.0-windows-x64-portable.zip",
              expired: false,
            },
            {
              id: 319,
              name: "LingerX-0.15.0-android-arm64.apk",
              expired: false,
            },
            {
              id: 320,
              name: "android-infer-pack-base-arm64-0.15.0",
              expired: false,
            },
          ],
        }),
      ].join("\n");

      const checksumOnlyJson = JSON.stringify({
        total_count: 3,
        artifacts: [
          { id: 331, name: "macos-arm64.sha256", expired: false },
          { id: 332, name: "linux-x64.sha256", expired: false },
          { id: 333, name: "windows-setup.sha256", expired: false },
        ],
      });

      const runJqIds = (
        filter: string,
        args: string[],
        input = mixedPaginatedArtifactsJson,
        slurp = false,
      ): number[] => {
        const flags = slurp ? ["-rs"] : ["-r"];
        const result = spawnSync("jq", [...flags, ...args, filter], {
          input,
          encoding: "utf8",
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        return result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => Number(line));
      };

      // 2a. Current run on real publish: preserve exact android-infer-pack-base-arm64-0.15.0 (108) and dry-run summary (110).
      expect(
        runJqIds(
          releaseJqFilter,
          [
            "--arg",
            "version",
            "",
            "--arg",
            "preserve_name",
            "android-infer-pack-base-arm64-0.15.0",
          ],
          mixedPaginatedArtifactsJson,
          true,
        ),
      ).toEqual([
        101, 102, 103, 104, 105, 106, 107, 109, 113, 114, 201, 202, 203, 204,
        205, 206, 207,
      ]);

      // 2b. Current run on dry-run (or same-tag push prior run): prune all non-expired including 108 and 3 checksums.
      expect(
        runJqIds(
          releaseJqFilter,
          ["--arg", "version", "", "--arg", "preserve_name", ""],
          mixedPaginatedArtifactsJson,
          true,
        ),
      ).toEqual([
        101, 102, 103, 104, 105, 106, 107, 108, 109, 113, 114, 201, 202, 203,
        204, 205, 206, 207,
      ]);

      // 2c. Mixed-version prior run for 0.15.0: deletes ONLY exact 0.15.0 versioned artifacts,
      //     MUST NOT touch compound prerelease 1.2.3-0.15.0 (109, 206), 0.15.0-macos-1 (207), or unowned checksums (107, 113, 114)!
      expect(
        runJqIds(
          releaseJqFilter,
          ["--arg", "version", "0.15.0", "--arg", "preserve_name", ""],
          mixedPaginatedArtifactsJson,
          true,
        ),
      ).toEqual([101, 102, 103, 104, 105, 106, 108]);

      // 2d. Pure 0.15.0 prior run across paginated pages: version ownership verified -> cleans all 10/10 including 3 unversioned checksums!
      expect(
        runJqIds(
          releaseJqFilter,
          ["--arg", "version", "0.15.0", "--arg", "preserve_name", ""],
          pure0150PaginatedJson,
          true,
        ),
      ).toEqual([311, 312, 313, 314, 315, 316, 317, 318, 319, 320]);

      // 2e. Checksum-only run with no versioned ownership proof: strictly skips all 3 unversioned checksums!
      expect(
        runJqIds(
          releaseJqFilter,
          ["--arg", "version", "0.15.0", "--arg", "preserve_name", ""],
          checksumOnlyJson,
          true,
        ),
      ).toEqual([]);

      // 2f. Version-scoped Loop 2 for compound prerelease 1.2.3-0.15.0: matches ONLY 109 & 206, never 0.15.0.
      expect(
        runJqIds(
          releaseJqFilter,
          ["--arg", "version", "1.2.3-0.15.0", "--arg", "preserve_name", ""],
          mixedPaginatedArtifactsJson,
          true,
        ),
      ).toEqual([109, 206]);

      // 2g. publish-android-infer-pack post-publish cleanup for 0.15.0: deletes ONLY 108, never 1.2.3-0.15.0 (109).
      expect(runJqIds(packJqFilter, ["--arg", "version", "0.15.0"])).toEqual([
        108,
      ]);

      // 2h. publish-android-infer-pack post-publish cleanup for 1.2.3-0.15.0: deletes ONLY 109, never 0.15.0 (108).
      expect(
        runJqIds(packJqFilter, ["--arg", "version", "1.2.3-0.15.0"]),
      ).toEqual([109]);

      // 2i. publish-android-infer-pack fails closed when version is empty.
      expect(runJqIds(packJqFilter, ["--arg", "version", ""])).toEqual([]);

      // 3. Execute the REAL bash prune & cleanup steps end-to-end with stubbed gh/timeout/rm + real jq.
      const simRoot = makeTempDir("linger-release-prune-e2e-");
      const fakeBinDir = path.join(simRoot, "bin");
      mkdirSync(fakeBinDir, { recursive: true });
      const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "bash";

      // Fake timeout strips the duration argument and execs the wrapped command.
      const fakeTimeoutPath = path.join(fakeBinDir, "timeout");
      writeFileSync(fakeTimeoutPath, '#!/bin/sh\nshift\nexec "$@"\n', "utf8");
      chmodSync(fakeTimeoutPath, 0o755);

      // Fake rm can simulate local cleanup failure while delegating to /bin/rm normally.
      const fakeRmPath = path.join(fakeBinDir, "rm");
      writeFileSync(
        fakeRmPath,
        [
          "#!/bin/sh",
          'if [ "${FAKE_RM_FAIL:-0}" = "1" ]; then',
          '  echo "rm: simulated permission denied" >&2',
          "  exit 1",
          "fi",
          'exec /bin/rm "$@"',
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeRmPath, 0o755);

      // Fake mktemp can simulate RUNNER_TEMP/TMPDIR permission failures while delegating normally.
      const realMktemp = existsSync("/usr/bin/mktemp")
        ? "/usr/bin/mktemp"
        : "/bin/mktemp";
      const fakeMktempPath = path.join(fakeBinDir, "mktemp");
      writeFileSync(
        fakeMktempPath,
        [
          "#!/bin/sh",
          'if [ "${FAKE_MKTEMP_FAIL:-0}" = "1" ]; then',
          '  echo "mktemp: simulated permission denied" >&2',
          "  exit 1",
          "fi",
          `exec ${JSON.stringify(realMktemp)} "$@"`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeMktempPath, 0o755);

      const runArtifactMap: Record<
        string,
        Array<{ id: number; name: string; expired: boolean }>
      > = {
        // Current run 500 (push tag v0.15.0)
        "500": [
          { id: 501, name: "LingerX-0.15.0-macos-arm64.dmg", expired: false },
          { id: 502, name: "LingerX-0.15.0-android-arm64.apk", expired: false },
          { id: 503, name: "windows-setup.sha256", expired: false },
          {
            id: 504,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: false,
          },
          {
            id: 505,
            name: "release-dry-run-verification-0.15.0",
            expired: false,
          },
          {
            id: 506,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: true,
          },
        ],
        // Prior same-tag push run 400 (event=push on v0.15.0) -> fully cleaned including 3 checksums
        "400": [
          { id: 401, name: "LingerX-0.15.0-android-arm64.apk", expired: false },
          {
            id: 402,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: false,
          },
          {
            id: 403,
            name: "release-dry-run-verification-0.15.0",
            expired: false,
          },
          { id: 404, name: "macos-arm64.sha256", expired: false },
          { id: 405, name: "linux-x64.sha256", expired: false },
          { id: 406, name: "windows-setup.sha256", expired: false },
        ],
        // Prior same-tag workflow_dispatch run 450 (ref=v0.15.0, event=workflow_dispatch, version=1.2.3-0.15.0!) -> MUST have 0 deletions!
        "450": [
          {
            id: 451,
            name: "LingerX-1.2.3-0.15.0-macos-arm64.dmg",
            expired: false,
          },
          {
            id: 452,
            name: "android-infer-pack-base-arm64-1.2.3-0.15.0",
            expired: false,
          },
          { id: 453, name: "macos-arm64.sha256", expired: false },
          { id: 454, name: "linux-x64.sha256", expired: false },
          { id: 455, name: "windows-setup.sha256", expired: false },
        ],
        // Prior cross-ref workflow_dispatch run 300 exclusively for 0.15.0 -> cleans ALL 10/10 (7 versioned + 3 checksums)!
        "300": [
          { id: 301, name: "LingerX-0.15.0-macos-arm64.dmg", expired: false },
          {
            id: 302,
            name: "LingerX-0.15.0-macos-arm64.app.tar.gz",
            expired: false,
          },
          { id: 303, name: "LingerX-0.15.0-linux-x64.tar.gz", expired: false },
          {
            id: 304,
            name: "LingerX-0.15.0-windows-x64-setup.exe",
            expired: false,
          },
          {
            id: 305,
            name: "LingerX-0.15.0-windows-x64-portable.zip",
            expired: false,
          },
          { id: 306, name: "LingerX-0.15.0-android-arm64.apk", expired: false },
          {
            id: 307,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: false,
          },
          { id: 308, name: "macos-arm64.sha256", expired: false },
          { id: 309, name: "linux-x64.sha256", expired: false },
          { id: 310, name: "windows-setup.sha256", expired: false },
        ],
        // Prior workflow_dispatch run 350 for 0.14.9 + unversioned checksum -> 0 deletions!
        "350": [
          { id: 351, name: "LingerX-0.14.9-android-arm64.apk", expired: false },
          {
            id: 352,
            name: "android-infer-pack-base-arm64-0.14.9",
            expired: false,
          },
          { id: 353, name: "windows-setup.sha256", expired: false },
        ],
        // Prior run 360 with only unversioned checksum (no version ownership proof) -> 0 deletions!
        "360": [{ id: 361, name: "windows-setup.sha256", expired: false }],
        // Dry-run 600
        "600": [
          {
            id: 601,
            name: "LingerX-0.0.0-dryrun.b97d1b-android-arm64.apk",
            expired: false,
          },
          {
            id: 602,
            name: "android-infer-pack-base-arm64-0.0.0-dryrun.b97d1b",
            expired: false,
          },
          {
            id: 603,
            name: "release-dry-run-verification-0.0.0-dryrun.b97d1b",
            expired: false,
          },
        ],
        // Non-publish 700
        "700": [
          { id: 701, name: "LingerX-0.15.0-android-arm64.apk", expired: false },
          {
            id: 702,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: false,
          },
        ],
      };

      const fixturesDir = path.join(simRoot, "fixtures");
      mkdirSync(fixturesDir, { recursive: true });
      for (const [runId, artifacts] of Object.entries(runArtifactMap)) {
        writeFileSync(
          path.join(fixturesDir, `${runId}.json`),
          `${JSON.stringify({ artifacts })}\n`,
          "utf8",
        );
      }

      const fakeGhPath = path.join(fakeBinDir, "gh");
      writeFileSync(
        fakeGhPath,
        [
          "#!/bin/sh",
          "set -eu",
          'log_path="$FAKE_GH_LOG"',
          'fail_id="${FAKE_GH_FAIL_DELETE_ID:-}"',
          'fail_delete_rc="${FAKE_GH_FAIL_DELETE_RC:-1}"',
          'fail_list_run="${FAKE_GH_FAIL_LIST_RUN:-}"',
          'fail_list_rc="${FAKE_GH_FAIL_LIST_RC:-124}"',
          'bad_json_run="${FAKE_GH_BAD_JSON_RUN:-}"',
          'fail_runs_rc="${FAKE_GH_FAIL_RUNS_RC:-0}"',
          "is_delete=0",
          "has_tag_branch=0",
          "has_push_event=0",
          'endpoint=""',
          'for arg in "$@"; do',
          '  endpoint="$arg"',
          '  case "$arg" in',
          "    DELETE) is_delete=1 ;;",
          "    branch=v0.15.0) has_tag_branch=1 ;;",
          "    event=push) has_push_event=1 ;;",
          "  esac",
          "done",
          'if [ "$is_delete" -eq 1 ]; then',
          '  id="${endpoint##*/}"',
          '  printf "DELETE:%s\\n" "$id" >>"$log_path"',
          '  if [ -n "$fail_id" ] && [ "$id" = "$fail_id" ]; then',
          '    exit "$fail_delete_rc"',
          "  fi",
          "  exit 0",
          "fi",
          'case "$endpoint" in',
          "  */actions/runs/*/artifacts*)",
          '    run_part="${endpoint#*/actions/runs/}"',
          '    run_id="${run_part%%/artifacts*}"',
          '    printf "LIST:%s\\n" "$run_id" >>"$log_path"',
          '    if [ -n "$fail_list_run" ] && [ "$run_id" = "$fail_list_run" ]; then',
          '      exit "$fail_list_rc"',
          "    fi",
          '    if [ -n "$bad_json_run" ] && [ "$run_id" = "$bad_json_run" ]; then',
          '      printf "{truncated-json\\n"',
          "      exit 0",
          "    fi",
          '    cat "$FAKE_GH_FIXTURES_DIR/$run_id.json"',
          "    ;;",
          "  */actions/runs/*)",
          '    run_id="${endpoint##*/}"',
          '    printf "RUN:%s\\n" "$run_id" >>"$log_path"',
          "    printf '{\"workflow_id\":999}\\n'",
          "    ;;",
          "  */actions/workflows/999/runs)",
          '    if [ "$fail_runs_rc" -ne 0 ]; then',
          '      printf "RUNS:fail\\n" >>"$log_path"',
          '      exit "$fail_runs_rc"',
          "    fi",
          '    if [ "$has_tag_branch" -eq 1 ]; then',
          '      printf "RUNS:tag:event_push=%s\\n" "$has_push_event" >>"$log_path"',
          // Intentionally return BOTH push (400) AND workflow_dispatch (450) on branch=v0.15.0
          // to prove jq defense-in-depth rejects workflow_dispatch (450) from Loop 1 even if an API response included it!
          '      printf \'{"workflow_runs":[{"id":500,"event":"push"},{"id":400,"event":"push"},{"id":450,"event":"workflow_dispatch"}]}\\n\'',
          "    else",
          '      printf "RUNS:all\\n" >>"$log_path"',
          '      printf \'{"workflow_runs":[{"id":500,"event":"push"},{"id":400,"event":"push"},{"id":450,"event":"workflow_dispatch"},{"id":300,"event":"workflow_dispatch"},{"id":350,"event":"workflow_dispatch"},{"id":360,"event":"workflow_dispatch"}]}\\n\'',
          "    fi",
          "    ;;",
          "  *)",
          '    printf "unexpected gh endpoint: %s\\n" "$endpoint" >&2',
          "    exit 1",
          "    ;;",
          "esac",
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeGhPath, 0o755);

      const runStepScript = (
        script: string,
        extraEnv: Record<string, string>,
        cwd = simRoot,
      ): {
        status: number | null;
        stdout: string;
        stderr: string;
        events: string[];
      } => {
        const logPath = path.join(
          simRoot,
          `gh-${Math.random().toString(36).slice(2)}.log`,
        );
        writeFileSync(logPath, "", "utf8");
        const res = spawnSync(bashBin, ["-c", script], {
          cwd,
          encoding: "utf8",
          env: {
            PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            GITHUB_REPOSITORY: "oldwinter/linger",
            GH_TOKEN: "dummy",
            FAKE_GH_LOG: logPath,
            FAKE_GH_FIXTURES_DIR: fixturesDir,
            ...extraEnv,
          },
        });
        const events = readFileSync(logPath, "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          events,
        };
      };

      const deletedIds = (events: string[]): number[] =>
        events
          .filter((e) => e.startsWith("DELETE:"))
          .map((e) => Number(e.slice("DELETE:".length)))
          .sort((a, b) => a - b);

      // 3a. Real push release:
      //     - Run 500 (current): deletes 501-503, preserves infer-pack (504) & dry-run summary (505).
      //     - Run 400 (same-tag push): deletes 401, 402, 404, 405, 406 (including 3 checksums), preserves 403.
      //     - Run 450 (same-tag workflow_dispatch for 1.2.3-0.15.0!): strictly 0 deletions (451-455 ALL untouched!).
      //     - Run 300 (cross-ref workflow_dispatch exclusively for 0.15.0): deletes ALL 10/10 (301-310 including 3 checksums!).
      //     - Run 350 (0.14.9) & Run 360 (unowned checksum): strictly 0 deletions!
      const realReleaseRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "push",
        RELEASE_TAG: "v0.15.0",
        RELEASE_VERSION: "0.15.0",
        RELEASE_PUBLISH: "true",
        RELEASE_DRY_RUN: "false",
        RUN_ID: "500",
      });
      expect(realReleaseRes.status, realReleaseRes.stderr).toBe(0);
      expect(realReleaseRes.events).toContain("RUNS:tag:event_push=1");
      expect(deletedIds(realReleaseRes.events)).toEqual([
        301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 401, 402, 404, 405,
        406, 501, 502, 503,
      ]);
      for (const preserved of [
        351, 352, 353, 361, 403, 451, 452, 453, 454, 455, 504, 505, 506,
      ]) {
        expect(
          deletedIds(realReleaseRes.events),
          `artifact ${preserved} must NOT be deleted`,
        ).not.toContain(preserved);
      }
      expect(realReleaseRes.stdout).toContain(
        "Pruned 3/3 staging artifact(s) from run 500.",
      );
      expect(realReleaseRes.stdout).toContain(
        "Pruned 10/10 staging artifact(s) from run 300.",
      );

      // 3b. Dry-run release: prunes current run's infer-pack (602) and skips prior-run cleanup.
      const dryRunRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "workflow_dispatch",
        RELEASE_TAG: "v0.0.0-dryrun.b97d1b",
        RELEASE_VERSION: "0.0.0-dryrun.b97d1b",
        RELEASE_PUBLISH: "false",
        RELEASE_DRY_RUN: "true",
        RUN_ID: "600",
      });
      expect(dryRunRes.status, dryRunRes.stderr).toBe(0);
      expect(deletedIds(dryRunRes.events)).toEqual([601, 602]);
      expect(dryRunRes.events.some((e) => e.startsWith("RUNS:"))).toBe(false);

      // 3c. Defense-in-depth on script itself: if invoked with publish=false && dry_run=false
      //     (though unreachable in workflow due to job/upload `if:` checked above), it still fails closed and skips prior runs.
      const defenseInDepthRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "workflow_dispatch",
        RELEASE_TAG: "v0.15.0",
        RELEASE_VERSION: "0.15.0",
        RELEASE_PUBLISH: "false",
        RELEASE_DRY_RUN: "false",
        RUN_ID: "700",
      });
      expect(defenseInDepthRes.status, defenseInDepthRes.stderr).toBe(0);
      expect(deletedIds(defenseInDepthRes.events)).toEqual([701, 702]);
      expect(defenseInDepthRes.events.some((e) => e.startsWith("RUNS:"))).toBe(
        false,
      );

      // 3d. publish-android-infer-pack step-sequence simulation:
      //     When local cleanup (`rm -rf infer-pack`, `if: always()`) FAILS, `if: success()` skips remote prune -> 0 DELETE calls!
      const rmFailDir = makeTempDir("linger-infer-pack-rm-fail-");
      mkdirSync(path.join(rmFailDir, "infer-pack"), { recursive: true });
      writeFileSync(path.join(rmFailDir, "infer-pack", "test.apk"), "apk");
      const rmFailCleanup = runStepScript(
        packCleanupStep?.run ?? "",
        { FAKE_RM_FAIL: "1" },
        rmFailDir,
      );
      expect(rmFailCleanup.status).toBe(1);
      const jobFailedAfterCleanup = rmFailCleanup.status !== 0;
      const shouldRunRemotePruneOnRmFail =
        packPruneStep?.if === "success()" ? !jobFailedAfterCleanup : true;
      expect(shouldRunRemotePruneOnRmFail).toBe(false);
      const remoteDeletesOnRmFail: number[] = [];
      if (shouldRunRemotePruneOnRmFail) {
        const skippedRes = runStepScript(
          packPruneRun,
          { RELEASE_VERSION: "0.15.0", RUN_ID: "500" },
          rmFailDir,
        );
        remoteDeletesOnRmFail.push(...deletedIds(skippedRes.events));
      }
      expect(remoteDeletesOnRmFail).toEqual([]);

      // 3e. publish-android-infer-pack step-sequence simulation (happy path):
      //     Local cleanup removes infer-pack/ first, then `if: success()` remote prune deletes ONLY 504 with zero local-dir dependency.
      const rmOkDir = makeTempDir("linger-infer-pack-rm-ok-");
      mkdirSync(path.join(rmOkDir, "infer-pack"), { recursive: true });
      writeFileSync(path.join(rmOkDir, "infer-pack", "test.apk"), "apk");
      const rmOkCleanup = runStepScript(
        packCleanupStep?.run ?? "",
        { FAKE_RM_FAIL: "0" },
        rmOkDir,
      );
      expect(rmOkCleanup.status, rmOkCleanup.stderr).toBe(0);
      expect(existsSync(path.join(rmOkDir, "infer-pack"))).toBe(false);
      const packPruneOkRes = runStepScript(
        packPruneRun,
        { RELEASE_VERSION: "0.15.0", RUN_ID: "500" },
        rmOkDir,
      );
      expect(packPruneOkRes.status, packPruneOkRes.stderr).toBe(0);
      expect(deletedIds(packPruneOkRes.events)).toEqual([504]);
      expect(packPruneOkRes.stdout).toContain(
        "Pruned 1/1 android-infer-pack staging artifact(s) from run 500.",
      );

      // 3f. P3: listing timeout (exit 124) emits explicit ::warning::, performs 0 DELETEs, and exits 0 (both jobs).
      const releaseListTimeoutRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "workflow_dispatch",
        RELEASE_TAG: "v0.15.0",
        RELEASE_VERSION: "0.15.0",
        RELEASE_PUBLISH: "false",
        RELEASE_DRY_RUN: "true",
        RUN_ID: "500",
        FAKE_GH_FAIL_LIST_RUN: "500",
        FAKE_GH_FAIL_LIST_RC: "124",
      });
      expect(releaseListTimeoutRes.status, releaseListTimeoutRes.stderr).toBe(
        0,
      );
      expect(deletedIds(releaseListTimeoutRes.events)).toEqual([]);
      expect(releaseListTimeoutRes.stdout).toContain(
        "::warning::Failed to list staging artifacts for run 500 (exit 124)",
      );
      expect(releaseListTimeoutRes.stdout).not.toContain("Pruned ");

      const packListTimeoutRes = runStepScript(packPruneRun, {
        RELEASE_VERSION: "0.15.0",
        RUN_ID: "500",
        FAKE_GH_FAIL_LIST_RUN: "500",
        FAKE_GH_FAIL_LIST_RC: "124",
      });
      expect(packListTimeoutRes.status, packListTimeoutRes.stderr).toBe(0);
      expect(deletedIds(packListTimeoutRes.events)).toEqual([]);
      expect(packListTimeoutRes.stdout).toContain(
        "::warning::Failed to list staging artifacts for run 500 (exit 124)",
      );
      expect(packListTimeoutRes.stdout).not.toContain("Pruned ");

      // 3g. P3: malformed/truncated JSON from listing emits explicit jq parse ::warning:: and performs 0 DELETEs.
      const packBadJsonRes = runStepScript(packPruneRun, {
        RELEASE_VERSION: "0.15.0",
        RUN_ID: "500",
        FAKE_GH_BAD_JSON_RUN: "500",
      });
      expect(packBadJsonRes.status, packBadJsonRes.stderr).toBe(0);
      expect(deletedIds(packBadJsonRes.events)).toEqual([]);
      expect(packBadJsonRes.stdout).toContain(
        "::warning::Failed to parse staging artifacts for run 500 (jq exit ",
      );

      // 3h. P3: partial DELETE failure in `release` reports accurate deleted/total and failed count with ::warning::.
      const releasePartialDeleteRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "push",
        RELEASE_TAG: "v0.15.0",
        RELEASE_VERSION: "0.15.0",
        RELEASE_PUBLISH: "true",
        RELEASE_DRY_RUN: "false",
        RUN_ID: "500",
        FAKE_GH_FAIL_DELETE_ID: "502",
        FAKE_GH_FAIL_DELETE_RC: "124",
        FAKE_GH_FAIL_RUNS_RC: "124",
      });
      expect(
        releasePartialDeleteRes.status,
        releasePartialDeleteRes.stderr,
      ).toBe(0);
      expect(releasePartialDeleteRes.stdout).toContain(
        "::warning::Failed to delete staging artifact 502 from run 500 (exit 124)",
      );
      expect(releasePartialDeleteRes.stdout).toContain(
        "::warning::Pruned 2/3 staging artifact(s) from run 500 (1 failed, 0 skipped).",
      );
      expect(releasePartialDeleteRes.stdout).toContain(
        "::warning::Failed to list prior completed push runs for tag v0.15.0 (exit 124).",
      );
      expect(releasePartialDeleteRes.stdout).toContain(
        "::warning::Failed to list prior completed workflow runs (exit 124).",
      );

      // 3i. P3: DELETE failure in publish-android-infer-pack reports exit code and 0/1 (1 failed) with ::warning::.
      const packPruneWarnRes = runStepScript(packPruneRun, {
        RELEASE_VERSION: "0.15.0",
        RUN_ID: "500",
        FAKE_GH_FAIL_DELETE_ID: "504",
        FAKE_GH_FAIL_DELETE_RC: "124",
      });
      expect(packPruneWarnRes.status, packPruneWarnRes.stderr).toBe(0);
      expect(packPruneWarnRes.stdout).toContain(
        "::warning::Failed to delete staging artifact 504 from run 500 (exit 124)",
      );
      expect(packPruneWarnRes.stdout).toContain(
        "::warning::Pruned 0/1 android-infer-pack staging artifact(s) from run 500 (1 failed, 0 skipped).",
      );

      // 3j. R4 P2-1: mktemp failure in both release and publish-android-infer-pack exits 0 with ::warning:: and 0 DELETEs.
      const releaseMktempFailRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "workflow_dispatch",
        RELEASE_TAG: "v0.15.0",
        RELEASE_VERSION: "0.15.0",
        RELEASE_PUBLISH: "false",
        RELEASE_DRY_RUN: "true",
        RUN_ID: "500",
        FAKE_MKTEMP_FAIL: "1",
      });
      expect(releaseMktempFailRes.status, releaseMktempFailRes.stderr).toBe(0);
      expect(deletedIds(releaseMktempFailRes.events)).toEqual([]);
      expect(releaseMktempFailRes.stdout).toContain(
        "::warning::Failed to create temporary result directory for run 500; skipping artifact cleanup for this run.",
      );

      const packMktempFailRes = runStepScript(packPruneRun, {
        RELEASE_VERSION: "0.15.0",
        RUN_ID: "500",
        FAKE_MKTEMP_FAIL: "1",
      });
      expect(packMktempFailRes.status, packMktempFailRes.stderr).toBe(0);
      expect(deletedIds(packMktempFailRes.events)).toEqual([]);
      expect(packMktempFailRes.stdout).toContain(
        "::warning::Failed to create temporary result directory for run 500; skipping android-infer-pack cleanup.",
      );

      // 3k. R4 P2-1: post-DELETE rm failure cleaning temporary result_dir emits ::warning:: and still exits 0 (both jobs).
      const isolatedTemp = path.join(simRoot, "runner-temp");
      mkdirSync(isolatedTemp, { recursive: true });
      const releaseRmResultFailRes = runStepScript(releasePruneRun, {
        EVENT_NAME: "workflow_dispatch",
        RELEASE_TAG: "v0.0.0-dryrun.b97d1b",
        RELEASE_VERSION: "0.0.0-dryrun.b97d1b",
        RELEASE_PUBLISH: "false",
        RELEASE_DRY_RUN: "true",
        RUN_ID: "600",
        RUNNER_TEMP: isolatedTemp,
        FAKE_RM_FAIL: "1",
      });
      expect(releaseRmResultFailRes.status, releaseRmResultFailRes.stderr).toBe(
        0,
      );
      expect(deletedIds(releaseRmResultFailRes.events)).toEqual([601, 602]);
      expect(releaseRmResultFailRes.stdout).toContain(
        "::warning::Failed to remove temporary result directory ",
      );
      expect(releaseRmResultFailRes.stdout).toContain(
        "Pruned 2/2 staging artifact(s) from run 600.",
      );

      const packRmResultFailRes = runStepScript(packPruneRun, {
        RELEASE_VERSION: "0.15.0",
        RUN_ID: "500",
        RUNNER_TEMP: isolatedTemp,
        FAKE_RM_FAIL: "1",
      });
      expect(packRmResultFailRes.status, packRmResultFailRes.stderr).toBe(0);
      expect(deletedIds(packRmResultFailRes.events)).toEqual([504]);
      expect(packRmResultFailRes.stdout).toContain(
        "::warning::Failed to remove temporary result directory ",
      );
      expect(packRmResultFailRes.stdout).toContain(
        "Pruned 1/1 android-infer-pack staging artifact(s) from run 500.",
      );
    },
  );

  it(
    "executes release staging artifact DELETEs with bounded parallelism and enforces the best-effort time budget",
    { timeout: 15_000 },
    () => {
      const releaseYml = readWorkflow(".github/workflows/release.yml");
      const releasePruneRun =
        (releaseYml.jobs?.release?.steps ?? []).find(
          (step) => step.name === "Prune published staging artifacts",
        )?.run ?? "";
      expect(releasePruneRun).toBeTruthy();

      const simRoot = makeTempDir("linger-release-prune-parallel-");
      const fakeBinDir = path.join(simRoot, "bin");
      const fixturesDir = path.join(simRoot, "fixtures");
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(fixturesDir, { recursive: true });
      const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "bash";

      const fakeTimeoutPath = path.join(fakeBinDir, "timeout");
      writeFileSync(fakeTimeoutPath, '#!/bin/sh\nshift\nexec "$@"\n', "utf8");
      chmodSync(fakeTimeoutPath, 0o755);

      // Run 800 has 16 deletable artifacts (mirrors 9 current + 7 prior slow DELETEs).
      const slowArtifacts = Array.from({ length: 16 }, (_, idx) => ({
        id: 801 + idx,
        name: `LingerX-0.15.0-macos-arm64.dmg`,
        expired: false,
      }));
      writeFileSync(
        path.join(fixturesDir, "800.json"),
        `${JSON.stringify({ artifacts: slowArtifacts })}\n`,
        "utf8",
      );

      // Run 850 has 8 artifacts to exercise graceful time-budget cutoff.
      const budgetArtifacts = Array.from({ length: 8 }, (_, idx) => ({
        id: 851 + idx,
        name: `LingerX-0.15.0-linux-x64.tar.gz`,
        expired: false,
      }));
      writeFileSync(
        path.join(fixturesDir, "850.json"),
        `${JSON.stringify({ artifacts: budgetArtifacts })}\n`,
        "utf8",
      );

      // Fake gh sleeps on DELETE and tracks active inflight markers to prove bounded concurrency <= 4 and >= 2.
      const fakeGhPath = path.join(fakeBinDir, "gh");
      writeFileSync(
        fakeGhPath,
        [
          "#!/bin/sh",
          "set -eu",
          'log_path="$FAKE_GH_LOG"',
          'active_dir="$FAKE_GH_ACTIVE_DIR"',
          'delay="${FAKE_GH_DELETE_DELAY:-0.25}"',
          'fail_csv="${FAKE_GH_FAIL_IDS:-}"',
          "is_delete=0",
          'endpoint=""',
          'for arg in "$@"; do',
          '  endpoint="$arg"',
          '  if [ "$arg" = "DELETE" ]; then is_delete=1; fi',
          "done",
          'if [ "$is_delete" -eq 1 ]; then',
          '  id="${endpoint##*/}"',
          '  marker="$active_dir/$id.$$"',
          '  : >"$marker"',
          "  inflight=0",
          '  for _f in "$active_dir"/*; do',
          '    [ -e "$_f" ] && inflight=$((inflight + 1))',
          "  done",
          '  printf "INFLIGHT:%s:%s\\n" "$id" "$inflight" >>"$log_path"',
          '  if [ "$delay" != "0" ]; then sleep "$delay"; fi',
          '  rm -f "$marker"',
          '  printf "DELETE:%s\\n" "$id" >>"$log_path"',
          '  case ",$fail_csv," in',
          '    *",$id,"*) exit 124 ;;',
          "  esac",
          "  exit 0",
          "fi",
          'case "$endpoint" in',
          "  */actions/runs/*/artifacts*)",
          '    run_part="${endpoint#*/actions/runs/}"',
          '    run_id="${run_part%%/artifacts*}"',
          '    cat "$FAKE_GH_FIXTURES_DIR/$run_id.json"',
          "    ;;",
          "  *)",
          '    printf "unexpected gh endpoint: %s\\n" "$endpoint" >&2',
          "    exit 1",
          "    ;;",
          "esac",
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeGhPath, 0o755);

      // 1. 16 slow DELETEs (0.4s each => 6.4s serial floor) finish in ~1.8s under default bounded parallelism (4),
      //    never exceed concurrency 4, run concurrently (>= 2), and report exact 14/16 (2 failed, 0 skipped).
      const parallelActiveDir = path.join(simRoot, "active-800");
      mkdirSync(parallelActiveDir, { recursive: true });
      const parallelLog = path.join(simRoot, "parallel-800.log");
      writeFileSync(parallelLog, "", "utf8");
      const startedAt = Date.now();
      const parallelRes = spawnSync(bashBin, ["-c", releasePruneRun], {
        cwd: simRoot,
        encoding: "utf8",
        env: {
          PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "dummy",
          EVENT_NAME: "workflow_dispatch",
          RELEASE_TAG: "v0.15.0",
          RELEASE_VERSION: "0.15.0",
          RELEASE_PUBLISH: "false",
          RELEASE_DRY_RUN: "true",
          RUN_ID: "800",
          FAKE_GH_LOG: parallelLog,
          FAKE_GH_ACTIVE_DIR: parallelActiveDir,
          FAKE_GH_FIXTURES_DIR: fixturesDir,
          FAKE_GH_DELETE_DELAY: "0.4",
          FAKE_GH_FAIL_IDS: "805,812",
        },
      });
      const elapsedMs = Date.now() - startedAt;
      expect(parallelRes.status, parallelRes.stderr).toBe(0);
      // 16 * 400ms serial would take >= 6400ms; 4-way bounded parallel runs in 4 waves (~1600-2200ms).
      expect(elapsedMs).toBeLessThan(5000);
      const parallelEvents = readFileSync(parallelLog, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      const maxInflight = Math.max(
        ...parallelEvents
          .filter((line) => line.startsWith("INFLIGHT:"))
          .map((line) => Number(line.split(":")[2] ?? 0)),
      );
      expect(maxInflight).toBeGreaterThanOrEqual(2);
      expect(maxInflight).toBeLessThanOrEqual(4);
      expect(parallelRes.stdout).toContain(
        "::warning::Failed to delete staging artifact 805 from run 800 (exit 124)",
      );
      expect(parallelRes.stdout).toContain(
        "::warning::Failed to delete staging artifact 812 from run 800 (exit 124)",
      );
      expect(parallelRes.stdout).toContain(
        "::warning::Pruned 14/16 staging artifact(s) from run 800 (2 failed, 0 skipped).",
      );

      // 2. Deterministic time-budget guard (mock `date +%s` clock — zero wall-clock jitter across Bash 3.2 & 5.x):
      //    Stops gracefully after wave 2 (4/8 deleted, 4 skipped) and still exits 0.
      const budgetClockBinDir = path.join(simRoot, "clock-bin");
      mkdirSync(budgetClockBinDir, { recursive: true });
      const fakeDateCountFile = path.join(simRoot, "date-call-count.txt");
      const fakeDatePath = path.join(budgetClockBinDir, "date");
      writeFileSync(
        fakeDatePath,
        [
          "#!/bin/sh",
          "set -eu",
          'count_file="$FAKE_DATE_COUNT_FILE"',
          "count=0",
          'if [ -f "$count_file" ]; then',
          '  read -r count <"$count_file" || count=0',
          "fi",
          "count=$((count + 1))",
          'printf "%s\\n" "$count" >"$count_file"',
          // Call 1: start_epoch=1000
          // Call 2: before listing run 850 (rem=10)
          // Call 3: before delete wave 1 (ids 851, 852; rem=10)
          // Call 4: before delete wave 2 (ids 853, 854; rem=5)
          // Call 5+: now=1010 => rem=0 => graceful budget cutoff before wave 3
          'if [ "$count" -le 3 ]; then',
          '  printf "1000\\n"',
          'elif [ "$count" -eq 4 ]; then',
          '  printf "1005\\n"',
          "else",
          '  printf "1010\\n"',
          "fi",
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeDatePath, 0o755);

      const budgetActiveDir = path.join(simRoot, "active-850");
      mkdirSync(budgetActiveDir, { recursive: true });
      const budgetLog = path.join(simRoot, "budget-850.log");
      writeFileSync(budgetLog, "", "utf8");
      const budgetRes = spawnSync(bashBin, ["-c", releasePruneRun], {
        cwd: simRoot,
        encoding: "utf8",
        env: {
          PATH: `${budgetClockBinDir}:${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "dummy",
          EVENT_NAME: "workflow_dispatch",
          RELEASE_TAG: "v0.15.0",
          RELEASE_VERSION: "0.15.0",
          RELEASE_PUBLISH: "false",
          RELEASE_DRY_RUN: "true",
          RUN_ID: "850",
          PRUNE_MAX_PARALLEL: "2",
          PRUNE_BUDGET_SECONDS: "10",
          FAKE_DATE_COUNT_FILE: fakeDateCountFile,
          FAKE_GH_LOG: budgetLog,
          FAKE_GH_ACTIVE_DIR: budgetActiveDir,
          FAKE_GH_FIXTURES_DIR: fixturesDir,
          FAKE_GH_DELETE_DELAY: "0",
        },
      });
      expect(budgetRes.status, budgetRes.stderr).toBe(0);
      const budgetDeletes = readFileSync(budgetLog, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.startsWith("DELETE:"));
      expect(budgetDeletes.length).toBe(4);
      expect(budgetRes.stdout).toContain(
        "::warning::Staging artifact cleanup reached 10s time budget during run 850; skipped 4 remaining artifact(s).",
      );
      expect(budgetRes.stdout).toContain(
        "::warning::Pruned 4/8 staging artifact(s) from run 850 (0 failed, 4 skipped).",
      );

      // 3. R5 P2-1: Bidirectional clock-source switch regression tests (never mix epoch and SECONDS!).
      const packPruneRun =
        (releaseYml.jobs?.["publish-android-infer-pack"]?.steps ?? []).find(
          (step) =>
            step.name === "Prune published android-infer-pack staging artifact",
        )?.run ?? "";
      expect(packPruneRun).toBeTruthy();

      const inferPackFixture = {
        artifacts: [
          {
            id: 861,
            name: "android-infer-pack-base-arm64-0.15.0",
            expired: false,
          },
        ],
      };
      writeFileSync(
        path.join(fixturesDir, "860.json"),
        `${JSON.stringify(inferPackFixture)}\n`,
        "utf8",
      );

      // 3a. `date` succeeds on first call (start_epoch=1798370000), then FAILS on all subsequent calls:
      //     Falls back to same-source (SECONDS - start_seconds), so 2s budget STILL triggers before 16 items finish
      //     (instead of computing negative SECONDS - epoch and never tripping).
      const firstOkBinDir = path.join(simRoot, "date-first-ok-bin");
      mkdirSync(firstOkBinDir, { recursive: true });
      const firstOkCountFile = path.join(simRoot, "date-first-ok-count.txt");
      const firstOkDatePath = path.join(firstOkBinDir, "date");
      writeFileSync(
        firstOkDatePath,
        [
          "#!/bin/sh",
          "set -eu",
          'count_file="$FAKE_DATE_COUNT_FILE"',
          "count=0",
          'if [ -f "$count_file" ]; then',
          '  read -r count <"$count_file" || count=0',
          "fi",
          "count=$((count + 1))",
          'printf "%s\\n" "$count" >"$count_file"',
          'if [ "$count" -eq 1 ]; then',
          '  printf "1798370000\\n"',
          "  exit 0",
          "fi",
          "exit 1",
        ].join("\n"),
        "utf8",
      );
      chmodSync(firstOkDatePath, 0o755);

      const firstOkActiveDir = path.join(simRoot, "active-first-ok");
      mkdirSync(firstOkActiveDir, { recursive: true });
      const firstOkLog = path.join(simRoot, "first-ok.log");
      writeFileSync(firstOkLog, "", "utf8");
      const firstOkRes = spawnSync(bashBin, ["-c", releasePruneRun], {
        cwd: simRoot,
        encoding: "utf8",
        env: {
          PATH: `${firstOkBinDir}:${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "dummy",
          EVENT_NAME: "workflow_dispatch",
          RELEASE_TAG: "v0.15.0",
          RELEASE_VERSION: "0.15.0",
          RELEASE_PUBLISH: "false",
          RELEASE_DRY_RUN: "true",
          RUN_ID: "800",
          PRUNE_MAX_PARALLEL: "2",
          PRUNE_BUDGET_SECONDS: "2",
          FAKE_DATE_COUNT_FILE: firstOkCountFile,
          FAKE_GH_LOG: firstOkLog,
          FAKE_GH_ACTIVE_DIR: firstOkActiveDir,
          FAKE_GH_FIXTURES_DIR: fixturesDir,
          FAKE_GH_DELETE_DELAY: "0.75",
        },
      });
      expect(firstOkRes.status, firstOkRes.stderr).toBe(0);
      const firstOkDeletes = readFileSync(firstOkLog, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.startsWith("DELETE:"));
      expect(firstOkDeletes.length).toBeGreaterThanOrEqual(2);
      expect(firstOkDeletes.length).toBeLessThan(16);
      expect(firstOkRes.stdout).toContain(
        "::warning::Staging artifact cleanup reached 2s time budget during run 800; skipped ",
      );

      // 3b. `date` FAILS on first call (use_epoch=0), then SUCCEEDS returning 1798370000 on all subsequent calls:
      //     Stays on same-source (SECONDS - start_seconds), so 210s budget is NOT instantaneously exhausted
      //     and ALL 8/8 (release) and 1/1 (publish-android-infer-pack) artifacts are pruned cleanly!
      const firstFailBinDir = path.join(simRoot, "date-first-fail-bin");
      mkdirSync(firstFailBinDir, { recursive: true });
      const firstFailDatePath = path.join(firstFailBinDir, "date");
      writeFileSync(
        firstFailDatePath,
        [
          "#!/bin/sh",
          "set -eu",
          'count_file="$FAKE_DATE_COUNT_FILE"',
          "count=0",
          'if [ -f "$count_file" ]; then',
          '  read -r count <"$count_file" || count=0',
          "fi",
          "count=$((count + 1))",
          'printf "%s\\n" "$count" >"$count_file"',
          'if [ "$count" -eq 1 ]; then',
          "  exit 1",
          "fi",
          'printf "1798370000\\n"',
        ].join("\n"),
        "utf8",
      );
      chmodSync(firstFailDatePath, 0o755);

      const firstFailCountRelease = path.join(
        simRoot,
        "date-first-fail-release.txt",
      );
      const firstFailActiveDir = path.join(simRoot, "active-first-fail");
      mkdirSync(firstFailActiveDir, { recursive: true });
      const firstFailLog = path.join(simRoot, "first-fail-release.log");
      writeFileSync(firstFailLog, "", "utf8");
      const firstFailReleaseRes = spawnSync(bashBin, ["-c", releasePruneRun], {
        cwd: simRoot,
        encoding: "utf8",
        env: {
          PATH: `${firstFailBinDir}:${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "dummy",
          EVENT_NAME: "workflow_dispatch",
          RELEASE_TAG: "v0.15.0",
          RELEASE_VERSION: "0.15.0",
          RELEASE_PUBLISH: "false",
          RELEASE_DRY_RUN: "true",
          RUN_ID: "850",
          PRUNE_MAX_PARALLEL: "4",
          PRUNE_BUDGET_SECONDS: "210",
          FAKE_DATE_COUNT_FILE: firstFailCountRelease,
          FAKE_GH_LOG: firstFailLog,
          FAKE_GH_ACTIVE_DIR: firstFailActiveDir,
          FAKE_GH_FIXTURES_DIR: fixturesDir,
          FAKE_GH_DELETE_DELAY: "0",
        },
      });
      expect(firstFailReleaseRes.status, firstFailReleaseRes.stderr).toBe(0);
      expect(
        readFileSync(firstFailLog, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.startsWith("DELETE:")).length,
      ).toBe(8);
      expect(firstFailReleaseRes.stdout).toContain(
        "Pruned 8/8 staging artifact(s) from run 850.",
      );
      expect(firstFailReleaseRes.stdout).not.toContain("time budget");

      const firstFailCountPack = path.join(simRoot, "date-first-fail-pack.txt");
      const firstFailPackLog = path.join(simRoot, "first-fail-pack.log");
      writeFileSync(firstFailPackLog, "", "utf8");
      const firstFailPackRes = spawnSync(bashBin, ["-c", packPruneRun], {
        cwd: simRoot,
        encoding: "utf8",
        env: {
          PATH: `${firstFailBinDir}:${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "dummy",
          RELEASE_VERSION: "0.15.0",
          RUN_ID: "860",
          PRUNE_BUDGET_SECONDS: "210",
          FAKE_DATE_COUNT_FILE: firstFailCountPack,
          FAKE_GH_LOG: firstFailPackLog,
          FAKE_GH_ACTIVE_DIR: firstFailActiveDir,
          FAKE_GH_FIXTURES_DIR: fixturesDir,
          FAKE_GH_DELETE_DELAY: "0",
        },
      });
      expect(firstFailPackRes.status, firstFailPackRes.stderr).toBe(0);
      expect(
        readFileSync(firstFailPackLog, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.startsWith("DELETE:")).length,
      ).toBe(1);
      expect(firstFailPackRes.stdout).toContain(
        "Pruned 1/1 android-infer-pack staging artifact(s) from run 860.",
      );
      expect(firstFailPackRes.stdout).not.toContain("time budget");
    },
  );

  it(
    "keeps release tail cleanup non-fatal for read-only non-sensitive RUNNER_TEMP while failing closed on undeletable update.pem",
    { timeout: 15_000 },
    () => {
      const releaseYml = readWorkflow(".github/workflows/release.yml");
      const releaseSteps = releaseYml.jobs?.release?.steps ?? [];
      const releasePruneRun =
        releaseSteps.find(
          (step) => step.name === "Prune published staging artifacts",
        )?.run ?? "";
      const releaseCleanupRun =
        releaseSteps.find(
          (step) => step.name === "Clean up release staging artifacts",
        )?.run ?? "";
      expect(releasePruneRun).toBeTruthy();
      expect(releaseCleanupRun).toBeTruthy();

      const bashBin = existsSync("/bin/bash") ? "/bin/bash" : "bash";
      const simRoot = makeTempDir("linger-release-tail-0555-");
      const fakeBinDir = path.join(simRoot, "bin");
      const fixturesDir = path.join(simRoot, "fixtures");
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(fixturesDir, { recursive: true });

      const fakeTimeoutPath = path.join(fakeBinDir, "timeout");
      writeFileSync(fakeTimeoutPath, '#!/bin/sh\nshift\nexec "$@"\n', "utf8");
      chmodSync(fakeTimeoutPath, 0o755);

      writeFileSync(
        path.join(fixturesDir, "900.json"),
        `${JSON.stringify({
          artifacts: [
            { id: 901, name: "LingerX-0.15.0-macos-arm64.dmg", expired: false },
            {
              id: 902,
              name: "android-infer-pack-base-arm64-0.15.0",
              expired: false,
            },
          ],
        })}\n`,
        "utf8",
      );

      const fakeGhPath = path.join(fakeBinDir, "gh");
      writeFileSync(
        fakeGhPath,
        [
          "#!/bin/sh",
          "set -eu",
          'endpoint=""',
          'for arg in "$@"; do endpoint="$arg"; done',
          'case "$endpoint" in',
          '  */actions/runs/900/artifacts*) cat "$FAKE_GH_FIXTURES_DIR/900.json" ;;',
          "  */actions/runs/900) printf '{\"workflow_id\":999}\\n' ;;",
          '  */actions/workflows/999/runs) printf \'{"workflow_runs":[{"id":900,"event":"push"}]}\\n\' ;;',
          "  *) exit 0 ;;",
          "esac",
        ].join("\n"),
        "utf8",
      );
      chmodSync(fakeGhPath, 0o755);

      // 1. RUNNER_TEMP=0555 with non-sensitive release-notes & release-summary and NO update.pem:
      //    Both `Prune published staging artifacts` AND `Clean up release staging artifacts` emit ::warning:: and exit 0,
      //    so `release` stays green and downstream `publish-android-infer-pack` is NOT blocked!
      const okWorkDir = path.join(simRoot, "work-no-key");
      const roTempNoKey = path.join(simRoot, "ro-temp-no-key");
      mkdirSync(path.join(okWorkDir, "release"), { recursive: true });
      mkdirSync(path.join(roTempNoKey, "release-notes"), { recursive: true });
      mkdirSync(path.join(roTempNoKey, "release-summary"), { recursive: true });
      writeFileSync(path.join(okWorkDir, "release", "asset.dmg"), "dmg");
      writeFileSync(
        path.join(roTempNoKey, "release-notes", "RELEASE_NOTES.md"),
        "notes",
      );
      writeFileSync(
        path.join(roTempNoKey, "release-summary", "manifest.json"),
        "{}",
      );

      try {
        chmodSync(roTempNoKey, 0o555);
        const pruneTailRes = spawnSync(bashBin, ["-c", releasePruneRun], {
          cwd: okWorkDir,
          encoding: "utf8",
          env: {
            PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            GITHUB_REPOSITORY: "oldwinter/linger",
            GH_TOKEN: "dummy",
            EVENT_NAME: "push",
            RELEASE_TAG: "v0.15.0",
            RELEASE_VERSION: "0.15.0",
            RELEASE_PUBLISH: "true",
            RELEASE_DRY_RUN: "false",
            RUN_ID: "900",
            RUNNER_TEMP: roTempNoKey,
            TMPDIR: roTempNoKey,
            FAKE_GH_FIXTURES_DIR: fixturesDir,
          },
        });
        expect(pruneTailRes.status, pruneTailRes.stderr).toBe(0);
        expect(pruneTailRes.stdout).toContain(
          "::warning::Failed to create temporary result directory for run 900",
        );

        const cleanupTailRes = spawnSync(bashBin, ["-c", releaseCleanupRun], {
          cwd: okWorkDir,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            RUNNER_TEMP: roTempNoKey,
          },
        });
        expect(cleanupTailRes.status, cleanupTailRes.stderr).toBe(0);
        expect(cleanupTailRes.stdout).toContain(
          "::warning::Failed to remove non-sensitive release temp artifacts",
        );
        expect(existsSync(path.join(okWorkDir, "release"))).toBe(false);
      } finally {
        chmodSync(roTempNoKey, 0o755);
      }

      // 2. RUNNER_TEMP=0555 WITH undeletable sensitive `update.pem`:
      //    `Clean up release staging artifacts` MUST fail closed (exit 1 + ::error::).
      const keyWorkDir = path.join(simRoot, "work-with-key");
      const roTempWithKey = path.join(simRoot, "ro-temp-with-key");
      mkdirSync(path.join(keyWorkDir, "release"), { recursive: true });
      mkdirSync(path.join(roTempWithKey, "release-notes"), { recursive: true });
      writeFileSync(path.join(roTempWithKey, "update.pem"), "SECRET-KEY");

      try {
        chmodSync(roTempWithKey, 0o555);
        const failClosedRes = spawnSync(bashBin, ["-c", releaseCleanupRun], {
          cwd: keyWorkDir,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            RUNNER_TEMP: roTempWithKey,
          },
        });
        expect(failClosedRes.status).toBe(1);
        expect(failClosedRes.stdout).toContain(
          "::error::Failed to remove sensitive signing key ",
        );
        expect(existsSync(path.join(roTempWithKey, "update.pem"))).toBe(true);
      } finally {
        chmodSync(roTempWithKey, 0o755);
      }
    },
  );
});
