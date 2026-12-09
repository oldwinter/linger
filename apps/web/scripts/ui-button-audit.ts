import os from "node:os";
import path from "node:path";

import { formatMarkdownReport } from "./ui-button-audit/probes";
import { runUiButtonAudit } from "./ui-button-audit/runner";

interface CliArgs {
  readonly allowDestructive: boolean;
  readonly baseUrl?: string;
  readonly email?: string;
  readonly emitFindingsPath?: string;
  readonly failOnMedium: boolean;
  readonly help: boolean;
  readonly includeSharedChromePerRoute: boolean;
  readonly locale?: string;
  readonly maxButtonsPerRoute?: number;
  readonly outDir: string;
  readonly password?: string;
  readonly routes: readonly string[];
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let allowDestructive = false;
  let baseUrl: string | undefined;
  let email: string | undefined;
  let emitFindingsPath: string | undefined;
  let failOnMedium = false;
  let help = false;
  let includeSharedChromePerRoute = false;
  let locale: string | undefined;
  let maxButtonsPerRoute: number | undefined;
  let outDir = path.join(os.tmpdir(), `linger-ui-button-audit-${Date.now()}`);
  let password: string | undefined;
  const routes: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      continue;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--allow-destructive") {
      allowDestructive = true;
    } else if (arg === "--fail-on-medium") {
      failOnMedium = true;
    } else if (arg === "--include-shared-chrome") {
      includeSharedChromePerRoute = true;
    } else if (arg === "--locale") {
      locale = argv[++i];
    } else if (arg === "--url") {
      baseUrl = argv[++i];
    } else if (arg === "--email") {
      email = argv[++i];
    } else if (arg === "--password") {
      password = argv[++i];
    } else if (arg === "--out-dir") {
      outDir = argv[++i] ?? outDir;
    } else if (arg === "--emit-findings") {
      emitFindingsPath = argv[++i];
    } else if (arg === "--max-buttons") {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) {
        maxButtonsPerRoute = Math.floor(parsed);
      }
    } else if (arg === "--route" || arg === "--routes") {
      const raw = argv[++i] ?? "";
      for (const item of raw.split(",")) {
        const trimmed = item.trim();
        if (trimmed) routes.push(trimmed);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    allowDestructive,
    baseUrl,
    email,
    emitFindingsPath,
    failOnMedium,
    help,
    includeSharedChromePerRoute,
    locale,
    maxButtonsPerRoute,
    outDir,
    password,
    routes,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: pnpm --filter @linger/web run audit:buttons -- [options]",
      "",
      "Options:",
      "  --url <origin>             Target an existing live Linger Web URL (omit to run isolated fixture mode)",
      "  --email <email>            Sign-in email when targeting a live authenticated stack",
      "  --password <password>      Sign-in password when targeting a live authenticated stack",
      "  --routes <r1,r2,...>       Comma-separated route paths to sweep (repeatable via --route)",
      "  --out-dir <dir>            Directory for report.json, report.md, and defect screenshots",
      "  --emit-findings <file>     Emit evolution/intake schema_version=1 findings JSON",
      "  --max-buttons <n>          Cap audited buttons per route (default: 80)",
      "  --include-shared-chrome    Re-audit shared sidebar navigation buttons on every route",
      "  --locale <bcp47>           Browser locale (default: en-US, e.g. zh-CN)",
      "  --allow-destructive        Include destructive/logout buttons (off by default)",
      "  --fail-on-medium           Exit non-zero on medium-severity defects (e.g. DEAD_BUTTON) too",
      "  --help                     Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const report = await runUiButtonAudit({
    allowDestructive: args.allowDestructive,
    baseUrl: args.baseUrl,
    email: args.email,
    emitFindingsPath: args.emitFindingsPath,
    includeSharedChromePerRoute: args.includeSharedChromePerRoute,
    locale: args.locale,
    maxButtonsPerRoute: args.maxButtonsPerRoute,
    outDir: args.outDir,
    password: args.password,
    routes: args.routes.length > 0 ? args.routes : undefined,
  });

  process.stdout.write(`\n${formatMarkdownReport(report)}\n`);
  process.stdout.write(
    `Artifacts written to ${path.resolve(args.outDir)} (report.json, report.md, screenshots/)\n`,
  );

  const blockingDefects = report.defects.filter((defect) =>
    args.failOnMedium
      ? true
      : defect.severity === "critical" || defect.severity === "high",
  );
  if (blockingDefects.length > 0) {
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `ui-button-audit failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
