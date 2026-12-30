// Pure static soundness, Gobra diagnostic parsing, and integrity rules.
// Inspired by githubnext/pdd-kit (MIT)
import path from "node:path";

import { normalizeLineEndings } from "./tlc-mutations.mjs";

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

const ALLOWED_REFUTE_CATEGORIES = [
  "Postcondition might not hold.",
  "Assert might fail.",
  "Expression may cause integer overflow.",
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Lexes Go source into string/rune-blanked code, Gobra spec annotation text,
 * and all non-string comment text (both line `//` and block `/* ... *\/`).
 */
export function lexGoSource(source) {
  const text = normalizeLineEndings(source);
  let code = "";
  let specs = "";
  let comments = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const line = end === -1 ? text.slice(i) : text.slice(i, end);
      comments += `${line}\n`;
      if (line.startsWith("//@")) specs += `${line.slice(3)}\n`;
      code += "\n";
      i = end === -1 ? text.length : end + 1;
    } else if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      const block = text.slice(i, end);
      comments += `${block}\n`;
      if (block.startsWith("/*@")) {
        const inner = block.endsWith("@*/")
          ? block.slice(3, -3)
          : block.slice(3);
        specs += `${inner}\n`;
      }
      code += block.replace(/[^\n]/g, " ");
      i = end;
    } else if (ch === '"') {
      code += " ";
      i += 1;
      while (i < text.length && text[i] !== '"') {
        i += text[i] === "\\" ? 2 : 1;
      }
      i += 1;
    } else if (ch === "'") {
      code += " ";
      i += 1;
      while (i < text.length && text[i] !== "'") {
        i += text[i] === "\\" ? 2 : 1;
      }
      i += 1;
    } else if (ch === "`") {
      code += " ";
      i += 1;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\n") code += "\n";
        i += 1;
      }
      i += 1;
    } else {
      code += ch;
      i += 1;
    }
  }
  return { code, specs, comments };
}

/**
 * Fail-closed static soundness scanner for verified zero-import Go files.
 * Inspects string-blanked code, Gobra specs, and all non-string comments.
 */
export function scanGoFileSoundness(filePath, content, repoRoot = "") {
  const violations = [];
  const { code, specs, comments } = lexGoSource(content);
  const label = repoRoot ? path.relative(repoRoot, filePath) : filePath;

  const codeRules = [
    [/\bimport\b/, "forbidden import in verified Go file"],
    [/\bunsafe\b/, "forbidden unsafe reference"],
    [/\bfloat(?:32|64)\b/, "forbidden floating-point type"],
    [/\binterface\b/, "forbidden interface type"],
    [
      /\btype\s+[A-Za-z_]\w*(?:\s*=\s*|\s+)(?:u?int(?:8|16|32|64)?|uintptr|byte|rune)\b/,
      "forbidden named integer type or alias",
    ],
  ];
  for (const [re, msg] of codeRules) {
    if (re.test(code)) violations.push(`${label}: ${msg}`);
  }
  for (const block of code.matchAll(/\btype\s*\(([^)]*)\)/g)) {
    if (
      /^\s*[A-Za-z_]\w*(?:\s*=\s*|\s+)(?:u?int(?:8|16|32|64)?|uintptr|byte|rune)\b/m.test(
        block[1],
      )
    ) {
      violations.push(`${label}: forbidden named integer type or alias`);
    }
  }

  if (/^\s*\/\/\s*#cgo\b/m.test(comments)) {
    violations.push(`${label}: forbidden cgo directive`);
  }
  if (/^\s*\/\/\s*go:linkname\b/m.test(comments)) {
    violations.push(`${label}: forbidden go:linkname directive`);
  }
  if (/\/\/\s*TRUSTED:/.test(comments)) {
    violations.push(`${label}: forbidden // TRUSTED: escape`);
  }

  // Reject escape keywords unconditionally across BOTH Gobra specs AND all
  // non-string Go comments (// ... and /* ... */).
  const commentAndSpecRules = [
    [/\bassume\b/, "forbidden assume escape in comment/spec"],
    [/\binhale\b/, "forbidden inhale escape in comment/spec"],
    [/\bexhale\b/, "forbidden exhale escape in comment/spec"],
    [/\btrusted\b/, "forbidden trusted escape in comment/spec"],
    [/\boutline\b/, "forbidden outline escape in comment/spec"],
    [/\bdecreases\s+_(?:\b|$)/, "forbidden wildcard decreases _ escape"],
  ];
  const combinedComments = `${specs}\n${comments}`;
  for (const [re, msg] of commentAndSpecRules) {
    if (re.test(combinedComments)) violations.push(`${label}: ${msg}`);
  }

  if (/\bunsafe\b|\bfloat(?:32|64)\b|\binterface\b/.test(specs)) {
    violations.push(`${label}: forbidden unsafe/float/interface in Gobra spec`);
  }

  return violations;
}

/**
 * Verifies that every exported function in quotamath.go carries an adjacent
 * Gobra specification block with `ensures` and `decreases`, and that every
 * Spot* function in spot_proofs.go carries `decreases` and an assertion.
 */
export function scanRequiredContracts(filePath, content, kind, repoRoot = "") {
  const violations = [];
  const label = repoRoot ? path.relative(repoRoot, filePath) : filePath;
  const text = normalizeLineEndings(content);
  const lines = text.split("\n");
  const fnRe = /^func\s+(?:\([^)]*\)\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/;
  const foundFunctions = [];

  for (let i = 0; i < lines.length; i += 1) {
    const match = fnRe.exec(lines[i]);
    if (!match) continue;
    const fnName = match[1];
    foundFunctions.push(fnName);

    // Collect contiguous comment/spec lines immediately above the function.
    let start = i - 1;
    let inBlock = false;
    while (start >= 0) {
      const trimmed = lines[start].trim();
      if (inBlock) {
        if (trimmed.includes("/*")) inBlock = false;
        start -= 1;
        continue;
      }
      if (trimmed.endsWith("*/")) {
        if (!trimmed.includes("/*")) inBlock = true;
        start -= 1;
        continue;
      }
      if (trimmed.startsWith("//")) {
        start -= 1;
        continue;
      }
      break;
    }
    const header = lines.slice(start + 1, i).join("\n");
    const { specs } = lexGoSource(header);

    if (!/\bdecreases\b/.test(specs)) {
      violations.push(`${label}: ${fnName} missing Gobra decreases clause`);
    }
    if ((kind === "core" || kind === "refute") && !/\bensures\b/.test(specs)) {
      violations.push(`${label}: ${fnName} missing Gobra ensures clause`);
    }
    if (kind === "spot") {
      // Find function body until next top-level closing brace `}`.
      let end = i + 1;
      while (end < lines.length && lines[end] !== "}") end += 1;
      const body = lines.slice(i, end + 1).join("\n");
      const bodySpecs = lexGoSource(body).specs;
      if (!/\bassert\b/.test(bodySpecs)) {
        violations.push(`${label}: ${fnName} missing Gobra assert in body`);
      }
    }
  }

  if (foundFunctions.length === 0) {
    violations.push(`${label}: expected at least 1 exported function`);
  }
  return { functions: foundFunctions, violations };
}

/**
 * Validates a refuted twin's `// EXPECT_GOBRA_ERROR:` header directive.
 */
export function parseRefuteExpectation(filePath, content, repoRoot = "") {
  const label = repoRoot ? path.relative(repoRoot, filePath) : filePath;
  const text = normalizeLineEndings(content);
  if (!/^\/\/go:build ignore\s*$/m.test(text)) {
    return {
      ok: false,
      error: `${label}: refuted twin missing '//go:build ignore' header`,
    };
  }
  const match = /^\/\/\s*EXPECT_GOBRA_ERROR:\s*(.+)$/m.exec(text);
  if (!match) {
    return {
      ok: false,
      error: `${label}: refuted twin missing '// EXPECT_GOBRA_ERROR:' directive`,
    };
  }
  const expected = match[1].trim();
  const normalized = expected.endsWith(".") ? expected : `${expected}.`;
  if (!ALLOWED_REFUTE_CATEGORIES.includes(normalized)) {
    return {
      ok: false,
      error: `${label}: disallowed EXPECT_GOBRA_ERROR category "${expected}" (allowed: ${ALLOWED_REFUTE_CATEGORIES.join(", ")})`,
    };
  }
  return {
    ok: true,
    filePath,
    base: path.basename(filePath),
    expected: normalized,
  };
}

function extractPrimaryCategory(diagnosticText) {
  const trimmed = diagnosticText.trim();
  const sentence = /^([^.\n]+\.)(?:\s|$)/.exec(trimmed);
  return sentence ? sentence[1].trim() : trimmed;
}

/**
 * Parses Gobra CLI output (stripping ANSI escapes) and detects internal crashes,
 * declared error count, structured diagnostics, and unparsed error lines.
 */
export function parseGobraOutput(output) {
  const normalized = normalizeLineEndings(output).replace(ANSI_ESCAPE_RE, "");
  const countMatch = /Gobra found (\d+) errors?\./.exec(normalized);
  const declaredErrorCount = countMatch ? Number(countMatch[1]) : null;
  const errors = [];
  const unparsedErrorLines = [];
  const lines = normalized.split("\n");
  const consumed = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^\s*(?:Error at:\s*)?<([^:>]+):(\d+):(\d+)>\s*(.+)$/.exec(
      line,
    );
    if (!match) continue;
    consumed.add(i);
    const primaryRaw = match[4].trim();
    const primaryCategory = extractPrimaryCategory(primaryRaw);
    const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : "";
    let detail = "";
    if (/^(?:Assertion|Expression)\s+/.test(nextLine)) {
      detail = ` ${nextLine}`;
      consumed.add(i + 1);
    }
    const message = `${primaryRaw}${detail}`;
    const isSyntaxOrTypeError =
      /:error:|syntax error|type-checking|unknown identifier|parse error|parser error|cannot be resolved|could not find|unsupported/i.test(
        message,
      );
    const isPreconditionError = /^Precondition might not hold\b/i.test(
      primaryCategory,
    );
    errors.push({
      file: match[1],
      line: Number(match[2]),
      column: Number(match[3]),
      primaryCategory,
      message,
      isSyntaxOrTypeError,
      isPreconditionError,
    });
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (consumed.has(i)) continue;
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (
      /^Gobra\s+0\./.test(trimmed) ||
      /^\(c\)\s+Copyright\s+ETH\s+Zurich/.test(trimmed) ||
      /^Verifying package\b/.test(trimmed) ||
      /^Gobra found \d+ errors?\.$/.test(trimmed)
    ) {
      continue;
    }
    if (
      /(?:^|\b)(?:error|exception|fatal|failed|panic|abort|crash|timeout|timed out|unable to)\b/i.test(
        trimmed,
      )
    ) {
      unparsedErrorLines.push(trimmed);
    }
  }

  const hasInternalCrash =
    /Exception in thread|StackOverflowError|OutOfMemoryError|AssertionError|InternalError|NullPointerException|MatchError|NoClassDefFoundError|ClassNotFoundException|UnsatisfiedLinkError|SIGSEGV|Could not find or load main class|Unable to access jarfile/i.test(
      normalized,
    );

  return {
    declaredErrorCount,
    errors,
    hasInternalCrash,
    hasUnparsedErrorLines: unparsedErrorLines.length > 0,
    unparsedErrorLines,
    raw: normalized,
  };
}

/**
 * Fail-closed run integrity validator executed BEFORE any pass/refute/kill
 * classification. Any violation here is a hard gate failure (never SURVIVED or KILLED).
 */
export function checkGobraRunIntegrity(run, { expectZeroErrors = false } = {}) {
  const problems = [];
  if (run.timedOut) problems.push("Gobra process timed out");
  if (run.spawnError) problems.push(`Gobra spawn error: ${run.spawnError}`);
  if (run.parsed.hasInternalCrash) {
    problems.push("Gobra internal crash detected in output");
  }
  if (run.exitCode === null || run.exitCode === undefined) {
    problems.push("Gobra exited without a numeric exit code");
  }
  if (run.parsed.declaredErrorCount === null) {
    problems.push(
      "Gobra output missing error summary line ('Gobra found N error(s).')",
    );
  }
  if (
    run.parsed.declaredErrorCount !== null &&
    run.parsed.declaredErrorCount !== run.parsed.errors.length
  ) {
    problems.push(
      `declared error count (${run.parsed.declaredErrorCount}) != parsed diagnostics (${run.parsed.errors.length})`,
    );
  }
  if (run.parsed.hasUnparsedErrorLines) {
    problems.push(
      `unparsed error line(s): ${run.parsed.unparsedErrorLines.slice(0, 3).join(" | ")}`,
    );
  }
  if (
    run.exitCode === 0 &&
    (run.parsed.errors.length > 0 ||
      (run.parsed.declaredErrorCount !== null &&
        run.parsed.declaredErrorCount > 0))
  ) {
    problems.push("Gobra exited 0 despite reporting verification errors");
  }
  if (run.exitCode !== 0 && run.parsed.errors.length === 0) {
    problems.push(
      `Gobra exited ${run.exitCode} with 0 parsed diagnostics (unparsed failure)`,
    );
  }
  if (expectZeroErrors && run.exitCode !== 0) {
    problems.push(`Gobra exited ${run.exitCode} when 0 errors were expected`);
  }
  return problems;
}

/**
 * Anchors a refuted-twin diagnostic to its primary category and explicitly
 * rejects precondition, syntax, parse, and type errors masquerading as refutes.
 */
export function matchAnchoredRefuteDiagnostic(diagnostic, expectedCategory) {
  if (!diagnostic) return { matched: false, reason: "missing diagnostic" };
  if (diagnostic.isSyntaxOrTypeError) {
    return {
      matched: false,
      reason: `syntax/type error cannot satisfy refute: ${diagnostic.message}`,
    };
  }
  if (diagnostic.isPreconditionError) {
    return {
      matched: false,
      reason: `precondition failure cannot satisfy refute: ${diagnostic.message}`,
    };
  }
  const normalizedExpected = expectedCategory.trim().replace(/\.$/, "");
  const anchoredRe = new RegExp(
    `^${escapeRegExp(normalizedExpected)}\\.?$`,
    "i",
  );
  if (!anchoredRe.test(diagnostic.primaryCategory)) {
    return {
      matched: false,
      reason: `primary category "${diagnostic.primaryCategory}" does not match anchored "${expectedCategory}"`,
    };
  }
  return { matched: true, reason: null };
}

/**
 * Classifies one mutation run fail-closed: any integrity failure or syntax/type
 * error is a hard ERROR (never KILLED and never SURVIVED).
 */
export function classifyMutationRun(run, expectedError) {
  const integrityErrors = checkGobraRunIntegrity(run, {
    expectZeroErrors: false,
  });
  if (integrityErrors.length > 0) {
    return {
      status: "ERROR",
      killed: false,
      hardError: true,
      reason: integrityErrors.join("; "),
      excerpt: run.parsed.raw.slice(0, 600),
    };
  }
  const badSyntax = run.parsed.errors.find((e) => e.isSyntaxOrTypeError);
  if (badSyntax) {
    return {
      status: "ERROR",
      killed: false,
      hardError: true,
      reason: `mutant caused syntax/type error: ${badSyntax.message}`,
      excerpt: run.parsed.raw.slice(0, 600),
    };
  }
  if (run.exitCode === 0) {
    return {
      status: "SURVIVED",
      killed: false,
      hardError: false,
      reason: "mutant verified with 0 errors",
      excerpt: "",
    };
  }
  const normalizedExpected = expectedError.trim().replace(/\.$/, "");
  const anchoredRe = new RegExp(
    `^${escapeRegExp(normalizedExpected)}\\.?$`,
    "i",
  );
  const matched = run.parsed.errors.some((e) =>
    anchoredRe.test(e.primaryCategory),
  );
  if (!matched) {
    return {
      status: "WRONG_ERROR",
      killed: false,
      hardError: true,
      reason: `expected "${expectedError}", got "${run.parsed.errors[0]?.primaryCategory ?? "NONE"}"`,
      excerpt: run.parsed.raw.slice(0, 600),
    };
  }
  return {
    status: "KILLED",
    killed: true,
    hardError: false,
    reason: run.parsed.errors[0]?.message ?? expectedError,
    excerpt: "",
  };
}

const GOBRA_REPORT_RE = /^GOBRA_TRUST_GATE_REPORT\s+(.+)$/m;

/**
 * Validates the subprocess output of `gobra-trust-gate.mjs --static-only`
 * for `formal-gate.mjs`, failing closed on nonzero exit, missing report, or
 * non-PASS verdict.
 */
export function evaluateGobraStaticSubprocess(child, command) {
  const normalized = normalizeLineEndings(child.output);
  const match = GOBRA_REPORT_RE.exec(normalized);
  let report = null;
  const errors = [];
  if (child.exitCode !== 0) {
    errors.push(
      `gobra static gate exited with ${child.exitCode ?? "no status"}`,
    );
  }
  if (child.error) errors.push(`gobra static process error: ${child.error}`);
  if (!match) {
    errors.push("missing GOBRA_TRUST_GATE_REPORT payload");
  } else {
    try {
      report = JSON.parse(match[1]);
    } catch (err) {
      errors.push(`invalid GOBRA_TRUST_GATE_REPORT JSON: ${err.message}`);
    }
  }
  if (report && (report.verdict !== "PASS" || report.mode !== "static-only")) {
    errors.push(
      `gobra static gate returned verdict=${report.verdict} mode=${report.mode}`,
    );
  }
  return {
    record: {
      id: "inferencepool-quotamath-gobra",
      mode: "static-only",
      command,
      verdict: errors.length === 0 ? "PASS" : "FAIL",
      verifiedFiles: report?.verifiedFiles ?? 0,
      exportedFunctions: report?.exportedFunctions ?? 0,
      spots: report?.spots ?? 0,
      refutedTwins: report?.refutedTwins ?? 0,
      mutants: report?.mutants ?? 0,
      errors,
      exitCode: child.exitCode,
    },
    output: child.output,
  };
}
