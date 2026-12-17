#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for Guard 64 (Round 46 Chaos QA P1 #1747 + #1748):
// 1. Repo-wide OpenAI/Codex Strict JSON Schema required-completeness (#1747):
//    - Dynamically scans every Go structured-output file calling .Structured( in apps/teamhub/internal/**
//      (plus personalprofile/document.go) and every TS structured-output schema file in apps/node-services/src/**.
//    - Verifies every strict object schema (additionalProperties: false with properties) lists ALL
//      property keys in required (parsing raw JSON, TS object literals, dynamic strictObject helpers,
//      and Go map[string]any schemas, including diagnoser.go crewOperationSchemaVariants makeVariant payloads).
//    - Locks all 17 already-compliant schema files at zero debt; tracks the 4 active #1747 schema files monotonically.
// 2. Proactive write endpoints rejectJSONNUL completeness (#1748):
//    - Verifies every POST/PUT/PATCH /api/agent/v1/proactive/* route in routes_agent_api.go and
//      PATCH /v0/tenants/:tenantId/me/proactive-rules/:ruleId in routes_public.go wires a.rejectJSONNUL(...).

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
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
  readBalancedParens,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";

const GUARD_ID = "round46-strict-schema-and-proactive-nul";
const BASELINE_KEY = "round46_strict_schema_and_proactive_nul_legacy_gaps";

const TS_INFRA_SKIP = new Set([
  "apps/node-services/src/runtime-model-call.ts",
  "apps/node-services/src/agent/runner-gateway/runner-model-invocation.ts",
  "apps/node-services/src/agent/executor/http/model-call-http.ts",
  "apps/node-services/src/memory/llm.ts",
]);

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkFiles(abs, predicate, out);
    } else if (predicate(abs)) {
      out.push(abs);
    }
  }
  return out;
}

function readBalancedBracket(source, openIdx, openCh, closeCh) {
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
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
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return source.slice(openIdx, i + 1);
    }
  }
  return null;
}

function splitTopLevelItems(inner, sep = ",") {
  const parts = [];
  let start = 0;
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
    if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if (ch === sep && depth === 0) {
      const piece = inner.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function splitKeyValue(entry) {
  let depth = 0;
  let inStr = null;
  for (let i = 0; i < entry.length; i += 1) {
    const ch = entry[i];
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
    if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if (ch === ":" && depth === 0) {
      return [entry.slice(0, i).trim(), entry.slice(i + 1).trim()];
    }
  }
  return [entry.trim(), null];
}

function unquoteKey(raw) {
  const m = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][A-Za-z0-9_$]*))$/.exec(
    raw.trim(),
  );
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

function parseObjectEntries(braceBlock) {
  const entries = new Map();
  if (!braceBlock || !braceBlock.startsWith("{") || !braceBlock.endsWith("}")) {
    return entries;
  }
  for (const item of splitTopLevelItems(braceBlock.slice(1, -1), ",")) {
    if (item.startsWith("...")) continue;
    const [rawKey, rawVal] = splitKeyValue(item);
    const key = unquoteKey(rawKey);
    if (!key) continue;
    entries.set(key, rawVal ?? key);
  }
  return entries;
}

function parseStringArrayLiteral(raw) {
  const trimmed = (raw ?? "").trim();
  let inner = null;
  if (/^\[\]string\s*\{/.test(trimmed)) {
    const block = readBalancedBraces(trimmed, trimmed.indexOf("{"));
    inner = block ? block.slice(1, -1) : null;
  } else if (trimmed.startsWith("[")) {
    const block = readBalancedBracket(trimmed, 0, "[", "]");
    inner = block ? block.slice(1, -1) : null;
  }
  if (inner === null) return null;
  const values = [];
  for (const item of splitTopLevelItems(inner, ",")) {
    const m = /^(?:"([^"]+)"|'([^']+)')$/.exec(item);
    if (m) values.push(m[1] ?? m[2]);
  }
  return values;
}

function recordGap(rel, schemaPath, missingKey, observedGaps, gapMessages) {
  const gapId = `strict-schema:${rel}:${schemaPath}:missing-required:${missingKey}`;
  if (gapMessages[gapId]) return;
  observedGaps.push(gapId);
  gapMessages[gapId] =
    `[${GUARD_ID}] ${rel} strict JSON schema (${schemaPath}) sets additionalProperties: false but omits property "${missingKey}" from required (#1747).`;
}

function auditParsedJsonSchema(rel, node, nodePath, observedGaps, gapMessages) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((child, idx) =>
      auditParsedJsonSchema(
        rel,
        child,
        `${nodePath}[${idx}]`,
        observedGaps,
        gapMessages,
      ),
    );
    return;
  }
  if (
    node.additionalProperties === false &&
    node.properties &&
    typeof node.properties === "object" &&
    !Array.isArray(node.properties)
  ) {
    const reqSet = new Set(
      Array.isArray(node.required)
        ? node.required.filter((x) => typeof x === "string")
        : [],
    );
    for (const propKey of Object.keys(node.properties).sort()) {
      if (!reqSet.has(propKey)) {
        recordGap(rel, nodePath, propKey, observedGaps, gapMessages);
      }
    }
  }
  if (node.properties && typeof node.properties === "object") {
    for (const [k, v] of Object.entries(node.properties)) {
      auditParsedJsonSchema(
        rel,
        v,
        `${nodePath}.${k}`,
        observedGaps,
        gapMessages,
      );
    }
  }
  if (node.items) {
    auditParsedJsonSchema(
      rel,
      node.items,
      `${nodePath}.items`,
      observedGaps,
      gapMessages,
    );
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(node[key])) {
      auditParsedJsonSchema(
        rel,
        node[key],
        `${nodePath}.${key}`,
        observedGaps,
        gapMessages,
      );
    }
  }
}

function findEnclosingBraceStart(src, pos) {
  let depth = 0;
  for (let i = pos; i >= 0; i -= 1) {
    const ch = src[i];
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

function selectOutermostBlocks(candidates) {
  const dedup = new Map();
  for (const c of candidates) {
    dedup.set(c.start, c);
  }
  const sorted = [...dedup.values()].sort(
    (a, b) => a.start - b.start || b.end - a.end,
  );
  const selected = [];
  for (const cand of sorted) {
    if (
      selected.some(
        (outer) => cand.start >= outer.start && cand.end <= outer.end,
      )
    ) {
      continue;
    }
    selected.push(cand);
  }
  return selected;
}

function nearestTsSymbolBefore(src, idx) {
  const prefix = src.slice(Math.max(0, idx - 2500), idx);
  const matches = [
    ...prefix.matchAll(
      /\b(?:export\s+)?(?:const|function)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
    ),
  ];
  return matches.length > 0 ? matches[matches.length - 1][1] : "schema";
}

function nearestGoSymbolBefore(src, idx) {
  const prefix = src.slice(Math.max(0, idx - 4000), idx);
  const fnMatches = [
    ...prefix.matchAll(
      /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g,
    ),
  ];
  if (fnMatches.length > 0) return fnMatches[fnMatches.length - 1][1];
  const varMatches = [
    ...prefix.matchAll(/\b(?:var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g),
  ];
  return varMatches.length > 0
    ? varMatches[varMatches.length - 1][1]
    : "schema";
}

function auditTsSchemaObject(
  rel,
  braceBlock,
  nodePath,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  const entries = parseObjectEntries(braceBlock);
  const addl = entries.get("additionalProperties");
  const propsVal = entries.get("properties");
  const reqVal = entries.get("required");

  if (addl === "false" && propsVal) {
    if (propsVal === "properties") {
      if (!/^Object\.keys\s*\(\s*properties\s*\)$/.test(reqVal ?? "")) {
        hardViolations.push(
          `[${GUARD_ID}] ${rel} (${nodePath}) strict object helper must keep required: Object.keys(properties).`,
        );
      }
    } else if (
      reqVal === "fields" &&
      /^Object\.fromEntries\s*\(\s*fields\.map/.test(propsVal)
    ) {
      // stringObject(...fields) builds both properties and required from fields
    } else if (propsVal.startsWith("{")) {
      const propBlock = readBalancedBraces(propsVal, 0);
      if (propBlock) {
        const propEntries = parseObjectEntries(propBlock);
        const reqList = reqVal ? parseStringArrayLiteral(reqVal) : [];
        if (reqList === null) {
          hardViolations.push(
            `[${GUARD_ID}] ${rel} (${nodePath}) sets additionalProperties: false without a parseable required array.`,
          );
        } else {
          const reqSet = new Set(reqList);
          for (const key of [...propEntries.keys()].sort()) {
            if (!reqSet.has(key)) {
              recordGap(rel, nodePath, key, observedGaps, gapMessages);
            }
          }
        }
      }
    }
  }

  if (propsVal && propsVal.startsWith("{")) {
    const propEntries = parseObjectEntries(propsVal);
    for (const [propKey, val] of propEntries.entries()) {
      if (val.startsWith("{")) {
        const nested = readBalancedBraces(val, 0);
        if (nested) {
          auditTsSchemaObject(
            rel,
            nested,
            `${nodePath}.${propKey}`,
            observedGaps,
            gapMessages,
            hardViolations,
          );
        }
      }
    }
  }
  const itemsVal = entries.get("items");
  if (itemsVal && itemsVal.startsWith("{")) {
    const nested = readBalancedBraces(itemsVal, 0);
    if (nested) {
      auditTsSchemaObject(
        rel,
        nested,
        `${nodePath}.items`,
        observedGaps,
        gapMessages,
        hardViolations,
      );
    }
  }
  for (const unionKey of ["anyOf", "oneOf", "allOf"]) {
    const unionVal = entries.get(unionKey);
    if (unionVal && unionVal.startsWith("[")) {
      const arr = readBalancedBracket(unionVal, 0, "[", "]");
      if (arr) {
        splitTopLevelItems(arr.slice(1, -1), ",").forEach((el, idx) => {
          if (el.startsWith("{")) {
            const nested = readBalancedBraces(el, 0);
            if (nested) {
              auditTsSchemaObject(
                rel,
                nested,
                `${nodePath}.${unionKey}[${idx}]`,
                observedGaps,
                gapMessages,
                hardViolations,
              );
            }
          }
        });
      }
    }
  }
}

function auditTsSchemaFile(
  rel,
  raw,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  const stripped = stripDeadFalseBranches(stripCStyleComments(raw));
  const candidates = [];
  for (const match of stripped.matchAll(
    /\badditionalProperties\s*:\s*false\b/g,
  )) {
    const startBrace = findEnclosingBraceStart(stripped, match.index);
    if (startBrace < 0) continue;
    const block = readBalancedBraces(stripped, startBrace);
    if (!block) continue;
    candidates.push({
      start: startBrace,
      end: startBrace + block.length,
      block,
    });
  }
  for (const cand of selectOutermostBlocks(candidates)) {
    const sym = nearestTsSymbolBefore(stripped, cand.start);
    auditTsSchemaObject(
      rel,
      cand.block,
      sym,
      observedGaps,
      gapMessages,
      hardViolations,
    );
  }
}

function resolveGoRequiredIdent(src, ident, beforeIdx) {
  const scope = src.slice(Math.max(0, beforeIdx - 3000), beforeIdx);
  const initRe = new RegExp(`\\b${ident}\\s*:=\\s*\\[\\]string\\s*\\{`);
  const initMatch = initRe.exec(scope);
  if (!initMatch) return null;
  const braceIdx = scope.indexOf("{", initMatch.index);
  const block = readBalancedBraces(scope, braceIdx);
  return block ? parseStringArrayLiteral(`[]string${block}`) : null;
}

function auditGoMapSchemaObject(
  rel,
  src,
  mapBlock,
  mapOffset,
  nodePath,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  const entries = parseObjectEntries(mapBlock);
  const addl = entries.get("additionalProperties");
  const propsVal = entries.get("properties");
  const reqVal = entries.get("required");

  if (addl === "false" && propsVal) {
    if (propsVal === "properties" && reqVal === "required") {
      const scope = src.slice(Math.max(0, mapOffset - 600), mapOffset);
      if (
        !/\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*range\s+properties\s*\{[^}]*\brequired\s*=\s*append\s*\(\s*required\s*,\s*\1\s*\)/.test(
          scope,
        )
      ) {
        hardViolations.push(
          `[${GUARD_ID}] ${rel} (${nodePath}) Go strict object helper must populate required from every key in properties.`,
        );
      }
    } else if (/^map\[string\]any\s*\{/.test(propsVal)) {
      const propBlock = readBalancedBraces(propsVal, propsVal.indexOf("{"));
      if (propBlock) {
        const propEntries = parseObjectEntries(propBlock);
        let reqList = reqVal ? parseStringArrayLiteral(reqVal) : [];
        if (
          reqList === null &&
          reqVal &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(reqVal)
        ) {
          reqList = resolveGoRequiredIdent(src, reqVal, mapOffset);
        }
        if (reqList === null) {
          hardViolations.push(
            `[${GUARD_ID}] ${rel} (${nodePath}) sets additionalProperties: false without a parseable required slice.`,
          );
        } else {
          const reqSet = new Set(reqList);
          for (const key of [...propEntries.keys()].sort()) {
            if (!reqSet.has(key)) {
              recordGap(rel, nodePath, key, observedGaps, gapMessages);
            }
          }
        }
      }
    }
  }

  if (propsVal && /^map\[string\]any\s*\{/.test(propsVal)) {
    const propBlock = readBalancedBraces(propsVal, propsVal.indexOf("{"));
    if (propBlock) {
      for (const [propKey, val] of parseObjectEntries(propBlock).entries()) {
        if (/^map\[string\]any\s*\{/.test(val)) {
          const nested = readBalancedBraces(val, val.indexOf("{"));
          if (nested) {
            auditGoMapSchemaObject(
              rel,
              src,
              nested,
              mapOffset,
              `${nodePath}.${propKey}`,
              observedGaps,
              gapMessages,
              hardViolations,
            );
          }
        }
      }
    }
  }
  const itemsVal = entries.get("items");
  if (itemsVal && /^map\[string\]any\s*\{/.test(itemsVal)) {
    const nested = readBalancedBraces(itemsVal, itemsVal.indexOf("{"));
    if (nested) {
      auditGoMapSchemaObject(
        rel,
        src,
        nested,
        mapOffset,
        `${nodePath}.items`,
        observedGaps,
        gapMessages,
        hardViolations,
      );
    }
  }
}

function auditCrewDiagnoserVariants(rel, stripped, observedGaps, gapMessages) {
  const fn = stripDeadFalseBranches(
    readGoFnBlock(stripped, "crewOperationSchemaVariants") ?? "",
  );
  if (!fn) return;

  // If makeVariant derives pReq dynamically from every key in pProps (e.g. for k := range pProps),
  // all payload variants automatically satisfy strict required-completeness.
  if (
    /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*range\s+pProps\s*\{[^}]*\bpReq\s*=\s*append\s*\(\s*pReq\s*,\s*\1\s*\)/.test(
      fn,
    )
  ) {
    return;
  }

  const reqFocusIf = /\bif\s+requireFocusArea\s*\{/.exec(fn);
  const reqFocusBlock = reqFocusIf
    ? (readBalancedBraces(fn, fn.indexOf("{", reqFocusIf.index)) ?? "")
    : "";
  const addsFocusAreaProp = /\bpProps\["focus_area"\]\s*=/.test(fn);
  const focusPropOnlyInIf = /\bpProps\["focus_area"\]\s*=/.test(reqFocusBlock);
  const conditionalFocusReq =
    /\bpReq\s*=\s*append\s*\(\s*pReq\s*,\s*"focus_area"\s*\)/.test(
      reqFocusBlock,
    );
  if (addsFocusAreaProp && !focusPropOnlyInIf && conditionalFocusReq) {
    recordGap(
      rel,
      "crewOperationSchemaVariants.makeVariant.payload",
      "focus_area",
      observedGaps,
      gapMessages,
    );
  }

  for (const match of fn.matchAll(/\bmakeVariant\s*\(/g)) {
    const lineStart = fn.lastIndexOf("\n", match.index) + 1;
    if (/:=/.test(fn.slice(lineStart, match.index))) continue;
    const callBlock = readBalancedParens(fn, fn.indexOf("(", match.index));
    if (!callBlock) continue;
    const args = splitTopLevelItems(callBlock.slice(1, -1), ",");
    if (args.length < 5) continue;
    const kind = unquoteKey(args[0]) ?? "variant";
    const reqList = parseStringArrayLiteral(args[3]);
    if (!reqList) continue;
    const reqSet = new Set(reqList);
    let propKeys = [];
    if (/^map\[string\]any\s*\{/.test(args[4])) {
      const propBlock = readBalancedBraces(args[4], args[4].indexOf("{"));
      propKeys = [...parseObjectEntries(propBlock).keys()];
    } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(args[4])) {
      const varName = args[4];
      const before = fn.slice(0, match.index);
      const declMatch = new RegExp(
        `\\b${varName}\\s*:=\\s*map\\[string\\]any\\s*\\{`,
      ).exec(before);
      if (declMatch) {
        const block = readBalancedBraces(
          before,
          before.indexOf("{", declMatch.index),
        );
        propKeys = [...parseObjectEntries(block).keys()];
      }
      for (const assign of before.matchAll(
        new RegExp(`\\b${varName}\\["([^"]+)"\\]\\s*=`, "g"),
      )) {
        if (!propKeys.includes(assign[1])) propKeys.push(assign[1]);
      }
    }
    for (const key of propKeys.sort()) {
      if (!reqSet.has(key)) {
        recordGap(
          rel,
          `crewOperationSchemaVariants.${kind}.payload`,
          key,
          observedGaps,
          gapMessages,
        );
      }
    }
  }
}

function auditGoSchemaFile(
  rel,
  raw,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  const stripped = stripGoSourceComments(raw);

  for (const match of stripped.matchAll(
    /json\.RawMessage\s*\(\s*`([^`]+)`\s*\)/g,
  )) {
    const jsonText = match[1];
    if (!jsonText.includes("additionalProperties")) continue;
    try {
      const parsed = JSON.parse(jsonText);
      const sym = nearestGoSymbolBefore(stripped, match.index);
      auditParsedJsonSchema(rel, parsed, sym, observedGaps, gapMessages);
    } catch (err) {
      hardViolations.push(
        `[${GUARD_ID}] ${rel} contains unparseable json.RawMessage schema: ${err.message}`,
      );
    }
  }

  const candidates = [];
  for (const match of stripped.matchAll(
    /"additionalProperties"\s*:\s*false\b/g,
  )) {
    const startBrace = findEnclosingBraceStart(stripped, match.index);
    if (startBrace < 0) continue;
    const prefix = stripped.slice(Math.max(0, startBrace - 20), startBrace);
    if (!/map\[string\]any\s*$/.test(prefix)) continue;
    const block = readBalancedBraces(stripped, startBrace);
    if (!block) continue;
    candidates.push({
      start: startBrace,
      end: startBrace + block.length,
      block,
    });
  }
  for (const cand of selectOutermostBlocks(candidates)) {
    const sym = nearestGoSymbolBefore(stripped, cand.start);
    auditGoMapSchemaObject(
      rel,
      stripped,
      cand.block,
      cand.start,
      sym,
      observedGaps,
      gapMessages,
      hardViolations,
    );
  }

  if (rel.endsWith("internal/crew/diagnoser.go")) {
    auditCrewDiagnoserVariants(rel, stripped, observedGaps, gapMessages);
  }
}

function discoverSchemaFiles(repoRoot) {
  const goRoot = path.join(repoRoot, "apps/teamhub/internal");
  const tsRoot = path.join(repoRoot, "apps/node-services/src");

  const goFiles = walkFiles(
    goRoot,
    (abs) => abs.endsWith(".go") && !abs.endsWith("_test.go"),
  )
    .map((abs) => path.relative(repoRoot, abs).split(path.sep).join("/"))
    .filter((rel) => {
      const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      return (
        /\.Structured\s*\(/.test(raw) ||
        rel === "apps/teamhub/internal/personalprofile/document.go"
      );
    })
    .sort();

  const tsFiles = walkFiles(
    tsRoot,
    (abs) => abs.endsWith(".ts") && !abs.endsWith(".test.ts"),
  )
    .map((abs) => path.relative(repoRoot, abs).split(path.sep).join("/"))
    .filter((rel) => {
      if (TS_INFRA_SKIP.has(rel)) return false;
      const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      if (!raw.includes("additionalProperties")) return false;
      return (
        /\boutputSchema\b/.test(raw) ||
        rel.startsWith("apps/node-services/src/memory/") ||
        rel.startsWith("apps/node-services/src/agent/agent-features/") ||
        rel === "apps/node-services/src/memory-agent.ts"
      );
    })
    .sort();

  return { goFiles, tsFiles };
}

function auditProactiveNulRoutes(
  repoRoot,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  const agentRel = path.posix.join(
    "apps/teamhub/internal/app",
    "routes_agent_api.go",
  );
  const publicRel = path.posix.join(
    "apps/teamhub/internal/app",
    "routes_public.go",
  );
  const agentAbs = path.join(repoRoot, agentRel);
  const publicAbs = path.join(repoRoot, publicRel);
  if (!fs.existsSync(agentAbs) || !fs.existsSync(publicAbs)) {
    hardViolations.push(
      `[${GUARD_ID}] Missing required route file(s): ${agentRel} or ${publicRel}`,
    );
    return 0;
  }

  const agentFn = stripDeadFalseBranches(
    readGoFnBlock(
      stripGoSourceComments(fs.readFileSync(agentAbs, "utf8")),
      "agentAPIRoutes",
    ) ?? "",
  );
  const publicFn = stripDeadFalseBranches(
    readGoFnBlock(
      stripGoSourceComments(fs.readFileSync(publicAbs, "utf8")),
      "publicRoutes",
    ) ?? "",
  );

  let checkedRoutes = 0;
  for (const match of agentFn.matchAll(/\broute\s*\(/g)) {
    const call = readBalancedParens(agentFn, agentFn.indexOf("(", match.index));
    if (!call) continue;
    const args = splitTopLevelItems(call.slice(1, -1), ",");
    if (args.length < 3) continue;
    const method = args[0];
    const routePath = unquoteKey(args[1]);
    if (
      !routePath ||
      !routePath.startsWith("/api/agent/v1/proactive/") ||
      !/http\.Method(?:Post|Put|Patch)\b/.test(method)
    ) {
      continue;
    }
    checkedRoutes += 1;
    if (!/\ba\.rejectJSONNUL\s*\(/.test(call)) {
      const gapId = `proactive-nul:agent-route:${routePath}`;
      observedGaps.push(gapId);
      gapMessages[gapId] =
        `[${GUARD_ID}] ${agentRel} write route ${routePath} is missing a.rejectJSONNUL(...) middleware (#1748).`;
    }
  }

  let foundPatchRule = false;
  for (const match of publicFn.matchAll(/\broute\s*\(/g)) {
    const call = readBalancedParens(
      publicFn,
      publicFn.indexOf("(", match.index),
    );
    if (!call) continue;
    const args = splitTopLevelItems(call.slice(1, -1), ",");
    if (args.length < 3) continue;
    const method = args[0];
    const routePath = unquoteKey(args[1]);
    if (
      routePath === "/v0/tenants/:tenantId/me/proactive-rules/:ruleId" &&
      /\bhttp\.MethodPatch\b/.test(method)
    ) {
      foundPatchRule = true;
      checkedRoutes += 1;
      if (!/\ba\.rejectJSONNUL\s*\(/.test(call)) {
        const gapId =
          "proactive-nul:public-route:PATCH:/v0/tenants/:tenantId/me/proactive-rules/:ruleId";
        observedGaps.push(gapId);
        gapMessages[gapId] =
          `[${GUARD_ID}] ${publicRel} PATCH ${routePath} is missing a.rejectJSONNUL(...) middleware (#1748).`;
      }
    }
  }
  if (!foundPatchRule) {
    hardViolations.push(
      `[${GUARD_ID}] Could not locate PATCH /v0/tenants/:tenantId/me/proactive-rules/:ruleId in ${publicRel}.`,
    );
  }
  return checkedRoutes;
}

export function checkRound46StrictSchemaAndProactiveNul(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const hardViolations = [];
  const observedGaps = [];
  const gapMessages = {};

  const { goFiles, tsFiles } = discoverSchemaFiles(repoRoot);
  if (goFiles.length + tsFiles.length < 18) {
    hardViolations.push(
      `[${GUARD_ID}] Expected at least 18 structured-output schema files across Go/TS, discovered only ${goFiles.length + tsFiles.length}.`,
    );
  }

  for (const rel of goFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    auditGoSchemaFile(rel, raw, observedGaps, gapMessages, hardViolations);
  }
  for (const rel of tsFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    auditTsSchemaFile(rel, raw, observedGaps, gapMessages, hardViolations);
  }

  const checkedProactiveRoutes = auditProactiveNulRoutes(
    repoRoot,
    observedGaps,
    gapMessages,
    hardViolations,
  );

  const sortedGaps = [...observedGaps].sort();
  const { violations: monoViolations, ratchetDownCandidates } =
    evaluateMonotonicGaps({
      guardId: GUARD_ID,
      baselineKey: BASELINE_KEY,
      observedGaps: sortedGaps,
      allowedLegacyGaps: resolvedBaseline[BASELINE_KEY] ?? [],
      violationMessages: gapMessages,
      ratchetReason: (gap) =>
        `Round 46 strict-schema/proactive-NUL gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1747/#1748).`,
    });

  const allViolations = [...hardViolations, ...monoViolations];
  return {
    id: GUARD_ID,
    ok: allViolations.length === 0,
    measured: {
      goSchemaFiles: goFiles.length,
      tsSchemaFiles: tsFiles.length,
      checkedProactiveRoutes,
      gapCount: sortedGaps.length,
      gaps: sortedGaps,
    },
    violations: allViolations,
    ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound46StrictSchemaAndProactiveNul();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
