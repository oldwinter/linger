// Guard 73 — Part B: Compute-Mesh Offload SSRF & Host-NIC Confinement
// Anti-Regression Checks (#3315/#3343, #3359/#3387).
// Locks local NIC IP enumeration, canonical non-leading-zero port validation,
// loopback/link-local/unspecified/IMDS/private-self rejection across all 3 wiring
// points (router.go, router_peer_offload.go, mesh_offload_wiring.go +
// upstream_mesh_offload.go), and bans unguarded outbound offload HTTP clients
// or dialers across Compute-Mesh offload packages.
// Pure Node.js built-ins only; English-only ASCII source.

import fs from "node:fs";

import { escapeRegex } from "./wave4-static-analysis-helpers.mjs";
import { findGoFn } from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
import { findBalanced } from "./wave6-web-voice-logout-glossary-helpers.mjs";
import {
  countGoWrites,
  findBalancedBlockAfter,
  findLiveGoCallIndices,
  findLiveGoCallsWithArgs,
  findTopLevelCompositeField,
  lastTopLevelGoStatement,
  listProdGoFiles,
  runGoFileSpecs,
  scanGoMeshOffloadNetworkBoundary,
  splitTopLevelArgs,
} from "./wave7-strict-airlock-offload-ssrf-helpers.mjs";

const CM = "apps/computer/local-daemon/internal/computemesh";
const UG = "apps/computer/local-daemon/internal/unifiedgateway";

const AUTHORIZED_MESH_NETWORK_FNS = Object.freeze({
  "raw-http-client": new Set([
    `${UG}/mesh_offload_wiring.go:newMeshOffloadHTTPClientWithOptions`,
  ]),
  "raw-net-dialer": new Set([
    `${UG}/mesh_offload_wiring.go:newMeshOffloadDialContextWithOptions`,
  ]),
  "outbound-http-request": new Set([
    `${UG}/upstream_mesh_offload.go:dispatchMeshPeerAttempts`,
  ]),
});

const REQUIRED_DIALER_CONTROL_GUARDS = [
  [/\bairgap\.Enabled\s*\(/, "airgap.Enabled()"],
  [/\bairgap\.ErrBlocked\b/, "airgap.ErrBlocked"],
  [/\bnetip\.ParseAddrPort\s*\(/, "netip.ParseAddrPort()"],
  [/\bcheckRemotePeerIP\s*\(/, "checkRemotePeerIP()"],
  [/\bcomputemesh\.IsSelfEndpoint\s*\(/, "computemesh.IsSelfEndpoint()"],
];

/**
 * Verifies every net.Dialer composite literal inside
 * newMeshOffloadDialContextWithOptions binds a top-level Control hook with all
 * 5 required guards (no decoy structs, no unguarded second literal, no later
 * dialer or dialer.Control reassignment).
 */
function checkDialerControlLiteralBinding(file, code, fail) {
  const dialerLiterals = [
    ...code.matchAll(/(?<![A-Za-z0-9_.])(?:&\s*)?net\.Dialer\s*\{/g),
  ];
  const assignedDialerRe =
    /\bdialer\s*(?::=|=(?!=))\s*(?:&\s*)?net\.Dialer\s*\{/;
  if (dialerLiterals.length === 0 || !assignedDialerRe.test(code)) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must construct dialer from a &net.Dialer{...} literal (#3315/#3387).",
    );
    return;
  }
  if (
    countGoWrites(code, "dialer") !== 1 ||
    /(?<![.\w])dialer\.Control\s*=(?!=)/.test(code) ||
    /\(\s*\*\s*dialer\s*\)\.Control\s*=(?!=)/.test(code) ||
    /&\s*dialer\.Control\b/.test(code)
  ) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must not reassign dialer or mutate dialer.Control after literal construction (#3315/#3387).",
    );
  }

  for (const m of dialerLiterals) {
    const litOpen = m.index + m[0].length - 1;
    const litClose = findBalanced(code, litOpen, "{", "}");
    if (litClose <= litOpen) {
      fail(
        file.relPath,
        "newMeshOffloadDialContextWithOptions() has unbalanced net.Dialer composite literal (#3315/#3387).",
      );
      continue;
    }
    const litBody = code.slice(litOpen + 1, litClose);
    const controlFields = findTopLevelCompositeField(litBody, "Control");
    if (controlFields.length !== 1) {
      fail(
        file.relPath,
        "newMeshOffloadDialContextWithOptions() net.Dialer literal must define exactly one top-level Control hook (#3315/#3387).",
      );
      continue;
    }
    const afterColon = litBody.slice(controlFields[0].valueStart);
    const fnMatch = /^\s*func\s*\([^)]*\)\s*error\s*\{/.exec(afterColon);
    if (!fnMatch) {
      fail(
        file.relPath,
        "newMeshOffloadDialContextWithOptions() net.Dialer Control field must be an inline fail-closed func(...) error hook (#3315/#3387).",
      );
      continue;
    }
    const ctrlOpen =
      controlFields[0].valueStart + fnMatch.index + fnMatch[0].length - 1;
    const ctrlClose = findBalanced(litBody, ctrlOpen, "{", "}");
    const controlBody =
      ctrlClose > ctrlOpen ? litBody.slice(ctrlOpen + 1, ctrlClose) : "";
    let maxGuardIdx = -1;
    for (const [re, label] of REQUIRED_DIALER_CONTROL_GUARDS) {
      const gm = re.exec(controlBody);
      if (!gm) {
        fail(
          file.relPath,
          `newMeshOffloadDialContextWithOptions() net.Dialer dialer.Control missing ${label} (#3315/#3387).`,
        );
      } else if (gm.index > maxGuardIdx) {
        maxGuardIdx = gm.index;
      }
    }
    const retNil = /\breturn\s+nil\b/.exec(controlBody);
    if (retNil && maxGuardIdx >= 0 && retNil.index < maxGuardIdx) {
      fail(
        file.relPath,
        "newMeshOffloadDialContextWithOptions() net.Dialer Control hook must not return nil before all guards execute (#3315/#3387).",
      );
    }
  }
}

/**
 * Verifies that newMeshOffloadDialContextWithOptions binds dialer.Control to
 * the actual &net.Dialer literal, enforces pre-dial guards before every
 * dialer.DialContext(), enforces IP-literal guards and unconditional return on
 * the IP arm, enforces all 5 DNS guards before every DNS-arm dialer.DialContext(),
 * and bans dialing the raw unvalidated address parameter.
 */
function checkDialContextOrderingAndControl(file, fail) {
  const fn = findGoFn(file.fns, "newMeshOffloadDialContextWithOptions");
  if (!fn) return;
  const code = fn.liveCodeBody;

  checkDialerControlLiteralBinding(file, code, fail);

  const closureRe =
    /\breturn\s+func\s*\(([^)]*)\)\s*\(\s*net\.Conn\s*,\s*error\s*\)\s*\{/;
  const closureMatch = closureRe.exec(code);
  if (!closureMatch) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must return a DialContext closure (#3315/#3387).",
    );
    return;
  }
  const closureOpen = closureMatch.index + closureMatch[0].length - 1;
  const closureClose = findBalanced(code, closureOpen, "{", "}");
  if (closureClose <= closureOpen) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() has unbalanced DialContext closure (#3315/#3387).",
    );
    return;
  }

  const params = splitTopLevelArgs(closureMatch[1]);
  const addrParam =
    params.length >= 3
      ? params[2].trim().split(/\s+/)[0] || "address"
      : "address";

  // Ban any DialContext call outside the returned closure.
  const outerBefore = code.slice(0, closureOpen);
  const outerAfter = code.slice(closureClose + 1);
  if (
    /(?<![A-Za-z0-9_.])[A-Za-z_]\w*\.DialContext\s*\(/.test(outerBefore) ||
    /(?<![A-Za-z0-9_.])[A-Za-z_]\w*\.DialContext\s*\(/.test(outerAfter)
  ) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must not call DialContext outside the guarded closure (#3387).",
    );
  }

  const closureBody = code.slice(closureOpen + 1, closureClose);
  const allDialCalls = findLiveGoCallsWithArgs(
    closureBody,
    /(?<![A-Za-z0-9_.])([A-Za-z_]\w*)\.DialContext\s*\(/g,
  );
  if (allDialCalls.length < 2) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() expected guarded IP-literal and DNS-resolved dialer.DialContext() paths (#3315/#3387).",
    );
    return;
  }

  // Ban any DialContext on a non-`dialer` receiver or dialing raw/aliased `address`.
  const rawAddrIds = new Set([addrParam]);
  const aliasRe = new RegExp(
    `(?<![.\\w])([A-Za-z_]\\w*)\\s*(?::=|=(?!=))\\s*${escapeRegex(addrParam)}(?:$|[^A-Za-z0-9_.])`,
    "g",
  );
  for (const am of closureBody.matchAll(aliasRe)) {
    rawAddrIds.add(am[1]);
  }
  for (const call of allDialCalls) {
    if (call.match[1] !== "dialer") {
      fail(
        file.relPath,
        `newMeshOffloadDialContextWithOptions() must dial only through guarded dialer, not ${call.match[1]}.DialContext() (#3387).`,
      );
    }
    const targetArg = (call.args[2] ?? "").trim();
    if (
      call.args.length < 3 ||
      rawAddrIds.has(targetArg) ||
      targetArg === '""' ||
      targetArg === "``"
    ) {
      fail(
        file.relPath,
        `newMeshOffloadDialContextWithOptions() must not pass raw/literal address (${targetArg || "missing"}) to dialer.DialContext() (#3387).`,
      );
    }
  }

  // Split closure cleanly at the IP-literal `if ip, err := netip.ParseAddr(...); err == nil { ... }` branch.
  const ipBranchRe =
    /\bif\s+[A-Za-z_]\w*\s*,\s*[A-Za-z_]\w*\s*:=\s*netip\.ParseAddr\s*\([^)]*\)\s*;\s*[A-Za-z_]\w*\s*==\s*nil\s*\{/;
  const ipBranchMatch = ipBranchRe.exec(closureBody);
  if (!ipBranchMatch) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() missing netip.ParseAddr() IP-literal branch (#3315/#3387).",
    );
    return;
  }
  const ipIfStart = ipBranchMatch.index;
  const ipOpen = ipBranchMatch.index + ipBranchMatch[0].length - 1;
  const ipClose = findBalanced(closureBody, ipOpen, "{", "}");
  if (ipClose <= ipOpen) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() has unbalanced IP-literal branch (#3315/#3387).",
    );
    return;
  }

  // Zero dialer.DialContext calls may precede the IP-literal branch.
  const minAllDial = Math.min(...allDialCalls.map((c) => c.idx));
  if (minAllDial < ipOpen) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must not invoke dialer.DialContext() before IP-literal/DNS validation branches (#3387).",
    );
  }

  // Pre-dial guards must strictly precede EVERY dialer.DialContext and the IP branch.
  const preDialLimit = Math.min(ipIfStart, minAllDial);
  const preDialGuards = [
    [/\bairgap\.Enabled\s*\(/, "airgap.Enabled()"],
    [/\bnet\.SplitHostPort\s*\(/, "net.SplitHostPort()"],
    [/\bcomputemesh\.IsValidPort\s*\(/, "computemesh.IsValidPort()"],
    [/\bnetaddr\.ValidateHostSyntax\s*\(/, "netaddr.ValidateHostSyntax()"],
  ];
  for (const [re, label] of preDialGuards) {
    const gm = re.exec(closureBody);
    if (!gm || gm.index >= preDialLimit) {
      fail(
        file.relPath,
        `newMeshOffloadDialContextWithOptions() must invoke ${label} before every dialer.DialContext() (#3387).`,
      );
    }
  }

  // IP-literal arm: all IP guards must strictly precede EVERY dialer.DialContext
  // in the IP arm, and the arm must unconditionally return before DNS.
  const ipBody = closureBody.slice(ipOpen + 1, ipClose);
  const ipDials = findLiveGoCallsWithArgs(
    ipBody,
    /(?<![A-Za-z0-9_.])dialer\.DialContext\s*\(/g,
  );
  if (ipDials.length === 0) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() IP-literal branch missing dialer.DialContext() (#3387).",
    );
  } else {
    const minIpDial = Math.min(...ipDials.map((c) => c.idx));
    const ipGuards = [
      [/\.Is4In6\s*\(/, "ip.Is4In6()"],
      [/\bcheckRemotePeerIP\s*\(/, "checkRemotePeerIP()"],
      [/\bcomputemesh\.IsSelfEndpoint\s*\(/, "computemesh.IsSelfEndpoint()"],
    ];
    for (const [re, label] of ipGuards) {
      const gm = re.exec(ipBody);
      if (!gm || gm.index >= minIpDial) {
        fail(
          file.relPath,
          `newMeshOffloadDialContextWithOptions() IP-literal branch must invoke ${label} before every dialer.DialContext() (#3387).`,
        );
      }
    }
    if (!/^return\b/.test(lastTopLevelGoStatement(ipBody))) {
      fail(
        file.relPath,
        "newMeshOffloadDialContextWithOptions() IP-literal branch must unconditionally return before DNS resolution (#3387).",
      );
    }
  }

  // DNS arm: all 5 DNS guards must strictly precede EVERY dialer.DialContext
  // in the DNS arm (maxGuardIdx < minDnsDial).
  const dnsBody = closureBody.slice(ipClose + 1);
  const dnsDials = findLiveGoCallsWithArgs(
    dnsBody,
    /(?<![A-Za-z0-9_.])dialer\.DialContext\s*\(/g,
  );
  if (dnsDials.length === 0) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() DNS resolution branch missing dialer.DialContext() (#3315/#3387).",
    );
  } else {
    const minDnsDial = Math.min(...dnsDials.map((c) => c.idx));
    const dnsGuards = [
      [
        /\bcomputemesh\.IsAllowedOffloadPeerHost\s*\(/,
        "computemesh.IsAllowedOffloadPeerHost()",
      ],
      [
        /\bisMeshOffloadImmediateRejectIP\s*\(/,
        "isMeshOffloadImmediateRejectIP()",
      ],
      [/\bisLocalIP\s*\(/, "isLocalIP()"],
      [/\bcomputemesh\.IsSelfEndpoint\s*\(/, "computemesh.IsSelfEndpoint()"],
      [
        /\bcomputemesh\.IsAllowedOffloadPeerIP\s*\(/,
        "computemesh.IsAllowedOffloadPeerIP()",
      ],
    ];
    for (const [re, label] of dnsGuards) {
      const gm = re.exec(dnsBody);
      if (!gm || gm.index >= minDnsDial) {
        fail(
          file.relPath,
          `newMeshOffloadDialContextWithOptions() DNS resolution path must invoke ${label} strictly before every dialer.DialContext() (#3315/#3387).`,
        );
      }
    }
  }
}

/**
 * Verifies dispatchMeshPeerAttempts binds every http.NewRequest* call strictly
 * to the validated peerTargetEndpointURL() output variable (after checking its
 * error via continue/return) and binds every client.Do() call strictly to such
 * a validated request variable on the effectiveMeshHTTPClient() receiver.
 */
function checkDispatchMeshPeerAttemptsOrder(file, fail) {
  const fn = findGoFn(file.fns, "dispatchMeshPeerAttempts");
  if (!fn) return;
  const code = fn.liveCodeBody;

  const clientAssign =
    /(?<![.\w])([A-Za-z_]\w*)\s*(?::=|=(?!=))\s*s\.effectiveMeshHTTPClient\s*\(/.exec(
      code,
    );
  if (!clientAssign || clientAssign[1] === "_") {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() must assign client from s.effectiveMeshHTTPClient() (#3315/#3387).",
    );
    return;
  }
  const clientVar = clientAssign[1];
  const clientIdx = clientAssign.index;
  if (
    countGoWrites(code, clientVar) !== 1 ||
    new RegExp(`&\\s*${escapeRegex(clientVar)}\\b`).test(code)
  ) {
    fail(
      file.relPath,
      `dispatchMeshPeerAttempts() must not reassign ${clientVar} after s.effectiveMeshHTTPClient() (#3315/#3387).`,
    );
  }

  const urlAssignRe =
    /(?<![.\w])([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*(?::=|=(?!=))\s*peerTargetEndpointURL\s*\(/g;
  const urlAssigns = [...code.matchAll(urlAssignRe)];
  const rawUrlCalls = findLiveGoCallIndices(fn, "peerTargetEndpointURL");
  if (urlAssigns.length === 0 || urlAssigns.length !== rawUrlCalls.length) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() must capture (url, err) from every peerTargetEndpointURL() call (#3315/#3387).",
    );
    return;
  }

  const validatedUrls = new Map();
  let earliestUrlIdx = Infinity;
  for (const m of urlAssigns) {
    const urlVar = m[1];
    const errVar = m[2];
    if (m.index < earliestUrlIdx) earliestUrlIdx = m.index;
    if (urlVar === "_" || errVar === "_") {
      fail(
        file.relPath,
        "dispatchMeshPeerAttempts() must not discard peerTargetEndpointURL() URL or error (#3315/#3387).",
      );
      continue;
    }
    if (
      countGoWrites(code, urlVar) !== 1 ||
      new RegExp(`&\\s*${escapeRegex(urlVar)}\\b`).test(code)
    ) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must not reassign ${urlVar} after peerTargetEndpointURL() (#3315/#3387).`,
      );
      continue;
    }
    const errGuard = findBalancedBlockAfter(
      code,
      new RegExp(`\\bif\\s+${escapeRegex(errVar)}\\s*!=\\s*nil\\s*\\{`, "g"),
      m.index,
      code.length,
    );
    if (!errGuard || !/\b(?:continue|return)\b/.test(errGuard.body)) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must abort/skip attempt on ${errVar} != nil after peerTargetEndpointURL() (#3315/#3387).`,
      );
      continue;
    }
    validatedUrls.set(urlVar, {
      urlIdx: m.index,
      guardClose: errGuard.close,
    });
  }

  if (clientIdx >= earliestUrlIdx) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() must resolve effectiveMeshHTTPClient() before peerTargetEndpointURL() (#3315/#3387).",
    );
  }

  const reqCalls = findLiveGoCallsWithArgs(
    code,
    /(?<![A-Za-z0-9_.])(?:[A-Za-z_]\w*\.)?(NewRequestWithContext|NewRequest)\s*\(/g,
  );
  if (reqCalls.length === 0) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() missing http.NewRequestWithContext() call (#3315/#3387).",
    );
    return;
  }

  const validatedReqs = new Map();
  for (const call of reqCalls) {
    const isWithCtx = call.match[1] === "NewRequestWithContext";
    const urlArgIdx = isWithCtx ? 2 : 1;
    const urlArg = (call.args[urlArgIdx] ?? "").trim();
    const urlMeta = validatedUrls.get(urlArg);
    if (!urlMeta || call.idx <= urlMeta.guardClose) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() ${call.callText}() must pass only a validated peerTargetEndpointURL() variable after its error guard (got ${urlArg || "missing"}) (#3315/#3387).`,
      );
      continue;
    }
    const lineStart = code.lastIndexOf("\n", call.idx - 1) + 1;
    const lhs = code.slice(lineStart, call.idx);
    const lhsMatch =
      /(?<![.\w])([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*(?::=|=(?!=))\s*$/.exec(
        lhs,
      );
    if (!lhsMatch || lhsMatch[1] === "_" || lhsMatch[2] === "_") {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must assign and check both (req, err) from ${call.callText}() (#3315/#3387).`,
      );
      continue;
    }
    const reqVar = lhsMatch[1];
    const reqErrVar = lhsMatch[2];
    if (
      countGoWrites(code, reqVar) !== 1 ||
      new RegExp(`&\\s*${escapeRegex(reqVar)}\\b`).test(code) ||
      new RegExp(
        `\\b${escapeRegex(reqVar)}\\.(?:URL|Host)\\b[^\\n=]*=(?!=)`,
      ).test(code)
    ) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must not reassign ${reqVar} or mutate ${reqVar}.URL/.Host after ${call.callText}() (#3315/#3387).`,
      );
      continue;
    }
    const reqGuard = findBalancedBlockAfter(
      code,
      new RegExp(`\\bif\\s+${escapeRegex(reqErrVar)}\\s*!=\\s*nil\\s*\\{`, "g"),
      call.closeParen,
      code.length,
    );
    if (!reqGuard || !/\b(?:continue|return)\b/.test(reqGuard.body)) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must abort/skip attempt on ${reqErrVar} != nil after ${call.callText}() (#3315/#3387).`,
      );
      continue;
    }
    validatedReqs.set(reqVar, {
      reqIdx: call.idx,
      guardClose: reqGuard.close,
    });
  }

  const doCalls = findLiveGoCallsWithArgs(
    code,
    /(?<![A-Za-z0-9_.])([A-Za-z_]\w*)\.Do\s*\(/g,
  );
  if (doCalls.length === 0) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() missing client.Do() call (#3315/#3387).",
    );
    return;
  }
  for (const doCall of doCalls) {
    if (doCall.match[1] !== clientVar) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() must dispatch only via ${clientVar}.Do(), not ${doCall.match[1]}.Do() (#3315/#3387).`,
      );
    }
    const reqArg = (doCall.args[0] ?? "").trim();
    const reqMeta = validatedReqs.get(reqArg);
    if (
      doCall.args.length !== 1 ||
      !reqMeta ||
      doCall.idx <= reqMeta.guardClose
    ) {
      fail(
        file.relPath,
        `dispatchMeshPeerAttempts() ${doCall.callText}() must pass only a peerTargetEndpointURL-validated request after its error guard (got ${reqArg || "missing"}) (#3315/#3387).`,
      );
    }
  }
}

export function checkPartBMeshOffloadSsrf(repoRoot, err, metrics) {
  let localNicPortOk = true;
  let routerPeerOk = true;
  let gatewayWiringOk = true;
  let networkBoundaryOk = true;

  const failNic = (rel, msg) => {
    localNicPortOk = false;
    err("mesh-offload-local-nic-and-port-primitives", rel, msg);
  };
  const failRouter = (rel, msg) => {
    routerPeerOk = false;
    err("mesh-offload-router-and-peer-validation", rel, msg);
  };
  const failGw = (rel, msg) => {
    gatewayWiringOk = false;
    err("mesh-offload-gateway-wiring-and-dialer", rel, msg);
  };
  const failNet = (rel, msg) => {
    networkBoundaryOk = false;
    err("mesh-offload-no-unguarded-outbound-client", rel, msg);
  };

  // 1. Local NIC enumeration cache & canonical port primitives (#3387).
  runGoFileSpecs(repoRoot, `${CM}/local_interface_ips.go`, "#3387", failNic, {
    newLocalInterfaceIPCache: {
      s: "net.InterfaceAddrs",
    },
    contains: {
      recv: /localInterfaceIPCache/,
      c: "Unmap WithZone c.addrsFn netip.AddrFromSlice",
      s: "net.IPNet net.IPAddr",
      code: [
        /\bif\s+err\s*!=\s*nil\s*\{[\s\S]*?\bc\.hasCache\s*=\s*false[\s\S]*?\breturn\s+false\s*,\s*err\b/,
      ],
    },
    IsLocalInterfaceIP: {
      c: "activeLocalInterfaceIPCache",
      code: [/\.contains\s*\(\s*addr\s*\)/],
    },
    IsValidPort: {
      c: "strconv.Atoi",
      raw: [/'1'/, /'9'/, /'0'/],
      code: [
        /\blen\s*\(\s*port\s*\)\s*>\s*5\b/,
        /\bport\s*\[\s*0\s*\]\s*<\s*['][^']*[']/,
        /\b65535\b/,
      ],
    },
    canonicalizeSelfEndpointPort: {
      c: "strings.TrimLeft strconv.Atoi strconv.Itoa",
      code: [/\b65535\b/],
    },
  });

  // 2. Router & peer offload SSRF + Host-NIC + leading-zero validation (#3315/#3387).
  runGoFileSpecs(repoRoot, `${CM}/router.go`, "#3387", failRouter, {
    isValidPort: {
      c: "IsValidPort",
    },
    isValidEndpointURL: {
      c: "url.Parse net.SplitHostPort isValidPort netip.ParseAddr isValidDNSName",
      s: "unicode.IsSpace",
      code: [
        /\bu\.User\s*!=\s*nil\b/,
        /\bstrings\.HasSuffix\s*\(\s*u\.Host\s*,/,
        /\b0x20\b/,
        /\b0x7f\b/,
      ],
    },
    collectEndpoints: {
      c: "strings.ContainsFunc isValidEndpointURL",
      s: "unicode.IsSpace",
      ban: [/\bstrings\.TrimSpace\s*\(\s*rawURL\s*\)/],
    },
    UpsertPeer: {
      recv: /MeshRouter/,
      c: "hasAnyValidEndpointURL",
    },
  });

  runGoFileSpecs(
    repoRoot,
    `${CM}/router_peer_offload.go`,
    "#3315/#3387",
    failRouter,
    {
      ParseOffloadHopHeader: {
        s: "HeaderMeshOffloadHop MaxMeshOffloadHops",
      },
      IsAllowedOffloadPeerIP: {
        c: "netaddr.IsDisallowedMetadataOrSpecial addr.Unmap ip.IsLoopback ip.IsUnspecified ip.IsLinkLocalUnicast ip.IsLinkLocalMulticast ip.IsInterfaceLocalMulticast ip.IsMulticast netaddr.IsPrivateIP IsLocalInterfaceIP",
        code: [
          /\bif\s+(?:err\s*!=\s*nil\s*\|\|\s*isLocal|isLocal\s*\|\|\s*err\s*!=\s*nil)\s*\{\s*return\s+false\s*\}/,
        ],
      },
      IsAllowedOffloadPeerHost: {
        c: "strings.HasSuffix netaddr.ValidateHostSyntax netaddr.NormalizeHost netip.ParseAddr isAllowedMeshDNSName",
      },
      isAllowedMeshDNSName: {
        c: "isValidDNSName netaddr.IsMetadataHostname netaddr.IsNonCanonicalNumericHost",
        l: "localhost .localhost localhost.local .local .ts.net",
      },
      ValidateOffloadEndpointURL: {
        c: "isValidEndpointURL url.Parse hasDotPathSegment IsValidPort netaddr.ValidateHostSyntax netaddr.NormalizeHost netip.ParseAddr IsAllowedOffloadPeerIP isAllowedMeshDNSName",
        s: "ErrDisallowedOffloadEndpoint",
        l: "%2f %5c",
        code: [
          /\bu\.User\s*!=\s*nil\b/,
          /\bip\.Is4In6\s*\(\s*\)\s*\|\|\s*!\s*IsAllowedOffloadPeerIP\s*\(\s*ip\s*\)/,
          /\bif\s+!\s*IsValidPort\s*\(\s*port\s*\)/,
        ],
      },
      normalizeSelfEndpointHostPort: {
        c: "canonicalizeSelfEndpointPort netaddr.NormalizeHost Unmap WithZone",
      },
      IsSelfEndpoint: {
        c: "normalizeSelfEndpointHostPort newSelfEndpointFilter",
      },
      SelectOffloadPeer: {
        recv: /MeshRouter/,
        c: "ParseOffloadHopHeader newSelfEndpointFilter ValidateOffloadEndpointURL",
        s: "MaxMeshOffloadHops ErrOffloadHopLimitExceeded",
        code: [
          /\bif\s+valErr\s*!=\s*nil\s*\|\|\s*isLoop\s*\|\|\s*selfFilter\.matches\s*\(\s*hp\s*\)/,
        ],
      },
    },
  );

  // 3. UnifiedGateway mesh offload wiring, dialer.Control, and outbound dispatch (#3315/#3387).
  const wiringFile = runGoFileSpecs(
    repoRoot,
    `${UG}/mesh_offload_wiring.go`,
    "#3315/#3387",
    failGw,
    {
      SetMeshHTTPClient: {
        recv: /Service/,
        c: "newMeshOffloadHTTPClientWithOptions",
        s: "http.ErrUseLastResponse selfGatewayEndpoints",
        code: [/\bcp\.CheckRedirect\s*=/],
      },
      isMeshOffloadImmediateRejectIP: {
        c: "ip.IsLoopback ip.IsUnspecified",
        s: "meshDisallowedAWSIMDSv4 meshDisallowedAlibabaIMDSv4 meshDisallowedAWSIMDSv6",
      },
      newMeshOffloadDialContextWithOptions: {
        c: "computemesh.IsAllowedOffloadPeerIP computemesh.IsValidPort netaddr.ValidateHostSyntax computemesh.IsAllowedOffloadPeerHost isMeshOffloadImmediateRejectIP computemesh.IsSelfEndpoint airgap.Enabled netip.ParseAddrPort",
        s: "computemesh.IsLocalInterfaceIP computemesh.ErrDisallowedOffloadEndpoint airgap.ErrBlocked",
        code: [
          /\bip\.Is4In6\s*\(\s*\)/,
          /\brawIP\.Zone\s*\(\s*\)\s*!=\s*""/,
          /\bif\s+(?:err\s*!=\s*nil\s*\|\|\s*isLocal|isLocal\s*\|\|\s*err\s*!=\s*nil)\b/,
          /\bif\s+(?:localErr\s*!=\s*nil\s*\|\|\s*isLocal|isLocal\s*\|\|\s*localErr\s*!=\s*nil)\b/,
        ],
      },
      newMeshOffloadHTTPClientWithOptions: {
        c: "airgap.CloneDefaultTransport newMeshOffloadDialContextWithOptions",
        s: "http.ErrUseLastResponse",
        code: [
          /\btr\.Proxy\s*=\s*nil\b/,
          /\btr\.DialContext\s*=\s*newMeshOffloadDialContextWithOptions\s*\(/,
          /\btr\.Dial\s*=\s*nil\b/,
          /\btr\.DialTLS\s*=\s*nil\b/,
          /\btr\.DialTLSContext\s*=\s*nil\b/,
          /\bCheckRedirect\s*:/,
        ],
      },
      effectiveMeshHTTPClient: {
        recv: /Service/,
        c: "newMeshOffloadHTTPClientWithOptions",
        s: "selfGatewayEndpoints",
      },
      selfGatewayEndpoints: {
        recv: /Service/,
        l: "127.0.0.1",
        s: "lanBoundIPs",
      },
    },
  );
  if (wiringFile) {
    checkDialContextOrderingAndControl(wiringFile, failGw);
  }

  const upstreamFile = runGoFileSpecs(
    repoRoot,
    `${UG}/upstream_mesh_offload.go`,
    "#3315/#3387",
    failGw,
    {
      peerTargetEndpointURL: {
        c: "computemesh.ValidateOffloadEndpointURL computemesh.IsSelfEndpoint",
        s: "computemesh.ErrDisallowedOffloadEndpoint",
        code: [/\bif\s+err\s*!=\s*nil\s*\|\|\s*isLoop\b/],
      },
      dispatchMeshPeerAttempts: {
        recv: /Service/,
        c: "s.effectiveMeshHTTPClient s.isAirgapActive peerTargetEndpointURL http.NewRequestWithContext client.Do",
        s: "computemesh.HeaderMeshOffloadHop http.StatusOK http.StatusMultipleChoices",
        code: [
          /\bresp\.StatusCode\s*<\s*http\.StatusOK\s*\|\|\s*resp\.StatusCode\s*>=\s*http\.StatusMultipleChoices\b/,
        ],
      },
    },
  );
  if (upstreamFile) {
    checkDispatchMeshPeerAttemptsOrder(upstreamFile, failGw);
  }

  // 4. Full-package outbound network client/dialer boundary scan across
  //    computemesh/*.go and unifiedgateway/*mesh_offload*.go (excluding *_test.go).
  const meshFiles = [
    ...listProdGoFiles(repoRoot, CM),
    ...listProdGoFiles(repoRoot, UG, (name) => name.includes("mesh_offload")),
  ];
  metrics.meshOffloadProdGoFilesScanned = meshFiles.length;
  if (meshFiles.length < 5) {
    failNet(
      CM,
      `Expected >= 5 Compute-Mesh offload production Go files, found ${meshFiles.length}.`,
    );
  }
  for (const entry of meshFiles) {
    const raw = fs.readFileSync(entry.absPath, "utf8");
    const hits = scanGoMeshOffloadNetworkBoundary(
      raw,
      entry.relPath,
      AUTHORIZED_MESH_NETWORK_FNS,
    );
    for (const hit of hits) {
      failNet(
        entry.relPath,
        `Line ${hit.line} (${hit.fnName}): unauthorized outbound network primitive (${hit.detail}) bypasses SSRF/host-NIC-hardened offload client/dialer (#3315/#3387).`,
      );
    }
  }

  metrics.meshLocalNicPortPrimitivesOk = localNicPortOk;
  metrics.meshRouterPeerValidationOk = routerPeerOk;
  metrics.meshGatewayWiringDialerOk = gatewayWiringOk;
  metrics.meshNoUnguardedOutboundClientOk = networkBoundaryOk;
  return localNicPortOk && routerPeerOk && gatewayWiringOk && networkBoundaryOk;
}
