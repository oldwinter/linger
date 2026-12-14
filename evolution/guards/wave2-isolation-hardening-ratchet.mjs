#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchets locking the security
// boundaries hardened by PR #1341 and PR #1343:
// - Guard 33: Agent personal artifact UserArtifactOwner isolation, sensitive
//   text redaction, and General Agent / Task Room membership confinement
//   (#1235 / #1258 / #1274 / #1275)
// - Guard 34: Connected Apps fail-closed batch/SSRF, TeamHub CLI web open
//   SSRF/redirect/airgap/fencing, Restart-Resume RBAC & ManualResumeRun
//   invariants, and per-Human meeting hide ownership (#1186 / #1189 / #1190 /
//   #1238 / #1239)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");

function stripTsComments(source) {
  let out = "";
  for (let i = 0; i < source.length; ) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        out += cur;
        if (cur === "\\" && i + 1 < source.length) {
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
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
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

function readBalancedBraces(src, openBraceIndex) {
  if (openBraceIndex < 0 || src[openBraceIndex] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIndex; i < src.length; i += 1) {
    const ch = src[i];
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
      if (depth === 0) return src.slice(openBraceIndex, i + 1);
    }
  }
  return null;
}

function readTsFnBody(strippedTs, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
    "m",
  );
  const match = declRe.exec(strippedTs);
  if (!match) return null;
  let idx = match.index + match[0].length - 1;
  let parenDepth = 0;
  let braceStart = -1;
  for (; idx < strippedTs.length; idx += 1) {
    const ch = strippedTs[idx];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) {
      const prefix = strippedTs.slice(match.index, idx);
      const angleOpen = (prefix.match(/</g) ?? []).length;
      const angleClose = (prefix.match(/>/g) ?? []).length;
      if (angleOpen <= angleClose) {
        braceStart = idx;
        break;
      }
    }
  }
  return readBalancedBraces(strippedTs, braceStart);
}

function goFnReachesPattern(startFnName, patternRe, strippedGo, maxDepth = 4) {
  const visited = new Set();
  const dfs = (fnName, depth) => {
    if (visited.has(fnName)) return false;
    visited.add(fnName);
    const body = readGoFnBlock(strippedGo, fnName);
    if (!body) return false;
    if (patternRe.test(body)) return true;
    if (depth >= maxDepth) return false;
    const callRe = /\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = callRe.exec(body)) !== null) {
      const callee = m[1];
      if (!visited.has(callee) && dfs(callee, depth + 1)) {
        return true;
      }
    }
    return false;
  };
  return dfs(startFnName, 0);
}

function readGoVarInitializer(strippedGo, varName) {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`\\bvar\\s+${escaped}\\b[^=\\n]*=`, "m");
  const match = declRe.exec(strippedGo);
  if (!match) return null;
  const start = match.index;
  let i = match.index + match[0].length;
  let parenDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let sawDelimiter = false;
  for (; i < strippedGo.length; i += 1) {
    const ch = strippedGo[i];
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
    if (ch === "(") {
      parenDepth += 1;
      sawDelimiter = true;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && sawDelimiter) {
        return strippedGo.slice(start, i + 1);
      }
    } else if (ch === "{") {
      braceDepth += 1;
      sawDelimiter = true;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (parenDepth === 0 && braceDepth === 0 && sawDelimiter) {
        return strippedGo.slice(start, i + 1);
      }
    } else if (ch === "\n" && parenDepth === 0 && braceDepth === 0) {
      return strippedGo.slice(start, i);
    }
  }
  return strippedGo.slice(start);
}

function loadRequiredFiles(repoRoot, guardId, specs) {
  const missing = [];
  const loaded = {};
  for (const [key, spec] of Object.entries(specs)) {
    const abs = path.join(repoRoot, spec.rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${spec.rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[key] =
      spec.lang === "ts" ? stripTsComments(raw) : stripGoSourceComments(raw);
  }
  return { missing, loaded };
}

/**
 * Guard 33 (#1235 / #1258 / #1274 / #1275, zero-debt): Locks unified
 * `authorizeUserArtifactOwnerAction`, `SanitizeAgentSensitiveText`, and
 * `ResolveEffectiveRedact` across all 6 personal artifact Agent CLI domains
 * (Widgets, Needs You inbox, Life Alchemy, Personal Wiki/Memory, Live Studio,
 * Wiki Annotations) and locks `verifyAgentRoomReadAccess` Room membership &
 * Task Room confinement on Agent room reads and message pins.
 */
export function checkAgentPersonalArtifactOwnerAndRoomIsolation(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "agent-personal-artifact-owner-and-room-isolation";
  const specs = {
    cliFacade: {
      rel: "apps/teamhub/internal/app/cli_facade.go",
      lang: "go",
    },
    widgets: {
      rel: "apps/teamhub/internal/app/contract_server_agent_widgets.go",
      lang: "go",
    },
    inbox: {
      rel: "apps/teamhub/internal/app/contract_server_agent_inbox.go",
      lang: "go",
    },
    alchemy: {
      rel: "apps/teamhub/internal/app/contract_server_agent_alchemy.go",
      lang: "go",
    },
    wikiPersonal: {
      rel: "apps/teamhub/internal/app/contract_server_agent_wiki_personal.go",
      lang: "go",
    },
    wikiAnnotations: {
      rel: "apps/teamhub/internal/app/contract_server_agent_wiki_annotations.go",
      lang: "go",
    },
    studio: {
      rel: "apps/teamhub/internal/app/contract_server_agent_studio.go",
      lang: "go",
    },
    roomLifecycle: {
      rel: "apps/teamhub/internal/app/contract_server_agent_room_lifecycle.go",
      lang: "go",
    },
    messagePins: {
      rel: "apps/teamhub/internal/app/contract_server_agent_message_pins.go",
      lang: "go",
    },
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, specs);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];

  const authOwnerFn = readGoFnBlock(
    loaded.cliFacade,
    "authorizeUserArtifactOwnerAction",
  );
  if (
    !authOwnerFn ||
    !authOwnerFn.includes("UserArtifactOwnerActorID") ||
    !authOwnerFn.includes("UserArtifactOwnerAccountID") ||
    !authOwnerFn.includes("ownerActorID != sponsorActorID")
  ) {
    violations.push(
      `[${guardId}] authorizeUserArtifactOwnerAction in ${specs.cliFacade.rel} must require bound UserArtifactOwnerActorID/UserArtifactOwnerAccountID and reject Sponsor/owner conflicts (#1274).`,
    );
  }

  const sanitizeTextFn = readGoFnBlock(
    loaded.cliFacade,
    "SanitizeAgentSensitiveText",
  );
  if (
    !sanitizeTextFn ||
    !sanitizeTextFn.includes('"\\x00"') ||
    !sanitizeTextFn.includes("StripHostPaths(") ||
    !sanitizeTextFn.includes("agentSensitiveSecretPatterns") ||
    !sanitizeTextFn.includes("webhook.RedactAgentText(")
  ) {
    violations.push(
      `[${guardId}] SanitizeAgentSensitiveText in ${specs.cliFacade.rel} must strip NUL bytes, host paths, secret patterns, and run webhook.RedactAgentText() (#1258 / #1275).`,
    );
  }

  const resolveRedactFn = readGoFnBlock(
    loaded.cliFacade,
    "ResolveEffectiveRedact",
  );
  if (
    !resolveRedactFn ||
    !resolveRedactFn.includes('auth.AgentType != "anotherme"') ||
    !resolveRedactFn.includes("IsReadOnlySweep()") ||
    !resolveRedactFn.includes("ExternalNonOwner") ||
    !resolveRedactFn.includes("ParticipantTaskID")
  ) {
    violations.push(
      `[${guardId}] ResolveEffectiveRedact in ${specs.cliFacade.rel} must default redact=true and permit redact=false only for AnotherMe outside read_only_sweep, ExternalNonOwner, and Task contexts (#1275).`,
    );
  }

  // Per-handler function-body verification across all 6 personal artifact domains (#1274/#1275/#1381):
  // uncalled dead helpers can never satisfy auth or redaction requirements.
  const artifactDomains = [
    {
      key: "widgets",
      handlers: [
        "listAgentPinnedWidgets",
        "createAgentPinnedWidget",
        "updateAgentPinnedWidget",
        "deleteAgentPinnedWidget",
      ],
    },
    {
      key: "inbox",
      handlers: [
        "getAgentNeedsYouInbox",
        "snoozeAgentNeedsYouInboxItem",
        "unsnoozeAgentNeedsYouInboxItem",
      ],
      sanitizeHandlers: ["getAgentNeedsYouInbox"],
    },
    {
      key: "alchemy",
      handlers: [
        "getAgentAlchemyStatus",
        "generateAgentAlchemyTicket",
        "updateAgentAlchemyTicket",
        "actAgentAlchemyFlashback",
        "actAgentAlchemyUndercurrent",
      ],
    },
    {
      key: "wikiPersonal",
      handlers: [
        "getAgentWikiStatus",
        "refreshAgentWiki",
        "getAgentWikiPreview",
        "getAgentWikiGraph",
        "listAgentWikiRelated",
        "listAgentWikiMemory",
        "getAgentWikiMemory",
      ],
      sanitizeHandlers: [
        "getAgentWikiStatus",
        "getAgentWikiPreview",
        "getAgentWikiGraph",
        "listAgentWikiRelated",
        "listAgentWikiMemory",
        "getAgentWikiMemory",
      ],
    },
    {
      key: "wikiAnnotations",
      handlers: [
        "listAgentWikiAnnotations",
        "createAgentWikiAnnotation",
        "updateAgentWikiAnnotation",
        "deleteAgentWikiAnnotation",
      ],
    },
    {
      key: "studio",
      handlers: ["getAgentStudioSnapshot", "getAgentStudioTimelapse"],
      redactHandlers: ["getAgentStudioSnapshot", "getAgentStudioTimelapse"],
    },
  ];
  const ownerAuthRe = /\bauthorizeUserArtifactOwnerAction\s*\(/;
  const sanitizeRe = /\bSanitizeAgentSensitiveText\s*\(/;
  const resolveRedactRe = /\bResolveEffectiveRedact\s*\(/;
  const domainAuthCounts = {};
  for (const domain of artifactDomains) {
    let authedCount = 0;
    for (const handlerName of domain.handlers) {
      if (goFnReachesPattern(handlerName, ownerAuthRe, loaded[domain.key], 2)) {
        authedCount += 1;
      } else {
        violations.push(
          `[${guardId}] Handler ${handlerName} in ${specs[domain.key].rel} must call authorizeUserArtifactOwnerAction() (#1274 / #1381).`,
        );
      }
    }
    domainAuthCounts[domain.key] = authedCount;

    for (const handlerName of domain.sanitizeHandlers ?? []) {
      if (!goFnReachesPattern(handlerName, sanitizeRe, loaded[domain.key], 4)) {
        violations.push(
          `[${guardId}] Handler ${handlerName} in ${specs[domain.key].rel} must reach SanitizeAgentSensitiveText() in its live response path (#1275 / #1381).`,
        );
      }
    }
    for (const handlerName of domain.redactHandlers ?? []) {
      if (
        !goFnReachesPattern(handlerName, resolveRedactRe, loaded[domain.key], 4)
      ) {
        violations.push(
          `[${guardId}] Handler ${handlerName} in ${specs[domain.key].rel} must reach ResolveEffectiveRedact() in its live execution path (#1275 / #1381).`,
        );
      }
    }
  }

  const verifyRoomFn = readGoFnBlock(
    loaded.roomLifecycle,
    "verifyAgentRoomReadAccess",
  );
  if (
    !verifyRoomFn ||
    !verifyRoomFn.includes("ParticipantTaskID") ||
    !verifyRoomFn.includes("roomID != ctxRoomID") ||
    !verifyRoomFn.includes("IsAgentActiveRoomMember(")
  ) {
    violations.push(
      `[${guardId}] verifyAgentRoomReadAccess in ${specs.roomLifecycle.rel} must enforce Task Room confinement and IsAgentActiveRoomMember() for non-AnotherMe/Task reads (#1235).`,
    );
  }

  const getRoomFn = readGoFnBlock(loaded.roomLifecycle, "getAgentRoom");
  if (!getRoomFn || !getRoomFn.includes("verifyAgentRoomReadAccess(")) {
    violations.push(
      `[${guardId}] getAgentRoom in ${specs.roomLifecycle.rel} must enforce verifyAgentRoomReadAccess() (#1235).`,
    );
  }

  const listPinsFn = readGoFnBlock(loaded.messagePins, "listAgentMessagePins");
  if (!listPinsFn || !listPinsFn.includes("verifyAgentRoomReadAccess(")) {
    violations.push(
      `[${guardId}] listAgentMessagePins in ${specs.messagePins.rel} must enforce verifyAgentRoomReadAccess() (#1235).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(specs).map((s) => s.rel),
      domainAuthCounts,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 34 (#1186 / #1189 / #1190 / #1238 / #1239, zero-debt): Locks Connected
 * Apps fail-closed calendar batch & SSRF transport, TeamHub CLI `web open`
 * public-only SSRF/redirect/airgap/prompt-injection fencing, Restart-Resume
 * Enterprise RBAC & 6 ManualResumeRun safety invariants, and per-Human
 * meeting hide ownership scoping.
 */
export function checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "teamhub-connected-apps-webopen-and-restart-resume-boundary";
  const specs = {
    connectedAccess: {
      rel: "apps/teamhub/internal/agentconnectedapps/access.go",
      lang: "go",
    },
    connectedFiles: {
      rel: "apps/teamhub/internal/agentconnectedapps/files.go",
      lang: "go",
    },
    webPage: {
      rel: "apps/teamhub-cli/src/web-page.ts",
      lang: "ts",
    },
    restartHandlers: {
      rel: "apps/teamhub/internal/app/handlers_restart_resume.go",
      lang: "go",
    },
    restartService: {
      rel: "apps/teamhub/internal/restartresume/service.go",
      lang: "go",
    },
    voiceEvents: {
      rel: "apps/teamhub/internal/voice/voice_events.go",
      lang: "go",
    },
    personalWikiHandlers: {
      rel: "apps/teamhub/internal/app/handlers_personal_wiki.go",
      lang: "go",
    },
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, specs);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [];

  // 1. Connected Apps batch + file-transfer SSRF (#1189).
  const batchFn = readGoFnBlock(
    loaded.connectedAccess,
    "calendarBatchHasOnlyNonDeleteOps",
  );
  if (
    !batchFn ||
    !batchFn.includes('"operations"') ||
    !batchFn.includes('"requests"') ||
    !batchFn.includes("opsKeyCount != 1") ||
    !batchFn.includes('"x-http-method-override"') ||
    !batchFn.includes('"GET", "POST", "PUT", "PATCH"')
  ) {
    violations.push(
      `[${guardId}] calendarBatchHasOnlyNonDeleteOps in ${specs.connectedAccess.rel} must reject dual operations/requests keys, method override headers, and non-GET/POST/PUT/PATCH methods (#1189).`,
    );
  }
  // Scope Connected Apps SSRF check strictly to `var fileTransferClient` initializer
  // (plus any helper directly invoked by that initializer) and verify StageFile uses it (#1189 / #1381).
  const fileTransferInit = readGoVarInitializer(
    loaded.connectedFiles,
    "fileTransferClient",
  );
  let fileTransferScope = fileTransferInit ?? "";
  if (fileTransferInit) {
    const initCallRe = /\b([A-Za-z_]\w*)\s*\(/g;
    let im;
    while ((im = initCallRe.exec(fileTransferInit)) !== null) {
      const helperBody = readGoFnBlock(loaded.connectedFiles, im[1]);
      if (helperBody) fileTransferScope += `\n${helperBody}`;
    }
  }
  const stageFileFn = readGoFnBlock(loaded.connectedFiles, "StageFile");
  if (
    !fileTransferInit ||
    !fileTransferScope.includes("netaddr.NewHTTPClient(") ||
    !fileTransferScope.includes("netaddr.PolicyPublicOnly") ||
    !fileTransferScope.includes("http.ErrUseLastResponse") ||
    (stageFileFn && !stageFileFn.includes("fileTransferClient"))
  ) {
    violations.push(
      `[${guardId}] var fileTransferClient in ${specs.connectedFiles.rel} must be initialized with netaddr.NewHTTPClient(PolicyPublicOnly) + http.ErrUseLastResponse and used by StageFile (#1189 / #1381).`,
    );
  }

  // 2. TeamHub CLI web open SSRF, redirect, air-gap, and untrusted fence (#1186).
  const openDirectFn = readTsFnBody(loaded.webPage, "openDirect");
  if (
    !loaded.webPage.includes("@linger/service-kit/netaddr") ||
    !loaded.webPage.includes("@linger/service-kit/airgap") ||
    !openDirectFn ||
    !openDirectFn.includes("isDirectFetchAirgapBlocked(") ||
    !/redirect\s*:\s*["']manual["']/.test(openDirectFn) ||
    !openDirectFn.includes("redirectStatuses.has(") ||
    !openDirectFn.includes("webURL(") ||
    !openDirectFn.includes("fenceDirectWebPage(")
  ) {
    violations.push(
      `[${guardId}] openDirect in ${specs.webPage.rel} must enforce @linger/service-kit/netaddr, Air-Gapped Mode blocking, manual redirect re-validation, and fenceDirectWebPage() (#1186).`,
    );
  }

  // 3. Restart-Resume Enterprise RBAC & ManualResumeRun safety invariants (#1238 / #1239).
  const updateSettingsFn = readGoFnBlock(
    loaded.restartHandlers,
    "updateRestartResumeSettings",
  );
  if (
    !updateSettingsFn ||
    !updateSettingsFn.includes("ent.RoleOwner") ||
    !updateSettingsFn.includes("ent.RoleAdmin") ||
    !updateSettingsFn.includes("ent.RoleSecurityAdmin")
  ) {
    violations.push(
      `[${guardId}] updateRestartResumeSettings in ${specs.restartHandlers.rel} must enforce Enterprise Owner/Admin/SecurityAdmin RBAC (#1238).`,
    );
  }

  const manualResumeFn = readGoFnBlock(
    loaded.restartService,
    "ManualResumeRun",
  );
  if (
    !manualResumeFn ||
    !manualResumeFn.includes("isValidIdentifierToken(") ||
    !manualResumeFn.includes("LockAgentExecutionContext(") ||
    !manualResumeFn.includes("SupersededByNewerRun") ||
    !manualResumeFn.includes("HasOpenNonNativeDecision") ||
    !manualResumeFn.includes("isEligibleVisibility(") ||
    !manualResumeFn.includes("lookupReplyDelivered(")
  ) {
    violations.push(
      `[${guardId}] ManualResumeRun in ${specs.restartService.rel} must preserve identifier validation, context locking, superseded/decision/visibility guards, and already-replied detection (#1239).`,
    );
  }

  // 4. Per-Human meeting hide ownership scoping (#1190 / #1381).
  const hideMeetingFn = readGoFnBlock(loaded.voiceEvents, "HideMeeting");
  if (!hideMeetingFn || !hideMeetingFn.includes("OwnerActorID")) {
    violations.push(
      `[${guardId}] HideMeeting in ${specs.voiceEvents.rel} must scope hidden state by OwnerActorID (#1190).`,
    );
  }
  const hideMeetingHandlerFn = readGoFnBlock(
    loaded.personalWikiHandlers,
    "hideMeeting",
  );
  if (
    !hideMeetingHandlerFn ||
    !/a\.voice\.HideMeeting\s*\([^;\n]*wiki\.OwnerActorID/.test(
      hideMeetingHandlerFn,
    )
  ) {
    violations.push(
      `[${guardId}] hideMeeting handler in ${specs.personalWikiHandlers.rel} must pass wiki.OwnerActorID to a.voice.HideMeeting() (#1190 / #1381).`,
    );
  }

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(specs).map((s) => s.rel),
    },
    violations,
    ratchetDownCandidates: [],
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const results = [
    checkAgentPersonalArtifactOwnerAndRoomIsolation(),
    checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(),
  ];
  const ok = results.every((r) => r.ok);
  if (process.argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok, checks: results }, null, 2)}\n`,
    );
  } else {
    for (const r of results) {
      process.stdout.write(`${r.ok ? "PASS" : "FAIL"} ${r.id}\n`);
      for (const v of r.violations) {
        process.stderr.write(`  - ${v}\n`);
      }
    }
  }
  process.exitCode = ok ? 0 : 1;
}
