import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound39SecurityAndNullBoundaryLock as checkGuard54 } from "./wave5-round39-security-lock-ratchet.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const G54_FILES = {
  watermarkVerify: "apps/teamhub/internal/externalchannel/watermark_verify.go",
  watermark: "apps/teamhub/internal/externalchannel/watermark.go",
  permReview: "apps/teamhub/internal/permissionreview/autoreview_lingerx.go",
  leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
  leakUnicode: "apps/teamhub/internal/teambot/leak_guard_unicode.go",
  sharedTree: "apps/teamhub/internal/document/shared_tree.go",
  daemonAutoReview:
    "apps/computer/local-daemon/internal/permission/autoreview_lingerx.go",
  vaultMemory: "apps/computer/local-daemon/internal/credentialvault/memory.go",
  credVault:
    "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
  evidence: "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
  xtermSession: "apps/web/src/features/herdr-core/xterm-attach-session.ts",
  herdrEvents: "apps/web/src/features/herdr-core/herdr-core-events.ts",
  bootstrapQueries: "apps/web/src/features/rooms/bootstrap-queries.ts",
  liveStudioQueries: "apps/web/src/features/live-studio/queries.ts",
  approvalDrawer:
    "apps/web/src/features/live-studio/studio-approval-drawer.tsx",
};

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g54-r39-test-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mustReplace(src, needle, replacement) {
  const next = src.replace(needle, replacement);
  assert.notEqual(next, src, `expected mutation needle to match: ${needle}`);
  return next;
}

function makeHardenedG54Fixture(overrides = {}) {
  return {
    [G54_FILES.watermarkVerify]: `package externalchannel
func verifyTopLevelHTMLWatermark(candidate, _ string, footer string) bool {
  for _, scripting := range []bool{false, true} {
    doc, err := parseHTMLWithScripting(candidate, scripting)
    if err != nil {
      return false
    }
    _ = doc
  }
  return true
}
`,
    [G54_FILES.watermark]: `package externalchannel
var htmlScopeBarrierTags = map[string]bool{
  "html": true,
  "select": true,
  "object": true,
  "marquee": true,
  "applet": true,
}
func hasVisibleTopLevelTailWatermark(prefix, wm, footer string) bool {
  for _, scripting := range []bool{true, false} {
    doc, err := xnethtml.ParseWithOptions(strings.NewReader(prefix), scripting)
    if err != nil {
      return false
    }
    _ = doc
  }
  return true
}
`,
    [G54_FILES.permReview]: `package permissionreview
func isDangerousShellFlag(exe, flagPart string) bool {
  normFlag, compactFlag := canonicalizeShellFlag(flagPart)
  if strings.HasPrefix(compactFlag, "config.") ||
    strings.HasPrefix(compactFlag, "npmconfig") {
    return true
  }
  _ = normFlag
  switch compactFlag {
  case "vettool", "scriptshell", "onloadscript", "initmodule",
    "nodeoptions", "require", "import", "loader", "preload":
    return true
  }
  return false
}
func isSensitiveOrEscapingFilePath(rawPath, workspace string) bool {
  rawSegs := strings.Split(strings.ToLower(rawPath), "/")
  var segs []string
  for _, seg := range rawSegs {
    if seg == "" || seg == "." {
      continue
    }
    segs = append(segs, seg)
  }
  if len(segs) == 0 {
    return true
  }
  wrapped := "/" + strings.Join(segs, "/") + "/"
  if strings.Contains(wrapped, "/.git/hooks/") ||
    strings.Contains(wrapped, "/.git/config/") {
    return true
  }
  for _, seg := range segs {
    segTrim := strings.TrimRight(seg, ". ")
    if seg == ".env" || segTrim == ".env" {
      return true
    }
  }
  return false
}
`,
    [G54_FILES.leakUnicode]: `package teambot
func isInvisibleFormatChar(r rune) bool {
  return unicode.Is(unicode.Cf, r) || r == '\\u180e'
}
`,
    [G54_FILES.leakGuard]: `package teambot
func scanText(raw string) string {
  decoded, changed := decodeSpaceAndFormatHTMLEntities(raw)
  if changed {
    raw = decoded
  }
  cleaned := stripInvisibleFormatChars(raw)
  pat := quoteWordWithFormatInfix(cleaned)
  mapped, starts, ends, ok := decodeSpaceAndFormatHTMLEntitiesWithMap(pat)
  if ok && len(starts) == len(ends) {
    return mapped
  }
  return cleaned
}
`,
    [G54_FILES.sharedTree]: `package document
func invalidOptionalParentID(parentID *string) bool {
  return parentID != nil && (*parentID == "" || invalidDocumentText(*parentID))
}
func (s *Service) GetSharedTree(ctx Context, accountID, tenantID string) error {
  if invalidDocumentText(accountID) || invalidDocumentText(tenantID) {
    return ErrInvalidInput
  }
  return s.pool.Query(ctx)
}
func (s *Service) CreateSharedFolder(ctx Context, input SharedFolderInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidOptionalParentID(input.ParentID) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}
func (s *Service) UpdateSharedFolder(ctx Context, input UpdateSharedFolderInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.FolderID) || invalidOptionalParentID(input.ParentID) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}
func (s *Service) DeleteSharedFolder(ctx Context, input DeleteSharedFolderInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.FolderID) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}
func (s *Service) MoveSharedDocument(ctx Context, input MoveSharedDocumentInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.DocumentID) || invalidOptionalParentID(input.ParentID) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}
`,
    [G54_FILES.daemonAutoReview]: `package permission
func autoReviewPathConfined(target, workspace string) bool {
  if target == "" || !filepath.IsAbs(workspace) || slices.Contains(strings.Split(target, "/"), "..") {
    return false
  }
  info, err := os.Stat(workspace)
  return err == nil && info.IsDir() && confineSweepPath(target, workspace) == ""
}
func autoReviewFileTargetAllowed(target, workspace string) bool {
  if !autoReviewPathConfined(target, workspace) {
    return false
  }
  return ordinaryWorkspacePath(target, workspace, workspace, nil)
}
func autoReviewShellStepAllowed(step shellStep, workspace string) bool {
  args := step.words[1:]
  switch step.words[0] {
  case "pwd":
    return len(args) == 0
  case "ls", "cat":
    break
  default:
    return false
  }
  for _, arg := range args {
    if !autoReviewShellTokenValueSafe(arg, workspace) {
      return false
    }
  }
  return true
}
`,
    [G54_FILES.vaultMemory]: `package credentialvault
func (s *SecretScrubber) ScrubString(text string) string {
  out := text
  out = scrubEncodedEchoes(out, tokens, encodedEcho)
  out = scrubEncodedEchoes(out, tokens, encodedQueryEcho)
  return out
}
func scrubEncodedEchoes(text string, toks []string, re *regexp.Regexp) string {
  a := html.UnescapeString(text)
  b, _ := url.QueryUnescape(a)
  _ = b
  return RedactedPlaceholder
}
`,
    [G54_FILES.credVault]: `package localtools
func sameVaultOrigin(liveURL, evalURL string) bool {
  if !credentialvault.MatchDomain(evalURL, live.Hostname()) {
    return false
  }
  root := live.Scheme + "://" + live.Host
  return credentialvault.MatchExpectedPageURL(evalURL, root) == nil
}
func (op *operation) vaultFillCall(ctx Context) error {
  if !sameVaultOrigin(liveURL, evalURL) {
    return errOrigin
  }
  return nil
}
func (op *operation) resolveVaultPlaceholders(ctx Context) error {
  if !sameVaultOrigin(liveURL, evalURL) {
    return errOrigin
  }
  return nil
}
func (m *Manager) ExecuteSecureFormFill(ctx Context) error {
  if !sameVaultOrigin(liveURL, evalURL) {
    return errOrigin
  }
  pwFields := []map[string]any{}
  if op := client.op; op != nil {
    op.recordVaultSecretFilled(liveURL)
  } else {
    m.guardPooledVaultFill(client.agentID)
  }
  _, _ = client.request(ctx, "tools/call", pwFields)
  return nil
}
`,
    [G54_FILES.evidence]: `package localtools
func extractStructuredPageSection(text string) string {
  inFence := false
  collecting := false
  var section []string
  for _, line := range strings.Split(text, "\n") {
    if inFence {
      continue
    }
    if line == "### Page" {
      section = section[:0]
      collecting = true
      continue
    }
  }
  return strings.Join(section, "\n")
}
`,
    [G54_FILES.xtermSession]: `export function attachSession(ws: WebSocket) {
  ws.onmessage = (event) => {
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      return;
    }
    const frame = rawParsed as { type?: string };
    switch (frame.type) {
      default:
        break;
    }
  };
}
`,
    [G54_FILES.herdrEvents]: `import { isRecord } from "@linger/service-kit";
export function normalizeTerminalStatus(value: unknown) {
  if (!isRecord(value)) return null;
  return { state: value.state };
}
export function normalizeTerminalForeground(value: unknown) {
  if (!isRecord(value)) return null;
  return { pid: value.pid };
}
export function normalizeHerdrCoreTerminal(value: unknown) {
  if (!isRecord(value)) return null;
  return { address: value.address };
}
`,
    [G54_FILES.bootstrapQueries]: `export function teamHubTenantsQueryOptions() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((t) => Boolean(t) && typeof t === "object");
  return items;
}
export function tenantRoomsQueryOptions() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((r) => Boolean(r) && typeof r === "object");
  return items;
}
function requireMemberPageScope() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((m) => Boolean(m) && typeof m === "object");
  return items;
}
`,
    [G54_FILES.liveStudioQueries]: `export function normalizeLiveStudioTimelapse(source: { events?: unknown[] }) {
  return {
    events: Array.isArray(source.events)
      ? source.events.filter((ev) => Boolean(ev) && typeof ev === "object")
      : [],
  };
}
`,
    [G54_FILES.approvalDrawer]: `export function applyDecision(current: { agents?: unknown[] }) {
  return {
    agents: Array.isArray(current.agents)
      ? current.agents
          .filter((entry) => Boolean(entry) && typeof entry === "object")
          .map((entry) => entry)
      : [],
  };
}
`,
    ...overrides,
  };
}

describe("Guard 54 live repository checks (Round 39 security & null lock)", () => {
  test("passes live repo with zero violations across all 15 guarded files", () => {
    const res = checkGuard54(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 15);
  });

  test("standalone CLI exits 0 and emits valid JSON", () => {
    const script = path.join(
      REPO_ROOT,
      "evolution/guards/wave5-round39-security-lock-ratchet.mjs",
    );
    const parsed = JSON.parse(
      execFileSync(process.execPath, [script, "--json"], { encoding: "utf8" }),
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "round39-security-and-null-boundary-lock");
  });
});

describe("Guard 54 isolated per-mutation regression & spoof proofs", () => {
  test("hardened synthetic fixture passes cleanly", () => {
    withTempRepo(makeHardenedG54Fixture(), (dir) => {
      const res = checkGuard54(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  const base = makeHardenedG54Fixture();
  const isolatedCases = [
    [
      "#1185 watermark verify discards parser err",
      G54_FILES.watermarkVerify,
      (s) => mustReplace(s, "doc, err :=", "doc, _ :="),
      "#1185",
    ],
    [
      "#1185 watermark verify reassigns err before checking",
      G54_FILES.watermarkVerify,
      (s) => mustReplace(s, "if err != nil", "err = nil\n    if err != nil"),
      "#1185",
    ],
    [
      "#1185 watermark tail dead-branches err check with 1+1==3",
      G54_FILES.watermark,
      (s) => mustReplace(s, "if err != nil {", "if 1 + 1 == 3 && err != nil {"),
      "#1185",
    ],
    [
      "#1185 watermark drops select scope barrier",
      G54_FILES.watermark,
      (s) => mustReplace(s, '"select": true,', '"select": false,'),
      "#1185",
    ],
    [
      "#1512 shell flags switches on raw flagPart instead of canonical compactFlag",
      G54_FILES.permReview,
      (s) => mustReplace(s, "switch compactFlag {", "switch flagPart {"),
      "isDangerousShellFlag",
    ],
    [
      "#1512 shell flags drops vettool RCE flag",
      G54_FILES.permReview,
      (s) => mustReplace(s, '"vettool", ', ""),
      "isDangerousShellFlag",
    ],
    [
      "#1512 sensitive path drops empty/dot segment skip",
      G54_FILES.permReview,
      (s) => mustReplace(s, 'if seg == "" || seg == "." {', "if 1 + 1 == 3 {"),
      "isSensitiveOrEscapingFilePath",
    ],
    [
      "#1491 leak_guard_unicode drops unicode.Cf",
      G54_FILES.leakUnicode,
      (s) => mustReplace(s, "unicode.Is(unicode.Cf, r)", "false"),
      "#1491",
    ],
    [
      "#1491 leak_guard discards decodeSpaceAndFormatHTMLEntities result",
      G54_FILES.leakGuard,
      (s) =>
        mustReplace(
          s,
          "decoded, changed := decodeSpaceAndFormatHTMLEntities(raw)",
          "_, _ = decodeSpaceAndFormatHTMLEntities(raw)",
        ),
      "#1491",
    ],
    [
      "#1611 shared_tree stubs invalidOptionalParentID",
      G54_FILES.sharedTree,
      (s) =>
        mustReplace(
          s,
          'return parentID != nil && (*parentID == "" || invalidDocumentText(*parentID))',
          "return false",
        ),
      "#1611",
    ],
    [
      "#1611 shared_tree UpdateSharedFolder drops FolderID NUL validation",
      G54_FILES.sharedTree,
      (s) =>
        mustReplace(
          s,
          "invalidDocumentText(input.FolderID) || invalidOptionalParentID(input.ParentID)",
          "invalidOptionalParentID(input.ParentID)",
        ),
      "UpdateSharedFolder",
    ],
    [
      "#1611 shared_tree DeleteSharedFolder validates AFTER BeginTx",
      G54_FILES.sharedTree,
      (s) =>
        mustReplace(
          s,
          `func (s *Service) DeleteSharedFolder(ctx Context, input DeleteSharedFolderInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.FolderID) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}`,
          `func (s *Service) DeleteSharedFolder(ctx Context, input DeleteSharedFolderInput) error {
  _ = s.pool.BeginTx(ctx)
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.FolderID) {
    return ErrInvalidInput
  }
  return nil
}`,
        ),
      "DeleteSharedFolder",
    ],
    [
      "#1610 daemon autoReviewFileTargetAllowed drops ordinaryWorkspacePath",
      G54_FILES.daemonAutoReview,
      (s) =>
        mustReplace(
          s,
          "return ordinaryWorkspacePath(target, workspace, workspace, nil)",
          "return true",
        ),
      "#1610",
    ],
    [
      "#1510 daemon autoReviewShellStepAllowed allows pnpm script runner",
      G54_FILES.daemonAutoReview,
      (s) => mustReplace(s, 'case "ls", "cat":', 'case "ls", "cat", "pnpm":'),
      "#1510",
    ],
    [
      "#1544 ScrubString drops encodedQueryEcho",
      G54_FILES.vaultMemory,
      (s) =>
        mustReplace(
          s,
          "out = scrubEncodedEchoes(out, tokens, encodedQueryEcho)",
          "_ = encodedQueryEcho",
        ),
      "scrubEncodedEchoes",
    ],
    [
      "#1543 evidence.go omits section = section[:0] reset",
      G54_FILES.evidence,
      (s) => mustReplace(s, "section = section[:0]", "_ = section"),
      "extractStructuredPageSection",
    ],
    [
      "#1543 evidence.go checks ### Page before if inFence",
      G54_FILES.evidence,
      (s) =>
        mustReplace(
          s,
          `    if inFence {
      continue
    }
    if line == "### Page" {
      section = section[:0]
      collecting = true
      continue
    }`,
          `    if line == "### Page" {
      section = section[:0]
      collecting = true
      continue
    }
    if inFence {
      continue
    }`,
        ),
      "extractStructuredPageSection",
    ],
    [
      "#1543 vaultFillCall drops sameVaultOrigin",
      G54_FILES.credVault,
      (s) =>
        mustReplace(
          s,
          `func (op *operation) vaultFillCall(ctx Context) error {
  if !sameVaultOrigin(liveURL, evalURL) {
    return errOrigin
  }
  return nil
}`,
          `func (op *operation) vaultFillCall(ctx Context) error {
  return nil
}`,
        ),
      "vaultFillCall",
    ],
    [
      "#1544 ExecuteSecureFormFill drops pooled screenshot guard",
      G54_FILES.credVault,
      (s) =>
        mustReplace(
          s,
          "m.guardPooledVaultFill(client.agentID)",
          "_ = client.agentID",
        ),
      "guardPooledVaultFill",
    ],
    [
      "#1544 ExecuteSecureFormFill arms screenshot guard AFTER injection",
      G54_FILES.credVault,
      (s) =>
        mustReplace(
          s,
          `  if op := client.op; op != nil {
    op.recordVaultSecretFilled(liveURL)
  } else {
    m.guardPooledVaultFill(client.agentID)
  }
  _, _ = client.request(ctx, "tools/call", pwFields)`,
          `  _, _ = client.request(ctx, "tools/call", pwFields)
  if op := client.op; op != nil {
    op.recordVaultSecretFilled(liveURL)
  } else {
    m.guardPooledVaultFill(client.agentID)
  }`,
        ),
      "guardPooledVaultFill",
    ],
    [
      "#1607 xterm-attach-session drops Array.isArray guard",
      G54_FILES.xtermSession,
      (s) => mustReplace(s, "|| Array.isArray(rawParsed)", ""),
      "xterm-attach-session.ts",
    ],
    [
      "#1607 herdr-core-events stubs local isRecord = () => true",
      G54_FILES.herdrEvents,
      (s) =>
        mustReplace(
          s,
          'import { isRecord } from "@linger/service-kit";',
          "const isRecord = () => true;",
        ),
      "herdr-core-events.ts",
    ],
    [
      "#1606 bootstrap-queries uses vacuous isAny filter in tenantRoomsQueryOptions",
      G54_FILES.bootstrapQueries,
      (s) =>
        `const isAny = () => true;\n` +
        mustReplace(
          s,
          'rawItems.filter((r) => Boolean(r) && typeof r === "object")',
          "rawItems.filter(isAny)",
        ),
      "tenantRoomsQueryOptions",
    ],
    [
      "#1402 live-studio drawer uses tautological filter on current.agents",
      G54_FILES.approvalDrawer,
      (s) =>
        mustReplace(
          s,
          'Boolean(entry) && typeof entry === "object"',
          "entry !== null || entry === null",
        ),
      "studio-approval-drawer.tsx",
    ],
  ];

  for (const [label, rel, mutate, expectedMsg] of isolatedCases) {
    test(`isolates regression: ${label}`, () => {
      const files = { ...base, [rel]: mutate(base[rel]) };
      withTempRepo(files, (dir) => {
        const res = checkGuard54(dir);
        assert.equal(res.ok, false, `expected guard failure for: ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected exactly 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedMsg),
          `expected "${expectedMsg}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});
