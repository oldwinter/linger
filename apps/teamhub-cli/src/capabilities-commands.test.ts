import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { commandSchema, findCommand } from "./domain-commands.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runOffline(args: readonly string[]) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-capabilities-"));
  roots.push(cwd);
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("offline test must never call fetch");
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    // Intentionally empty credentials / nonexistent HOME to prove execution
    // completes before loadConfig() touches disk or environment secrets.
    env: { HOME: path.join(cwd, "missing-home") },
    fetch: fetcher,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

describe("offline capabilities search", () => {
  it("runs before loadConfig with zero credentials and validates stdout against its output schema", async () => {
    const def = findCommand(["capabilities", "search"]);
    expect(def?.offline).toBe(true);
    const schemaDoc = await commandSchema(def!);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const res = await runOffline(["capabilities", "search", "docs", "--json"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.fetcher).not.toHaveBeenCalled();

    const payload = JSON.parse(res.stdout) as {
      query: string;
      total_matches: number;
      matches: Array<{ command: string; schema_command: string }>;
    };
    expect(validate(payload), ajv.errorsText(validate.errors)).toBe(true);
    expect(payload.query).toBe("docs");
    expect(payload.total_matches).toBeGreaterThan(0);
    expect(payload.matches.some((m) => m.command === "docs get")).toBe(true);
  });

  it("filters offline searches by --domain, --tier, and --limit", async () => {
    const docRes = await runOffline([
      "capabilities",
      "search",
      "docs",
      "--domain",
      "docs",
      "--tier",
      "A",
      "--limit",
      "3",
      "--json",
    ]);
    expect(docRes.code).toBe(0);
    const docPayload = JSON.parse(docRes.stdout) as {
      domain: string;
      tier: string;
      matches: Array<{ command: string; domain: string; tier: string }>;
    };
    expect(docPayload.domain).toBe("docs");
    expect(docPayload.tier).toBe("A");
    expect(docPayload.matches.length).toBeLessThanOrEqual(3);
    expect(docPayload.matches.every((m) => m.domain === "docs")).toBe(true);
    expect(docPayload.matches.every((m) => m.tier === "A")).toBe(true);
  });

  it("keeps --help and --schema strictly English-only with zero Han characters", async () => {
    const helpRes = await runOffline(["capabilities", "search", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(/\p{Script=Han}/u.test(helpRes.stdout)).toBe(false);

    const schemaRes = await runOffline([
      "capabilities",
      "search",
      "--schema",
      "--json",
    ]);
    expect(schemaRes.code).toBe(0);
    expect(/\p{Script=Han}/u.test(schemaRes.stdout)).toBe(false);
  });

  it("rejects empty queries, invalid --tier, and out-of-range --limit with exit code 2", async () => {
    const empty = await runOffline(["capabilities", "search", "   "]);
    expect(empty.code).toBe(2);

    const badTier = await runOffline([
      "capabilities",
      "search",
      "docs",
      "--tier",
      "Z",
    ]);
    expect(badTier.code).toBe(2);

    const badLimit = await runOffline([
      "capabilities",
      "search",
      "docs",
      "--limit",
      "99",
    ]);
    expect(badLimit.code).toBe(2);
  });
});
