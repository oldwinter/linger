import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ModelInvoke,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  PROMPT_OPTIMIZE_MAX_CHARS,
  PROMPT_OPTIMIZE_TIMEOUT_MS,
  promptOptimize,
  sanitizePromptOptimizeOutput,
} from "../../../src/prompt-optimize-lingerx.js";
import {
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
  setNodeAirgapSyncState,
} from "../../../src/airgap-runtime.js";
import { createModelCallLog } from "../../../src/model-call-log.js";
import { CURRENT_RUNNER_CAPABILITIES } from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

vi.mock("../../../src/model-call-log.js", () => ({
  createModelCallLog: vi.fn(() => {
    throw new Error("No ModelCallLog persistence allowed for prompt optimize");
  }),
}));

const localModel = "localmodels-lib-qwen4/qwen4";
const byokModel = "localmodels-byok/gpt-4o-mini";
const subscriptionModel = "anthropic/claude-sonnet-4-5";

const baseInvocation = {
  tenant_id: "tenant-acme",
  owner_actor_id: "human-alice",
  agent_id: "agent-reviewer",
  computer_id: "runner-local",
  local_only: false,
};

const fail = (status: 400 | 403 | 503, code: string) =>
  Response.json({ error: { code, message: "error" } }, { status });

const signal = () => new AbortController().signal;

afterEach(() => resetNodeAirgapForTest());

async function connect(options?: {
  readonly piModels?: readonly {
    id: string;
    link: "api" | "subscription";
    is_default?: boolean;
  }[];
  readonly readyRuntimes?: readonly ("pi" | "claude" | "codex")[];
  readonly placementRuntime?: {
    readonly type: "pi" | "claude";
    readonly model: string;
  };
}) {
  const ready = options?.readyRuntimes ?? ["pi", "claude"];
  const piModels = options?.piModels ?? [
    { id: localModel, link: "api", is_default: true },
    { id: byokModel, link: "api", is_default: false },
    { id: subscriptionModel, link: "subscription", is_default: false },
  ];
  const placementRuntime = options?.placementRuntime ?? {
    type: ready.includes("pi") ? "pi" : "claude",
    model: ready.includes("pi")
      ? (piModels[0]?.id ?? localModel)
      : "claude-sonnet-4-5",
  };
  const usage = vi.fn();
  const gateway = createTestRunnerGateway({ onModelInvokeUsage: usage });
  const peer = new RecordingPeer();
  const diagnostics = runtimeDiagnostics({
    ready: [...ready],
    link: "api",
  }).map((diag) => {
    if (diag.type === "pi") {
      return {
        ...diag,
        models: piModels.map((item) => ({
          id: item.id,
          label: item.id,
          allowed_reasoning_effort: [],
          is_default: Boolean(item.is_default),
          link: item.link,
        })),
      };
    }
    if (diag.type === "claude") {
      return {
        ...diag,
        models: [
          {
            id: "claude-sonnet-4-5",
            label: "Claude Sonnet",
            allowed_reasoning_effort: [],
            is_default: true,
            link: "subscription" as const,
          },
        ],
      };
    }
    return diag;
  }) as RunnerHello["runtime_diagnostics"];

  const connection = await acceptReadyConnection(
    gateway,
    peer,
    {
      ...hello(),
      runtimes: [...ready],
      daemon_version: "dev",
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runtime_diagnostics: diagnostics,
    },
    defaultAgentPlacement({ runtime: placementRuntime }),
  );
  const commands = () =>
    peer.sent.filter(
      (entry): entry is ModelInvoke =>
        entry.type === "execute" && entry.kind === "model_invoke",
    );
  return { connection, gateway, peer, commands, usage };
}

describe("sanitizePromptOptimizeOutput", () => {
  it("unwraps outer markdown/text fence only when original has no fence", () => {
    const original = "fix login timeout";
    expect(
      sanitizePromptOptimizeOutput(
        "```markdown\nInvestigate and fix the login timeout issue.\n```",
        original,
      ),
    ).toBe("Investigate and fix the login timeout issue.");

    // Original already contains a fenced code block -> keep fences intact.
    const withFence = "Fix this:\n```ts\nconst x = 1;\n```";
    expect(
      sanitizePromptOptimizeOutput(
        "Please fix this code:\n```ts\nconst x = 1;\n```",
        withFence,
      ),
    ).toBe("Please fix this code:\n```ts\nconst x = 1;\n```");

    // If model drops a fenced code block from original, fall back safely to original.
    expect(
      sanitizePromptOptimizeOutput(
        "Please fix the variable declaration.",
        withFence,
      ),
    ).toBe(withFence);
  });

  it("strips spurious outer quotes without stripping quotes present in original or balanced multi-quotes", () => {
    expect(
      sanitizePromptOptimizeOutput(
        '"Summarize the quarterly metrics clearly."',
        "summarize q metrics",
      ),
    ).toBe("Summarize the quarterly metrics clearly.");

    expect(
      sanitizePromptOptimizeOutput(
        "\u300CRefine the release checklist.\u300D",
        "refine release checklist",
      ),
    ).toBe("Refine the release checklist.");

    // Original itself was wrapped in quotes -> preserve quotes.
    expect(
      sanitizePromptOptimizeOutput('"Keep my quotes"', '"keep quotes"'),
    ).toBe('"Keep my quotes"');

    // Multiple separate quoted segments must NOT be stripped at ends.
    expect(
      sanitizePromptOptimizeOutput('"Alpha" and "Beta"', "alpha and beta"),
    ).toBe('"Alpha" and "Beta"');
  });

  it("falls back to original on empty output and protects structured references", () => {
    expect(sanitizePromptOptimizeOutput("   ", "keep me")).toBe("keep me");

    // Leading @mention and /skill dropped by model -> safely prepended back.
    expect(
      sanitizePromptOptimizeOutput(
        "Review the authentication handler for race conditions.",
        "@Reviewer /code-review check auth race",
      ),
    ).toBe(
      "@Reviewer /code-review Review the authentication handler for race conditions.",
    );

    // Inline reference dropped mid-sentence -> safely falls back to original.
    const inlineOriginal =
      'Compare @"Design Spec" with @Reviewer before running $deploy on /etc/hosts';
    expect(
      sanitizePromptOptimizeOutput(
        "Compare the design spec before deploying.",
        inlineOriginal,
      ),
    ).toBe(inlineOriginal);

    // All structured tokens preserved -> returns refined text verbatim.
    const preserved =
      'Please compare @"Design Spec" with @Reviewer and run $deploy after checking /etc/hosts.';
    expect(sanitizePromptOptimizeOutput(preserved, inlineOriginal)).toBe(
      preserved,
    );
  });
});

describe("promptOptimize executor", () => {
  it("rejects empty prompts and prompts exceeding MaxChars (24,000 UTF-16 code units)", async () => {
    const { gateway, commands, connection } = await connect();
    try {
      const emptyRes = await promptOptimize(
        gateway,
        { ...baseInvocation, prompt: "   " },
        signal(),
        fail,
      );
      expect(emptyRes.status).toBe(400);

      const overLimit = await promptOptimize(
        gateway,
        {
          ...baseInvocation,
          prompt: "a".repeat(PROMPT_OPTIMIZE_MAX_CHARS + 1),
        },
        signal(),
        fail,
      );
      expect(overLimit.status).toBe(400);
      expect(commands()).toHaveLength(0);
    } finally {
      connection.disconnect();
    }
  });

  it("enforces zero ModelCallLog, zero usage reporting, reasoningEffort=none, and 45s timeout", async () => {
    const { gateway, commands, connection, usage } = await connect();
    try {
      const pending = promptOptimize(
        gateway,
        {
          ...baseInvocation,
          prompt: "@Alice /review fix timeout in `src/auth.ts`",
          preferred_routes: [
            {
              computer_id: "runner-local",
              local_runtime_type: "pi",
              runtime_model: byokModel,
            },
          ],
        },
        signal(),
        fail,
      );

      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const cmd = commands()[0]!;
      expect(cmd).toMatchObject({
        model: byokModel,
        runtime_type: "pi",
        mode: "text",
        reasoning_effort: "none",
        timeout_ms: PROMPT_OPTIMIZE_TIMEOUT_MS,
      });
      for (const forbidden of [
        "session_key",
        "workspace_files",
        "instructions",
        "context_key",
      ]) {
        expect(cmd).not.toHaveProperty(forbidden);
      }

      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd.command_id,
        runner_id: "runner-local",
        invoke_id: cmd.invoke_id,
        outcome: "completed",
        model: byokModel,
        text: "```markdown\nPlease review and fix the timeout in `src/auth.ts`.\n```",
        duration_ms: 120,
        usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 18 },
      });

      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const body = (await res.json()) as { prompt: string; model: string };
      expect(body).toEqual({
        prompt:
          "@Alice /review Please review and fix the timeout in `src/auth.ts`.",
        model: byokModel,
      });
      expect(usage).not.toHaveBeenCalled();
      expect(createModelCallLog).not.toHaveBeenCalled();
    } finally {
      connection.disconnect();
    }
  });

  it("supports non-Pi subscription runtimes in normal mode (Claude fallback chain)", async () => {
    const { gateway, commands, connection } = await connect({
      readyRuntimes: ["claude"],
      piModels: [],
    });
    try {
      const pending = promptOptimize(
        gateway,
        {
          ...baseInvocation,
          prompt: "explain this error",
          preferred_routes: [
            {
              computer_id: "runner-local",
              local_runtime_type: "claude",
              runtime_model: "claude-sonnet-4-5",
            },
          ],
        },
        signal(),
        fail,
      );

      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const cmd = commands()[0]!;
      expect(cmd.runtime_type).toBe("claude");
      expect(cmd.model).toBe("claude-sonnet-4-5");

      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd.command_id,
        runner_id: "runner-local",
        invoke_id: cmd.invoke_id,
        outcome: "completed",
        model: "claude-sonnet-4-5",
        text: "Explain the root cause of this error and suggest a fix.",
        duration_ms: 95,
      });

      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        prompt: "Explain the root cause of this error and suggest a fix.",
        model: "claude-sonnet-4-5",
      });
    } finally {
      connection.disconnect();
    }
  });

  it("never sends drafts to cloud when local_only=true or Air-Gap is active, returning LOCAL_MODEL_UNAVAILABLE when no local model exists", async () => {
    const { gateway, commands, connection } = await connect({
      readyRuntimes: ["pi", "claude"],
      piModels: [
        { id: byokModel, link: "api", is_default: true },
        { id: subscriptionModel, link: "subscription", is_default: false },
      ],
    });
    try {
      // Explicit local_only with only cloud/BYOK/subscription models -> refuses cloud egress!
      const localOnlyRes = await promptOptimize(
        gateway,
        { ...baseInvocation, prompt: "keep secret", local_only: true },
        signal(),
        fail,
      );
      expect(localOnlyRes.status).toBe(503);
      expect(await localOnlyRes.json()).toMatchObject({
        error: { code: "LOCAL_MODEL_UNAVAILABLE" },
      });
      expect(commands()).toHaveLength(0);

      // Air-Gap enabled even with local_only=false -> still refuses cloud egress!
      setNodeAirgapSyncState("synced");
      setNodeAirgapEnabled(true);
      const airgapRes = await promptOptimize(
        gateway,
        { ...baseInvocation, prompt: "keep secret", local_only: false },
        signal(),
        fail,
      );
      expect(airgapRes.status).toBe(503);
      expect(await airgapRes.json()).toMatchObject({
        error: { code: "LOCAL_MODEL_UNAVAILABLE" },
      });
      expect(commands()).toHaveLength(0);
    } finally {
      connection.disconnect();
    }
  });

  it("uses bound local Pi model under Air-Gap even if preferred_routes points to cloud", async () => {
    const { gateway, commands, connection } = await connect();
    try {
      setNodeAirgapSyncState("synced");
      setNodeAirgapEnabled(true);
      const pending = promptOptimize(
        gateway,
        {
          ...baseInvocation,
          prompt: "draft offline prompt",
          local_only: false,
          preferred_routes: [
            {
              computer_id: "runner-local",
              local_runtime_type: "pi",
              runtime_model: byokModel,
            },
          ],
        },
        signal(),
        fail,
      );

      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      const cmd = commands()[0]!;
      expect(cmd.runtime_type).toBe("pi");
      expect(cmd.model).toBe(localModel);

      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd.command_id,
        runner_id: "runner-local",
        invoke_id: cmd.invoke_id,
        outcome: "completed",
        model: localModel,
        text: "Refined offline prompt",
        duration_ms: 80,
      });

      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        prompt: "Refined offline prompt",
        model: localModel,
      });
    } finally {
      connection.disconnect();
    }
  });

  it("aborts an in-flight cloud optimization immediately when Air-Gap activates", async () => {
    const { gateway, commands, connection, peer } = await connect();
    try {
      setNodeAirgapSyncState("synced");
      setNodeAirgapEnabled(false);
      const pending = promptOptimize(
        gateway,
        {
          ...baseInvocation,
          prompt: "cloud draft",
          local_only: false,
          preferred_routes: [
            {
              computer_id: "runner-local",
              local_runtime_type: "pi",
              runtime_model: byokModel,
            },
          ],
        },
        signal(),
        fail,
      );
      await vi.waitFor(() => expect(commands()).toHaveLength(1));
      expect(commands()[0]?.model).toBe(byokModel);

      setNodeAirgapEnabled(true);
      const res = await pending;
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: { code: "AIRGAP_BLOCKED" },
      });
      await vi.waitFor(() =>
        expect(
          peer.sent.some(
            (entry) =>
              entry.type === "cancel" && entry.target === "model_invoke",
          ),
        ).toBe(true),
      );
    } finally {
      connection.disconnect();
    }
  });
});
