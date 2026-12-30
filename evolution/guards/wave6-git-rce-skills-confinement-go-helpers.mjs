// Pure Node.js O(N) Go static-analysis helpers for Guard 72:
//   - Multi-line Go assignment & const/var block binding propagation
//   - Static fmt.Sprintf, filepath.Join, and string-concat resolution
//   - Full Go Git exec scanner: os/exec (default/aliased/dot), voicemedia,
//     syscall.Exec, unix.Exec, os.StartProcess, exec.Cmd{Path:...},
//     <ident>.Path = <git>, shell-wrapped []string args, and local fn aliases
//   - Top-level Go var/slice extractor & strict dead-branch-aware function lookup
// Built-ins only; English-only ASCII source.

import fs from "node:fs";
import path from "node:path";

import {
  escapeRegex,
  splitTopLevelOp,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  extractGoFunctions,
  maskGoLiterals,
  stripGoComments,
} from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";
import {
  MAX_CANDS,
  expandConcat,
  hasGuardedReturnBefore,
  isGitBinaryName,
  isGitShellCommand,
  isShellBinaryName,
  propagateBindings,
  readArgs,
  resolveJoinTail,
  stripDeadFalseBranchesStrict,
} from "./wave6-git-rce-skills-confinement-helpers.mjs";
import {
  findBalanced,
  lineAt,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

export function unquoteGoString(expr) {
  const s = unwrapOuterParens(expr);
  if (s.length < 2) return null;
  if (s[0] === "`" && s.at(-1) === "`") {
    return s.indexOf("`", 1) === s.length - 1 ? s.slice(1, -1) : null;
  }
  if (s[0] !== '"' || s.at(-1) !== '"') return null;
  let out = "";
  const esc = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"' };
  for (let i = 1; i < s.length - 1; i += 1) {
    if (s[i] === '"') return null;
    if (s[i] !== "\\") out += s[i];
    else if (i + 1 >= s.length - 1) return null;
    else out += esc[s[++i]] ?? s[i];
  }
  return out;
}

function resolveGoSprintf(s, rec) {
  const m = /^(?:[A-Za-z_]\w*\s*\.\s*)?Sprintf\s*\(/.exec(s);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = findBalanced(maskGoLiterals(s), open, "(", ")");
  if (close !== s.length - 1) return null;
  const args = splitTopLevelOp(s.slice(open + 1, close), ",");
  if (!args.length) return null;
  const fmts = rec(args[0]);
  if (!fmts.length) return null;
  const valLists = args.slice(1).map((a) => rec(a));
  const out = [];
  for (const fmt of fmts) {
    const parts = [];
    let last = 0;
    let argIdx = 0;
    let ok = true;
    for (const ph of fmt.matchAll(/%(%|[-+#0 .*0-9]*[a-zA-Z])/g)) {
      parts.push([fmt.slice(last, ph.index)]);
      if (ph[1] === "%") {
        parts.push(["%"]);
      } else {
        const vals = valLists[argIdx];
        argIdx += 1;
        if (!vals?.length) {
          ok = false;
          break;
        }
        parts.push(vals);
      }
      last = ph.index + ph[0].length;
    }
    if (!ok) continue;
    parts.push([fmt.slice(last)]);
    for (const built of expandConcat(parts, (x) => x)) {
      if (out.length < MAX_CANDS) out.push(built);
    }
  }
  return [...new Set(out)];
}

export function resolveGoStringCandidates(expr, bindings, depth = 0) {
  if (!expr || depth > 5) return [];
  const s = unwrapOuterParens(expr);
  if (!s) return [];
  const direct = unquoteGoString(s);
  if (direct !== null) return [direct];
  if (/^[A-Za-z_]\w*$/.test(s)) return [...(bindings.get(s) ?? [])];
  const rec = (p) => resolveGoStringCandidates(p, bindings, depth + 1);
  const utf =
    /^(?:[A-Za-z_]\w*\s*\.\s*)?(?:UTF16PtrFromString|UTF16FromString|StringToUTF16Ptr|StringToUTF16|BytePtrFromString)\s*\(([\s\S]+)\)$/.exec(
      s,
    );
  if (utf) return rec(utf[1]);
  const plus = splitTopLevelOp(s, "+");
  if (plus.length > 1) return expandConcat(plus, rec);
  const sp = resolveGoSprintf(s, rec);
  if (sp?.length) return sp;
  const jRe = /^(?:filepath|path)\s*\.\s*Join\s*\(/;
  return resolveJoinTail(s, jRe, maskGoLiterals, rec) ?? [];
}

// Multi-line O(N) Go assignment extractor supporting:
// - single/multi-line `:=` and `=` (`bin :=\n  "git"`, `bin := "g" +\n  "it"`)
// - `const (...)` and `var (...)` multi-line blocks
// - inline `{ bin := "git"; ... }` and `if bin := "git"; ok { ... }`
// - `.Path = <expr>` struct field assignments (returned separately)
function parseGoAssignments(stripped, masked) {
  const pairs = [];
  const pathSets = [];
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let constVarBlockDepth = -1;
  const n = masked.length;

  const prevNonSpace = (idx) => {
    let k = idx - 1;
    while (k >= 0 && /\s/.test(masked[k])) k -= 1;
    return k >= 0 ? masked[k] : "";
  };

  for (let i = 0; i < n; i += 1) {
    const ch = masked[i];
    if (ch === "(") {
      if (
        pDepth === 0 &&
        bDepth === 0 &&
        /(?:^|[\s;{}])(?:const|var)\s*$/.test(
          masked.slice(Math.max(0, i - 16), i),
        )
      ) {
        constVarBlockDepth = pDepth + 1;
      }
      pDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (pDepth === constVarBlockDepth) constVarBlockDepth = -1;
      if (pDepth > 0) pDepth -= 1;
      continue;
    }
    if (ch === "[") {
      bDepth += 1;
      continue;
    }
    if (ch === "]") {
      if (bDepth > 0) bDepth -= 1;
      continue;
    }
    if (ch === "{") {
      cDepth += 1;
      continue;
    }
    if (ch === "}") {
      if (cDepth > 0) cDepth -= 1;
      continue;
    }
    const atDeclLevel =
      bDepth === 0 && (pDepth === 0 || pDepth === constVarBlockDepth);
    if (!atDeclLevel) continue;

    let opLen = 0;
    if (ch === ":" && masked[i + 1] === "=") {
      opLen = 2;
    } else if (
      ch === "=" &&
      masked[i + 1] !== "=" &&
      masked[i - 1] !== "!" &&
      masked[i - 1] !== "<" &&
      masked[i - 1] !== ">" &&
      masked[i - 1] !== ":" &&
      masked[i - 1] !== "="
    ) {
      opLen = 1;
    }
    if (!opLen) continue;

    let lhsStart = i - 1;
    while (lhsStart >= 0) {
      const lc = masked[lhsStart];
      if (lc === "\n" || lc === ";" || lc === "{" || lc === "}") break;
      if (lc === "(" && pDepth === constVarBlockDepth) break;
      lhsStart -= 1;
    }
    let lhsRaw = stripped.slice(lhsStart + 1, i).trim();
    const kw = /^(?:const|var|if|for)\s+/.exec(lhsRaw);
    if (kw) lhsRaw = lhsRaw.slice(kw[0].length).trim();

    let r = i + opLen;
    while (r < n && /\s/.test(masked[r])) r += 1;
    const rhsStart = r;
    let rp = 0;
    let rb = 0;
    let rc = 0;
    while (r < n) {
      const rcCh = masked[r];
      if (rcCh === "(") rp += 1;
      else if (rcCh === ")") {
        if (rp === 0) break;
        rp -= 1;
      } else if (rcCh === "[") rb += 1;
      else if (rcCh === "]") {
        if (rb === 0) break;
        rb -= 1;
      } else if (rcCh === "{") rc += 1;
      else if (rcCh === "}") {
        if (rc === 0) break;
        rc -= 1;
      } else if (rp === 0 && rb === 0 && rc === 0) {
        if (rcCh === ";") break;
        if (rcCh === "\n") {
          const prev = prevNonSpace(r);
          if (prev !== "+" && prev !== ",") break;
        }
      }
      r += 1;
    }
    const rhsRaw = stripped.slice(rhsStart, r).trim();
    if (!rhsRaw) continue;

    if (opLen === 1 && /\.[ \t]*Path$/.test(lhsRaw)) {
      pathSets.push({ pos: lhsStart + 1, lhs: lhsRaw, rhs: rhsRaw });
      i += opLen - 1;
      continue;
    }

    const lhsNames = lhsRaw
      .split(",")
      .map((x) => x.trim().split(/\s+/)[0])
      .filter((name) => /^[A-Za-z_]\w*$/.test(name) && name !== "_");
    const rhsItems = splitTopLevelOp(rhsRaw, ",");
    if (lhsNames.length && lhsNames.length === rhsItems.length) {
      for (let k = 0; k < lhsNames.length; k += 1) {
        pairs.push([lhsNames[k], rhsItems[k].trim()]);
      }
    }
    i += opLen - 1;
  }
  return { pairs, pathSets };
}

export const collectGoStringBindings = (rawSources) =>
  propagateBindings(
    rawSources.flatMap((r) => {
      const stripped = stripGoComments(r);
      return parseGoAssignments(stripped, maskGoLiterals(stripped)).pairs;
    }),
    resolveGoStringCandidates,
  );

function parseGoExecImports(stripped, masked) {
  const execAliases = new Set();
  const vmAliases = new Set();
  const sysAliases = new Set();
  const osAliases = new Set();
  let dotExec = false;
  let dotSys = false;
  let dotOs = false;
  const check = (alias, pkg) => {
    if (alias === "_") return;
    if (pkg === "os/exec") {
      if (alias === ".") dotExec = true;
      else execAliases.add(alias || "exec");
    } else if (pkg.endsWith("/internal/voicemedia")) {
      if (alias !== ".") vmAliases.add(alias || "voicemedia");
    } else if (
      pkg === "syscall" ||
      pkg === "golang.org/x/sys/unix" ||
      pkg === "golang.org/x/sys/windows"
    ) {
      if (alias === ".") dotSys = true;
      else sysAliases.add(alias || pkg.slice(pkg.lastIndexOf("/") + 1));
    } else if (pkg === "os") {
      if (alias === ".") dotOs = true;
      else osAliases.add(alias || "os");
    }
  };
  const specRe = /^\s*(?:([A-Za-z_.][\w]*)\s+)?["`']([^"`'\n]+)["`']/;
  for (const m of stripped.matchAll(
    /\bimport\s+(?:\(([\s\S]*?)\)|(?:([A-Za-z_.][\w]*)\s+)?["`']([^"`'\n]+)["`'])/g,
  )) {
    if (masked[m.index] !== stripped[m.index]) continue;
    if (m[1] === undefined) check(m[2] ?? "", m[3]);
    else {
      for (const ln of m[1].split(/[\n;]/)) {
        const sm = specRe.exec(ln);
        if (sm) check(sm[1] ?? "", sm[2]);
      }
    }
  }
  return {
    execAliases,
    vmAliases,
    sysAliases,
    osAliases,
    dotExec,
    dotSys,
    dotOs,
  };
}

function goSliceStrings(expr, sliceMap, bindings) {
  const s = unwrapOuterParens(expr)
    .replace(/\.\.\.$/, "")
    .trim();
  const src = /^[A-Za-z_]\w*$/.test(s) && sliceMap.has(s) ? sliceMap.get(s) : s;
  const m = /^\[\s*\]\s*string\s*\{/.exec(src);
  if (!m) return resolveGoStringCandidates(expr, bindings);
  const o = m[0].length - 1;
  const c = findBalanced(maskGoLiterals(src), o, "{", "}");
  if (c < 0) return [];
  return splitTopLevelOp(src.slice(o + 1, c), ",").flatMap((el) =>
    resolveGoStringCandidates(el, bindings),
  );
}

export function scanGoGitSpawns(rawSource, pkgBindings = new Map()) {
  const stripped = stripGoComments(rawSource);
  const masked = maskGoLiterals(stripped);
  const {
    execAliases,
    vmAliases,
    sysAliases,
    osAliases,
    dotExec,
    dotSys,
    dotOs,
  } = parseGoExecImports(stripped, masked);
  const { pairs: localPairs, pathSets } = parseGoAssignments(stripped, masked);
  const bindings = propagateBindings(
    localPairs,
    resolveGoStringCandidates,
    pkgBindings,
  );
  const sliceMap = new Map();
  for (const [name, rhs] of localPairs) {
    if (/^\[\s*\]\s*string\s*\{/.test(unwrapOuterParens(rhs))) {
      sliceMap.set(name, unwrapOuterParens(rhs));
    }
  }

  const hits = [];
  const push = (pos, callee, binRaw) =>
    hits.push({
      line: lineAt(rawSource, pos),
      callee,
      binRaw,
      matchIndex: pos,
    });

  // Catch <ident>.Path = "git" / bin even without explicit os/exec import.
  for (const ps of pathSets) {
    if (resolveGoStringCandidates(ps.rhs, bindings).some(isGitBinaryName)) {
      push(ps.pos, `${ps.lhs} = ...`, ps.rhs);
    }
  }

  if (
    !execAliases.size &&
    !vmAliases.size &&
    !sysAliases.size &&
    !osAliases.size &&
    !dotExec &&
    !dotSys &&
    !dotOs
  ) {
    return hits.sort((a, b) => a.matchIndex - b.matchIndex);
  }

  const fnAliases = new Map();
  const sysFns = new Set(["Exec", "ForkExec", "StartProcess"]);
  for (const [name, rhs] of localPairs) {
    const clean = unwrapOuterParens(rhs);
    for (const a of execAliases) {
      if (clean === `${a}.Command`) fnAliases.set(name, 0);
      else if (clean === `${a}.CommandContext`) fnAliases.set(name, 1);
    }
    for (const vm of vmAliases) {
      if (clean === `${vm}.NewCommandContext`) fnAliases.set(name, 1);
    }
    for (const sa of sysAliases) {
      for (const sf of sysFns) {
        if (clean === `${sa}.${sf}`) fnAliases.set(name, 0);
      }
      if (clean === `${sa}.CreateProcess`) fnAliases.set(name, "create");
    }
    for (const oa of osAliases) {
      if (clean === `${oa}.StartProcess`) fnAliases.set(name, 0);
    }
    if (dotExec && clean === "Command") fnAliases.set(name, 0);
    if (dotExec && clean === "CommandContext") fnAliases.set(name, 1);
    if (dotSys && sysFns.has(clean)) fnAliases.set(name, 0);
    if (dotSys && clean === "CreateProcess") fnAliases.set(name, "create");
    if (dotOs && clean === "StartProcess") fnAliases.set(name, 0);
  }

  const scanCalls = (re, nameOf, idxOf, skipDot = false) => {
    for (const m of masked.matchAll(re)) {
      const prev = skipDot ? masked.slice(0, m.index).trimEnd() : "";
      if (skipDot && (prev.endsWith(".") || /\bfunc\s+$/.test(prev))) continue;
      const args = readArgs(stripped, masked, m.index + m[0].length - 1);
      const spec = idxOf(m);
      if (spec === "create") {
        if (!args || !args.length) continue;
        const a0 = args[0]?.trim() ?? "";
        const a1 = args[1]?.trim() ?? "";
        const hit0 = resolveGoStringCandidates(a0, bindings).some(
          isGitBinaryName,
        );
        const hit1 = resolveGoStringCandidates(a1, bindings).some(
          (v) => isGitBinaryName(v) || isGitShellCommand(v),
        );
        if (hit0 || hit1) push(m.index, nameOf(m), hit0 ? a0 : a1);
        continue;
      }
      const idx = spec;
      if (!args || args.length <= idx) continue;
      const binRaw = args[idx].trim();
      const cs = resolveGoStringCandidates(binRaw, bindings);
      const hit =
        cs.some(isGitBinaryName) ||
        (cs.some(isShellBinaryName) &&
          args
            .slice(idx + 1)
            .some((a) =>
              goSliceStrings(a, sliceMap, bindings).some((v) =>
                isGitShellCommand(v),
              ),
            ));
      if (hit) push(m.index, nameOf(m), binRaw);
    }
  };

  for (const a of execAliases) {
    const ea = escapeRegex(a);
    scanCalls(
      new RegExp(`\\b${ea}\\.(Command|CommandContext)\\s*\\(`, "g"),
      (m) => `${a}.${m[1]}`,
      (m) => (m[1] === "CommandContext" ? 1 : 0),
    );
    for (const m of masked.matchAll(new RegExp(`\\b${ea}\\.Cmd\\s*\\{`, "g"))) {
      const o = m.index + m[0].length - 1;
      const c = findBalanced(masked, o, "{", "}");
      if (c < 0) continue;
      for (const f of splitTopLevelOp(stripped.slice(o + 1, c), ",")) {
        const pm = /^\s*Path\s*:\s*([\s\S]+)$/.exec(f);
        if (
          pm &&
          resolveGoStringCandidates(pm[1], bindings).some(isGitBinaryName)
        ) {
          push(m.index, `${a}.Cmd{Path:...}`, pm[1].trim());
        }
      }
    }
  }
  for (const vm of vmAliases) {
    scanCalls(
      new RegExp(`\\b${escapeRegex(vm)}\\.NewCommandContext\\s*\\(`, "g"),
      () => `${vm}.NewCommandContext`,
      () => 1,
    );
  }
  for (const sa of sysAliases) {
    scanCalls(
      new RegExp(
        `\\b${escapeRegex(sa)}\\.(Exec|ForkExec|StartProcess|CreateProcess)\\s*\\(`,
        "g",
      ),
      (m) => `${sa}.${m[1]}`,
      (m) => (m[1] === "CreateProcess" ? "create" : 0),
    );
  }
  for (const oa of osAliases) {
    scanCalls(
      new RegExp(`\\b${escapeRegex(oa)}\\.StartProcess\\s*\\(`, "g"),
      () => `${oa}.StartProcess`,
      () => 0,
    );
  }
  if (dotExec) {
    scanCalls(
      /\b(Command|CommandContext)\s*\(/g,
      (m) => m[1],
      (m) => (m[1] === "CommandContext" ? 1 : 0),
      true,
    );
  }
  if (dotSys) {
    scanCalls(
      /\b(Exec|ForkExec|StartProcess|CreateProcess)\s*\(/g,
      (m) => m[1],
      (m) => (m[1] === "CreateProcess" ? "create" : 0),
      true,
    );
  }
  if (dotOs) {
    scanCalls(
      /\bStartProcess\s*\(/g,
      () => "StartProcess",
      () => 0,
      true,
    );
  }
  for (const [alias, spec] of fnAliases.entries()) {
    scanCalls(
      new RegExp(`\\b${escapeRegex(alias)}\\s*\\(`, "g"),
      () => alias,
      () => spec,
      true,
    );
  }
  return hits.sort((a, b) => a.matchIndex - b.matchIndex);
}

// --- Go file loader, top-level var/slice extractor & live-match utilities ---

export function extractGoTopLevelVarBody(stripped, masked, varName) {
  const re = new RegExp(
    `(?:^|\\n)var\\s+${escapeRegex(varName)}\\s*(?:\\[\\s*\\]\\s*string)?\\s*=\\s*(?:\\[\\s*\\]\\s*string)?\\s*\\{`,
    "g",
  );
  for (const m of masked.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const close = findBalanced(masked, open, "{", "}");
    if (close < 0) continue;
    const liveRawBody = stripped.slice(open, close + 1);
    const liveCodeBody = maskGoLiterals(liveRawBody);
    return { liveRawBody, liveCodeBody };
  }
  return null;
}

export function loadGoFileChecked(repoRoot, relPath, fail) {
  const abs = path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) {
    fail(relPath, "Required Go security file is missing.");
    return null;
  }
  const raw = fs.readFileSync(abs, "utf8");
  const stripped = stripGoComments(raw);
  const liveStripped = stripDeadFalseBranchesStrict(stripped, "go");
  const liveMasked = maskGoLiterals(liveStripped);
  const fns = extractGoFunctions(raw).map((fn) => {
    const liveRawBody = stripDeadFalseBranchesStrict(fn.rawBody, "go");
    return { ...fn, liveRawBody, liveCodeBody: maskGoLiterals(liveRawBody) };
  });
  return {
    relPath,
    raw,
    stripped,
    masked: maskGoLiterals(stripped),
    liveStripped,
    liveMasked,
    fns,
  };
}

export const findGoFn = (fns, name, re = null) =>
  fns.find((f) => f.name === name && (!re || re.test(f.receiver ?? ""))) ??
  null;

export function hasLiveFileMatch(rawText, maskedText, pat) {
  if (!rawText || !maskedText) return false;
  const f = pat.flags.includes("g") ? pat.flags : `${pat.flags}g`;
  for (const m of rawText.matchAll(new RegExp(pat.source, f))) {
    const end = m.index + m[0].length;
    if (
      maskedText[m.index] === rawText[m.index] &&
      maskedText[end - 1] === rawText[end - 1]
    ) {
      return true;
    }
  }
  return false;
}

export const hasLiveGoMatch = (fn, pat) =>
  Boolean(fn) && hasLiveFileMatch(fn.liveRawBody, fn.liveCodeBody, pat);

export const hasLiveGoCalls = (fn, names) =>
  Boolean(fn) &&
  names
    .split(" ")
    .every((n) =>
      new RegExp(`\\b${escapeRegex(n)}\\s*\\(`).test(fn.liveCodeBody),
    );

export function findAllCalls(liveRaw, liveCode, fnName) {
  if (!liveRaw || !liveCode) return [];
  const out = [];
  const re = new RegExp(`\\b${escapeRegex(fnName)}\\s*\\(`, "g");
  for (const m of liveCode.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const args = readArgs(liveRaw, liveCode, open);
    if (args) out.push({ index: m.index, open, args });
  }
  return out;
}

// --- Non-decoy Go ordering & guard checkers (Surfaces B & C) ---

export function checkTeamHubPrecheckClausesOrder(pol, relPath, failC) {
  const fn = findGoFn(pol.fns, "runValidatedPrecheckClauses");
  if (!fn) {
    failC(relPath, "Missing runValidatedPrecheckClauses() (#3407).");
    return;
  }
  const sinks = findAllCalls(
    fn.liveRawBody,
    fn.liveCodeBody,
    "buildDirectPrecheckCommand",
  );
  if (!sinks.length) {
    failC(
      relPath,
      "runValidatedPrecheckClauses() missing buildDirectPrecheckCommand() (#3407).",
    );
    return;
  }
  const firstSink = sinks[0];
  const argsVar = firstSink.args[1]?.trim() ?? "";
  if (!/^[A-Za-z_]\w*$/.test(argsVar)) {
    failC(
      relPath,
      "runValidatedPrecheckClauses() must pass hardened args variable to buildDirectPrecheckCommand() (#3407).",
    );
    return;
  }
  const av = escapeRegex(argsVar);
  const filtersOk =
    hasGuardedReturnBefore(
      fn.liveCodeBody,
      new RegExp(
        `\\bif\\s+!\\s*gitPrecheckFiltersSafe\\s*\\([^\\n{]*\\b${av}\\b[^\\n{]*\\)\\s*\\{`,
        "g",
      ),
      firstSink.index,
    ) >= 0;
  const rtMatch = new RegExp(
    `\\b([A-Za-z_]\\w*)\\s*:=\\s*verifyConfinedGitRuntimePolicy\\s*\\([^\\n{]*\\b${av}\\b`,
  ).exec(fn.liveCodeBody);
  const runtimeOk =
    Boolean(rtMatch) &&
    rtMatch.index < firstSink.index &&
    hasGuardedReturnBefore(
      fn.liveCodeBody,
      new RegExp(
        `\\bif\\s+!\\s*${escapeRegex(rtMatch[1])}\\.allowed\\s*\\{`,
        "g",
      ),
      firstSink.index,
    ) >= 0;
  const hardenMatch = new RegExp(
    `\\b${av}\\s*=\\s*hardenGitPrecheckArgsWithOptions\\s*\\(\\s*${av}\\b`,
  ).exec(fn.liveCodeBody);
  const hardenOk = Boolean(hardenMatch) && hardenMatch.index < firstSink.index;
  const allSinksUseArgs = sinks.every((s) => s.args[1]?.trim() === argsVar);
  if (!filtersOk || !runtimeOk || !hardenOk || !allSinksUseArgs) {
    failC(
      relPath,
      "runValidatedPrecheckClauses() must enforce guarded gitPrecheckFiltersSafe, verifyConfinedGitRuntimePolicy, and hardenGitPrecheckArgsWithOptions before every buildDirectPrecheckCommand() (#3407).",
    );
  }
}

export function checkHarnessSkillsReadOrder(hsFile, failW) {
  const fn = findGoFn(hsFile.fns, "readConfinedSkillManifestChecked");
  if (!fn) return;
  const openMatch =
    /\b([A-Za-z_]\w*)\s*,\s*err\s*:=\s*[A-Za-z_]\w*\.OpenFile\s*\(/.exec(
      fn.liveCodeBody,
    );
  const reads = findAllCalls(fn.liveRawBody, fn.liveCodeBody, "io.ReadAll");
  const checks = findAllCalls(
    fn.liveRawBody,
    fn.liveCodeBody,
    "verifySingleLinkFile",
  );
  if (!openMatch || !reads.length || !checks.length) {
    failW(
      hsFile.relPath,
      "readConfinedSkillManifestChecked() missing OpenFile/verifySingleLinkFile/io.ReadAll (#3425).",
    );
    return;
  }
  const fv = escapeRegex(openMatch[1]);
  const firstRead = reads[0].index;
  const guardBefore =
    hasGuardedReturnBefore(
      fn.liveCodeBody,
      new RegExp(
        `(?:\\bif\\s+err\\s*:=\\s*verifySingleLinkFile\\s*\\(\\s*${fv}\\s*\\)\\s*;\\s*err\\s*!=\\s*nil|\\berr\\s*:?=\\s*verifySingleLinkFile\\s*\\(\\s*${fv}\\s*\\)\\s*[;\\n]+\\s*if\\s+err\\s*!=\\s*nil)\\s*\\{`,
        "g",
      ),
      firstRead,
    ) >= 0;
  const anyAfterRead = checks.some((c) => c.index >= firstRead);
  const allValidArg = checks.every((c) => c.args[0]?.trim() === openMatch[1]);
  if (!guardBefore || anyAfterRead || !allValidArg) {
    failW(
      hsFile.relPath,
      "readConfinedSkillManifestChecked() must guard verifySingleLinkFile(file) before every io.ReadAll() with no post-read or decoy handle checks (#3425).",
    );
  }
}

export function checkInspectOrderInvariants(insFile, failW) {
  const openFn = findGoFn(insFile.fns, "openOwnedAndPrivateSkillDir");
  if (openFn) {
    const relM = /\b([A-Za-z_]\w*)\s*,\s*err\s*:=\s*filepath\.Rel\s*\(/.exec(
      openFn.liveCodeBody,
    );
    const opens = findAllCalls(
      openFn.liveRawBody,
      openFn.liveCodeBody,
      "openSkillDir",
    );
    const rv = relM ? escapeRegex(relM[1]) : "";
    const guardIdx =
      relM && opens.length
        ? hasGuardedReturnBefore(
            openFn.liveCodeBody,
            new RegExp(
              `\\bif\\s+hasUnsafeSkillPathInRelPath\\s*\\(\\s*${rv}\\s*\\)\\s*\\{`,
              "g",
            ),
            opens[0].index,
          )
        : -1;
    if (!relM || !opens.length || guardIdx < relM.index) {
      failW(
        insFile.relPath,
        "openOwnedAndPrivateSkillDir() must guard hasUnsafeSkillPathInRelPath(relative) before every openSkillDir() (#3425).",
      );
    }
  }
  const colFn = findGoFn(insFile.fns, "collectFilesFromDir");
  if (colFn) {
    const relM =
      /\b([A-Za-z_]\w*)\s*,\s*[A-Za-z_]\w*\s*:=\s*filepath\.Rel\s*\(/.exec(
        colFn.liveCodeBody,
      );
    const vals = findAllCalls(
      colFn.liveRawBody,
      colFn.liveCodeBody,
      "validateRelativePath",
    );
    const recs = findAllCalls(
      colFn.liveRawBody,
      colFn.liveCodeBody,
      "collectFilesFromDir",
    );
    const files = findAllCalls(
      colFn.liveRawBody,
      colFn.liveCodeBody,
      "collectSingleFileEntry",
    );
    const rv = relM?.[1] ?? "";
    const hasBoundValBeforeRec =
      Boolean(rv) &&
      recs.length > 0 &&
      vals.some((v) => v.args[0]?.trim() === rv && v.index < recs[0].index);
    const recBeforeAllFiles =
      recs.length > 0 &&
      files.length > 0 &&
      recs[recs.length - 1].index < files[0].index;
    if (!hasBoundValBeforeRec || !recBeforeAllFiles) {
      failW(
        insFile.relPath,
        "collectFilesFromDir() must enforce validateRelativePath(relative) < recursive collectFilesFromDir() < every collectSingleFileEntry() (#3425).",
      );
    }
  }
}
