import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";

import { checkReport, junit } from "./evidence.mjs";
import { execute, redact } from "./process.mjs";
import { plan, ports, stages } from "./plan.mjs";
import { configureStageEnvironment } from "./stage-environment.mjs";

const selected = plan(process.argv.slice(2));
const output = resolve("test-results/verification");
mkdirSync(output, { recursive: true });
const run = mkdtempSync(join(output, "run-"));
const scratch = mkdtempSync(join(tmpdir(), "linger-verification-"));
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => controller.abort(signal));
}

const results = [];
const write = (text) => process.stdout.write(text + "\n");
const summary = {
  mode: process.argv[2],
  selected,
  results,
  status: "incomplete",
};
function save() {
  writeFileSync(join(run, "summary.json"), JSON.stringify(summary, null, 2));
  writeFileSync(join(run, "summary.xml"), junit(selected, results));
}

function environment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(?:APP_URL|E2E_|ROOM_DOCUMENT_|ROOM_STARTUP_|VERIFY_LINGER_|VERIFY_CONNECTOR_CLI|CONNECTOR_CLI_PROOF_CONFIG|PLAYWRIGHT_(?:CHECKUP_|ROOM_|SKIP_|JSON_|JUNIT_)|TEAMHUB_|LINGER_|TEST_DATABASE_URL|DATABASE_URL|PG(?:HOST|USER|DATABASE|PORT|PASSWORD|SERVICE)|GOFLAGS|VITEST_)/.test(
        key,
      )
    )
      continue;
    env[key] = value;
  }
  return {
    ...env,
    LINGER_VERIFY_ACTIVE: "1",
    GOMAXPROCS: "2",
    RAYON_NUM_THREADS: "2",
    JAVA_TOOL_OPTIONS: "-Xmx512m -XX:ActiveProcessorCount=2",
    E2E_REAL_PG_BIN: process.env.E2E_REAL_PG_BIN ?? "",
    TEAMHUB_MOBILE_RELAY_URL: "off",
    TEAMHUB_MOBILE_LAN_ADDRESS: "",
    TEAMHUB_NODE_SERVICES_URL: "http://127.0.0.1:9",
    LINGER_HOME: join(scratch, "home"),
    TMPDIR: scratch,
  };
}

async function runStage(name) {
  const stage = stages[name];
  const report = join(run, name + (stage.e2e ? "" : ".json"));
  const rerun = "pnpm verify:layer " + name;
  const lines = [];
  const result = { name, rerun, status: "failed" };
  const start = performance.now();
  const startedAt = Date.now();
  write("\n[" + name + "] " + rerun);
  try {
    const env = configureStageEnvironment(name, environment());
    if (stage.database) Object.assign(env, await ports());
    if (stage.playwright || name === "real")
      env.E2E_REAL_CLEANUP_FILE = join(scratch, name + ".shutdown");
    if (stage.playwright) {
      env.ROOM_DOCUMENT_E2E_SHARD = stage.playwright + "/3";
      env.VERIFY_ROOM_STARTUP_PRODUCTION = "1";
      env.PLAYWRIGHT_JSON_OUTPUT_FILE = report;
      env.PLAYWRIGHT_JUNIT_OUTPUT_FILE = join(run, name + ".xml");
    }
    if (
      (stage.playwright || name === "real") &&
      results.some((r) => r.name === "build" && r.status === "passed")
    ) {
      env.E2E_REAL_SKIP_WEB_BUILD = "1";
    }
    const base =
      name === "static"
        ? execFileSync(
            "git",
            ["merge-base", process.env.BASE || "origin/main", "HEAD"],
            { encoding: "utf8" },
          ).trim()
        : undefined;
    const command = stage.command(report, base);
    result.command = command;
    await execute(command, {
      signal: controller.signal,
      env,
      timeout: process.argv[2] === "quick" ? 120_000 : 900_000,
      write: (line) => {
        if (
          stage.playwright &&
          /^\[WebServer\] (?:\{|\[GIN-debug\])/.test(line)
        )
          return;
        lines.push(line);
        if (
          !stage.go ||
          !line.startsWith("{") ||
          line.includes('"Action":"output"')
        )
          write(line);
      },
    });
    result.cases = checkReport(stage, report, lines, startedAt, result);
    if (env.E2E_REAL_CLEANUP_FILE) {
      const receipt = env.E2E_REAL_CLEANUP_FILE;
      if (!existsSync(receipt) || readFileSync(receipt, "utf8") !== "complete")
        throw new Error(
          "missing clean shutdown for " +
            name +
            ". Check backend and database teardown logs.",
        );
      result.shutdown = "complete";
    }
    result.status = "passed";
  } catch (error) {
    result.error = redact(error.message);
    if (stage.playwright && !result.scenarios && existsSync(report)) {
      try {
        checkReport(stage, report, lines, startedAt, result);
      } catch (reportError) {
        result.error += "\n" + redact(reportError.message);
      }
    }
    write("FAIL " + name + " - " + result.error + "\nReproduce with " + rerun);
    process.exitCode = 1;
  } finally {
    result.ms = Math.round(performance.now() - start);
    writeFileSync(join(run, name + ".log"), lines.join("\n") + "\n");
    results.push(result);
    save();
    write(name + " " + result.status + " in " + result.ms + "ms");
  }
}

write("Evidence in " + run);
save();
try {
  for (const name of selected) {
    if (controller.signal.aborted) break;
    await runStage(name);
    if (process.exitCode && process.argv[2] === "quick") break;
  }
  if (controller.signal.aborted || results.length !== selected.length)
    process.exitCode = 1;
  summary.status = process.exitCode ? "failed" : "passed";
  save();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
write("Verification " + summary.status + " - " + join(run, "summary.json"));
