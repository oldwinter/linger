import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  applyMaxTokens,
  BUDGET_NARROWING_HINT,
  COMPACT_BUDGET_NARROWING_HINT,
  compactJsonValue,
  estimateJsonTokens,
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

    it("protects identifiers and core event schema fields while prioritizing free-text truncation (#2741)", () => {
      const cjkExcerpt =
        "\u8fd9\u662f\u4e00\u6761\u5f88\u957f\u7684\u4e2d\u6587\u6d88\u606f\u6458\u8981\uff0c\u7528\u4e8e\u6d4b\u8bd5\u8f93\u51fa\u9884\u7b97\u622a\u65ad\u884c\u4e3a\u3002".repeat(
          6,
        );
      const eventPayload = {
        seq: 1,
        type: "message.created",
        occurred_at: "2026-12-27T06:00:01Z",
        room_id: "room_abc123456789",
        actor_id: "actor_1234567890abcdef",
        resource_id: "msg_1234567890abcdef",
        excerpt: cjkExcerpt,
      };

      // Realistic budgets preserve every identifier and core field intact while truncating only excerpt.
      for (const budget of [96, 128]) {
        const out = applyMaxTokens(eventPayload, budget);
        const parsed = JSON.parse(out.serialized) as Record<string, unknown> & {
          _budget: {
            truncated: boolean;
            max_tokens: number;
            estimated_tokens: number;
            omitted_items: number;
          };
        };
        expect(parsed.seq, `budget=${budget}`).toBe(1);
        expect(parsed.type, `budget=${budget}`).toBe("message.created");
        expect(parsed.occurred_at, `budget=${budget}`).toBe(
          "2026-12-27T06:00:01Z",
        );
        expect(parsed.room_id, `budget=${budget}`).toBe("room_abc123456789");
        expect(parsed.actor_id, `budget=${budget}`).toBe(
          "actor_1234567890abcdef",
        );
        expect(parsed.resource_id, `budget=${budget}`).toBe(
          "msg_1234567890abcdef",
        );
        expect(typeof parsed.excerpt, `budget=${budget}`).toBe("string");
        expect(
          (parsed.excerpt as string).endsWith("..."),
          `budget=${budget}`,
        ).toBe(true);
        expect(parsed._budget.truncated).toBe(true);
        expect(parsed._budget.estimated_tokens).toBe(
          estimateTokens(out.serialized),
        );
        expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(budget);
      }

      // Tight 64-token floor shortens narrowing_hint before dropping core fields,
      // retaining seq, type, occurred_at, and room_id without corrupting any ID.
      const tightOut = applyMaxTokens(eventPayload, 64);
      const tightParsed = JSON.parse(tightOut.serialized) as Record<
        string,
        unknown
      > & {
        _budget: {
          truncated: boolean;
          max_tokens: number;
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(tightParsed.seq).toBe(1);
      expect(tightParsed.type).toBe("message.created");
      expect(tightParsed.occurred_at).toBe("2026-12-27T06:00:01Z");
      expect(tightParsed.room_id).toBe("room_abc123456789");
      expect(tightParsed.actor_id).toBeUndefined();
      expect(tightParsed.resource_id).toBeUndefined();
      expect(tightParsed.excerpt).toBeUndefined();
      expect(tightParsed._budget.truncated).toBe(true);
      expect(tightParsed._budget.omitted_items).toBe(3);
      expect(tightParsed._budget.narrowing_hint).toBe(
        COMPACT_BUDGET_NARROWING_HINT,
      );
      expect(tightParsed._budget.estimated_tokens).toBe(
        estimateTokens(tightOut.serialized),
      );
      expect(tightParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);

      // Intermediate budgets shed fields in strict priority order without corrupting any ID.
      const midOut = applyMaxTokens(eventPayload, 72);
      const midParsed = JSON.parse(midOut.serialized) as Record<
        string,
        unknown
      > & {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(midParsed.seq).toBe(1);
      expect(midParsed.type).toBe("message.created");
      expect(midParsed.occurred_at).toBe("2026-12-27T06:00:01Z");
      expect(midParsed.room_id).toBe("room_abc123456789");
      expect(midParsed.actor_id).toBeUndefined();
      expect(midParsed.resource_id).toBeUndefined();
      expect(midParsed._budget.omitted_items).toBe(3);
      expect(midParsed._budget.estimated_tokens).toBeLessThanOrEqual(72);

      // An oversized ID is dropped in Pass 4 rather than emitted as a corrupted prefix.
      const giantIdOut = applyMaxTokens(
        {
          seq: 7,
          type: "message.created",
          actor_id: `actor_${"x".repeat(400)}`,
        },
        64,
      );
      const giantIdParsed = JSON.parse(giantIdOut.serialized) as Record<
        string,
        unknown
      > & {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(giantIdParsed.seq).toBe(7);
      expect(giantIdParsed.type).toBe("message.created");
      expect(giantIdParsed.actor_id).toBeUndefined();
      expect(giantIdParsed._budget.omitted_items).toBe(1);
      expect(giantIdParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);

      // Free-text fields truncate before non-protected metadata like title or protected *_ids arrays.
      const prioritizedOut = applyMaxTokens(
        {
          id: "doc_1",
          title: "Quarterly Architecture Review",
          room_ids: ["room_1234567890abcdef"],
          excerpt: "Long body content ".repeat(40),
        },
        96,
      );
      const prioritizedParsed = JSON.parse(prioritizedOut.serialized) as {
        id: string;
        title: string;
        room_ids: string[];
        excerpt: string;
        _budget: { estimated_tokens: number };
      };
      expect(prioritizedParsed.id).toBe("doc_1");
      expect(prioritizedParsed.title).toBe("Quarterly Architecture Review");
      expect(prioritizedParsed.room_ids).toEqual(["room_1234567890abcdef"]);
      expect(prioritizedParsed.excerpt.length).toBeLessThan(
        "Long body content ".repeat(40).length,
      );
      expect(prioritizedParsed._budget.estimated_tokens).toBeLessThanOrEqual(
        96,
      );

      // Protected *_ids arrays trim whole elements in Pass 1/3 and never corrupt individual IDs.
      const protectedArrayOut = applyMaxTokens(
        {
          id: "doc_2",
          room_ids: [
            "room_1234567890abcdef1234567890",
            "room_fedcba09876543210987654321",
          ],
          excerpt: "Long body content ".repeat(40),
        },
        64,
      );
      const protectedArrayParsed = JSON.parse(protectedArrayOut.serialized) as {
        room_ids?: string[];
        _budget: { estimated_tokens: number };
      };
      for (const roomId of protectedArrayParsed.room_ids ?? []) {
        expect(roomId).toBe("room_1234567890abcdef1234567890");
      }
      expect(protectedArrayParsed._budget.estimated_tokens).toBeLessThanOrEqual(
        64,
      );
    });

    it("never mutates or counts detached nested arrays in _budget.omitted_items (#2741)", () => {
      const compactNested = {
        items: Array.from({ length: 10 }, () => ({
          id: "x",
          tags: ["a", "b", "c", "d", "e"],
        })),
      };
      const compactOut = applyMaxTokens(compactNested, 64);
      const compactParsed = JSON.parse(compactOut.serialized) as {
        items: Array<{ id: string; tags: string[] }>;
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(compactParsed.items).toHaveLength(1);
      expect(compactParsed._budget.omitted_items).toBe(9);
      expect(compactParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(compactNested.items).toHaveLength(10);
      expect(compactNested.items.every((item) => item.tags.length === 5)).toBe(
        true,
      );

      // When 1 surviving item still exceeds 64 tokens, only the surviving item's tags are trimmed (9 + 4 = 13, never 49).
      const bulkyNested = {
        items: Array.from({ length: 10 }, (_, idx) => ({
          id: `item_${idx}`,
          description: "D".repeat(120),
          tags: ["a", "b", "c", "d", "e"],
        })),
      };
      const bulkyOut = applyMaxTokens(bulkyNested, 64);
      const bulkyParsed = JSON.parse(bulkyOut.serialized) as {
        items: Array<{ id: string; tags: string[] }>;
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(bulkyParsed.items).toHaveLength(1);
      expect(bulkyParsed.items[0]?.id).toBe("item_0");
      expect(bulkyParsed.items[0]?.tags).toEqual(["a"]);
      expect(bulkyParsed._budget.omitted_items).toBe(13);
      expect(bulkyParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(bulkyNested.items).toHaveLength(10);
      expect(bulkyNested.items.every((item) => item.tags.length === 5)).toBe(
        true,
      );

      // Sibling oversized text also triggers tags trimming on surviving item only (9 + 4 = 13, never 49).
      const siblingNested = {
        items: Array.from({ length: 10 }, () => ({
          id: "x",
          tags: ["a", "b", "c", "d", "e"],
        })),
        extra: "Z".repeat(200),
      };
      const siblingOut = applyMaxTokens(siblingNested, 64);
      const siblingParsed = JSON.parse(siblingOut.serialized) as {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(siblingParsed._budget.omitted_items).toBe(13);
      expect(siblingParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);

      // Multi-level nesting (groups -> items -> tags) counts only reachable pops (4 + 4 + 4 = 12).
      const deepNested = {
        groups: Array.from({ length: 5 }, (_, g) => ({
          id: `g_${g}`,
          items: Array.from({ length: 5 }, (_, i) => ({
            id: `i_${i}`,
            tags: ["a", "b", "c", "d", "e"],
          })),
        })),
        extra: "Y".repeat(200),
      };
      const deepOut = applyMaxTokens(deepNested, 64);
      const deepParsed = JSON.parse(deepOut.serialized) as {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(deepParsed._budget.omitted_items).toBe(12);
      expect(deepParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);

      // Pass 3 emptying an outer 1-element array detaches its child 1-element array without double-counting it.
      const pass3Nested = {
        items: Array.from({ length: 10 }, () => ({
          id: "x",
          tags: ["a", "b", "c", "d", "e"],
        })),
        room_id: "room_1234567890abcdef1234567890",
        actor_id: "actor_1234567890abcdef1234567890",
        resource_id: "res_1234567890abcdef1234567890",
      };
      const pass3Out = applyMaxTokens(pass3Nested, 64);
      const pass3Parsed = JSON.parse(pass3Out.serialized) as {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      // 9 (items 10->1) + 4 (items[0].tags 5->1) + 1 (Pass 3 items 1->0) + dropped IDs (at most 3) <= 17; never inflated by detached children.
      expect(pass3Parsed._budget.omitted_items).toBeLessThanOrEqual(17);
      expect(pass3Parsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
    });

    it("handles undefined and non-JSON-serializable values safely without throwing TypeError (#2741)", () => {
      const direct = applyMaxTokens(undefined, 64);
      expect(direct).toEqual({ value: null, serialized: "null" });
      expect(JSON.parse(direct.serialized)).toBeNull();
      expect(estimateTokens(direct.serialized)).toBeLessThanOrEqual(64);

      expect(formatJsonWithBudget(undefined, { maxTokens: 64 })).toBe("null");
      expect(formatJsonWithBudget(undefined, { compact: true })).toBe("null");
      expect(
        formatJsonWithBudget(undefined, {
          fields: parseFieldsFlag("id"),
          compact: true,
          maxTokens: 64,
        }),
      ).toBe("null");
      expect(formatJsonWithBudget(undefined)).toBe("null");
      expect(estimateJsonTokens(undefined)).toBe(1);
      expect(projectFields(undefined, parseFieldsFlag("id"))).toBeUndefined();
      expect(compactJsonValue(undefined)).toBeUndefined();

      // Objects containing undefined properties must not crash Pass 4 byte-length sorting.
      const withUndefProp = applyMaxTokens(
        {
          id: "doc_undef",
          missing: undefined,
          extra_a: "A".repeat(200),
          extra_b: "B".repeat(200),
          room_id: "room_1234567890abcdef",
          actor_id: "actor_1234567890abcdef",
        },
        64,
      );
      const parsedUndef = JSON.parse(withUndefProp.serialized) as {
        id: string;
        _budget: { truncated: boolean; estimated_tokens: number };
      };
      expect(parsedUndef.id).toBe("doc_undef");
      expect(parsedUndef._budget.truncated).toBe(true);
      expect(parsedUndef._budget.estimated_tokens).toBeLessThanOrEqual(64);
    });

    it("ranks room_id above status and shortens narrowing_hint before dropping microsecond occurred_at (P2-1)", () => {
      const statusEvent = {
        seq: 1,
        type: "message.created",
        occurred_at: "2026-12-27T06:00:01Z",
        room_id: "room_abc123456789",
        actor_id: "actor_1234567890abcdef",
        resource_id: "msg_1234567890abcdef",
        status: "conversation",
        excerpt: "\u4e2d".repeat(100),
      };
      const out72 = applyMaxTokens(statusEvent, 72);
      const parsed72 = JSON.parse(out72.serialized) as Record<
        string,
        unknown
      > & {
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(parsed72.seq).toBe(1);
      expect(parsed72.type).toBe("message.created");
      expect(parsed72.occurred_at).toBe("2026-12-27T06:00:01Z");
      expect(parsed72.room_id).toBe("room_abc123456789");
      expect(parsed72.status).toBeUndefined();
      expect(parsed72._budget.estimated_tokens).toBe(
        estimateTokens(out72.serialized),
      );
      expect(parsed72._budget.estimated_tokens).toBeLessThanOrEqual(72);

      const microEvent = {
        seq: 2,
        type: "confirmation.updated",
        occurred_at: "2026-12-27T06:00:03.123456Z",
        room_id: "room_abc123456789",
        resource_id: "dec_1234567890",
        status: "approved",
        excerpt: "\u4e2d".repeat(100),
      };
      const out64 = applyMaxTokens(microEvent, 64);
      const parsed64 = JSON.parse(out64.serialized) as Record<
        string,
        unknown
      > & {
        _budget: {
          estimated_tokens: number;
          omitted_items: number;
          narrowing_hint: string;
        };
      };
      expect(parsed64.seq).toBe(2);
      expect(parsed64.type).toBe("confirmation.updated");
      expect(parsed64.occurred_at).toBe("2026-12-27T06:00:03.123456Z");
      expect(parsed64.room_id).toBe("room_abc123456789");
      expect(parsed64._budget.narrowing_hint).toBe(
        COMPACT_BUDGET_NARROWING_HINT,
      );
      expect(parsed64._budget.estimated_tokens).toBe(
        estimateTokens(out64.serialized),
      );
      expect(parsed64._budget.estimated_tokens).toBeLessThanOrEqual(64);
    });

    it("protects camelCase identifier and pagination keys (*Id, *Ids, *Cursor, hasMore) from Pass 2 corruption (P2-2)", () => {
      const slackPayload = {
        messages: [
          {
            messageId: "1798370301.123456",
            channelId: "C0123456789",
            text: "\u4e2d".repeat(100),
          },
        ],
        hasMore: false,
      };

      const out67 = applyMaxTokens(slackPayload, 67);
      const parsed67 = JSON.parse(out67.serialized) as {
        messages?: Array<{ messageId?: string; channelId?: string }>;
        hasMore?: boolean;
        _budget: { estimated_tokens: number; omitted_items: number };
      };
      expect(parsed67._budget.estimated_tokens).toBe(
        estimateTokens(out67.serialized),
      );
      expect(parsed67._budget.estimated_tokens).toBeLessThanOrEqual(67);
      expect(parsed67.hasMore).toBe(false);
      for (const msg of parsed67.messages ?? []) {
        if (msg.messageId !== undefined) {
          expect(msg.messageId).toBe("1798370301.123456");
        }
        if (msg.channelId !== undefined) {
          expect(msg.channelId).toBe("C0123456789");
        }
      }

      const out70 = applyMaxTokens(slackPayload, 70);
      const parsed70 = JSON.parse(out70.serialized) as {
        messages: Array<{
          messageId: string;
          channelId: string;
          text: string;
        }>;
        hasMore: boolean;
        _budget: { estimated_tokens: number };
      };
      expect(parsed70.messages[0]?.messageId).toBe("1798370301.123456");
      expect(parsed70.messages[0]?.channelId).toBe("C0123456789");
      expect(parsed70.hasMore).toBe(false);
      expect(parsed70._budget.estimated_tokens).toBeLessThanOrEqual(70);

      const cursorPayload = {
        items: [{ threadIds: ["thr_1234567890abcdef"] }],
        nextCursor: "cursor_abcdefghijklmnopqrstuvwxyz_123456",
        summary: "S".repeat(400),
      };
      const cursorOut = applyMaxTokens(cursorPayload, 96);
      const cursorParsed = JSON.parse(cursorOut.serialized) as {
        items: Array<{ threadIds: string[] }>;
        nextCursor: string;
        _budget: { estimated_tokens: number };
      };
      expect(cursorParsed.items[0]?.threadIds).toEqual([
        "thr_1234567890abcdef",
      ]);
      expect(cursorParsed.nextCursor).toBe(
        "cursor_abcdefghijklmnopqrstuvwxyz_123456",
      );
      expect(cursorParsed._budget.estimated_tokens).toBeLessThanOrEqual(96);
    });

    it("counts both dropped array elements and dropped object properties in _budget.omitted_items (P2-3)", () => {
      const payload = { id: "x".repeat(70), items: ["x".repeat(300)] };
      const out = applyMaxTokens(payload, 64);
      const parsed = JSON.parse(out.serialized) as {
        id: string;
        items?: unknown;
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(parsed.id).toBe("x".repeat(70));
      expect(parsed.items).toBeUndefined();
      expect(parsed._budget.truncated).toBe(true);
      expect(parsed._budget.omitted_items).toBe(2);
      expect(parsed._budget.estimated_tokens).toBe(
        estimateTokens(out.serialized),
      );
      expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
    });

    it("handles huge 300k-element arrays and 4000-level nested objects without stack overflow (P2-4)", () => {
      const huge = Array<number>(300_000).fill(0);
      const hugeOut = applyMaxTokens(huge, 64);
      const hugeParsed = JSON.parse(hugeOut.serialized) as {
        items: number[];
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(hugeParsed._budget.truncated).toBe(true);
      expect(hugeParsed._budget.estimated_tokens).toBe(
        estimateTokens(hugeOut.serialized),
      );
      expect(hugeParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(hugeParsed._budget.omitted_items).toBe(
        300_000 - hugeParsed.items.length,
      );

      let deep: Record<string, unknown> = { leaf: "hello" };
      for (let i = 0; i < 4_000; i += 1) {
        deep = { child: deep };
      }
      expect(() => compactJsonValue(deep)).not.toThrow();
      const deepOut = applyMaxTokens(deep, 64);
      const deepParsed = JSON.parse(deepOut.serialized) as {
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      expect(deepParsed._budget.truncated).toBe(true);
      expect(deepParsed._budget.omitted_items).toBeGreaterThanOrEqual(1);
      expect(deepParsed._budget.estimated_tokens).toBe(
        estimateTokens(deepOut.serialized),
      );
      expect(deepParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
    });

    it("scales near-linearly on 2000 sibling arrays and safely handles lone surrogates and non-JSON primitives (P2-5)", () => {
      const siblings: Record<string, number[]> = {};
      for (let i = 0; i < 2_000; i += 1) {
        siblings[`k_${i}`] = [1, 2];
      }
      // Operation-count contract: O(1) byte-delta tracking must avoid quadratic
      // per-item root JSON.stringify calls across Pass 1, Pass 3, and Pass 4.
      const origStringify = JSON.stringify;
      let rootStringifyCount = 0;
      const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation(((
        value: unknown,
        ...rest: unknown[]
      ) => {
        if (typeof value === "object" && value !== null) {
          rootStringifyCount += 1;
        }
        return origStringify.call(
          JSON,
          value,
          ...(rest as [undefined, undefined]),
        );
      }) as typeof JSON.stringify);
      let siblingsOut: ReturnType<typeof applyMaxTokens>;
      try {
        siblingsOut = applyMaxTokens(siblings, 64);
      } finally {
        stringifySpy.mockRestore();
      }
      const siblingsParsed = JSON.parse(siblingsOut.serialized) as Record<
        string,
        unknown
      > & {
        _budget: {
          truncated: boolean;
          estimated_tokens: number;
          omitted_items: number;
        };
      };
      const survivingKeys = Object.keys(siblingsParsed).filter(
        (key) => key !== "_budget",
      ).length;
      expect(siblingsParsed._budget.truncated).toBe(true);
      expect(siblingsParsed._budget.estimated_tokens).toBe(
        estimateTokens(siblingsOut.serialized),
      );
      expect(siblingsParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      // 2000 elements trimmed in Pass 1 + 2000 in Pass 3 + dropped keys in Pass 4.
      expect(siblingsParsed._budget.omitted_items).toBe(
        4_000 + (2_000 - survivingKeys),
      );
      expect(rootStringifyCount).toBeGreaterThan(0);
      expect(rootStringifyCount).toBeLessThanOrEqual(40);

      // Lone UTF-16 surrogates normalize to U+FFFD while literal \ud800 text and valid emoji remain intact.
      const loneHighShort = applyMaxTokens({ text: "a\uD800b" }, 64);
      expect(JSON.parse(loneHighShort.serialized)).toEqual({
        text: "a\uFFFDb",
      });
      const loneLowShort = applyMaxTokens({ text: "a\uDC00b" }, 64);
      expect(JSON.parse(loneLowShort.serialized)).toEqual({
        text: "a\uFFFDb",
      });
      const loneHighLong = applyMaxTokens(
        { text: `a\uD800b${"X".repeat(400)}` },
        64,
      );
      const loneHighLongParsed = JSON.parse(loneHighLong.serialized) as {
        text: string;
        _budget: { estimated_tokens: number };
      };
      expect(loneHighLongParsed.text.startsWith("a\uFFFDb")).toBe(true);
      expect(loneHighLongParsed.text.isWellFormed()).toBe(true);
      expect(loneHighLongParsed._budget.estimated_tokens).toBeLessThanOrEqual(
        64,
      );

      const literalEscape = applyMaxTokens({ text: "\\ud800" }, 64);
      expect(JSON.parse(literalEscape.serialized)).toEqual({
        text: "\\ud800",
      });
      const validEmoji = applyMaxTokens({ text: "a\u{1F680}b" }, 64);
      expect(JSON.parse(validEmoji.serialized)).toEqual({
        text: "a\u{1F680}b",
      });

      // Non-JSON primitives (symbol, function, bigint) and circular objects never throw.
      expect(applyMaxTokens(Symbol("s"), 64)).toEqual({
        value: null,
        serialized: "null",
      });
      expect(applyMaxTokens(() => "fn", 64)).toEqual({
        value: null,
        serialized: "null",
      });
      expect(applyMaxTokens(123456789012345678901234567890n, 64)).toEqual({
        value: "123456789012345678901234567890",
        serialized: '"123456789012345678901234567890"',
      });
      const bigIntObjOut = applyMaxTokens(
        {
          n: 42n,
          fn: () => undefined,
          sym: Symbol("k"),
          text: "A".repeat(400),
        },
        64,
      );
      const bigIntObjParsed = JSON.parse(bigIntObjOut.serialized) as {
        n: string;
        _budget: { estimated_tokens: number };
      };
      expect(bigIntObjParsed.n).toBe("42");
      expect(bigIntObjParsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      expect(estimateJsonTokens(42n)).toBe(1);
      expect(formatJsonWithBudget(Symbol("x"))).toBe("null");
      expect(formatJsonWithBudget(() => undefined)).toBe("null");

      const circular: Record<string, unknown> = { id: "c1" };
      circular.self = circular;
      expect(JSON.parse(applyMaxTokens(circular, 64).serialized)).toEqual({
        id: "c1",
        self: "[Circular]",
      });
      expect(compactJsonValue(circular)).toEqual({
        id: "c1",
        self: "[Circular]",
      });
    });

    it("retains full 37-char room_id and microsecond occurred_at at 64 tokens via compact narrowing_hint (Round 2 P2-1)", () => {
      const fullRoomId = `room_${"a".repeat(32)}`;
      for (const seq of [1, 500]) {
        const out = applyMaxTokens(
          {
            seq,
            type: "confirmation.updated",
            occurred_at: "2026-12-27T06:00:03.123456Z",
            room_id: fullRoomId,
            resource_id: "dec_1234567890",
            status: "approved",
            excerpt: "\u4e2d".repeat(100),
          },
          64,
        );
        const parsed = JSON.parse(out.serialized) as Record<string, unknown> & {
          _budget: {
            truncated: boolean;
            estimated_tokens: number;
            omitted_items: number;
            narrowing_hint: string;
          };
        };
        expect(parsed.seq, `seq=${seq}`).toBe(seq);
        expect(parsed.type, `seq=${seq}`).toBe("confirmation.updated");
        expect(parsed.occurred_at, `seq=${seq}`).toBe(
          "2026-12-27T06:00:03.123456Z",
        );
        expect(parsed.room_id, `seq=${seq}`).toBe(fullRoomId);
        expect(parsed._budget.truncated).toBe(true);
        expect(parsed._budget.narrowing_hint).toBe(
          COMPACT_BUDGET_NARROWING_HINT,
        );
        expect(parsed._budget.estimated_tokens).toBe(
          estimateTokens(out.serialized),
        );
        expect(parsed._budget.estimated_tokens).toBeLessThanOrEqual(64);
      }
    });

    it("handles deep numeric-key objects (4000 and 6500 levels) without V8 JSON.stringify RangeError (Round 2 P2-2)", () => {
      for (const depth of [4_000, 6_500]) {
        let deepZero: unknown = { leaf: "hello" };
        let deepOne: unknown = { leaf: "hello" };
        let deepMixed: unknown = { leaf: "hello" };
        for (let i = 0; i < depth; i += 1) {
          deepZero = { 0: deepZero };
          deepOne = { 1: deepOne };
          deepMixed = { 0: i, child: deepMixed };
        }

        for (const [label, candidate] of [
          [`{0:v}x${depth}`, deepZero],
          [`{1:v}x${depth}`, deepOne],
          [`{0:i,child:v}x${depth}`, deepMixed],
        ] as const) {
          const out = applyMaxTokens(candidate, 64);
          const parsed = JSON.parse(out.serialized) as Record<
            string,
            unknown
          > & {
            _budget: {
              truncated: boolean;
              estimated_tokens: number;
              omitted_items: number;
            };
          };
          expect(parsed._budget.truncated, label).toBe(true);
          expect(parsed._budget.omitted_items, label).toBeGreaterThanOrEqual(1);
          expect(parsed._budget.estimated_tokens, label).toBe(
            estimateTokens(out.serialized),
          );
          expect(parsed._budget.estimated_tokens, label).toBeLessThanOrEqual(
            64,
          );
        }
      }
    });

    it("scans long backslash runs before literal \\ud800 linearly without regex backtracking (Round 2 P2-3)", () => {
      const measureBackslashScan = (backslashes: number, lone: boolean) => {
        const input = {
          text: `${"\\".repeat(backslashes)}${lone ? "\uD800" : "x\\ud800"}`,
        };
        const origCharCodeAt = String.prototype.charCodeAt;
        const origSlice = String.prototype.slice;
        let charCodeAtCount = 0;
        let sliceCount = 0;
        const regexExecSpy = vi.spyOn(RegExp.prototype, "exec");
        const stringReplaceSpy = vi.spyOn(String.prototype, "replace");
        const charCodeAtSpy = vi
          .spyOn(String.prototype, "charCodeAt")
          .mockImplementation(function (this: string, index: number) {
            charCodeAtCount += 1;
            return origCharCodeAt.call(this, index);
          });
        const sliceSpy = vi
          .spyOn(String.prototype, "slice")
          .mockImplementation(function (
            this: string,
            start?: number,
            end?: number,
          ) {
            sliceCount += 1;
            return origSlice.call(this, start, end);
          });
        let output: string;
        let regexExecCount: number;
        let stringReplaceCount: number;
        try {
          output = formatJsonWithBudget(input);
          regexExecCount = regexExecSpy.mock.calls.length;
          stringReplaceCount = stringReplaceSpy.mock.calls.length;
        } finally {
          charCodeAtSpy.mockRestore();
          sliceSpy.mockRestore();
          regexExecSpy.mockRestore();
          stringReplaceSpy.mockRestore();
        }
        return {
          input,
          output,
          charCodeAtCount,
          sliceCount,
          regexExecCount,
          stringReplaceCount,
        };
      };

      const literalSmall = measureBackslashScan(2_000, false);
      const literalLarge = measureBackslashScan(8_000, false);
      const loneSmall = measureBackslashScan(2_000, true);
      const loneLarge = measureBackslashScan(8_000, true);

      expect(JSON.parse(literalSmall.output)).toEqual(literalSmall.input);
      expect(JSON.parse(literalLarge.output)).toEqual(literalLarge.input);
      expect(JSON.parse(loneSmall.output)).toEqual({
        text: `${"\\".repeat(2_000)}\uFFFD`,
      });
      expect(JSON.parse(loneLarge.output)).toEqual({
        text: `${"\\".repeat(8_000)}\uFFFD`,
      });

      // Deterministic O(N) operation-count contract: zero regex backtracking,
      // O(1) slice allocations, and strictly linear charCodeAt scan work across 4x input growth.
      for (const sample of [literalSmall, literalLarge, loneSmall, loneLarge]) {
        expect(sample.regexExecCount).toBe(0);
        expect(sample.stringReplaceCount).toBe(0);
      }
      expect(literalSmall.sliceCount).toBe(0);
      expect(literalLarge.sliceCount).toBe(0);
      expect(loneSmall.sliceCount).toBe(2);
      expect(loneLarge.sliceCount).toBe(2);
      expect(literalLarge.charCodeAtCount).toBeLessThanOrEqual(
        literalLarge.output.length * 2,
      );
      expect(loneLarge.charCodeAtCount).toBeLessThanOrEqual(
        loneLarge.output.length * 3,
      );
      expect(literalLarge.charCodeAtCount).toBeLessThan(
        literalSmall.charCodeAtCount * 5,
      );
      expect(loneLarge.charCodeAtCount).toBeLessThan(
        loneSmall.charCodeAtCount * 5,
      );
    });

    it("preserves distinct lone-surrogate and replacement-char object keys without duplicate JSON keys (Round 2 P3)", () => {
      const payload: Record<string, unknown> = {
        "\ud800": 2,
        "\ufffd": 1,
      };
      const out = applyMaxTokens(payload, 64);
      expect(out.serialized).toBe('{"\\ud800":2,"\ufffd":1}');
      const parsed = JSON.parse(out.serialized) as Record<string, number>;
      expect(Object.keys(parsed)).toHaveLength(2);
      expect(parsed["\ud800"]).toBe(2);
      expect(parsed["\ufffd"]).toBe(1);

      // Iterative fallback path (BigInt) and mixed lone-surrogate value + key also avoid duplicate keys.
      const mixed = applyMaxTokens(
        {
          "\ud800": "a\ud800b",
          "\ufffd": 1n,
        },
        64,
      );
      expect(mixed.serialized).toBe('{"\\ud800":"a\ufffdb","\ufffd":"1"}');
      const mixedParsed = JSON.parse(mixed.serialized) as Record<
        string,
        string
      >;
      expect(Object.keys(mixedParsed)).toHaveLength(2);
      expect(mixedParsed["\ud800"]).toBe("a\ufffdb");
      expect(mixedParsed["\ufffd"]).toBe("1");
    });

    it("terminates cyclic toJSON() wrappers, unboxes boxed primitives, supports function.toJSON, and preserves shared toJSON objects (Round 3 P2/P3)", () => {
      // Cyclic toJSON() returning a fresh wrapper object referencing this.self must terminate in <= 2 calls.
      let rootCalls = 0;
      const cyclicRoot: Record<string, unknown> = {
        id: "i",
        toJSON() {
          rootCalls += 1;
          return { id: this.id, self: this.self };
        },
      };
      cyclicRoot.self = cyclicRoot;

      const rootOut = applyMaxTokens(cyclicRoot, 64);
      expect(rootCalls).toBeGreaterThanOrEqual(1);
      expect(rootCalls).toBeLessThanOrEqual(2);
      expect(JSON.parse(rootOut.serialized)).toEqual({
        id: "i",
        self: "[Circular]",
      });
      expect(estimateTokens(rootOut.serialized)).toBeLessThanOrEqual(64);

      let nestedCalls = 0;
      const cyclicNested: Record<string, unknown> = {
        id: "i",
        toJSON() {
          nestedCalls += 1;
          return { id: this.id, self: this.self };
        },
      };
      cyclicNested.self = cyclicNested;

      const nestedOut = applyMaxTokens({ n: 1n, item: cyclicNested }, 64);
      expect(nestedCalls).toBeGreaterThanOrEqual(1);
      expect(nestedCalls).toBeLessThanOrEqual(2);
      expect(JSON.parse(nestedOut.serialized)).toEqual({
        n: "1",
        item: { id: "i", self: "[Circular]" },
      });
      expect(estimateTokens(nestedOut.serialized)).toBeLessThanOrEqual(64);

      // Key-aware toJSON(key) returning { child: this } at "" and "leaf" at "child".
      const keyAware = {
        toJSON(key: string) {
          return key === "" ? { child: this } : "leaf";
        },
      };
      expect(applyMaxTokens(keyAware, 64).serialized).toBe('{"child":"leaf"}');

      // toJSON() returning boxed primitives unboxes them per ECMA-262 (never {}).
      const boxed = {
        num: { toJSON: () => new Number(42) },
        str: { toJSON: () => new String("ok") },
        bool: { toJSON: () => new Boolean(true) },
        big: { toJSON: () => Object(42n) },
      };
      expect(JSON.parse(applyMaxTokens(boxed, 64).serialized)).toEqual({
        num: 42,
        str: "ok",
        bool: true,
        big: "42",
      });

      // Functions carrying a .toJSON property serialize via toJSON(key), matching JSON.stringify.
      const fnWithToJson = Object.assign(() => undefined, {
        toJSON(key: string) {
          return key === "" ? 42 : `fn:${key}`;
        },
      });
      expect(applyMaxTokens(fnWithToJson, 64).serialized).toBe("42");
      expect(
        JSON.parse(
          applyMaxTokens({ a: fnWithToJson, b: () => undefined }, 64)
            .serialized,
        ),
      ).toEqual({ a: "fn:a" });
      expect(
        JSON.parse(
          applyMaxTokens([fnWithToJson, () => undefined], 64).serialized,
        ),
      ).toEqual(["fn:0", null]);

      // Non-cyclic shared object with toJSON() serializes both copies without false "[Circular]".
      const shared = {
        id: "s1",
        toJSON() {
          return { id: this.id, ok: true };
        },
      };
      expect(
        JSON.parse(
          applyMaxTokens({ a: shared, b: shared, n: 1n }, 64).serialized,
        ),
      ).toEqual({
        a: { id: "s1", ok: true },
        b: { id: "s1", ok: true },
        n: "1",
      });

      // Single-step toJSON (ECMA-262: do not call toJSON recursively on its return value) and throwing toJSON.
      const inner = { v: 1, toJSON: () => 999 };
      const outer = { toJSON: () => inner };
      expect(JSON.parse(applyMaxTokens(outer, 64).serialized)).toEqual({
        v: 1,
      });

      const throwing = {
        ok: true,
        bad: {
          toJSON() {
            throw new Error("boom");
          },
        },
      };
      expect(JSON.parse(applyMaxTokens(throwing, 64).serialized)).toEqual({
        ok: true,
        bad: "[Unserializable]",
      });
    });
  });
});
