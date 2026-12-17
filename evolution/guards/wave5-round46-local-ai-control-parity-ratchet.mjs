#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for Guard 63 (Round 46 cross-stack LocalAiControlAction dispatch parity, #1755):
// - Dynamically extracts every local_ai_control action handled by local-daemon (ExecuteContext ->
//   executeEnterpriseOrP2Action -> executeP2Action) and every action dispatched by TeamHub
//   (dispatchDaemonLocalAiControl, dispatchLocalGatewayControl, daemon.Dispatch).
// - Enforces zero-debt TeamHub -> Daemon handler coverage (every dispatched action must be handled by daemon).
// - Enforces monotonic cross-stack registration parity across:
//   1. contracts/runner-gateway/envelope.schema.json ($defs.LocalAiControlAction.enum)
//   2. apps/node-services/src/agent/runner-gateway/local-computer-management.ts (LocalAiControlActionName)
//   3. apps/node-services/src/agent/executor/http/local-computer-http.ts (VALID_LOCAL_AI_CONTROL_ACTIONS)
//   4. contracts/openapi/components/local-ai-lab.yaml (LocalAiControlRequest.properties.action.enum)
// - Zero-debt lock verifying local-computer-http.ts actively rejects unknown actions with HTTP 400.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG63 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveTsIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round46-local-ai-control-dispatch-parity";
const BASELINE_KEY = "round46_local_ai_control_dispatch_parity_legacy_gaps";

const DAEMON_DIR = path.posix.join(
  "apps/computer/local-daemon/internal",
  "daemon",
);
const TEAMHUB_CALLER_DIRS = [
  path.posix.join("apps/teamhub/internal", "app"),
  path.posix.join("apps/teamhub/internal", "localhealth"),
];
const CONTRACT_FILES = {
  envelopeSchema: path.posix.join(
    "contracts/runner-gateway",
    "envelope.schema.json",
  ),
  generatedGatewayTypes: path.posix.join(
    "contracts/generated/typescript/src/generated/runner-gateway",
    "types.ts",
  ),
  openApiLab: path.posix.join(
    "contracts/openapi/components",
    "local-ai-lab.yaml",
  ),
  gatewayMgmt: path.posix.join(
    "apps/node-services/src/agent/runner-gateway",
    "local-computer-management.ts",
  ),
  httpExecutor: path.posix.join(
    "apps/node-services/src/agent/executor/http",
    "local-computer-http.ts",
  ),
};

function collectGoStringConsts(sources) {
  const consts = new Map();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:string\s*)?=\s*"([^"\n]+)"/g;
  for (const src of sources) {
    for (const match of src.matchAll(re)) {
      consts.set(match[1], match[2]);
    }
  }
  return consts;
}

function splitTopLevelCommas(expr) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let inStr = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (inStr) {
      if (ch === "\\" && inStr !== "`") {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractSwitchActionCases(fnBody, consts, unresolved) {
  const actions = new Set();
  const swMatch = /\bswitch\s+action\s*\{/.exec(fnBody);
  if (!swMatch) return { actions, switchBlock: "" };
  const openIdx = fnBody.indexOf("{", swMatch.index);
  const switchBlock = readBalancedBraces(fnBody, openIdx);
  if (!switchBlock) return { actions, switchBlock: "" };

  const inner = switchBlock.slice(1, -1);
  let depth = 0;
  let inStr = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inStr) {
      if (ch === "\\" && inStr !== "`") {
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
      continue;
    }
    if (depth === 0 && inner.startsWith("case", i)) {
      const prev = i > 0 ? inner[i - 1] : " ";
      const next = inner[i + 4] ?? "";
      if (!/[A-Za-z0-9_]/.test(prev) && /\s/.test(next)) {
        const colonIdx = inner.indexOf(":", i + 4);
        if (colonIdx > i) {
          const rawList = inner.slice(i + 4, colonIdx);
          for (const item of splitTopLevelCommas(rawList)) {
            const lit = /^"([^"]+)"$/.exec(item);
            if (lit) {
              actions.add(lit[1]);
            } else if (consts.has(item)) {
              actions.add(consts.get(item));
            } else if (item) {
              unresolved.push(item);
            }
          }
          i = colonIdx;
        }
      }
    }
  }
  return { actions, switchBlock };
}

function extractDaemonActions(repoRoot, violations) {
  const absDir = path.join(repoRoot, DAEMON_DIR);
  if (!fs.existsSync(absDir)) {
    violations.push(`[${GUARD_ID}] Missing required directory: ${DAEMON_DIR}`);
    return new Set();
  }
  const goFiles = fs
    .readdirSync(absDir)
    .filter(
      (f) =>
        f.startsWith("local_ai_control") &&
        f.endsWith(".go") &&
        !f.endsWith("_test.go"),
    )
    .sort();
  const strippedByName = new Map();
  for (const file of goFiles) {
    const raw = fs.readFileSync(path.join(absDir, file), "utf8");
    strippedByName.set(file, stripGoSourceComments(raw));
  }
  const consts = collectGoStringConsts(strippedByName.values());
  const requiredFns = [
    ["local_ai_control.go", "ExecuteContext"],
    ["local_ai_control_enterprise.go", "executeEnterpriseOrP2Action"],
    ["local_ai_control_p2.go", "executeP2Action"],
  ];
  const allActions = new Set();
  const unresolved = [];
  const switchBlocks = new Map();

  for (const [file, fnName] of requiredFns) {
    const src = strippedByName.get(file);
    if (!src) {
      violations.push(
        `[${GUARD_ID}] Missing required daemon dispatch file: ${DAEMON_DIR}/${file}`,
      );
      continue;
    }
    const body = stripDeadFalseBranches(readGoFnBlock(src, fnName) ?? "");
    if (!body) {
      violations.push(
        `[${GUARD_ID}] Could not locate ${fnName} in ${DAEMON_DIR}/${file}`,
      );
      continue;
    }
    const { actions, switchBlock } = extractSwitchActionCases(
      body,
      consts,
      unresolved,
    );
    switchBlocks.set(fnName, switchBlock);
    for (const action of actions) allActions.add(action);
  }

  if (unresolved.length > 0) {
    violations.push(
      `[${GUARD_ID}] Unresolvable daemon local_ai_control case symbol(s): ${unresolved.join(", ")}`,
    );
  }
  const execSwitch = switchBlocks.get("ExecuteContext") ?? "";
  const entSwitch = switchBlocks.get("executeEnterpriseOrP2Action") ?? "";
  const p2Switch = switchBlocks.get("executeP2Action") ?? "";
  if (
    execSwitch &&
    !/\bdefault\s*:[\s\S]*?\bexecuteEnterpriseOrP2Action\s*\(/.test(execSwitch)
  ) {
    violations.push(
      `[${GUARD_ID}] local_ai_control.go ExecuteContext default branch must delegate to executeEnterpriseOrP2Action.`,
    );
  }
  if (
    entSwitch &&
    !/\bdefault\s*:[\s\S]*?\bexecuteP2Action\s*\(/.test(entSwitch)
  ) {
    violations.push(
      `[${GUARD_ID}] local_ai_control_enterprise.go executeEnterpriseOrP2Action default branch must delegate to executeP2Action.`,
    );
  }
  if (
    p2Switch &&
    !/\bdefault\s*:[\s\S]*?unsupported local_ai_control action/.test(p2Switch)
  ) {
    violations.push(
      `[${GUARD_ID}] local_ai_control_p2.go executeP2Action default branch must remain terminal (update Guard 63 if adding another dispatch layer).`,
    );
  }
  if (allActions.size < 30) {
    violations.push(
      `[${GUARD_ID}] Expected at least 30 daemon local_ai_control actions, parsed only ${allActions.size}.`,
    );
  }
  return allActions;
}

function extractTeamHubDispatchedActions(repoRoot) {
  const actions = new Set();
  const callRe =
    /\b(?:dispatchDaemonLocalAiControl|dispatchLocalGatewayControl|daemon\.Dispatch)\s*\(/g;

  for (const relDir of TEAMHUB_CALLER_DIRS) {
    const absDir = path.join(repoRoot, relDir);
    if (!fs.existsSync(absDir)) continue;
    const goFiles = fs
      .readdirSync(absDir)
      .filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
      .sort();
    const sources = goFiles.map((f) =>
      stripGoSourceComments(fs.readFileSync(path.join(absDir, f), "utf8")),
    );
    const consts = collectGoStringConsts(sources);
    for (const src of sources) {
      for (const match of src.matchAll(callRe)) {
        const lineStart = src.lastIndexOf("\n", match.index) + 1;
        const prefix = src.slice(lineStart, match.index);
        if (/\bfunc\b/.test(prefix)) continue;
        const parenIdx = src.indexOf("(", match.index);
        const callExpr = readBalancedParens(src, parenIdx);
        if (!callExpr) continue;
        const args = splitTopLevelCommas(callExpr.slice(1, -1));
        if (args.length < 3) continue;
        const rawAction = args[2];
        const lit = /^"([^"]+)"$/.exec(rawAction);
        if (lit) actions.add(lit[1]);
        else if (consts.has(rawAction)) actions.add(consts.get(rawAction));
      }
    }
  }
  return actions;
}

function parseEnvelopeActions(raw, violations) {
  try {
    const parsed = JSON.parse(raw);
    const list = parsed?.$defs?.LocalAiControlAction?.enum;
    if (!Array.isArray(list) || list.length === 0) {
      violations.push(
        `[${GUARD_ID}] ${CONTRACT_FILES.envelopeSchema} is missing $defs.LocalAiControlAction.enum.`,
      );
      return new Set();
    }
    return new Set(list.filter((item) => typeof item === "string"));
  } catch (err) {
    violations.push(
      `[${GUARD_ID}] Failed to parse ${CONTRACT_FILES.envelopeSchema}: ${err.message}`,
    );
    return new Set();
  }
}

function parseOpenApiActions(raw, violations) {
  const lines = raw.split(/\r?\n/);
  let inReq = false;
  let inAction = false;
  let inEnum = false;
  let enumIndent = -1;
  const actions = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.search(/\S/);
    if (!inReq) {
      if (/^LocalAiControlRequest:\s*$/.test(trimmed)) inReq = true;
      continue;
    }
    if (indent <= 4 && /^[A-Za-z0-9_]+:\s*$/.test(trimmed)) break;
    if (!inAction) {
      if (/^action:\s*$/.test(trimmed)) inAction = true;
      continue;
    }
    if (!inEnum) {
      if (/^enum:\s*$/.test(trimmed)) {
        inEnum = true;
        enumIndent = indent;
      }
      continue;
    }
    if (indent <= enumIndent) break;
    const item = /^-\s+([a-z0-9_]+)\s*$/.exec(trimmed);
    if (item) actions.add(item[1]);
  }
  if (actions.size === 0) {
    violations.push(
      `[${GUARD_ID}] Could not parse LocalAiControlRequest.properties.action.enum in ${CONTRACT_FILES.openApiLab}.`,
    );
  }
  return actions;
}

function parseGatewayTypeActions(raw, generatedTypesRaw, violations) {
  const stripped = stripCStyleComments(raw);
  const match =
    /\bexport\s+type\s+LocalAiControlActionName\s*=([\s\S]*?);/.exec(stripped);
  if (!match) {
    violations.push(
      `[${GUARD_ID}] Missing export type LocalAiControlActionName in ${CONTRACT_FILES.gatewayMgmt}.`,
    );
    return new Set();
  }
  const rhs = match[1].trim();
  const actions = new Set();
  if (/^LocalAiControlAction$/.test(rhs)) {
    const imported =
      /\bimport\s+type\s*\{[^}]*\bLocalAiControlAction\b[^}]*\}\s*from\s*["']@linger\/wire-contracts\/runner-gateway(?:\/types)?["']/.test(
        stripped,
      );
    if (!imported) {
      violations.push(
        `[${GUARD_ID}] ${CONTRACT_FILES.gatewayMgmt} aliases LocalAiControlActionName = LocalAiControlAction without importing LocalAiControlAction from @linger/wire-contracts/runner-gateway.`,
      );
      return actions;
    }
    const genStripped = stripCStyleComments(generatedTypesRaw);
    const genMatch =
      /\bexport\s+type\s+LocalAiControlAction\s*=([\s\S]*?);/.exec(genStripped);
    if (!genMatch) {
      violations.push(
        `[${GUARD_ID}] Missing export type LocalAiControlAction in ${CONTRACT_FILES.generatedGatewayTypes}.`,
      );
      return actions;
    }
    for (const m of genMatch[1].matchAll(/"([a-z0-9_]+)"/g)) {
      actions.add(m[1]);
    }
  } else {
    for (const m of rhs.matchAll(/"([a-z0-9_]+)"/g)) {
      actions.add(m[1]);
    }
  }
  if (actions.size === 0) {
    violations.push(
      `[${GUARD_ID}] Empty LocalAiControlActionName union in ${CONTRACT_FILES.gatewayMgmt}.`,
    );
  }
  return actions;
}

function parseHttpAllowlistAndVerifyGate(raw, violations) {
  const stripped = stripDeadFalseBranches(stripCStyleComments(raw));
  const decl =
    /\bconst\s+VALID_LOCAL_AI_CONTROL_ACTIONS\b[^=]*=\s*new\s+Set\b/.exec(
      stripped,
    );
  if (!decl) {
    violations.push(
      `[${GUARD_ID}] Missing VALID_LOCAL_AI_CONTROL_ACTIONS in ${CONTRACT_FILES.httpExecutor}.`,
    );
    return new Set();
  }
  const parenIdx = stripped.indexOf("(", decl.index);
  const argsBlock = parenIdx >= 0 ? readBalancedParens(stripped, parenIdx) : "";
  const actions = new Set();
  const objKeysMatch =
    /\bObject\.keys\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(argsBlock ?? "");
  if (objKeysMatch) {
    const regName = objKeysMatch[1];
    const regMatch = new RegExp(`\\bconst\\s+${regName}\\s*=\\s*\\{`).exec(
      stripped,
    );
    if (!regMatch) {
      violations.push(
        `[${GUARD_ID}] Could not locate ${regName} registry referenced by VALID_LOCAL_AI_CONTROL_ACTIONS in ${CONTRACT_FILES.httpExecutor}.`,
      );
    } else {
      const openIdx = stripped.indexOf("{", regMatch.index);
      const regBlock = readBalancedBraces(stripped, openIdx) ?? "";
      const afterReg = stripped.slice(
        openIdx + regBlock.length,
        openIdx + regBlock.length + 120,
      );
      if (
        !/^\s*as\s+const\s+satisfies\s+Record<\s*LocalAiControlActionName\s*,\s*true\s*>/.test(
          afterReg,
        )
      ) {
        violations.push(
          `[${GUARD_ID}] ${CONTRACT_FILES.httpExecutor} ${regName} must retain "as const satisfies Record<LocalAiControlActionName, true>" compile-time exhaustiveness lock.`,
        );
      }
      for (const m of regBlock.matchAll(/\b([a-z0-9_]+)\s*:\s*true\b/g)) {
        actions.add(m[1]);
      }
    }
  } else {
    for (const m of (argsBlock ?? "").matchAll(/"([a-z0-9_]+)"/g)) {
      actions.add(m[1]);
    }
  }
  if (actions.size === 0) {
    violations.push(
      `[${GUARD_ID}] Empty VALID_LOCAL_AI_CONTROL_ACTIONS set in ${CONTRACT_FILES.httpExecutor}.`,
    );
  }

  const predFn = stripDeadFalseBranches(
    extractTsFnG63(stripped, "isLocalAiControlAction") ?? "",
  );
  const predRet = /\breturn\s+([\s\S]*?);/.exec(predFn)?.[1] ?? "";
  const predHasNoOr = splitTopLevelOp(predRet, "||").length === 1;
  const predChecksSet =
    /\btypeof\s+value\s*===\s*"string"/.test(predRet) &&
    /\bVALID_LOCAL_AI_CONTROL_ACTIONS\.has\s*\(\s*value\b/.test(predRet);

  const execMatch = /\bexecuteLocalComputerAiControl\s*:\s*async\s*\(/.exec(
    stripped,
  );
  const execBrace = execMatch ? stripped.indexOf("{", execMatch.index) : -1;
  const execBody =
    execBrace >= 0
      ? stripDeadFalseBranches(readBalancedBraces(stripped, execBrace) ?? "")
      : "";
  const execRejectsInvalid = hasLiveTsIf(
    execBody,
    (c) =>
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /!\s*isLocalAiControlAction\s*\(/.test(d),
      ),
    (b) =>
      /\bthrow\s+new\s+LocalComputerHttpError\s*\(\s*400\b/.test(b) &&
      /"LOCAL_AI_CONTROL_INVALID"/.test(b),
  );
  if (!predHasNoOr || !predChecksSet || !execRejectsInvalid) {
    violations.push(
      `[${GUARD_ID}] ${CONTRACT_FILES.httpExecutor} must keep isLocalAiControlAction backed by VALID_LOCAL_AI_CONTROL_ACTIONS and reject invalid actions with HTTP 400 LOCAL_AI_CONTROL_INVALID.`,
    );
  }
  return actions;
}

export function checkRound46LocalAiControlDispatchParity(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const violations = [];
  const daemonActions = extractDaemonActions(repoRoot, violations);
  const teamhubActions = extractTeamHubDispatchedActions(repoRoot);

  const loaded = {};
  for (const [key, rel] of Object.entries(CONTRACT_FILES)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      violations.push(`[${GUARD_ID}] Missing required file: ${rel}`);
    } else {
      loaded[key] = fs.readFileSync(abs, "utf8");
    }
  }

  let envelopeActions = new Set();
  let openApiActions = new Set();
  let gatewayTypeActions = new Set();
  let httpActions = new Set();
  const observedGaps = [];
  const gapMessages = {};

  if (violations.length === 0) {
    envelopeActions = parseEnvelopeActions(loaded.envelopeSchema, violations);
    openApiActions = parseOpenApiActions(loaded.openApiLab, violations);
    gatewayTypeActions = parseGatewayTypeActions(
      loaded.gatewayMgmt,
      loaded.generatedGatewayTypes,
      violations,
    );
    httpActions = parseHttpAllowlistAndVerifyGate(
      loaded.httpExecutor,
      violations,
    );

    // Zero-debt invariant: every TeamHub-dispatched action must be implemented in local-daemon.
    for (const action of [...teamhubActions].sort()) {
      if (!daemonActions.has(action)) {
        violations.push(
          `[${GUARD_ID}] TeamHub dispatches local_ai_control action "${action}" which has no handler in local-daemon ExecuteContext chain.`,
        );
      }
    }

    const requiredActions = [
      ...new Set([...daemonActions, ...teamhubActions]),
    ].sort();
    const layers = [
      [
        "envelope-schema-missing",
        envelopeActions,
        `${CONTRACT_FILES.envelopeSchema} ($defs.LocalAiControlAction.enum)`,
      ],
      [
        "gateway-type-missing",
        gatewayTypeActions,
        `${CONTRACT_FILES.gatewayMgmt} (LocalAiControlActionName)`,
      ],
      [
        "http-allowlist-missing",
        httpActions,
        `${CONTRACT_FILES.httpExecutor} (VALID_LOCAL_AI_CONTROL_ACTIONS)`,
      ],
      [
        "openapi-schema-missing",
        openApiActions,
        `${CONTRACT_FILES.openApiLab} (LocalAiControlRequest.properties.action.enum)`,
      ],
    ];
    for (const action of requiredActions) {
      for (const [prefix, set, label] of layers) {
        if (!set.has(action)) {
          const gapId = `${prefix}:${action}`;
          observedGaps.push(gapId);
          gapMessages[gapId] =
            `[${GUARD_ID}] Action "${action}" is handled/dispatched but missing from ${label} (#1755).`;
        }
      }
    }
  }

  const { violations: monoViolations, ratchetDownCandidates } =
    evaluateMonotonicGaps({
      guardId: GUARD_ID,
      baselineKey: BASELINE_KEY,
      observedGaps: observedGaps.sort(),
      allowedLegacyGaps: resolvedBaseline[BASELINE_KEY] ?? [],
      violationMessages: gapMessages,
      ratchetReason: (gap) =>
        `LocalAiControlAction parity gap "${gap}" is now registered; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1755).`,
    });

  const allViolations = [...violations, ...monoViolations];
  return {
    id: GUARD_ID,
    ok: allViolations.length === 0,
    measured: {
      daemonActionCount: daemonActions.size,
      teamhubActionCount: teamhubActions.size,
      envelopeActionCount: envelopeActions.size,
      gatewayTypeActionCount: gatewayTypeActions.size,
      httpAllowlistActionCount: httpActions.size,
      openApiActionCount: openApiActions.size,
      gapCount: observedGaps.length,
      gaps: observedGaps.sort(),
    },
    violations: allViolations,
    ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound46LocalAiControlDispatchParity();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
