#!/usr/bin/env node
// Guard 73: Wave 7 Strict Privacy Airlock Fail-Closed & Compute-Mesh Offload
// SSRF / Host-NIC Confinement Ratchet.
//   - Part A (#3372, #3385, #3422, #3440, #3459, #3487, #3591, #3633):
//     Strict Airlock fail-closed request/response proxy boundary, deep & encoded
//     scanner wiring, cross-block JSON/table/HTML/Unicode/mixed-delim bypass
//     defenses, and zero-regexp hot-path O(N) scanner enforcement across
//     apps/computer/local-daemon/internal/privacy/ and localmodels proxy wiring.
//   - Part B (#3315/#3343, #3359/#3387):
//     Compute-Mesh local NIC IP cache + canonical non-leading-zero port checks,
//     loopback/link-local/unspecified/IMDS/private-self rejection across
//     router.go, router_peer_offload.go, mesh_offload_wiring.go, and
//     upstream_mesh_offload.go, plus zero unguarded outbound HTTP clients or
//     dialers across mesh offload packages.
// Pure Node.js built-ins only; English-only ASCII source.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ROOT_DEFAULT } from "./wave4-static-analysis-helpers.mjs";
import { checkPartBMeshOffloadSsrf } from "./wave7-mesh-offload-ssrf-checks.mjs";
import { checkPartAStrictAirlock } from "./wave7-strict-airlock-checks.mjs";

export {
  hasCallBefore,
  parseGoImports,
  scanGoAirlockRegexUsage,
  scanGoMeshOffloadNetworkBoundary,
  stripGoDeadFalseBranchesSound,
} from "./wave7-strict-airlock-offload-ssrf-helpers.mjs";

export const GUARD_ID = "wave7-strict-airlock-offload-ssrf-ratchet";

export function checkWave7StrictAirlockOffloadSsrfRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const violations = [];
  const err = (ruleId, relPath, msg) =>
    violations.push(`[${GUARD_ID}][${ruleId}] ${relPath}: ${msg}`);
  const metrics = {
    airlockProxyFailClosedOk: false,
    airlockDeepEncodedWiringOk: false,
    airlockCrossBlockHtmlCpuOk: false,
    airlockProdGoFilesScanned: 0,
    meshLocalNicPortPrimitivesOk: false,
    meshRouterPeerValidationOk: false,
    meshGatewayWiringDialerOk: false,
    meshNoUnguardedOutboundClientOk: false,
    meshOffloadProdGoFilesScanned: 0,
  };

  checkPartAStrictAirlock(repoRoot, err, metrics);
  checkPartBMeshOffloadSsrf(repoRoot, err, metrics);

  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: metrics,
    violations,
    ratchetDownCandidates: [],
    ratchetUpCandidates: [],
  };
}

export const runWave7StrictAirlockOffloadSsrfRatchet = (opts = {}) =>
  checkWave7StrictAirlockOffloadSsrfRatchet(opts.repoRoot ?? REPO_ROOT_DEFAULT);

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const repoFlagIdx = args.indexOf("--repo");
  const repoRoot =
    repoFlagIdx >= 0 && args[repoFlagIdx + 1]
      ? path.resolve(args[repoFlagIdx + 1])
      : REPO_ROOT_DEFAULT;
  const result = checkWave7StrictAirlockOffloadSsrfRatchet(repoRoot);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
