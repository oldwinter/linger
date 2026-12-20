#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for the visible/configurable ModelQueue
// lane introduced by #1810.  The feature has three safety surfaces that must
// move together: positive-safe-integer configuration, Bot identity accounting
// across every model-call lane, and health/control projections that cannot
// bypass the queue's endpoint/runtime boundaries.

import path from "node:path";
import { fileURLToPath } from "node:url";

import * as desktopCompanionGuard from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readTsMethodBlock,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import {
  loadGuardBaseline,
  loadSourceFiles,
} from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const GUARD_ID = "round49-model-queue-concurrency-ratchet";
const BASELINE_KEY = "round49_model_queue_concurrency_legacy_gaps";
const { readTsFunctionBlock } = desktopCompanionGuard;

const FILES = {
  queueConfig:
    "apps/node-services/src/agent/runner-gateway/model-queue-config.ts",
  queue: "apps/node-services/src/agent/runner-gateway/model-queue.ts",
  queueHelpers:
    "apps/node-services/src/agent/runner-gateway/model-queue-helpers.ts",
  queueHealth:
    "apps/node-services/src/agent/runner-gateway/model-queue-health.ts",
  gateway: "apps/node-services/src/agent/runner-gateway/runner-gateway.ts",
  gatewayContext:
    "apps/node-services/src/agent/runner-gateway/runner-gateway-context.ts",
  invocation:
    "apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts",
  operations:
    "apps/node-services/src/agent/runner-gateway/runner-operations.ts",
  compaction:
    "apps/node-services/src/agent/runner-gateway/runner-session-compaction.ts",
  agentConfig: "apps/node-services/src/agent/config.ts",
  agentMain: "apps/node-services/src/agent/main.ts",
  routes: "apps/node-services/src/hybrid-router/routes.ts",
};

function body(source, name) {
  return (
    readTsFunctionBlock(source, name) ?? readTsMethodBlock(source, name) ?? ""
  );
}

function addGap(observedGaps, gapMessages, gap, message) {
  observedGaps.push(gap);
  gapMessages[gap] = `[${GUARD_ID}] ${message}`;
}

function hasAll(source, patterns) {
  return patterns.every((pattern) => pattern.test(source));
}

export function checkRound49ModelQueueConcurrencyRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = loadGuardBaseline(),
) {
  const observedGaps = [];
  const gapMessages = {};
  const loaded = loadSourceFiles(repoRoot, GUARD_ID, FILES).loaded;
  const source = (key) => loaded[key] ?? "";
  const fn = (key, name) => body(source(key), name);

  for (const [key, relativePath] of Object.entries(FILES)) {
    if (loaded[key] === undefined) {
      addGap(
        observedGaps,
        gapMessages,
        `files:missing:${relativePath}`,
        `${relativePath} is required by the ModelQueue concurrency boundary (#1810).`,
      );
    }
  }

  const config = source("queueConfig");
  const validateConcurrency = fn(
    "queueConfig",
    "validateModelQueueConcurrency",
  );
  const parseConcurrency = fn("queueConfig", "parseModelQueueConcurrency");
  const apiConcurrency = fn("queueConfig", "apiModelQueueConcurrency");
  if (
    !/DEFAULT_MODEL_QUEUE_CONCURRENCY\s*=\s*3\b/.test(config) ||
    !hasAll(validateConcurrency, [
      /Number\.isSafeInteger\(value\)/,
      /value\s*<\s*1/,
      /value\s*>\s*Number\.MAX_SAFE_INTEGER/,
      /throw\s+new\s+TypeError/,
    ]) ||
    !hasAll(parseConcurrency, [
      /value\?\.trim\(\)/,
      /return\s+DEFAULT_MODEL_QUEUE_CONCURRENCY/,
      /validateModelQueueConcurrency\(parsed\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "config:positive-safe-integer-default",
      `${FILES.queueConfig} must keep the default at three and reject every non-positive/non-safe-integer queue override (#1810).`,
    );
  }
  if (
    !hasAll(apiConcurrency, [
      /initial\s*===\s*undefined/,
      /return\s+DEFAULT_API_MODEL_QUEUE_CONCURRENCY/,
      /initial:\s*validateModelQueueConcurrency\(initial\)/,
      /max:\s*validateModelQueueConcurrency\(initial\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "config:api-override-validated",
      `${FILES.queueConfig} API lane overrides must use the same positive-safe-integer validator for both initial and max capacity (#1810).`,
    );
  }

  const agentConfig = source("agentConfig");
  const agentMain = source("agentMain");
  const gatewayContext = source("gatewayContext");
  if (
    !/modelQueueConcurrency:\s*parseModelQueueConcurrency\(\s*environment\.LINGER_AGENT_MODEL_QUEUE_CONCURRENCY\s*,?\s*\)/.test(
      agentConfig,
    ) ||
    !/modelQueueConcurrency:\s*config\.modelQueueConcurrency/.test(agentMain) ||
    !hasAll(gatewayContext, [
      /options\.modelQueueConcurrency\s*===\s*undefined/,
      /validateModelQueueConcurrency\(options\.modelQueueConcurrency\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "config:validated-wiring",
      "The environment override must flow through validation into RunnerGateway without an unvalidated bypass (#1810).",
    );
  }

  const queue = source("queue");
  const next = fn("queue", "#next");
  const admit = fn("queue", "#admitWaiter");
  const lease = fn("queue", "#lease");
  const botAtCapacity = fn("queue", "#botAtCapacity");
  const releaseBotLease = fn("queue", "#releaseBotLease");
  if (
    !/readonly\s+#botActive\s*=\s*new\s+Map<string,\s*number>\(\)/.test(
      queue,
    ) ||
    !/private\s+readonly\s+botDesiredConcurrency\?:\s*number/.test(queue) ||
    (next.match(/this\.#botAtCapacity\(waiter\)/g) ?? []).length < 2 ||
    !hasAll(botAtCapacity, [
      /if\s*\(!waiter\.botId\s*\|\|\s*this\.botDesiredConcurrency\s*===\s*undefined\)/,
      /active\s*-\s*resumedLease\s*>=\s*this\.botDesiredConcurrency/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:bot-capacity-admission",
      `${FILES.queue} must apply the Bot cap on every queue admission path, while allowing a resumed lease to retain its confirmed place (#1810).`,
    );
  }
  if (
    !hasAll(admit, [
      /if\s*\(next\.botId\s*&&\s*next\.resumeLeaseId\s*===\s*undefined\)/,
      /this\.#botActive\.set\(/,
      /\(this\.#botActive\.get\(next\.botId\)\s*\?\?\s*0\)\s*\+\s*1/,
    ]) ||
    !/this\.#releaseBotLease\(work\.botId\)/.test(lease) ||
    !hasAll(releaseBotLease, [
      /const\s+active\s*=\s*\(this\.#botActive\.get\(botId\)\s*\?\?\s*1\)\s*-\s*1/,
      /if\s*\(active\s*>\s*0\)\s*this\.#botActive\.set\(botId,\s*active\)/,
      /else\s*this\.#botActive\.delete\(botId\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:bot-lease-accounting",
      `${FILES.queue} must count only new Bot leases, release exactly once after completion, and delete zero-count entries (#1810).`,
    );
  }
  if (
    !/this\.refreshComputer\(state\.endpoint\.computerId\)/.test(lease) ||
    !/this\.#drain\(state\)/.test(lease)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:bot-capacity-release-wakes-waiters",
      `${FILES.queue} lease completion must drain the lane and re-evaluate other endpoint lanes after Bot capacity is released (#1810).`,
    );
  }

  const endpointConcurrency = fn("queueHelpers", "endpointConcurrency");
  if (
    !hasAll(endpointConcurrency, [
      /models\?\.length\s*&&\s*models\.every\(\(\{\s*link\s*\}\)\s*=>\s*link\s*===\s*["']subscription["']\)/,
      /targetIsByok\s*\|\|\s*\(!targetIsLocal\s*&&\s*defaultModel\s*&&\s*isByokModelId\(defaultModel\.id\)\)/,
      /targetIsLocal\)/,
      /apiModelQueueConcurrency\(apiInitialConcurrency\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:endpoint-classification",
      `${FILES.queueHelpers} endpointConcurrency must preserve separate subscription, BYOK, local-model, and API fallback policies (#1810).`,
    );
  }

  const invocation = source("invocation");
  const operations = source("operations");
  const compaction = source("compaction");
  if (
    !/const\s+queueWork:\s*ModelWork\s*=\s*\{[\s\S]*?botId:\s*request\.agentId/.test(
      invocation,
    ) ||
    !/owners\.queue\(\)\.acquire\([\s\S]*?botId:\s*target\.agentId/.test(
      operations,
    ) ||
    !/owners\.queue\(\)\.acquire\([\s\S]*?botId:\s*target\.agentId/.test(
      compaction,
    )
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:all-model-lanes-bind-bot",
      "Model invocation, Run operation, and session compaction acquisitions must all carry their owning Bot identity into ModelQueue (#1810).",
    );
  }

  const admissionBlock = fn("queueHealth", "buildModelQueueAdmissionBlock");
  const healthBuilder = fn("queueHealth", "buildModelQueueHealth");
  const summary = fn("queueHealth", "buildModelQueueHealthSummary");
  if (
    !hasAll(admissionBlock, [
      /input\.desiredConcurrency\s*!==\s*undefined/,
      /firstWaiter\.botId\s*!==\s*undefined/,
      /botActive\s*>=\s*input\.desiredConcurrency/,
      /firstWaiter\.isResume\s*\?\s*1\s*:\s*0/,
    ]) ||
    !hasAll(healthBuilder, [
      /\.\.\.\(waiter\.botId\s*\?\s*\{\s*botId:\s*waiter\.botId\s*\}\s*:\s*\{\}\)/,
      /desiredConcurrency:\s*options\.desiredConcurrency/,
      /botActive:\s*options\.botActive/,
    ]) ||
    !/lanes\.slice\(0,\s*128\)/.test(summary) ||
    !/waiting_items:\s*state\?\.waiting\s*\?\?\s*\[\]/.test(summary)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "health:bounded-bot-aware-projection",
      `${FILES.queueHealth} must expose Bot-aware admission state while keeping the health lane list bounded and waiting items projected through the safe view (#1810).`,
    );
  }

  for (const method of [
    "pauseModelQueue",
    "resumeModelQueue",
    "cancelQueuedModelCall",
  ]) {
    const methodBody = fn("gateway", method);
    if (
      !/isSupportedLocalRuntimeType\(endpoint\.runtime_type\)/.test(
        methodBody,
      ) ||
      !/resolveQueueEndpoint\(/.test(methodBody)
    ) {
      addGap(
        observedGaps,
        gapMessages,
        `controls:${method}:runtime-and-lane-resolution`,
        `${FILES.gateway} ${method} must reject unsupported runtimes and resolve the same queue lane before acting (#1810).`,
      );
    }
  }

  const routes = source("routes");
  const parseEndpoint = fn("routes", "parseQueueEndpoint");
  if (
    !hasAll(parseEndpoint, [
      /supportedRuntimeTypes\s*=\s*new\s+Set\(/,
      /computerId\.length\s*>\s*MAX_MODEL_ID_LENGTH/,
      /hasAsciiControlChars\(computerId\)/,
      /isDangerousKey\(computerId\)/,
      /!supportedRuntimeTypes\.has\(runtimeType\)/,
      /model\.length\s*>\s*MAX_MODEL_ID_LENGTH/,
      /hasAsciiControlChars\(model\)/,
      /isDangerousKey\(model\)/,
    ]) ||
    !/key\.length\s*>\s*256/.test(routes) ||
    !/hasAsciiControlChars\(key\)/.test(routes)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "controls:bounded-endpoint-and-key-input",
      `${FILES.routes} queue health/control routes must bound and sanitize endpoint identifiers and cancellation keys (#1810).`,
    );
  }

  const allowedLegacyGaps = baseline?.[BASELINE_KEY] ?? [];
  const evaluated = evaluateMonotonicGaps({
    guardId: GUARD_ID,
    baselineKey: BASELINE_KEY,
    observedGaps,
    allowedLegacyGaps,
    violationMessages: gapMessages,
    ratchetReason: (gap) =>
      `ModelQueue concurrency and visibility invariant must remain locked: ${gap}.`,
  });
  return {
    id: GUARD_ID,
    ok: evaluated.violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      gapCount: observedGaps.length,
      observedGaps: [...new Set(observedGaps)].sort(),
      violationCount: evaluated.violations.length,
    },
    violations: evaluated.violations,
    ratchetDownCandidates: evaluated.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound49ModelQueueConcurrencyRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
