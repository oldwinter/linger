import { describe, expect, it } from "vitest";

import {
  composeActivationFeatures,
  composeContextFeatures,
} from "../../../src/agent/agent-features/compose.js";
import { assembleExecutionContextDeveloperInstructions } from "../../../src/agent/agent-features/context-instructions/index.js";
import {
  createUserMemoryFeature,
  createUserMemoryTracker,
  renderUserMemory,
} from "../../../src/agent/agent-features/user-memory/index.js";
import { createUserMemoryUpdateFeature } from "../../../src/agent/agent-features/user-memory-update/index.js";
import {
  DEFAULT_CLOUD_INSTRUCTION_TIER,
  STATIC_PREFIX_END_MARKER,
  instructionTierForContextWindow,
  renderStaticPrefixBundle,
} from "../../../src/agent/prompt/index.js";
import {
  PERSONAL_KNOWLEDGE_POLICY,
  PERSONAL_KNOWLEDGE_POLICY_COMPACT,
} from "../../../src/agent/prompt/personal-knowledge-policy.js";
import {
  PERSONAL_CONTEXT_METHOD_COMPACT,
  PERSONAL_CONTEXT_METHOD_STATIC,
} from "../../../src/agent/prompt/personal-context-method.js";
import {
  makeTestActivationView,
  makeTestFeatureContext,
  makeTestMessage,
} from "../agent-features/fixtures.js";

const sponsor = { actorId: "actor:sponsor", displayName: "Alex" };

describe("Phase 1A cloud prompt efficiency and prefix cache invariants", () => {
  it("defaults cloud and >64K models to compact while cutting >60% of static prompt overhead", () => {
    expect(DEFAULT_CLOUD_INSTRUCTION_TIER).toBe("compact");
    for (const window of [128 * 1024, 200_000, 1_000_000, undefined]) {
      expect(instructionTierForContextWindow(window)).toBe("compact");
    }
    expect(instructionTierForContextWindow(64 * 1024)).toBe("minimal");
    expect(
      instructionTierForContextWindow(200_000, { defaultCloudTier: "full" }),
    ).toBe("full");

    const bundle = renderStaticPrefixBundle({
      connectedApps: true,
      permissionReview: true,
    });
    expect(bundle.default_tier).toBe("compact");

    // Lazy knowledge routing stub replaces the 14.3 KB inline manual (>90% reduction).
    expect(PERSONAL_KNOWLEDGE_POLICY.length).toBeGreaterThan(14_000);
    expect(PERSONAL_KNOWLEDGE_POLICY_COMPACT.length).toBeLessThan(1_350);
    expect(PERSONAL_KNOWLEDGE_POLICY_COMPACT).toContain(
      "teamhub knowledge search --help",
    );
    expect(PERSONAL_KNOWLEDGE_POLICY_COMPACT).toContain(
      "teamhub knowledge read --help",
    );

    // Compact personal context method cuts >60% of static method prose.
    expect(PERSONAL_CONTEXT_METHOD_COMPACT.length).toBeLessThan(
      PERSONAL_CONTEXT_METHOD_STATIC.length * 0.4,
    );

    // Full vs default cloud compact static prefix comparison.
    const metaStaticSavedRatio =
      1 -
      bundle.prefixes.meta.compact.length / bundle.prefixes.meta.full.length;
    const alterStaticSavedRatio =
      1 -
      bundle.prefixes.alter_ego.compact.length /
        bundle.prefixes.alter_ego.full.length;
    expect(metaStaticSavedRatio).toBeGreaterThan(0.65);
    expect(alterStaticSavedRatio).toBeGreaterThan(0.7);

    // Full cloud AnotherMe Direct system prompt (including legacy 5KB inline <user-memory>)
    // vs new default compact system prompt (without inline <user-memory>).
    const common = {
      agentName: "AnotherMe",
      agentActorId: "actor:am",
      agentType: "anotherme" as const,
      sponsor,
      representedHuman: sponsor,
      contextKind: "meta" as const,
      roomId: "room-1",
      roomKind: "direct" as const,
      connectedApps: true,
      connectedAppKeys: [
        "gmail",
        "google_calendar",
        "googledrive",
        "slack",
        "notion",
        "github",
      ],
      connectableAppKeys: [
        "gmail",
        "google_calendar",
        "googledrive",
        "slack",
        "notion",
        "github",
        "linear",
        "figma",
      ],
    };
    const legacyFullMeta = assembleExecutionContextDeveloperInstructions({
      ...common,
      instructionTier: "full",
    });
    const newCloudMeta = assembleExecutionContextDeveloperInstructions({
      ...common,
      instructionTier: instructionTierForContextWindow(200_000),
    });
    const legacyMemoryBlock = renderUserMemory(
      {
        version: 1,
        markdown:
          "# Memory\n\n## Communication & Working Style\n" +
          "- Preference item\n".repeat(250),
      },
      "full",
    );
    const beforeSystemChars =
      bundle.prefixes.meta.full.length +
      (legacyFullMeta.dynamic ?? "").length +
      legacyMemoryBlock.length;
    const afterSystemChars =
      bundle.prefixes.meta.compact.length + (newCloudMeta.dynamic ?? "").length;
    expect(afterSystemChars).toBeLessThan(beforeSystemChars * 0.4);
  });

  it("keeps system prompt byte-identical across <user-memory> revisions and injects 0 bytes on unchanged turns", async () => {
    const memories = createUserMemoryTracker();
    let served = {
      version: 1,
      markdown:
        "# Memory\n\n## Communication & Working Style\n- Concise replies\n",
    };
    const features = [
      createUserMemoryFeature({
        memories,
        resolveUserMemory: async () => served,
      }),
      createUserMemoryUpdateFeature({ memories }),
    ];

    const prep1 = await composeActivationFeatures({
      view: makeTestActivationView(),
      features,
    }).prepare({
      signal: new AbortController().signal,
      instructionTier: "compact",
      newSession: true,
    });
    expect(prep1.developerInstructions).toEqual([]);

    const context = composeContextFeatures({
      context: makeTestFeatureContext().context,
      features,
    });

    // Turn 1 receives <user-memory version="1">.
    const turn1 = context.prepareInput({
      ...makeTestMessage("Hello"),
      messageId: "m-1",
    }).rawMessage;
    expect(turn1).toContain('<user-memory version="1">');
    expect(turn1).toContain("Concise replies");
    context.onRunTerminal({ runId: "r-1", terminal: { type: "succeeded" } });

    // Turn 2 with unchanged memory injects exactly 0 extra bytes.
    const turn2 = context.prepareInput({
      ...makeTestMessage("Follow up"),
      messageId: "m-2",
    }).rawMessage;
    expect(turn2).toBe("Follow up");

    // Memory updates to v2: system prompt remains byte-identical across reactivation.
    served = {
      version: 2,
      markdown: `${served.markdown}- Prefers UTC timestamps\n`,
    };
    const prep2 = await composeActivationFeatures({
      view: makeTestActivationView(),
      features,
    }).prepare({
      signal: new AbortController().signal,
      instructionTier: "compact",
      newSession: false,
    });
    expect(prep2.developerInstructions).toEqual(prep1.developerInstructions);

    // Turn 3 receives delta <user-memory-update version="2"> once.
    const turn3 = context.prepareInput({
      ...makeTestMessage("Next task"),
      messageId: "m-3",
    }).rawMessage;
    expect(turn3).toContain('<user-memory-update version="2">');
    expect(turn3).toContain("Prefers UTC timestamps");
    context.onRunTerminal({ runId: "r-2", terminal: { type: "succeeded" } });

    // Turn 4 with unchanged v2 injects 0 extra bytes.
    expect(
      context.prepareInput({
        ...makeTestMessage("All good"),
        messageId: "m-4",
      }).rawMessage,
    ).toBe("All good");

    // Static prefix marker cleanly separates static rules from per-room/per-agent data.
    const metaInstructions = assembleExecutionContextDeveloperInstructions({
      agentName: "AnotherMe",
      agentActorId: "actor:am",
      agentType: "anotherme",
      sponsor,
      representedHuman: sponsor,
      contextKind: "meta",
      roomId: "room-secret-id",
      roomKind: "direct",
      connectedApps: true,
      connectedAppKeys: ["gmail"],
      connectableAppKeys: ["gmail", "linear"],
      instructionTier: "compact",
    });
    expect(metaInstructions.static).not.toContain("room-secret-id");
    expect(metaInstructions.static).not.toContain("actor:am");
    expect(metaInstructions.static).not.toContain(STATIC_PREFIX_END_MARKER);
    expect(metaInstructions.dynamic).toContain("room-secret-id");
    expect(metaInstructions.dynamic).toContain("actor:am");
  });

  it("relaxes OWN_BROWSER to delegate heavy browser work to AlterEgo with zero net prompt bloat", () => {
    const bundle = renderStaticPrefixBundle({
      connectedApps: true,
      permissionReview: true,
    });

    for (const tier of ["full", "compact"] as const) {
      const prefix = bundle.prefixes.meta[tier];
      expect(prefix).not.toContain("humanlike-browse");
      expect(prefix).toContain("quick one-step checks inline");
      expect(prefix).toContain("multi-step browsing, scraping, form flows");
      expect(prefix).toContain("teamhub task create");
    }

    const minimal = bundle.prefixes.meta.minimal;
    expect(minimal).not.toContain("Run humanlike-browse directly here.");
    expect(minimal).toContain("multi-step browsing/scraping/forms");
    expect(minimal).toContain("1-step browser checks inline");

    // Keep compact prefix tightly bounded (Phase 1A baseline 14,038 chars plus
    // ~320 chars for the Automation/Webhook/Look-Around decision tree).
    const compactBrowserLine = bundle.prefixes.meta.compact
      .split("\n")
      .find((line) => line.startsWith("- Browser work:"));
    expect(compactBrowserLine).toBeDefined();
    expect(compactBrowserLine!.length).toBeLessThanOrEqual(189);
    const compactAutomationLine = bundle.prefixes.meta.compact
      .split("\n")
      .find((line) => line.startsWith("- Automations ("));
    expect(compactAutomationLine).toBeDefined();
    expect(compactAutomationLine!.length).toBeLessThanOrEqual(700);
    expect(bundle.prefixes.meta.compact.length).toBeLessThan(14_400);
    expect(bundle.prefixes.meta.minimal.length).toBeLessThan(
      bundle.prefixes.meta.compact.length,
    );
  });

  it("promotes teamhub automation with autonomous creation decision guidance across all tiers", () => {
    const bundle = renderStaticPrefixBundle({
      connectedApps: true,
      permissionReview: true,
    });

    for (const tier of ["full", "compact"] as const) {
      const prefix = bundle.prefixes.meta[tier];
      expect(prefix, tier).not.toContain("delete it and create a new one");
      expect(prefix, tier).toContain("teamhub automation");
      expect(prefix, tier).toContain("routine");
      expect(prefix, tier).toContain("trigger-options");
      expect(prefix, tier).toContain("update <id>");
      expect(prefix, tier).toContain("watch-pr");
      expect(prefix, tier).toContain("watch-pr stop");
      expect(prefix, tier).toContain("LingerX UI");
      expect(prefix, tier).toContain("--in 30m");
      expect(prefix, tier).toContain("--at <RFC3339>");
      expect(prefix, tier).toContain("--cron");
      expect(prefix, tier).toContain("--precheck");
      expect(prefix, tier).toContain("--model");
      expect(prefix, tier).toContain(
        "--wait-source github|linear|webhook|channel",
      );
      expect(prefix, tier).toContain("--quiet");
      expect(prefix, tier).toContain("--fail-loud");
      expect(prefix, tier).toContain("report-source-failure");
      expect(prefix, tier).not.toContain("quota_reset");
    }

    expect(bundle.prefixes.meta.full).toContain(
      'teamhub automation create --name "<name>" --content "<text>" --in 30m',
    );
    expect(bundle.prefixes.meta.full).toContain("teamhub webhook create");
    expect(bundle.prefixes.meta.full).toContain("teamhub webhook check");
    expect(bundle.prefixes.meta.full).toContain(
      'teamhub agent look-around set --focus "<text>"',
    );
    expect(bundle.prefixes.meta.full).toContain(
      "teamhub agent look-around get",
    );
    expect(bundle.prefixes.meta.full).toContain(
      "teamhub agent look-around run",
    );
    expect(bundle.prefixes.meta.compact).toContain(
      "webhook create|list|deliveries|check",
    );
    expect(bundle.prefixes.meta.compact).toContain(
      "agent look-around get|set|run",
    );

    const minimal = bundle.prefixes.meta.minimal;
    expect(minimal).not.toContain("delete it and create a new one");
    expect(minimal).not.toContain("quota_reset");
    expect(minimal).toContain("automation (routine), webhook");
    expect(minimal).toContain('teamhub capabilities search "<query>"');
    expect(minimal).toContain(
      "automation create/update (--on), trigger-options",
    );
    expect(minimal).not.toContain("/--on");
    expect(minimal).toContain("webhook check");
  });
});
