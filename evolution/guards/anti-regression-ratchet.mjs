#!/usr/bin/env node
// Pure Node.js anti-regression ratchet guards for LingerX.
// Enforces monotonic ceilings and zero-debt security invariants that run
// automatically in Evolution Ratchet CI without external dependencies.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkApfsSymlinkAndWebhookRedactionBoundary,
  checkCrossPlatformIpv6SsrfParity,
  checkPermissionOutputGuardParity,
} from "./cross-layer-security-ratchet.mjs";
import {
  checkTearKnownBugCeiling,
  checkTearModelInventory,
} from "./run-tear-suite.mjs";
import {
  checkTaskWikiContextAuthIsolation,
  checkVoiceMediaLiveKitHardening,
  checkWindowsSpawnHideWindowParity,
} from "./security-boundary-ratchet.mjs";
import { checkSlimPackRuntimeParity } from "./slim-pack-contract-ratchet.mjs";
import {
  checkAgentPackageSecurityBoundary,
  checkDesktopPointChatPrivacyBoundary,
  checkGoCasefoldByteSliceSafety,
  checkWorldRadioCspAirgapBoundary,
} from "./v060-hardening-ratchet.mjs";
import {
  checkAutomationPrecheckAndRunSanitizationBoundary,
  checkPrivacyAirlockOrgRegexSyncAndTelemetry,
  checkWebProxyOpenApiPrefixParity,
} from "./wave2-automation-privacy-ratchet.mjs";
import {
  checkMobileDeepLinkRouteParity,
  checkTeamHubCrossHumanAuthAndEnterpriseRbac,
} from "./wave2-deeplink-auth-ratchet.mjs";
import {
  checkDesktopKeychainAndCompanionLiveKitProxyBoundary,
  checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary,
} from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  checkAgentPersonalArtifactOwnerAndRoomIsolation,
  checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary,
} from "./wave2-isolation-hardening-ratchet.mjs";
import {
  checkAutomationRunSecretRedactionCompleteness,
  checkDaemonLineageReaperSafetyInvariants,
  checkEnterpriseRegexCrossStackParity,
} from "./wave2-parity-redaction-ratchet.mjs";
import {
  checkMobilePushIntentAndCoreBridgePathBoundary,
  checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { checkTeamHubRoutineTaintWebhookDedupeAndBriefingIoBoundary } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import {
  checkChromeExtensionCdpTakeoverBoundary,
  checkDesktopWorkspacePathAndTunFakeIpBoundary,
  checkPrivacyAirlockStrictJsonBoundary,
  checkReadOnlyGitAndPrecheckConfinement,
  checkVoiceMeetingCoachIsolationBoundary,
} from "./wave2-security-ratchet.mjs";
import {
  checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary,
  checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac,
} from "./wave2-taint-rbac-confinement-ratchet.mjs";
import {
  checkBriefingAndLivePanelPrivilegeAndPathBoundary,
  checkImApprovalPayloadLockPeerRelayAndTeamBotBoundary,
} from "./wave2-wave3-p0-boundaries-ratchet.mjs";
import {
  checkDaemonWorktreePrecheckAndSweepConfinementBoundary,
  checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary,
} from "./wave2-worktree-sweep-offboarding-ratchet.mjs";
import {
  checkAutoReviewAndOutboundGuardSecurityBoundary,
  checkOpenKitchenAirgapAndTeachTaskIsolationBoundary,
} from "./wave4-autoreview-airgap-teachtask-ratchet.mjs";
import {
  checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary,
  checkWave4WebNullHydrationAndEnumCrashBoundary,
} from "./wave4-openkitchen-privacy-web-crash-ratchet.mjs";
import { checkDaemonMemoryPressureAndDesktopDeferredReloadBoundary } from "./wave5-daemon-desktop-stability-ratchet.mjs";
import { checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary } from "./wave5-round38-security-lock-ratchet.mjs";
import { checkRound39SecurityAndNullBoundaryLock } from "./wave5-round39-security-lock-ratchet.mjs";
import { checkRound40SessionDiffPreviewAndRecoveryLock } from "./wave5-round40-security-lock-ratchet.mjs";
import { checkRound41SecurityHardeningLock } from "./wave5-round41-security-lock-ratchet.mjs";
import { checkRound42RRuleOAuthWrappedRatchet } from "./wave5-round42-rrule-oauth-wrapped-ratchet.mjs";
import { checkRound43WebAccessAuthAndRRuleLock } from "./wave5-round43-webaccess-auth-rrule-lock-ratchet.mjs";
import { checkRound44P0MeshTaintDeadlockRatchet } from "./wave5-round44-p0-mesh-taint-deadlock-ratchet.mjs";
import { checkRound45CompanionHmacNulOfflineLock } from "./wave5-round45-companion-hmac-nul-offline-lock-ratchet.mjs";
import { checkRound45WebNullPayloadCrashRatchet } from "./wave5-round45-web-null-payload-crash-ratchet.mjs";
import { checkRound46LocalAiControlDispatchParity } from "./wave5-round46-local-ai-control-parity-ratchet.mjs";
import { checkRound46StrictSchemaAndProactiveNul } from "./wave5-round46-strict-schema-and-proactive-nul-ratchet.mjs";
import { checkRound47MeshEnterpriseAirgapRatchet } from "./wave5-round47-mesh-enterprise-airgap-ratchet.mjs";
import { checkRound47P0TaintIdorSqlRatchet } from "./wave5-round47-p0-taint-idor-sql-ratchet.mjs";
import { checkRound48OfflineExcerptRedactionRatchet } from "./wave5-round48-offline-excerpt-redaction-ratchet.mjs";
import { checkRound49ModelQueueConcurrencyRatchet } from "./wave5-round49-model-queue-concurrency-ratchet.mjs";
import { checkRoutineSourceFailureAndPrecheckPolicyBoundary } from "./wave5-routine-source-precheck-ratchet.mjs";
import {
  checkCredentialVaultFillNotRevealAndKeychainBoundary,
  checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary,
} from "./wave5-vault-and-protected-routines-ratchet.mjs";
import { checkWave6GitRceSkillsConfinementRatchet } from "./wave6-git-rce-skills-confinement-ratchet.mjs";
import { checkWave6Post1846DshHubClitoolsRatchet } from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";
import { checkWave6WebVoiceLogoutGlossaryRatchet } from "./wave6-web-voice-logout-glossary-ratchet.mjs";
import { checkWave7StrictAirlockOffloadSsrfRatchet } from "./wave7-strict-airlock-offload-ssrf-ratchet.mjs";

const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const DEFAULT_BASELINE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "ratchet-baselines.json",
);

const SENSITIVE_FIELD_RE =
  /\b(Secret|IngestPath|AccessToken|RefreshToken|PrivateKey|ApiKey|Password)\s*:\s*([^,\n}]+)/;
const SAFE_REDACTED_VALUE_RE =
  /^(?:""|``|[A-Za-z0-9_.]*(?:UIOnlyHint|Redacted|Masked)[A-Za-z0-9_]*)$/;
const AGENT_HELPER_FN_RE =
  /^(?:agent[A-Z]|.*AgentWebhook|.*AgentSecret|.*AgentToken)/;
const RUNTIME_EVENT_CHECK_CONSTRAINTS = [
  "agent_runtime_status_events_metadata_check",
  "agent_runtime_status_events_type_check",
];
const EVENT_TYPE_LITERAL_RE = /'([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)'/g;

function stripSqlLineComments(sql) {
  let out = "";
  let i = 0;
  let inSingle = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = i + 1 < sql.length ? sql[i + 1] : "";
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBalancedParenExpr(source, openParenIdx) {
  let depth = 0;
  let inSingle = false;
  for (let i = openParenIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openParenIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Finds the latest Up-migration SQL CHECK clause for a named constraint across
 * sorted migration files, ignoring any -- +goose Down sections.
 */
export function extractLatestSqlCheckClause(migrationsDir, constraintName) {
  if (!fs.existsSync(migrationsDir)) return null;
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const escaped = constraintName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const constraintRe = new RegExp(
    `\\bCONSTRAINT\\s+${escaped}\\s+CHECK\\s*\\(`,
    "gi",
  );
  let latest = null;

  for (const fileName of files) {
    const raw = fs.readFileSync(path.join(migrationsDir, fileName), "utf8");
    const downMatch = /^--\s*\+goose\s+Down\b/im.exec(raw);
    const upOnly = downMatch ? raw.slice(0, downMatch.index) : raw;
    const stripped = stripSqlLineComments(upOnly);

    constraintRe.lastIndex = 0;
    let match = constraintRe.exec(stripped);
    while (match !== null) {
      const openIdx = stripped.indexOf("(", match.index);
      const expr =
        openIdx >= 0 ? extractBalancedParenExpr(stripped, openIdx) : null;
      if (expr) {
        latest = { fileName, expr };
      }
      match = constraintRe.exec(stripped);
    }
  }
  return latest;
}

/**
 * Strips Go line and block comments while preserving string literals and
 * newline positions so reported line numbers stay exact.
 */
export function stripGoCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    // Raw string literal
    if (ch === "`") {
      out += ch;
      i += 1;
      while (i < n) {
        out += source[i];
        if (source[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Double-quoted string or rune literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < n) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function walkGoFiles(absDir, repoRoot, out = []) {
  if (!fs.existsSync(absDir)) return out;
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    const absPath = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      walkGoFiles(absPath, repoRoot, out);
    } else if (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) {
      const relPath = path
        .relative(repoRoot, absPath)
        .split(path.sep)
        .join("/");
      out.push({ absPath, relPath });
    }
  }
  return out;
}

/**
 * Extracts a top-level Go function body (brace-balanced) from comment-stripped
 * source, returning null if the function is not found.
 */
export function extractGoFunctionBody(strippedSource, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sigRe = new RegExp(
    `^func\\s+(?:\\([^)]*\\)\\s*)?${escaped}\\s*\\(`,
    "m",
  );
  const match = sigRe.exec(strippedSource);
  if (!match) return null;

  let braceStart = -1;
  let parenDepth = 0;
  for (let i = match.index; i < strippedSource.length; i += 1) {
    const ch = strippedSource[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      braceStart = i;
      break;
    }
  }
  if (braceStart === -1) return null;

  let depth = 0;
  let inQuote = null;
  for (let i = braceStart; i < strippedSource.length; i += 1) {
    const ch = strippedSource[i];
    if (inQuote) {
      if (inQuote === "`") {
        if (ch === "`") inQuote = null;
      } else if (ch === "\\") {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return strippedSource.slice(braceStart, i + 1);
      }
    }
  }
  return null;
}

export function loadRatchetBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  return JSON.parse(fs.readFileSync(baselinePath, "utf8"));
}

/**
 * Guard 1 (#922 class): Monotonic ceiling on subprocess spawn calls inside
 * resident local-daemon polling packages (exec.Command* and runCommandBounded).
 */
export function checkDaemonPollingSpawns(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadRatchetBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];
  const dirs = baseline.daemon_polling_directories ?? [];
  const limits = baseline.daemon_polling_spawns ?? {};
  const measured = {};

  for (const relDir of dirs) {
    const absDir = path.join(repoRoot, relDir);
    const files = walkGoFiles(absDir, repoRoot).sort((a, b) =>
      a.relPath.localeCompare(b.relPath),
    );
    for (const file of files) {
      const stripped = stripGoCommentsPreserveLines(
        fs.readFileSync(file.absPath, "utf8"),
      );
      let execCommand = 0;
      let runCommandBounded = 0;
      for (const line of stripped.split("\n")) {
        const trimmed = line.trim();
        if (/\bexec\.Command(?:Context)?\s*\(/.test(trimmed)) {
          execCommand += 1;
        }
        if (
          /\brunCommandBounded\s*\(/.test(trimmed) &&
          !/^func\s+runCommandBounded\b/.test(trimmed)
        ) {
          runCommandBounded += 1;
        }
      }
      if (execCommand > 0 || runCommandBounded > 0) {
        measured[file.relPath] = { execCommand, runCommandBounded };
      }
      const allowed = limits[file.relPath] ?? {
        execCommand: 0,
        runCommandBounded: 0,
      };
      if (execCommand > allowed.execCommand) {
        violations.push(
          `[daemon-polling-spawns] ${file.relPath}: exec.Command* count ${execCommand} exceeds ratchet ceiling ${allowed.execCommand}. Use native syscalls or review idle fork budget (#922).`,
        );
      }
      if (runCommandBounded > allowed.runCommandBounded) {
        violations.push(
          `[daemon-polling-spawns] ${file.relPath}: runCommandBounded() count ${runCommandBounded} exceeds ratchet ceiling ${allowed.runCommandBounded}. Replace per-sample subprocess probes with native syscalls (#922).`,
        );
      }
    }
  }

  for (const [relPath, cap] of Object.entries(limits)) {
    const cur = measured[relPath] ?? { execCommand: 0, runCommandBounded: 0 };
    if (
      cur.execCommand < cap.execCommand ||
      cur.runCommandBounded < cap.runCommandBounded
    ) {
      ratchetDownCandidates.push({
        guard: "daemon-polling-spawns",
        file: relPath,
        baseline: cap,
        actual: cur,
      });
    }
  }

  return {
    id: "daemon-polling-spawns",
    ok: violations.length === 0,
    measured,
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 2 (#782 class): Monotonic ceiling on bare "/bin/ps" invocations in
 * local-daemon so macOS Seatbelt sandboxes never regress to EPERM crashes.
 */
export function checkDaemonBinPsSites(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadRatchetBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];
  const limits = baseline.daemon_bin_ps_sites ?? {};
  const measured = {};

  const internalDir = path.join(
    repoRoot,
    "apps/computer/local-daemon/internal",
  );
  const files = walkGoFiles(internalDir, repoRoot).sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );

  for (const file of files) {
    const stripped = stripGoCommentsPreserveLines(
      fs.readFileSync(file.absPath, "utf8"),
    );
    let count = 0;
    for (const line of stripped.split("\n")) {
      if (/["`]\/bin\/ps["`]/.test(line)) {
        count += 1;
      }
    }
    if (count > 0) {
      measured[file.relPath] = count;
    }
    const allowed = limits[file.relPath] ?? 0;
    if (count > allowed) {
      violations.push(
        `[daemon-bin-ps] ${file.relPath}: "/bin/ps" count ${count} exceeds ratchet ceiling ${allowed}. Use unix.SysctlKinfoProc on Darwin to avoid setuid sandbox EPERM (#782).`,
      );
    }
  }

  for (const [relPath, cap] of Object.entries(limits)) {
    const cur = measured[relPath] ?? 0;
    if (cur < cap) {
      ratchetDownCandidates.push({
        guard: "daemon-bin-ps",
        file: relPath,
        baseline: cap,
        actual: cur,
      });
    }
  }

  return {
    id: "daemon-bin-ps",
    ok: violations.length === 0,
    measured,
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 3 (#951 class): Caps frozenSpawnAllowlist entries in spawn_layout_test.go
 * so raw exec.Command sites cannot silently bypass process.Prepare / HideWindow.
 */
export function checkDaemonSpawnAllowlistCeiling(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadRatchetBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];
  const relPath =
    "apps/computer/local-daemon/internal/process/spawn_layout_test.go";
  const absPath = path.join(repoRoot, relPath);
  const cap = baseline.daemon_spawn_allowlist_max_entries;

  if (!fs.existsSync(absPath)) {
    violations.push(
      `[daemon-spawn-allowlist] Missing required guard file: ${relPath}`,
    );
    return {
      id: "daemon-spawn-allowlist",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates,
    };
  }

  const stripped = stripGoCommentsPreserveLines(
    fs.readFileSync(absPath, "utf8"),
  );
  const blockMatch = stripped.match(
    /var\s+frozenSpawnAllowlist\s*=\s*map\[string\]spawnAllowEntry\s*\{([\s\S]*?)\n\}/,
  );
  if (!blockMatch) {
    violations.push(
      `[daemon-spawn-allowlist] Could not locate frozenSpawnAllowlist map in ${relPath}`,
    );
    return {
      id: "daemon-spawn-allowlist",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates,
    };
  }

  const entries = [...blockMatch[1].matchAll(/"([^"]+#[^"]+)"\s*:\s*\{/g)].map(
    (m) => m[1],
  );

  if (entries.length > cap) {
    violations.push(
      `[daemon-spawn-allowlist] ${relPath} frozenSpawnAllowlist has ${entries.length} entries, exceeding ratchet ceiling ${cap}. Route new subprocesses through internal/process helpers (HideWindow / Job Object) instead of growing the allowlist (#951).`,
    );
  } else if (entries.length < cap) {
    ratchetDownCandidates.push({
      guard: "daemon-spawn-allowlist",
      file: relPath,
      baseline: cap,
      actual: entries.length,
    });
  }

  return {
    id: "daemon-spawn-allowlist",
    ok: violations.length === 0,
    measured: entries.length,
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 4 (#931 class, zero-debt): Ensures TeamHub Agent API handlers and
 * Agent response builders never assign plaintext secrets or raw ingest paths.
 */
export function checkAgentApiSecretIsolation(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = [];
  const routesPath = path.join(
    repoRoot,
    "apps/teamhub/internal/app/routes_agent_api.go",
  );
  const appDir = path.join(repoRoot, "apps/teamhub/internal/app");

  if (!fs.existsSync(routesPath)) {
    violations.push(
      "[agent-api-secret-isolation] Missing apps/teamhub/internal/app/routes_agent_api.go",
    );
    return {
      id: "agent-api-secret-isolation",
      ok: false,
      measured: { handlersScanned: 0, safeRedactedFields: 0 },
      violations,
      ratchetDownCandidates: [],
    };
  }

  const routesStripped = stripGoCommentsPreserveLines(
    fs.readFileSync(routesPath, "utf8"),
  );
  const handlerNames = new Set(
    [...routesStripped.matchAll(/\ba\.([A-Za-z0-9_]+)\s*\)/g)].map((m) => m[1]),
  );

  let safeRedactedFields = 0;
  const goFiles = fs
    .readdirSync(appDir)
    .filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
    .sort();

  for (const fileName of goFiles) {
    const absPath = path.join(appDir, fileName);
    const stripped = stripGoCommentsPreserveLines(
      fs.readFileSync(absPath, "utf8"),
    );
    const lines = stripped.split("\n");
    let currentFn = null;

    for (let i = 0; i < lines.length; i += 1) {
      const fnMatch = lines[i].match(
        /^func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)\s*\(/,
      );
      if (fnMatch) {
        currentFn = fnMatch[1];
      }
      if (
        !currentFn ||
        (!handlerNames.has(currentFn) && !AGENT_HELPER_FN_RE.test(currentFn))
      ) {
        continue;
      }

      const fieldMatch = lines[i].match(SENSITIVE_FIELD_RE);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1];
      const rhs = fieldMatch[2].trim();

      if (SAFE_REDACTED_VALUE_RE.test(rhs)) {
        safeRedactedFields += 1;
      } else {
        violations.push(
          `[agent-api-secret-isolation] apps/teamhub/internal/app/${fileName}:${i + 1} (${currentFn}) assigns non-redacted ${fieldName}: ${rhs}. Enforce secret isolation on the server Agent API boundary, not only in CLI (#931).`,
        );
      }
    }
  }

  return {
    id: "agent-api-secret-isolation",
    ok: violations.length === 0,
    measured: {
      handlersScanned: handlerNames.size,
      safeRedactedFields,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 5 (#928 class, zero-debt): Ensures Human and Agent avatar upload paths
 * both route through full container + pixel decode normalization with zero raw
 * WebP passthrough.
 */
export function checkAvatarValidationParity(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = [];
  const avatarPath = path.join(
    repoRoot,
    "apps/teamhub/internal/agentregistry/agent_avatar.go",
  );
  const imagePath = path.join(
    repoRoot,
    "apps/teamhub/internal/agentregistry/agent_avatar_image.go",
  );

  for (const required of [avatarPath, imagePath]) {
    if (!fs.existsSync(required)) {
      violations.push(
        `[avatar-validation-parity] Missing required file: ${path.relative(repoRoot, required)}`,
      );
    }
  }
  if (violations.length > 0) {
    return {
      id: "avatar-validation-parity",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const avatarStripped = stripGoCommentsPreserveLines(
    fs.readFileSync(avatarPath, "utf8"),
  );
  const imageStripped = stripGoCommentsPreserveLines(
    fs.readFileSync(imagePath, "utf8"),
  );

  const validFn = extractGoFunctionBody(
    avatarStripped,
    "ValidAgentAvatarImage",
  );
  if (!validFn || !/\bNormalizeUploadedAgentAvatarImage\s*\(/.test(validFn)) {
    violations.push(
      "[avatar-validation-parity] ValidAgentAvatarImage must delegate to NormalizeUploadedAgentAvatarImage (no regex/base64-only validation, #928).",
    );
  }

  const updateFn = extractGoFunctionBody(
    avatarStripped,
    "UpdateTenantAgentAvatarTx",
  );
  if (!updateFn || !/\bNormalizeUploadedAgentAvatarImage\s*\(/.test(updateFn)) {
    violations.push(
      "[avatar-validation-parity] UpdateTenantAgentAvatarTx must sanitize Human avatar uploads via NormalizeUploadedAgentAvatarImage (#928).",
    );
  }

  const normalizeFn = extractGoFunctionBody(
    imageStripped,
    "NormalizeUploadedAgentAvatarImage",
  );
  if (!normalizeFn) {
    violations.push(
      "[avatar-validation-parity] Could not locate NormalizeUploadedAgentAvatarImage in agent_avatar_image.go (#928).",
    );
  } else {
    for (const requiredCall of [
      "isSafePNGContainer",
      "isSafeJPEGContainer",
      "isSafeStaticWebPContainer",
      "decodeAvatarImageConfig",
    ]) {
      if (!new RegExp(`\\b${requiredCall}\\s*\\(`).test(normalizeFn)) {
        violations.push(
          `[avatar-validation-parity] NormalizeUploadedAgentAvatarImage must invoke ${requiredCall}() (#928).`,
        );
      }
    }
    const decodeIdx = normalizeFn.indexOf("decodeAvatarImageConfig");
    const preDecode =
      decodeIdx >= 0 ? normalizeFn.slice(0, decodeIdx) : normalizeFn;
    if (/\breturn\s+value\s*,/.test(preDecode)) {
      violations.push(
        "[avatar-validation-parity] NormalizeUploadedAgentAvatarImage must not early-return raw input value before pixel decoding (blocks WebP polyglot/EXIF/ANIM passthrough, #928).",
      );
    }
  }

  return {
    id: "avatar-validation-parity",
    ok: violations.length === 0,
    measured: {
      checkedFunctions: [
        "ValidAgentAvatarImage",
        "UpdateTenantAgentAvatarTx",
        "NormalizeUploadedAgentAvatarImage",
      ],
    },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 6 (#943 class): Enforces parity between Go event_type cases accepted by
 * normalizeOfferedPresentationEvent() and both PostgreSQL CHECK constraints on
 * agent_runtime_status_events across TeamHub migrations.
 */
export function checkRuntimeStatusEventDbParity(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadRatchetBaseline(),
) {
  const violations = [];
  const ratchetDownCandidates = [];
  const statusRelPath = "apps/teamhub/internal/agentruntimestate/status.go";
  const statusAbsPath = path.join(repoRoot, statusRelPath);
  const migrationsDir = path.join(repoRoot, "apps/teamhub/migrations");
  const legacyGaps = baseline.runtime_status_event_db_check_legacy_gaps ?? {};

  if (!fs.existsSync(statusAbsPath)) {
    violations.push(
      `[runtime-status-event-db-parity] Missing required file: ${statusRelPath}`,
    );
    return {
      id: "runtime-status-event-db-parity",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates,
    };
  }

  const strippedGo = stripGoCommentsPreserveLines(
    fs.readFileSync(statusAbsPath, "utf8"),
  );
  const normalizeBody = extractGoFunctionBody(
    strippedGo,
    "normalizeOfferedPresentationEvent",
  );
  if (!normalizeBody) {
    violations.push(
      `[runtime-status-event-db-parity] Could not locate normalizeOfferedPresentationEvent in ${statusRelPath}`,
    );
    return {
      id: "runtime-status-event-db-parity",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates,
    };
  }

  const appEventTypes = [
    ...new Set(
      [
        ...normalizeBody.matchAll(
          /\bcase\s+"([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)"\s*:/g,
        ),
      ].map((m) => m[1]),
    ),
  ].sort();

  const measured = { appEventTypes, constraints: {} };

  for (const constraintName of RUNTIME_EVENT_CHECK_CONSTRAINTS) {
    const latest = extractLatestSqlCheckClause(migrationsDir, constraintName);
    if (!latest) {
      violations.push(
        `[runtime-status-event-db-parity] Could not locate SQL CHECK constraint ${constraintName} in apps/teamhub/migrations/*.sql`,
      );
      continue;
    }
    const dbEventTypes = new Set(
      [...latest.expr.matchAll(EVENT_TYPE_LITERAL_RE)].map((m) => m[1]),
    );
    const missing = appEventTypes.filter((ev) => !dbEventTypes.has(ev));
    const allowedLegacy = new Set(legacyGaps[constraintName] ?? []);
    const unexpectedMissing = missing.filter((ev) => !allowedLegacy.has(ev));

    measured.constraints[constraintName] = {
      sourceMigration: latest.fileName,
      allowedEventTypes: [...dbEventTypes].sort(),
      missingEventTypes: missing,
    };

    if (unexpectedMissing.length > 0) {
      violations.push(
        `[runtime-status-event-db-parity] ${constraintName} (latest in ${latest.fileName}) is missing Go-accepted event_type(s): ${unexpectedMissing.join(", ")}. Add a PostgreSQL migration updating both metadata_check and type_check before accepting new presentation events (#943).`,
      );
    }

    const retiredLegacy = [...allowedLegacy].filter(
      (ev) => !missing.includes(ev),
    );
    if (retiredLegacy.length > 0) {
      ratchetDownCandidates.push({
        guard: "runtime-status-event-db-parity",
        file: constraintName,
        baseline: [...allowedLegacy].sort(),
        actual: missing,
      });
    }
  }

  return {
    id: "runtime-status-event-db-parity",
    ok: violations.length === 0,
    measured,
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 7 (#922 / #976 zero-debt): Ensures darwin resident local-daemon startup
 * retains the libsystem_malloc MallocStackLogging=0 / MallocDebugReport=none
 * re-exec guard so critical memory pressure never reintroduces stderr floods.
 */
export function checkDaemonDarwinMallocGuard(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = [];
  const closeFdRel =
    "apps/computer/local-daemon/cmd/linger-computer-daemon/close_inherited_fds.go";
  const guardRel =
    "apps/computer/local-daemon/cmd/linger-computer-daemon/malloc_guard_darwin.go";
  const closeFdAbs = path.join(repoRoot, closeFdRel);
  const guardAbs = path.join(repoRoot, guardRel);

  if (!fs.existsSync(closeFdAbs)) {
    violations.push(
      `[daemon-darwin-malloc-guard] Missing required file: ${closeFdRel}`,
    );
  }
  if (!fs.existsSync(guardAbs)) {
    violations.push(
      `[daemon-darwin-malloc-guard] Missing required file: ${guardRel}`,
    );
  }
  if (violations.length > 0) {
    return {
      id: "daemon-darwin-malloc-guard",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const closeFdStripped = stripGoCommentsPreserveLines(
    fs.readFileSync(closeFdAbs, "utf8"),
  );
  const closeFn = extractGoFunctionBody(closeFdStripped, "closeInheritedFDs");
  if (!closeFn || !/\bensureDarwinMallocStackLoggingGuard\s*\(/.test(closeFn)) {
    violations.push(
      `[daemon-darwin-malloc-guard] closeInheritedFDs in ${closeFdRel} must invoke ensureDarwinMallocStackLoggingGuard() (#922).`,
    );
  }

  const guardStripped = stripGoCommentsPreserveLines(
    fs.readFileSync(guardAbs, "utf8"),
  );
  for (const requiredToken of [
    '"MallocStackLogging"',
    '"MallocDebugReport"',
    "syscall.Exec",
    "os.Unsetenv",
  ]) {
    if (!guardStripped.includes(requiredToken)) {
      violations.push(
        `[daemon-darwin-malloc-guard] ${guardRel} must retain ${requiredToken} to prevent macOS MallocStackLogging log floods (#922).`,
      );
    }
  }

  return {
    id: "daemon-darwin-malloc-guard",
    ok: violations.length === 0,
    measured: { checkedFiles: [closeFdRel, guardRel] },
    violations,
    ratchetDownCandidates: [],
  };
}

export function runAllAntiRegressionRatchets(
  repoRoot = DEFAULT_REPO_ROOT,
  baseline = loadRatchetBaseline(),
) {
  const checks = [
    checkDaemonPollingSpawns(repoRoot, baseline),
    checkDaemonBinPsSites(repoRoot, baseline),
    checkDaemonSpawnAllowlistCeiling(repoRoot, baseline),
    checkAgentApiSecretIsolation(repoRoot),
    checkAvatarValidationParity(repoRoot),
    checkRuntimeStatusEventDbParity(repoRoot, baseline),
    checkDaemonDarwinMallocGuard(repoRoot),
    checkTearModelInventory(repoRoot, baseline),
    checkSlimPackRuntimeParity(repoRoot, baseline),
    checkTearKnownBugCeiling(repoRoot, baseline),
    checkTaskWikiContextAuthIsolation(repoRoot),
    checkVoiceMediaLiveKitHardening(repoRoot),
    checkWindowsSpawnHideWindowParity(repoRoot),
    checkGoCasefoldByteSliceSafety(repoRoot, baseline),
    checkAgentPackageSecurityBoundary(repoRoot),
    checkDesktopPointChatPrivacyBoundary(repoRoot),
    checkWorldRadioCspAirgapBoundary(repoRoot),
    checkCrossPlatformIpv6SsrfParity(repoRoot, baseline),
    checkPermissionOutputGuardParity(repoRoot),
    checkApfsSymlinkAndWebhookRedactionBoundary(repoRoot),
    checkChromeExtensionCdpTakeoverBoundary(repoRoot),
    checkVoiceMeetingCoachIsolationBoundary(repoRoot),
    checkPrivacyAirlockStrictJsonBoundary(repoRoot),
    checkReadOnlyGitAndPrecheckConfinement(repoRoot, baseline),
    checkDesktopWorkspacePathAndTunFakeIpBoundary(repoRoot),
    checkPrivacyAirlockOrgRegexSyncAndTelemetry(repoRoot),
    checkAutomationPrecheckAndRunSanitizationBoundary(repoRoot, baseline),
    checkWebProxyOpenApiPrefixParity(repoRoot, baseline),
    checkEnterpriseRegexCrossStackParity(repoRoot, baseline),
    checkAutomationRunSecretRedactionCompleteness(repoRoot, baseline),
    checkDaemonLineageReaperSafetyInvariants(repoRoot, baseline),
    checkMobileDeepLinkRouteParity(repoRoot, baseline),
    checkTeamHubCrossHumanAuthAndEnterpriseRbac(repoRoot, baseline),
    checkAgentPersonalArtifactOwnerAndRoomIsolation(repoRoot),
    checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(repoRoot),
    checkMobilePushIntentAndCoreBridgePathBoundary(repoRoot, baseline),
    checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(repoRoot, baseline),
    checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(repoRoot, baseline),
    checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
      repoRoot,
      baseline,
    ),
    checkDesktopKeychainAndCompanionLiveKitProxyBoundary(repoRoot, baseline),
    checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
      repoRoot,
      baseline,
    ),
    checkDaemonWorktreePrecheckAndSweepConfinementBoundary(repoRoot, baseline),
    checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
      repoRoot,
      baseline,
    ),
    checkTeamHubRoutineTaintWebhookDedupeAndBriefingIoBoundary(
      repoRoot,
      baseline,
    ),
    checkBriefingAndLivePanelPrivilegeAndPathBoundary(repoRoot, baseline),
    checkImApprovalPayloadLockPeerRelayAndTeamBotBoundary(repoRoot, baseline),
    checkAutoReviewAndOutboundGuardSecurityBoundary(repoRoot, baseline),
    checkOpenKitchenAirgapAndTeachTaskIsolationBoundary(repoRoot, baseline),
    checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(repoRoot, baseline),
    checkWave4WebNullHydrationAndEnumCrashBoundary(repoRoot, baseline),
    checkCredentialVaultFillNotRevealAndKeychainBoundary(repoRoot),
    checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(repoRoot, baseline),
    checkRoutineSourceFailureAndPrecheckPolicyBoundary(repoRoot, baseline),
    checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary(repoRoot),
    checkRound39SecurityAndNullBoundaryLock(repoRoot),
    checkDaemonMemoryPressureAndDesktopDeferredReloadBoundary(
      repoRoot,
      baseline,
    ),
    checkRound40SessionDiffPreviewAndRecoveryLock(repoRoot),
    checkRound41SecurityHardeningLock(repoRoot),
    checkRound42RRuleOAuthWrappedRatchet(repoRoot, baseline),
    checkRound43WebAccessAuthAndRRuleLock(repoRoot),
    checkRound44P0MeshTaintDeadlockRatchet(repoRoot, baseline),
    checkRound45CompanionHmacNulOfflineLock(repoRoot),
    checkRound45WebNullPayloadCrashRatchet(repoRoot, baseline),
    checkRound46LocalAiControlDispatchParity(repoRoot, baseline),
    checkRound46StrictSchemaAndProactiveNul(repoRoot, baseline),
    checkRound47P0TaintIdorSqlRatchet(repoRoot, baseline),
    checkRound47MeshEnterpriseAirgapRatchet(repoRoot, baseline),
    checkRound48OfflineExcerptRedactionRatchet(repoRoot, baseline),
    checkRound49ModelQueueConcurrencyRatchet(repoRoot, baseline),
    checkWave6Post1846DshHubClitoolsRatchet(repoRoot),
    checkWave6WebVoiceLogoutGlossaryRatchet(repoRoot, baseline),
    checkWave6GitRceSkillsConfinementRatchet(repoRoot),
    checkWave7StrictAirlockOffloadSsrfRatchet(repoRoot),
  ];
  const violations = checks.flatMap((check) => check.violations ?? []);
  const ratchetDownCandidates = checks.flatMap(
    (check) => check.ratchetDownCandidates ?? [],
  );
  const ratchetUpCandidates = checks.flatMap(
    (check) => check.ratchetUpCandidates ?? [],
  );
  return {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
    ratchetUpCandidates,
  };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const repoFlagIdx = args.indexOf("--repo");
  const repoRoot =
    repoFlagIdx >= 0 && args[repoFlagIdx + 1]
      ? path.resolve(args[repoFlagIdx + 1])
      : DEFAULT_REPO_ROOT;
  const result = runAllAntiRegressionRatchets(repoRoot);

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const check of result.checks) {
      const status = check.ok ? "PASS" : "FAIL";
      process.stdout.write(`${status} ${check.id}\n`);
    }
    if (result.ratchetDownCandidates.length > 0) {
      process.stdout.write(
        `\nRatchet-down candidates (${result.ratchetDownCandidates.length}) — consider tightening evolution/guards/ratchet-baselines.json:\n`,
      );
      for (const candidate of result.ratchetDownCandidates) {
        process.stdout.write(
          `  - [${candidate.guard}] ${candidate.file}: baseline=${JSON.stringify(candidate.baseline)} actual=${JSON.stringify(candidate.actual)}\n`,
        );
      }
    }
    if (result.ratchetUpCandidates.length > 0) {
      process.stdout.write(
        `\nRatchet-up candidates (${result.ratchetUpCandidates.length}) — consider raising monotonic floors in evolution/guards/ratchet-baselines.json:\n`,
      );
      for (const candidate of result.ratchetUpCandidates) {
        process.stdout.write(
          `  - [${candidate.guard}] baseline=${JSON.stringify(candidate.baseline)} actual=${JSON.stringify(candidate.actual)}\n`,
        );
      }
    }
    if (result.violations.length > 0) {
      process.stderr.write(
        `\nAnti-regression ratchet violations (${result.violations.length}):\n`,
      );
      for (const violation of result.violations) {
        process.stderr.write(`  - ${violation}\n`);
      }
    }
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
