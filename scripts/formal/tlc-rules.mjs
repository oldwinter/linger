// Inspired by githubnext/pdd-kit (MIT)

const TLC_CFG_KEYWORDS = new Set([
  "SPECIFICATION",
  "INIT",
  "NEXT",
  "INVARIANT",
  "INVARIANTS",
  "PROPERTY",
  "PROPERTIES",
  "SYMMETRY",
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
  "CHECK_DEADLOCK",
  "CONSTANT",
  "CONSTANTS",
  "VIEW",
  "ALIAS",
  "POSTCONDITION",
  "TERMINAL",
]);

const CHECK_DIRECTIVE_KEYWORDS = new Set([
  "INVARIANT",
  "INVARIANTS",
  "PROPERTY",
  "PROPERTIES",
  "CHECK_DEADLOCK",
]);

const EXEMPT_ERROR_LINE_PATTERNS = [
  /^Error:\s+The behavior up to this point is:\s*$/,
  /^Error:\s+The following behavior constitutes a counter-example:\s*$/,
  /^Error:\s+Invariant\s+\S+\s+is violated(?:\s+by the initial state)?[.:\s]*$/,
  /^Error:\s+Deadlock reached\.?\s*$/,
  /^Error:\s+Temporal properties were violated\.?\s*$/,
  /^Error:\s+Temporal property\s+\S+\s+is violated\.?\s*$/,
  /^Error:\s+Action property\s+\S+\s+is violated\.?\s*$/,
];

const SANY_ERROR_PATTERNS = [
  /^\*\*\*\s*Errors:/,
  /^\*\*\*Parse Error\*\*\*/,
  /^\*\*\*\s*Abort messages:/,
];

const STATE_COUNT_PATTERN =
  /([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found,\s+([\d,]+)\s+states left on queue\.?/g;

const COVERAGE_ACTION_PATTERN =
  /^<([A-Za-z0-9_]+)\s+[^>]*of module\s+([^>]+)>:\s*([\d,]+)(?::([\d,]+))?\s*$/;

function parseCount(value) {
  return Number(String(value).replaceAll(",", ""));
}

function addUnique(list, value) {
  if (!list.includes(value)) {
    list.push(value);
  }
}

/**
 * Strips TLA+ / TLC line comments (`\* ...`) and nested block comments
 * (`(* ... (* ... *) ... *)`) while preserving double-quoted string literals
 * and newline positions.
 */
export function stripTlcComments(text) {
  let out = "";
  let blockDepth = 0;
  let inLineComment = false;
  let inString = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }

    if (blockDepth > 0) {
      if (ch === "(" && next === "*") {
        blockDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "*" && next === ")") {
        blockDepth -= 1;
        i += 1;
        if (blockDepth === 0) {
          out += " ";
        }
        continue;
      }
      if (ch === "\n") {
        out += "\n";
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "\\" && next === "*") {
      inLineComment = true;
      out += " ";
      i += 1;
      continue;
    }

    if (ch === "(" && next === "*") {
      blockDepth = 1;
      out += " ";
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

function tokenizeStrippedConfig(stripped) {
  const tokens = [];
  let i = 0;
  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i])) {
      i += 1;
    }
    if (i >= stripped.length) break;

    const start = i;
    if (stripped[i] === '"') {
      i += 1;
      while (i < stripped.length) {
        if (stripped[i] === "\\" && i + 1 < stripped.length) {
          i += 2;
          continue;
        }
        if (stripped[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
    } else {
      while (i < stripped.length && !/\s/.test(stripped[i])) {
        i += 1;
      }
    }
    tokens.push({ text: stripped.slice(start, i), start, end: i });
  }
  return tokens;
}

/**
 * Comment- and newline-aware TLC `.cfg` parser.
 * Recognizes all standard TLC directives across line breaks; last
 * `CHECK_DEADLOCK` directive wins (defaults to `true` when omitted).
 */
export function parseTlcConfig(cfgText) {
  const stripped = stripTlcComments(String(cfgText ?? ""));
  const tokens = tokenizeStrippedConfig(stripped);
  const rawDirectives = [];

  let current = null;
  for (const token of tokens) {
    if (TLC_CFG_KEYWORDS.has(token.text)) {
      if (current) {
        current.body = stripped.slice(current.keywordEnd, token.start).trim();
        rawDirectives.push({
          keyword: current.keyword,
          tokens: current.tokens,
          body: current.body,
        });
      }
      current = {
        keyword: token.text,
        keywordEnd: token.end,
        tokens: [],
        body: "",
      };
      continue;
    }
    if (current) {
      current.tokens.push(token.text);
    }
  }
  if (current) {
    current.body = stripped.slice(current.keywordEnd).trim();
    rawDirectives.push({
      keyword: current.keyword,
      tokens: current.tokens,
      body: current.body,
    });
  }

  const invariants = [];
  const properties = [];
  let hasSymmetry = false;
  let hasConstraint = false;
  let checkDeadlock = true;

  for (const directive of rawDirectives) {
    switch (directive.keyword) {
      case "INVARIANT":
      case "INVARIANTS":
        for (const name of directive.tokens) {
          addUnique(invariants, name);
        }
        break;
      case "PROPERTY":
      case "PROPERTIES":
        for (const name of directive.tokens) {
          addUnique(properties, name);
        }
        break;
      case "SYMMETRY":
        if (directive.tokens.length > 0) {
          hasSymmetry = true;
        }
        break;
      case "CONSTRAINT":
      case "CONSTRAINTS":
      case "ACTION_CONSTRAINT":
      case "ACTION_CONSTRAINTS":
        if (directive.tokens.length > 0) {
          hasConstraint = true;
        }
        break;
      case "CHECK_DEADLOCK":
        for (const value of directive.tokens) {
          if (/^true$/i.test(value)) {
            checkDeadlock = true;
          } else if (/^false$/i.test(value)) {
            checkDeadlock = false;
          }
        }
        break;
      default:
        break;
    }
  }

  return {
    invariants,
    properties,
    hasSymmetry,
    hasConstraint,
    checkDeadlock,
    rawDirectives,
  };
}

/**
 * Reconstructs the base TLC configuration (SPECIFICATION, INIT, NEXT,
 * CONSTANT(S), SYMMETRY, CONSTRAINT(S), VIEW, ALIAS, etc.) without
 * INVARIANT, PROPERTY, or CHECK_DEADLOCK directives.
 */
export function buildBaseConfig(parsedConfig) {
  const lines = [];
  for (const directive of parsedConfig.rawDirectives) {
    if (CHECK_DIRECTIVE_KEYWORDS.has(directive.keyword)) continue;
    if (!directive.body) {
      lines.push(directive.keyword);
    } else if (directive.body.includes("\n")) {
      lines.push(`${directive.keyword}\n  ${directive.body}`);
    } else {
      lines.push(`${directive.keyword} ${directive.body}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Static soundness / vacuity gap detector for parsed TLC configs.
 */
export function configGaps(parsedConfig, options = {}) {
  const gaps = [];
  if (!parsedConfig) return gaps;

  const hasInvariants = (parsedConfig.invariants?.length ?? 0) > 0;
  const hasProperties = (parsedConfig.properties?.length ?? 0) > 0;

  if (!hasInvariants && !hasProperties && !parsedConfig.checkDeadlock) {
    gaps.push("checks-nothing");
  }
  if (parsedConfig.hasSymmetry && hasProperties) {
    gaps.push("liveness-under-symmetry");
  }
  if (
    parsedConfig.hasConstraint &&
    hasProperties &&
    options.noWarning === true
  ) {
    gaps.push("liveness-under-constraint");
  }

  return gaps;
}

/**
 * Parses the last TLC `-coverage 0` statistics block.
 * In TLC v1.7.4, each action header has the form:
 *   <ActionName line L1, col C1 to line L2, col C2 of module Mod>: <distinct>:<total>
 * where `<distinct>` is newly discovered distinct states and `<total>` is total
 * transitions generated by that action (a dead/unreachable action has `<total> === 0`).
 */
export function parseTlcCoverage(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  let lastStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^The coverage statistics at\b/.test(lines[i])) {
      lastStart = i;
    }
  }
  if (lastStart === -1) {
    return { hasCoverage: false, actions: [] };
  }

  const actions = [];
  for (let i = lastStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^End of statistics\./.test(line)) {
      break;
    }
    const match = COVERAGE_ACTION_PATTERN.exec(line);
    if (!match) continue;
    const distinct = parseCount(match[3]);
    const total = match[4] !== undefined ? parseCount(match[4]) : distinct;
    actions.push({
      name: match[1],
      module: match[2].trim(),
      distinct,
      total,
    });
  }

  return { hasCoverage: true, actions };
}

/**
 * Identifies top-level actions in TLC `-coverage 0` statistics that had 0
 * transition hits (`total === 0`), excluding any explicitly justified
 * `allowedZeroHitActions`.
 */
export function findZeroHitActions(coverage, allowedZeroHitActions = []) {
  const actions = Array.isArray(coverage)
    ? coverage
    : (coverage?.actions ?? []);
  const allowed = new Set(allowedZeroHitActions ?? []);
  return actions
    .filter((action) => action.total === 0 && !allowed.has(action.name))
    .map((action) => action.name);
}

/**
 * Strict fail-closed 4-way TLC outcome classifier:
 *   PASS | COUNTEREXAMPLE | UNCHECKED | ERROR
 */
export function classifyTlcOutcome({
  stdout = "",
  stderr = "",
  exitCode = null,
  timedOut = false,
  parsedConfig,
  noWarning = false,
} = {}) {
  const output = [stdout ?? "", stderr ?? ""]
    .filter((chunk) => chunk.length > 0)
    .join("\n");

  const stateMatches = [...output.matchAll(STATE_COUNT_PATTERN)];
  const lastStateMatch = stateMatches.at(-1);
  const generatedStates = lastStateMatch ? parseCount(lastStateMatch[1]) : null;
  const distinctStates = lastStateMatch ? parseCount(lastStateMatch[2]) : null;
  const leftOnQueue = lastStateMatch ? parseCount(lastStateMatch[3]) : null;

  const coverage = parseTlcCoverage(output);

  const violatedChecks = [];
  for (const match of output.matchAll(
    /^(?:Error:\s+)?Invariant\s+(\S+)\s+is violated\b/gm,
  )) {
    addUnique(violatedChecks, match[1]);
  }
  if (/^(?:Error:\s+)?Deadlock reached\.?/m.test(output)) {
    addUnique(violatedChecks, "NoDeadlock");
  }
  for (const match of output.matchAll(
    /^(?:Error:\s+)?Action property\s+(\S+)\s+is violated\b/gm,
  )) {
    addUnique(violatedChecks, match[1]);
  }
  for (const match of output.matchAll(
    /^(?:Error:\s+)?Temporal property\s+(\S+)\s+is violated\b/gm,
  )) {
    addUnique(violatedChecks, match[1]);
  }
  if (/^(?:Error:\s+)?Temporal properties were violated\.?/m.test(output)) {
    addUnique(violatedChecks, "TemporalProperties");
  }

  if (exitCode === 11) {
    addUnique(violatedChecks, "NoDeadlock");
  } else if (exitCode === 12 && violatedChecks.length === 0) {
    addUnique(violatedChecks, "SafetyViolation");
  } else if (exitCode === 13 && violatedChecks.length === 0) {
    addUnique(violatedChecks, "TemporalProperties");
  }

  const errorLines = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (SANY_ERROR_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      errorLines.push(trimmed);
      continue;
    }
    if (/^Error:/.test(trimmed)) {
      const isExempt = EXEMPT_ERROR_LINE_PATTERNS.some((pattern) =>
        pattern.test(trimmed),
      );
      if (!isExempt) {
        errorLines.push(trimmed);
      }
    }
  }

  if (errorLines.length > 0) {
    return {
      verdict: "ERROR",
      exitCode,
      generatedStates,
      distinctStates,
      leftOnQueue,
      violatedChecks,
      uncheckedReasons: [],
      errorLines,
      coverage,
    };
  }

  if (violatedChecks.length > 0) {
    return {
      verdict: "COUNTEREXAMPLE",
      exitCode,
      generatedStates,
      distinctStates,
      leftOnQueue,
      violatedChecks,
      uncheckedReasons: [],
      errorLines: [],
      coverage,
    };
  }

  const uncheckedReasons = [];
  if (timedOut) {
    addUnique(uncheckedReasons, "timeout");
  }
  if (/Running Random Simulation/i.test(output)) {
    addUnique(uncheckedReasons, "simulation");
  }
  if (/Running depth-first search/i.test(output)) {
    addUnique(uncheckedReasons, "depth-first");
  }
  if (!/Model checking completed\. No error has been found\./.test(output)) {
    addUnique(uncheckedReasons, "not-completed");
  }
  if (
    generatedStates === null ||
    distinctStates === null ||
    leftOnQueue === null
  ) {
    addUnique(uncheckedReasons, "not-counted");
  } else {
    if (leftOnQueue !== 0) {
      addUnique(uncheckedReasons, "left-on-queue");
    }
    if (distinctStates < 1) {
      addUnique(uncheckedReasons, "zero-states");
    }
  }

  const gaps = configGaps(parsedConfig, { noWarning });
  if (gaps.includes("checks-nothing")) {
    addUnique(uncheckedReasons, "checks-nothing");
  }
  if (
    gaps.includes("liveness-under-symmetry") ||
    /(?:Warning:\s*)?Declaring symmetry during liveness checking is dangerous/i.test(
      output,
    )
  ) {
    addUnique(uncheckedReasons, "liveness-under-symmetry");
  }
  if (
    gaps.includes("liveness-under-constraint") ||
    /Declaring state or action constraints during liveness checking is dangerous/i.test(
      output,
    )
  ) {
    addUnique(uncheckedReasons, "liveness-under-constraint");
  }
  if (exitCode !== 0) {
    addUnique(uncheckedReasons, "failed-exit");
  }

  return {
    verdict: uncheckedReasons.length === 0 ? "PASS" : "UNCHECKED",
    exitCode,
    generatedStates,
    distinctStates,
    leftOnQueue,
    violatedChecks: [],
    uncheckedReasons,
    errorLines: [],
    coverage,
  };
}
