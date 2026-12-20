#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for cloud/proxy unlimited passthrough
// and protected local Pi concurrency boundaries in ModelQueue.
//
// Locks five surfaces against silent regressions (including upstream merges):
//   1. Cloud and proxy endpoints (Codex, Claude, Antigravity, BYOK, Cursor,
//      OpenCode, Magpie link="api") classify as passthrough and admit with
//      zero queueing, zero overload throttling, and zero bot-cap blocking.
//   2. Protected local Pi endpoints keep concurrency limits, release Bot
//      accounting on performSuspend(), and unify waiterCap across admission,
//      yield, and health projection.
//   3. RunnerGateway passes both modelQueueConcurrency and runtimeType into
//      endpointConcurrency().
//   4. Host memory pressure staggering defaults to off across Go, Desktop,
//      and Web, and host-admission always exempts cloud/proxy runtimes.
//   5. Frontend live-run stepper defaults to 3 stages without a permanent
//      Queued step, and Local AI Topology separates passthrough vs local Pi.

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
  hostAdmission:
    "apps/node-services/src/agent/runner-gateway/host-admission.ts",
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
  daemonPolicy: "apps/computer/local-daemon/internal/resourcemanager/policy.go",
  daemonPressure:
    "apps/computer/local-daemon/internal/daemon/memory_pressure.go",
  desktopWire: "apps/desktop/src/main/resource-manager-wire.ts",
  webPolicyClient:
    "apps/web/src/features/resource-manager/resource-manager-client.ts",
  webCapsule: "apps/web/src/features/rooms/chat/live-run-capsule.tsx",
  webTopology: "apps/web/src/features/local-models/local-ai-topology-panel.tsx",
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
        `${relativePath} is required by the cloud-passthrough / local-Pi ModelQueue boundary.`,
      );
    }
  }

  const config = source("queueConfig");
  const validateConcurrency = fn(
    "queueConfig",
    "validateModelQueueConcurrency",
  );
  const parseConcurrency = fn("queueConfig", "parseModelQueueConcurrency");
  if (
    !/PASSTHROUGH_MODEL_QUEUE_CONCURRENCY:\s*ConcurrencyRange\s*=\s*\{[\s\S]*?passthrough:\s*true/.test(
      config,
    ) ||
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
      "config:passthrough-and-positive-integer-compat",
      `${FILES.queueConfig} must export PASSTHROUGH_MODEL_QUEUE_CONCURRENCY and keep positive-safe-integer validation for local Pi overrides.`,
    );
  }

  const agentConfig = source("agentConfig");
  const agentMain = source("agentMain");
  const gatewayContext = source("gatewayContext");
  const gateway = source("gateway");
  if (
    !/modelQueueConcurrency:\s*parseModelQueueConcurrency\(\s*environment\.LINGER_AGENT_MODEL_QUEUE_CONCURRENCY\s*,?\s*\)/.test(
      agentConfig,
    ) ||
    !/modelQueueConcurrency:\s*config\.modelQueueConcurrency/.test(agentMain) ||
    !hasAll(gatewayContext, [
      /options\.modelQueueConcurrency\s*===\s*undefined/,
      /validateModelQueueConcurrency\(options\.modelQueueConcurrency\)/,
    ]) ||
    !/endpointConcurrency\([\s\S]*?context\.modelQueueConcurrency,\s*endpoint\.runtimeType,?\s*\)/.test(
      gateway,
    )
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "gateway:runtime-type-and-concurrency-wiring",
      `${FILES.gateway} must pass both context.modelQueueConcurrency and endpoint.runtimeType into endpointConcurrency().`,
    );
  }

  const classifyLocal = fn("queueHelpers", "isLocalProtectedPiEndpoint");
  const endpointConcurrency = fn("queueHelpers", "endpointConcurrency");
  if (
    !hasAll(classifyLocal, [
      /runtimeType\s*!==\s*undefined\s*&&\s*runtimeType\s*!==\s*["']pi["']/,
      /models\?\.length\s*&&\s*models\.every\(\(\{\s*link\s*\}\)\s*=>\s*link\s*===\s*["']subscription["']\)/,
      /targetIsByok\s*\|\|\s*\(!targetIsLocal\s*&&\s*defaultModel\s*&&\s*isByokModelId\(defaultModel\.id\)\)/,
    ]) ||
    !hasAll(endpointConcurrency, [
      /!isLocalProtectedPiEndpoint\(\s*runtimeType,\s*models,\s*localModels,\s*targetModel,?\s*\)/,
      /return\s+PASSTHROUGH_MODEL_QUEUE_CONCURRENCY/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:cloud-proxy-passthrough-classification",
      `${FILES.queueHelpers} must classify all non-Pi, BYOK, and subscription endpoints as PASSTHROUGH_MODEL_QUEUE_CONCURRENCY while reserving concurrency limits for local Pi.`,
    );
  }

  const observe = fn("queue", "observe");
  const acquire = fn("queue", "acquire");
  const acquirePassthrough = fn("queue", "#acquirePassthrough");
  const next = fn("queue", "#next");
  const admit = fn("queue", "#admitWaiter");
  const lease = fn("queue", "#lease");
  const botAtCapacity = fn("queue", "#botAtCapacity");
  const releaseBotLease = fn("queue", "#releaseBotLease");
  if (
    !/if\s*\(limit\.range\.passthrough\)\s*return;/.test(observe) ||
    !/if\s*\(limit\.range\.passthrough\)\s*\{[\s\S]*?return\s+this\.#acquirePassthrough\(/.test(
      acquire,
    ) ||
    !hasAll(acquirePassthrough, [
      /queuedMs:\s*0/,
      /return\s+Promise\.resolve\(\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:passthrough-zero-wait-execution",
      `${FILES.queue} must short-circuit passthrough endpoints in observe() and acquire() with queuedMs: 0 and immediate resume().`,
    );
  }
  if (
    (next.match(/this\.#botAtCapacity\(waiter\)/g) ?? []).length < 2 ||
    (next.match(/probeCap\s*\?\?\s*waiterCap\(limit,\s*waiter\)/g) ?? [])
      .length < 2 ||
    /this\.botDesiredConcurrency\s*!==\s*undefined\s*\?\s*limit\.value/.test(
      next,
    ) ||
    !hasAll(botAtCapacity, [
      /if\s*\(!waiter\.botId\s*\|\|\s*this\.botDesiredConcurrency\s*===\s*undefined\)/,
      /active\s*>=\s*this\.botDesiredConcurrency/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:local-pi-consistent-caps",
      `${FILES.queue} must use unified waiterCap(limit, waiter) and clean Bot capacity checks on protected local Pi lanes.`,
    );
  }
  if (
    !hasAll(admit, [
      /if\s*\(next\.botId\)/,
      /this\.#botActive\.set\(/,
      /\(this\.#botActive\.get\(next\.botId\)\s*\?\?\s*0\)\s*\+\s*1/,
    ]) ||
    (lease.match(/this\.#releaseBotLease\(work\.botId\)/g) ?? []).length < 2 ||
    !/let\s+botLeaseHeld\s*=\s*Boolean\(work\.botId\)/.test(lease) ||
    !hasAll(releaseBotLease, [
      /const\s+active\s*=\s*\(this\.#botActive\.get\(botId\)\s*\?\?\s*1\)\s*-\s*1/,
      /if\s*\(active\s*>\s*0\)\s*this\.#botActive\.set\(botId,\s*active\)/,
      /else\s*this\.#botActive\.delete\(botId\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "queue:local-pi-suspend-releases-bot-lease",
      `${FILES.queue} must release Bot lease accounting on performSuspend() and finish() without leaking or double-decrementing.`,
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
      "Model invocation, Run operation, and session compaction acquisitions must all carry their owning Bot identity into ModelQueue.",
    );
  }

  const canAdmit = fn("hostAdmission", "canAdmit");
  const shouldDefer = fn("hostAdmission", "shouldDeferForHostPressure");
  const daemonPolicy = source("daemonPolicy");
  const daemonPressure = source("daemonPressure");
  const desktopWire = source("desktopWire");
  const webPolicyClient = source("webPolicyClient");
  if (
    !hasAll(canAdmit, [
      /work\.passthrough\s*===\s*true/,
      /work\.runtimeType\s*!==\s*undefined\s*&&\s*work\.runtimeType\s*!==\s*["']pi["']/,
      /return\s*\{\s*allowed:\s*true\s*\}/,
    ]) ||
    !/if\s*\(!gate\s*\|\|\s*endpoint\.runtimeType\s*!==\s*["']pi["']\)\s*return\s*false;/.test(
      shouldDefer,
    ) ||
    !/PressureStaggerEnabled:\s*false/.test(daemonPolicy) ||
    !/StaggerEnabled:\s*false/.test(daemonPressure) ||
    !/raw\.pressure_stagger_enabled\s*\?\?\s*false/.test(desktopWire) ||
    !/pressureStaggerEnabled:\s*false/.test(webPolicyClient)
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "host-admission:cloud-exempt-and-stagger-default-off",
      "Host memory pressure staggering must default to false across Go, Desktop, and Web and never defer cloud/proxy runtimes.",
    );
  }

  const healthBuilder = fn("queueHealth", "buildModelQueueHealth");
  const summary = fn("queueHealth", "buildModelQueueHealthSummary");
  if (
    !hasAll(healthBuilder, [
      /const\s+passthrough\s*=\s*Boolean\(limit\.range\.passthrough\)/,
      /admissionLimit\(/,
    ]) ||
    !hasAll(summary, [
      /const\s+mode\s*=\s*passthrough\s*\?\s*\(["']passthrough["']\s+as\s+const\)\s*:\s*\(["']protected["']\s+as\s+const\)/,
      /lanes\.slice\(0,\s*128\)/,
      /waiting_items:\s*passthrough\s*\?\s*\[\]\s*:\s*\(state\?\.waiting\s*\?\?\s*\[\]\)/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "health:passthrough-mode-projection-and-bounded-controls",
      `${FILES.queueHealth} must emit explicit passthrough/protected mode, zero waiting for passthrough lanes, and admissionLimit-aligned local Pi caps.`,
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
        `${FILES.gateway} ${method} must reject unsupported runtimes and resolve the same queue lane before acting.`,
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
      `${FILES.routes} queue health/control routes must bound and sanitize endpoint identifiers and cancellation keys.`,
    );
  }

  const webCapsule = source("webCapsule");
  const webTopology = source("webTopology");
  if (
    !/showLocalWaitStage\s*\?\s*\[\{\s*id:\s*0\s+as\s+const,\s*label:\s*t\(m\.phaseQueued\)\s*\}\]\s*:\s*\[\]/.test(
      webCapsule,
    ) ||
    !hasAll(webTopology, [
      /passthroughLanes/,
      /protectedLocalLanes/,
      /topology-passthrough-summary/,
    ])
  ) {
    addGap(
      observedGaps,
      gapMessages,
      "web:three-stage-stepper-and-topology-separation",
      "Web UI must default the live-run stepper to 3 stages without a permanent Queued step and separate cloud/proxy passthrough from local Pi protection in Topology.",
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
      `Cloud passthrough / local Pi ModelQueue invariant must remain locked: ${gap}.`,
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
