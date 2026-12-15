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
  convRecords:
    "apps/computer/local-daemon/internal/linger/herdrcore/conversation_records.go",
  conv: "apps/computer/local-daemon/internal/linger/herdrcore/conversation.go",
  protectedOutput: "apps/teamhub-cli/src/files/protected-output.ts",
  connectorFiles: "apps/teamhub-cli/src/connector-files.ts",
  docImageCommands: "apps/teamhub-cli/src/document-image-commands.ts",
  agentPkgCommands: "apps/teamhub-cli/src/agent-package-commands.ts",
  teachController: "apps/desktop/src/main/teach-task/controller.ts",
  desktopGateway: "apps/desktop/src/main/companion/gateway.ts",
  mobileDispatch: "apps/teamhub/internal/mobilegateway/dispatch.go",
  contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
  termConv: "apps/web/src/features/herdr-core/terminal-conversation.tsx",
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
    [G56_FILES.convRecords]: `package herdrcore
func editDiff(input transcriptObject) string {
  var hunks []string
  before := RedactSecrets(edit.text("old_string"))
  after := RedactSecrets(edit.text("new_string"))
  hunks = append(hunks, "-"+before+"\\n+"+after)
  return strings.Join(hunks, "\\n")
}
`,
    [G56_FILES.conv]: `package herdrcore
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
export async function saveConnector(filename: string, cwd: string) {
  const output = await assertPublicPath(filename, cwd);
  return output;
}
`,
    [G56_FILES.docImageCommands]: `import { assertPublicPath } from "./files/protected-output.js";
export async function saveImage(output: string, cwd: string) {
  const target = await assertPublicPath(output, cwd);
  return target;
}
`,
    [G56_FILES.agentPkgCommands]: `import { assertPublicPath } from "./files/protected-output.js";
export async function exportPkg(dest: string, cwd: string) {
  const output = await assertPublicPath(dest, cwd);
  return output;
}
`,
    [G56_FILES.teachController]: `class TeachTaskController {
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
export function TerminalConversation({ conversation }: any) {
  const entries = Array.isArray(conversation?.entries)
    ? conversation.entries.filter(isConversationEntry)
    : [];
  return entries;
}
`,
    ...overrides,
  };
}

describe("Guard 56 live repository checks (Round 40 security & recovery lock)", () => {
  test("passes live repo with zero violations across all 11 guarded files", () => {
    const res = checkGuard56(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 11);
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

  const base = makeHardenedG56Fixture();
  const isolatedCases = [
    [
      "#1625 editDiff drops RedactSecrets on new_string",
      G56_FILES.convRecords,
      (s) =>
        mustReplace(
          s,
          'after := RedactSecrets(edit.text("new_string"))',
          'after := edit.text("new_string")',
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
