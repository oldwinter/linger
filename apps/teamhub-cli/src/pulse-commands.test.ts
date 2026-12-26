import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runPulse(
  args: readonly string[],
  responder?: (request: Request) => Response | Promise<Response>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-pulse-"));
  const configDir = await mkdtemp(path.join(tmpdir(), "teamhub-pulse-cfg-"));
  roots.push(cwd, configDir);
  const requests: Array<{ url: string; method: string; body: string }> = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    const body = await request.clone().text();
    requests.push({ url: request.url, method: request.method, body });
    if (!responder) {
      throw new Error("unexpected HTTP call");
    }
    return await responder(request);
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    env: writeCliConfig(configDir, { scope: { kind: "room", id: "room_one" } }),
    fetch: fetcher,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return {
    code,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    requests,
    fetcher,
  };
}

describe("teamhub pulse goals", () => {
  it("exposes strictly English-only offline --help and --schema with Ajv-valid output_schema", async () => {
    const def = findCommand(["pulse", "goals"]);
    expect(def).toBeDefined();
    expect(def?.readOnly).toBe(true);
    expect(def?.tier).toBe("A");
    expect(def?.toolName).toBe("get_personal_goals");

    const helpRes = await runPulse(["pulse", "goals", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.fetcher).not.toHaveBeenCalled();
    expect(helpRes.stdout).toContain("--status");
    expect(/\p{Script=Han}/u.test(helpRes.stdout)).toBe(false);

    const schemaRes = await runPulse(["pulse", "goals", "--schema", "--json"]);
    expect(schemaRes.code).toBe(0);
    expect(schemaRes.fetcher).not.toHaveBeenCalled();
    expect(/\p{Script=Han}/u.test(schemaRes.stdout)).toBe(false);

    const schemaDoc = await commandSchema(def!);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validateInput = ajv.compile(schemaDoc.input_schema as object);
    expect(validateInput({})).toBe(true);
    expect(validateInput({ status: "all" })).toBe(true);
    expect(validateInput({ status: "bogus" })).toBe(false);
  });

  it("posts to /api/agent/v1/personal-pulse/goals/query and renders JSON and readable text", async () => {
    const sampleResponse = {
      goals: [
        {
          id: "goal_1",
          title: "Launch Local-First Parity",
          outcome: "Keep every Agent API route covered by CLI and gates.",
          status: "active",
          health: "on_track",
          cadence: "weekly",
          target_date: "2026-12-31",
          contract_locked: true,
          contract_revision: 3,
          progress_percent: 67,
          checkpoints: [
            {
              id: "cp_1",
              title: "Unify read_only_sweep",
              kind: "deliverable",
              verified: true,
            },
            {
              id: "cp_2",
              title: "Wire pulse goals CLI",
              kind: "deliverable",
              verified: false,
            },
          ],
          boundaries: {
            write_policy: "read_only_during_sweep",
            budget_cap: "$5/day",
          },
          linked_work_item_ids: ["wi_1"],
        },
      ],
    };

    const jsonRes = await runPulse(["pulse", "goals", "--json"], () =>
      Response.json(sampleResponse),
    );
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.requests).toHaveLength(1);
    expect(jsonRes.requests[0]?.method).toBe("POST");
    expect(jsonRes.requests[0]?.url).toMatch(
      /\/api\/agent\/v1\/personal-pulse\/goals\/query$/u,
    );
    expect(JSON.parse(jsonRes.requests[0]!.body)).toEqual({ status: "active" });
    expect(JSON.parse(jsonRes.stdout)).toEqual(sampleResponse);

    const statusRes = await runPulse(
      ["pulse", "goals", "--status", "all"],
      () => Response.json(sampleResponse),
    );
    expect(statusRes.code).toBe(0);
    expect(JSON.parse(statusRes.requests[0]!.body)).toEqual({ status: "all" });
    expect(statusRes.stdout).toContain("Personal Goals (1):");
    expect(statusRes.stdout).toContain("goal_1");
    expect(statusRes.stdout).toContain("Launch Local-First Parity");
    expect(statusRes.stdout).toContain("locked v3");
    expect(statusRes.stdout).toContain("checkpoints=1/2");
    expect(statusRes.stdout).toContain("write=read_only_during_sweep");
    expect(statusRes.stdout).toContain("Linked Work Items: wi_1");

    const emptyRes = await runPulse(["pulse", "goals"], () =>
      Response.json({ goals: [] }),
    );
    expect(emptyRes.code).toBe(0);
    expect(emptyRes.stdout.trim()).toBe("No Personal Goals found.");
  });

  it("rejects invalid --status and unexpected positional args before HTTP dispatch", async () => {
    const badStatus = await runPulse(["pulse", "goals", "--status", "invalid"]);
    expect(badStatus.code).toBe(2);
    expect(badStatus.fetcher).not.toHaveBeenCalled();
    expect(badStatus.stderr).toContain("--status");

    const extraArg = await runPulse(["pulse", "goals", "unexpected"]);
    expect(extraArg.code).toBe(2);
    expect(extraArg.fetcher).not.toHaveBeenCalled();
  });

  it("propagates 403 operation_forbidden errors cleanly", async () => {
    const res = await runPulse(["pulse", "goals", "--json"], () =>
      Response.json(
        {
          error: {
            code: "operation_forbidden",
            message: "Personal Goals are restricted to AnotherMe",
            request_id: "req_pulse_1",
          },
        },
        { status: 403 },
      ),
    );
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("operation_forbidden");
  });

  it("is discoverable via offline capabilities search in both English and Chinese", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-pulse-cap-"));
    roots.push(cwd);
    const zhPersonalGoals = "\u4e2a\u4eba\u76ee\u6807";
    const zhPulseGoals = "\u8109\u52a8\u76ee\u6807";

    for (const query of [
      "pulse goals",
      "personal goals",
      zhPersonalGoals,
      zhPulseGoals,
    ]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const fetcher = vi.fn<typeof fetch>(async () => {
        throw new Error("offline search must never call fetch");
      });
      const code = await runCli(["capabilities", "search", query, "--json"], {
        cwd,
        env: { HOME: path.join(cwd, "missing-home") },
        fetch: fetcher,
        stdout: (text) => {
          stdout.push(text);
        },
        stderr: (text) => {
          stderr.push(text);
        },
      });
      expect(code, query).toBe(0);
      expect(stderr.join(""), query).toBe("");
      expect(fetcher).not.toHaveBeenCalled();
      const payload = JSON.parse(stdout.join("")) as {
        matches: Array<{ command: string; domain: string; tier: string }>;
      };
      const hit = payload.matches.find((m) => m.command === "pulse goals");
      expect(
        hit,
        `expected "pulse goals" in capabilities search for "${query}", got ${JSON.stringify(payload.matches.map((m) => m.command))}`,
      ).toBeDefined();
      expect(hit?.domain).toBe("pulse");
      expect(hit?.tier).toBe("A");
    }
  });
});
