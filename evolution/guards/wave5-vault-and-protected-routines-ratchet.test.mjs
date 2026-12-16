import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkCredentialVaultFillNotRevealAndKeychainBoundary,
  checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary,
} from "./wave5-vault-and-protected-routines-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave5-vault-and-protected-routines-ratchet.mjs",
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-wave5-guards-"));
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

const GUARD50_FILES = {
  manager: "apps/computer/local-daemon/internal/linger/localtools/manager.go",
  evidence: "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
  credVault:
    "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
  memory: "apps/computer/local-daemon/internal/credentialvault/memory.go",
  domain: "apps/computer/local-daemon/internal/credentialvault/domain.go",
  store: "apps/computer/local-daemon/internal/credentialvault/store.go",
  wiring:
    "apps/computer/local-daemon/cmd/linger-computer-daemon/local_vault_wiring.go",
  mainGo: "apps/computer/local-daemon/cmd/linger-computer-daemon/main.go",
  secureForm: "apps/teamhub/internal/typedcard/decision_secure_form.go",
  desktopVault: "apps/desktop/src/main/credential-vault.ts",
};

function makeHardenedGuard50Fixture(overrides = {}) {
  return {
    [GUARD50_FILES.manager]: `package localtools
func (m *Mgr) browserCall(ctx Context, tool string) error {
  if err := m.refuseBrowserOnChromeSite(ctx, tool); err != nil {
    return err
  }
  return m.runOpenKitchenBrowserCall(ctx, tool)
}
`,
    [GUARD50_FILES.evidence]: `package localtools
func isPageStateBrowserTool(kind string) bool {
  switch kind {
  case "browser_console_messages",
    "browser_network_requests",
    "browser_evaluate",
    "browser_run_code":
    return false
  case "browser_navigate":
    return true
  default:
    return false
  }
}
func extractStructuredPageSection(doc string) string {
  inFence := false
  if doc == "\`\`\`" { inFence = !inFence }
  if inFence { continue }
  if doc == "### Page" { collecting = true }
  return ""
}
`,
    [GUARD50_FILES.credVault]: `package localtools
func requiresPasswordInputDOM(fieldName string) bool {
  switch strings.ToLower(fieldName) {
  case "password", "secret", "passphrase", "pin":
    return true
  default:
    return false
  }
}
func isTOTPField(fieldType, vaultField string) bool {
  return fieldType == "totp" || vaultField == "totp"
}
func (m *Mgr) vaultFillCall(ctx Context) error {
  if err := m.enforceVaultBrowserGuards(ctx); err != nil { return err }
  u, err := m.queryLiveBrowserURL(ctx)
  if err != nil { return err }
  if err := m.checkBrowserAirgapTarget(u); err != nil { return err }
  if err := m.verifyPasswordInputViaCaller(ctx); err != nil { return err }
  return m.vault.ResolveForFill(ref, u, fields)
}
func (m *Mgr) resolveVaultPlaceholders(ctx Context) error {
  if err := m.enforceVaultBrowserGuards(ctx); err != nil { return err }
  u, err := m.queryLiveBrowserURL(ctx)
  if err != nil { return err }
  if err := m.checkBrowserAirgapTarget(u); err != nil { return err }
  if err := m.verifyPasswordInputViaCaller(ctx); err != nil { return err }
  return m.vault.ResolveForFill(ref, u, fields)
}
func (m *Mgr) ExecuteSecureFormFill(ctx Context, totp string) error {
  if !MatchExpectedPageURL(ctx) { return errMismatch }
  if err := m.verifyPasswordInputViaCaller(ctx); err != nil { return err }
  _, pErr := ParseTOTPInput(totp)
  if pErr != nil { return pErr }
  return nil
}
func (m *Mgr) acquireSecureFormBrowserClient(agentID string) error {
  if agentID != "" && op.spec.AgentID != agentID { return errCrossAgent }
  if agentID != "" {
    if s.agentID == agentID {
      agentSess = s
      break
    }
    continue
  }
  return errNone
}
`,
    [GUARD50_FILES.memory]: `package credentialvault
func jsonStringInner(val string, esc bool) string {
  enc.SetEscapeHTML(esc)
  return val
}
func collectScrubVariants(secret []byte) [][]byte {
  s := string(secret)
  add(jsonStringInner(s, true))
  add(url.PathEscape(s))
  add(jsEncodeURIComponent(s))
  return nil
}
func (sc *SecretScrubber) ScrubJSONBytes(raw []byte) []byte {
  var v any
  if err := json.Unmarshal(raw, &v); err != nil { return sc.ScrubBytes(raw) }
  scrubbedVal, _ := sc.scrubJSONValue(v)
  var buf bytes.Buffer
  enc := json.NewEncoder(&buf)
  _ = enc.Encode(scrubbedVal)
  out := buf.Bytes()
  return sc.ScrubBytes(out)
}
`,
    [GUARD50_FILES.domain]: `package credentialvault
func ExtractVerifiedHost(raw string) (string, error) {
  if scheme == "http" && !isLoopbackHost(host) {
    return "", errPlainHTTP
  }
  return host, nil
}
`,
    [GUARD50_FILES.store]: `package credentialvault
func (s *Store) ClearAll() error {
  _ = os.Remove(s.fallbackKeyFile)
  ZeroBytes(s.masterKey)
  s.masterKey = nil
  return nil
}
`,
    [GUARD50_FILES.wiring]: `package main
func openDaemonVaults(dir string, allowFallback bool) error {
  cfg := StoreOptions{AllowPrivateFSFallback: allowFallback}
  _ = cfg
  return nil
}
`,
    [GUARD50_FILES.mainGo]: `package main
func runDaemon() error {
  allowHeadless := cfg.Desktop == nil && cfg.AllowHeadlessFallback
  return openDaemonVaults(dir, allowHeadless)
}
`,
    [GUARD50_FILES.secureForm]: `package typedcard
func normalizeSecureFormOrigin(raw string) (string, error) {
  if scheme == "http" && !isLoopbackSecureFormHost(host) {
    return "", errPlainHTTP
  }
  return raw, nil
}
`,
    [GUARD50_FILES.desktopVault]: `export class VaultBridge {
  #daemonUnlocked = false;
  #keyring = { clearKey() {} };
  async #ensureUnlocked() {
    const loaded = { ok: false, key: "" };
    if (!loaded.ok || !loaded.key) {
      throw new Error("vault keyring unavailable");
    }
  }
  async #requestUnlockedDaemon() {
    await this.#ensureUnlocked();
    const res = { status: 423 };
    if (isVaultLockedResponse(res)) {
      this.#daemonUnlocked = false;
      await this.#ensureUnlocked();
    }
  }
  async clearAll() {
    this.#keyring.clearKey();
    this.#daemonUnlocked = false;
  }
}
`,
    ...overrides,
  };
}

const GUARD51_FILES = {
  eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
  reminderService: "apps/teamhub/internal/reminder/service.go",
  agentRoutines: "apps/teamhub/internal/app/contract_server_agent_routines.go",
  reminderSql: "apps/teamhub/internal/store/queries/reminder.sql",
  herdrWorkbench: "apps/web/src/features/herdr-core/herdr-core-workbench.tsx",
  herdrTree: "apps/web/src/features/herdr-core/tree.ts",
};

const GUARD51_ALL_GAPS = [
  "event-upgrade:external-non-owner-suggestion-suppression",
  "event-upgrade:no-humans0-cross-human-owner-fallback",
  "herdr-web:terminals-null-element-filter",
  "protected-routines:quiet-fail-loud-and-event-upgrade-authz",
];

function makeHardenedGuard51Fixture(overrides = {}) {
  return {
    [GUARD51_FILES.eventUpgrade]: `package reminder
func (s *Service) resolveAdvisorOwnerActorID(ctx Context, caller string) string {
  return s.ResolveReminderAgentSponsor(ctx, caller)
}
func (s *Service) ApplyEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
func (s *Service) DismissEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
func (s *Service) RollbackEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
`,
    [GUARD51_FILES.reminderService]: `package reminder
func (s *Service) List(ctx Context) error {
  if !authority.ExternalNonOwner {
    s.enrichRemindersWithUpgradeAdvice(ctx)
  }
  return nil
}
func (s *Service) Get(ctx Context) error {
  if authority.ExternalNonOwner {
    return nil
  }
  s.enrichSingleReminderWithUpgradeAdvice(ctx)
  return nil
}
func touchesProtectedRoutineFields(input UpdateInput) bool {
  return input.QuietWhenUnchanged != nil || input.FailLoudOnMissingSource != nil
}
`,
    [GUARD51_FILES.agentRoutines]: `package app
func agentRoutineModel(item Reminder) Model {
  return Model{}
}
`,
    [GUARD51_FILES.reminderSql]: `-- name: UpdateRoomReminder :one
UPDATE room_reminders
SET event_upgrade_rollback_cadence = NULL
WHERE id = $1;

-- name: RollbackRoomReminderEventUpgrade :one
UPDATE room_reminders
SET cadence = event_upgrade_rollback_cadence
WHERE id = $1;
`,
    [GUARD51_FILES.herdrWorkbench]: `export function HerdrWorkbench() {
  const allTerminals = (terminalsQuery.data?.terminals ?? EMPTY_TERMINALS).filter(
    (entry) => Boolean(entry),
  );
  return allTerminals;
}
`,
    [GUARD51_FILES.herdrTree]: `export function filterTerminals(list: any[]) {
  return list.filter((term) => {
    const labels = readTerminalLabels(term);
    return Boolean(labels);
  });
}
`,
    ...overrides,
  };
}

describe("evolution/guards Guard 50 & Guard 51 live repository checks", () => {
  test("Guard 50 enforces zero-debt Credential Vault boundaries on live repo (#1543-#1546)", () => {
    const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.violationCount, 0);
    assert.equal(res.measured.checkedFiles.length, 10);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("Guard 51 passes live repo with current baseline and zero premature ratchet-downs (#1548/#1549/#1463)", () => {
    const res =
      checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(
      res.measured.observedGaps,
      GUARD51_ALL_GAPS.filter(
        (gap) => gap !== "herdr-web:terminals-null-element-filter",
      ),
    );
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("standalone CLI exits 0 and emits structured JSON for both guards", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("Guard 50 synthetic regression & adversarial bypass proofs (#1543-#1546)", () => {
  test("passes hardened fixture with zero violations", () => {
    withTempRepo(makeHardenedGuard50Fixture(), (dir) => {
      const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("catches #1543 pre-airgap vault dispatch, cached op.pages.current(), console spoof, and missing fence check", () => {
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.manager]: `package localtools
func (m *Mgr) browserCall(ctx Context, tool string) error {
  if tool == "vault_fill" { return m.handleVaultTool(ctx) }
  return m.runOpenKitchenBrowserCall(ctx, tool)
}
`,
        [GUARD50_FILES.evidence]: `package localtools
func isPageStateBrowserTool(kind string) bool {
  switch kind {
  case "browser_console_messages":
    return true
  default:
    return false
  }
}
func extractStructuredPageSection(doc string) string {
  return "### Page"
}
`,
        [GUARD50_FILES.credVault]: makeHardenedGuard50Fixture()[
          GUARD50_FILES.credVault
        ].replace(
          "u, err := m.queryLiveBrowserURL(ctx)",
          "if false { _, _ = m.queryLiveBrowserURL(ctx) }\n  u := op.pages.current()",
        ),
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("browserCall")));
        assert.ok(
          res.violations.some((v) => v.includes("isPageStateBrowserTool")),
        );
        assert.ok(res.violations.some((v) => v.includes("op.pages.current()")));
      },
    );
  });

  test("catches #1544 scrubber SetEscapeHTML(false), missing ScrubJSONBytes unmarshal, and missing password DOM check", () => {
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.memory]: `package credentialvault
func jsonStringInner(val string, esc bool) string {
  enc.SetEscapeHTML(false)
  return val
}
func collectScrubVariants(secret []byte) [][]byte {
  add(string(secret))
  return nil
}
func (sc *SecretScrubber) ScrubJSONBytes(raw []byte) []byte {
  return raw
}
`,
        [GUARD50_FILES.credVault]: makeHardenedGuard50Fixture()[
          GUARD50_FILES.credVault
        ].replaceAll(
          "if err := m.verifyPasswordInputViaCaller(ctx); err != nil { return err }",
          "",
        ),
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("collectScrubVariants")),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("verifyPasswordInputViaCaller"),
          ),
        );
      },
    );
  });

  test("catches #1545 plaintext http://, missing MatchExpectedPageURL, swallowed TOTP error, and cross-Agent hijack", () => {
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.domain]: `package credentialvault
func ExtractVerifiedHost(raw string) (string, error) {
  return host, nil
}
`,
        [GUARD50_FILES.secureForm]: `package typedcard
func normalizeSecureFormOrigin(raw string) (string, error) {
  return raw, nil
}
`,
        [GUARD50_FILES.credVault]: `package localtools
func (m *Mgr) vaultFillCall(ctx Context) error {
  _ = m.enforceVaultBrowserGuards(ctx)
  u, _ := m.queryLiveBrowserURL(ctx)
  _ = m.checkBrowserAirgapTarget(u)
  _ = m.verifyPasswordInputViaCaller(ctx)
  return m.vault.ResolveForFill(u)
}
func (m *Mgr) resolveVaultPlaceholders(ctx Context) error {
  _ = m.enforceVaultBrowserGuards(ctx)
  u, _ := m.queryLiveBrowserURL(ctx)
  _ = m.checkBrowserAirgapTarget(u)
  _ = m.verifyPasswordInputViaCaller(ctx)
  return m.vault.ResolveForFill(u)
}
func (m *Mgr) ExecuteSecureFormFill(ctx Context, totp string) error {
  _ = m.verifyPasswordInputViaCaller(ctx)
  _, _ = ParseTOTPInput(totp)
  return nil
}
func (m *Mgr) acquireSecureFormBrowserClient(agentID string) error {
  return nil
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ExtractVerifiedHost")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("normalizeSecureFormOrigin")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("ExecuteSecureFormFill")),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("acquireSecureFormBrowserClient"),
          ),
        );
      },
    );
  });

  test("catches #1546 alias AllowPrivateFSFallback=true, skipped ClearAll wipe, and Desktop status fallback", () => {
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.wiring]: `package main
func openDaemonVaults(dir string) error {
  var fallbackAllowed bool = true
  cfg := StoreOptions{AllowPrivateFSFallback: fallbackAllowed}
  _ = cfg
  return nil
}
`,
        [GUARD50_FILES.store]: `package credentialvault
func (s *Store) ClearAll() error {
  s.masterKey = nil
  return nil
}
`,
        [GUARD50_FILES.desktopVault]: `export class VaultBridge {
  #daemonUnlocked = false;
  #keyring = { clearKey() {} };
  async #ensureUnlocked() {
    const loaded = { ok: false, key: "" };
    if (!loaded.ok || !loaded.key) {
      await fetch("/credential-vault/status");
      return;
    }
  }
  async #requestUnlockedDaemon() {
    await this.#ensureUnlocked();
  }
  async clearAll() {
    this.#daemonUnlocked = false;
  }
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("AllowPrivateFSFallback")),
        );
        assert.ok(res.violations.some((v) => v.includes("ClearAll")));
        assert.ok(res.violations.some((v) => v.includes("#ensureUnlocked")));
        assert.ok(
          res.violations.some((v) => v.includes("#requestUnlockedDaemon")),
        );
        assert.ok(res.violations.some((v) => v.includes("clearKey()")));
      },
    );
  });

  test("rejects adversarial spoofs in Guard 50: discarded guards, aliased op.pages, dead branches, constant-true fallback, and void Desktop unlock", () => {
    // 1. Discarded refuseBrowserOnChromeSite
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.manager]: mustReplace(
          makeHardenedGuard50Fixture()[GUARD50_FILES.manager],
          "if err := m.refuseBrowserOnChromeSite(ctx, tool); err != nil {\n    return err\n  }",
          "_ = m.refuseBrowserOnChromeSite(ctx, tool)",
        ),
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("browserCall")));
      },
    );

    // 2. evidence.go dead `_ = "### Page"` spoof & true-branch console leak
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.evidence]: `package localtools
func isPageStateBrowserTool(kind string) bool {
  switch kind {
  case "browser_console_messages":
    return true
  case "browser_network_requests":
    return false
  default:
    return false
  }
}
func extractStructuredPageSection(doc string) string {
  inFence := false
  if 1 == 2 && doc == "\`\`\`" { inFence = !inFence }
  _ = "### Page"
  return doc
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("evidence.go")));
      },
    );

    // 3. Aliased cached `op.pages.current()` in vaultFillCall
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.credVault]: mustReplace(
          makeHardenedGuard50Fixture()[GUARD50_FILES.credVault],
          "u, err := m.queryLiveBrowserURL(ctx)\n  if err != nil { return err }",
          "o := op\n  p := o.pages\n  u := p.current()",
        ),
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("op.pages.current()")));
      },
    );

    // 4. Scrubber spoofs: SetEscapeHTML(esc && false), unused PathEscape outside add(), ScrubJSONBytes without scrubJSONValue
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.memory]: `package credentialvault
func jsonStringInner(val string, esc bool) string {
  enc.SetEscapeHTML(esc && false)
  return val
}
func collectScrubVariants(secret []byte) [][]byte {
  s := string(secret)
  add(jsonStringInner(s, true))
  _ = url.PathEscape(s)
  return nil
}
func (sc *SecretScrubber) ScrubJSONBytes(raw []byte) []byte {
  var v any
  if err := json.Unmarshal(raw, &v); err != nil { return raw }
  return raw
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("collectScrubVariants")),
        );
      },
    );

    // 5. ExtractVerifiedHost returning `host, nil` on http + dead-branch normalizeSecureFormOrigin
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.domain]: `package credentialvault
func ExtractVerifiedHost(raw string) (string, error) {
  if scheme == "http" && !isLoopbackHost(host) {
    return host, nil
  }
  return host, nil
}
`,
        [GUARD50_FILES.secureForm]: `package typedcard
func normalizeSecureFormOrigin(raw string) (string, error) {
  if !(1 == 1) && scheme == "http" && !isLoopbackSecureFormHost(host) {
    return "", errPlainHTTP
  }
  return raw, nil
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ExtractVerifiedHost")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("normalizeSecureFormOrigin")),
        );
      },
    );

    // 6. Discarded MatchExpectedPageURL + dead-branch agentID check
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.credVault]: mustReplace(
          mustReplace(
            makeHardenedGuard50Fixture()[GUARD50_FILES.credVault],
            "if !MatchExpectedPageURL(ctx) { return errMismatch }",
            "_ = MatchExpectedPageURL(ctx)",
          ),
          'if agentID != "" && op.spec.AgentID != agentID { return errCrossAgent }',
          'if 1 == 2 && agentID != "" && op.spec.AgentID != agentID { return errCrossAgent }',
        ),
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ExecuteSecureFormFill")),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("acquireSecureFormBrowserClient"),
          ),
        );
      },
    );

    // 7. Constant-true AllowPrivateFSFallback via chained const/alias + non-removing fallbackKeyFile + void Desktop re-unlock
    withTempRepo(
      makeHardenedGuard50Fixture({
        [GUARD50_FILES.wiring]: `package main
const allowFallback = 1 == 1
func openDaemonVaults(dir string) error {
  flag := allowFallback
  cfg := StoreOptions{AllowPrivateFSFallback: flag}
  _ = cfg
  return nil
}
`,
        [GUARD50_FILES.store]: `package credentialvault
func (s *Store) ClearAll() error {
  _ = s.fallbackKeyFile
  _ = os.Remove("other.tmp")
  ZeroBytes(s.masterKey)
  s.masterKey = nil
  return nil
}
`,
        [GUARD50_FILES.desktopVault]: `export class VaultBridge {
  #daemonUnlocked = false;
  #keyring = { clearKey() {} };
  async #ensureUnlocked() {
    const loaded = { ok: false, key: "" };
    if (!loaded.ok || !loaded.key) {
      throw new Error("vault keyring unavailable");
    }
  }
  async #requestUnlockedDaemon() {
    await this.#ensureUnlocked();
    const res = { status: 423 };
    void isVaultLockedResponse(res);
    this.#daemonUnlocked = false;
    void this.#ensureUnlocked();
  }
  async clearAll() {
    this.#keyring.clearKey();
    this.#daemonUnlocked = false;
  }
}
`,
      }),
      (dir) => {
        const res = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("AllowPrivateFSFallback")),
        );
        assert.ok(res.violations.some((v) => v.includes("ClearAll")));
        assert.ok(
          res.violations.some((v) => v.includes("#requestUnlockedDaemon")),
        );
      },
    );
  });
});

describe("Round 39 #1613 Guard 50 isolated mutations", () => {
  function mutation(id, file, from, replacements, message) {
    test(id, () => {
      for (const replacement of replacements) {
        const files = makeHardenedGuard50Fixture();
        const key = GUARD50_FILES[file];
        files[key] = mustReplace(files[key], from, replacement);
        withTempRepo(files, (dir) => {
          const result =
            checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
          assert.equal(result.ok, false, replacement);
          assert.equal(
            result.violations.length,
            1,
            result.violations.join("\n"),
          );
          assert.ok(
            result.violations[0].includes(message),
            result.violations[0],
          );
        });
      }
    });
  }

  test("G50 accepts live aliases and marshaled output", () => {
    const files = makeHardenedGuard50Fixture();
    files[GUARD50_FILES.credVault] = mustReplace(
      files[GUARD50_FILES.credVault],
      "return m.vault.ResolveForFill(ref, u, fields)",
      "bound := u\n  return m.vault.ResolveForFill(ref, bound, fields)",
    );
    files[GUARD50_FILES.memory] = mustReplace(
      files[GUARD50_FILES.memory],
      "var buf bytes.Buffer\n  enc := json.NewEncoder(&buf)\n  _ = enc.Encode(scrubbedVal)\n  out := buf.Bytes()",
      "encoded, err := json.Marshal(scrubbedVal)\n  if err != nil { return sc.ScrubBytes(raw) }\n  out := encoded",
    );
    withTempRepo(files, (dir) => {
      const result = checkCredentialVaultFillNotRevealAndKeychainBoundary(dir);
      assert.deepEqual(result.violations, []);
    });
  });

  mutation(
    "G50-M1 forwarded vault dispatch",
    "manager",
    "return m.runOpenKitchenBrowserCall(ctx, tool)",
    [
      'if tool == "vault_fill" { return m.dispatchVaultFill(ctx) }\n  $&\n}\nfunc (m *Mgr) dispatchVaultFill(ctx Context) error { return m.handleVaultTool(ctx)',
    ],
    "browserCall",
  );
  for (const tool of ["browser_evaluate", "browser_run_code"]) {
    mutation(
      "G50-M2 " + tool,
      "evidence",
      '"' + tool + '"',
      ['"other"'],
      "evidence.go",
    );
  }
  mutation(
    "G50-M3 fence skip must precede the Page header",
    "evidence",
    'if inFence { continue }\n  if doc == "### Page" { collecting = true }',
    [
      'if doc == "### Page" { collecting = true }\n  if inFence { continue }',
      'if doc == "### Page" { collecting = true }\n  if !inFence && doc == "### Page" { collecting = true }',
    ],
    "evidence.go",
  );
  const resolve = "return m.vault.ResolveForFill(ref, u, fields)";
  mutation(
    "G50-M4 bind the live URL at the call",
    "credVault",
    resolve,
    [
      "return m.vault.ResolveForFill(ref, op.getLastBrowserURL(), fields)",
      "u = op.getLastBrowserURL()\n  $&",
      "cached := op.getLastBrowserURL()\n  if ready { return m.vault.ResolveForFill(ref, cached, fields) }\n  cached = u\n  return nil",
      "if ready { $& }\n  return m.vault.ResolveForFill(ref, op.getLastBrowserURL(), fields)",
    ],
    "vaultFillCall",
  );
  mutation(
    "G50-M4 bind the placeholder URL",
    "credVault",
    resolve + "\n}\nfunc (m *Mgr) ExecuteSecureFormFill",
    [
      "return m.vault.ResolveForFill(ref, op.getLastBrowserURL(), fields)\n}\nfunc (m *Mgr) ExecuteSecureFormFill",
    ],
    "resolveVaultPlaceholders",
  );
  mutation(
    "G50-M5 dead DOM check",
    "credVault",
    "if err := m.verifyPasswordInputViaCaller(ctx); err != nil { return err }",
    ["if 1+1 == 3 { $& }"],
    "vaultFillCall",
  );
  mutation(
    "G50-M6 stubbed password check",
    "credVault",
    'case "password", "secret", "passphrase", "pin":\n    return true',
    ['case "password":\n    return false'],
    "requiresPasswordInputDOM",
  );
  mutation(
    "G50-M7 return re-encoded bytes",
    "memory",
    "return sc.ScrubBytes(out)",
    [
      "return raw",
      "return (raw)",
      "original := raw\n  return original",
      "return sc.ScrubBytes(raw)",
    ],
    "ScrubJSONBytes",
  );
  mutation(
    "G50-M8 cross-agent fallback",
    "credVault",
    "      break\n    }\n    continue",
    [
      "      break\n    } else if agentSess == nil { agentSess = s }\n    continue",
      "      break\n    }\n    if agentSess == nil { agentSess = s }\n    continue",
    ],
    "acquireSecureFormBrowserClient",
  );
  mutation(
    "G50-M9 daemon caller fallback",
    "mainGo",
    "cfg.Desktop == nil && cfg.AllowHeadlessFallback",
    ["true", "1 + 1 == 2", "(2 * 3 == 6) == true"],
    "AllowPrivateFSFallback",
  );
  mutation(
    "G50-M10 locked response polarity",
    "desktopVault",
    "if (isVaultLockedResponse(res)) {",
    [
      "if (!isVaultLockedResponse(res)) {",
      "if (isVaultLockedResponse(res) === false) {",
      "$& return res;",
    ],
    "#requestUnlockedDaemon",
  );
  mutation(
    "G50-M11 stubbed TOTP check",
    "credVault",
    'return fieldType == "totp" || vaultField == "totp"',
    ["return false"],
    "isTOTPField",
  );
  mutation(
    "G50-M12 dead retry",
    "desktopVault",
    "if (isVaultLockedResponse(res)) {",
    ["if (1 + 1 === 3 && isVaultLockedResponse(res)) {"],
    "#requestUnlockedDaemon",
  );
});

describe("Guard 51 synthetic remediation & adversarial spoof proofs (#1548/#1549/#1463)", () => {
  test("passes hardened fixture with empty baseline and emits 4 ratchet-down candidates against legacy baseline", () => {
    withTempRepo(makeHardenedGuard51Fixture(), (dir) => {
      const emptyRes = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
        dir,
        { protected_routines_and_herdr_null_legacy_gaps: [] },
      );
      assert.equal(emptyRes.ok, true, emptyRes.violations.join("\n"));
      assert.deepEqual(emptyRes.measured.observedGaps, []);

      const legacyRes = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
        dir,
        { protected_routines_and_herdr_null_legacy_gaps: GUARD51_ALL_GAPS },
      );
      assert.equal(legacyRes.ok, true);
      assert.equal(legacyRes.ratchetDownCandidates.length, 4);
    });
  });

  test("accepts Option B agentRoutineModel EventUpgradeSuggestion gate and Option A filterTerminals typeof guard", () => {
    withTempRepo(
      makeHardenedGuard51Fixture({
        [GUARD51_FILES.reminderService]: `package reminder
func (s *Service) List(ctx Context) error {
  s.enrichRemindersWithUpgradeAdvice(ctx)
  return nil
}
func (s *Service) Get(ctx Context) error {
  s.enrichSingleReminderWithUpgradeAdvice(ctx)
  return nil
}
func touchesProtectedRoutineFields(input UpdateInput) bool {
  return input.QuietWhenUnchanged != nil || input.FailLoudOnMissingSource != nil
}
`,
        [GUARD51_FILES.agentRoutines]: `package app
func listAgentRoutines() { c.JSON(200, agentRoutineModel(item, authority)) }
func getAgentRoutine() { c.JSON(200, agentRoutineModel(item, authority)) }
func agentRoutineModel(item Reminder, authority Auth) Model {
  m := Model{}
  if !authority.ExternalNonOwner {
    m.EventUpgradeSuggestion = item.Suggestion
  }
  return m
}
`,
        [GUARD51_FILES.herdrWorkbench]: `export function HerdrWorkbench() {
  const allTerminals = terminalsQuery.data?.terminals ?? EMPTY_TERMINALS;
  return allTerminals;
}
`,
        [GUARD51_FILES.herdrTree]: `export function filterTerminals(list: any[]) {
  return list.filter((term) => {
    if (typeof term !== "object" || term === null) return false;
    return Boolean(readTerminalLabels(term));
  });
}
`,
      }),
      (dir) => {
        const res = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
          dir,
          { protected_routines_and_herdr_null_legacy_gaps: [] },
        );
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
    );
  });

  test("rejects adversarial spoofs: humans[0] fallback, uncoupled ExternalNonOwner, discarded authz error, SQL comment spoof, unrelated filter", () => {
    withTempRepo(
      makeHardenedGuard51Fixture({
        [GUARD51_FILES.eventUpgrade]: `package reminder
func (s *Service) resolveAdvisorOwnerActorID(ctx Context, caller string) string {
  humans, _ := s.ListActiveHumanRoomMemberIDs(ctx)
  return humans[0]
}
func (s *Service) ApplyEventUpgrade(ctx Context) error {
  _ = authorizeProtectedRoutineUpdateTx(ctx)
  _ = authorizeEventListenerOwnerTx(ctx)
  _ = guardInternalQuotaResetMutationTx(ctx)
  return nil
}
func (s *Service) DismissEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
func (s *Service) RollbackEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
`,
        [GUARD51_FILES.reminderService]: `package reminder
func (s *Service) List(ctx Context) error {
  s.enrichRemindersWithUpgradeAdvice(ctx)
  return nil
}
func (s *Service) Get(ctx Context) error {
  s.enrichSingleReminderWithUpgradeAdvice(ctx)
  return nil
}
func touchesProtectedRoutineFields(input UpdateInput) bool {
  return input.QuietWhenUnchanged != nil
}
`,
        [GUARD51_FILES.agentRoutines]: `package app
func agentRoutineModel(item Reminder, authority Auth) Model {
  m := Model{EventUpgradeSuggestion: item.Suggestion}
  if !authority.ExternalNonOwner {
    m.EventRules = item.EventRules
  }
  return m
}
`,
        [GUARD51_FILES.reminderSql]: `-- name: UpdateRoomReminder :one
UPDATE room_reminders
-- event_upgrade_rollback_cadence = NULL
SET title = $2
WHERE id = $1;

-- name: RollbackRoomReminderEventUpgrade :one
UPDATE room_reminders
SET enabled = true
WHERE id = $1;
`,
        [GUARD51_FILES.herdrWorkbench]: `export function HerdrWorkbench() {
  const allTerminals = terminalsQuery.data?.terminals ?? EMPTY_TERMINALS;
  const visible = [1, 2].filter(Boolean);
  return { allTerminals, visible };
}
`,
      }),
      (dir) => {
        const res = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
          dir,
          { protected_routines_and_herdr_null_legacy_gaps: [] },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, GUARD51_ALL_GAPS);
      },
    );
  });

  test("rejects subtle Wave-5 self-red-team spoofs: reassigned err after authz discard, aliased humans[0], dead QuietWhenUnchanged, and vacuous .filter(() => true)", () => {
    withTempRepo(
      makeHardenedGuard51Fixture({
        [GUARD51_FILES.eventUpgrade]: `package reminder
func (s *Service) resolveAdvisorOwnerActorID(ctx Context, caller string) string {
  _ = s.ResolveReminderAgentSponsor(ctx, caller)
  h := humans
  return h[0]
}
func (s *Service) ApplyEventUpgrade(ctx Context) error {
  err := authorizeProtectedRoutineUpdateTx(ctx)
  _ = err
  row, err := s.queries.UpdateReminder(ctx)
  if err != nil { return err }
  _ = row
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
func (s *Service) DismissEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
func (s *Service) RollbackEventUpgrade(ctx Context) error {
  if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  return nil
}
`,
        [GUARD51_FILES.reminderService]: `package reminder
func (s *Service) List(ctx Context) error {
  if 1 == 2 && !authority.ExternalNonOwner {
    s.enrichRemindersWithUpgradeAdvice(ctx)
  }
  s.enrichRemindersWithUpgradeAdvice(ctx)
  return nil
}
func (s *Service) Get(ctx Context) error {
  if 1 == 2 && authority.ExternalNonOwner {
    return nil
  }
  s.enrichSingleReminderWithUpgradeAdvice(ctx)
  return nil
}
func touchesProtectedRoutineFields(input UpdateInput) bool {
  _ = input.QuietWhenUnchanged != nil
  _ = input.FailLoudOnMissingSource != nil
  return false
}
`,
        [GUARD51_FILES.herdrWorkbench]: `export function HerdrWorkbench() {
  const allTerminals = (terminalsQuery.data?.terminals ?? EMPTY_TERMINALS).filter(
    () => true,
  );
  return allTerminals;
}
`,
      }),
      (dir) => {
        const res = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
          dir,
          { protected_routines_and_herdr_null_legacy_gaps: [] },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, GUARD51_ALL_GAPS);
      },
    );
  });
});

describe("Round 39 #1613 Guard 51 isolated mutations", () => {
  function mutation(id, gap, edit) {
    test(id, () => {
      const files = makeHardenedGuard51Fixture();
      edit((file, from, to) => {
        const key = GUARD51_FILES[file];
        files[key] = mustReplace(files[key], from, to);
      });
      withTempRepo(files, (dir) => {
        const res = checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
          dir,
          {
            protected_routines_and_herdr_null_legacy_gaps: [],
          },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [gap]);
      });
    });
  }
  mutation(
    "G51-S1 owner helper",
    "event-upgrade:no-humans0-cross-human-owner-fallback",
    (edit) => {
      edit(
        "eventUpgrade",
        "return s.ResolveReminderAgentSponsor(ctx, caller)",
        'if caller == "" { return pickFirstHuman(ctx) }\n  $&\n}\nfunc pickFirstHuman(ctx Context) string {\n  humans, _ := ListActiveHumanRoomMemberIDs(ctx)\n  return humans[0]',
      );
    },
  );
  mutation(
    "G51-S2 uncalled redaction",
    "event-upgrade:external-non-owner-suggestion-suppression",
    (edit) => {
      edit("reminderService", "!authority.ExternalNonOwner", "true");
      edit(
        "agentRoutines",
        "return Model{}",
        "return Model{EventUpgradeSuggestion: item.Suggestion}\n}\nfunc unused(m *Model, auth Auth) {\n  if auth.ExternalNonOwner { m.EventUpgradeSuggestion = nil }",
      );
    },
  );
  mutation(
    "G51-S2 unused model builder",
    "event-upgrade:external-non-owner-suggestion-suppression",
    (edit) => {
      edit("reminderService", "!authority.ExternalNonOwner", "true");
      edit(
        "agentRoutines",
        "return Model{}",
        "m := Model{EventUpgradeSuggestion: item.Suggestion}\n  if auth.ExternalNonOwner { m.EventUpgradeSuggestion = nil }\n  return m\n}\nfunc listAgentRoutines() { c.JSON(200, agentRoutineModel(item)) }\nfunc getAgentRoutine() { c.JSON(200, item)",
      );
    },
  );
  mutation(
    "G51-S3 dead field",
    "protected-routines:quiet-fail-loud-and-event-upgrade-authz",
    (edit) => {
      edit(
        "reminderService",
        "input.QuietWhenUnchanged != nil",
        "($& && false)",
      );
    },
  );
  mutation(
    "G51-S4a unverified filter",
    "herdr-web:terminals-null-element-filter",
    (edit) => {
      edit(
        "herdrWorkbench",
        "export function",
        "const isAny = () => true;\n$&",
      );
      edit("herdrWorkbench", "(entry) => Boolean(entry)", "isAny");
    },
  );
  mutation(
    "G51-S4b dead terminal filter",
    "herdr-web:terminals-null-element-filter",
    (edit) => {
      edit(
        "herdrWorkbench",
        "const allTerminals",
        "if (1 + 1 === 3) { const allTerminals",
      );
      edit(
        "herdrWorkbench",
        "return allTerminals;",
        "return allTerminals; } return terminalsQuery.data?.terminals;",
      );
    },
  );
  mutation(
    "G51-S4b dead authorization",
    "protected-routines:quiet-fail-loud-and-event-upgrade-authz",
    (edit) => {
      edit(
        "eventUpgrade",
        "if err := authorizeProtectedRoutineUpdateTx(ctx); err != nil { return err }",
        "if 1 + 1 == 3 { $& }",
      );
    },
  );
});
