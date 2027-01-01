// Guard 73 — Part B: Compute-Mesh Offload SSRF & Host-NIC Confinement
// Anti-Regression Checks (#3315/#3343, #3359/#3387).
// Locks local NIC IP enumeration, canonical non-leading-zero port validation,
// loopback/link-local/unspecified/IMDS/private-self rejection across all 3 wiring
// points (router.go, router_peer_offload.go, mesh_offload_wiring.go +
// upstream_mesh_offload.go), and bans unguarded outbound offload HTTP clients
// or dialers across Compute-Mesh offload packages.
// Pure Node.js built-ins only; English-only ASCII source.

import fs from "node:fs";

import { findGoFn } from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
import { findBalanced } from "./wave6-web-voice-logout-glossary-helpers.mjs";
import {
  findLiveGoCallIndices,
  firstLiveMatchIndex,
  listProdGoFiles,
  runGoFileSpecs,
  scanGoMeshOffloadNetworkBoundary,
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

/**
 * Verifies that newMeshOffloadDialContextWithOptions enforces airgap, port,
 * host syntax, host-NIC, and self-endpoint validation strictly BEFORE every
 * dialer.DialContext() call, AND enforces airgap + checkRemotePeerIP +
 * IsSelfEndpoint inside dialer.Control.
 */
function checkDialContextOrderingAndControl(file, fail) {
  const fn = findGoFn(file.fns, "newMeshOffloadDialContextWithOptions");
  if (!fn) return;
  const code = fn.liveCodeBody;

  const controlMatch = /\bControl\s*:\s*func\s*\([^)]*\)\s*error\s*\{/.exec(
    code,
  );
  if (!controlMatch) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() must install dialer.Control hook (#3315/#3387).",
    );
  } else {
    const open = controlMatch.index + controlMatch[0].length - 1;
    const close = findBalanced(code, open, "{", "}");
    const controlBody = close > open ? code.slice(open, close + 1) : "";
    const reqControl = [
      [/\bairgap\.Enabled\s*\(/, "airgap.Enabled()"],
      [/\bairgap\.ErrBlocked\b/, "airgap.ErrBlocked"],
      [/\bnetip\.ParseAddrPort\s*\(/, "netip.ParseAddrPort()"],
      [/\bcheckRemotePeerIP\s*\(/, "checkRemotePeerIP()"],
      [/\bcomputemesh\.IsSelfEndpoint\s*\(/, "computemesh.IsSelfEndpoint()"],
    ];
    for (const [re, label] of reqControl) {
      if (!re.test(controlBody)) {
        fail(
          file.relPath,
          `newMeshOffloadDialContextWithOptions() dialer.Control missing ${label} (#3315/#3387).`,
        );
      }
    }
  }

  const dialCalls = findLiveGoCallIndices(fn, "dialer.DialContext");
  if (dialCalls.length < 2) {
    fail(
      file.relPath,
      "newMeshOffloadDialContextWithOptions() expected guarded IP-literal and DNS-resolved dialer.DialContext() paths (#3315/#3387).",
    );
    return;
  }

  const firstDial = dialCalls[0];
  const lastDial = dialCalls[dialCalls.length - 1];
  const preFirstDialGuards = [
    ["computemesh.IsValidPort", "computemesh.IsValidPort()"],
    ["netaddr.ValidateHostSyntax", "netaddr.ValidateHostSyntax()"],
    ["checkRemotePeerIP", "checkRemotePeerIP()"],
    ["computemesh.IsSelfEndpoint", "computemesh.IsSelfEndpoint()"],
  ];
  for (const [sym, label] of preFirstDialGuards) {
    const idx = firstLiveMatchIndex(fn, sym);
    if (idx < 0 || idx >= firstDial) {
      fail(
        file.relPath,
        `newMeshOffloadDialContextWithOptions() must invoke ${label} before IP-literal dialer.DialContext() (#3387).`,
      );
    }
  }

  const dnsRegion = code.slice(firstDial, lastDial);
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
    if (!re.test(dnsRegion)) {
      fail(
        file.relPath,
        `newMeshOffloadDialContextWithOptions() DNS resolution path missing ${label} before dialer.DialContext() (#3315/#3387).`,
      );
    }
  }
}

/**
 * Verifies dispatchMeshPeerAttempts validates every attempt URL via
 * peerTargetEndpointURL() with error skip strictly before http.NewRequestWithContext()
 * and client.Do(), enforces airgap cancellation, stamps HeaderMeshOffloadHop,
 * and rejects non-2xx / 3xx redirects.
 */
function checkDispatchMeshPeerAttemptsOrder(file, fail) {
  const fn = findGoFn(file.fns, "dispatchMeshPeerAttempts");
  if (!fn) return;
  const code = fn.liveCodeBody;

  const clientIdx = firstLiveMatchIndex(fn, "s.effectiveMeshHTTPClient");
  const urlIdx = firstLiveMatchIndex(fn, "peerTargetEndpointURL");
  const reqIdx = firstLiveMatchIndex(fn, "http.NewRequestWithContext");
  const doCalls = findLiveGoCallIndices(fn, "client.Do");

  if (clientIdx < 0 || urlIdx < 0 || reqIdx < 0 || doCalls.length === 0) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() missing effectiveMeshHTTPClient/peerTargetEndpointURL/http.NewRequestWithContext/client.Do pipeline (#3315/#3387).",
    );
    return;
  }
  if (!(clientIdx < urlIdx && urlIdx < reqIdx && reqIdx < doCalls[0])) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() must resolve effectiveMeshHTTPClient() and validate peerTargetEndpointURL() before http.NewRequestWithContext() and client.Do() (#3315/#3387).",
    );
  }
  const betweenUrlAndReq = code.slice(urlIdx, reqIdx);
  if (
    !/\bif\s+urlErr\s*!=\s*nil\s*\{[\s\S]*?\bcontinue\b/.test(betweenUrlAndReq)
  ) {
    fail(
      file.relPath,
      "dispatchMeshPeerAttempts() must abort/skip attempt on peerTargetEndpointURL() error before constructing HTTP request (#3315/#3387).",
    );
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
