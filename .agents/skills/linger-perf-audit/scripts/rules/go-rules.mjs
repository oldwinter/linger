import {
  isIgnored,
  isTestPath,
  lineNumberAt,
  makeFinding,
  stripGoSource,
} from "../lib/walk.mjs";

const def = (id, severity, description) => ({
  id,
  domain: "go",
  severity,
  description,
});

export const GO_RULES = [
  def(
    "go-unbounded-read",
    "error",
    "Flag unbounded io.ReadAll, ReadBytes, or ReadString calls lacking an explicit size cap.",
  ),
  def(
    "go-time-after-in-loop",
    "error",
    "Flag time.After inside Go for loops where timers accumulate until expiry.",
  ),
  def(
    "go-time-tick",
    "error",
    "Flag unstoppable time.Tick calls that permanently leak tickers.",
  ),
  def(
    "go-http-client-no-timeout",
    "warn",
    "Flag http.DefaultClient or &http.Client{} literals missing Timeout.",
  ),
  def(
    "go-tx-external-io",
    "warn",
    "Flag outbound HTTP or net.Dial calls inside TeamHub database transaction blocks.",
  ),
];

const BY_ID = Object.fromEntries(GO_RULES.map((rule) => [rule.id, rule]));
const CMD_TOOL_RE = /(?:^|\/)cmd\/[^/]*-tool\//;
const BOUNDED_EXPR_RE =
  /\b(?:io\.LimitReader|http\.MaxBytesReader|strings\.NewReader|bytes\.NewReader|bytes\.NewBuffer|limited\w*|limitReader\w*)\b/i;
const BODY_ARG_RE = /^\s*[A-Za-z_]\w*\.Body\s*$/;
const TX_START_RE = /\b(?:BeginTx|WithTx|BeginFunc)\s*\(/g;
const EXT_IO_RE =
  /\b(?:http\.NewRequest(?:WithContext)?|net\.Dial(?:Context|Timeout)?)\s*\(|\.\s*Do\s*\(/g;

function extractBalanced(text, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === openChar) depth += 1;
    else if (text[i] === closeChar && --depth === 0) {
      return { body: text.slice(openIndex + 1, i), end: i };
    }
  }
  return null;
}

function addFinding(ctx, ruleId, line, msg, tip) {
  if (!isIgnored(ctx.rawLines, line, ruleId)) {
    ctx.findings.push(makeFinding(BY_ID[ruleId], ctx.file, line, msg, tip));
  }
}

function scanUnboundedReads(ctx) {
  if (CMD_TOOL_RE.test(ctx.file)) return;
  const lines = ctx.stripped.split("\n");
  for (const match of ctx.stripped.matchAll(
    /\bio\.ReadAll\s*\(|(\w+)\s*\.\s*(?:ReadBytes|ReadString)\s*\(/g,
  )) {
    const line = lineNumberAt(ctx.stripped, match.index);
    const paren = ctx.stripped.indexOf("(", match.index);
    const arg =
      extractBalanced(ctx.stripped, paren, "(", ")")?.body.trim() ?? "";
    const isReadAll = match[0].startsWith("io.ReadAll");
    const winLines = lines.slice(Math.max(0, line - 13), line + 1);
    const win = winLines.join("\n");
    if (BOUNDED_EXPR_RE.test(arg)) continue;
    if (isReadAll && BODY_ARG_RE.test(arg)) {
      if (/\bhttp\.MaxBytesReader\s*\(/.test(win)) continue;
    } else if (isReadAll && BOUNDED_EXPR_RE.test(win)) {
      continue;
    } else if (!isReadAll) {
      const recv = match[1] ?? "";
      if (
        /limit/i.test(recv) ||
        winLines.some((l) => l.includes(recv) && BOUNDED_EXPR_RE.test(l))
      ) {
        continue;
      }
    }
    const op = isReadAll
      ? "io.ReadAll"
      : match[0]
          .split(".")
          .at(-1)
          .replace(/\s*\($/, "");
    addFinding(
      ctx,
      "go-unbounded-read",
      line,
      `Unbounded ${op} call without io.LimitReader or http.MaxBytesReader guard.`,
      "Wrap the reader with io.LimitReader or http.MaxBytesReader, or use a bounded ReadSlice loop.",
    );
  }
}

function scanTimeAfterAndTick(ctx, enabled) {
  if (enabled.has("go-time-tick")) {
    for (const match of ctx.stripped.matchAll(/\btime\.Tick\s*\(/g)) {
      addFinding(
        ctx,
        "go-time-tick",
        lineNumberAt(ctx.stripped, match.index),
        "time.Tick creates an unstoppable ticker that leaks memory.",
        "Replace with time.NewTicker and call defer ticker.Stop().",
      );
    }
  }
  if (!enabled.has("go-time-after-in-loop")) return;
  let depth = 0;
  let pendingFor = false;
  let pendingFunc = false;
  const loopDepths = [];
  const funcDepths = [];
  const lines = ctx.stripped.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i];
    if (/\bfor\b/.test(text)) pendingFor = true;
    if (/\bfunc\b/.test(text)) pendingFunc = true;
    const minFunc = funcDepths.at(-1) ?? 0;
    if (
      loopDepths.some((d) => d > minFunc) &&
      /\btime\.After\s*\(/.test(text)
    ) {
      addFinding(
        ctx,
        "go-time-after-in-loop",
        i + 1,
        "time.After inside a for loop allocates a new live timer each iteration.",
        "Create a reusable time.NewTimer before the loop with defer timer.Stop() and Reset.",
      );
    }
    for (const ch of text) {
      if (ch === "{") {
        depth += 1;
        if (pendingFunc) {
          funcDepths.push(depth);
          pendingFunc = false;
        }
        if (pendingFor) {
          loopDepths.push(depth);
          pendingFor = false;
        }
      } else if (ch === "}") {
        while (loopDepths.at(-1) >= depth) loopDepths.pop();
        while (funcDepths.at(-1) >= depth) funcDepths.pop();
        depth = Math.max(0, depth - 1);
      }
    }
  }
}

function scanHttpClients(ctx) {
  const lines = ctx.stripped.split("\n");
  for (const match of ctx.stripped.matchAll(/\bhttp\.DefaultClient\b/g)) {
    addFinding(
      ctx,
      "go-http-client-no-timeout",
      lineNumberAt(ctx.stripped, match.index),
      "http.DefaultClient has no request timeout and can hang goroutines indefinitely.",
      "Construct a dedicated &http.Client{Timeout: ...} or pass a bounded request context.",
    );
  }
  for (const match of ctx.stripped.matchAll(/\bhttp\.Client\s*\{/g)) {
    const brace = ctx.stripped.indexOf("{", match.index);
    const block = extractBalanced(ctx.stripped, brace, "{", "}");
    if (!block || /\bTimeout\s*:/.test(block.body)) continue;
    const line = lineNumberAt(ctx.stripped, match.index);
    const assign = /([A-Za-z_]\w*)\s*:?=\s*&?\s*http\.Client\s*\{/.exec(
      lines[line - 1] ?? "",
    );
    if (assign) {
      const rest = lines
        .slice(line, line + 8)
        .join("\n")
        .split(/\bfunc\b/)[0];
      if (new RegExp(`\\b${assign[1]}\\.Timeout\\s*=`).test(rest)) continue;
    }
    addFinding(
      ctx,
      "go-http-client-no-timeout",
      line,
      "http.Client literal does not configure a Timeout.",
      "Set Timeout on http.Client (or annotate intentionally unbounded streaming clients).",
    );
  }
}

function scanTxExternalIo(ctx) {
  if (!ctx.file.startsWith("apps/teamhub/internal/")) return;
  for (const match of ctx.stripped.matchAll(TX_START_RE)) {
    let start = match.index;
    let end = Math.min(ctx.stripped.length, match.index + 2400);
    if (!match[0].startsWith("BeginTx")) {
      const brace = ctx.stripped.indexOf("{", match.index);
      const closure =
        brace !== -1 ? extractBalanced(ctx.stripped, brace, "{", "}") : null;
      if (!closure) continue;
      start = brace;
      end = closure.end;
    } else {
      const commit = ctx.stripped.indexOf(".Commit(", match.index);
      if (commit !== -1 && commit < end) end = commit;
    }
    for (const ioMatch of ctx.stripped.slice(start, end).matchAll(EXT_IO_RE)) {
      addFinding(
        ctx,
        "go-tx-external-io",
        lineNumberAt(ctx.stripped, start + ioMatch.index),
        "Outbound network I/O detected inside a PostgreSQL transaction scope.",
        "Move HTTP/RPC calls outside BeginTx/WithTx so DB connections are not pinned across I/O.",
      );
      break;
    }
  }
}

const GO_FAST_RE =
  /ReadAll|ReadBytes|ReadString|time\.After|time\.Tick|http\.(?:Default)?Client|BeginTx|WithTx|BeginFunc/;

export function runGoRules(file, source, enabledRules) {
  if (!file.endsWith(".go") || isTestPath(file) || !GO_FAST_RE.test(source)) {
    return [];
  }
  const enabled = new Set(enabledRules);
  const ctx = {
    file,
    rawLines: source.split("\n"),
    stripped: stripGoSource(source),
    findings: [],
  };
  if (enabled.has("go-unbounded-read")) scanUnboundedReads(ctx);
  scanTimeAfterAndTick(ctx, enabled);
  if (enabled.has("go-http-client-no-timeout")) scanHttpClients(ctx);
  if (enabled.has("go-tx-external-io")) scanTxExternalIo(ctx);
  return ctx.findings;
}
