import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createOfflineFixture(extraEnv?: NodeJS.ProcessEnv) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-skills-cwd-"));
  roots.push(cwd);
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("offline skills preflight must not call fetch");
  });
  const run = async (args: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(args, {
      cwd,
      env: {
        HOME: path.join(cwd, "nonexistent-home"),
        ...extraEnv,
      },
      fetch: fetcher,
      stdout: (chunk) => {
        stdout.push(chunk);
      },
      stderr: (chunk) => {
        stderr.push(chunk);
      },
    });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  };
  return { cwd, fetcher, run };
}

function createOnlineFixture(
  whoamiPayload: Record<string, unknown>,
  extraEnv?: NodeJS.ProcessEnv,
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-skills-online-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-skills-online-cfg-"));
  roots.push(cwd, cfgDir);
  const baseEnv = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_skills_secret_token_123456",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    expect(requestUrlText(url)).toBe(
      "https://teamhub.test/api/agent/v1/whoami/capabilities",
    );
    return Response.json(whoamiPayload, {
      headers: { "cache-control": "no-store" },
    });
  });
  const run = async (args: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(args, {
      cwd,
      env: { ...baseEnv, ...extraEnv },
      fetch: fetcher,
      stdout: (chunk) => {
        stdout.push(chunk);
      },
      stderr: (chunk) => {
        stderr.push(chunk);
      },
    });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  };
  return { cwd, fetcher, run };
}

describe("teamhub skills preflight governance command", () => {
  it("validates offline commands, MCP tools/resources, and read-only PATH shared-CLI executables against output schema", async () => {
    const def = findCommand(["skills", "preflight"])!;
    expect(def.offline).toBe(true);
    expect(def.readOnly).toBe(true);
    expect(def.tier).toBe("A");
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const fakeBinDir = mkdtempSync(path.join(tmpdir(), "teamhub-fake-bin-"));
    roots.push(fakeBinDir);
    const fakeToolPath = path.join(fakeBinDir, "my-cli-tool");
    writeFileSync(fakeToolPath, "#!/bin/sh\necho SHOULD_NEVER_RUN\n");
    chmodSync(fakeToolPath, 0o755);
    const nonExecPath = path.join(fakeBinDir, "non-exec-tool");
    writeFileSync(nonExecPath, "not executable");
    chmodSync(nonExecPath, 0o644);
    mkdirSync(path.join(fakeBinDir, "dir-named-tool"));

    const { run, fetcher } = createOfflineFixture({ PATH: fakeBinDir });

    // Ready case: valid commands + MCP tools + static & templated & concrete linger:// resources + executable on PATH.
    const readyRes = await run([
      "skills",
      "preflight",
      "--commands",
      "pulse goals,brief today,room catchup,room delete",
      "--mcp-tools",
      "discover_capabilities,invoke_capability,linger://brief/today,linger://rooms/{roomId}/recent,linger://rooms/room_alpha/recent",
      "--shared-cli",
      "my-cli-tool",
      "--offline",
      "--json",
    ]);
    expect(readyRes.code).toBe(0);
    expect(readyRes.stderr).toBe("");
    const readyPayload = JSON.parse(readyRes.stdout) as {
      preflight_status: string;
      offline: boolean;
      required_max_tier: string | null;
      missing_capabilities: string[];
      sandbox_passport_enforced: boolean | null;
      checks: Array<{ category: string; target: string; status: string }>;
    };
    expect(validate(readyPayload), ajv.errorsText(validate.errors)).toBe(true);
    expect(readyPayload.preflight_status).toBe("ready");
    expect(readyPayload.offline).toBe(true);
    expect(readyPayload.required_max_tier).toBe("C");
    expect(readyPayload.missing_capabilities).toEqual([]);
    expect(readyPayload.sandbox_passport_enforced).toBeNull();
    // Never leaks host directory paths from PATH.
    expect(readyRes.stdout).not.toContain(fakeBinDir);

    // Blocked case: unknown command, unknown MCP tool/resource, missing/non-exec/directory shared-CLI.
    const blockedRes = await run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room nonexistent",
      "--mcp-tools",
      "unknown_tool,linger://unknown/resource",
      "--shared-cli",
      "missing-bin,non-exec-tool,dir-named-tool",
      "--offline",
      "--json",
    ]);
    expect(blockedRes.code).toBe(0);
    const blocked = JSON.parse(blockedRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(validate(blocked), ajv.errorsText(validate.errors)).toBe(true);
    expect(blocked.preflight_status).toBe("blocked");
    expect(blocked.required_max_tier).toBe("A");
    expect(blocked.missing_capabilities).toEqual([
      "cli:room nonexistent",
      "mcp_tool:unknown_tool",
      "mcp_resource:linger://unknown/resource",
      "shared_cli:missing-bin",
      "shared_cli:non-exec-tool",
      "shared_cli:dir-named-tool",
    ]);

    // Offline + --requires-sandbox-enforced fails closed to blocked.
    const offlineSandbox = await run([
      "skills",
      "preflight",
      "--commands",
      "brief today",
      "--requires-sandbox-enforced",
      "--offline",
      "--json",
    ]);
    expect(offlineSandbox.code).toBe(0);
    const offlineSandboxBody = JSON.parse(offlineSandbox.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(offlineSandboxBody.preflight_status).toBe("blocked");
    expect(offlineSandboxBody.missing_capabilities).toContain(
      "sandbox_passport_enforced",
    );

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects traversal binary names, leading-hyphen values, oversized manifests (>256 KiB), and stdin manifests with exit 2", async () => {
    const { cwd, run, fetcher } = createOfflineFixture();

    const oversizedPath = path.join(cwd, "oversized.json");
    writeFileSync(oversizedPath, " ".repeat(256 * 1024 + 16));

    const badCases: ReadonlyArray<readonly string[]> = [
      ["skills", "preflight", "--shared-cli", "../sh", "--offline", "--json"],
      ["skills", "preflight", "--shared-cli", "/bin/sh", "--offline", "--json"],
      ["skills", "preflight", "--shared-cli", "a/b", "--offline", "--json"],
      ["skills", "preflight", "--shared-cli", "..", "--offline", "--json"],
      ["skills", "preflight", "--shared-cli", "--offline", "--json"],
      ["skills", "preflight", "--commands", "--offline", "--json"],
      ["skills", "preflight", "--manifest", "-", "--offline", "--json"],
      [
        "skills",
        "preflight",
        "--manifest",
        "/dev/stdin",
        "--offline",
        "--json",
      ],
      [
        "skills",
        "preflight",
        "--manifest",
        oversizedPath,
        "--offline",
        "--json",
      ],
    ];

    for (const argv of badCases) {
      const res = await run(argv);
      expect(res.code, argv.join(" ")).toBe(2);
      const err = JSON.parse(res.stderr) as { error: { next_action: string } };
      expect(err.error.next_action, argv.join(" ")).toBe("fix_arguments");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("parses JSON, YAML, and SKILL.md frontmatter manifests cleanly", async () => {
    const fakeBinDir = mkdtempSync(
      path.join(tmpdir(), "teamhub-manifest-bin-"),
    );
    roots.push(fakeBinDir);
    const jqPath = path.join(fakeBinDir, "jq");
    writeFileSync(jqPath, "#!/bin/sh\n");
    chmodSync(jqPath, 0o755);

    const { cwd, run } = createOfflineFixture({ PATH: fakeBinDir });

    const jsonManifest = path.join(cwd, "skill.json");
    writeFileSync(
      jsonManifest,
      JSON.stringify({
        ai_native_requirements: {
          cli_commands: ["brief today", "room catchup"],
          mcp_tools: ["invoke_capability", "linger://brief/today"],
          shared_cli_tools: ["jq"],
          min_tier: "B",
        },
      }),
    );

    const jsonRes = await run([
      "skills",
      "preflight",
      "--manifest",
      jsonManifest,
      "--offline",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    const jsonBody = JSON.parse(jsonRes.stdout) as {
      preflight_status: string;
      required_max_tier: string;
    };
    expect(jsonBody.preflight_status).toBe("ready");
    expect(jsonBody.required_max_tier).toBe("B");

    const skillMd = path.join(cwd, "SKILL.md");
    writeFileSync(
      skillMd,
      [
        "---",
        "name: daily-ops",
        "requirements:",
        "  cli_commands:",
        "    - pulse goals",
        "    - room delete",
        "  mcp_tools:",
        "    - discover_capabilities",
        "    - linger://brief/today",
        "  shared_cli_tools:",
        "    - jq",
        "  requires_sandbox_enforced: true",
        "---",
        "",
        "# Daily Ops Skill",
      ].join("\n"),
    );

    const mdRes = await run([
      "skills",
      "preflight",
      "--manifest",
      skillMd,
      "--offline",
      "--json",
    ]);
    expect(mdRes.code).toBe(0);
    const mdBody = JSON.parse(mdRes.stdout) as {
      preflight_status: string;
      required_max_tier: string;
      missing_capabilities: string[];
    };
    // Offline cannot verify requires_sandbox_enforced from SKILL.md -> blocked fail-closed!
    expect(mdBody.preflight_status).toBe("blocked");
    expect(mdBody.required_max_tier).toBe("C");
    expect(mdBody.missing_capabilities).toContain("sandbox_passport_enforced");
  });

  it("enforces live /whoami/capabilities policy (read_only_sweep, general agent, task context) and SandboxPassport gating", async () => {
    // 1. read_only_sweep blocks Tier B/C commands while allowing Tier A.
    const sweepFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_1",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "read_only_sweep",
        read_only_sweep: true,
        external_taint: false,
        allowed_tiers: ["tier_a"],
        allowed_action_count: 42,
        restricted_reasons: ["read_only_sweep"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: true,
        network_mode: "loopback_only",
        writable_scope_labels: [],
        denied_categories: ["ssh_keys"],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const sweepBlocked = await sweepFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room update,room delete",
      "--requires-sandbox-enforced",
      "--json",
    ]);
    expect(sweepBlocked.code).toBe(0);
    const sweepBlockedBody = JSON.parse(sweepBlocked.stdout) as {
      preflight_status: string;
      sandbox_passport_enforced: boolean;
      missing_capabilities: string[];
    };
    expect(sweepBlockedBody.preflight_status).toBe("blocked");
    expect(sweepBlockedBody.sandbox_passport_enforced).toBe(true);
    expect(sweepBlockedBody.missing_capabilities).toEqual([
      "policy:room update",
      "policy:room delete",
    ]);
    expect(sweepBlocked.stdout).not.toContain("th_agent_skills_secret_token");

    const sweepAllowed = await sweepFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room catchup",
      "--requires-sandbox-enforced",
      "--json",
    ]);
    expect(sweepAllowed.code).toBe(0);
    const sweepAllowedBody = JSON.parse(sweepAllowed.stdout) as {
      preflight_status: string;
      sandbox_passport_enforced: boolean;
    };
    expect(sweepAllowedBody.preflight_status).toBe("ready");
    expect(sweepAllowedBody.sandbox_passport_enforced).toBe(true);

    // 2. Degraded SandboxPassport with --requires-sandbox-enforced -> blocked.
    const degradedFixture = createOnlineFixture({
      actor: {
        kind: "general",
        agent_id: "agent_gen",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "tier_b"],
        allowed_action_count: 60,
        restricted_reasons: ["general_agent"],
      },
      sandbox_passport: {
        backend: "none",
        enforced: false,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
        degraded_reason: "sandbox_unavailable",
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const degradedRes = await degradedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "pulse goals,brief today",
      "--requires-sandbox-enforced",
      "--json",
    ]);
    expect(degradedRes.code).toBe(0);
    const degradedBody = JSON.parse(degradedRes.stdout) as {
      preflight_status: string;
      sandbox_passport_enforced: boolean;
      missing_capabilities: string[];
    };
    expect(degradedBody.preflight_status).toBe("blocked");
    expect(degradedBody.sandbox_passport_enforced).toBe(false);
    expect(degradedBody.missing_capabilities).toEqual([
      "policy:pulse goals",
      "sandbox_passport_enforced",
    ]);
  });

  it("checks backing command tier and live policy for linger:// MCP resources (P2-2)", async () => {
    const generalFixture = createOnlineFixture({
      actor: {
        kind: "general",
        agent_id: "agent_gen",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "tier_b"],
        allowed_action_count: 60,
        restricted_reasons: ["general_agent"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const generalRes = await generalFixture.run([
      "skills",
      "preflight",
      "--mcp-tools",
      "linger://pulse/goals",
      "--json",
    ]);
    expect(generalRes.code).toBe(0);
    const generalBody = JSON.parse(generalRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
      checks: Array<{ category: string; target: string; status: string }>;
    };
    expect(generalBody.preflight_status).toBe("blocked");
    expect(generalBody.required_max_tier).toBe("A");
    expect(generalBody.missing_capabilities).toContain(
      "policy:linger://pulse/goals",
    );
    expect(
      generalBody.checks.some(
        (c) =>
          c.category === "live_policy" &&
          c.target === "linger://pulse/goals" &&
          c.status === "fail",
      ),
    ).toBe(true);

    // AnotherMe outside Task Context passes linger://pulse/goals and linger://brief/today
    // when allowed_tiers includes "legacy" (get_personal_goals is ActionTierLegacy).
    const anotherMeFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "tier_b", "tier_c", "legacy"],
        allowed_action_count: 100,
        restricted_reasons: [],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const amRes = await anotherMeFixture.run([
      "skills",
      "preflight",
      "--mcp-tools",
      "linger://pulse/goals,linger://brief/today",
      "--json",
    ]);
    expect(amRes.code).toBe(0);
    const amBody = JSON.parse(amRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(amBody.preflight_status).toBe("ready");
    expect(amBody.required_max_tier).toBe("A");
    expect(amBody.missing_capabilities).toEqual([]);

    // Task Context blocks linger://wiki/memory/{entryId} (backed by wiki memory get).
    const taskFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_task",
        tenant_id: "tenant_1",
        task_context: true,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "tier_b"],
        allowed_action_count: 50,
        restricted_reasons: ["task_context"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const taskRes = await taskFixture.run([
      "skills",
      "preflight",
      "--mcp-tools",
      "linger://wiki/memory/{entryId}",
      "--json",
    ]);
    expect(taskRes.code).toBe(0);
    const taskBody = JSON.parse(taskRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(taskBody.preflight_status).toBe("blocked");
    expect(taskBody.required_max_tier).toBe("A");
    expect(taskBody.missing_capabilities).toContain(
      "policy:linger://wiki/memory/{entryId}",
    );
  });

  it("parses valid YAML manifests with leading --- markers and flow mappings without prototype pollution (P2-3)", async () => {
    const fakeBinDir = mkdtempSync(
      path.join(tmpdir(), "teamhub-yaml-manifest-bin-"),
    );
    roots.push(fakeBinDir);
    const jqPath = path.join(fakeBinDir, "jq");
    writeFileSync(jqPath, "#!/bin/sh\n");
    chmodSync(jqPath, 0o755);

    const { cwd, run } = createOfflineFixture({ PATH: fakeBinDir });

    // 1. YAML with leading `---` document start marker and trailing `...`
    const docMarkerYaml = path.join(cwd, "skill-marker.yaml");
    writeFileSync(
      docMarkerYaml,
      [
        "---",
        "requirements:",
        "  cli_commands:",
        "    - brief today",
        "    - room catchup",
        "  mcp_tools:",
        "    - linger://brief/today",
        "  shared_cli_tools:",
        "    - jq",
        "...",
      ].join("\n"),
    );
    const markerRes = await run([
      "skills",
      "preflight",
      "--manifest",
      docMarkerYaml,
      "--offline",
      "--json",
    ]);
    expect(markerRes.code).toBe(0);
    const markerBody = JSON.parse(markerRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(markerBody.preflight_status).toBe("ready");
    expect(markerBody.required_max_tier).toBe("A");
    expect(markerBody.missing_capabilities).toEqual([]);

    // 2. YAML flow mapping `{ ... }` with unquoted YAML values
    const flowYaml = path.join(cwd, "skill-flow.yml");
    writeFileSync(
      flowYaml,
      "{ requirements: { cli_commands: [brief today, room update], mcp_tools: [invoke_capability], shared_cli_tools: [jq] } }\n",
    );
    const flowRes = await run([
      "skills",
      "preflight",
      "--manifest",
      flowYaml,
      "--offline",
      "--json",
    ]);
    expect(flowRes.code).toBe(0);
    const flowBody = JSON.parse(flowRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(flowBody.preflight_status).toBe("ready");
    expect(flowBody.required_max_tier).toBe("B");
    expect(flowBody.missing_capabilities).toEqual([]);

    // 3. YAML with leading `---` AND flow mapping
    const combinedYaml = path.join(cwd, "skill-combined.yaml");
    writeFileSync(
      combinedYaml,
      "---\n{ ai_native_requirements: { cli_commands: [brief today] } }\n",
    );
    const combinedRes = await run([
      "skills",
      "preflight",
      "--manifest",
      combinedYaml,
      "--offline",
      "--json",
    ]);
    expect(combinedRes.code).toBe(0);
    const combinedBody = JSON.parse(combinedRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
    };
    expect(combinedBody.preflight_status).toBe("ready");
    expect(combinedBody.required_max_tier).toBe("A");

    // 4. Prototype-pollution key in YAML flow mapping is rejected with exit 2
    const pollutedYaml = path.join(cwd, "skill-polluted.yaml");
    writeFileSync(
      pollutedYaml,
      "{ requirements: { constructor: { polluted: true }, cli_commands: [brief today] } }\n",
    );
    const pollutedRes = await run([
      "skills",
      "preflight",
      "--manifest",
      pollutedYaml,
      "--offline",
      "--json",
    ]);
    expect(pollutedRes.code).toBe(2);
  });

  it("propagates caller AbortSignal cancellation instead of downgrading to degraded/exit 0 (P2-4)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-skills-abort-cwd-"));
    const cfgDir = mkdtempSync(
      path.join(tmpdir(), "teamhub-skills-abort-cfg-"),
    );
    roots.push(cwd, cfgDir);
    const env = writeCliConfig(cfgDir, {
      url: "https://teamhub.test",
      token: "th_agent_skills_abort_secret",
      scope: { kind: "room", id: "room_one" },
    });

    const controller = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        const abortNow = () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (init?.signal?.aborted) {
          abortNow();
          return;
        }
        init?.signal?.addEventListener("abort", abortNow, { once: true });
        setTimeout(() => controller.abort(), 15);
      });
    });

    const exitCode = await runCli(
      ["skills", "preflight", "--commands", "brief today", "--json"],
      {
        cwd,
        env,
        fetch: fetcher,
        signal: controller.signal,
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      },
    );

    expect(exitCode).not.toBe(0);
    expect(stdout.join("")).toBe("");
    const errPayload = JSON.parse(stderr.join("")) as {
      error: { code: string; retryable: boolean };
    };
    expect(errPayload.error.code).toBe("connection_failed");
    expect(errPayload.error.retryable).toBe(true);
  });

  it("clamps long unknown target names cleanly within output schema bounds (P3)", async () => {
    const def = findCommand(["skills", "preflight"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const { run } = createOfflineFixture();
    const longUnknownResource = `linger://unknown/${"x".repeat(250)}`;
    const res = await run([
      "skills",
      "preflight",
      "--mcp-tools",
      longUnknownResource,
      "--offline",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const body = JSON.parse(res.stdout) as {
      preflight_status: string;
      checks: Array<{ target: string; reason?: string }>;
      missing_capabilities: string[];
    };
    expect(validate(body), ajv.errorsText(validate.errors)).toBe(true);
    expect(body.preflight_status).toBe("blocked");
    expect(body.checks[0]!.target.length).toBeLessThanOrEqual(256);
    expect(body.missing_capabilities[0]!.length).toBeLessThanOrEqual(256);
    expect(body.missing_capabilities[0]).toMatch(/^mcp_resource:linger:\/\//u);
  });

  it("blocks external-taint-denied commands and linger:// resources for AnotherMe while keeping taint-allowed Tier A capabilities ready (Round 2 P2)", async () => {
    const taintedFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_ext",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: true,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 10,
        restricted_reasons: ["external_taint"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    // 1. brief today (command) -> blocked under external_taint
    const briefCmdRes = await taintedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today",
      "--json",
    ]);
    expect(briefCmdRes.code).toBe(0);
    const briefCmdBody = JSON.parse(briefCmdRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
      checks: Array<{
        category: string;
        target: string;
        status: string;
        reason?: string;
        next_action?: string;
      }>;
    };
    expect(briefCmdBody.preflight_status).toBe("blocked");
    expect(briefCmdBody.required_max_tier).toBe("A");
    expect(briefCmdBody.missing_capabilities).toEqual(["policy:brief today"]);
    expect(
      briefCmdBody.checks.some(
        (c) =>
          c.category === "live_policy" &&
          c.target === "brief today" &&
          c.status === "fail" &&
          c.reason?.includes("external_taint") &&
          c.next_action === "check_capabilities",
      ),
    ).toBe(true);

    // 2. linger://brief/today (MCP resource) -> blocked under external_taint
    const briefRes = await taintedFixture.run([
      "skills",
      "preflight",
      "--mcp-tools",
      "linger://brief/today",
      "--json",
    ]);
    expect(briefRes.code).toBe(0);
    const briefBody = JSON.parse(briefRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(briefBody.preflight_status).toBe("blocked");
    expect(briefBody.required_max_tier).toBe("A");
    expect(briefBody.missing_capabilities).toEqual([
      "policy:linger://brief/today",
    ]);

    // 3. room catchup + other taint-denied linger:// resources -> blocked under external_taint
    const catchupAndResourcesRes = await taintedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "room catchup",
      "--mcp-tools",
      "linger://rooms,linger://models/status,linger://pulse/goals",
      "--json",
    ]);
    expect(catchupAndResourcesRes.code).toBe(0);
    const catchupAndResourcesBody = JSON.parse(
      catchupAndResourcesRes.stdout,
    ) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(catchupAndResourcesBody.preflight_status).toBe("blocked");
    expect(catchupAndResourcesBody.missing_capabilities).toEqual([
      "policy:room catchup",
      "policy:linger://rooms",
      "policy:linger://models/status",
      "policy:linger://pulse/goals",
    ]);

    // 4. Taint-allowed Tier A commands & linger://whoami/capabilities -> ready!
    const allowedRes = await taintedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "whoami,web search,agent avatar list",
      "--mcp-tools",
      "linger://whoami/capabilities",
      "--json",
    ]);
    expect(allowedRes.code).toBe(0);
    const allowedBody = JSON.parse(allowedRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(allowedBody.preflight_status).toBe("ready");
    expect(allowedBody.required_max_tier).toBe("A");
    expect(allowedBody.missing_capabilities).toEqual([]);
  });

  it("permits server-legacy external-taint actions (message send, task create, channel reply-prepare, apps execute) under allowed_tiers=[tier_a,legacy] while blocking genuine Tier B/C, manifest min_tier, and read_only_sweep (Round 3 P2)", async () => {
    const legacyTaintedFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_ext_legacy",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: true,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 22,
        restricted_reasons: ["external_taint"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "outbound_allowed",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    // 1. Each of the 4 explicitly permitted Legacy actions reports ready while preserving CLI required_max_tier.
    const expectedTiers: ReadonlyArray<readonly [string, "B" | "C"]> = [
      ["message send", "B"],
      ["task create", "B"],
      ["channel reply-prepare", "B"],
      ["apps execute", "C"],
    ];
    for (const [cmd, expectedTier] of expectedTiers) {
      const res = await legacyTaintedFixture.run([
        "skills",
        "preflight",
        "--commands",
        cmd,
        "--json",
      ]);
      expect(res.code, cmd).toBe(0);
      const body = JSON.parse(res.stdout) as {
        preflight_status: string;
        required_max_tier: string | null;
        missing_capabilities: string[];
      };
      expect(body.preflight_status, cmd).toBe("ready");
      expect(body.required_max_tier, cmd).toBe(expectedTier);
      expect(body.missing_capabilities, cmd).toEqual([]);
    }

    // Combined invocation with all 4 Legacy actions + a taint-allowed Tier A resource is ready.
    const combinedRes = await legacyTaintedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "message send,task create,channel reply-prepare,apps execute",
      "--mcp-tools",
      "linger://whoami/capabilities",
      "--json",
    ]);
    expect(combinedRes.code).toBe(0);
    const combinedBody = JSON.parse(combinedRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(combinedBody.preflight_status).toBe("ready");
    expect(combinedBody.required_max_tier).toBe("C");
    expect(combinedBody.missing_capabilities).toEqual([]);

    // 2. Genuine Tier B/C commands (room update, room delete) remain blocked under external_taint.
    const tierBCRes = await legacyTaintedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "room update,room delete",
      "--json",
    ]);
    expect(tierBCRes.code).toBe(0);
    const tierBCBody = JSON.parse(tierBCRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(tierBCBody.preflight_status).toBe("blocked");
    expect(tierBCBody.required_max_tier).toBe("C");
    expect(tierBCBody.missing_capabilities).toEqual([
      "policy:room update",
      "policy:room delete",
    ]);

    // 3. Explicit manifest min_tier: "B" still blocks under external_taint even when only Legacy commands are listed.
    const minTierManifest = path.join(
      legacyTaintedFixture.cwd,
      "legacy-min-tier.json",
    );
    writeFileSync(
      minTierManifest,
      JSON.stringify({
        ai_native_requirements: {
          cli_commands: ["message send"],
          min_tier: "B",
        },
      }),
    );
    const minTierRes = await legacyTaintedFixture.run([
      "skills",
      "preflight",
      "--manifest",
      minTierManifest,
      "--json",
    ]);
    expect(minTierRes.code).toBe(0);
    const minTierBody = JSON.parse(minTierRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(minTierBody.preflight_status).toBe("blocked");
    expect(minTierBody.required_max_tier).toBe("B");
    expect(minTierBody.missing_capabilities).toEqual(["policy:tier_b"]);

    // 4. read_only_sweep: true STILL blocks all 4 mutating Legacy actions even with allowed_tiers=["tier_a","legacy"].
    const sweepLegacyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_sweep_legacy",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "read_only_sweep",
        read_only_sweep: true,
        external_taint: true,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 8,
        restricted_reasons: ["read_only_sweep", "external_taint"],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: true,
        network_mode: "loopback_only",
        writable_scope_labels: [],
        denied_categories: [],
        git_gateway_repos: [],
      },
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const sweepRes = await sweepLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "message send,task create,channel reply-prepare,apps execute",
      "--json",
    ]);
    expect(sweepRes.code).toBe(0);
    const sweepBody = JSON.parse(sweepRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(sweepBody.preflight_status).toBe("blocked");
    expect(sweepBody.missing_capabilities).toEqual([
      "policy:message send",
      "policy:task create",
      "policy:channel reply-prepare",
      "policy:apps execute",
    ]);
  });

  it("fails closed when live policy returns empty allowed_tiers or locked mode across Tier A/B/C, legacy commands, and linger:// resources (#2797)", async () => {
    const def = findCommand(["skills", "preflight"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    // 1. Exact #2797 PoC: mode: "locked" with explicit empty allowed_tiers: [].
    const lockedEmptyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_locked",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "locked",
        allowed_tiers: [],
        read_only_sweep: false,
        external_taint: false,
        allowed_action_count: 0,
        restricted_reasons: [],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const pocRes = await lockedEmptyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "room delete,automation create",
      "--json",
    ]);
    expect(pocRes.code).toBe(0);
    const pocBody = JSON.parse(pocRes.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
      checks: Array<{
        category: string;
        target: string;
        status: string;
        reason?: string;
        next_action?: string;
      }>;
    };
    expect(validate(pocBody), ajv.errorsText(validate.errors)).toBe(true);
    expect(pocBody.preflight_status).toBe("blocked");
    expect(pocBody.required_max_tier).toBe("C");
    expect(pocBody.missing_capabilities).toEqual([
      "policy:room delete",
      "policy:automation create",
    ]);
    for (const target of ["room delete", "automation create"]) {
      const check = pocBody.checks.find(
        (c) =>
          c.category === "live_policy" &&
          c.target === target &&
          c.status === "fail",
      );
      expect(check, target).toBeDefined();
      expect(check?.reason, target).toContain("locked");
      expect(check?.reason, target).toContain("allowed_tiers");
      expect(check?.next_action, target).toBe("check_capabilities");
    }

    // 2. Tier A commands, legacy commands, and linger:// resources all fail closed under locked + allowed_tiers: [].
    const tierAAndResourcesRes = await lockedEmptyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room get,message send",
      "--mcp-tools",
      "linger://brief/today,linger://whoami/capabilities,linger://rooms/{roomId}/recent",
      "--json",
    ]);
    expect(tierAAndResourcesRes.code).toBe(0);
    const tierAAndResourcesBody = JSON.parse(tierAAndResourcesRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(
      validate(tierAAndResourcesBody),
      ajv.errorsText(validate.errors),
    ).toBe(true);
    expect(tierAAndResourcesBody.preflight_status).toBe("blocked");
    expect(tierAAndResourcesBody.missing_capabilities).toEqual([
      "policy:brief today",
      "policy:room get",
      "policy:message send",
      "policy:linger://brief/today",
      "policy:linger://whoami/capabilities",
      "policy:linger://rooms/{roomId}/recent",
    ]);

    // 3. Manifest with ONLY min_tier (no commands) fails closed via aggregate tier check.
    const minTierManifest = path.join(
      lockedEmptyFixture.cwd,
      "min-tier-only.json",
    );
    writeFileSync(
      minTierManifest,
      JSON.stringify({ ai_native_requirements: { min_tier: "A" } }),
    );
    const minTierRes = await lockedEmptyFixture.run([
      "skills",
      "preflight",
      "--manifest",
      minTierManifest,
      "--json",
    ]);
    expect(minTierRes.code).toBe(0);
    const minTierBody = JSON.parse(minTierRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(minTierBody.preflight_status).toBe("blocked");
    expect(minTierBody.missing_capabilities).toEqual(["policy:tier_a"]);

    // 4. Zero-target preflight (e.g. only MCP meta-tool) fails closed under locked/empty policy.
    const metaOnlyRes = await lockedEmptyFixture.run([
      "skills",
      "preflight",
      "--mcp-tools",
      "invoke_capability",
      "--json",
    ]);
    expect(metaOnlyRes.code).toBe(0);
    const metaOnlyBody = JSON.parse(metaOnlyRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(metaOnlyBody.preflight_status).toBe("blocked");
    expect(metaOnlyBody.missing_capabilities).toEqual(["live_policy"]);

    // 5. Non-locked mode with explicit empty allowed_tiers: [], invalid/unknown entries, or null all fail closed.
    for (const [label, policyOverride] of [
      [
        "default_empty_array",
        {
          mode: "default",
          allowed_tiers: [],
          read_only_sweep: false,
          external_taint: false,
        },
      ],
      [
        "default_invalid_entries",
        {
          mode: "default",
          allowed_tiers: ["", "   ", "unknown"],
          read_only_sweep: false,
          external_taint: false,
        },
      ],
      [
        "default_null_allowed_tiers",
        {
          mode: "default",
          allowed_tiers: null,
          read_only_sweep: false,
          external_taint: false,
        },
      ],
      [
        "locked_omitted_allowed_tiers",
        {
          mode: "locked",
          read_only_sweep: false,
          external_taint: false,
        },
      ],
      [
        "locked_even_with_tier_a",
        {
          mode: "locked",
          allowed_tiers: ["tier_a"],
          read_only_sweep: false,
          external_taint: false,
        },
      ],
    ] as const) {
      const fixture = createOnlineFixture({
        actor: {
          kind: "anotherme",
          agent_id: "agent_edge",
          tenant_id: "tenant_1",
          task_context: false,
          sponsor_bound: true,
        },
        policy: policyOverride,
        sandbox_passport: null,
        output_controls: {
          supported_flags: ["fields", "compact", "max_tokens"],
        },
      });
      const res = await fixture.run([
        "skills",
        "preflight",
        "--commands",
        "brief today,room delete",
        "--mcp-tools",
        "linger://brief/today",
        "--json",
      ]);
      expect(res.code, label).toBe(0);
      const body = JSON.parse(res.stdout) as {
        preflight_status: string;
        missing_capabilities: string[];
      };
      expect(
        validate(body),
        `${label}: ${ajv.errorsText(validate.errors)}`,
      ).toBe(true);
      expect(body.preflight_status, label).toBe("blocked");
      expect(body.missing_capabilities, label).toEqual([
        "policy:brief today",
        "policy:room delete",
        "policy:linger://brief/today",
      ]);
    }

    // 6. Unlocked legacy payload where allowed_tiers is omitted remains backward-compatible (ready).
    const legacyUnlockedFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_legacy_unlocked",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });
    const legacyUnlockedRes = await legacyUnlockedFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room update",
      "--mcp-tools",
      "linger://brief/today",
      "--json",
    ]);
    expect(legacyUnlockedRes.code).toBe(0);
    const legacyUnlockedBody = JSON.parse(legacyUnlockedRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(validate(legacyUnlockedBody), ajv.errorsText(validate.errors)).toBe(
      true,
    );
    expect(legacyUnlockedBody.preflight_status).toBe("ready");
    expect(legacyUnlockedBody.missing_capabilities).toEqual([]);
  });

  it("enforces server Legacy tier and read_only_sweep eligibility independently of CLI Tier A metadata for task check and siblings (P2-3)", async () => {
    const def = findCommand(["skills", "preflight"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const legacyNonSweepCommands = [
      "task check",
      "browser connect",
      "browser secure-form",
      "computer permissions request",
      "apps auto-reminders list",
      "apps connect",
      "web connect",
      "agent package export",
      "wiki export-garden",
      "gmail list",
      "github read",
    ];

    const tierANonSweepCommands = [
      "models byok list",
      "models byok test",
      "briefing asr refresh",
      "briefing tts refresh",
      "briefing context",
      "briefing latest",
      "briefing audio",
    ];

    // 1. allowed_tiers: ["tier_a"] alone (non-sweep) MUST block task check and all
    //    Legacy non-sweep CLI Tier A siblings while allowing Tier A non-sweep commands.
    const tierAOnlyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_tier_a",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a"],
        allowed_action_count: 35,
        restricted_reasons: [],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const taskCheckTierAOnly = await tierAOnlyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "task check",
      "--json",
    ]);
    expect(taskCheckTierAOnly.code).toBe(0);
    const taskCheckTierAOnlyBody = JSON.parse(taskCheckTierAOnly.stdout) as {
      preflight_status: string;
      required_max_tier: string | null;
      missing_capabilities: string[];
    };
    expect(
      validate(taskCheckTierAOnlyBody),
      ajv.errorsText(validate.errors),
    ).toBe(true);
    expect(taskCheckTierAOnlyBody.preflight_status).toBe("blocked");
    expect(taskCheckTierAOnlyBody.required_max_tier).toBe("A");
    expect(taskCheckTierAOnlyBody.missing_capabilities).toEqual([
      "policy:task check",
    ]);

    const legacySiblingsTierAOnly = await tierAOnlyFixture.run([
      "skills",
      "preflight",
      "--commands",
      legacyNonSweepCommands.join(","),
      "--json",
    ]);
    expect(legacySiblingsTierAOnly.code).toBe(0);
    const legacySiblingsTierAOnlyBody = JSON.parse(
      legacySiblingsTierAOnly.stdout,
    ) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(legacySiblingsTierAOnlyBody.preflight_status).toBe("blocked");
    expect(legacySiblingsTierAOnlyBody.missing_capabilities).toEqual(
      legacyNonSweepCommands.map((cmd) => `policy:${cmd}`),
    );

    const tierANonSweepAllowedOutsideSweep = await tierAOnlyFixture.run([
      "skills",
      "preflight",
      "--commands",
      tierANonSweepCommands.join(","),
      "--json",
    ]);
    expect(tierANonSweepAllowedOutsideSweep.code).toBe(0);
    const tierANonSweepAllowedBody = JSON.parse(
      tierANonSweepAllowedOutsideSweep.stdout,
    ) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(tierANonSweepAllowedBody.preflight_status).toBe("ready");
    expect(tierANonSweepAllowedBody.missing_capabilities).toEqual([]);

    // 2. read_only_sweep: true with allowed_tiers: ["tier_a", "legacy"] MUST block
    //    BOTH task check / Legacy non-sweep siblings AND Tier A non-sweep siblings,
    //    while keeping genuinely sweep-eligible Tier A commands ready.
    const sweepWithLegacyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_sweep",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "read_only_sweep",
        read_only_sweep: true,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 25,
        restricted_reasons: ["read_only_sweep"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const allNonSweepBlocked = await sweepWithLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      [...legacyNonSweepCommands, ...tierANonSweepCommands].join(","),
      "--json",
    ]);
    expect(allNonSweepBlocked.code).toBe(0);
    const allNonSweepBlockedBody = JSON.parse(allNonSweepBlocked.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(
      validate(allNonSweepBlockedBody),
      ajv.errorsText(validate.errors),
    ).toBe(true);
    expect(allNonSweepBlockedBody.preflight_status).toBe("blocked");
    expect(allNonSweepBlockedBody.missing_capabilities).toEqual(
      [...legacyNonSweepCommands, ...tierANonSweepCommands].map(
        (cmd) => `policy:${cmd}`,
      ),
    );

    const sweepEligibleStillReady = await sweepWithLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "brief today,room catchup,briefing asr status,briefing tts status",
      "--json",
    ]);
    expect(sweepEligibleStillReady.code).toBe(0);
    expect(JSON.parse(sweepEligibleStillReady.stdout)).toMatchObject({
      preflight_status: "ready",
      missing_capabilities: [],
    });

    // 3. Non-sweep allowed_tiers: ["tier_a", "legacy"] permits task check and its
    //    Legacy non-sweep siblings.
    const nonSweepLegacyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_legacy",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 80,
        restricted_reasons: [],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const nonSweepReady = await nonSweepLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      legacyNonSweepCommands.join(","),
      "--json",
    ]);
    expect(nonSweepReady.code).toBe(0);
    const nonSweepReadyBody = JSON.parse(nonSweepReady.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(validate(nonSweepReadyBody), ajv.errorsText(validate.errors)).toBe(
      true,
    );
    expect(nonSweepReadyBody.preflight_status).toBe("ready");
    expect(nonSweepReadyBody.missing_capabilities).toEqual([]);

    // 4. General agent and Task Context parity on newly audited Tier A commands
    //    (models byok list/test, briefing context/latest/audio, agent package export, wiki export-garden).
    const generalAgentFixture = createOnlineFixture({
      actor: {
        kind: "general",
        agent_id: "agent_gen_byok",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 50,
        restricted_reasons: ["general_agent"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });
    const generalByok = await generalAgentFixture.run([
      "skills",
      "preflight",
      "--commands",
      "models byok list,models byok test",
      "--json",
    ]);
    expect(generalByok.code).toBe(0);
    expect(JSON.parse(generalByok.stdout)).toMatchObject({
      preflight_status: "blocked",
      missing_capabilities: [
        "policy:models byok list",
        "policy:models byok test",
      ],
    });

    const taskContextFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_task_ctx",
        tenant_id: "tenant_1",
        task_context: true,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 50,
        restricted_reasons: ["task_context"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });
    const taskBlocked = await taskContextFixture.run([
      "skills",
      "preflight",
      "--commands",
      "task check,agent package export,wiki export-garden,models byok list,briefing context,briefing latest,briefing audio",
      "--json",
    ]);
    expect(taskBlocked.code).toBe(0);
    expect(JSON.parse(taskBlocked.stdout)).toMatchObject({
      preflight_status: "blocked",
      missing_capabilities: [
        "policy:task check",
        "policy:agent package export",
        "policy:wiki export-garden",
        "policy:models byok list",
        "policy:briefing context",
        "policy:briefing latest",
        "policy:briefing audio",
      ],
    });
  });

  it("matches server legacy/sweep/external_taint policy for message read, linger://rooms/{roomId}/recent, web connect, and siblings (Round 2 P2-1)", async () => {
    const def = findCommand(["skills", "preflight"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    // 1. allowed_tiers: ["tier_a"] alone MUST block legacy sweep-eligible reads
    //    (message read, linger://rooms/{roomId}/recent, linger://docs/{docId},
    //    linger://pulse/goals, web search, web connect) while allowing true Tier A reads.
    const tierAOnlyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_tier_a_only",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a"],
        allowed_action_count: 35,
        restricted_reasons: [],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const tierABlockedRes = await tierAOnlyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "message read,web search,web connect,agent suggest",
      "--mcp-tools",
      "linger://rooms/{roomId}/recent,linger://docs/{docId},linger://pulse/goals",
      "--json",
    ]);
    expect(tierABlockedRes.code).toBe(0);
    const tierABlockedBody = JSON.parse(tierABlockedRes.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(validate(tierABlockedBody), ajv.errorsText(validate.errors)).toBe(
      true,
    );
    expect(tierABlockedBody.preflight_status).toBe("blocked");
    expect(tierABlockedBody.missing_capabilities).toEqual([
      "policy:message read",
      "policy:web search",
      "policy:web connect",
      "policy:agent suggest",
      "policy:linger://rooms/{roomId}/recent",
      "policy:linger://docs/{docId}",
      "policy:linger://pulse/goals",
    ]);

    // 2. read_only_sweep: true with allowed_tiers: ["tier_a", "legacy"] MUST allow
    //    message read, linger://rooms/{roomId}/recent, linger://docs/{docId},
    //    linger://pulse/goals, web search, and agent suggest, while blocking web connect.
    const sweepLegacyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_sweep_legacy_reads",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "read_only_sweep",
        read_only_sweep: true,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 45,
        restricted_reasons: ["read_only_sweep"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const sweepAllowedLegacy = await sweepLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "message read,web search,web open,web list,agent suggest",
      "--mcp-tools",
      "linger://rooms/{roomId}/recent,linger://docs/{docId},linger://pulse/goals",
      "--json",
    ]);
    expect(sweepAllowedLegacy.code).toBe(0);
    const sweepAllowedLegacyBody = JSON.parse(sweepAllowedLegacy.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(
      validate(sweepAllowedLegacyBody),
      ajv.errorsText(validate.errors),
    ).toBe(true);
    expect(sweepAllowedLegacyBody.preflight_status).toBe("ready");
    expect(sweepAllowedLegacyBody.missing_capabilities).toEqual([]);

    const sweepBlocksWebConnect = await sweepLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "web connect",
      "--json",
    ]);
    expect(sweepBlocksWebConnect.code).toBe(0);
    expect(JSON.parse(sweepBlocksWebConnect.stdout)).toMatchObject({
      preflight_status: "blocked",
      missing_capabilities: ["policy:web connect"],
    });

    // 3. external_taint: true with allowed_tiers: ["tier_a", "legacy"] MUST allow
    //    web connect (and web open/list, automation/routine show, apps cancel-confirmation)
    //    matching server web_search/list_routines/execute_app_tool policy, while blocking
    //    message read and linger://rooms/{roomId}/recent (ExternalNonOwnerAllowed: false).
    const taintedLegacyFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_tainted_web_connect",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: true,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 25,
        restricted_reasons: ["external_taint"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });

    const taintedAllowedWebConnect = await taintedLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "web connect,web open,web list,automation show,routine show,apps cancel-confirmation",
      "--json",
    ]);
    expect(taintedAllowedWebConnect.code).toBe(0);
    const taintedAllowedBody = JSON.parse(taintedAllowedWebConnect.stdout) as {
      preflight_status: string;
      missing_capabilities: string[];
    };
    expect(validate(taintedAllowedBody), ajv.errorsText(validate.errors)).toBe(
      true,
    );
    expect(taintedAllowedBody.preflight_status).toBe("ready");
    expect(taintedAllowedBody.missing_capabilities).toEqual([]);

    const taintedBlocksRoomReads = await taintedLegacyFixture.run([
      "skills",
      "preflight",
      "--commands",
      "message read",
      "--mcp-tools",
      "linger://rooms/{roomId}/recent,linger://docs/{docId}",
      "--json",
    ]);
    expect(taintedBlocksRoomReads.code).toBe(0);
    expect(JSON.parse(taintedBlocksRoomReads.stdout)).toMatchObject({
      preflight_status: "blocked",
      missing_capabilities: [
        "policy:message read",
        "policy:linger://rooms/{roomId}/recent",
        "policy:linger://docs/{docId}",
      ],
    });
  });

  it("permits alchemy status and bound-general personal artifact reads for owner-bound General Agents while blocking unbound_human_owner, legacy-only, empty tiers, and external_taint (Round 3 P2)", async () => {
    const def = findCommand(["skills", "preflight"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const boundGeneralReads = [
      "alchemy status",
      "wiki status",
      "wiki related",
      "studio snapshot",
      "studio timelapse",
      "widgets list",
    ];

    // 1. Owner-bound General Agent under allowed_tiers: ["tier_a", "legacy"] in both
    //    default mode and read_only_sweep: true -> ready for alchemy status and siblings.
    for (const [label, policyOverride] of [
      [
        "bound_general_default",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: ["tier_a", "legacy"],
          allowed_action_count: 70,
          restricted_reasons: ["general_agent"],
        },
      ],
      [
        "bound_general_read_only_sweep",
        {
          mode: "read_only_sweep",
          read_only_sweep: true,
          external_taint: false,
          allowed_tiers: ["tier_a", "legacy"],
          allowed_action_count: 45,
          restricted_reasons: ["read_only_sweep", "general_agent"],
        },
      ],
      [
        "bound_general_tier_a_only_default",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: ["tier_a"],
          allowed_action_count: 35,
          restricted_reasons: ["general_agent"],
        },
      ],
      [
        "bound_general_tier_a_only_sweep",
        {
          mode: "read_only_sweep",
          read_only_sweep: true,
          external_taint: false,
          allowed_tiers: ["tier_a"],
          allowed_action_count: 30,
          restricted_reasons: ["read_only_sweep", "general_agent"],
        },
      ],
    ] as const) {
      const fixture = createOnlineFixture({
        actor: {
          kind: "general",
          agent_id: `agent_${label}`,
          tenant_id: "tenant_1",
          task_context: false,
          sponsor_bound: true,
        },
        policy: policyOverride,
        sandbox_passport: null,
        output_controls: {
          supported_flags: ["fields", "compact", "max_tokens"],
        },
      });
      const res = await fixture.run([
        "skills",
        "preflight",
        "--commands",
        boundGeneralReads.join(","),
        "--json",
      ]);
      expect(res.code, label).toBe(0);
      const body = JSON.parse(res.stdout) as {
        preflight_status: string;
        required_max_tier: string | null;
        missing_capabilities: string[];
      };
      expect(
        validate(body),
        `${label}: ${ajv.errorsText(validate.errors)}`,
      ).toBe(true);
      expect(body.preflight_status, label).toBe("ready");
      expect(body.required_max_tier, label).toBe("A");
      expect(body.missing_capabilities, label).toEqual([]);
    }

    // 2. Owner-bound General Agent is STILL blocked on AnotherMe-only Alchemy writes,
    //    on alchemy status when "tier_a" is absent (["legacy"] or []), and under external_taint.
    const boundGeneralBlockedCases: ReadonlyArray<
      readonly [string, string, Record<string, unknown>, readonly string[]]
    > = [
      [
        "bound_general_alchemy_writes",
        "alchemy tickets generate,alchemy flashback act",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: ["tier_a", "tier_b", "legacy"],
          allowed_action_count: 70,
          restricted_reasons: ["general_agent"],
        },
        ["policy:alchemy tickets generate", "policy:alchemy flashback act"],
      ],
      [
        "bound_general_legacy_only_blocks_tier_a_alchemy_status",
        "alchemy status",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: ["legacy"],
          allowed_action_count: 40,
          restricted_reasons: ["general_agent"],
        },
        ["policy:alchemy status"],
      ],
      [
        "bound_general_empty_allowed_tiers",
        "alchemy status",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: [],
          allowed_action_count: 0,
          restricted_reasons: ["general_agent"],
        },
        ["policy:alchemy status"],
      ],
      [
        "bound_general_external_taint",
        "alchemy status",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: true,
          allowed_tiers: ["tier_a", "legacy"],
          allowed_action_count: 20,
          restricted_reasons: ["external_taint", "general_agent"],
        },
        ["policy:alchemy status"],
      ],
    ];
    for (const [
      label,
      commandsCsv,
      policyOverride,
      expectedMissing,
    ] of boundGeneralBlockedCases) {
      const fixture = createOnlineFixture({
        actor: {
          kind: "general",
          agent_id: `agent_${label}`,
          tenant_id: "tenant_1",
          task_context: false,
          sponsor_bound: true,
        },
        policy: policyOverride,
        sandbox_passport: null,
        output_controls: {
          supported_flags: ["fields", "compact", "max_tokens"],
        },
      });
      const res = await fixture.run([
        "skills",
        "preflight",
        "--commands",
        commandsCsv,
        "--json",
      ]);
      expect(res.code, label).toBe(0);
      const body = JSON.parse(res.stdout) as {
        preflight_status: string;
        missing_capabilities: string[];
      };
      expect(
        validate(body),
        `${label}: ${ajv.errorsText(validate.errors)}`,
      ).toBe(true);
      expect(body.preflight_status, label).toBe("blocked");
      expect(body.missing_capabilities, label).toEqual([...expectedMissing]);
    }

    // 3. Unbound General Agent (restricted_reasons includes "unbound_human_owner") MUST
    //    be blocked on alchemy status and personal-artifact siblings in both default and
    //    read_only_sweep modes, while non-owner Tier A commands remain ready.
    for (const [label, policyOverride] of [
      [
        "unbound_general_default",
        {
          mode: "default",
          read_only_sweep: false,
          external_taint: false,
          allowed_tiers: ["tier_a", "legacy"],
          allowed_action_count: 50,
          restricted_reasons: ["general_agent", "unbound_human_owner"],
        },
      ],
      [
        "unbound_general_read_only_sweep",
        {
          mode: "read_only_sweep",
          read_only_sweep: true,
          external_taint: false,
          allowed_tiers: ["tier_a", "legacy"],
          allowed_action_count: 35,
          restricted_reasons: [
            "read_only_sweep",
            "general_agent",
            "unbound_human_owner",
          ],
        },
      ],
    ] as const) {
      const fixture = createOnlineFixture({
        actor: {
          kind: "general",
          agent_id: `agent_${label}`,
          tenant_id: "tenant_1",
          task_context: false,
          sponsor_bound: false,
        },
        policy: policyOverride,
        sandbox_passport: null,
        output_controls: {
          supported_flags: ["fields", "compact", "max_tokens"],
        },
      });
      const blockedRes = await fixture.run([
        "skills",
        "preflight",
        "--commands",
        boundGeneralReads.join(","),
        "--json",
      ]);
      expect(blockedRes.code, label).toBe(0);
      const blockedBody = JSON.parse(blockedRes.stdout) as {
        preflight_status: string;
        missing_capabilities: string[];
        checks: Array<{
          category: string;
          target: string;
          status: string;
          reason?: string;
          next_action?: string;
        }>;
      };
      expect(
        validate(blockedBody),
        `${label}: ${ajv.errorsText(validate.errors)}`,
      ).toBe(true);
      expect(blockedBody.preflight_status, label).toBe("blocked");
      expect(blockedBody.missing_capabilities, label).toEqual(
        boundGeneralReads.map((cmd) => `policy:${cmd}`),
      );
      const alchemyCheck = blockedBody.checks.find(
        (c) =>
          c.category === "live_policy" &&
          c.target === "alchemy status" &&
          c.status === "fail",
      );
      expect(alchemyCheck?.reason, label).toContain("unbound_human_owner");
      expect(alchemyCheck?.next_action, label).toBe("check_capabilities");

      const nonOwnerRes = await fixture.run([
        "skills",
        "preflight",
        "--commands",
        "brief today,room catchup",
        "--json",
      ]);
      expect(nonOwnerRes.code, `${label}_non_owner`).toBe(0);
      expect(JSON.parse(nonOwnerRes.stdout)).toMatchObject({
        preflight_status: "ready",
        missing_capabilities: [],
      });
    }

    // 4. AnotherMe stays ready for alchemy status under default, read_only_sweep, and
    //    tier_a-only policies, and fails closed if unbound_human_owner is reported.
    const anotherMeFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_alchemy",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 150,
        restricted_reasons: [],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });
    const amReady = await anotherMeFixture.run([
      "skills",
      "preflight",
      "--commands",
      boundGeneralReads.join(","),
      "--json",
    ]);
    expect(amReady.code).toBe(0);
    expect(JSON.parse(amReady.stdout)).toMatchObject({
      preflight_status: "ready",
      required_max_tier: "A",
      missing_capabilities: [],
    });

    const unboundAnotherMeFixture = createOnlineFixture({
      actor: {
        kind: "anotherme",
        agent_id: "agent_am_unbound",
        tenant_id: "tenant_1",
        task_context: false,
        sponsor_bound: false,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "legacy"],
        allowed_action_count: 80,
        restricted_reasons: ["unbound_human_owner"],
      },
      sandbox_passport: null,
      output_controls: { supported_flags: ["fields", "compact", "max_tokens"] },
    });
    const amUnbound = await unboundAnotherMeFixture.run([
      "skills",
      "preflight",
      "--commands",
      "alchemy status",
      "--json",
    ]);
    expect(amUnbound.code).toBe(0);
    expect(JSON.parse(amUnbound.stdout)).toMatchObject({
      preflight_status: "blocked",
      missing_capabilities: ["policy:alchemy status"],
    });
  });
});
