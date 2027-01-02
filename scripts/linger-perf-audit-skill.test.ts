import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  isHardSkippedPath,
  isTestPath,
  walkFiles,
} from "../.agents/skills/linger-perf-audit/scripts/lib/walk.mjs";
import {
  ALL_RULES,
  parseArgs,
  runScan,
} from "../.agents/skills/linger-perf-audit/scripts/perf-scan.mjs";
import { runCiRules } from "../.agents/skills/linger-perf-audit/scripts/rules/ci-rules.mjs";
import { runGoRules } from "../.agents/skills/linger-perf-audit/scripts/rules/go-rules.mjs";
import { runNodeDesktopRules } from "../.agents/skills/linger-perf-audit/scripts/rules/node-desktop-rules.mjs";
import {
  runPostgresRules,
  stripGooseDown,
} from "../.agents/skills/linger-perf-audit/scripts/rules/postgres-rules.mjs";
import { runWebRules } from "../.agents/skills/linger-perf-audit/scripts/rules/web-rules.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SKILL_DIR = path.join(REPO_ROOT, ".agents/skills/linger-perf-audit");
const CLI_PATH = path.join(SKILL_DIR, "scripts/perf-scan.mjs");
const ALL_RULE_IDS = ALL_RULES.map((rule) => rule.id);
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

describe("linger-perf-audit skill: Go rules", () => {
  it("flags unbounded io.ReadAll and ReadBytes while allowing LimitReader and MaxBytesReader", () => {
    const file = "apps/teamhub/internal/proxy/stream.go";
    const bad = [
      "package proxy",
      "func handle(w http.ResponseWriter, r *http.Request, resp *http.Response, br *bufio.Reader) {",
      "  if resp.StatusCode >= 400 {",
      "    _, _ = io.ReadAll(io.LimitReader(resp.Body, 1024))",
      "    return",
      "  }",
      "  _, _ = io.ReadAll(resp.Body)",
      "  _, _ = br.ReadBytes('\\n')",
      "}",
    ].join("\n");
    const findings = runGoRules(file, bad, ["go-unbounded-read"]);
    expect(findings.map((f) => f.line)).toEqual([7, 8]);

    const safe = [
      "package proxy",
      "func handle(w http.ResponseWriter, r *http.Request, resp *http.Response) {",
      "  r.Body = http.MaxBytesReader(w, r.Body, 4096)",
      "  _, _ = io.ReadAll(r.Body)",
      "  _, _ = io.ReadAll(io.LimitReader(resp.Body, 4096))",
      '  sr := bufio.NewReader(strings.NewReader("hello\\n"))',
      "  _, _ = sr.ReadString('\\n')",
      "  // io.ReadAll(resp.Body) in comment must be ignored",
      "}",
    ].join("\n");
    expect(runGoRules(file, safe, ["go-unbounded-read"])).toEqual([]);
  });

  it("flags time.After inside for loops and time.Tick while ignoring outside-loop or comment usage", () => {
    const file = "apps/computer/local-daemon/internal/daemon/worker.go";
    const source = [
      "package daemon",
      "func run(ctx context.Context) {",
      "  _ = time.After(time.Second)",
      "  _ = time.Tick(time.Second)",
      "  for {",
      "    select {",
      "    case <-time.After(time.Second):",
      "    case <-ctx.Done():",
      "      return",
      "    }",
      "  }",
      "  // time.Tick(time.Second) and for { <-time.After(time.Second) }",
      "}",
    ].join("\n");
    const findings = runGoRules(file, source, [
      "go-time-after-in-loop",
      "go-time-tick",
    ]);
    expect(findings.map((f) => [f.ruleId, f.line])).toEqual([
      ["go-time-tick", 4],
      ["go-time-after-in-loop", 7],
    ]);
  });

  it("flags http.DefaultClient and timeout-less http.Client literals", () => {
    const file = "apps/teamhub/internal/client/http.go";
    const source = [
      "package client",
      "func bad() {",
      "  _ = http.DefaultClient",
      "  _ = &http.Client{Transport: http.DefaultTransport}",
      "}",
      "func good() {",
      "  _ = &http.Client{Timeout: 5 * time.Second}",
      "  c := &http.Client{}",
      "  c.Timeout = 10 * time.Second",
      "}",
    ].join("\n");
    const findings = runGoRules(file, source, ["go-http-client-no-timeout"]);
    expect(findings.map((f) => f.line)).toEqual([3, 4]);
  });

  it("flags outbound HTTP inside BeginTx/WithTx and ignores post-Commit or post-BeginFunc calls", () => {
    const file = "apps/teamhub/internal/voicemedia/service.go";
    const bad = [
      "package voicemedia",
      "func update(ctx context.Context, db Pool, c *http.Client) error {",
      "  return db.BeginFunc(ctx, func(tx Tx) error {",
      '    req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://x", nil)',
      "    _, err := c.Do(req)",
      "    return err",
      "  })",
      "}",
    ].join("\n");
    expect(runGoRules(file, bad, ["go-tx-external-io"])).toHaveLength(1);

    const safe = [
      "package voicemedia",
      "func update(ctx context.Context, db Pool, c *http.Client) error {",
      "  if err := db.BeginFunc(ctx, func(tx Tx) error {",
      "    return tx.Exec(ctx)",
      "  }); err != nil { return err }",
      '  req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://x", nil)',
      "  _, err := c.Do(req)",
      "  return err",
      "}",
    ].join("\n");
    expect(runGoRules(file, safe, ["go-tx-external-io"])).toEqual([]);
  });
});

describe("linger-perf-audit skill: PostgreSQL rules", () => {
  it("strips -- +goose Down, detects exact duplicate and left-prefix indexes, respects DROP INDEX and partial WHERE predicates", () => {
    const migrations = [
      {
        file: "apps/teamhub/migrations/00001_init.sql",
        content: [
          "-- +goose Up",
          "CREATE TABLE public.items (id text PRIMARY KEY, tenant_id text NOT NULL, owner_id text NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL);",
          "CREATE UNIQUE INDEX items_unique_idx ON public.items (tenant_id, owner_id, id) WHERE status = 'active';",
          "CREATE INDEX items_dup_idx ON public.items (tenant_id, owner_id, id) WHERE (status = 'active'::text);",
          "CREATE INDEX items_prefix_idx ON public.items (tenant_id, owner_id) WHERE status = 'active';",
          "CREATE INDEX items_dropped_idx ON public.items (tenant_id, owner_id) WHERE status = 'active';",
          "CREATE INDEX webhook_deliveries_hook_time_idx ON public.items (tenant_id, created_at DESC);",
          "CREATE INDEX webhook_deliveries_rate_limit_idx ON public.items (tenant_id, created_at DESC) WHERE status NOT IN ('signature_failed', 'disabled', 'rate_limited');",
          "CREATE INDEX items_gin_idx ON public.items USING gin (tenant_id);",
          "-- +goose Down",
          "DROP INDEX IF EXISTS public.items_unique_idx;",
          "DROP INDEX IF EXISTS public.webhook_deliveries_rate_limit_idx;",
        ].join("\n"),
      },
      {
        file: "apps/teamhub/migrations/00002_drop.sql",
        content: [
          "-- +goose Up",
          "DROP INDEX IF EXISTS public.items_dropped_idx;",
        ].join("\n"),
      },
    ];

    expect(stripGooseDown(migrations[0].content)).not.toContain(
      "DROP INDEX IF EXISTS public.items_unique_idx",
    );

    const findings = runPostgresRules(migrations, [
      "pg-redundant-left-prefix-index",
    ]);
    const flaggedNames = findings.map((f) => f.message);
    expect(findings).toHaveLength(2);
    expect(flaggedNames.some((m) => m.includes("items_dup_idx"))).toBe(true);
    expect(flaggedNames.some((m) => m.includes("items_prefix_idx"))).toBe(true);
    expect(flaggedNames.some((m) => m.includes("items_dropped_idx"))).toBe(
      false,
    );
    expect(
      flaggedNames.some((m) => m.includes("webhook_deliveries_rate_limit_idx")),
    ).toBe(false);
    expect(flaggedNames.some((m) => m.includes("items_gin_idx"))).toBe(false);
  });

  it("flags unindexed foreign keys only in newly added diff migrations and allows multi-tenant column-order coverage", () => {
    const migrations = [
      {
        file: "apps/teamhub/migrations/00001_base.sql",
        content:
          "-- +goose Up\nCREATE TABLE public.parents (id text PRIMARY KEY, tenant_id text NOT NULL);\n",
      },
      {
        file: "apps/teamhub/migrations/00002_child.sql",
        content: [
          "-- +goose Up",
          "CREATE TABLE public.children (",
          "  id text PRIMARY KEY,",
          "  tenant_id text NOT NULL,",
          "  parent_id text NOT NULL,",
          "  orphan_parent_id text NOT NULL REFERENCES public.parents(id),",
          "  CONSTRAINT children_parent_fk FOREIGN KEY (parent_id, tenant_id) REFERENCES public.parents(id, tenant_id)",
          ");",
          "CREATE INDEX children_parent_idx ON public.children (tenant_id, parent_id);",
        ].join("\n"),
      },
    ];

    const findings = runPostgresRules(migrations, ["pg-unindexed-fk-in-diff"], {
      addedFiles: new Set(["apps/teamhub/migrations/00002_child.sql"]),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("orphan_parent_id");

    expect(
      runPostgresRules(migrations, ["pg-unindexed-fk-in-diff"], {
        addedFiles: new Set(),
      }),
    ).toEqual([]);
  });

  it("replays real apps/teamhub/migrations without flagging webhook_deliveries_rate_limit_idx", () => {
    const migDir = path.join(REPO_ROOT, "apps/teamhub/migrations");
    const sqlFiles = readdirSync(migDir)
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => ({
        file: `apps/teamhub/migrations/${name}`,
        content: readFileSync(path.join(migDir, name), "utf8"),
      }));

    const findings = runPostgresRules(sqlFiles, [
      "pg-redundant-left-prefix-index",
    ]);
    expect(
      findings.some((f) =>
        f.message.includes("webhook_deliveries_rate_limit_idx"),
      ),
    ).toBe(false);
  });
});

describe("linger-perf-audit skill: Node, Desktop, Web, and CI rules", () => {
  it("flags sync I/O inside async/IPC handlers while allowing startup top-level init", () => {
    const file = "apps/desktop/src/main/service.ts";
    const source = [
      "const bootConfig = readFileSync('/tmp/boot.json', 'utf8');",
      "function initBootSync() { return statSync('/tmp/boot.json'); }",
      "async function handleRequest() {",
      "  return readFileSync('/tmp/hot.json', 'utf8');",
      "}",
      "ipcMain.handle('load', () => {",
      "  return execFileSync('git', ['status']);",
      "});",
    ].join("\n");
    const findings = runNodeDesktopRules(file, source, ["node-hot-sync-io"]);
    expect(findings.map((f) => f.line)).toEqual([4, 7]);
  });

  it("flags unbounded base64 data-URI regexes without length caps", () => {
    const file = "packages/document-files/src/media.ts";
    const bad = "const re = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/;\n";
    expect(
      runNodeDesktopRules(file, bad, ["node-unbounded-base64-regex"]),
    ).toHaveLength(1);

    const safe = [
      "if (input.length > MAX_INLINE_BYTES) return null;",
      "const re = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/;",
    ].join("\n");
    expect(
      runNodeDesktopRules(file, safe, ["node-unbounded-base64-regex"]),
    ).toEqual([]);
  });

  it("flags fs.watch without .on('error') and passes when error handler is attached", () => {
    const file = "apps/desktop/src/main/watcher.ts";
    const bad = [
      'import { watch } from "node:fs";',
      "const w = watch('/tmp/dir', () => {});",
      "w.unref();",
    ].join("\n");
    expect(
      runNodeDesktopRules(file, bad, ["node-fs-watch-no-error"]),
    ).toHaveLength(1);

    const safe = [
      'import fs from "node:fs";',
      "const w = fs.watch('/tmp/dir', () => {});",
      "w.on('error', () => {});",
    ].join("\n");
    expect(runNodeDesktopRules(file, safe, ["node-fs-watch-no-error"])).toEqual(
      [],
    );
  });

  it("enforces web polling discipline, heavy static imports, and body subtree MutationObserver", () => {
    const chatFile = "apps/web/src/features/rooms/chat/panel.tsx";
    const badWeb = [
      'import mermaid from "mermaid";',
      'import type { Block } from "@blocknote/core";',
      "const q1 = useQuery({ queryKey: ['a'], refetchInterval: 2_000 });",
      "const q2 = useQuery({ queryKey: ['b'], refetchInterval: 2_000, refetchIntervalInBackground: false });",
      "const q3 = useQuery({ queryKey: ['c'], refetchInterval: 30_000 });",
      "const lazyLoad = () => import('mermaid');",
      "observer.observe(document.body, { childList: true, subtree: true });",
      "observer.observe(document.documentElement, { attributes: true });",
    ].join("\n");

    const findings = runWebRules(chatFile, badWeb, [
      "web-heavy-static-import",
      "web-refetch-without-bg-discipline",
      "web-body-subtree-mutation-observer",
    ]);
    expect(findings.map((f) => [f.ruleId, f.line])).toEqual([
      ["web-refetch-without-bg-discipline", 3],
      ["web-heavy-static-import", 1],
      ["web-body-subtree-mutation-observer", 7],
    ]);
  });

  it("flags CI GOCACHE -trimpath drift and unguarded actions/cache writes", () => {
    const ciYml = [
      "jobs:",
      "  teamhub_migrations:",
      "    steps:",
      "      - uses: actions/cache/restore@v6",
      "        with:",
      "          key: go-teamhub-Linux-${{ github.sha }}",
      "      - run: go test ./tests/integration",
      "      - run: go test -trimpath ./tests/unit",
      "      - uses: actions/cache@v6",
      "      - if: github.event_name == 'push' && github.ref == 'refs/heads/main'",
      "        uses: actions/cache/save@v6",
    ].join("\n");

    const findings = runCiRules(".github/workflows/ci.yml", ciYml, [
      "ci-gocache-flag-drift",
      "ci-pr-cache-write-leak",
    ]);
    expect(findings.map((f) => [f.ruleId, f.line])).toEqual([
      ["ci-gocache-flag-drift", 7],
      ["ci-pr-cache-write-leak", 9],
    ]);
  });
});

describe("linger-perf-audit skill: suppressions, exclusions, CLI & metadata", () => {
  it("supports inline perf-scan-ignore only with a non-empty reason", () => {
    const file = "apps/teamhub/internal/sse/client.go";
    const source = [
      "package sse",
      "// perf-scan-ignore: go-http-client-no-timeout (SSE stream uses per-write deadlines)",
      "var okClient = &http.Client{}",
      "// perf-scan-ignore: go-http-client-no-timeout (   )",
      "var badClient = &http.Client{}",
    ].join("\n");
    const findings = runGoRules(file, source, ["go-http-client-no-timeout"]);
    expect(findings.map((f) => f.line)).toEqual([5]);
  });

  it("hard-excludes evolution/** and skills/builtin/** even when passed explicitly", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-perf-walk-"));
    try {
      mkdirSync(path.join(dir, "evolution/guards"), { recursive: true });
      mkdirSync(path.join(dir, "skills/builtin/demo/v1"), { recursive: true });
      mkdirSync(path.join(dir, "apps/teamhub/internal/a"), { recursive: true });
      writeFileSync(
        path.join(dir, "evolution/guards/bad.go"),
        "package g\nfunc f(){ time.Tick(1) }\n",
      );
      writeFileSync(
        path.join(dir, "skills/builtin/demo/v1/bad.ts"),
        "const r = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/;\n",
      );
      writeFileSync(
        path.join(dir, "apps/teamhub/internal/a/ok.go"),
        "package a\n",
      );

      expect(isHardSkippedPath("evolution/guards/bad.go")).toBe(true);
      expect(isHardSkippedPath("skills/builtin/demo/v1/bad.ts")).toBe(true);
      expect(walkFiles(dir, ["evolution/"])).toEqual([]);
      expect(walkFiles(dir, ["skills/builtin/"])).toEqual([]);
      expect(walkFiles(dir)).toEqual(["apps/teamhub/internal/a/ok.go"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates CLI exit codes (0, 1, 2), JSON schema, --list-rules, and deterministic real-repo scan contracts", () => {
    expect(ALL_RULE_IDS).toHaveLength(15);
    expect(() => parseArgs(["--severity", "bogus"])).toThrow();

    const listRes = spawnSync(
      process.execPath,
      [CLI_PATH, "--list-rules", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(listRes.status).toBe(0);
    expect(JSON.parse(listRes.stdout)).toHaveLength(15);

    const usageErr = spawnSync(
      process.execPath,
      [CLI_PATH, "--base", "origin/main", "--paths", "apps/"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(usageErr.status).toBe(2);

    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), "linger-perf-cli-"));
    try {
      mkdirSync(path.join(fixtureDir, "apps/teamhub/internal/ok"), {
        recursive: true,
      });
      writeFileSync(
        path.join(fixtureDir, "apps/teamhub/internal/ok/clean.go"),
        "package ok\nfunc f() {}\n",
      );
      const cleanRes = spawnSync(
        process.execPath,
        [CLI_PATH, "--root", fixtureDir, "--paths", "apps/", "--json"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      expect(cleanRes.status).toBe(0);
      const cleanReport = JSON.parse(cleanRes.stdout);
      expect(cleanReport.version).toBe(1);
      expect(cleanReport.mode).toBe("paths");
      expect(cleanReport.summary).toEqual({ error: 0, warn: 0, info: 0 });

      writeFileSync(
        path.join(fixtureDir, "apps/teamhub/internal/ok/bad.go"),
        "package ok\nfunc f() { _ = time.Tick(1) }\n",
      );
      const failRes = spawnSync(
        process.execPath,
        [CLI_PATH, "--root", fixtureDir, "--paths", "apps/", "--json"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      expect(failRes.status).toBe(1);
      const failReport = JSON.parse(failRes.stdout);
      expect(failReport.summary.error).toBe(1);
      expect(failReport.findings[0].ruleId).toBe("go-time-tick");
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }

    const walkedFiles = walkFiles(REPO_ROOT);
    const trackedRes = spawnSync("git", ["ls-files"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    expect(trackedRes.status).toBe(0);
    const trackedFileCount = trackedRes.stdout
      .split(/\r?\n/)
      .filter(Boolean).length;

    const smoke = runScan({ root: REPO_ROOT });
    expect(smoke.version).toBe(1);
    expect(smoke.mode).toBe("full");
    expect(smoke.scannedFiles).toBeGreaterThan(1000);
    // Deterministic workload upper-bound contract: full scan must visit every
    // eligible file at most once, never enter hard-skipped directories
    // (node_modules, .git, dist, evolution, skills/builtin), and stay bounded
    // by the repository's tracked file scale.
    expect(smoke.scannedFiles).toBe(walkedFiles.length);
    expect(new Set(walkedFiles).size).toBe(walkedFiles.length);
    expect(walkedFiles.every((rel) => !isHardSkippedPath(rel))).toBe(true);
    expect(smoke.scannedFiles).toBeLessThanOrEqual(trackedFileCount);
    expect(Number.isInteger(smoke.durationMs)).toBe(true);
    expect(smoke.durationMs).toBeGreaterThanOrEqual(0);
    expect(smoke.summary.error + smoke.summary.warn + smoke.summary.info).toBe(
      smoke.findings.length,
    );
    for (let i = 0; i < smoke.findings.length; i += 1) {
      const current = smoke.findings[i]!;
      expect(isHardSkippedPath(current.file)).toBe(false);
      expect(isTestPath(current.file)).toBe(false);
      if (i > 0) {
        const prev = smoke.findings[i - 1]!;
        const order =
          prev.file.localeCompare(current.file) ||
          prev.line - current.line ||
          prev.ruleId.localeCompare(current.ruleId);
        expect(order).toBeLessThanOrEqual(0);
      }
    }

    // Operation-count contract: diff-scoped scan must inspect only the diffed
    // files rather than walking the >1,000-file repository.
    const diffTargets = walkFiles(REPO_ROOT, ["scripts/ratchets"])
      .filter((rel) => !isTestPath(rel))
      .slice(0, 2);
    expect(diffTargets).toHaveLength(2);
    const diffScan = runScan({
      root: REPO_ROOT,
      base: "oldwinter/main",
      gitExec: (args: readonly string[]) => {
        if (args[0] === "merge-base") return "deadbeef\n";
        if (args[0] === "diff") {
          return `${diffTargets.map((file) => `M\0${file}`).join("\0")}\0`;
        }
        return "";
      },
    });
    expect(diffScan.mode).toBe("diff");
    expect(diffScan.scannedFiles).toBe(diffTargets.length);
    expect(diffScan.scannedFiles).toBeLessThan(smoke.scannedFiles);
  });

  it("enforces SKILL.md frontmatter, existing reference links, and English-only skill files", () => {
    const skillMdPath = path.join(SKILL_DIR, "SKILL.md");
    const skillMd = readFileSync(skillMdPath, "utf8");
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(skillMd);
    expect(fmMatch).not.toBeNull();
    const frontmatter = parseYaml(fmMatch![1]) as {
      name?: string;
      description?: string;
    };
    expect(frontmatter.name).toBe("linger-perf-audit");
    expect((frontmatter.description ?? "").length).toBeGreaterThan(40);

    for (const linkMatch of skillMd.matchAll(/\[[^\]]+\]\(([^)#]+)\)/g)) {
      const target = linkMatch[1];
      if (/^[a-z]+:/i.test(target)) continue;
      expect(existsSync(path.resolve(SKILL_DIR, target))).toBe(true);
    }

    const checkEnglishOnly = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) checkEnglishOnly(full);
        else {
          const text = readFileSync(full, "utf8");
          expect(CJK_RE.test(text), `${full} contains CJK characters`).toBe(
            false,
          );
        }
      }
    };
    checkEnglishOnly(SKILL_DIR);
  });
});
