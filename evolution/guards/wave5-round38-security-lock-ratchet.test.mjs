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
func canHonorAutoReviewExplicitAllow(req Request) bool {
  if autoReviewFileWriteTools[canonical] {
    paths, ok := extractFileWriteTargets(req.Input)
    if !ok || len(paths) == 0 { return false }
    for _, p := range paths {
      if !autoReviewFileTargetAllowed(p, ws) { return false }
    }
    return true
  }
  if autoReviewShellTools[canonical] {
    return autoReviewShellCommandAllowed(canonical, req.Command, req.Input, ws)
  }
  return false
}
func autoReviewShellCommandAllowed(tool, cmd, input, ws string) bool {
  if tool == "powershell" {
    steps, ok := parsePowerShellSteps(cmd)
    if !ok || len(steps) != 1 { return false }
    return true
  }
  steps, ok := parseShell(cmd)
  if !ok || len(steps) == 0 { return false }
  for _, step := range steps {
    if step.pipeIn || step.pipeOut || step.heredoc { return false }
  }
  return true
}
`,
    [GUARD53_FILES.heuristics]: `package autoreview
func classifyConnectedApp(rawTool, rawInput, dom string) ActionClassification {
  toolTokens := normalizeIdentifierTokens(rawTool)
  innerSlugs := extractConnectedAppInnerSlugs(rawInput)
  matchScope := toolTokens + " " + strings.Join(innerSlugs, " ")
  switch {
  case paymentHintRe.MatchString(matchScope):
    return ActionClassification{}
  case deleteHintRe.MatchString(matchScope):
    return ActionClassification{}
  case connectedAppSendRe.MatchString(matchScope):
    return ActionClassification{}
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
    switch typed := v.(type) {
    case []any:
      for _, elem := range typed { collectSweepPaths(elem, includePattern, out) }
    case map[string]any:
      collectSweepPaths(typed, includePattern, out)
    }
    _ = normKey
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
`,
    [GUARD53_FILES.domHook]: `const DOM_SECRET_VALUE_RES = [
  /(?<![0-9A-Za-z-])(?:3[47]\\d{2}[ -]?\\d{6}[ -]?\\d{5}|4\\d{3}[ -]?\\d{4}[ -]?\\d{4}[ -]?\\d{4})(?![0-9A-Za-z-])/,
];
`,
    [GUARD53_FILES.agentCredSvc]: `package agentcredential
const q = "SELECT 1 FROM local_computers lc WHERE lc.computer_id = $1"
`,
    [GUARD53_FILES.enterprisePgRepo]: `package service
const q1 = "SELECT computer_id FROM local_computers WHERE owner_actor_id = $1"
const q2 = "UPDATE auth_sessions SET revoked_reason = 'admin_revoked'"
`,
    [GUARD53_FILES.decisionVal]: `package typedcard
func HasInvalidNULOrUTF8(s string) bool {
  return strings.IndexByte(s, 0) >= 0 || !utf8.ValidString(s)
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
  if typedcard.HasInvalidNULOrUTF8(bid) || typedcard.HasInvalidNULOrUTF8(did) {
    a.writeInvalidCardError(c)
    return
  }
  _, _ = a.imChannels.CheckDecisionOpen(c.Request.Context(), bid, did)
}
func (a *App) decideInternalIMChannelDecision(c *gin.Context) {
  if typedcard.HasInvalidNULOrUTF8(bid) || typedcard.HasInvalidNULOrUTF8(did) {
    a.writeInvalidCardError(c)
    return
  }
  _, _ = a.imChannels.DecideCardVerified(c.Request.Context(), bid, did)
}
`,
    [GUARD53_FILES.leakGuard]: `package teambot
func replacePhrase(haystack string) string {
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
func (s *Service) execute(ctx Context) {
  irreversible, catLocked, disableAutonomy := s.evaluateConnectorAutonomyBeforeExecute(ctx, conn, act, canRemember)
  if irreversible {
    hold = true
    canRemember = false
  }
  if catLocked || disableAutonomy {
    hold = true
  }
}
`,
    [GUARD53_FILES.draftPayload]: `package agentconnectedapps
func applyEditedBodyToArguments(slug string, args map[string]any, txt string) error {
  switch slug {
  case "SLACK_SEND_MESSAGE":
    args["markdown_text"] = txt
    delete(args, "blocks")
    delete(args, "attachments")
    return nil
  }
  return ErrInvalid
}
`,
    [GUARD53_FILES.gradAutonomy]: `package typedcard
func (s *Service) RevokeRuntimeCategoryAutonomy(ctx Context, tid, aid, cat string) (int64, error) {
  _, err := tx.Exec(ctx, "UPDATE external_connection_agent_grants SET write_policy = 'auto' WHERE write_policy = 'always_allow'")
  return 1, err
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

describe("Guard 53 synthetic regression & adversarial spoof proofs (PR #1595 + PR #1598)", () => {
  test("passes hardened fixture with zero violations", () => {
    withTempRepo(makeHardenedGuard53Fixture(), (dir) => {
      const res = checkGuard53(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("catches #1510/#1431 Daemon regressions: fail-open explicit allow, skipped inner slugs, and missing recursive path suffix", () => {
    withTempRepo(
      makeHardenedGuard53Fixture({
        [GUARD53_FILES.autoReview]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.autoReview],
          "return false\n}\nfunc autoReviewShellCommandAllowed",
          "return true\n}\nfunc autoReviewShellCommandAllowed",
        ),
        [GUARD53_FILES.heuristics]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.heuristics],
          "innerSlugs := extractConnectedAppInnerSlugs(rawInput)",
          "_ = extractConnectedAppInnerSlugs(rawInput)\n  var innerSlugs []string",
        ),
        [GUARD53_FILES.readOnlySweep]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.readOnlySweep],
          'strings.HasSuffix(normKey, "directory") ||',
          "",
        ),
      }),
      (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("autoreview_lingerx.go")),
        );
        assert.ok(res.violations.some((v) => v.includes("heuristics.go")));
        assert.ok(res.violations.some((v) => v.includes("read_only_sweep.go")));
      },
    );
  });

  test("catches #1518/#1519 Teach-a-Task \\1 credit-card backreference regression across Service-Kit & Desktop DOM hook", () => {
    withTempRepo(
      makeHardenedGuard53Fixture({
        [GUARD53_FILES.serviceKitPrivacy]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.serviceKitPrivacy],
          "4\\d{3}[ -]?\\d{4}[ -]?\\d{4}[ -]?\\d{4}",
          "4\\d{3}([ -]?)\\d{4}\\1\\d{4}\\1\\d{4}",
        ),
        [GUARD53_FILES.domHook]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.domHook],
          "4\\d{3}[ -]?\\d{4}[ -]?\\d{4}[ -]?\\d{4}",
          "4\\d{3}([ -]?)\\d{4}\\1\\d{4}\\1\\d{4}",
        ),
      }),
      (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("teach-task-privacy.ts")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("browser-dom-hook.ts")),
        );
      },
    );
  });

  test("catches #1587/#1432/#1495/#1491/#1512/#1494 TeamHub regressions and adversarial spoofs", () => {
    withTempRepo(
      makeHardenedGuard53Fixture({
        [GUARD53_FILES.enterprisePgRepo]: `package service
const q1 = "SELECT id FROM local_computers WHERE owner_actor_id = $1"
const q2 = "UPDATE auth_sessions SET revoked_reason = 'suspended'"
`,
        [GUARD53_FILES.decisionHandlers]: `package app
func (a *App) decideTypedCardDecision(c *gin.Context) {
  _, _ = a.typedCards.DecideDecision(c.Request.Context(), accountID, decisionID, command)
  if typedcard.HasInvalidDecisionCommandStrings(decisionID, command) {
    a.writeInvalidCardError(c)
    return
  }
}
`,
        [GUARD53_FILES.leakGuard]: `package teambot
func replacePhrase(haystack string) string {
  _ = unicode.IsSpace(' ')
  return haystack
}
func replaceCaseInsensitiveRegexFallback(haystack, needle, repl string) string {
  pat, err := regexp.Compile("(?i)" + strings.Join(quoted, \`\\s+\`))
  if err != nil { return haystack }
  return pat.ReplaceAllString(haystack, repl)
}
`,
        [GUARD53_FILES.connAppSvc]: `package agentconnectedapps
func (s *Service) execute(ctx Context) {
  _, _, _ = s.evaluateConnectorAutonomyBeforeExecute(ctx, conn, act, canRemember)
}
`,
        [GUARD53_FILES.draftPayload]: mustReplace(
          makeHardenedGuard53Fixture()[GUARD53_FILES.draftPayload],
          'delete(args, "blocks")',
          "",
        ),
        [GUARD53_FILES.gradAutonomy]: `package typedcard
func (s *Service) RevokeRuntimeCategoryAutonomy(ctx Context, tid, aid, cat string) (int64, error) {
  return 0, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard53(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("local_computers.computer_id")),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("HasInvalidDecisionCommandStrings"),
          ),
        );
        assert.ok(res.violations.some((v) => v.includes("leak_guard.go")));
        assert.ok(
          res.violations.some((v) =>
            v.includes("evaluateConnectorAutonomyBeforeExecute"),
          ),
        );
      },
    );
  });
});
