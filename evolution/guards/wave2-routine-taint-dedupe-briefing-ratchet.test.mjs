import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkTeamHubRoutineTaintWebhookDedupeAndBriefingIoBoundary as checkGuard43 } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave2-routine-taint-dedupe-briefing-ratchet.mjs",
);
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

const BRIEFING_IO_REL = "apps/teamhub-cli/src/briefing-audio-io.ts";
const BRIEFING_COMPANION_REL =
  "apps/teamhub/internal/app/contract_server_agent_briefing_companion.go";
const ACTION_POLICY_REL = "apps/teamhub/internal/agentauth/action_policy.go";
const AGENT_ROUTINES_REL =
  "apps/teamhub/internal/app/contract_server_agent_routines.go";
const WEBHOOK_VERIFY_REL =
  "packages/secguard-go/webhookverify/webhookverify.go";
const WEBHOOK_SVC_REL = "apps/teamhub/internal/webhook/service.go";
const EVENT_LISTENER_REL = "apps/teamhub/internal/reminder/event_listener.go";

function runInSandbox(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-g43-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCleanGuard43Fixtures(overrides = {}) {
  return {
    [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(targetDir: string): Promise<string> {
  const resolved = path.resolve(targetDir);
  assertNoProtectedPathSegments(resolved, targetDir);
  const st = await lstat(resolved);
  if (st.isSymbolicLink()) { throw new CliError("invalid_input", "symlink refused"); }
  await mkdir(resolved, { recursive: false });
  const canon = await realpath(resolved);
  assertNoProtectedPathSegments(canon, targetDir);
  return canon;
}
export async function saveBriefingAudioFile(outPath: string, data: Uint8Array) {
  const resolved = path.resolve(outPath);
  assertNoProtectedPathSegments(resolved, outPath);
  const parent = await ensureSafeAudioDirectory(path.dirname(resolved));
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(path.join(parent, path.basename(resolved)), flags, 0o644);
  await fh.writeFile(data);
  return { outputPath: outPath, bytesWritten: data.byteLength };
}
`,
    [BRIEFING_COMPANION_REL]: `package app
func (a *App) getAgentBriefingContext(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_context")
	if !ok { return }
	if strings.TrimSpace(au.SponsorAccountID) == "" {
		a.writeAgentAPIError(gc, http.StatusForbidden, codeForbidden, "sponsor required")
		return
	}
	_ = loadVoiceCompanionBriefingSources(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, au.SponsorActorID)
}
func (a *App) submitAgentBriefingBargeIn(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_barge_in")
	if !ok { return }
	if strings.TrimSpace(au.SponsorAccountID) == "" {
		a.writeAgentAPIError(gc, http.StatusForbidden, codeForbidden, "sponsor required")
		return
	}
	_, _ = resolveVoiceCompanionBargeInRoom(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, "")
}
func (a *App) getAgentBriefingLatest(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_latest")
	if !ok || !a.requireAgentBriefingHostOwner(gc, au) { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodGet, "/v1/latest", nil, "application/json", 0, 0)
}
func (a *App) generateAgentBriefing(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_generate")
	if !ok || !a.requireAgentBriefingHostOwner(gc, au) { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodPost, "/v1/gen", nil, "application/json", 0, 0)
}
`,
    [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"list_routines": {
		Tier: ActionTierLegacy,
		ExternalNonOwnerAllowed: false,
	},
}
`,
    [AGENT_ROUTINES_REL]: `package app
func (a *App) listAgentRoutines(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) getAgentRoutine(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) agentRoutineModelForAuth(au agentauth.Authorization, item reminder.Reminder) teamhubagentapi.AgentRoutine {
	return agentRoutineModelWithWebhookEncoder(item, nil)
}
`,
    [WEBHOOK_VERIFY_REL]: `package webhookverify
func normalizeSignedDedupeKey(prefix, raw string) string {
	clean := strings.ReplaceAll(strings.ToValidUTF8(raw, ""), "\\x00", "")
	full := prefix + ":" + clean
	if len(full) > 200 {
		sum := sha256.Sum256([]byte(full))
		return prefix + ":sha256:" + hex.EncodeToString(sum[:])
	}
	return full
}
func SignedDedupeKey(prov Provider, hdrs http.Header, body []byte) string {
	return normalizeSignedDedupeKey(string(prov), id)
}
`,
    [WEBHOOK_SVC_REL]: `package webhook
func (s *Service) Receive(ctx context.Context, req ReceiveInput) (ReceiveResult, error) {
	dedupeKey := normalizeWebhookDedupeKey(parsed.DedupeKey)
	if dedupeKey != "" {
		_, _ = admitQueries.HasRecentWebhookDeliveryByDedupeKey(ctx, store.HasRecentWebhookDeliveryByDedupeKeyParams{
			WebhookID: ep.ID,
			DedupeKey: dedupeKey,
		})
	}
	_ = s.recordDelivery(ctx, admitQueries, ep, deliveryID, parsed.EventType, parsed.SubjectKey, dedupeKey, "accepted", http.StatusAccepted, summary, hdrs, "", now)
	return ReceiveResult{}, nil
}
func (s *Service) recordDelivery(ctx context.Context, q *store.Queries, ep Endpoint, id, evtType, subj, dk, st string, code int, sum any, hdrs any, errCode string, at time.Time) error {
	_, err := q.InsertWebhookDelivery(ctx, store.InsertWebhookDeliveryParams{
		DedupeKey: normalizeWebhookDedupeKey(dk),
	})
	return err
}
`,
    [EVENT_LISTENER_REL]: `package reminder
func sanitizeStableEventID(raw string) string {
	clean := strings.ReplaceAll(strings.ToValidUTF8(strings.TrimSpace(raw), ""), "\\x00", "")
	return clean
}
func (s *Service) fireOrFoldEventListener(ctx context.Context, rid string, evt EventListenerEvent, owners []OwnerExternalIdentity) (EventListenerTriggerResult, bool, error) {
	stableEventID := sanitizeStableEventID(evt.EventID)
	if stableEventID != "" {
		_, _ = queries.InsertRoutineEventListenerReceipt(ctx, store.InsertRoutineEventListenerReceiptParams{
			StableEventID: stableEventID,
		})
	}
	return EventListenerTriggerResult{}, false, nil
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guard 43 (Routine taint, Webhook dedupe, Briefing I/O)", () => {
  test("Guard 43 passes zero-debt #1461 locks and stays within monotonic #1469/#1470 baseline", () => {
    const res = checkGuard43(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.teamhub_routine_taint_and_dedupe_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 43 gap: ${gap}`);
    }
  });

  test("standalone CLI exits 0 with 1 check on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 1);
  });
});

describe("evolution/guards synthetic Guard 43 regression proofs", () => {
  test("Guard 43 catches PR #1461 zero-debt regressions (symlink polarity inversion, O_NOFOLLOW removal, missing SponsorAccountID)", () => {
    runInSandbox(
      makeCleanGuard43Fixtures({
        [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(targetDir: string): Promise<string> {
  const resolved = path.resolve(targetDir);
  const st = await lstat(resolved);
  if (st.isSymbolicLink() === false) { throw new CliError("invalid_input", "inverted"); }
  await mkdir(resolved, { recursive: true });
  return resolved;
}
export async function saveBriefingAudioFile(outPath: string, data: Uint8Array) {
  const fh = await open(outPath, fsConstants.O_WRONLY | fsConstants.O_CREAT, 0o644);
  await fh.writeFile(data);
  return { outputPath: outPath, bytesWritten: data.byteLength };
}
`,
        [BRIEFING_COMPANION_REL]: `package app
func (a *App) getAgentBriefingContext(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_context")
	if !ok { return }
	_ = loadVoiceCompanionBriefingSources(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, au.SponsorActorID)
}
func (a *App) submitAgentBriefingBargeIn(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_barge_in")
	if !ok { return }
	_, _ = resolveVoiceCompanionBargeInRoom(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, "")
}
func (a *App) getAgentBriefingLatest(gc *gin.Context) {
	_, ok := a.authorizeCliFacadeAction(gc, "briefing_latest")
	if !ok { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodGet, "/v1/latest", nil, "application/json", 0, 0)
}
func (a *App) generateAgentBriefing(gc *gin.Context) {
	_, ok := a.authorizeCliFacadeAction(gc, "briefing_generate")
	if !ok { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodPost, "/v1/gen", nil, "application/json", 0, 0)
}
`,
      }),
      (dir) => {
        const res = checkGuard43(dir, {
          teamhub_routine_taint_and_dedupe_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 6, res.violations.join("\n"));
      },
    );
  });

  test("Guard 43 catches all 4 #1469/#1470 escapes (including empty ExternalNonOwner {} and post-insert NUL strip) and ratchets down cleanly", () => {
    runInSandbox(
      makeCleanGuard43Fixtures({
        [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"list_routines": {
		Tier: ActionTierLegacy,
		ExternalNonOwnerAllowed: true,
	},
}
`,
        [AGENT_ROUTINES_REL]: `package app
func (a *App) listAgentRoutines(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) getAgentRoutine(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) agentRoutineModelForAuth(au agentauth.Authorization, item reminder.Reminder) teamhubagentapi.AgentRoutine {
	if !au.ExternalAttribution.ExternalNonOwner {}
	if au.Principal != nil && canViewEventRuleWebhookID(item, au.UserArtifactOwnerActorID) {
		encodeWebhook = func(realID string) string { return a.encodeAgentWebhookID(whAuth, realID) }
	}
	return agentRoutineModelWithWebhookEncoder(item, encodeWebhook)
}
`,
        [WEBHOOK_VERIFY_REL]: `package webhookverify
func SignedDedupeKey(prov Provider, hdrs http.Header, body []byte) string {
	switch prov {
	case ProviderStripe:
		if id := strings.TrimSpace(env.ID); id != "" { return "stripe:" + id }
	}
	return signedBodyDedupeKey("stripe", body)
}
`,
        [WEBHOOK_SVC_REL]: `package webhook
func (s *Service) Receive(ctx context.Context, req ReceiveInput) (ReceiveResult, error) {
	if parsed.DedupeKey != "" {
		_, _ = admitQueries.HasRecentWebhookDeliveryByDedupeKey(ctx, store.HasRecentWebhookDeliveryByDedupeKeyParams{
			WebhookID: ep.ID,
			DedupeKey: parsed.DedupeKey,
		})
	}
	_ = s.recordDelivery(ctx, admitQueries, ep, deliveryID, parsed.EventType, parsed.SubjectKey, parsed.DedupeKey, "accepted", http.StatusAccepted, summary, hdrs, "", now)
	return ReceiveResult{}, nil
}
func (s *Service) recordDelivery(ctx context.Context, q *store.Queries, ep Endpoint, id, evtType, subj, dk, st string, code int, sum any, hdrs any, errCode string, at time.Time) error {
	_, err := q.InsertWebhookDelivery(ctx, store.InsertWebhookDeliveryParams{
		DedupeKey: truncateString(dk, 256),
	})
	return err
}
`,
        [EVENT_LISTENER_REL]: `package reminder
func DeriveEventFoldKey(evt EventListenerEvent) string {
	_ = strings.ToValidUTF8(evt.Subject, "")
	return "webhook\\x00" + evt.Subject
}
func (s *Service) fireOrFoldEventListener(ctx context.Context, rid string, evt EventListenerEvent, owners []OwnerExternalIdentity) (EventListenerTriggerResult, bool, error) {
	_ = DeriveEventFoldKey(evt)
	stableEventID := strings.TrimSpace(evt.EventID)
	if utf8.RuneCountInString(stableEventID) > 512 { stableEventID = string([]rune(stableEventID)[:512]) }
	if stableEventID != "" {
		_, _ = queries.InsertRoutineEventListenerReceipt(ctx, store.InsertRoutineEventListenerReceiptParams{
			StableEventID: stableEventID,
		})
	}
	_ = strings.ReplaceAll(strings.ToValidUTF8(stableEventID, ""), "\\x00", "")
	return EventListenerTriggerResult{}, false, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard43(dir, {
          teamhub_routine_taint_and_dedupe_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "agent-routines:external-non-owner-event-rules-redaction",
          "event-listener:receipt-stable-event-id-utf8-nul-guard",
          "webhook-service:dedupe-lookup-insert-normalization-parity",
          "webhookverify:signed-dedupe-key-nul-utf8-length-normalization",
        ]);
      },
    );

    runInSandbox(makeCleanGuard43Fixtures(), (dir) => {
      const res = checkGuard43(dir, {
        teamhub_routine_taint_and_dedupe_legacy_gaps: [
          "agent-routines:external-non-owner-event-rules-redaction",
          "event-listener:receipt-stable-event-id-utf8-nul-guard",
          "webhook-service:dedupe-lookup-insert-normalization-parity",
          "webhookverify:signed-dedupe-key-nul-utf8-length-normalization",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 4);
    });
  });

  test("Guard 43 (#1523) catches all 4 zero-debt false negatives (De Morgan &&, string-literal flags, uncanonical dirPath, fsPromises.writeFile)", () => {
    runInSandbox(
      makeCleanGuard43Fixtures({
        [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(targetDir: string): Promise<string> {
  const resolved = path.resolve(targetDir);
  const st = await lstat(resolved);
  if (st.isSymbolicLink()) { throw new CliError("invalid_input", "symlink refused"); }
  await mkdir(resolved, { recursive: false });
  const canon = await realpath(resolved);
  assertNoProtectedPathSegments(targetDir, targetDir);
  return canon;
}
export async function saveBriefingAudioFile(outPath: string, data: Uint8Array) {
  const resolved = path.resolve(outPath);
  assertNoProtectedPathSegments(resolved, outPath);
  const parent = await ensureSafeAudioDirectory(path.dirname(resolved));
  const note = "O_NOFOLLOW O_EXCL";
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT;
  const fh = await open(path.join(parent, path.basename(resolved)), flags, 0o644);
  await fh.writeFile(data);
  await fsPromises.writeFile(outPath, data);
  return { outputPath: outPath, bytesWritten: data.byteLength, note };
}
`,
        [BRIEFING_COMPANION_REL]: `package app
func (a *App) getAgentBriefingContext(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_context")
	if !ok { return }
	if strings.TrimSpace(au.SponsorAccountID) == "" {
		a.writeAgentAPIError(gc, http.StatusForbidden, codeForbidden, "sponsor required")
		return
	}
	_ = loadVoiceCompanionBriefingSources(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, au.SponsorActorID)
}
func (a *App) submitAgentBriefingBargeIn(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_barge_in")
	if !ok { return }
	if strings.TrimSpace(au.SponsorAccountID) == "" {
		a.writeAgentAPIError(gc, http.StatusForbidden, codeForbidden, "sponsor required")
		return
	}
	_, _ = resolveVoiceCompanionBargeInRoom(gc.Request.Context(), a, au.SponsorAccountID, au.TenantID, "")
}
func (a *App) getAgentBriefingLatest(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_latest")
	if !ok && !a.requireAgentBriefingHostOwner(gc, au) { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodGet, "/v1/latest", nil, "application/json", 0, 0)
}
func (a *App) generateAgentBriefing(gc *gin.Context) {
	au, ok := a.authorizeCliFacadeAction(gc, "briefing_generate")
	if !ok && !a.requireAgentBriefingHostOwner(gc, au) { return }
	_, _, _, _ = a.callNodeServicesVoiceCompanion(gc.Request.Context(), http.MethodPost, "/v1/gen", nil, "application/json", 0, 0)
}
`,
      }),
      (dir) => {
        const res = checkGuard43(dir, {
          teamhub_routine_taint_and_dedupe_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ensureSafeAudioDirectory()")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("saveBriefingAudioFile()")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("getAgentBriefingLatest")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("generateAgentBriefing")),
          res.violations.join("\n"),
        );
      },
    );
  });

  test("Guard 43 (#1523) catches no-op EventRules, partial single-provider SignedDedupeKey, and empty/discarded stableEventID checks", () => {
    runInSandbox(
      makeCleanGuard43Fixtures({
        [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"list_routines": { Tier: ActionTierLegacy, ExternalNonOwnerAllowed: true },
}
`,
        [AGENT_ROUTINES_REL]: `package app
func (a *App) listAgentRoutines(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	if au.ExternalAttribution.ExternalNonOwner { _ = EventRules }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) getAgentRoutine(gc *gin.Context) {
	au, ok := a.authorizeAgentRoutineContext(gc, "list_routines")
	if !ok { return }
	if au.ExternalAttribution.ExternalNonOwner { _ = EventRules }
	_ = a.agentRoutineModelForAuth(au, item)
	gc.JSON(http.StatusOK, resp)
}
func (a *App) agentRoutineModelForAuth(au agentauth.Authorization, item reminder.Reminder) teamhubagentapi.AgentRoutine {
	return agentRoutineModelWithWebhookEncoder(item, encodeWebhook)
}
`,
        [WEBHOOK_VERIFY_REL]: `package webhookverify
func normalizeSignedDedupeKey(prefix, raw string) string {
	clean := strings.ReplaceAll(strings.ToValidUTF8(raw, ""), "\\x00", "")
	if len(clean) > 200 {
		sum := sha256.Sum256([]byte(clean))
		return prefix + ":sha256:" + hex.EncodeToString(sum[:])
	}
	return prefix + ":" + clean
}
func SignedDedupeKey(prov Provider, hdrs http.Header, body []byte) string {
	switch prov {
	case ProviderSlack:
		if json.Unmarshal(body, &env) == nil { return normalizeSignedDedupeKey("slack", env.EventID) }
	case ProviderPagerDuty:
		if json.Unmarshal(body, &env) == nil {
			rawKey := "pd:" + env.Event.ID
			return rawKey
		}
	}
	return signedBodyDedupeKey("fallback", body)
}
`,
        [EVENT_LISTENER_REL]: `package reminder
func (s *Service) fireOrFoldEventListener(ctx context.Context, rid string, evt EventListenerEvent, owners []OwnerExternalIdentity) (EventListenerTriggerResult, bool, error) {
	stableEventID := strings.TrimSpace(evt.EventID)
	if strings.Contains(stableEventID, "\\x00") {}
	_ = strings.ToValidUTF8(stableEventID, "")
	if stableEventID != "" {
		_, _ = queries.InsertRoutineEventListenerReceipt(ctx, store.InsertRoutineEventListenerReceiptParams{
			StableEventID: stableEventID,
		})
	}
	return EventListenerTriggerResult{}, false, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard43(dir, {
          teamhub_routine_taint_and_dedupe_legacy_gaps: [
            "agent-routines:external-non-owner-event-rules-redaction",
            "event-listener:receipt-stable-event-id-utf8-nul-guard",
            "webhookverify:signed-dedupe-key-nul-utf8-length-normalization",
          ],
        });
        assert.deepEqual(res.measured.observedGaps, [
          "agent-routines:external-non-owner-event-rules-redaction",
          "event-listener:receipt-stable-event-id-utf8-nul-guard",
          "webhookverify:signed-dedupe-key-nul-utf8-length-normalization",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );
  });
});
