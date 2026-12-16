import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary as checkGuard53 } from "./wave5-round38-security-lock-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave5-round38-security-lock-ratchet.mjs",
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-wave5-g53-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mustReplace(source, from, to) {
  assert.ok(
    source.includes(from),
    `Expected fixture to include substring: ${from}`,
  );
  return source.replace(from, to);
}

const GUARD53_FILES = {
  autoReview:
    "apps/computer/local-daemon/internal/permission/autoreview_lingerx.go",
  heuristics: "apps/computer/local-daemon/internal/autoreview/heuristics.go",
  readOnlySweep:
    "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
  serviceKitPrivacy: "packages/service-kit/src/teach-task-privacy.ts",
  domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
  agentCredSvc: "apps/teamhub/internal/agentcredential/service.go",
  enterprisePgRepo:
    "apps/teamhub/internal/enterprise/service/postgres_repository.go",
  decisionVal: "apps/teamhub/internal/typedcard/decision_validation_lingerx.go",
  decisionHandlers:
    "apps/teamhub/internal/app/handlers_typed_card_decisions.go",
  imHandlers: "apps/teamhub/internal/app/handlers_im_channels.go",
  leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
  connAppSvc: "apps/teamhub/internal/agentconnectedapps/service.go",
  draftPayload:
    "apps/teamhub/internal/agentconnectedapps/draft_payload_lingerx.go",
  gradAutonomy: "apps/teamhub/internal/typedcard/graduated_autonomy_lingerx.go",
};

function makeHardenedGuard53Fixture(overrides = {}) {
  return {
    [GUARD53_FILES.autoReview]: `package permission
func canHonorAutoReviewExplicitAllow(req Request, ws string, outcome AutoReviewOutcome) bool {
  if outcome.Hint != nil {
    risk := outcome.Hint.RiskTier
    if risk == "high" || risk == "irreversible" ||
      outcome.Hint.IrreversibleBoundary != "" ||
      outcome.Hint.InjectionDetected || outcome.Hint.EnterpriseLocked {
      return false
    }
  }
  const browserName = strings.TrimPrefix(toolLower, "mcp__browser__")
  if browserName == "browser_evaluate" || browserName == "browser_run_code" ||
    browserName == "browser_file_upload" || browserName == "browser_install" {
    return false
  }
  if strings.HasPrefix(toolLower, "mcp__computer__") { return false }
  if canonical == "applypatch" {
    if strings.Contains(patch, "*** Delete File:") { return false }
    if !CodexPatchAllowed(patch, ws, ws) { return false }
    if ps, ok := extractFileWriteTargets(req.Input); ok {
      for _, p := range ps {
        if !autoReviewFileTargetAllowed(p, ws) { return false }
      }
    }
    return true
  }
  if autoReviewFileWriteTools[canonical] || surfaceLower == "file_edit" {
    paths, ok := extractFileWriteTargets(req.Input)
    if !ok || len(paths) == 0 { return false }
    for _, p := range paths {
      if !autoReviewFileTargetAllowed(p, ws) { return false }
    }
    return true
  }
  if IsShellTool(tool) || surfaceLower == "shell" {
    return autoReviewShellCommandAllowed(canonical, req.Command, req.Input, ws)
  }
  return false
}
func autoReviewShellCommandAllowed(tool, cmd, input, workspace string) bool {
  if tool == "powershell" {
    steps, ok := parsePowerShellSteps(cmd)
    if !ok || len(steps) != 1 { return false }
    return true
  }
  steps, ok := parseShell(cmd)
  if !ok || len(steps) != 1 { return false }
  step := steps[0]
  if step.pipeIn || step.pipeOut || step.heredoc || len(step.redirects) != 0 {
    return false
  }
  return autoReviewShellStepAllowed(step, workspace)
}
`,
    [GUARD53_FILES.heuristics]: `package autoreview
func classifyConnectedApp(rawTool, rawInput, dom string) ActionClassification {
  toolTokens := normalizeIdentifierTokens(rawTool)
  innerSlugs := extractConnectedAppInnerSlugs(rawInput)
  innerTokens := normalizeIdentifierTokens(strings.Join(innerSlugs, " "))
  matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)
  switch {
  case paymentHintRe.MatchString(matchScope):
    return ActionClassification{DefaultDecision: DecisionAsk}
  case deleteHintRe.MatchString(matchScope):
    return ActionClassification{DefaultDecision: DecisionAsk}
  case connectedAppSendRe.MatchString(matchScope):
    return ActionClassification{DefaultDecision: DecisionAsk}
  case securityMutateHintRe.MatchString(matchScope):
    return ActionClassification{DefaultDecision: DecisionAsk}
  case connectedAppReadRe.MatchString(toolTokens):
    return ActionClassification{DefaultDecision: DecisionAllow}
  }
  return ActionClassification{}
}
`,
    [GUARD53_FILES.readOnlySweep]: `package permission
func isReadOnlySweepPathKey(normKey string, includePattern bool) bool {
  return strings.HasSuffix(normKey, "path") ||
    strings.HasSuffix(normKey, "dir") ||
    strings.HasSuffix(normKey, "directory") ||
    strings.HasSuffix(normKey, "file")
}
func checkReadOnlySweepProtectedPaths(tool, inputJSON, ws string) string {
  var payload map[string]any
  if err := json.Unmarshal([]byte(inputJSON), &payload); err != nil {
    return "malformed json"
  }
  if payload == nil {
    return "nil payload"
  }
  var paths []string
  collectSweepPaths(payload, false, &paths)
  for _, candidate := range paths {
    if reason := confineSweepPath(candidate, ws); reason != "" {
      return reason
    }
  }
  return ""
}
func collectSweepPaths(node any, includePattern bool, out *[]string) {
  m, ok := node.(map[string]any)
  if !ok { return }
  for k, v := range m {
    normKey := normalizeSweepKey(k)
    isPathKey := isReadOnlySweepPathKey(normKey, includePattern)
    switch typed := v.(type) {
    case string:
      if isPathKey && typed != "" {
        *out = append(*out, typed)
      }
    case []any:
      for _, elem := range typed { collectSweepPaths(elem, includePattern, out) }
    case map[string]any:
      collectSweepPaths(typed, includePattern, out)
    }
  }
}
`,
    [GUARD53_FILES.serviceKitPrivacy]: `const PASSWORD_FIELD_HINT_RE =
  /(?:^|[^a-z0-9])(?:password|secret)(?:\\d+)?(?:$|[^a-z0-9])/iu;
const VERIFICATION_CODE_HINT_RE =
  /(?:^|[^a-z0-9])(?:otp|totp)(?:\\d+)?(?:$|[^a-z0-9])/iu;
const CREDIT_CARD_CANDIDATE_RE =
  /(?:3[47]\\d{2}[ -]?\\d{6}[ -]?\\d{5}|4\\d{3}[ -]?\\d{4}[ -]?\\d{4}[ -]?\\d{4})/gu;
const SENSITIVE_URL_PARAM_RE =
  /(?:^|[^a-z0-9])(?:token|password|code)(?:\\d+)?(?:$|[^a-z0-9])/iu;
const SENSITIVE_AUTH_PATH_RE =
  /(?:^|[^a-z0-9])(?:login|oauth)(?:\\d+)?(?:$|[^a-z0-9])/iu;
function normalizeIdentifierWords(value: string): string {
  return stripNulBytes(value).replace(/([a-z])([A-Z])/gu, "$1 $2");
}
function isSensitiveUrlParamName(key: string): boolean {
  const normalized = normalizeIdentifierWords(key);
  return SENSITIVE_URL_PARAM_RE.test(normalized);
}
export function isSensitiveAuthUrl(rawUrl?: string): boolean {
  const decodedPath = normalizeIdentifierWords(rawUrl ?? "");
  return SENSITIVE_AUTH_PATH_RE.test(decodedPath);
}
export function classifyTeachTaskMaskReason(input: { fieldName?: string }) {
  const fieldMeta = normalizeIdentifierWords(input.fieldName ?? "");
  return PASSWORD_FIELD_HINT_RE.test(fieldMeta) ? "password_field" : null;
}
`,
    [GUARD53_FILES.domHook]: `const DOM_SECRET_VALUE_RES = [
  /(?<![0-9A-Za-z-])(?:3[47]\\d{2}[ -]?\\d{6}[ -]?\\d{5}|4\\d{3}[ -]?\\d{4}[ -]?\\d{4}[ -]?\\d{4})(?![0-9A-Za-z-])/,
];
export function buildBrowserDomObserverScript(): string {
  const secretValueResLiteral = "[" + DOM_SECRET_VALUE_RES.map((re) => re.toString()).join(",") + "]";
  return \`const SECRET_VALUE_RES = \${secretValueResLiteral};\`;
}
`,
    [GUARD53_FILES.agentCredSvc]: `package agentcredential
const q = \`SELECT 1 FROM local_computers lc WHERE lc.computer_id = $1\`
`,
    [GUARD53_FILES.enterprisePgRepo]: `package service
const q1 = \`SELECT computer_id FROM local_computers WHERE owner_actor_id = $1\`
const q2 = \`UPDATE auth_sessions SET revoked_reason = CASE WHEN revoked_at IS NULL THEN 'admin_revoked' ELSE revoked_reason END\`
`,
    [GUARD53_FILES.decisionVal]: `package typedcard
func HasInvalidNULOrUTF8(s string) bool {
  return strings.IndexByte(s, 0) >= 0 || !utf8.ValidString(s)
}
func hasInvalidNULOrUTF8Value(v any) bool {
  switch x := v.(type) {
  case string:
    return HasInvalidNULOrUTF8(x)
  case []any:
    for _, item := range x {
      if hasInvalidNULOrUTF8Value(item) { return true }
    }
  case map[string]any:
    for k, val := range x {
      if HasInvalidNULOrUTF8(k) || hasInvalidNULOrUTF8Value(val) { return true }
    }
  }
  return false
}
func HasInvalidDecisionCommandStrings(id string, cmd DecisionAnswerCommand) bool {
  return hasInvalidNULOrUTF8Value(cmd.Links) ||
    hasInvalidNULOrUTF8Value(cmd.AttachmentUploadIDs) ||
    hasInvalidNULOrUTF8Value(cmd.Answers)
}
`,
    [GUARD53_FILES.decisionHandlers]: `package app
func (a *App) decideTypedCardDecision(c *gin.Context) {
  if typedcard.HasInvalidDecisionCommandStrings(decisionID, command) {
    a.writeInvalidCardError(c)
    return
  }
  _, _ = a.typedCards.DecideDecision(c.Request.Context(), accountID, decisionID, command)
}
`,
    [GUARD53_FILES.imHandlers]: `package app
func (a *App) getInternalIMChannelDecisionState(c *gin.Context) {
  if typedcard.HasInvalidNULOrUTF8(bindingID) ||
    typedcard.HasInvalidNULOrUTF8(decisionID) {
    a.writeInvalidCardError(c)
    return
  }
  _, _ = a.imChannels.CheckDecisionOpen(c.Request.Context(), bindingID, decisionID)
}
func (a *App) decideInternalIMChannelDecision(c *gin.Context) {
  if typedcard.HasInvalidNULOrUTF8(bindingID) ||
    typedcard.HasInvalidNULOrUTF8(decisionID) {
    a.writeInvalidCardError(c)
    return
  }
  if typedcard.HasInvalidNULOrUTF8(senderExternalID) ||
    typedcard.HasInvalidNULOrUTF8(source) ||
    typedcard.HasInvalidDecisionCommandStrings(decisionID, cmd) {
    a.writeInvalidCardError(c)
    return
  }
  _, _ = a.imChannels.DecideCardVerified(c.Request.Context(), bindingID, decisionID)
}
`,
    [GUARD53_FILES.leakGuard]: `package teambot
func collapseSpacesUnicode(s string) string {
  for _, r := range s {
    if unicode.IsSpace(r) { continue }
  }
  return s
}
func replaceCaseInsensitive(haystack, needle, repl string) string {
  for cur < len(haystack) {
    r, sz := utf8.DecodeRuneInString(haystack[cur:])
    if sz <= 0 || !unicode.IsSpace(r) {
      break
    }
    cur += sz
  }
  return haystack
}
func replaceCaseInsensitiveRegexFallback(haystack, needle, repl string) string {
  pat, err := regexp.Compile("(?i)" + strings.Join(quoted, \`[\\s\\v\\x{0085}\\p{Z}]+\`))
  if err != nil { return haystack }
  return pat.ReplaceAllString(haystack, repl)
}
`,
    [GUARD53_FILES.connAppSvc]: `package agentconnectedapps
func (s *Service) execute(ctx Context) (Result, error) {
  irreversible, catLocked, disableAutonomy := s.evaluateConnectorAutonomyBeforeExecute(ctx, conn, act, canRemember)
  if irreversible {
    hold = true
    canRemember = false
  }
  if catLocked || disableAutonomy {
    hold = true
  }
  if hold {
    return s.prepareConfirmation(ctx, conn, act, canRemember)
  }
  return Result{}, nil
}
`,
    [GUARD53_FILES.draftPayload]: `package agentconnectedapps
func applyEditedBodyToArguments(
  slug string, args map[string]any, body string,
) error {
  switch slug {
  case "SLACK_SEND_MESSAGE":
    args["markdown_text"] = body
    if _, exists := args["text"]; exists {
      args["text"] = body
    }
    delete(args, "blocks")
    delete(args, "attachments")
    return nil
  }
  return ErrInvalid
}
`,
    [GUARD53_FILES.gradAutonomy]: `package typedcard
func (s *Service) RevokeRuntimeCategoryAutonomy(ctx Context, tid, aid, cat string) (int64, error) {
  _, err := tx.Exec(ctx, \`UPDATE external_connection_agent_grants SET write_policy = 'auto' WHERE write_policy = 'always_allow'\`)
  if err != nil {
    return 0, err
  }
  return 1, nil
}
`,
    ...overrides,
  };
}

describe("evolution/guards Guard 53 live repository checks (Round 38 security lock)", () => {
  test("passes live repo with zero violations across all 14 guarded files", () => {
    const res = checkGuard53(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.violationCount, 0);
    assert.equal(res.measured.checkedFiles.length, 14);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 1);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("Guard 53 isolated 17/17 #1631 regression & spoof proofs", () => {
  test("passes hardened fixture with zero violations", () => {
    withTempRepo(makeHardenedGuard53Fixture(), (dir) => {
      const res = checkGuard53(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  const base = makeHardenedGuard53Fixture();
  const isolatedCases = [
    [
      "G53-1A autoReviewFileWriteTools skips target check despite applypatch",
      GUARD53_FILES.autoReview,
      (s) =>
        mustReplace(
          s,
          `  if autoReviewFileWriteTools[canonical] || surfaceLower == "file_edit" {
    paths, ok := extractFileWriteTargets(req.Input)
    if !ok || len(paths) == 0 { return false }
    for _, p := range paths {
      if !autoReviewFileTargetAllowed(p, ws) { return false }
    }
    return true
  }`,
          `  if autoReviewFileWriteTools[canonical] || surfaceLower == "file_edit" {
    return true
  }`,
        ),
      "autoreview_lingerx.go",
    ],
    [
      "G53-1B shell drops redirects check",
      GUARD53_FILES.autoReview,
      (s) => mustReplace(s, "|| len(step.redirects) != 0", ""),
      "autoreview_lingerx.go",
    ],
    [
      "G53-1C canHonorAutoReviewExplicitAllow drops Hint risk gate",
      GUARD53_FILES.autoReview,
      (s) => mustReplace(s, "if outcome.Hint != nil {", "if 1 + 1 == 3 {"),
      "autoreview_lingerx.go",
    ],
    [
      "G53-2A heuristics ignores toolTokens/innerTokens in matchScope",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          'matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)',
          "matchScope := rawTool",
        ),
      "heuristics.go",
    ],
    [
      "G53-2A heuristics clobbers matchScope = rawTool before switch",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          'matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)',
          'matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n  matchScope = rawTool',
        ),
      "heuristics.go",
    ],
    [
      "G53-2A heuristics clobbers innerTokens before matchScope",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          'matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)',
          'innerTokens = ""\n  matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)',
        ),
      "heuristics.go",
    ],
    [
      "G53-2B heuristics hoists connectedAppReadRe DecisionAllow before payment",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          `  case paymentHintRe.MatchString(matchScope):`,
          `  case connectedAppReadRe.MatchString(toolTokens):
    return ActionClassification{DefaultDecision: DecisionAllow}
  case paymentHintRe.MatchString(matchScope):`,
        ),
      "heuristics.go",
    ],
    [
      "G53-2B heuristics hoists connectedAppReadRe if-return before switch",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          "  switch {",
          `  if connectedAppReadRe.MatchString(matchScope) {
    return ActionClassification{DefaultDecision: DecisionAllow}
  }
  switch {`,
        ),
      "heuristics.go",
    ],
    [
      "G53-2B heuristics hoists DecisionAllow if-return before switch without connectedAppReadRe",
      GUARD53_FILES.heuristics,
      (s) =>
        mustReplace(
          s,
          "  switch {",
          `  if strings.HasPrefix(rawTool, "get_") {
    return ActionClassification{DefaultDecision: DecisionAllow}
  }
  switch {`,
        ),
      "heuristics.go",
    ],
    [
      "G53-3A collectSweepPaths drops *out append in case string",
      GUARD53_FILES.readOnlySweep,
      (s) => mustReplace(s, "*out = append(*out, typed)", "_ = typed"),
      "read_only_sweep.go",
    ],
    [
      "G53-3B checkReadOnlySweepProtectedPaths returns empty on malformed JSON",
      GUARD53_FILES.readOnlySweep,
      (s) => mustReplace(s, 'return "malformed json"', 'return ""'),
      "read_only_sweep.go",
    ],
    [
      "G53-4A teach-task-privacy stops invoking normalizeIdentifierWords",
      GUARD53_FILES.serviceKitPrivacy,
      (s) =>
        mustReplace(
          s,
          'const fieldMeta = normalizeIdentifierWords(input.fieldName ?? "");',
          'const fieldMeta = String(input.fieldName ?? "");',
        ),
      "teach-task-privacy.ts",
    ],
    [
      "G53-5A browser-dom-hook sets secretValueResLiteral = []",
      GUARD53_FILES.domHook,
      (s) =>
        mustReplace(
          s,
          '"[" + DOM_SECRET_VALUE_RES.map((re) => re.toString()).join(",") + "]"',
          '"[]"',
        ),
      "browser-dom-hook.ts",
    ],
    [
      "G53-6A enterprise PG repo rolls back CASE WHEN ... THEN 'suspended' (#1432)",
      GUARD53_FILES.enterprisePgRepo,
      (s) => mustReplace(s, "'admin_revoked'", "'suspended'"),
      "#1432",
    ],
    [
      "G53-6B agentcredential uses local_computers.id (#1587)",
      GUARD53_FILES.agentCredSvc,
      (s) => mustReplace(s, "lc.computer_id", "local_computers.id"),
      "#1587",
    ],
    [
      "G53-7A decision_validation drops recursive []any / map[string]any",
      GUARD53_FILES.decisionVal,
      (s) =>
        mustReplace(
          s,
          "if hasInvalidNULOrUTF8Value(item) { return true }",
          "_ = item",
        ),
      "hasInvalidNULOrUTF8Value",
    ],
    [
      "G53-7B IM decide handler drops body/cmd NUL validation",
      GUARD53_FILES.imHandlers,
      (s) =>
        mustReplace(
          s,
          "if typedcard.HasInvalidNULOrUTF8(senderExternalID)",
          "if 1 + 1 == 3 && typedcard.HasInvalidNULOrUTF8(senderExternalID)",
        ),
      "#1495",
    ],
    [
      "G53-8A leak_guard replaceCaseInsensitive reverts to ASCII-only while helper still uses unicode.IsSpace (#1491)",
      GUARD53_FILES.leakGuard,
      (s) =>
        mustReplace(
          s,
          "!unicode.IsSpace(r)",
          "!isRE2Whitespace(haystack[cur])",
        ),
      "replaceCaseInsensitive",
    ],
    [
      "G53-9A agentconnectedapps overwrites hold = false after autonomy check",
      GUARD53_FILES.connAppSvc,
      (s) => mustReplace(s, "if hold {", "hold = false\n  if hold {"),
      "evaluateConnectorAutonomyBeforeExecute",
    ],
    [
      "G53-9B SLACK_SEND_MESSAGE drops args[text] = body sync",
      GUARD53_FILES.draftPayload,
      (s) => mustReplace(s, 'args["text"] = body', "_ = body"),
      "SLACK_SEND_MESSAGE",
    ],
    [
      "G53-9C RevokeRuntimeCategoryAutonomy assigns UPDATE SQL to _ instead of tx.Exec",
      GUARD53_FILES.gradAutonomy,
      (s) =>
        mustReplace(
          s,
          "_, err := tx.Exec(ctx, `UPDATE",
          "var err error\n  _ = `UPDATE",
        ),
      "RevokeRuntimeCategoryAutonomy",
    ],
  ];

  for (const [label, rel, mutate, expectedSubstr] of isolatedCases) {
    test(`isolates regression: ${label}`, () => {
      const files = { ...base, [rel]: mutate(base[rel]) };
      withTempRepo(files, (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false, `expected guard failure for ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedSubstr),
          `expected "${expectedSubstr}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});

describe("Guard 53 real-source G53-2A/2B pre-switch & reassignment hardening (#1631/#1637)", () => {
  function loadLiveGuard53Files() {
    const files = {};
    for (const rel of Object.values(GUARD53_FILES)) {
      files[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    }
    return files;
  }

  const liveMutations = [
    [
      "G53-2B: hoisted pre-switch connectedAppReadRe DecisionAllow in real heuristics.go",
      (s) =>
        mustReplace(
          s,
          "\tswitch {\n\tcase paymentHintRe.MatchString(matchScope)",
          "\tif connectedAppReadRe.MatchString(matchScope) {\n\t\treturn ActionClassification{DefaultDecision: DecisionAllow}\n\t}\n\tswitch {\n\tcase paymentHintRe.MatchString(matchScope)",
        ),
    ],
    [
      "G53-2B: hoisted pre-switch connectedAppReadRe delegating to helper without inline DecisionAllow",
      (s) =>
        mustReplace(
          s,
          "\tswitch {\n\tcase paymentHintRe.MatchString(matchScope)",
          "\tif connectedAppReadRe.MatchString(toolTokens) {\n\t\treturn allowConnectedAppRead(domain)\n\t}\n\tswitch {\n\tcase paymentHintRe.MatchString(matchScope)",
        ),
    ],
    [
      "G53-2A: matchScope = rawTool reassignment before switch in real heuristics.go",
      (s) =>
        mustReplace(
          s,
          '\tmatchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n',
          '\tmatchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n\tmatchScope = rawTool\n',
        ),
    ],
    [
      "G53-2A: matchScope = toolTokens drops innerTokens before switch in real heuristics.go",
      (s) =>
        mustReplace(
          s,
          '\tmatchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n',
          '\tmatchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n\tmatchScope = toolTokens\n',
        ),
    ],
    [
      "G53-2A: toolTokens = rawTool clobbers normalized tool tokens before matchScope",
      (s) =>
        mustReplace(
          s,
          "\ttoolTokens := normalizeIdentifierTokens(rawTool)\n",
          "\ttoolTokens := normalizeIdentifierTokens(rawTool)\n\ttoolTokens = rawTool\n",
        ),
    ],
    [
      "G53-2A: switch init statement clobbers matchScope = rawTool",
      (s) =>
        mustReplace(
          s,
          "\tswitch {\n\tcase paymentHintRe.MatchString(matchScope)",
          "\tswitch matchScope = rawTool; {\n\tcase paymentHintRe.MatchString(matchScope)",
        ),
    ],
  ];

  for (const [label, mutate] of liveMutations) {
    test(`rejects real-source bypass: ${label}`, () => {
      const files = loadLiveGuard53Files();
      files[GUARD53_FILES.heuristics] = mutate(files[GUARD53_FILES.heuristics]);
      withTempRepo(files, (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false, `expected guard failure for ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes("heuristics.go"),
          `expected heuristics.go violation for ${label}, got: ${res.violations[0]}`,
        );
      });
    });
  }

  test("preserves non-clobbering matchScope refinement and swapped token order without false positive", () => {
    const files = loadLiveGuard53Files();
    files[GUARD53_FILES.heuristics] = mustReplace(
      files[GUARD53_FILES.heuristics],
      '\tmatchScope := strings.TrimSpace(toolTokens + " " + innerTokens)\n',
      '\tmatchScope := strings.TrimSpace(innerTokens + " " + toolTokens)\n\tmatchScope = strings.TrimSpace(matchScope)\n',
    );
    withTempRepo(files, (dir) => {
      const res = checkGuard53(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  // #1652 Guard 53 residual live-source regression proofs
  const g53ResidualLive = [
    [
      "G53-R41: autoreview_lingerx.go applypatch drops target check",
      GUARD53_FILES.autoReview,
      (s) =>
        mustReplace(
          s,
          "\t\tif !CodexPatchAllowed(patch, workspace, workspace) {\n\t\t\treturn false\n\t\t}",
          "\t\t_ = workspace",
        ),
      "autoreview_lingerx.go",
    ],
    [
      "G53-R41: autoreview_lingerx.go drops browser_evaluate block into return true",
      GUARD53_FILES.autoReview,
      (s) => mustReplace(s, 'browserName == "browser_evaluate" || ', ""),
      "autoreview_lingerx.go",
    ],
    [
      "G53-R41: agentconnectedapps/service.go weakens if hold with WritePolicyAlwaysAllow",
      GUARD53_FILES.connAppSvc,
      (s) =>
        mustReplace(
          s,
          "\tif hold {\n\t\treturn s.prepareConfirmation(",
          "\tif hold && writePolicy != externalsource.WritePolicyAlwaysAllow {\n\t\treturn s.prepareConfirmation(",
        ),
      "Connector autonomy",
    ],
  ];
  for (const [label, rel, mutate, expectedSubstr] of g53ResidualLive) {
    test(`rejects real-source bypass: ${label}`, () => {
      const files = loadLiveGuard53Files();
      files[rel] = mutate(files[rel]);
      withTempRepo(files, (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false, `expected guard failure for ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedSubstr),
          `expected "${expectedSubstr}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});
