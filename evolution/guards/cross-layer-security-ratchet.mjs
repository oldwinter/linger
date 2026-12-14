#!/usr/bin/env node
// Pure Node.js cross-layer and cross-language anti-regression ratchets:
// - Guard 17: Cross-platform IPv6 SSRF parity across Go, TypeScript, Kotlin (#1153 / #1126 / #1179)
// - Guard 18: TS <-> Go TeamHub CLI -o/--output permission guard parity (#1150 / #1174)
// - Guard 19: APFS symlink isolation & webhook delivery redaction boundaries (#1152 / #1151)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_FALLBACK = path.resolve(HERE, "../..");
const BASELINES_JSON = path.join(HERE, "ratchet-baselines.json");

function extractLiteralObjectBlock(source, anchorToken) {
  const start = source.indexOf(anchorToken);
  if (start < 0) return null;
  const eq = source.indexOf("=", start);
  const open = source.indexOf("{", eq >= 0 ? eq : start);
  if (open < 0) return null;
  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

function isOutputFlag(flag) {
  const lower = flag.trim().toLowerCase();
  return (
    lower === "-o" ||
    lower === "--output" ||
    lower === "--output-file" ||
    lower.endsWith("-output")
  );
}

function parseTsOutputJudgeFlags(tsSource) {
  const block = extractLiteralObjectBlock(
    tsSource,
    "explicitCommandJudgeFlags",
  );
  if (!block) return null;
  const out = {};
  const entryRe = /"([^"]+)"\s*:\s*\[([^\]]*)\]/g;
  let m;
  while ((m = entryRe.exec(block)) !== null) {
    const cmd = m[1].trim().toLowerCase();
    const flags = Array.from(m[2].matchAll(/["']([^"']+)["']/g))
      .map((item) => item[1].trim().toLowerCase())
      .filter(isOutputFlag)
      .sort();
    if (flags.length > 0) {
      out[cmd] = flags;
    }
  }
  return out;
}

function parseGoOutputFlagCommands(goSource) {
  const anchor = goSource.indexOf("defaultTeamHubOutputFlagCommands");
  if (anchor < 0) return null;
  const mapOpenRe = /map\[string\]\[\]string\s*\{/g;
  mapOpenRe.lastIndex = anchor;
  const header = mapOpenRe.exec(goSource);
  if (!header) return null;
  const openIdx = header.index + header[0].length - 1;
  let depth = 0;
  let block = null;
  for (let i = openIdx; i < goSource.length; i += 1) {
    if (goSource[i] === "{") depth += 1;
    else if (goSource[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        block = goSource.slice(openIdx, i + 1);
        break;
      }
    }
  }
  if (!block) return null;
  const out = {};
  const entryRe = /"([^"]+)"\s*:\s*\{([^}]*)\}/g;
  let m;
  while ((m = entryRe.exec(block)) !== null) {
    const cmd = m[1].trim().toLowerCase();
    const flags = Array.from(m[2].matchAll(/"([^"]+)"/g))
      .map((item) => item[1].trim().toLowerCase())
      .sort();
    out[cmd] = flags;
  }
  return out;
}

function evaluateGoIpv6PrefixCoverage(goStripped, allowNetaddrDelegation) {
  if (
    allowNetaddrDelegation &&
    /\b(?:netaddr\.(?:IsPublicIP|IsDisallowedMetadataOrSpecial|IsRestricted)|(?:netguard|ng)\.(?:IsPublicIP|IsDisallowedIP))\s*\(/.test(
      goStripped,
    )
  ) {
    return [];
  }
  const missing = [];
  if (!goStripped.includes('"64:ff9b::/96"')) missing.push("nat64_well_known");
  if (!goStripped.includes('"64:ff9b:1::/48"')) missing.push("nat64_local_use");
  if (!goStripped.includes('"2001::/32"')) missing.push("teredo");
  if (!goStripped.includes('"2002::/16"')) missing.push("6to4");
  if (!goStripped.includes('"fec0::/10"')) missing.push("site_local");
  if (!/\.Zone\(\)\s*!=\s*""/.test(goStripped)) missing.push("zone_id");
  return missing;
}

function evaluateByteIpv6Coverage(rawSrc, lang) {
  // Strip // and /* */ comments before inspecting hex literals so commented-out
  // constants can never satisfy the parity check (#1187).
  const src = stripGoSourceComments(rawSrc);
  const missing = [];
  if (lang === "ts-groups") {
    const hasNat64Base =
      /g0\s*===\s*0x0064\s*&&\s*g1\s*===\s*0xff9b/.test(src) &&
      /g2\s*===\s*0\s*&&\s*g3\s*===\s*0\s*&&\s*g4\s*===\s*0\s*&&\s*g5\s*===\s*0/.test(
        src,
      );
    const hasNat64Local =
      /g0\s*===\s*0x0064\s*&&\s*g1\s*===\s*0xff9b[\s\S]{0,160}g2\s*===\s*0x0001/.test(
        src,
      );
    const hasTeredo = /g0\s*===\s*0x2001\s*&&\s*g1\s*===\s*0x0000/.test(src);
    const has6to4 = /g0\s*===\s*0x2002/.test(src);
    const hasSiteLocal = /\(g0\s*&\s*0xffc0\)\s*===\s*0xfec0/.test(src);

    if (!hasNat64Base) missing.push("nat64_well_known");
    if (!hasNat64Local) missing.push("nat64_local_use");
    if (!hasTeredo) missing.push("teredo");
    if (!has6to4) missing.push("6to4");
    if (!hasSiteLocal) missing.push("site_local");
    return missing;
  }

  const hasNat64Base =
    /0x00[\s\S]{0,60}0x64[\s\S]{0,60}0xff[\s\S]{0,60}0x9b/.test(src);
  const hasNat64Local =
    /0x00[\s\S]{0,60}0x64[\s\S]{0,60}0xff[\s\S]{0,60}0x9b[\s\S]{0,80}0x00[\s\S]{0,60}0x01/.test(
      src,
    );
  const hasTeredo =
    lang === "kt"
      ? /b\[0\]\s*==\s*0x20[\s\S]{0,30}b\[1\]\s*==\s*0x01[\s\S]{0,30}b\[2\]\s*==\s*0x00[\s\S]{0,30}b\[3\]\s*==\s*0x00/.test(
          src,
        )
      : /bytes\[0\]\s*===\s*0x20[\s\S]{0,30}bytes\[1\]\s*===\s*0x01[\s\S]{0,30}bytes\[2\]\s*===\s*0x00[\s\S]{0,30}bytes\[3\]\s*===\s*0x00/.test(
          src,
        );
  const has6to4 =
    lang === "kt"
      ? /b\[0\]\s*==\s*0x20\s*&&\s*b\[1\]\s*==\s*0x02/.test(src)
      : /bytes\[0\]\s*===\s*0x20\s*&&\s*bytes\[1\]\s*===\s*0x02/.test(src);
  const hasSiteLocal =
    lang === "kt"
      ? /0xfe[\s\S]{0,40}0xc0[\s\S]{0,20}==\s*0xc0/.test(src)
      : /0xfe[\s\S]{0,40}0xc0[\s\S]{0,20}===\s*0xc0/.test(src);

  if (!hasNat64Base) missing.push("nat64_well_known");
  if (!hasNat64Local) missing.push("nat64_local_use");
  if (!hasTeredo) missing.push("teredo");
  if (!has6to4) missing.push("6to4");
  if (!hasSiteLocal) missing.push("site_local");
  return missing;
}

function extractScopedGoSlice(goStripped, scope) {
  if (!scope) return goStripped;
  const parts = [];
  for (const fnName of scope.functions ?? []) {
    const body = readGoFnBlock(goStripped, fnName);
    if (body) parts.push(body);
  }
  for (const varName of scope.vars ?? []) {
    const block = extractLiteralObjectBlock(goStripped, varName);
    if (block) parts.push(block);
  }
  return parts.length > 0 ? parts.join("\n") : goStripped;
}

function stripZoneIfBlocks(goBody) {
  let out = goBody;
  const zoneIfRe =
    /\bif\s+[^{]*strings\.Contains\s*\([^,]+,\s*"%"\s*\)[^{]*\{/g;
  const spans = [];
  let m;
  while ((m = zoneIfRe.exec(goBody)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 0;
    let quote = null;
    for (let i = openIdx; i < goBody.length; i += 1) {
      const ch = goBody[i];
      if (quote) {
        if (quote !== "`" && ch === "\\") {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          spans.push([m.index, i + 1]);
          break;
        }
      }
    }
  }
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const [start, end] = spans[i];
    out = `${out.slice(0, start)}\n${out.slice(end)}`;
  }
  return out;
}

const DOT_STRIP_EXPR_RE =
  /(?:\bstrings\.Trim(?:Right|Suffix)\s*\([^,\n]+,\s*"\."\s*\)|\bnetaddr\.NormalizeHost\s*\()/;

const TS_KT_DOT_STRIP_RE =
  /(?:\.replace\s*\(\s*\/\\\.\+\$\/[a-z]*\s*,\s*["']["']\s*\)|\.trimEnd\s*\(\s*'\.'\s*\))/;

function readBlockFromHeader(src, headerRegex) {
  const m = headerRegex.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length - 1;
  let parenDepth = 0;
  let braceStart = -1;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      braceStart = i;
      break;
    }
  }
  if (braceStart < 0) return null;
  let depth = 0;
  let quote = null;
  for (let j = braceStart; j < src.length; j += 1) {
    const ch = src[j];
    if (quote) {
      if (quote !== "`" && ch === "\\") {
        j += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  return null;
}

function readTsOrKtFnBlock(strippedSrc, fnName, lang) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (lang === "kt") {
    return readBlockFromHeader(
      strippedSrc,
      new RegExp(`\\bfun\\s+${escaped}\\s*\\(`, "m"),
    );
  }
  return readBlockFromHeader(
    strippedSrc,
    new RegExp(
      `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
      "m",
    ),
  );
}

function goExprStripsTrailingDot(expr, fileStripped, dotStrippedVars) {
  const trimmed = expr.trim();
  if (dotStrippedVars.has(trimmed) || DOT_STRIP_EXPR_RE.test(trimmed)) {
    return true;
  }
  const helperMatch = /\b([A-Za-z_]\w*)\s*\(/.exec(trimmed);
  if (helperMatch) {
    const helperBody = readGoFnBlock(fileStripped, helperMatch[1]);
    if (helperBody && DOT_STRIP_EXPR_RE.test(helperBody)) {
      return true;
    }
  }
  return false;
}

function evaluateGoTrailingDotIpProtection(fileStripped, fnName) {
  const fnBody = readGoFnBlock(fileStripped, fnName);
  if (!fnBody) return false;

  const scanBody = stripZoneIfBlocks(fnBody);
  const parseRe =
    /\b(?:netip\.ParseAddr|net\.ParseIP)\s*\(\s*([^)\n]+(?:\([^)\n]*\))?)\s*\)/g;
  const delegateRe = /\bnetaddr\.Validate(?:Public)?HostSyntax\s*\(/;
  const delegateMatch = delegateRe.exec(scanBody);
  const firstParseMatch = parseRe.exec(scanBody);
  parseRe.lastIndex = 0;

  // Delegation to secguard-go ValidateHostSyntax / ValidatePublicHostSyntax
  // satisfies trailing-dot protection only if it runs BEFORE any ParseAddr call
  // (or when there are no local ParseAddr calls in this function).
  if (
    delegateMatch &&
    (!firstParseMatch || delegateMatch.index < firstParseMatch.index)
  ) {
    return true;
  }

  // Collect assignments and IP parse calls in strict source-index order (#1381)
  // so post-ParseAddr dot stripping (e.g. `host = strings.TrimSuffix(host, ".")`
  // placed AFTER `netip.ParseAddr(host)`) can never satisfy dominance.
  const events = [];
  const assignRe = /\b([A-Za-z_]\w*)\s*(?<![=!<>])(:?=)(?!=)\s*([^\n]+)/g;
  let m;
  while ((m = assignRe.exec(scanBody)) !== null) {
    events.push({
      type: "assign",
      index: m.index,
      varName: m[1],
      rhs: m[3],
    });
  }
  while ((m = parseRe.exec(scanBody)) !== null) {
    events.push({
      type: "parse",
      index: m.index,
      arg: m[1].trim(),
    });
  }
  events.sort((a, b) => a.index - b.index);

  const currentlyDotStripped = new Set();
  const parseResults = [];
  for (const ev of events) {
    if (ev.type === "assign") {
      if (goExprStripsTrailingDot(ev.rhs, fileStripped, currentlyDotStripped)) {
        currentlyDotStripped.add(ev.varName);
      } else {
        currentlyDotStripped.delete(ev.varName);
      }
    } else {
      parseResults.push({
        arg: ev.arg,
        dotStripped: goExprStripsTrailingDot(
          ev.arg,
          fileStripped,
          currentlyDotStripped,
        ),
      });
    }
  }

  if (parseResults.length === 0) return false;
  // Every non-zone ParseAddr call must be dominated by a dot-stripped parse:
  // allow a dual `ParseAddr(raw)` followed immediately by `ParseAddr(normalized)`
  // (as in urlpreview/probe.go), while requiring the final parse call in order
  // to parse a dot-stripped variable/expression.
  return parseResults[parseResults.length - 1].dotStripped;
}

function evaluateTsKotlinTrailingDotIpProtection(
  fileStripped,
  { fnName, parseFns, lang },
) {
  const fnBody = readTsOrKtFnBlock(fileStripped, fnName, lang);
  if (!fnBody) return false;

  const helperStripsDot = (expr, strippedVars) => {
    const t = expr.trim();
    if (strippedVars.has(t) || TS_KT_DOT_STRIP_RE.test(t)) return true;
    const hm = /\b([A-Za-z_]\w*)\s*\(/.exec(t);
    if (hm) {
      const hBody = readTsOrKtFnBlock(fileStripped, hm[1], lang);
      if (hBody && TS_KT_DOT_STRIP_RE.test(hBody)) return true;
    }
    return false;
  };

  const events = [];
  const assignRe =
    lang === "kt"
      ? /\b(?:(?:val|var)\s+)?([A-Za-z_]\w*)\s*(?<![=!<>])=(?!=)\s*([^\n]+)/g
      : /\b(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*(?<![=!<>])=(?!=)\s*([^\n;]+)/g;
  let m;
  while ((m = assignRe.exec(fnBody)) !== null) {
    events.push({ type: "assign", index: m.index, varName: m[1], rhs: m[2] });
  }
  const escapedParseFns = parseFns
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const parseRe = new RegExp(
    `\\b(?:${escapedParseFns})\\s*\\(\\s*([^)\\n]+(?:\\([^)\\n]*\\))?)\\s*\\)`,
    "g",
  );
  while ((m = parseRe.exec(fnBody)) !== null) {
    events.push({ type: "parse", index: m.index, arg: m[1].trim() });
  }
  events.sort((a, b) => a.index - b.index);

  const strippedVars = new Set();
  const parseResults = [];
  for (const ev of events) {
    if (ev.type === "assign") {
      if (helperStripsDot(ev.rhs, strippedVars)) {
        strippedVars.add(ev.varName);
      } else {
        strippedVars.delete(ev.varName);
      }
    } else {
      parseResults.push(helperStripsDot(ev.arg, strippedVars));
    }
  }
  return parseResults.length > 0 && parseResults.every(Boolean);
}

/**
 * Guard 17 (#1153 / #1126 / #1179 / #1187 / #1362 / #1381, monotonic subset):
 * Ensures all 12 outbound SSRF validators across Go, TypeScript, and Kotlin
 * stay aligned on reserved IPv6 tunneling/NAT64/site-local prefixes
 * (64:ff9b::/96, 64:ff9b:1::/48, 2001::/32, 2002::/16, fec0::/10) and IPv6
 * zone-ID rejection, and enforces strict source-order trailing-dot stripping
 * before IP literal parsing across all 12 Go/TS/Kotlin validators (#1362/#1381).
 */
export function checkCrossPlatformIpv6SsrfParity(
  repoRoot = REPO_FALLBACK,
  baseline = {},
) {
  const targets = [
    {
      name: "secguard-go",
      rel: "packages/secguard-go/netaddr/netaddr.go",
      kind: "go",
      allowDelegation: false,
      trailingDotUrlFn: "ValidateHostSyntax",
    },
    {
      name: "service-kit-ts",
      rel: "packages/service-kit/src/netaddr.ts",
      kind: "ts-groups",
      trailingDotTsKt: {
        fnName: "validateHostSyntax",
        parseFns: ["isCanonicalIpLiteral"],
        lang: "ts",
      },
    },
    {
      name: "desktop-updater",
      rel: "apps/desktop/src/main/update-feed-policy.ts",
      kind: "ts",
      trailingDotTsKt: {
        fnName: "isRestrictedNetworkHost",
        parseFns: ["parseIpv4Octets", "parseIpv6Bytes"],
        lang: "ts",
      },
    },
    {
      name: "mobile-go",
      rel: "mobile/internal/config/world_radio_url_guard.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "validateWorldRadioPublicHost",
    },
    {
      name: "android-kt",
      rel: "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorldRadioUrlGuard.kt",
      kind: "kt",
      trailingDotTsKt: {
        fnName: "isPublicHostSyntax",
        parseFns: ["parseCanonicalIpv4", "parseIpv6"],
        lang: "kt",
      },
    },
    {
      name: "teamhub-urlpreview",
      rel: "apps/teamhub/internal/urlpreview/probe.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "checkHostSyntaxWithPolicy",
    },
    {
      name: "daemon-mcpproxy",
      rel: "apps/computer/local-daemon/internal/linger/mcpproxy/ssrf.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "ValidateExternalMCPURL",
    },
    {
      name: "daemon-worldradio",
      rel: "apps/computer/local-daemon/internal/worldradio/ssrf.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "validatePublicHost",
    },
    {
      name: "web-installer",
      rel: "apps/web-installer/internal/manifest/manifest.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "IsRestrictedNetworkHost",
    },
    {
      name: "teamhub-sso",
      rel: "apps/teamhub/internal/enterprise/sso/ssrf.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "ValidateEndpointURL",
    },
    {
      name: "teamhub-inferencepool",
      rel: "apps/teamhub/internal/enterprise/inferencepool/ssrf.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "ValidateNodeURL",
    },
    {
      name: "teamhub-byok",
      rel: "apps/teamhub/internal/app/contract_server_agent_models.go",
      kind: "go",
      allowDelegation: true,
      trailingDotUrlFn: "validateByokProbeBaseURL",
      goScope: {
        vars: ["byokBlockedPrefixes"],
        functions: ["validateByokProbeBaseURL", "isPublicRoutableByokAddr"],
      },
    },
  ];

  const legacyAllowed = new Set(baseline?.ipv6_ssrf_parity_legacy_gaps ?? []);
  const trailingDotLegacyAllowed = new Set(
    baseline?.ssrf_trailing_dot_ip_legacy_gaps ?? [],
  );
  const discoveredGaps = [];
  const discoveredTrailingDotGaps = [];
  const violations = [];
  const perTarget = {};

  for (const target of targets) {
    const abs = path.join(repoRoot, target.rel);
    if (!fs.existsSync(abs)) {
      violations.push(
        `[cross-platform-ipv6-ssrf-parity] Missing required validator file: ${target.rel}`,
      );
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    let missing;
    let trailingDotOk = null;
    if (target.kind === "go") {
      const fullGoStripped = stripGoSourceComments(raw);
      const goStripped = extractScopedGoSlice(fullGoStripped, target.goScope);
      missing = evaluateGoIpv6PrefixCoverage(
        goStripped,
        target.allowDelegation,
      );
      if (target.trailingDotUrlFn) {
        trailingDotOk = evaluateGoTrailingDotIpProtection(
          fullGoStripped,
          target.trailingDotUrlFn,
        );
        if (!trailingDotOk) {
          const tdToken = `${target.name}:trailing_dot_ip`;
          discoveredTrailingDotGaps.push(tdToken);
          if (!trailingDotLegacyAllowed.has(tdToken)) {
            violations.push(
              `[cross-platform-ipv6-ssrf-parity] ${target.rel} (${target.name}) ${target.trailingDotUrlFn}() must strip trailing DNS dots before IP literal parsing to block trailing-dot SSRF bypasses such as http://169.254.169.254.:80 (#1362 / #1381).`,
            );
          }
        }
      }
    } else {
      missing = evaluateByteIpv6Coverage(raw, target.kind);
      if (target.trailingDotTsKt) {
        const strippedNonGo = stripGoSourceComments(raw);
        trailingDotOk = evaluateTsKotlinTrailingDotIpProtection(
          strippedNonGo,
          target.trailingDotTsKt,
        );
        if (!trailingDotOk) {
          const tdToken = `${target.name}:trailing_dot_ip`;
          discoveredTrailingDotGaps.push(tdToken);
          if (!trailingDotLegacyAllowed.has(tdToken)) {
            violations.push(
              `[cross-platform-ipv6-ssrf-parity] ${target.rel} (${target.name}) ${target.trailingDotTsKt.fnName}() must strip trailing DNS dots before IP literal parsing (#1362 / #1381).`,
            );
          }
        }
      }
    }
    perTarget[target.name] =
      trailingDotOk === null
        ? { file: target.rel, missing }
        : { file: target.rel, missing, trailingDotOk };
    for (const gap of missing) {
      const token = `${target.name}:${gap}`;
      discoveredGaps.push(token);
      if (!legacyAllowed.has(token)) {
        violations.push(
          `[cross-platform-ipv6-ssrf-parity] ${target.rel} (${target.name}) is missing IPv6 SSRF guard for "${gap}" (#1153 / #1126 / #1179 / #1187).`,
        );
      }
    }
  }

  const discoveredSet = new Set(discoveredGaps);
  const retired = [...legacyAllowed]
    .filter((token) => !discoveredSet.has(token))
    .sort();
  const ratchetDownCandidates = [];
  if (retired.length > 0) {
    ratchetDownCandidates.push({
      guard: "cross-platform-ipv6-ssrf-parity",
      file: "evolution/guards/ratchet-baselines.json",
      baseline: [...legacyAllowed].sort(),
      actual: discoveredGaps.sort(),
    });
  }
  const trailingDotSet = new Set(discoveredTrailingDotGaps);
  for (const legacyToken of [...trailingDotLegacyAllowed].sort()) {
    if (!trailingDotSet.has(legacyToken)) {
      ratchetDownCandidates.push({
        guard: "cross-platform-ipv6-ssrf-parity",
        file: "ssrf_trailing_dot_ip_legacy_gaps",
        baseline: legacyToken,
        actual: "fixed",
        reason: `Trailing-dot IP SSRF gap "${legacyToken}" is now fixed; tighten ssrf_trailing_dot_ip_legacy_gaps in ratchet-baselines.json (#1362).`,
      });
    }
  }

  return {
    id: "cross-platform-ipv6-ssrf-parity",
    ok: violations.length === 0,
    measured: {
      validatorsChecked: targets.length,
      perTarget,
      gaps: discoveredGaps.sort(),
      trailingDotGaps: discoveredTrailingDotGaps.sort(),
    },
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 18 (#1150 / #1174, zero-debt): Locks exact 1:1 parity between
 * teamhub-cli explicitCommandJudgeFlags (-o/--output) and local-daemon
 * defaultTeamHubOutputFlagCommands, plus Claude/Codex/PowerShell/POSIX path checks.
 */
export function checkPermissionOutputGuardParity(repoRoot = REPO_FALLBACK) {
  const rels = {
    manifestTs: "apps/teamhub-cli/src/command-manifest.ts",
    allowlistGo: "apps/computer/local-daemon/internal/permission/allowlist.go",
    claudeGo:
      "apps/computer/local-daemon/internal/permission/claude_adapter.go",
    codexGo: "apps/computer/local-daemon/internal/permission/codex_rules.go",
    shellGo: "apps/computer/local-daemon/internal/permission/shell.go",
    psGo: "apps/computer/local-daemon/internal/permission/shell_powershell.go",
  };
  const violations = [];
  const text = {};
  for (const [key, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      violations.push(
        `[permission-output-guard-parity] Missing required file: ${rel}`,
      );
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    text[key] = rel.endsWith(".go") ? stripGoSourceComments(raw) : raw;
  }
  if (violations.length > 0) {
    return {
      id: "permission-output-guard-parity",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const tsCommands = parseTsOutputJudgeFlags(text.manifestTs);
  const goCommands = parseGoOutputFlagCommands(text.allowlistGo);
  if (!tsCommands || Object.keys(tsCommands).length === 0) {
    violations.push(
      `[permission-output-guard-parity] Could not parse output-flag entries from explicitCommandJudgeFlags in ${rels.manifestTs} (#1150).`,
    );
  }
  if (!goCommands || Object.keys(goCommands).length === 0) {
    violations.push(
      `[permission-output-guard-parity] Could not parse defaultTeamHubOutputFlagCommands in ${rels.allowlistGo} (#1150).`,
    );
  }

  if (tsCommands && goCommands) {
    const allKeys = new Set([
      ...Object.keys(tsCommands),
      ...Object.keys(goCommands),
    ]);
    for (const cmd of [...allKeys].sort()) {
      const tsFlags = tsCommands[cmd];
      const goFlags = goCommands[cmd];
      if (!tsFlags) {
        violations.push(
          `[permission-output-guard-parity] Command "${cmd}" is listed in ${rels.allowlistGo} but missing from explicitCommandJudgeFlags in ${rels.manifestTs} (#1150).`,
        );
      } else if (!goFlags) {
        violations.push(
          `[permission-output-guard-parity] Command "${cmd}" has output judge_flags [${tsFlags.join(", ")}] in ${rels.manifestTs} but is missing from defaultTeamHubOutputFlagCommands in ${rels.allowlistGo} (#1150).`,
        );
      } else if (JSON.stringify(tsFlags) !== JSON.stringify(goFlags)) {
        violations.push(
          `[permission-output-guard-parity] Flag mismatch for "${cmd}": TS=[${tsFlags.join(", ")}] vs Go=[${goFlags.join(", ")}] (#1150).`,
        );
      }
    }
  }

  const claudeFn = readGoFnBlock(text.claudeGo, "ClaudeAllowRules");
  if (!claudeFn || !claudeFn.includes("command.hasJudgeFlags()")) {
    violations.push(
      `[permission-output-guard-parity] ClaudeAllowRules in ${rels.claudeGo} must skip commands where command.hasJudgeFlags() is true (#1150).`,
    );
  }
  const codexFn = readGoFnBlock(text.codexGo, "CodexRules");
  if (!codexFn || !codexFn.includes("command.hasJudgeFlags()")) {
    violations.push(
      `[permission-output-guard-parity] CodexRules in ${rels.codexGo} must skip commands where command.hasJudgeFlags() is true (#1150).`,
    );
  }
  const stepPathsFn = readGoFnBlock(text.shellGo, "teamhubStepPaths");
  if (
    !stepPathsFn ||
    !stepPathsFn.includes("isTeamHubOutputPathFlag(") ||
    !stepPathsFn.includes("writableInside(")
  ) {
    violations.push(
      `[permission-output-guard-parity] teamhubStepPaths in ${rels.shellGo} must validate isTeamHubOutputPathFlag targets through writableInside() (#1150).`,
    );
  }
  const psFn = readGoFnBlock(text.psGo, "ShellPowerShell");
  if (!psFn || !psFn.includes("teamhubStepPaths(")) {
    violations.push(
      `[permission-output-guard-parity] ShellPowerShell in ${rels.psGo} must enforce teamhubStepPaths() output-path checks (#1150).`,
    );
  }

  return {
    id: "permission-output-guard-parity",
    ok: violations.length === 0,
    measured: {
      tsOutputCommandCount: tsCommands ? Object.keys(tsCommands).length : 0,
      goOutputCommandCount: goCommands ? Object.keys(goCommands).length : 0,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 19 (#1152 / #1151, zero-debt): Locks macOS APFS case-insensitive
 * Antigravity seed symlink isolation and Agent API webhook delivery redaction.
 */
export function checkApfsSymlinkAndWebhookRedactionBoundary(
  repoRoot = REPO_FALLBACK,
) {
  const apfsRel =
    "apps/computer/local-daemon/internal/workspace/antigravity_home.go";
  const webhookRel = "apps/teamhub/internal/app/handlers_webhooks.go";
  const violations = [];

  for (const rel of [apfsRel, webhookRel]) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      violations.push(
        `[apfs-symlink-and-webhook-redaction-boundary] Missing required file: ${rel}`,
      );
    }
  }
  if (violations.length > 0) {
    return {
      id: "apfs-symlink-and-webhook-redaction-boundary",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const apfsGo = stripGoSourceComments(
    fs.readFileSync(path.join(repoRoot, apfsRel), "utf8"),
  );
  const pathEqFn = readGoFnBlock(apfsGo, "antigravityPathEqual");
  if (!pathEqFn || !pathEqFn.includes("strings.EqualFold")) {
    violations.push(
      `[apfs-symlink-and-webhook-redaction-boundary] antigravityPathEqual in ${apfsRel} must compare paths with strings.EqualFold on case-insensitive filesystems (#1152).`,
    );
  }
  const canonFn = readGoFnBlock(apfsGo, "canonicalizeAntigravitySourcePath");
  const aliasFn = readGoFnBlock(apfsGo, "canonicalizeDarwinRootAlias");
  if (
    !canonFn ||
    !canonFn.includes("canonicalizeDarwinRootAlias") ||
    !aliasFn ||
    !aliasFn.includes("os.Readlink")
  ) {
    violations.push(
      `[apfs-symlink-and-webhook-redaction-boundary] ${apfsRel} must preserve canonicalizeAntigravitySourcePath -> canonicalizeDarwinRootAlias with os.Readlink verification (#1152).`,
    );
  }

  const webhookGo = stripGoSourceComments(
    fs.readFileSync(path.join(repoRoot, webhookRel), "utf8"),
  );
  const hasWebhookTextRedaction = (fnBody) =>
    fnBody.includes("webhook.RedactSensitiveToken(") ||
    fnBody.includes("webhook.RedactAgentText(");

  const deliveryFn = readGoFnBlock(webhookGo, "agentWebhookDeliveryModel");
  if (
    !deliveryFn ||
    !deliveryFn.includes("webhook.RedactSensitiveTokenInMap(") ||
    !hasWebhookTextRedaction(deliveryFn) ||
    !deliveryFn.includes("webhook.RedactSubjectKey(")
  ) {
    violations.push(
      `[apfs-symlink-and-webhook-redaction-boundary] agentWebhookDeliveryModel in ${webhookRel} must redact PayloadSummary, EventType, and SubjectKey via RedactSensitiveTokenInMap, RedactSubjectKey, and RedactSensitiveToken/RedactAgentText (#1151).`,
    );
  }
  const checkFn = readGoFnBlock(webhookGo, "agentWebhookCheckModel");
  if (
    !checkFn ||
    !checkFn.includes("webhook.RedactSensitiveTokenInMap(") ||
    !hasWebhookTextRedaction(checkFn)
  ) {
    violations.push(
      `[apfs-symlink-and-webhook-redaction-boundary] agentWebhookCheckModel in ${webhookRel} must redact PickedPreview and SubjectKey via RedactSensitiveTokenInMap and RedactSensitiveToken/RedactAgentText (#1151).`,
    );
  }

  return {
    id: "apfs-symlink-and-webhook-redaction-boundary",
    ok: violations.length === 0,
    measured: { checkedFiles: [apfsRel, webhookRel] },
    violations,
    ratchetDownCandidates: [],
  };
}

export function runCrossLayerSecurityRatchets(
  repoRoot = REPO_FALLBACK,
  baseline = JSON.parse(fs.readFileSync(BASELINES_JSON, "utf8")),
) {
  const checks = [
    checkCrossPlatformIpv6SsrfParity(repoRoot, baseline),
    checkPermissionOutputGuardParity(repoRoot),
    checkApfsSymlinkAndWebhookRedactionBoundary(repoRoot),
  ];
  return {
    ok: checks.every((c) => c.ok),
    checks,
    violations: checks.flatMap((c) => c.violations),
    ratchetDownCandidates: checks.flatMap((c) => c.ratchetDownCandidates),
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const wantJson = process.argv.slice(2).includes("--json");
  const out = runCrossLayerSecurityRatchets();
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    for (const c of out.checks) {
      process.stdout.write(`${c.ok ? "PASS" : "FAIL"} ${c.id}\n`);
    }
    for (const err of out.violations) {
      process.stderr.write(`  * ${err}\n`);
    }
  }
  process.exitCode = out.ok ? 0 : 1;
}
