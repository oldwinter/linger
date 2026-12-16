import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound40SessionDiffPreviewAndRecoveryLock as checkGuard56 } from "./wave5-round40-security-lock-ratchet.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const G56_FILES = {
  redactSanitize:
    "apps/computer/local-daemon/internal/provider/redact/sanitize.go",
  convRecords:
    "apps/computer/local-daemon/internal/linger/herdrcore/conversation_records.go",
  conv: "apps/computer/local-daemon/internal/linger/herdrcore/conversation.go",
  openKitchenProfiles: path.posix.join(
    "apps/computer/local-daemon/internal/linger/localtools",
    "open_kitchen_profiles.go",
  ),
  openKitchenCdp:
    "apps/computer/local-daemon/internal/linger/localtools/open_kitchen_cdp.go",
  protectedOutput: "apps/teamhub-cli/src/files/protected-output.ts",
  connectorFiles: "apps/teamhub-cli/src/connector-files.ts",
  docImageCommands: "apps/teamhub-cli/src/document-image-commands.ts",
  agentPkgCommands: "apps/teamhub-cli/src/agent-package-commands.ts",
  teachController: "apps/desktop/src/main/teach-task/controller.ts",
  desktopGateway: "apps/desktop/src/main/companion/gateway.ts",
  mobileDispatch: "apps/teamhub/internal/mobilegateway/dispatch.go",
  mobileAllowlist: "apps/teamhub/internal/mobilegateway/allowlist.go",
  contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
  termConv: "apps/web/src/features/herdr-core/terminal-conversation.tsx",
  termLightView: "apps/web/src/features/herdr-core/terminal-light-view.tsx",
  composerNetwork: "apps/web/src/features/system-monitor/composer-network.tsx",
};

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g56-r40-test-"));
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
  assert.notEqual(next, src, `expected needle to match: ${needle}`);
  return next;
}

function makeHardenedG56Fixture(overrides = {}) {
  return {
    [G56_FILES.redactSanitize]: `package redact
func Text(input string) string {
  for i := 0; i < len(input); {
    if n := privateKeyEnd(input[i:]); n > 0 { i += n; continue }
    if (i == 0 || input[i-1] == '\\n') && (input[i] == '-' || input[i] == '+') {
      i++
      continue
    }
    if !word(input[i]) { i++; continue }
    i++
  }
  return input
}
`,
    [G56_FILES.convRecords]: `package herdrcore
func editDiff(input transcriptObject) string {
  var hunks []string
  before := RedactSecrets(
    firstNonEmpty(edit.text("old_string"), edit.text("oldText")),
  )
  after := RedactSecrets(
    firstNonEmpty(edit.text("new_string"), edit.text("newText")),
  )
  hunks = append(hunks, "-"+before+"\\n+"+after)
  return strings.Join(hunks, "\\n")
}
`,
    [G56_FILES.conv]: `package herdrcore
func ReadConversation(ctx Context, home string, term Terminal) *Conversation {
  root := sessionRoot(home, dir)
  if root == nil { return nil }
  if project != "" {
    if info, err := root.Lstat(project); err != nil || !info.IsDir() { return nil }
  }
  f := openSession(root, name)
  for window := int64(conversationTail); window <= maxConversationTail &&
    ctx.Err() == nil; window *= 2 {
    _, _ = f.ReadAt(tail, start)
  }
  return nil
}
func sessionRoot(home, dir string) *os.Root {
  base, err := os.OpenRoot(home)
  if err != nil { return nil }
  info, err := base.Lstat(dir)
  if err != nil || !info.IsDir() { return nil }
  root, err := base.OpenRoot(dir)
  if err != nil { return nil }
  if actual, err := root.Stat("."); err != nil || !os.SameFile(info, actual) {
    _ = root.Close()
    return nil
  }
  return root
}
func openSession(root *os.Root, name string) *os.File {
  info, err := root.Lstat(name)
  if err != nil || !info.Mode().IsRegular() { return nil }
  f, err := root.Open(name)
  if err != nil { return nil }
  if actual, err := f.Stat(); err != nil || !os.SameFile(info, actual) {
    _ = f.Close()
    return nil
  }
  return f
}
`,
    [G56_FILES.openKitchenProfiles]: `package localtools
func deleteDomainFromSQLiteCookies(ctx Context, dbPath, domain string) error {
  _, err := db.ExecContext(ctx, "DELETE FROM cookies WHERE LOWER(host_key) = ? OR SUBSTR(LOWER(host_key), 1) = ?")
  return err
}
func (m *Manager) ClearOpenKitchenSiteSession(ctx Context, rawDomain string) error {
  extra := discoverProfileOriginsForDomain(b.profile, domain)
  _ = clearOpenKitchenSiteViaCDP(ctx, b.endpoint, domain, extra...)
  _ = clearOfflineProfileSiteStorage(ctx, profileDir, domain)
  return nil
}
func clearOfflineProfileSiteStorage(ctx Context, profileDir, domain string) error {
  root, err := os.OpenRoot(profileDir)
  if err != nil { return err }
  for _, dir := range []string{
    "Default/IndexedDB", "Default/Local Storage", "Default/WebStorage",
  } {
    if hostMatchesManagedDomain(host, domain) { _ = root.RemoveAll(dir) }
  }
  return nil
}
func (m *Manager) openKitchenBrowserProfilesRoots() []string {
  _ = snapProfileRoot(exec, home)
  _ = filepath.Join(home, "snap")
  return nil
}
`,
    [G56_FILES.openKitchenCdp]: `package localtools
func clearOpenKitchenSiteViaCDP() {
  _ = call("Storage.clearDataForOrigin", map[string]any{
    "storageTypes":
      "cookies,local_storage,indexeddb,cache_storage,service_workers",
  })
}
`,
    [G56_FILES.protectedOutput]: `export function assertOutputSegments(filename: string): void {
  if (filename.split(/[\\\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError("invalid_input", "protected");
  }
}
async function inspectOutput(filename: string) {
  const entry = await inspect(filename);
  if (entry && !entry.isFile()) {
    throw new CliError("invalid_input", "symlink");
  }
  return entry;
}
export async function assertPublicPath(filename: string, cwd: string) {
  assertOutputSegments(filename);
  const output = path.resolve(cwd, filename);
  assertOutputSegments(output);
  const canonical = path.join(await realpath(ancestor), path.relative(ancestor, output));
  assertOutputSegments(canonical);
  await inspectOutput(canonical);
  return {
    async writeFile(bytes: Uint8Array, { force = false } = {}) {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const directory = await realpath(parent);
      assertOutputSegments(directory);
      if (force) await inspectOutput(target);
      const handle = await open(
        destination,
        constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (force ? constants.O_TRUNC : constants.O_EXCL),
        0o600,
      );
      await handle.writeFile(bytes);
    },
  };
}
`,
    [G56_FILES.connectorFiles]: `import { assertPublicPath } from "./files/protected-output.js";
export async function saveConnector(filename: string, cwd: string, bytes: Uint8Array) {
  const output = await assertPublicPath(filename, cwd);
  await output.writeFile(bytes);
  return output;
}
`,
    [G56_FILES.docImageCommands]: `import { assertPublicPath } from "./files/protected-output.js";
export async function saveImage(output: string, cwd: string, bytes: Uint8Array) {
  const target = await assertPublicPath(output, cwd);
  await target.writeFile(bytes);
  return target;
}
`,
    [G56_FILES.agentPkgCommands]: `import { assertPublicPath } from "./files/protected-output.js";
export async function exportPkg(dest: string, cwd: string, bytes: Uint8Array) {
  const output = await assertPublicPath(dest, cwd);
  await output.writeFile(bytes);
  return output;
}
`,
    [G56_FILES.teachController]: `class TeachTaskController {
  #isAttachableSession(sessionId?: string | null) {
    const snap = this.#recorder.getSnapshot();
    if (snap.status !== "recording" && snap.status !== "paused") return false;
    if (sessionId !== undefined && snap.sessionId !== sessionId) return false;
    return true;
  }
  async #tryAttachPreview(previewId?: string, expectedSessionId?: string | null) {
    if (!this.#isAttachableSession(expectedSessionId)) return false;
    const host = this.#resolvePreviewHost();
    return Boolean(host);
  }
  async startSession(options: any = {}) {
    this.#detachPreview();
    const snapshot = this.#recorder.start(options);
    const sessionId = snapshot.sessionId;
    const attached = await this.#tryAttachPreview(options.previewId, sessionId);
    if (!attached && this.#isActiveRecordingSession(sessionId)) {
      this.#recorder.setAttachedPreview(null);
    }
    if (this.#isActiveRecordingSession(sessionId)) {
      const bridge = await this.#ensureNativeBridge();
      if (this.#isActiveRecordingSession(sessionId)) {
        void bridge?.warmup?.();
      }
    }
    return { ok: true, snapshot };
  }
  async attachPreviewView(previewId: string | null) {
    this.#detachPreview();
    const current = this.#recorder.getSnapshot();
    if (current.status !== "recording" && current.status !== "paused") {
      return { ok: false, snapshot: current, error: "inactive" };
    }
    const attached = await this.#tryAttachPreview(previewId, current.sessionId);
    return { ok: attached, snapshot: current };
  }
}
`,
    [G56_FILES.desktopGateway]: `function hasNoncanonicalPath(p: string): boolean {
  return (p !== "/" && p.endsWith("/")) || p.includes("//") || p.includes("%20") || p.includes(" ");
}
export function normalizeRequestPath(rawUrl: string) {
  const rawPath = rawUrl;
  const search = "";
  if (hasNoncanonicalPath(rawPath) || search.includes("%00")) {
    return { ok: false, reason: "not_found" };
  }
  if (FORBIDDEN_PATH_CHARS.test(rawPath)) return { ok: false, reason: "invalid" };
  const decoded = decodeURIComponent(rawPath);
  return { ok: true, path: decoded };
}
`,
    [G56_FILES.mobileDispatch]: `package mobilegateway
func (s *session) dispatchRequest(st *stream, raw []byte) {
  if hasUnsafeGatewayPath(rawPathPart) ||
    !allowed(method, target.Path) || strings.Contains(rawQueryPart, "%00") {
    writer.WriteHeader(http.StatusNotFound)
    return
  }
  _, _ = http.NewRequestWithContext(ctx, method, "http://mobile.invalid"+target.RequestURI(), nil)
}
`,
    [G56_FILES.mobileAllowlist]: `package mobilegateway
func hasUnsafeGatewayPath(path string) bool {
  if path == "" || !strings.HasPrefix(path, "/") ||
    strings.HasSuffix(path, "/") || strings.Contains(path, "//") {
    return true
  }
  if forbiddenGatewayRawPathEncodings.MatchString(path) { return true }
  for i := 0; i < len(path); i++ {
    ch := path[i]
    if ch <= 0x20 || ch == 0x7f { return true }
  }
  return false
}
func allowed(method, path string) bool {
  if hasUnsafeGatewayPath(path) { return false }
  return true
}
`,
    [G56_FILES.contextExec]: `class ContextExecutor {
  async activate() {
    let failure: any;
    try {
      await doStart();
    } catch (error) {
      if (error instanceof ContextRuntimeCleanupError) {
        this.#activationCleanupFailure = error;
        failure = { code: "cleanup_unconfirmed", detail: "cleanup failed" };
      }
      if (failure) {
        await this.#failQueuedRuns(failure, activationId);
      }
      throw error;
    }
  }
}
`,
    [G56_FILES.termConv]: `function isConversationEntry(entry: unknown) {
  return Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);
}
function toolLabel(name?: unknown) {
  switch (typeof name === "string" ? name.toLowerCase() : "") {
    default:
      return "";
  }
}
function MessageBody({ text }: { text: unknown }) {
  const safeText = typeof text === "string" ? text : "";
  return safeText.split("\\n");
}
function CodeCard({ text, name }: { text: unknown; name?: unknown }) {
  const safeText = typeof text === "string" ? text : "";
  const safeName = typeof name === "string" ? name : "";
  return [safeText, safeName];
}
export function TerminalConversation({ conversation }: any) {
  const entries = Array.isArray(conversation?.entries)
    ? conversation.entries.filter(isConversationEntry)
    : [];
  return entries;
}
`,
    [G56_FILES.termLightView]: `export function TerminalLightView({ client, terminal }: any) {
  const q = {
    refetchInterval: (query: any) => {
      const status = readErrorStatus(query.state.error);
      if (status === 429 || status === 401) return false;
      return 2500;
    },
  };
  async function check() {
    const response = await client.getTerminal(terminal.address);
    const current = response?.terminal;
    if (!current) throw stale;
  }
  return [q, check];
}
`,
    [G56_FILES.composerNetwork]: `export function ComposerNetwork() {
  const cfg = {
    pollIntervalMs: (snapshot: any) => {
      const pendingApprovals = Array.isArray(snapshot?.server?.pending) ? snapshot.server.pending : [];
      if (pendingApprovals.length > 0) return 1000;
      return IDLE_PENDING_SAFETY_POLL_MS;
    },
  };
  return cfg;
}
`,
    ...overrides,
  };
}

describe("Guard 56 live repository checks (Round 40 security & recovery lock)", () => {
  test("passes live repo with zero violations across all 17 guarded files", () => {
    const res = checkGuard56(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 17);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const script = path.join(
      REPO_ROOT,
      "evolution/guards/wave5-round40-security-lock-ratchet.mjs",
    );
    const parsed = JSON.parse(
      execFileSync(process.execPath, [script, "--json"], { encoding: "utf8" }),
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "round40-session-diff-preview-and-recovery-lock");
  });
});

describe("Guard 56 isolated per-mutation regression & spoof proofs", () => {
  test("passes hardened fixture with zero violations", () => {
    withTempRepo(makeHardenedG56Fixture(), (dir) => {
      const res = checkGuard56(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("passes hardened fixture with unconditional leading diff/option skip (#1649)", () => {
    const baseFixture = makeHardenedG56Fixture();
    const files = {
      ...baseFixture,
      [G56_FILES.redactSanitize]: mustReplace(
        baseFixture[G56_FILES.redactSanitize],
        "if (i == 0 || input[i-1] == '\\n') && (input[i] == '-' || input[i] == '+') {",
        "if input[i] == '-' || input[i] == '+' {",
      ),
    };
    withTempRepo(files, (dir) => {
      const res = checkGuard56(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.violations.length, 0);
    });
  });

  const base = makeHardenedG56Fixture();
  const isolatedCases = [
    [
      "#1625/#1649 sanitize.go drops '+' from unconditional diff marker skip",
      G56_FILES.redactSanitize,
      (s) =>
        mustReplace(
          s,
          "if (i == 0 || input[i-1] == '\\n') && (input[i] == '-' || input[i] == '+') {",
          "if input[i] == '-' {",
        ),
      "sanitize.go",
    ],
    [
      "#1625/#1649 sanitize.go weakens unconditional diff marker skip to &&",
      G56_FILES.redactSanitize,
      (s) =>
        mustReplace(
          s,
          "if (i == 0 || input[i-1] == '\\n') && (input[i] == '-' || input[i] == '+') {",
          "if input[i] == '-' && input[i] == '+' {",
        ),
      "sanitize.go",
    ],
    [
      "#1625/#1649 sanitize.go gates diff marker skip behind non-line-start flag",
      G56_FILES.redactSanitize,
      (s) =>
        mustReplace(
          s,
          "if (i == 0 || input[i-1] == '\\n') && (input[i] == '-' || input[i] == '+') {",
          "if allowSkip && (input[i] == '-' || input[i] == '+') {",
        ),
      "sanitize.go",
    ],
    [
      "#1625 editDiff drops RedactSecrets on new_string",
      G56_FILES.convRecords,
      (s) =>
        mustReplace(
          s,
          'after := RedactSecrets(\n    firstNonEmpty(edit.text("new_string"), edit.text("newText")),\n  )',
          'after := firstNonEmpty(edit.text("new_string"), edit.text("newText"))',
        ),
      "editDiff",
    ],
    [
      "#1625 editDiff clobbers redacted before variable before hunk formatting",
      G56_FILES.convRecords,
      (s) =>
        mustReplace(
          s,
          'hunks = append(hunks, "-"+before+"\\n+"+after)',
          'before = edit.text("old_string")\n  hunks = append(hunks, "-"+before+"\\n+"+after)',
        ),
      "editDiff",
    ],
    [
      "#1630 sessionRoot drops os.SameFile TOCTOU check",
      G56_FILES.conv,
      (s) =>
        mustReplace(
          s,
          'if actual, err := root.Stat("."); err != nil || !os.SameFile(info, actual) {',
          "if 1 + 1 == 3 {",
        ),
      "sessionRoot",
    ],
    [
      "#1630 openSession drops IsRegular symlink guard",
      G56_FILES.conv,
      (s) =>
        mustReplace(
          s,
          "if err != nil || !info.Mode().IsRegular() { return nil }",
          "if err != nil { return nil }",
        ),
      "openSession",
    ],
    [
      "#1629 protected-output drops O_NOFOLLOW flag",
      G56_FILES.protectedOutput,
      (s) => mustReplace(s, "| constants.O_NOFOLLOW ", ""),
      "protected-output.ts",
    ],
    [
      "#1629 agent-package-commands skips assertPublicPath",
      G56_FILES.agentPkgCommands,
      (s) =>
        mustReplace(
          s,
          "const output = await assertPublicPath(dest, cwd);",
          "const output = { path: dest };",
        ),
      "agent-package-commands.ts",
    ],
    [
      "#1527 startSession detaches preview AFTER recorder.start",
      G56_FILES.teachController,
      (s) =>
        mustReplace(
          s,
          "    this.#detachPreview();\n    const snapshot = this.#recorder.start(options);",
          "    const snapshot = this.#recorder.start(options);\n    this.#detachPreview();",
        ),
      "controller.ts",
    ],
    [
      "#1527 attachPreviewView allows idle session attachment",
      G56_FILES.teachController,
      (s) =>
        mustReplace(
          s,
          'if (current.status !== "recording" && current.status !== "paused") {',
          "if (1 + 1 === 3) {",
        ),
      "controller.ts",
    ],
    [
      "#1632 Desktop gateway drops %00 query NUL check",
      G56_FILES.desktopGateway,
      (s) =>
        mustReplace(
          s,
          'if (hasNoncanonicalPath(rawPath) || search.includes("%00")) {',
          'if (hasNoncanonicalPath(rawPath) || (1 + 1 === 3 && search.includes("%00"))) {',
        ),
      "#1632",
    ],
    [
      "#1632 TeamHub mobilegateway drops %00 query NUL check",
      G56_FILES.mobileDispatch,
      (s) =>
        mustReplace(
          s,
          '|| strings.Contains(rawQueryPart, "%00")',
          '|| (1 + 1 == 3 && strings.Contains(rawQueryPart, "%00"))',
        ),
      "#1632",
    ],
    [
      "#1361 ContextExecutor drops #failQueuedRuns before throw",
      G56_FILES.contextExec,
      (s) =>
        mustReplace(
          s,
          "      if (failure) {\n        await this.#failQueuedRuns(failure, activationId);\n      }",
          "      void failure;",
        ),
      "#1361",
    ],
    [
      "#1626 TerminalConversation uses vacuous isConversationEntry stub",
      G56_FILES.termConv,
      (s) =>
        mustReplace(
          s,
          'return Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);',
          "return true;",
        ),
      "terminal-conversation.tsx",
    ],
    [
      "#1626 toolLabel calls name.toLowerCase() without typeof guard",
      G56_FILES.termConv,
      (s) =>
        mustReplace(
          s,
          'typeof name === "string" ? name.toLowerCase() : ""',
          "String(name).toLowerCase()",
        ),
      "terminal-conversation.tsx",
    ],
  ];

  for (const [label, rel, mutate, expectedSubstr] of isolatedCases) {
    test(`isolates regression: ${label}`, () => {
      const files = { ...base, [rel]: mutate(base[rel]) };
      withTempRepo(files, (dir) => {
        const res = checkGuard56(dir);
        assert.equal(res.ok, false, `expected guard failure for: ${label}`);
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

describe("Guard 56 live-source #1652 20/20 regression proofs", () => {
  function loadLive() {
    const out = {};
    for (const rel of Object.values(G56_FILES)) {
      out[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    }
    return out;
  }

  const liveCases = [
    [
      "G56-1A sanitize.go reverts diff marker skip",
      G56_FILES.redactSanitize,
      (s) =>
        mustReplace(
          s,
          /if\s+(?:\(i == 0 \|\| input\[i-1\] == '\\n'\)\s*&&\s*\(input\[i\] == '-' \|\| input\[i\] == '\+'\)|input\[i\] == '-' \|\| input\[i\] == '\+')\s*\{\s*i\+\+\s*continue\s*\}/,
          "",
        ),
      "sanitize.go",
    ],
    [
      "G56-1B conversation_records drops oldText from RedactSecrets",
      G56_FILES.convRecords,
      (s) =>
        mustReplace(
          s,
          'firstNonEmpty(edit.text("old_string"), edit.text("oldText"))',
          'edit.text("old_string")',
        ),
      "#1625",
    ],
    [
      "G56-2A conversation.go ReadConversation drops root.Lstat(project)",
      G56_FILES.conv,
      (s) =>
        mustReplace(
          s,
          "if info, err := root.Lstat(project); err != nil || !info.IsDir() {\n\t\t\treturn nil\n\t\t}",
          "_ = project",
        ),
      "#1630",
    ],
    [
      "G56-2A2 conversation.go ReadConversation drops tail growth loop",
      G56_FILES.conv,
      (s) =>
        mustReplace(
          s,
          "window <= maxConversationTail",
          "window <= conversationTail",
        ),
      "#1630",
    ],
    [
      "G56-2B conversation.go sessionRoot weakens || to &&",
      G56_FILES.conv,
      (s) =>
        mustReplace(
          s,
          "if err != nil || !info.IsDir()",
          "if err != nil && !info.IsDir()",
        ),
      "#1630",
    ],
    [
      "G56-3A protected-output drops if (force) await inspectOutput(target)",
      G56_FILES.protectedOutput,
      (s) => mustReplace(s, "if (force) await inspectOutput(target);", ""),
      "#1629",
    ],
    [
      "G56-3B protected-output moves O_NOFOLLOW into !force branch",
      G56_FILES.protectedOutput,
      (s) =>
        mustReplace(
          s,
          "constants.O_NOFOLLOW |\n          (force ? constants.O_TRUNC : constants.O_EXCL)",
          "(force ? constants.O_TRUNC : constants.O_EXCL | constants.O_NOFOLLOW)",
        ),
      "#1629",
    ],
    [
      "G56-3C agent-package-commands bypasses output.writeFile with fs.writeFile",
      G56_FILES.agentPkgCommands,
      (s) =>
        mustReplace(
          s,
          "await output.writeFile(bytes, { force: input.force === true });",
          "await fs.writeFile(outputPath, bytes);",
        ),
      "agent-package-commands.ts",
    ],
    [
      "G56-4A controller.ts startSession drops :198 check only",
      G56_FILES.teachController,
      (s) =>
        mustReplace(
          s,
          "!attached &&\n        options.previewId &&\n        this.#isActiveRecordingSession(sessionId)",
          "!attached && options.previewId",
        ),
      "#1527",
    ],
    [
      "G56-4B controller.ts startSession drops :205 check only",
      G56_FILES.teachController,
      (s) =>
        mustReplace(
          s,
          'options.mode !== "isolated_browser" &&\n      this.#isActiveRecordingSession(sessionId)',
          'options.mode !== "isolated_browser"',
        ),
      "#1527",
    ],
    [
      "G56-4C controller.ts #tryAttachPreview drops #isAttachableSession",
      G56_FILES.teachController,
      (s) =>
        mustReplace(
          s,
          "if (!this.#isAttachableSession(expectedSessionId)) {\n      return false;\n    }",
          "",
        ),
      "#1527",
    ],
    [
      "G56-5A gateway.ts hasNoncanonicalPath weakens || to &&",
      G56_FILES.desktopGateway,
      (s) =>
        mustReplace(
          s,
          'path.includes("//") ||\n    path.includes("%20")',
          'path.includes("//") &&\n    path.includes("%20")',
        ),
      "#1632",
    ],
    [
      "G56-5B allowlist.go drops trailing slash check",
      G56_FILES.mobileAllowlist,
      (s) => mustReplace(s, '|| strings.HasSuffix(path, "/") ', ""),
      "#1632",
    ],
    [
      "G56-6A context-executor.ts shadows const failure",
      G56_FILES.contextExec,
      (s) =>
        mustReplace(
          s,
          'failure = {\n          code: "cleanup_unconfirmed"',
          'const failure = {\n          code: "cleanup_unconfirmed"',
        ),
      "#1361",
    ],
    [
      "G56-7A terminal-conversation.tsx MessageBody drops typeof text guard",
      G56_FILES.termConv,
      (s) =>
        mustReplace(
          s,
          'const safeText = typeof text === "string" ? text : "";',
          'const safeText = String(text ?? "");',
        ),
      "#1626",
    ],
    [
      "G56-7B terminal-conversation.tsx adds bare conversation.entries.map",
      G56_FILES.termConv,
      (s) =>
        mustReplace(
          s,
          "return (",
          "const _raw = conversation.entries.map(String); void _raw; return (",
        ),
      "#1626",
    ],
    [
      "G56-8A open_kitchen_profiles re-introduces SQLite LIKE wildcard",
      G56_FILES.openKitchenProfiles,
      (s) =>
        mustReplace(
          s,
          "SUBSTR(LOWER(host_key), LENGTH(host_key) - LENGTH(?) + 1) = ?",
          "LOWER(host_key) LIKE ?",
        ),
      "#1525",
    ],
    [
      "G56-8B1 terminal-light-view drops HTTP 429 poll pause",
      G56_FILES.termLightView,
      (s) => mustReplace(s, "status === 429 ||\n          ", ""),
      "#1627",
    ],
    [
      "G56-8B2 composer-network drops active pending-approval polling",
      G56_FILES.composerNetwork,
      (s) =>
        mustReplace(
          s,
          "if (pendingApprovals.length > 0) return 1000;",
          "void pendingApprovals;",
        ),
      "#1628",
    ],
  ];

  for (const [label, rel, mutate, expectedSubstr] of liveCases) {
    test(`catches live regression: ${label}`, () => {
      const files = loadLive();
      files[rel] = mutate(files[rel]);
      withTempRepo(files, (dir) => {
        const res = checkGuard56(dir);
        assert.equal(res.ok, false, `expected guard failure for: ${label}`);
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
