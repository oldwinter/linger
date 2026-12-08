package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestComputeAndVerifyCliActionDigestCanonicalAcrossJSONKeyOrder(t *testing.T) {
	t.Parallel()

	reqA := CliActionConfirmationRequest{
		ActionCode:           "privacy_router.update_glossary",
		Domain:               "privacy-router",
		ComputerID:           "comp_1",
		HostOwnerRequired:    true,
		ExpectedStateVersion: "rev_42",
		SponsorActorID:       "actor_sponsor_1",
		SponsorAccountID:     "acct_owner_1",
		Params:               json.RawMessage(`{"z": 1, "a": {"y": true, "x": "ok"}}`),
	}
	reqB := reqA
	reqB.Params = json.RawMessage(`{"a":{"x":"ok","y":true},"z":1}`)

	digestA, err := ComputeCliActionDigest(reqA)
	if err != nil {
		t.Fatalf("ComputeCliActionDigest(reqA) failed: %v", err)
	}
	digestB, err := ComputeCliActionDigest(reqB)
	if err != nil {
		t.Fatalf("ComputeCliActionDigest(reqB) failed: %v", err)
	}
	if len(digestA) != 64 {
		t.Fatalf("digest length=%d want 64 (%q)", len(digestA), digestA)
	}
	if digestA != digestB {
		t.Fatalf("canonical digest mismatch across key orders: %q vs %q", digestA, digestB)
	}

	reqA.ActionDigest = digestA
	if !VerifyCliActionDigest(reqA) {
		t.Fatal("VerifyCliActionDigest returned false for valid request")
	}

	// Tampering with any security-relevant field must fail constant-time digest verification.
	tamperedCases := map[string]func(*CliActionConfirmationRequest){
		"action_code":            func(r *CliActionConfirmationRequest) { r.ActionCode = "privacy_router.delete_glossary" },
		"domain":                 func(r *CliActionConfirmationRequest) { r.Domain = "other" },
		"computer_id":            func(r *CliActionConfirmationRequest) { r.ComputerID = "comp_2" },
		"host_owner_required":    func(r *CliActionConfirmationRequest) { r.HostOwnerRequired = false },
		"expected_state_version": func(r *CliActionConfirmationRequest) { r.ExpectedStateVersion = "rev_43" },
		"sponsor_actor_id":       func(r *CliActionConfirmationRequest) { r.SponsorActorID = "actor_other" },
		"sponsor_account_id":     func(r *CliActionConfirmationRequest) { r.SponsorAccountID = "acct_other" },
		"params":                 func(r *CliActionConfirmationRequest) { r.Params = json.RawMessage(`{"z": 2}`) },
		"digest_bit_flip":        func(r *CliActionConfirmationRequest) { r.ActionDigest = strings.Repeat("0", 64) },
	}
	for name, mutate := range tamperedCases {
		t.Run(name, func(t *testing.T) {
			tampered := reqA
			mutate(&tampered)
			if VerifyCliActionDigest(tampered) {
				t.Fatalf("tampered %s unexpectedly passed VerifyCliActionDigest", name)
			}
		})
	}
}

func TestCliActionConfirmationDraftValidationAndSanitization(t *testing.T) {
	t.Parallel()

	baseReq := CliActionConfirmationRequest{
		ActionCode:       "host.rotate_key",
		Domain:           "host-security",
		ComputerID:       "comp_1",
		SponsorActorID:   "actor_sponsor_1",
		SponsorAccountID: "acct_1",
		Params:           json.RawMessage(`{"mode":"strict"}`),
	}
	digest, err := ComputeCliActionDigest(baseReq)
	if err != nil {
		t.Fatalf("ComputeCliActionDigest: %v", err)
	}
	baseReq.ActionDigest = digest

	validCmd := DecisionCommand{
		DeciderActorID: "actor_sponsor_1",
		CliActionConfirmation: &CliActionConfirmationDecision{
			Request: baseReq,
			View: CliActionConfirmationView{
				ActionCode:     "host.rotate_key",
				Domain:         "host-security",
				RiskLevel:      "critical",
				AgentRationale: "Rotate\u202e\nkey\tnow " + strings.Repeat("a", 300),
				TargetSummary:  "Target /Users/alice/Library/Application Support/LingerX/keys.json on Mac",
				FrozenDiff: []CliActionDiffItem{
					{Field: "path\u2066", Before: "/Users/alice/old.key", After: "/home/alice/new.key"},
				},
				CanRemember: false,
			},
		},
	}

	draft, err := validCmd.draft()
	if err != nil {
		t.Fatalf("valid cli_action_confirmation draft failed: %v", err)
	}
	if draft.kind != DecisionKindCliActionConfirmation {
		t.Fatalf("draft.kind=%q want %q", draft.kind, DecisionKindCliActionConfirmation)
	}
	if draft.lifetime != 10*time.Minute {
		t.Fatalf("draft.lifetime=%v want %v", draft.lifetime, 10*time.Minute)
	}
	if !decisionRuns(draft.kind) {
		t.Fatal("decisionRuns(DecisionKindCliActionConfirmation) must be true")
	}
	view := draft.view.(CliActionConfirmationView)
	if view.CanRemember {
		t.Fatal("view.CanRemember must always be false")
	}
	if view.ActionDigest != digest {
		t.Fatalf("view.ActionDigest=%q want %q", view.ActionDigest, digest)
	}
	if strings.ContainsRune(view.AgentRationale, '\u202e') || strings.ContainsAny(view.AgentRationale, "\n\r\t") {
		t.Fatalf("rationale retained control/bidi chars: %q", view.AgentRationale)
	}
	if utf8.RuneCountInString(view.AgentRationale) > maxCliActionRationaleRunes {
		t.Fatalf("rationale exceeded %d runes: %d", maxCliActionRationaleRunes, utf8.RuneCountInString(view.AgentRationale))
	}
	if strings.Contains(view.TargetSummary, "/Users/alice") {
		t.Fatalf("target summary leaked host path: %q", view.TargetSummary)
	}
	if len(view.FrozenDiff) != 1 || strings.Contains(view.FrozenDiff[0].Before, "/Users/alice") || strings.Contains(view.FrozenDiff[0].After, "/home/alice") {
		t.Fatalf("frozen diff leaked host path: %+v", view.FrozenDiff)
	}

	// Hard-reject invalid variants.
	badCases := map[string]func(*CliActionConfirmationDecision){
		"can_remember_true": func(d *CliActionConfirmationDecision) { d.View.CanRemember = true },
		"bad_risk_level":    func(d *CliActionConfirmationDecision) { d.View.RiskLevel = "low" },
		"bad_action_code":   func(d *CliActionConfirmationDecision) { d.Request.ActionCode = "INVALID"; d.Request.ActionDigest = "" },
		"bad_domain":        func(d *CliActionConfirmationDecision) { d.Request.Domain = "Bad Domain"; d.Request.ActionDigest = "" },
		"missing_sponsor":   func(d *CliActionConfirmationDecision) { d.Request.SponsorActorID = ""; d.Request.ActionDigest = "" },
		"host_owner_no_acc": func(d *CliActionConfirmationDecision) {
			d.Request.HostOwnerRequired = true
			d.Request.SponsorAccountID = ""
			d.Request.ActionDigest = ""
		},
		"non_object_params": func(d *CliActionConfirmationDecision) {
			d.Request.Params = json.RawMessage(`["array"]`)
			d.Request.ActionDigest = ""
		},
		"oversized_params": func(d *CliActionConfirmationDecision) {
			d.Request.Params = json.RawMessage(`{"k":"` + strings.Repeat("x", maxCliActionParamsBytes+10) + `"}`)
			d.Request.ActionDigest = ""
		},
		"mismatched_digest": func(d *CliActionConfirmationDecision) { d.Request.ActionDigest = strings.Repeat("a", 64) },
		"mismatched_view_code": func(d *CliActionConfirmationDecision) {
			d.View.ActionCode = "other.action"
		},
	}
	for name, mutate := range badCases {
		t.Run(name, func(t *testing.T) {
			copyDec := *validCmd.CliActionConfirmation
			mutate(&copyDec)
			if _, err := (DecisionCommand{DeciderActorID: "actor_sponsor_1", CliActionConfirmation: &copyDec}).draft(); !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: err=%v, want ErrInvalid", name, err)
			}
		})
	}
}

func TestNormalizeDecisionAnswerCliActionConfirmation(t *testing.T) {
	t.Parallel()

	viewBytes, _ := json.Marshal(CliActionConfirmationView{
		ActionCode:   "host.rotate_key",
		Domain:       "host",
		RiskLevel:    "high",
		ActionDigest: strings.Repeat("a", 64),
		CanRemember:  false,
	})

	ans, status, err := normalizeDecisionAnswer(DecisionKindCliActionConfirmation, viewBytes, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	})
	if err != nil || status != "approved" || ans.Decision != "approve" || ans.Remember || ans.ApprovalScope != "" {
		t.Fatalf("approve: ans=%+v status=%q err=%v", ans, status, err)
	}

	ans, status, err = normalizeDecisionAnswer(DecisionKindCliActionConfirmation, viewBytes, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "deny",
		Comment:         "Not now",
	})
	if err != nil || status != "denied" || ans.Decision != "deny" || ans.Comment != "Not now" {
		t.Fatalf("deny with comment: ans=%+v status=%q err=%v", ans, status, err)
	}

	rejected := map[string]DecisionAnswerCommand{
		"remember_true":       {ExpectedVersion: 1, Decision: "approve", Remember: true},
		"approval_scope_once": {ExpectedVersion: 1, Decision: "approve", ApprovalScope: "once"},
		"approval_scope_all":  {ExpectedVersion: 1, Decision: "approve", ApprovalScope: "always"},
		"approve_comment":     {ExpectedVersion: 1, Decision: "approve", Comment: "ok"},
		"connection_id":       {ExpectedVersion: 1, Decision: "approve", ConnectionID: "conn_1"},
		"answers_map":         {ExpectedVersion: 1, Decision: "approve", Answers: map[string]any{"q": "a"}},
		"links":               {ExpectedVersion: 1, Decision: "approve", Links: []string{"https://example.com"}},
		"uploads":             {ExpectedVersion: 1, Decision: "approve", AttachmentUploadIDs: []string{"up_1"}},
		"invalid_decision":    {ExpectedVersion: 1, Decision: "submit"},
	}
	for name, cmd := range rejected {
		t.Run(name, func(t *testing.T) {
			if _, _, err := normalizeDecisionAnswer(DecisionKindCliActionConfirmation, viewBytes, cmd); !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: err=%v, want ErrInvalid", name, err)
			}
		})
	}
}

func TestCliActionConfirmationSponsorLockAndAuthority(t *testing.T) {
	t.Parallel()

	// CreateDecision rejects decider != SponsorActorID before even touching DB.
	req := CliActionConfirmationRequest{
		ActionCode:     "host.reset",
		Domain:         "host",
		SponsorActorID: "actor_sponsor_1",
		Params:         json.RawMessage(`{}`),
	}
	digest, err := ComputeCliActionDigest(req)
	if err != nil {
		t.Fatal(err)
	}
	req.ActionDigest = digest

	svc := New(nil)
	_, err = svc.CreateDecision(context.Background(), "room_1", "agent_1", "idem_1", []byte("hash"), DecisionCommand{
		DeciderActorID: "actor_other_human",
		CliActionConfirmation: &CliActionConfirmationDecision{
			Request: req,
			View: CliActionConfirmationView{
				ActionCode:   req.ActionCode,
				Domain:       req.Domain,
				RiskLevel:    "high",
				ActionDigest: digest,
				CanRemember:  false,
			},
		},
	})
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("CreateDecision with non-sponsor decider: err=%v, want ErrForbidden", err)
	}

	// authorizeDecisionAuthority never inherits room_creation workspace fallback.
	if err := authorizeDecisionAuthority(store.GetDecisionAuthorityRow{
		Kind:           DecisionKindCliActionConfirmation,
		CallerActorID:  "actor_sponsor_1",
		DeciderActorID: "actor_sponsor_1",
	}); err != nil {
		t.Fatalf("sponsor owner denied: %v", err)
	}
	for _, scope := range []string{"private", "workspace"} {
		if err := authorizeDecisionAuthority(store.GetDecisionAuthorityRow{
			Kind:                     DecisionKindCliActionConfirmation,
			CallerActorID:            "actor_member_2",
			DeciderActorID:           "actor_sponsor_1",
			RequesterVisibilityScope: scope,
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("non-sponsor allowed with visibility_scope=%s: err=%v", scope, err)
		}
	}
}

func TestEncodeDecisionCardAndNoticeForCliActionConfirmation(t *testing.T) {
	t.Parallel()

	exp := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	viewJSON, _ := json.Marshal(CliActionConfirmationView{
		ActionCode:     "privacy_router.update_glossary",
		Domain:         "privacy-router",
		RiskLevel:      "critical",
		AgentRationale: "Add replacement rule",
		TargetSummary:  "Privacy Router glossary",
		ActionDigest:   strings.Repeat("b", 64),
		CanRemember:    false,
	})
	raw, err := encodeDecisionCard(
		store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 1},
		store.Actor{ID: "actor_sponsor", Kind: "human", DisplayName: "Owner"},
		store.Actor{ID: "actor_agent", Kind: "agent", DisplayName: "AnotherMe"},
		nil,
		decisionRecord{
			ID:        "decision_cli_1",
			Kind:      DecisionKindCliActionConfirmation,
			Status:    "pending",
			View:      viewJSON,
			ExpiresAt: pgtype.Timestamptz{Time: exp, Valid: true},
		},
	)
	if err != nil {
		t.Fatalf("encodeDecisionCard failed: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["kind"] != DecisionKindCliActionConfirmation {
		t.Fatalf("unexpected kind: %v", decoded["kind"])
	}
	cliView, ok := decoded["cli_action_confirmation"].(map[string]any)
	if !ok || cliView["action_code"] != "privacy_router.update_glossary" || cliView["can_remember"] != false {
		t.Fatalf("unexpected cli_action_confirmation view: %+v", decoded["cli_action_confirmation"])
	}

	for status, wantSubstr := range map[string]string{
		"succeeded": "the sponsor approved it and TeamHub ran it",
		"failed":    "did not run: state_conflict",
		"unknown":   "its result is unknown",
		"denied":    "the sponsor denied it",
		"expired":   "expired, so it did not run",
	} {
		text, err := decisionNoticeText("decision_cli_1", decisionRecord{
			Kind:   DecisionKindCliActionConfirmation,
			Status: status,
			View:   viewJSON,
			Answer: []byte(`{"decision":"deny","comment":"nope"}`),
			Result: []byte(`{"outcome":"state_conflict: drifted","data":{"ok":true}}`),
		})
		if err != nil || !strings.Contains(text, wantSubstr) {
			t.Fatalf("status=%s: text=%q err=%v want substring %q", status, text, err, wantSubstr)
		}
	}
}

type stubCliActionReuseTx struct {
	pgx.Tx
	execFn     func(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubCliActionReuseTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return s.execFn(ctx, sql, args...)
}

func (s stubCliActionReuseTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

type stubCliActionRow struct {
	scanFn func(dest ...any) error
}

func (r stubCliActionRow) Scan(dest ...any) error {
	return r.scanFn(dest...)
}

func TestReusePendingCliActionConfirmationReturnsExpiresAt(t *testing.T) {
	t.Parallel()

	wantExp := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	var lockAcquired bool
	tx := stubCliActionReuseTx{
		execFn: func(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
			if strings.Contains(sql, "pg_advisory_xact_lock") {
				lockAcquired = true
			}
			return pgconn.NewCommandTag("SELECT 1"), nil
		},
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			return stubCliActionRow{scanFn: func(dest ...any) error {
				if strings.Contains(sql, "pg_advisory_xact_lock") {
					lockAcquired = true
					return nil
				}
				*(dest[0].(*string)) = "msg_existing"
				*(dest[1].(*string)) = "dec_existing"
				*(dest[2].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: wantExp, Valid: true}
				return nil
			}}
		},
	}

	res, found, err := reusePendingCliActionConfirmation(
		context.Background(), tx, store.New(tx),
		"tenant_1", "room_1", "actor_agent_1", "actor_sponsor_1", strings.Repeat("c", 64), "",
	)
	if err != nil || !found || !lockAcquired {
		t.Fatalf("reusePendingCliActionConfirmation: res=%+v found=%v lockAcquired=%v err=%v", res, found, lockAcquired, err)
	}
	if !res.Replay || res.Status != http.StatusOK || res.MessageID != "msg_existing" || res.DecisionID != "dec_existing" {
		t.Fatalf("unexpected reused CreateResult: %+v", res)
	}
	if res.ExpiresAt == nil || !res.ExpiresAt.Equal(wantExp) {
		t.Fatalf("ExpiresAt=%v want %v", res.ExpiresAt, wantExp)
	}
}

func TestCliActionCodeSegmentsRationaleAndNoticeSanitization(t *testing.T) {
	t.Parallel()

	for _, valid := range []string{
		"privacy.policy_downgrade",
		"models.magpie_takeover",
		"privacy.policy.downgrade",
		"privacy.routing.downgrade",
		"models.magpie.takeover",
	} {
		if !ValidCliActionCode(valid) {
			t.Fatalf("expected ValidCliActionCode(%q) = true", valid)
		}
	}
	for _, invalid := range []string{
		"",
		"privacy",
		"a.b.c.d",
		"Privacy.Policy",
		"privacy.policy.",
		"privacy..downgrade",
		"privacy.policy downgrade",
	} {
		if ValidCliActionCode(invalid) {
			t.Fatalf("expected ValidCliActionCode(%q) = false", invalid)
		}
	}

	rawRationale := "Check /Users/alice/secret ~/.config/magpie/cfg.toml ~/.config/lingerx/auth.json ~/.ssh/id_rsa ~/.aws/credentials ~/.orca/db fi\u202ele:///Users/alice/key.pem"
	sanitized := SanitizeCliActionRationale(rawRationale)
	for _, leaked := range []string{"/Users/alice", "magpie/cfg.toml", "lingerx/auth.json", ".ssh", ".aws", ".orca", "file://", "key.pem"} {
		if strings.Contains(sanitized, leaked) {
			t.Fatalf("SanitizeCliActionRationale leaked %q in %q", leaked, sanitized)
		}
	}

	viewJSON, _ := json.Marshal(CliActionConfirmationView{
		ActionCode:   "privacy.policy.downgrade",
		Domain:       "privacy",
		RiskLevel:    "critical",
		ActionDigest: strings.Repeat("d", 64),
		CanRemember:  false,
	})
	notice, err := decisionNoticeText("decision_cli_2", decisionRecord{
		Kind:   DecisionKindCliActionConfirmation,
		Status: "succeeded",
		View:   viewJSON,
		Result: []byte(`{"outcome":"ok","data":{"path":"/Users/alice/vault.db","cfg":"~/.config/magpie/local.yaml","url":"file:///private/tmp/x"}}`),
	})
	if err != nil {
		t.Fatalf("decisionNoticeText succeeded: %v", err)
	}
	for _, leaked := range []string{"/Users/alice", "magpie/local.yaml", "file://", "/private/tmp"} {
		if strings.Contains(notice, leaked) {
			t.Fatalf("succeeded notice leaked %q: %q", leaked, notice)
		}
	}
	failedNotice, err := decisionNoticeText("decision_cli_3", decisionRecord{
		Kind:   DecisionKindCliActionConfirmation,
		Status: "failed",
		View:   viewJSON,
		Result: []byte(`{"outcome":"cannot read ~/.ssh/id_ed25519"}`),
	})
	if err != nil || strings.Contains(failedNotice, ".ssh") {
		t.Fatalf("failed notice leaked path or errored: text=%q err=%v", failedNotice, err)
	}
}

func TestCliActionDigestCanonicalAcrossJSONNumberRepresentations(t *testing.T) {
	t.Parallel()

	baseReq := CliActionConfirmationRequest{
		ActionCode:           "privacy.policy.downgrade",
		Domain:               "privacy",
		ComputerID:           "comp_1",
		HostOwnerRequired:    true,
		ExpectedStateVersion: "rev_1",
		SponsorActorID:       "actor_sponsor_1",
		SponsorAccountID:     "acct_owner_1",
	}

	equivalentParams := []string{
		`{"small":5e-7,"big":1e3,"negZero":-0,"frac":1.50,"neg":-12.3400,"nested":{"arr":[1e2,-0.0e5,{"eps":5.0E-7}]}}`,
		`{"big":1000,"frac":1.5,"neg":-12.34,"negZero":0,"nested":{"arr":[100,0,{"eps":0.0000005}]},"small":0.0000005}`,
		`{"small":0.000000500,"big":1000.00,"negZero":0.0,"frac":0.15e+1,"neg":-1.234e1,"nested":{"arr":[1.00e+2,-0,{"eps":5e-7}]}}`,
	}

	var canonicalDigest string
	for i, raw := range equivalentParams {
		req := baseReq
		req.Params = json.RawMessage(raw)
		digest, err := ComputeCliActionDigest(req)
		if err != nil {
			t.Fatalf("case %d ComputeCliActionDigest(%s) failed: %v", i, raw, err)
		}
		if i == 0 {
			canonicalDigest = digest
		} else if digest != canonicalDigest {
			t.Fatalf("case %d digest mismatch across jsonb-equivalent numbers: %q vs %q (params=%s)", i, digest, canonicalDigest, raw)
		}
		req.ActionDigest = canonicalDigest
		if !VerifyCliActionDigest(req) {
			t.Fatalf("case %d VerifyCliActionDigest failed for equivalent params %s", i, raw)
		}
	}

	// Extreme exponents must fail closed with ErrInvalid instead of exhausting memory.
	for _, badParams := range []string{
		`{"n":1e999999}`,
		`{"n":1e-999999}`,
		`{"n":1e1001}`,
		`{"n":1e-1001}`,
		`{"nested":[{"n":1e2000}]}`,
	} {
		req := baseReq
		req.Params = json.RawMessage(badParams)
		if _, err := ComputeCliActionDigest(req); !errors.Is(err, ErrInvalid) {
			t.Fatalf("ComputeCliActionDigest(%s) err=%v, want ErrInvalid", badParams, err)
		}
	}
}

func TestVerifyCliActionExecutionOwnershipChecksAgentComputerBinding(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name              string
		reqSponsor        string
		reqComputer       string
		regNotFound       bool
		regSponsor        string
		regComputer       string
		compNotFound      bool
		compOwner         string
		compStatus        string
		wantErr           error
		wantComputerQuery bool
	}{
		{
			name:              "matching sponsor and bound computer succeeds",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_1",
			compOwner:         "actor_sponsor_1",
			compStatus:        "online",
			wantErr:           nil,
			wantComputerQuery: true,
		},
		{
			name:              "agent migrated to different computer fails closed before touching old computer",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_2",
			compOwner:         "actor_sponsor_1",
			compStatus:        "online",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "agent unbound from computer fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "sponsor mismatch fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_2",
			regComputer:       "comp_1",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "removed computer fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_1",
			compOwner:         "actor_sponsor_1",
			compStatus:        "removed",
			wantErr:           ErrForbidden,
			wantComputerQuery: true,
		},
		{
			name:              "non-computer action skips computer check when sponsor matches",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_2",
			wantErr:           nil,
			wantComputerQuery: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var queriedComputer bool
			q := stubCliActionReuseTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					if strings.Contains(sql, "FROM agent_registrations") {
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.regNotFound {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.regSponsor
							*(dest[1].(*string)) = tc.regComputer
							return nil
						}}
					}
					if strings.Contains(sql, "FROM local_computers") {
						queriedComputer = true
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.compNotFound {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.compOwner
							*(dest[1].(*string)) = tc.compStatus
							return nil
						}}
					}
					t.Fatalf("unexpected query: %s", sql)
					return nil
				},
			}
			err := verifyCliActionExecutionOwnership(context.Background(), q, "tenant_1", "actor_agent_1", tc.reqSponsor, tc.reqComputer)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("verifyCliActionExecutionOwnership err=%v, want %v", err, tc.wantErr)
			}
			if queriedComputer != tc.wantComputerQuery {
				t.Fatalf("queriedComputer=%v, want %v", queriedComputer, tc.wantComputerQuery)
			}
		})
	}
}
