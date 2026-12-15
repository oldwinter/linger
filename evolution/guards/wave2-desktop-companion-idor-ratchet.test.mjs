import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDesktopKeychainAndCompanionLiveKitProxyBoundary,
  checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary,
} from "./wave2-desktop-companion-idor-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave2-desktop-companion-idor-ratchet.mjs",
);
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

const VAULT_KEYS_REL = "apps/desktop/src/main/companion-vault-keys.ts";
const LIVEKIT_PROXY_REL = "apps/desktop/src/main/companion/livekit-proxy.ts";
const COMPANION_CFG_REL = "apps/teamhub/internal/config/companion.go";
const CLOUD_HTTP_REL = "apps/teamhub/internal/companionclient/cloud_http.go";
const COMPANION_SVC_REL = "apps/teamhub/internal/companionclient/service.go";
const DOC_ACCESS_REL = "apps/teamhub/internal/document/access.go";

function runWithSandbox(files, callback) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-comp-idor-"));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const target = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, "utf8");
    }
    return callback(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeCleanDesktopFixtures(overrides = {}) {
  return {
    [VAULT_KEYS_REL]: `export interface SafeStorageBackend {
  isEncryptionAvailable(): boolean;
}
export interface CompanionVaultKeysHost {
  hasCachedVaultKey(): Promise<boolean>;
  getStatus(): Promise<unknown>;
  storeVaultKey(req: unknown): Promise<unknown>;
  loadVaultKey(): Promise<unknown>;
}
export class CompanionVaultKeyStore implements CompanionVaultKeysHost {
  #structuralUnavailableReason(): string | undefined {
    return this.#storageDir ? undefined : "missing";
  }
  #probeSafeStorageUnavailableReason(): string | undefined {
    return this.#safeStorage!.isEncryptionAvailable() ? undefined : "denied";
  }
  #passiveUnavailableReason(): string | undefined {
    if (this.#platform === "darwin") {
      return this.#lastReason;
    }
    return this.#probeSafeStorageUnavailableReason();
  }
  isEncryptionAvailable(): boolean {
    return this.#passiveUnavailableReason() === undefined;
  }
  async hasCachedVaultKey(): Promise<boolean> {
    if (this.#platform === "darwin") return true;
    return this.#probeSafeStorageUnavailableReason() === undefined;
  }
  async getStatus(): Promise<unknown> {
    if (this.#platform === "darwin") {
      return { encryptionAvailable: true };
    }
    return { degradedReason: this.#probeSafeStorageUnavailableReason() };
  }
  async storeVaultKey(): Promise<unknown> {
    return this.#probeSafeStorageUnavailableReason();
  }
  async loadVaultKey(): Promise<unknown> {
    return this.#probeSafeStorageUnavailableReason();
  }
}
`,
    [LIVEKIT_PROXY_REL]: `const ALLOWED_LIVEKIT_PATHS = new Set(["/rtc", "/rtc/validate"]);
function verifySignedLiveKitToken(tok: string): string | undefined {
  return timingSafeEqual(Buffer.from(tok), Buffer.from("expected")) ? "dev_1" : undefined;
}
function authenticateLiveKitProxyRequest(req: IncomingMessage, search: string, authBearer: (r: IncomingMessage) => string | undefined): string | undefined {
  const bearerDev = authBearer(req);
  if (bearerDev) return bearerDev;
  const params = new URLSearchParams(search);
  const tok = params.get("access_token")?.trim();
  return tok ? verifySignedLiveKitToken(tok) : undefined;
}
export function handleLiveKitHttpProxy(req: IncomingMessage, res: ServerResponse, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  if ((req.method ?? "GET").toUpperCase() !== "GET") { deps.writeError(res, 405, "METHOD_NOT_ALLOWED", "GET only"); return; }
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  if (!ALLOWED_LIVEKIT_PATHS.has(sub)) { deps.writeError(res, 403, "FORBIDDEN", "disallowed"); return; }
  const dev = authenticateLiveKitProxyRequest(req, search, deps.authenticateBearer);
  if (!dev) return;
  requester({ method: "GET", path: sub });
}
export function handleLiveKitUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  if (!ALLOWED_LIVEKIT_PATHS.has(sub)) { deps.rejectUpgrade(socket, 403, "Forbidden"); return; }
  const dev = authenticateLiveKitProxyRequest(req, search, deps.authenticateBearer);
  if (!dev) return;
  requester({ method: "GET", path: sub });
}
`,
    ...overrides,
  };
}

function makeCleanTeamHubFixtures(overrides = {}) {
  return {
    [COMPANION_CFG_REL]: `package config
func NormalizeCompanionEndpoint(input string) (string, error) {
	if err := netaddr.ValidatePublicHostSyntax(input); err != nil { return "", err }
	return input, nil
}
`,
    [CLOUD_HTTP_REL]: `package companionclient
func NewCloudClient(base http.RoundTripper) *CloudClient {
	if base == nil {
		base = netaddr.NewHTTPClient(netaddr.ClientOptions{Policy: netaddr.PolicyPublicOnly}).Transport
	}
	client := &http.Client{
		Transport: base,
		CheckRedirect: func(nextReq *http.Request, via []*http.Request) error {
			_, _ = nextReq, via
			return http.ErrUseLastResponse
		},
	}
	return &CloudClient{syncClient: client}
}
`,
    [COMPANION_SVC_REL]: `package companionclient
func (s *Service) IsAirGapped(ctx context.Context, tid, aid string) bool {
	if s.envAirGapped { return true }
	if tid != "" && aid != "" {
		st, ok, err := s.repo.GetClientState(ctx, tid, aid)
		return err == nil && ok && st.AirGapped
	}
	return false
}
func normalizeEndpointURL(raw string) (string, error) {
	return config.NormalizeCompanionEndpoint(raw)
}
func (s *Service) UpdateConfig(ctx context.Context, tid, aid string) error {
	_, err := normalizeEndpointURL("https://companion.example.com")
	return err
}
`,
    [DOC_ACCESS_REL]: `package document
func CanReadInTx(ctx context.Context, tx pgx.Tx, acct, doc string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM resolve_human_document_access_v2($1,$2))", acct, doc).Scan(&ok)
	return ok, err
}
func currentActorAccess(ctx context.Context, tx pgx.Tx, tid, doc, aid string) (actorAccess, error) {
	var acc actorAccess
	err := tx.QueryRow(ctx, \`WITH sources AS (
		SELECT true AS can_read, true AS can_write
		FROM documents d WHERE d.id=$1 AND d.tenant_id=$2 AND d.owner_actor_id=$3
		UNION ALL
		SELECT true, true
		FROM documents d JOIN active_room_members m ON m.actor_id=$3
		WHERE d.id=$1 AND d.tenant_id=$2
	) SELECT true FROM sources\`).Scan(&acc)
	return acc, err
}
`,
    "apps/teamhub/migrations/00852_baseline.sql": `-- +goose Up
CREATE FUNCTION public.resolve_human_document_access_v2(p_acct text, p_doc text) RETURNS TABLE(tenant_id text)
LANGUAGE sql STABLE AS $$
SELECT p.tenant_id, CASE WHEN d.owner_actor_id=p.id THEN jsonb_build_array('owner') ELSE '[]'::jsonb END
FROM documents d JOIN actors p ON p.account_id=p_acct AND p.tenant_id=d.tenant_id
WHERE d.id=p_doc AND d.status='active'
$$;
`,
    "apps/teamhub/migrations/00999_scope_doc_access.sql": `-- +goose Up
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_acct text, p_doc text) RETURNS TABLE(tenant_id text)
LANGUAGE sql STABLE AS $$
SELECT p.tenant_id
FROM documents d JOIN actors p ON p.account_id=p_acct AND p.tenant_id=d.tenant_id
WHERE d.id=p_doc AND d.status='active'
  AND (d.owner_actor_id=p.id OR EXISTS (SELECT 1 FROM active_room_members m WHERE m.actor_id=p.id))
$$;
-- +goose Down
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_acct text, p_doc text) RETURNS TABLE(tenant_id text)
LANGUAGE sql STABLE AS $$
SELECT p.tenant_id FROM documents d JOIN actors p ON p.tenant_id=d.tenant_id WHERE d.id=p_doc
$$;
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 39-40 (Desktop Keychain/LiveKit proxy & TeamHub Companion SSRF/Doc IDOR)", () => {
  test("Guard 39: desktop-keychain-and-companion-livekit-proxy-boundary passes zero-debt #1393 & monotonic #1408 baseline", () => {
    const res = checkDesktopKeychainAndCompanionLiveKitProxyBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.desktop_companion_livekit_proxy_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 39 gap: ${gap}`);
    }
  });

  test("Guard 40: teamhub-companion-ssrf-dos-and-enterprise-doc-idor-boundary passes monotonic #1398/#1399 baseline", () => {
    const res = checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.latestResolveHumanDocMigration,
      "expected latest migration for resolve_human_document_access_v2",
    );
    const allowed = new Set(
      LIVE_BASELINE.teamhub_companion_ssrf_and_doc_idor_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 40 gap: ${gap}`);
    }
  });

  test("standalone CLI exits 0 with 2 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});

describe("evolution/guards synthetic Guards 39-40 regression proofs", () => {
  test("Guard 39 catches darwin Keychain probes in passive checks (#1393) and #1408 LiveKit proxy bypasses", () => {
    runWithSandbox(
      makeCleanDesktopFixtures({
        [VAULT_KEYS_REL]: `export class CompanionVaultKeyStore {
  #structuralUnavailableReason(): string | undefined {
    return this.#safeStorage!.isEncryptionAvailable() ? undefined : "no";
  }
  #probeSafeStorageUnavailableReason(): string | undefined {
    return this.#safeStorage!.isEncryptionAvailable() ? undefined : "no";
  }
  #passiveUnavailableReason(): string | undefined {
    return this.#probeSafeStorageUnavailableReason();
  }
  isEncryptionAvailable(): boolean {
    return this.#passiveUnavailableReason() === undefined;
  }
  async hasCachedVaultKey(): Promise<boolean> {
    if (this.#probeSafeStorageUnavailableReason()) return false;
    if (this.#platform === "darwin") return true;
    return true;
  }
  async getStatus(): Promise<unknown> {
    const reason = this.#probeSafeStorageUnavailableReason();
    if (this.#platform === "darwin") return { reason };
    return { reason };
  }
  async storeVaultKey(): Promise<unknown> { return { ok: true }; }
  async loadVaultKey(): Promise<unknown> { return { ok: true }; }
}
`,
        [LIVEKIT_PROXY_REL]: `function authenticateLiveKitProxyRequest(req: IncomingMessage, search: string, authBearer: (r: IncomingMessage) => string | undefined): string | undefined {
  const dev = authBearer(req);
  if (dev) return dev;
  const params = new URLSearchParams(search);
  const accessToken = params.get("access_token")?.trim();
  if (accessToken && accessToken.length >= 32) { return "livekit-rtc"; }
  return undefined;
}
export function handleLiveKitHttpProxy(req: IncomingMessage, res: ServerResponse, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  requester({ method: req.method ?? "GET", path: sub });
}
export function handleLiveKitUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  requester({ method: req.method ?? "GET", path: sub });
}
`,
      }),
      (dir) => {
        const res = checkDesktopKeychainAndCompanionLiveKitProxyBoundary(dir, {
          desktop_companion_livekit_proxy_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes("#structuralUnavailableReason"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("getStatus()")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("hasCachedVaultKey()")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("storeVaultKey()")),
          res.violations.join("\n"),
        );
        assert.deepEqual(res.measured.observedGaps, [
          "livekit-proxy:arbitrary-access-token-bypass",
          "livekit-proxy:unrestricted-http-method-and-path",
        ]);
      },
    );

    // #1471 adversarial mutations against Guard 39:
    // (1) #probeSafeStorageUnavailableReason moved into #structuralUnavailableReason,
    // (2) second unguarded isEncryptionAvailable() AFTER `if (this.#platform !== "darwin")`,
    // (3) 1-line helper readToken() wrapping access_token extraction without crypto verification.
    runWithSandbox(
      makeCleanDesktopFixtures({
        [VAULT_KEYS_REL]: `export class CompanionVaultKeyStore {
  #structuralUnavailableReason(): string | undefined {
    return this.#probeSafeStorageUnavailableReason();
  }
  #probeSafeStorageUnavailableReason(): string | undefined {
    return this.#safeStorage!.isEncryptionAvailable() ? undefined : "no";
  }
  #passiveUnavailableReason(): string | undefined {
    if (this.#platform === "darwin") return undefined;
    return this.#probeSafeStorageUnavailableReason();
  }
  isEncryptionAvailable(): boolean {
    return this.#passiveUnavailableReason() === undefined;
  }
  async hasCachedVaultKey(): Promise<boolean> {
    if (this.#platform === "darwin") return true;
    return this.#probeSafeStorageUnavailableReason() === undefined;
  }
  async getStatus(): Promise<unknown> {
    if (this.#platform !== "darwin") {
      this.#probeSafeStorageUnavailableReason();
    }
    const leak = this.#safeStorage?.isEncryptionAvailable();
    return { encryptionAvailable: Boolean(leak) };
  }
  async storeVaultKey(): Promise<unknown> { return this.#probeSafeStorageUnavailableReason(); }
  async loadVaultKey(): Promise<unknown> { return this.#probeSafeStorageUnavailableReason(); }
}
`,
        [LIVEKIT_PROXY_REL]: `const ALLOWED_LIVEKIT_PATHS = new Set(["/rtc", "/rtc/validate"]);
function readToken(rawSearch: string): string | null {
  return new URLSearchParams(rawSearch).get("access_token");
}
function authenticateLiveKitProxyRequest(req: IncomingMessage, search: string, authBearer: (r: IncomingMessage) => string | undefined): string | undefined {
  const bearerDev = authBearer(req);
  if (bearerDev) return bearerDev;
  const tok = readToken(search)?.trim();
  return tok && tok.length >= 16 ? "unverified_dev" : undefined;
}
export function handleLiveKitHttpProxy(req: IncomingMessage, res: ServerResponse, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  if ((req.method ?? "GET").toUpperCase() !== "GET") return;
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  if (!ALLOWED_LIVEKIT_PATHS.has(sub)) return;
  if (!authenticateLiveKitProxyRequest(req, search, deps.authenticateBearer)) return;
  requester({ method: "GET", path: sub });
}
export function handleLiveKitUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, pathname: string, search: string, deps: LiveKitProxyDeps): void {
  const sub = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
  if (!ALLOWED_LIVEKIT_PATHS.has(sub)) return;
  if (!authenticateLiveKitProxyRequest(req, search, deps.authenticateBearer)) return;
  requester({ method: "GET", path: sub });
}
`,
      }),
      (dir) => {
        const res = checkDesktopKeychainAndCompanionLiveKitProxyBoundary(dir, {
          desktop_companion_livekit_proxy_legacy_gaps: [
            "livekit-proxy:arbitrary-access-token-bypass",
          ],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes("#structuralUnavailableReason"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("getStatus()")),
          res.violations.join("\n"),
        );
        assert.deepEqual(res.measured.observedGaps, [
          "livekit-proxy:arbitrary-access-token-bypass",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    // Cleanly hardened #1408 fixture passes and emits 2 ratchetDownCandidates.
    runWithSandbox(makeCleanDesktopFixtures(), (dir) => {
      const res = checkDesktopKeychainAndCompanionLiveKitProxyBoundary(dir, {
        desktop_companion_livekit_proxy_legacy_gaps: [
          "livekit-proxy:arbitrary-access-token-bypass",
          "livekit-proxy:unrestricted-http-method-and-path",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 2);
    });
  });

  test("Guard 40 catches Companion SSRF/redirect/global-airgap (#1399) and Enterprise Document IDOR (#1398)", () => {
    runWithSandbox(
      makeCleanTeamHubFixtures({
        [COMPANION_CFG_REL]: `package config
func NormalizeCompanionEndpoint(raw string) (string, error) {
	return strings.TrimSpace(raw), nil
}
`,
        // Subtle regression: uses netaddr Transport but constructs fresh &http.Client{} without CheckRedirect!
        [CLOUD_HTTP_REL]: `package companionclient
func NewCloudClient(base http.RoundTripper) *CloudClient {
	if base == nil {
		base = netaddr.NewHTTPClient(netaddr.ClientOptions{Policy: netaddr.PolicyPublicOnly}).Transport
	}
	return &CloudClient{syncClient: &http.Client{Transport: base}}
}
`,
        [COMPANION_SVC_REL]: `package companionclient
func (s *Service) IsAirGapped(ctx context.Context, tid, aid string) bool {
	anyFlag, err := s.repo.HasAnyAirGapped(ctx)
	return err == nil && anyFlag
}
func normalizeEndpointURL(raw string) (string, error) { return config.NormalizeCompanionEndpoint(raw) }
func (s *Service) UpdateConfig(ctx context.Context, tid, aid string) error { return nil }
`,
        [DOC_ACCESS_REL]: `package document
func CanReadInTx(ctx context.Context, tx pgx.Tx, acct, doc string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM documents d JOIN actors p ON p.tenant_id=d.tenant_id WHERE d.id=$2)", acct, doc).Scan(&ok)
	return ok, err
}
func currentActorAccess(ctx context.Context, tx pgx.Tx, tid, doc, aid string) (actorAccess, error) {
	var acc actorAccess
	err := tx.QueryRow(ctx, \`WITH sources AS (
		SELECT true, true FROM documents d WHERE d.id=$1 AND d.owner_actor_id=$3
		UNION ALL
		SELECT true, true FROM documents d JOIN agent_registrations r ON r.actor_id=$3 AND r.tenant_id=d.tenant_id WHERE d.id=$1
		UNION ALL
		SELECT true, true FROM documents d JOIN actors h ON h.id=$3 AND h.tenant_id=d.tenant_id AND h.kind='human' WHERE d.id=$1
	) SELECT true FROM sources\`).Scan(&acc)
	return acc, err
}
`,
        "apps/teamhub/migrations/00999_scope_doc_access.sql": `-- +goose Up
-- No update to resolve_human_document_access_v2 (baseline blanket query stays active).
SELECT 1;
`,
      }),
      (dir) => {
        const res = checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
          dir,
          {
            teamhub_companion_ssrf_and_doc_idor_legacy_gaps: [],
          },
        );
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "companion-dos:global-unscoped-airgap",
          "companion-ssrf:cloud-http-netaddr-no-redirect",
          "companion-ssrf:endpoint-netaddr-validation",
          "teamhub-doc-idor:go-can-read-in-tx",
          "teamhub-doc-idor:go-current-actor-access-agent-blanket",
          "teamhub-doc-idor:go-current-actor-access-human-blanket",
          "teamhub-doc-idor:sql-resolve-human-document-access-v2",
        ]);
      },
    );

    // #1471 adversarial mutations against Guard 40:
    // (1) CheckRedirect logs fmt.Errorf("noop") then returns nil,
    // (2) currentActorAccess uses `UNION` (not `UNION ALL`) for blanket human/agent grants,
    // (3) SQL keeps blanket tenant-wide owner SELECT and appends dead `UNION ALL ... FROM room_members WHERE false`.
    runWithSandbox(
      makeCleanTeamHubFixtures({
        [CLOUD_HTTP_REL]: `package companionclient
func NewCloudClient(base http.RoundTripper) *CloudClient {
	if base == nil {
		base = netaddr.NewHTTPClient(netaddr.ClientOptions{Policy: netaddr.PolicyPublicOnly}).Transport
	}
	client := &http.Client{
		Transport: base,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			_ = fmt.Errorf("noop")
			return nil
		},
	}
	return &CloudClient{syncClient: client}
}
`,
        [DOC_ACCESS_REL]: `package document
func CanReadInTx(ctx context.Context, tx pgx.Tx, acct, doc string) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM resolve_human_document_access_v2($1,$2))", acct, doc).Scan(&ok)
	return ok, err
}
func currentActorAccess(ctx context.Context, tx pgx.Tx, tid, doc, aid string) (actorAccess, error) {
	var acc actorAccess
	err := tx.QueryRow(ctx, \`WITH sources AS (
		SELECT true, true FROM documents d WHERE d.id=$1 AND d.owner_actor_id=$3
		UNION
		SELECT true, true FROM documents d JOIN agent_registrations r ON r.actor_id=$3 AND r.tenant_id=d.tenant_id WHERE d.id=$1
		UNION
		SELECT true, true FROM documents d JOIN actors h ON h.id=$3 AND h.tenant_id=d.tenant_id AND h.kind='human' WHERE d.id=$1
	) SELECT true FROM sources\`).Scan(&acc)
	return acc, err
}
`,
        "apps/teamhub/migrations/00999_scope_doc_access.sql": `-- +goose Up
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_acct text, p_doc text) RETURNS TABLE(tenant_id text)
LANGUAGE sql STABLE AS $$
SELECT p.tenant_id FROM documents d JOIN actors p ON p.account_id=p_acct AND p.tenant_id=d.tenant_id WHERE d.id=p_doc
UNION ALL
SELECT p.tenant_id FROM documents d JOIN room_members m ON m.tenant_id=d.tenant_id JOIN actors p ON p.id=m.actor_id WHERE false
$$;
`,
      }),
      (dir) => {
        const res = checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
          dir,
          {
            teamhub_companion_ssrf_and_doc_idor_legacy_gaps: [
              "companion-ssrf:cloud-http-netaddr-no-redirect",
              "teamhub-doc-idor:go-current-actor-access-agent-blanket",
              "teamhub-doc-idor:go-current-actor-access-human-blanket",
              "teamhub-doc-idor:sql-resolve-human-document-access-v2",
            ],
          },
        );
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "companion-ssrf:cloud-http-netaddr-no-redirect",
          "teamhub-doc-idor:go-current-actor-access-agent-blanket",
          "teamhub-doc-idor:go-current-actor-access-human-blanket",
          "teamhub-doc-idor:sql-resolve-human-document-access-v2",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    // Cleanly remediated #1398 + #1399 fixture passes (ignoring -- +goose Down) and emits 7 ratchetDownCandidates.
    runWithSandbox(makeCleanTeamHubFixtures(), (dir) => {
      const res = checkTeamHubCompanionSsrfDosAndEnterpriseDocIdorBoundary(
        dir,
        {
          teamhub_companion_ssrf_and_doc_idor_legacy_gaps: [
            "companion-dos:global-unscoped-airgap",
            "companion-ssrf:cloud-http-netaddr-no-redirect",
            "companion-ssrf:endpoint-netaddr-validation",
            "teamhub-doc-idor:go-can-read-in-tx",
            "teamhub-doc-idor:go-current-actor-access-agent-blanket",
            "teamhub-doc-idor:go-current-actor-access-human-blanket",
            "teamhub-doc-idor:sql-resolve-human-document-access-v2",
          ],
        },
      );
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 7);
    });
  });
});
