import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  applyMaxTokens,
  BUDGET_NARROWING_HINT,
  compactJsonValue,
  estimateTokens,
  formatJsonWithBudget,
  parseFieldsFlag,
  parseMaxTokensFlag,
  projectFields,
} from "./output-budget.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runOffline(args: readonly string[]) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-output-budget-"));
  roots.push(cwd);
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("offline test must not call fetch");
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    env: { HOME: path.join(cwd, "missing-home") },
    fetch: fetcher,
    stdout: (chunk) => {
      stdout.push(chunk);
    },
    stderr: (chunk) => {
      stderr.push(chunk);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

describe("output budget flags (--fields, --compact, --max-tokens)", () => {
  describe("--fields validation and projection", () => {
    it("projects flat and nested dot-path fields on plain objects", () => {
      const payload = {
        actor: {
          kind: "anotherme",
          agent_id: "agent_1",
          tenant_id: "tenant_1",
          room_id: "room_1",
        },
        policy: {
          mode: "default",
          read_only_sweep: false,
          allowed_action_count: 180,
        },
        sandbox_passport: null,
      };
      const fields = parseFieldsFlag(
        "actor.kind,policy.mode,policy.read_only_sweep",
      );
      expect(projectFields(payload, fields)).toEqual({
        actor: { kind: "anotherme" },
        policy: { mode: "default", read_only_sweep: false },
      });
    });

    it("projects primary array items in standard list envelopes while preserving pagination cursors", () => {
      const envelope = {
        items: [
          {
            id: "doc_1",
            title: "Roadmap",
            body: "Very long body text",
            meta: { owner: "alice", secret_extra: "ignored" },
          },
          {
            id: "doc_2",
            title: "Design",
            body: "Another long body",
            meta: { owner: "bob", secret_extra: "ignored" },
          },
        ],
        next_cursor: "cursor_page_2",
        has_more: true,
        total: 42,
        count: 2,
        extra_noise: "should_not_appear",
      };
      const fields = parseFieldsFlag("id,meta.owner");
      expect(projectFields(envelope, fields)).toEqual({
        items: [
          { id: "doc_1", meta: { owner: "alice" } },
          { id: "doc_2", meta: { owner: "bob" } },
        ],
        next_cursor: "cursor_page_2",
        has_more: true,
        total: 42,
        count: 2,
      });
    });

    it("projects each element when root is an array", () => {
      const root = [
        { id: "a", name: "Alpha", hidden: 1 },
        { id: "b", name: "Beta", hidden: 2 },
      ];
      expect(projectFields(root, parseFieldsFlag("id,name"))).toEqual([
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
      ]);
    });

    it("rejects empty, malformed, and prototype-pollution keys with exit code 2", async () => {
      const badInputs = [
        "",
        "   ",
        "a,,b",
        ".leading",
        "trailing.",
        "__proto__",
        "actor.__proto__.polluted",
        "constructor",
        "actor.constructor",
        "prototype",
        "a.b.c.d.e.f.g.h.i",
        "bad field",
        "a;b",
      ];
      for (const bad of badInputs) {
        expect(() => parseFieldsFlag(bad), bad).toThrow();
        const res = await runOffline([
          "doctor",
          "--offline",
          "--fields",
          bad,
          "--json",
        ]);
        expect(res.code, bad).toBe(2);
        const err = JSON.parse(res.stderr).error;
        expect(err.code, bad).toBe("invalid_input");
        expect(err.next_action, bad).toBe("fix_arguments");
        expect(err.retryable, bad).toBe(false);
      }
    });

    it("rejects --fields with missing values or leading-hyphen tokens while allowing valid --fields alongside --compact", async () => {
      const badInvocations: ReadonlyArray<readonly string[]> = [
        ["doctor", "--offline", "--fields", "--compact", "--json"],
        ["doctor", "--offline", "--fields", "-id", "--json"],
        ["doctor", "--offline", "--fields=--compact", "--json"],
        ["doctor", "--offline", "--fields=-id", "--json"],
        ["doctor", "--offline", "--fields", "actor.-bad", "--json"],
        ["doctor", "--offline", "--json", "--fields"],
      ];
      for (const argv of badInvocations) {
        const res = await runOffline(argv);
        expect(res.code, argv.join(" ")).toBe(2);
        const err = JSON.parse(res.stderr).error;
        expect(["usage", "invalid_input"], argv.join(" ")).toContain(err.code);
        expect(err.next_action, argv.join(" ")).toBe("fix_arguments");
        expect(err.retryable, argv.join(" ")).toBe(false);
      }

      const good = await runOffline([
        "doctor",
        "--offline",
        "--fields",
        "status,cli_version",
        "--compact",
        "--json",
      ]);
      expect(good.code).toBe(0);
      expect(good.stderr).toBe("");
      const parsed = JSON.parse(good.stdout) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(["cli_version", "status"]);
    });
  });

  describe("--compact noise stripping and single-line JSON", () => {
    it("strips null, undefined, empty objects, and empty strings while preserving false, 0, empty arrays, and reserved keys", () => {
      const input = {
        id: "",
        status: null,
        error: {},
        _budget: { truncated: true },
        zero: 0,
        disabled: false,
        empty_array: [],
        empty_str: "",
        null_val: null,
        undef_val: undefined,
        empty_obj: {},
        nested_empty: { a: null, b: "", c: {} },
        nested_valid: { keep: "yes", drop: null, count: 0, ok: false },
        list: [{ keep: 1, drop: "" }, null, "", { only_null: null }, 0, false],
      };
      const compacted = compactJsonValue(input);
      expect(compacted).toEqual({
        id: "",
        status: null,
        error: {},
        _budget: { truncated: true },
        zero: 0,
        disabled: false,
        empty_array: [],
        nested_valid: { keep: "yes", count: 0, ok: false },
        list: [{ keep: 1 }, 0, false],
      });
      const serialized = formatJsonWithBudget(input, { compact: true });
      expect(serialized).not.toContain("\n");
      expect(() => JSON.parse(serialized)).not.toThrow();
    });
  });

  describe("--max-tokens deterministic bounding and _budget metadata", () => {
    it("rejects invalid, NaN, zero, negative, and below-floor (< 64) values cleanly", async () => {
      for (const bad of ["0", "-10", "32", "63", "NaN", "12.5", "100px", ""]) {
        expect(() => parseMaxTokensFlag(bad), bad).toThrow();
        const res = await runOffline([
          "doctor",
          "--offline",
          "--max-tokens",
          bad,
          "--json",
        ]);
        expect(res.code, bad).toBe(2);
        const err = JSON.parse(res.stderr).error;
        expect(err.code, bad).toBe("invalid_input");
        expect(err.next_action, bad).toBe("fix_arguments");
        expect(err.retryable, bad).toBe(false);
      }
    });

    it("strictly guarantees estimated_tokens <= max_tokens at the exact minimum boundary (64), even with huge omitted_items and on doctor --offline", async () => {
      const hugeList = {
        id: "huge_envelope",
        status: "ok",
        items: Array.from({ length: 10_000 }, (_, i) => ({
          id: `item_${i}`,
          title: `Long item title ${i}`,
        })),
        extra: "X".repeat(2000),
      };
      const minOut = applyMaxTokens(hugeList, 64);
      const minParsed = JSON.parse(minOut.serialized) as {
        _budget: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(minParsed._budget.truncated).toBe(true);
      expect(minParsed._budget.max_tokens).toBe(64);
      expect(minParsed._budget.omitted_items).toBe(10_000);
      expect(minParsed._budget.estimated_tokens).toBe(
        estimateTokens(minOut.serialized),
      );
      expect(minParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(estimateTokens(minOut.serialized)).toBeLessThanOrEqual(64);

      const worstCaseEnvelope = JSON.stringify({
        _budget: {
          truncated: true,
          max_tokens: 64,
          estimated_tokens: 64,
          omitted_items: 1_000_000,
          narrowing_hint: BUDGET_NARROWING_HINT,
        },
      });
      expect(estimateTokens(worstCaseEnvelope)).toBeLessThanOrEqual(64);

      const doctorRes = await runOffline([
        "doctor",
        "--offline",
        "--max-tokens",
        "64",
        "--json",
      ]);
      expect(doctorRes.code).toBe(0);
      expect(doctorRes.stderr).toBe("");
      const trimmedStdout = doctorRes.stdout.trim();
      const doctorParsed = JSON.parse(trimmedStdout) as {
        _budget: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(doctorParsed._budget.truncated).toBe(true);
      expect(doctorParsed._budget.max_tokens).toBe(64);
      expect(doctorParsed._budget.estimated_tokens).toBe(
        estimateTokens(trimmedStdout),
      );
      expect(doctorParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(estimateTokens(trimmedStdout)).toBeLessThanOrEqual(64);
    });

    it("returns output unchanged without _budget when within budget", () => {
      const payload = { id: "item_1", status: "ok", count: 3 };
      const out = applyMaxTokens(payload, 200);
      expect(out.serialized).toBe(JSON.stringify(payload));
      expect(JSON.parse(out.serialized)).not.toHaveProperty("_budget");
    });

    it("trims array tails deterministically while keeping head items and accurate _budget metadata", () => {
      const payload = {
        items: Array.from({ length: 40 }, (_, i) => ({
          id: `item_${i}`,
          title: `Work item number ${i} with descriptive payload text`,
        })),
        next_cursor: "cursor_2",
      };
      const budget = 150;
      const out = applyMaxTokens(payload, budget);
      const parsed = JSON.parse(out.serialized) as {
        items: Array<{ id: string }>;
        next_cursor: string;
        _budget: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(parsed.items.length).toBeGreaterThan(0);
      expect(parsed.items.length).toBeLessThan(40);
      expect(parsed.items[0]?.id).toBe("item_0");
      expect(parsed.next_cursor).toBe("cursor_2");
      expect(parsed._budget).toEqual({
        truncated: true,
        max_tokens: budget,
        estimated_tokens: estimateTokens(out.serialized),
        omitted_items: 40 - parsed.items.length,
        narrowing_hint: BUDGET_NARROWING_HINT,
      });
      expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(budget);
    });

    it("truncates oversized strings safely to valid JSON within budget", () => {
      const payload = {
        id: "doc_long",
        status: "ok",
        summary: "A".repeat(4000),
      };
      const budget = 120;
      const out = applyMaxTokens(payload, budget);
      const parsed = JSON.parse(out.serialized) as {
        id: string;
        summary: string;
        _budget: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(parsed.id).toBe("doc_long");
      expect(parsed.summary.endsWith("...")).toBe(true);
      expect(parsed.summary.length).toBeLessThan(4000);
      expect(parsed._budget.truncated).toBe(true);
      expect(parsed._budget.max_tokens).toBe(budget);
      expect(parsed._budget.estimated_tokens).toBe(
        estimateTokens(out.serialized),
      );
      expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(budget);
      expect(parsed._budget.narrowing_hint).toBe(BUDGET_NARROWING_HINT);
    });

    it("supports combined --fields + --compact + --max-tokens end-to-end on CLI commands while keeping --help and --schema clean", async () => {
      const res = await runOffline([
        "capabilities",
        "search",
        "docs",
        "--limit",
        "20",
        "--fields",
        "command,tier,description",
        "--compact",
        "--max-tokens",
        "120",
        "--json",
      ]);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout.trim()).not.toContain("\n");
      const parsed = JSON.parse(res.stdout) as {
        matches: Array<Record<string, unknown>>;
        total_matches: number;
        _budget?: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(parsed.total_matches).toBeGreaterThan(0);
      for (const match of parsed.matches) {
        expect(Object.keys(match).sort()).toEqual([
          "command",
          "description",
          "tier",
        ]);
      }
      if (parsed._budget) {
        expect(parsed._budget.truncated).toBe(true);
        expect(parsed._budget.max_tokens).toBe(120);
        expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(120);
        expect(parsed._budget.estimated_tokens).toBe(
          estimateTokens(res.stdout.trim()),
        );
      }

      // --help and --schema remain unaffected and never expose global budget flags as unknown/extra noise.
      const help = await runOffline(["whoami", "--help"]);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("--capabilities");

      const schema = await runOffline(["whoami", "--schema", "--json"]);
      expect(schema.code).toBe(0);
      const schemaObj = JSON.parse(schema.stdout) as Record<string, unknown>;
      expect(schemaObj).not.toHaveProperty("_budget");
      expect(schemaObj.command).toEqual(["whoami"]);
    });

    it("does not steal --compact when passed after -- as a positional query", async () => {
      const res = await runOffline([
        "capabilities",
        "search",
        "--",
        "--compact",
      ]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('for "--compact"');
      expect(() => JSON.parse(res.stdout)).toThrow();
    });
  });
});
