import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  DEFAULT_MAX_VISIBLE_CHARS,
  PERF_SENSITIVE_PATH_PATTERNS,
  REQUIRED_SECTIONS,
  UI_PATH_PATTERNS,
  fetchPrChangedFiles,
  formatMarkdownReport,
  isPerformanceSensitiveFile,
  isUiFile,
  parseCliArgs,
  parsePrSections,
  stripHtmlComments,
  validatePrBody,
} from "./check-pr-sections.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const CLI_PATH = path.join(REPO_ROOT, "scripts/ci/check-pr-sections.mjs");
const TEMPLATE_PATH = path.join(REPO_ROOT, ".github/pull_request_template.md");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/pr-contract.yml");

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

function buildValidPrBody(
  overrides: Partial<Record<(typeof REQUIRED_SECTIONS)[number], string>> = {},
): string {
  const sections: Record<string, string> = {
    ELI5: "Adds a lightweight PR description check and an autonomous review-and-submit skill.",
    Problem:
      "Long AI-generated PR bodies without consistent headings cause review fatigue and miss visual proof.",
    "What Changed":
      "- Refactored `.github/pull_request_template.md` into six concise sections.\n- Added `scripts/ci/check-pr-sections.mjs` and `.github/workflows/pr-contract.yml`.",
    "Visual Proof":
      "Non-UI change: updates CI scripts, markdown templates, and skill documentation only.",
    Performance:
      "None, because this PR only adds CI workflow scripts and offline skill tooling with zero runtime overhead.",
    Risk: "Low blast radius; workflow starts in advisory mode until `PR_CONTRACT_ENFORCE=true` is enabled.",
    ...overrides,
  };
  return REQUIRED_SECTIONS.map(
    (name) => `## ${name}\n\n${sections[name]}`,
  ).join("\n\n");
}

describe("check-pr-sections: parsing comments, fences, and headings", () => {
  it("strips single-line and multiline HTML comments while keeping code blocks intact", () => {
    const raw = [
      "<!-- leading comment",
      "```markdown",
      "## Fake Inside Comment",
      "```",
      "-->",
      "## ELI5",
      "Real summary.",
      "```html",
      "<!-- keep inside code block -->",
      "## Fake Inside Fence",
      "```",
      "## Problem",
      "Inline <!-- removed --> detail.",
    ].join("\n");

    const stripped = stripHtmlComments(raw);
    expect(stripped).not.toContain("Fake Inside Comment");
    expect(stripped).toContain("<!-- keep inside code block -->");
    expect(stripped).toContain("Inline  detail.");

    const parsed = parsePrSections(raw);
    expect(Object.keys(parsed)).toEqual(["ELI5", "Problem"]);
    expect(parsed.ELI5.body).toContain("## Fake Inside Fence");
    expect(parsed.Problem.body).toBe("Inline  detail.");
  });

  it("supports level-3 headings, trailing colons, and nested subheadings inside level-2 sections", () => {
    const body = [
      "### ELI5:",
      "Short summary.",
      "### Problem",
      "Concrete bug description.",
      "## What Changed",
      "### Workflow",
      "- Added advisory job on ubuntu-slim.",
      "### Scripts",
      "- Added PR contract checker.",
      "### Visual Proof",
      "Non-UI script change; verified via CLI stdout.",
      "### Performance",
      "None, because only CI scripts were modified.",
      "### Risk",
      "Advisory by default; reversible in one revert commit.",
      "## Appendix",
      "Unrelated trailing section should not pollute Risk.",
    ].join("\n");

    const parsed = parsePrSections(body);
    expect(parsed["What Changed"].body).toContain("### Workflow");
    expect(parsed["What Changed"].body).toContain("### Scripts");
    expect(parsed.Risk.body).not.toContain("Unrelated trailing section");

    const result = validatePrBody(body);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("ignores required headings that only appear inside fenced code blocks or HTML comments", () => {
    const body = [
      "<!--",
      "## ELI5",
      "Commented out summary.",
      "-->",
      "```markdown",
      "## Problem",
      "Inside backtick fence.",
      "```",
      "~~~md",
      "## What Changed",
      "Inside tilde fence.",
      "~~~",
      "## Visual Proof",
      "Non-UI change; no rendered screens modified.",
      "## Performance",
      "None, because docs only.",
      "## Risk",
      "Minimal risk; no runtime paths touched.",
    ].join("\n");

    const result = validatePrBody(body);
    expect(result.ok).toBe(false);
    expect(result.sections.ELI5.status).toBe("missing");
    expect(result.sections.Problem.status).toBe("missing");
    expect(result.sections["What Changed"].status).toBe("missing");
    expect(result.sections["Visual Proof"].status).toBe("ok");
  });

  it("preserves inline backtick <!-- tokens without stripping subsequent PR sections", () => {
    const body = buildValidPrBody({
      "What Changed": [
        "- Handle unclosed `<!--` tokens inside inline code spans.",
        "- Also support double-backtick `` `<!--` `` mentions alongside <!-- stripped comment --> prose.",
      ].join("\n"),
    });

    const stripped = stripHtmlComments(body);
    expect(stripped).toContain("Handle unclosed `<!--` tokens");
    expect(stripped).toContain("`` `<!--` ``");
    expect(stripped).not.toContain("stripped comment");

    const result = validatePrBody(body);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("does not open a backtick fence when a leading triple-backtick line contains another backtick", () => {
    const body = buildValidPrBody({
      "What Changed": [
        "```ts` inline mention at start of line should not open an unclosed fence.",
        "- Verified subsequent sections still parse cleanly.",
      ].join("\n"),
    });

    const parsed = parsePrSections(body);
    expect(Object.keys(parsed)).toEqual(REQUIRED_SECTIONS);

    const result = validatePrBody(body);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

describe("check-pr-sections: placeholder and contract validation", () => {
  it("accepts a complete, concise 6-section PR description", () => {
    const result = validatePrBody(buildValidPrBody());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("rejects empty or null bodies and reports all 6 missing sections", () => {
    const result = validatePrBody(null);
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(6);
    for (const name of REQUIRED_SECTIONS) {
      expect(result.sections[name].status).toBe("missing");
    }
  });

  it("rejects bare placeholders, empty fences, empty checkboxes, and uncompleted None, because lines", () => {
    const badValues = [
      "N/A",
      "na",
      "None",
      "TODO",
      "TBD",
      "-",
      "---",
      "- N/A",
      "**TODO**",
      "_None._",
      "- [ ]",
      "```\n```",
      "None, because",
      "None, because ",
      "None, because.",
      "None, because TODO",
      "None, because ...",
      "None, because <reason>",
    ];

    for (const bad of badValues) {
      const result = validatePrBody(buildValidPrBody({ Performance: bad }));
      expect(result.ok, `Expected placeholder "${bad}" to be rejected`).toBe(
        false,
      );
      expect(result.sections.Performance.status).toBe("invalid");
    }

    const okResult = validatePrBody(
      buildValidPrBody({
        Performance:
          "None, because the change is confined to CI workflow validation.",
      }),
    );
    expect(okResult.ok).toBe(true);
  });

  it("enforces specific non-visual rationale or visual evidence when real UI/shell files change", () => {
    expect(isUiFile("apps/web/src/components/Button.tsx")).toBe(true);
    expect(isUiFile("apps/web/index.html")).toBe(true);
    expect(isUiFile("apps/desktop/src/shell/setup.html")).toBe(true);
    expect(isUiFile("apps/desktop/src/shell/titlebar.html")).toBe(true);
    expect(isUiFile("apps/homepage/public/index.html")).toBe(true);
    expect(isUiFile("apps/chrome-extension/src/ui/popup.ts")).toBe(true);
    expect(isUiFile("apps/chrome-extension/static/popup.html")).toBe(true);
    expect(isUiFile("apps/web-installer/internal/ui/ui.go")).toBe(true);

    expect(isUiFile("apps/web/src/components/Button.test.tsx")).toBe(false);
    expect(isUiFile("apps/desktop/src/shell/setup-page.test.ts")).toBe(false);
    expect(isUiFile("apps/desktop/src/shell/setup-page-test-helpers.ts")).toBe(
      false,
    );
    expect(isUiFile("apps/web-installer/internal/ui/ui_test.go")).toBe(false);
    expect(isUiFile("apps/chrome-extension/tests/tab-overlay.test.ts")).toBe(
      false,
    );
    expect(isUiFile("scripts/ci/check-pr-sections.mjs")).toBe(false);

    const uiFiles = [
      "apps/web/src/features/rooms/Header.tsx",
      "apps/desktop/src/shell/setup.html",
    ];

    const withScreenshot = validatePrBody(
      buildValidPrBody({
        "Visual Proof":
          "![Before and after](https://github.com/user-attachments/assets/12345)",
      }),
      { changedFiles: uiFiles },
    );
    expect(withScreenshot.ok).toBe(true);
    expect(withScreenshot.warnings).toEqual([]);

    const vagueNa = validatePrBody(
      buildValidPrBody({ "Visual Proof": "N/A (no UI)" }),
      { changedFiles: uiFiles },
    );
    expect(vagueNa.ok).toBe(false);
    expect(vagueNa.sections["Visual Proof"].status).toBe("invalid");
    expect(vagueNa.errors[0]).toContain("apps/desktop/src/shell/setup.html");

    const concreteNonVisualNa = validatePrBody(
      buildValidPrBody({
        "Visual Proof":
          "N/A, because this only updates internal TypeScript props with zero rendered DOM or style changes.",
      }),
      { changedFiles: uiFiles },
    );
    expect(concreteNonVisualNa.ok).toBe(true);
    expect(concreteNonVisualNa.warnings).toHaveLength(1);
    expect(concreteNonVisualNa.warnings[0]).toContain("screenshot");

    const plainTextNoLink = validatePrBody(
      buildValidPrBody({
        "Visual Proof": "Checked the setup window layout locally in Electron.",
      }),
      { changedFiles: uiFiles },
    );
    expect(plainTextNoLink.ok).toBe(true);
    expect(plainTextNoLink.warnings).toHaveLength(1);
  });

  it("checks real critical performance paths for overly brief None, because lines", () => {
    expect(
      isPerformanceSensitiveFile("apps/node-services/src/agent/run.ts"),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile("apps/node-services/src/hybrid-router/r.ts"),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile(
        "apps/computer/local-daemon/internal/provider/client.go",
      ),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile("apps/teamhub/migrations/00100_idx.sql"),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile(
        "apps/teamhub/internal/messagecreation/service.go",
      ),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile(
        "apps/teamhub/internal/mobilegateway/gateway.go",
      ),
    ).toBe(true);
    expect(
      isPerformanceSensitiveFile("apps/teamhub/internal/roomagent/dispatch.go"),
    ).toBe(true);

    expect(
      isPerformanceSensitiveFile("apps/node-services/src/agent/run.test.ts"),
    ).toBe(false);
    expect(
      isPerformanceSensitiveFile(
        "apps/teamhub/internal/mobilegateway/relay_chain_lingerx_test.go",
      ),
    ).toBe(false);

    const perfFiles = [
      "apps/node-services/src/agent/provider-ready.ts",
      "apps/teamhub/internal/messagecreation/service.go",
    ];
    const brief = validatePrBody(
      buildValidPrBody({ Performance: "None, because small." }),
      { changedFiles: perfFiles },
    );
    expect(brief.ok).toBe(false);
    expect(brief.sections.Performance.status).toBe("invalid");

    const detailed = validatePrBody(
      buildValidPrBody({
        Performance:
          "None, because the guard runs purely in memory and adds zero network round trips or file walks before provider_ready.",
      }),
      { changedFiles: perfFiles },
    );
    expect(detailed.ok).toBe(true);
    expect(detailed.warnings).toHaveLength(1);
  });

  it("grounds UI and performance path patterns in real repository directories", () => {
    const realUiSamples = [
      "apps/web/src",
      "apps/web/index.html",
      "apps/desktop/src/shell/setup.html",
      "apps/homepage/public/index.html",
      "apps/chrome-extension/src/ui/popup.ts",
      "apps/chrome-extension/src/tab-overlay.ts",
      "apps/chrome-extension/static/popup.html",
      "apps/web-installer/internal/ui/ui.go",
    ];
    const realPerfSamples = [
      "apps/node-services/src/agent",
      "apps/node-services/src/hybrid-router",
      "apps/computer/local-daemon/internal/provider",
      "apps/computer/local-daemon/internal/daemon",
      "apps/computer/local-daemon/internal/runcommunication",
      "apps/teamhub/migrations",
      "apps/teamhub/internal/app",
      "apps/teamhub/internal/store",
      "apps/teamhub/internal/messagecreation",
      "apps/teamhub/internal/roomcreation",
      "apps/teamhub/internal/roomagent",
      "apps/teamhub/internal/roomevent",
      "apps/teamhub/internal/roomdocument",
      "apps/teamhub/internal/realtime",
      "apps/teamhub/internal/mobilegateway",
      "apps/teamhub/internal/enterprise",
      "apps/teamhub/internal/reminder",
      "apps/teamhub/internal/agentmessages",
      "apps/teamhub/internal/agentsendmessage",
      "apps/teamhub/internal/runcommunication",
    ];

    expect(UI_PATH_PATTERNS.length).toBeGreaterThan(0);
    expect(PERF_SENSITIVE_PATH_PATTERNS.length).toBeGreaterThan(0);

    for (const rel of realUiSamples) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `Missing ${rel}`).toBe(
        true,
      );
      const probe = rel.includes(".") ? rel : `${rel}/sample.tsx`;
      expect(isUiFile(probe), `Expected UI match for ${probe}`).toBe(true);
    }

    for (const rel of realPerfSamples) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `Missing ${rel}`).toBe(
        true,
      );
      const probe = `${rel}/sample.go`;
      expect(
        isPerformanceSensitiveFile(probe),
        `Expected perf match for ${probe}`,
      ).toBe(true);
    }
  });

  it("emits a non-blocking readability warning when visible text exceeds 6,000 chars without <details>", () => {
    const longWhatChanged = "x".repeat(DEFAULT_MAX_VISIBLE_CHARS + 200);
    const withoutDetails = validatePrBody(
      buildValidPrBody({ "What Changed": longWhatChanged }),
    );
    expect(withoutDetails.ok).toBe(true);
    expect(withoutDetails.errors).toEqual([]);
    expect(withoutDetails.warnings.some((w) => w.includes("<details>"))).toBe(
      true,
    );

    const withDetails = validatePrBody(
      buildValidPrBody({
        "What Changed": `Concise summary mentioning \`<details>\` in inline code.\n\n<details><summary>Full log</summary>\n\n${longWhatChanged}\n\n</details>`,
      }),
    );
    expect(withDetails.ok).toBe(true);
    expect(withDetails.stats.hasDetails).toBe(true);
    expect(withDetails.stats.outsideDetailsLength).toBeGreaterThan(200);
    expect(withDetails.stats.outsideDetailsLength).toBeLessThan(1_500);
    expect(withDetails.warnings).toEqual([]);

    const inlineCodeOnlyDetails = validatePrBody(
      buildValidPrBody({
        "What Changed": `Mentions \`<details></details>\` in inline code only.\n\n${longWhatChanged}`,
      }),
    );
    expect(inlineCodeOnlyDetails.ok).toBe(true);
    expect(inlineCodeOnlyDetails.stats.hasDetails).toBe(false);
    expect(
      inlineCodeOnlyDetails.warnings.some((w) => w.includes("<details>")),
    ).toBe(true);
  });
});

describe("check-pr-sections: API pagination, CLI, template, and workflow", () => {
  it("paginates PR changed files cleanly with mocked fetch", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = async (url: string) => {
      requestedUrls.push(url);
      if (url.includes("page=1")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { filename: "apps/web/src/a.tsx" },
            { filename: "scripts/ci/check-pr-sections.mjs" },
          ],
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          { filename: "apps/desktop/src/shell/titlebar.html" },
        ],
      };
    };

    const files = await fetchPrChangedFiles({
      repo: "oldwinter/linger",
      prNumber: 42,
      token: "test-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      perPage: 2,
    });

    expect(requestedUrls).toHaveLength(2);
    expect(files).toEqual([
      "apps/desktop/src/shell/titlebar.html",
      "apps/web/src/a.tsx",
      "scripts/ci/check-pr-sections.mjs",
    ]);
  });

  it("executes CLI in advisory and blocking modes and writes step summary", () => {
    expect(() => parseCliArgs(["--mode", "invalid"])).toThrow();
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow();

    const dir = makeTempDir("linger-pr-contract-");
    const badEventPath = path.join(dir, "event.json");
    const filesPath = path.join(dir, "files.json");
    const summaryPath = path.join(dir, "summary.md");
    const goodBodyPath = path.join(dir, "good.md");

    writeFileSync(
      badEventPath,
      JSON.stringify({
        repository: { full_name: "oldwinter/linger" },
        pull_request: {
          number: 999,
          body: "## ELI5\n\nShort summary.\n\n## Performance\n\nNone, because \n",
        },
      }),
    );
    writeFileSync(filesPath, JSON.stringify(["apps/web/src/view.tsx"]));
    writeFileSync(goodBodyPath, buildValidPrBody());

    const advisoryRun = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "--event-path",
        badEventPath,
        "--files-file",
        filesPath,
        "--mode",
        "advisory",
        "--github-annotations",
        "--summary-file",
        summaryPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(advisoryRun.status).toBe(0);
    expect(advisoryRun.stdout).toContain("::warning::");
    const summaryText = readFileSync(summaryPath, "utf8");
    expect(summaryText).toContain("PR Contract Check (PR #999)");
    expect(summaryText).toContain("ADVISORY (non-blocking)");
    expect(summaryText).toContain("PR_CONTRACT_ENFORCE=true");

    const blockingRun = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "--event-path",
        badEventPath,
        "--files-file",
        filesPath,
        "--mode",
        "blocking",
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(blockingRun.status).toBe(1);
    const jsonOut = JSON.parse(blockingRun.stdout);
    expect(jsonOut.ok).toBe(false);
    expect(jsonOut.mode).toBe("blocking");

    const passRun = spawnSync(
      process.execPath,
      [CLI_PATH, "--body-file", goodBodyPath, "--mode", "blocking"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(passRun.status).toBe(0);
    expect(passRun.stdout).toContain("PASS");

    const report = formatMarkdownReport(validatePrBody(buildValidPrBody()), {
      mode: "blocking",
      prNumber: 7,
    });
    expect(report).toContain("PR Contract Check (PR #7)");
  });

  it("rejects the raw unfilled PR template and accepts a completed copy", () => {
    const template = readFileSync(TEMPLATE_PATH, "utf8");
    for (const section of REQUIRED_SECTIONS) {
      expect(template).toContain(`## ${section}`);
    }
    expect(template).toContain("None, because");
    expect(template).toContain("<details>");

    const rawResult = validatePrBody(template);
    expect(rawResult.ok).toBe(false);
    expect(rawResult.sections.Performance.status).toBe("invalid");
    expect(rawResult.sections.ELI5.status).toBe("invalid");
  });

  it("validates .github/workflows/pr-contract.yml triggers, ubuntu-slim runner, draft guard, and advisory switch", () => {
    const raw = readFileSync(WORKFLOW_PATH, "utf8");
    const parsed = parseYaml(raw) as {
      on?: { pull_request?: { types?: string[] } };
      permissions?: Record<string, string>;
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      jobs?: Record<
        string,
        {
          if?: string;
          "runs-on"?: string;
          steps?: Array<{
            uses?: string;
            env?: Record<string, string>;
            run?: string;
          }>;
        }
      >;
    };

    expect(parsed.on?.pull_request?.types).toEqual([
      "opened",
      "edited",
      "reopened",
      "synchronize",
      "ready_for_review",
      "converted_to_draft",
    ]);
    expect(parsed.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    expect(parsed.concurrency?.group).toBe(
      "pr-contract-${{ github.event.pull_request.number }}",
    );
    expect(parsed.concurrency?.["cancel-in-progress"]).toBe(true);

    const job = parsed.jobs?.["pr-contract"];
    expect(job).toBeDefined();
    expect(job?.["runs-on"]).toBe("ubuntu-slim");
    expect(job?.if).toBe("github.event.pull_request.draft != true");
    expect(raw).toContain("vars.PR_CONTRACT_ENFORCE");
    expect(raw).toContain("scripts/ci/check-pr-sections.mjs");
  });
});
