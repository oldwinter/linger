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
  statusPill: "apps/web/src/features/herdr-core/status-pill.tsx",
  launchDialog: "apps/web/src/features/herdr-core/launch-terminal-dialog.tsx",
  bootstrapQueries: "apps/web/src/features/rooms/bootstrap-queries.ts",
  webhooksSection:
    "apps/web/src/features/webhooks/webhooks-management-section.tsx",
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
func (s *htmlOpenStack) push(tag string) {
  if htmlScopeBarrierTags[tag] || htmlIntPt {
    s.barrierIndices = append(s.barrierIndices, 0)
  }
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
func canonicalizeShellFlag(flagPart string) (normFlag, compactFlag string) {
  lowerFlag := strings.ToLower(flagPart)
  normFlag = lowerFlag
  stripped := strings.TrimLeft(lowerFlag, "-")
  var b strings.Builder
  for i := 0; i < len(stripped); i++ {
    if stripped[i] == '-' || stripped[i] == '_' { continue }
    b.WriteByte(stripped[i])
  }
  return normFlag, b.String()
}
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
  switch exe {
  case "go", "make", "pytest", "npm", "pnpm", "yarn", "bun", "git", "cargo":
    if flagPart == "-c" { return true }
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
    for _, candidate := range [2]string{seg, segTrim} {
      switch candidate {
      case ".ssh", ".aws", ".gnupg", ".kube", ".git",
        ".bashrc", ".zshrc", ".profile", ".gitconfig", ".netrc":
        return true
      }
    }
  }
  return false
}
`,
    [G54_FILES.leakUnicode]: `package teambot
func isInvisibleFormatChar(r rune) bool {
  return unicode.Is(unicode.Cf, r) || r == '\\u180e'
}
func quoteWordWithFormatInfix(word string) string {
  var b strings.Builder
  for _, r := range word {
    b.WriteString(\`[\\p{Cf}\\x{180e}]*\`)
    b.WriteString(regexp.QuoteMeta(string(r)))
  }
  return b.String()
}
func decodeSpaceAndFormatHTMLEntities(s string) (string, bool) {
  var b strings.Builder
  _, _, _ = consumeHTMLSpaceOrFormatEntity(s, 0)
  b.WriteString(html.UnescapeString(s))
  return b.String(), true
}
func decodeSpaceAndFormatHTMLEntitiesWithMap(s string) (string, []int, []int, bool) {
  var b strings.Builder
  var origStart, origEnd []int
  _, _, _ = consumeHTMLSpaceOrFormatEntity(s, 0)
  b.WriteString(html.UnescapeString(s))
  return b.String(), origStart, origEnd, true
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
  if rawMatched && needSanitized {
    decSan, _ := decodeSpaceAndFormatHTMLEntities(sanitized)
    v1 := stripInvisibleFormatChars(decSan)
    v2 := replaceInvisibleFormatCharsWithSpace(decSan)
    views = append(views, v1, v2)
  }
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
    invalidOptionalParentID(input.ParentID) || !validFolderName(input.Name) {
    return ErrInvalidInput
  }
  return s.pool.BeginTx(ctx)
}
func (s *Service) UpdateSharedFolder(ctx Context, input UpdateSharedFolderInput) error {
  if invalidDocumentText(input.AccountID) || invalidDocumentText(input.TenantID) ||
    invalidDocumentText(input.FolderID) || invalidOptionalParentID(input.ParentID) ||
    !folderUpdateNameValid(input.Name) {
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
func autoReviewShellCommandAllowed(canonicalTool, rawCmd, rawIn, workspace string) bool {
  if cwd != "" {
    if !autoReviewPathConfined(cwd, workspace) { return false }
    workspace = cwd
  }
  return autoReviewShellStepAllowed(step, workspace)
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
  for range 3 {
    a := html.UnescapeString(text)
    b, _ := url.QueryUnescape(a)
    _ = b
  }
  return RedactedPlaceholder
}
`,
    [G54_FILES.credVault]: `package localtools
func sameVaultOrigin(liveURL, evalURL string) bool {
  live, err := url.Parse(liveURL)
  if err != nil || live.User != nil ||
    !credentialvault.MatchDomain(evalURL, live.Hostname()) {
    return false
  }
  root := live.Scheme + "://" + live.Host
  return credentialvault.MatchExpectedPageURL(evalURL, root) == nil
}
func (op *operation) isVaultScreenshotSuppressed() bool {
  if op.vaultFillInFlight.Load() > 0 { return true }
  if op.manager.vaultInjectionInFlight.Load() > 0 { return true }
  if _, ok := pooledVaultGuards.Load(key); ok { return true }
  return false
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
    [G54_FILES.statusPill]: `function trimOptionalString(value: unknown) {
  if (typeof value !== "string") return undefined;
  return value.trim() || undefined;
}
export function HerdrCoreStatusPill({ terminal }: any) {
  const msg = trimOptionalString(terminal.status?.msg);
  const rawProgress = terminal.status?.progress;
  const p = typeof rawProgress === "number" && Number.isFinite(rawProgress) ? rawProgress : null;
  return [msg, p];
}
`,
    [G54_FILES.launchDialog]: `function formatTemplateCommand(command: unknown) {
  if (typeof command === "string") return command.trim();
  if (!Array.isArray(command)) return null;
  return command.filter((part) => typeof part === "string").join(" ");
}
export function LaunchTerminalDialog({ templates, machines }: any) {
  const t = templates.filter((x: unknown) => Boolean(x) && typeof x === "object");
  const m = machines.filter((x: unknown) => Boolean(x) && typeof x === "object");
  return [t, m];
}
`,
    [G54_FILES.bootstrapQueries]: `export function teamHubTenantsQueryOptions() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((t) => Boolean(t) && typeof t === "object");
  return { ...tenants, items };
}
export function tenantRoomsQueryOptions() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((r) => Boolean(r) && typeof r === "object");
  return { ...rooms, items };
}
function requireMemberPageScope() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((m) => Boolean(m) && typeof m === "object");
  return { ...page, items };
}
function requireTenantAgentPageScope() {
  const rawItems: unknown[] = [];
  const items = rawItems.filter((a) => Boolean(a) && typeof a === "object");
  return { ...page, items };
}
`,
    [G54_FILES.webhooksSection]: `export function WebhooksSection(tenantsQuery: any, roomsQuery: any, agentsQuery: any, current: any) {
  const a = tenantsQuery.data.items.filter((x: unknown) => Boolean(x) && typeof x === "object");
  const b = (Array.isArray(roomsQuery.data?.items) ? roomsQuery.data.items : []).filter((x: unknown) => Boolean(x) && typeof x === "object");
  const c = (Array.isArray(agentsQuery.data?.items) ? agentsQuery.data.items : []).filter((x: unknown) => Boolean(x) && typeof x === "object");
  const d = current.items.filter((x: unknown) => Boolean(x) && typeof x === "object");
  return [a, b, c, d];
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
  test("passes live repo with zero violations across all 18 guarded files", () => {
    const res = checkGuard54(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 18);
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
          mustReplace(
            s,
            "decoded, changed := decodeSpaceAndFormatHTMLEntities(raw)",
            "_, _ = decodeSpaceAndFormatHTMLEntities(raw)",
          ),
          "decSan, _ := decodeSpaceAndFormatHTMLEntities(sanitized)",
          "_, _ = decodeSpaceAndFormatHTMLEntities(sanitized)",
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

describe("Guard 54 live-source #1652 26/26 regression proofs", () => {
  function loadLive() {
    const out = {};
    for (const rel of Object.values(G54_FILES)) {
      out[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    }
    return out;
  }

  const liveCases = [
    [
      "G54-1A watermark_verify err != nil && doc == nil",
      G54_FILES.watermarkVerify,
      (s) => mustReplace(s, "if err != nil {", "if err != nil && doc == nil {"),
      "#1185",
    ],
    [
      "G54-1B watermark_verify drop scripting=true",
      G54_FILES.watermarkVerify,
      (s) => mustReplace(s, "[]bool{false, true}", "[]bool{false}"),
      "#1185",
    ],
    [
      "G54-1C watermark.go drop htmlScopeBarrierTags[tag] lookup",
      G54_FILES.watermark,
      (s) => mustReplace(s, "htmlScopeBarrierTags[tag] || ", ""),
      "#1185",
    ],
    [
      "G54-2A permreview drop trailing slash on lowerWrapped",
      G54_FILES.permReview,
      (s) =>
        mustReplace(
          s,
          'lowerWrapped := "/" + clean + "/"',
          'lowerWrapped := "/" + clean',
        ),
      "#1512",
    ],
    [
      "G54-2B permreview drop switch exe short-flag case",
      G54_FILES.permReview,
      (s) => mustReplace(s, 'case "go":', 'case "noop_go":'),
      "#1512",
    ],
    [
      "G54-2C permreview drop .ssh switch candidate",
      G54_FILES.permReview,
      (s) => mustReplace(s, 'case ".ssh", ".aws"', 'case ".noop1", ".noop2"'),
      "#1512",
    ],
    [
      "G54-2D permreview revert canonicalizeShellFlag -/_ strip",
      G54_FILES.permReview,
      (s) =>
        mustReplace(
          s,
          "if stripped[i] == '-' || stripped[i] == '_' {",
          "if false {",
        ),
      "#1512",
    ],
    [
      "G54-2E permreview weaken seg == '' || seg == '.' to &&",
      G54_FILES.permReview,
      (s) =>
        mustReplace(s, 'seg == "" || seg == "."', 'seg == "" && seg == "."'),
      "#1512",
    ],
    [
      "G54-3A leak_guard_unicode gut quoteWordWithFormatInfix",
      G54_FILES.leakUnicode,
      (s) =>
        mustReplace(
          s,
          "b.WriteString(`[\\p{Cf}\\x{180e}]*`)",
          'b.WriteString("")',
        ),
      "#1491",
    ],
    [
      "G54-3B leak_guard_unicode gut decodeSpaceAndFormatHTMLEntities",
      G54_FILES.leakUnicode,
      (s) => mustReplace(s, "return b.String(), true", "return s, false"),
      "#1491",
    ],
    [
      "G54-3C leak_guard drop post-redaction Cf second-pass recheck",
      G54_FILES.leakGuard,
      (s) =>
        mustReplace(
          s,
          "if rawMatched && needSanitized {",
          "if false && rawMatched && needSanitized {",
        ),
      "#1491",
    ],
    [
      "G54-4A shared_tree || -> && on GetSharedTree",
      G54_FILES.sharedTree,
      (s) =>
        mustReplace(
          s,
          "invalidDocumentText(accountID) || invalidDocumentText(tenantID)",
          "invalidDocumentText(accountID) && invalidDocumentText(tenantID)",
        ),
      "#1611",
    ],
    [
      "G54-4B shared_tree CreateSharedFolder drop !validFolderName",
      G54_FILES.sharedTree,
      (s) => mustReplace(s, " || !validFolderName(input.Name)", ""),
      "#1611",
    ],
    [
      "G54-5A daemon autoreview drop cwd confinement",
      G54_FILES.daemonAutoReview,
      (s) =>
        mustReplace(
          s,
          "if !autoReviewPathConfined(cwd, workspace) {\n\t\t\treturn false\n\t\t}",
          "_ = cwd",
        ),
      "#1510",
    ],
    [
      "G54-5B daemon autoreview smuggle zsh/python3/curl/rm",
      G54_FILES.daemonAutoReview,
      (s) =>
        mustReplace(
          s,
          'case "cat", "head", "tail", "wc":',
          'case "cat", "head", "tail", "wc", "zsh", "python3", "curl", "rm":',
        ),
      "#1510",
    ],
    [
      "G54-6A memory.go scrubEncodedEchoes revert to for range 1",
      G54_FILES.vaultMemory,
      (s) => mustReplace(s, "for range 3 {", "for range 1 {"),
      "#1544",
    ],
    [
      "G54-6B evidence.go add early break on ### heading",
      G54_FILES.evidence,
      (s) =>
        mustReplace(
          s,
          'if strings.HasPrefix(trimmed, "### ") {\n\t\t\tcollecting = false\n\t\t}',
          'if strings.HasPrefix(trimmed, "### ") {\n\t\t\tif collecting { break }\n\t\t\tcollecting = false\n\t\t}',
        ),
      "#1543",
    ],
    [
      "G54-7A credential_vault sameVaultOrigin drop live.User != nil",
      G54_FILES.credVault,
      (s) => mustReplace(s, "live.User != nil || ", ""),
      "#1543",
    ],
    [
      "G54-7B credential_vault sameVaultOrigin ignore MatchExpectedPageURL",
      G54_FILES.credVault,
      (s) =>
        mustReplace(
          s,
          'return credentialvault.MatchExpectedPageURL(evalURL, live.Scheme+"://"+live.Host) == nil',
          '_ = credentialvault.MatchExpectedPageURL(evalURL, live.Scheme+"://"+live.Host)\n\treturn true',
        ),
      "#1543",
    ],
    [
      "G54-7C credential_vault isVaultScreenshotSuppressed drop pooledVaultGuards",
      G54_FILES.credVault,
      (s) =>
        mustReplace(
          s,
          "if expiry, ok := pooledVaultGuards.Load(pooledGuardKey{op.manager, op.spec.AgentID}); ok && time.Now().Before(expiry.(time.Time)) {\n\t\treturn true\n\t}",
          "",
        ),
      "#1544",
    ],
    [
      "G54-8A status-pill/launch-dialog/webhooks/requireTenantAgentPageScope checks",
      G54_FILES.statusPill,
      (s) =>
        mustReplace(
          s,
          'if (typeof value !== "string") return undefined;',
          "if (!value) return undefined;",
        ),
      "status-pill.tsx",
    ],
    [
      "G54-8A2 bootstrap-queries requireTenantAgentPageScope drops filter",
      G54_FILES.bootstrapQueries,
      (s) =>
        mustReplace(
          s,
          '(agent): agent is (typeof rawItems)[number] =>\n      Boolean(agent) && typeof agent === "object",',
          "() => true,",
        ),
      "requireTenantAgentPageScope",
    ],
    [
      "G54-8B xterm-attach-session || -> &&",
      G54_FILES.xtermSession,
      (s) =>
        mustReplace(
          s,
          '!rawParsed ||\n        typeof rawParsed !== "object" ||\n        Array.isArray(rawParsed)',
          '!rawParsed &&\n        typeof rawParsed !== "object" &&\n        Array.isArray(rawParsed)',
        ),
      "#1607",
    ],
    [
      "G54-8C bootstrap-queries discards filtered items",
      G54_FILES.bootstrapQueries,
      (s) => mustReplace(s, "? { ...tenants, items }", "? tenants"),
      "teamHubTenantsQueryOptions",
    ],
    [
      "G54-8D live-studio trailing ...source overwrites events",
      G54_FILES.liveStudioQueries,
      (s) =>
        mustReplace(
          mustReplace(
            s,
            "    ...(source as LiveStudioTimelapseResponse),\n    events:",
            "    events:",
          ),
          "      ...rawSummary,\n    },\n  };",
          "      ...rawSummary,\n    },\n    ...(source as LiveStudioTimelapseResponse),\n  };",
        ),
      "#1402",
    ],
  ];

  for (const [label, rel, mutate, expectedMsg] of liveCases) {
    test(`catches live regression: ${label}`, () => {
      const files = loadLive();
      files[rel] = mutate(files[rel]);
      withTempRepo(files, (dir) => {
        const res = checkGuard54(dir);
        assert.equal(res.ok, false, `expected guard failure for: ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedMsg),
          `expected "${expectedMsg}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});
