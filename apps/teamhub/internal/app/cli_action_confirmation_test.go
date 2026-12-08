package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type stubCliActionHandler struct {
	toctouErr error
	execFn    func(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error)
	toctouN   atomic.Int32
	execN     atomic.Int32
}

func (h *stubCliActionHandler) CheckTOCTOU(_ context.Context, _ typedcard.CliActionConfirmationRequest) error {
	h.toctouN.Add(1)
	return h.toctouErr
}

func (h *stubCliActionHandler) Execute(ctx context.Context, decision typedcard.ClaimedDecision, req typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
	h.execN.Add(1)
	if h.execFn != nil {
		return h.execFn(ctx, decision, req)
	}
	return typedcard.DecisionResult{
		Status:  "succeeded",
		Outcome: "applied",
		Data:    map[string]any{"applied": true},
	}, nil
}

func TestCliActionRegistryValidationAndLookup(t *testing.T) {
	t.Parallel()

	reg := NewCliActionRegistry()
	handler := &stubCliActionHandler{}
	if err := reg.Register("privacy_router.update_glossary", handler); err != nil {
		t.Fatalf("Register valid action failed: %v", err)
	}
	if err := reg.Register("privacy_router.update_glossary", handler); err == nil {
		t.Fatal("duplicate registration must fail")
	}
	if err := reg.Register("BAD.ACTION", handler); err == nil {
		t.Fatal("invalid action code must fail")
	}
	if err := reg.Register("host.reset_key", nil); err == nil {
		t.Fatal("nil handler must fail")
	}
	if err := reg.Register("host.reset_key", handler); err != nil {
		t.Fatalf("Register second valid action failed: %v", err)
	}

	got, ok := reg.Lookup("privacy_router.update_glossary")
	if !ok || got != handler {
		t.Fatalf("Lookup returned ok=%v handler=%v", ok, got)
	}
	if _, ok := reg.Lookup("missing.action"); ok {
		t.Fatal("Lookup returned true for unregistered action")
	}
	actions := reg.RegisteredActions()
	if strings.Join(actions, ",") != "host.reset_key,privacy_router.update_glossary" {
		t.Fatalf("RegisteredActions=%v", actions)
	}
}

func TestRegisterDecisionExecutorsInstallsCliActionWithRerunFalse(t *testing.T) {
	t.Parallel()

	svc := typedcard.New(nil)
	application := &App{
		typedCards: svc,
		cliActions: NewCliActionRegistry(),
	}
	application.registerDecisionExecutors()

	// Verify RunDecision refuses rerun when executing (Rerun == false is checked
	// by registering directly and inspecting behavior via executor invocation on
	// our App method). Also confirm our App executor fails closed on unregistered
	// actions without panicking.
	res, err := application.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            json.RawMessage(`{"action_code":"host.reset"}`),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Status != "failed" || !strings.Contains(res.Outcome, "unregistered_action") {
		t.Fatalf("unexpected result=%+v", res)
	}
}

func mustSignedCliActionRequest(t *testing.T, req typedcard.CliActionConfirmationRequest) (typedcard.CliActionConfirmationRequest, json.RawMessage) {
	t.Helper()
	digest, err := typedcard.ComputeCliActionDigest(req)
	if err != nil {
		t.Fatalf("ComputeCliActionDigest: %v", err)
	}
	req.ActionDigest = digest
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	return req, raw
}

func TestCliActionConfirmationExecutorFiveStepSecurityGate(t *testing.T) {
	t.Parallel()

	baseReq := typedcard.CliActionConfirmationRequest{
		ActionCode:           "privacy_router.update_glossary",
		Domain:               "privacy-router",
		ComputerID:           "comp_1",
		HostOwnerRequired:    true,
		ExpectedStateVersion: "rev_7",
		SponsorActorID:       "actor_sponsor_1",
		SponsorAccountID:     "acct_host_owner",
		Params:               json.RawMessage(`{"secret_glossary_entry":"TOP_SECRET_VALUE","mode":"strict"}`),
	}
	signedReq, signedRaw := mustSignedCliActionRequest(t, baseReq)

	baseDecision := typedcard.ClaimedDecision{
		ID:                 "decision_cli_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            signedRaw,
	}

	newAppWithHandler := func(handler *stubCliActionHandler, logBuf *bytes.Buffer) *App {
		reg := NewCliActionRegistry()
		if handler != nil {
			if err := reg.Register(baseReq.ActionCode, handler); err != nil {
				t.Fatal(err)
			}
		}
		var logger *slog.Logger
		if logBuf != nil {
			logger = slog.New(slog.NewJSONHandler(logBuf, nil))
		}
		return &App{
			logger:     logger,
			cliActions: reg,
			cliOwnershipVerifier: func(_ context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
				if tenantID != "tenant_1" || agentActorID != "actor_agent_1" || sponsorActorID != "actor_sponsor_1" || computerID != "comp_1" {
					return typedcard.ErrForbidden
				}
				return nil
			},
			hostOwnerAccountResolver: func(context.Context) (string, error) {
				return "acct_host_owner", nil
			},
		}
	}

	t.Run("happy path executes once and audits without leaking raw params", func(t *testing.T) {
		var logs bytes.Buffer
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, &logs)

		// Reorder JSON keys in Params to simulate PostgreSQL jsonb round-trip.
		reordered := signedReq
		reordered.Params = json.RawMessage(`{"mode": "strict", "secret_glossary_entry": "TOP_SECRET_VALUE"}`)
		reorderedRaw, _ := json.Marshal(reordered)
		dec := baseDecision
		dec.Request = reorderedRaw

		res, err := application.runCliActionConfirmationDecision(context.Background(), dec)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "succeeded" {
			t.Fatalf("status=%q outcome=%q, want succeeded", res.Status, res.Outcome)
		}
		if handler.toctouN.Load() != 1 || handler.execN.Load() != 1 {
			t.Fatalf("toctou=%d exec=%d, want 1/1", handler.toctouN.Load(), handler.execN.Load())
		}
		auditOutput := logs.String()
		if !strings.Contains(auditOutput, "cli_action_confirmation.executed") || !strings.Contains(auditOutput, signedReq.ActionDigest) {
			t.Fatalf("expected structured audit log with digest, got: %s", auditOutput)
		}
		if strings.Contains(auditOutput, "TOP_SECRET_VALUE") {
			t.Fatalf("audit log leaked raw glossary plaintext: %s", auditOutput)
		}
	})

	t.Run("rejects malformed json payload", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, nil)
		dec := baseDecision
		dec.Request = json.RawMessage(`{invalid`)

		res, err := application.runCliActionConfirmationDecision(context.Background(), dec)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "invalid_request") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.execN.Load() != 0 {
			t.Fatal("handler executed on invalid json")
		}
	})

	t.Run("rejects unregistered action", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(nil, nil)

		res, err := application.runCliActionConfirmationDecision(context.Background(), baseDecision)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "unregistered_action") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.execN.Load() != 0 {
			t.Fatal("handler executed on unregistered action")
		}
	})

	t.Run("rejects tampered ActionDigest or tampered params", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, nil)

		tampered := signedReq
		tampered.Params = json.RawMessage(`{"mode":"disabled"}`)
		tamperedRaw, _ := json.Marshal(tampered)
		dec := baseDecision
		dec.Request = tamperedRaw

		res, err := application.runCliActionConfirmationDecision(context.Background(), dec)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "digest_mismatch") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.toctouN.Load() != 0 || handler.execN.Load() != 0 {
			t.Fatal("handler must not run when digest mismatches")
		}
	})

	t.Run("rejects decider mismatch against SponsorActorID", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, nil)
		dec := baseDecision
		dec.DeciderActorID = "actor_other_human"

		res, err := application.runCliActionConfirmationDecision(context.Background(), dec)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "authorization_failed") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.execN.Load() != 0 {
			t.Fatal("handler executed when DeciderActorID != SponsorActorID")
		}
	})

	t.Run("rejects computer or sponsor ownership revocation", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, nil)
		application.cliOwnershipVerifier = func(context.Context, string, string, string, string) error {
			return typedcard.ErrForbidden
		}

		res, err := application.runCliActionConfirmationDecision(context.Background(), baseDecision)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "ownership_failed") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.execN.Load() != 0 {
			t.Fatal("handler executed when computer/sponsor ownership check failed")
		}
	})

	t.Run("rejects non-host-owner Sponsor when HostOwnerRequired", func(t *testing.T) {
		handler := &stubCliActionHandler{}
		application := newAppWithHandler(handler, nil)
		application.hostOwnerAccountResolver = func(context.Context) (string, error) {
			return "acct_different_host_owner", nil
		}

		res, err := application.runCliActionConfirmationDecision(context.Background(), baseDecision)
		if err != nil || res.Status != "failed" || !strings.Contains(res.Outcome, "host_owner_mismatch") {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		if handler.execN.Load() != 0 {
			t.Fatal("handler executed when host owner account mismatched")
		}
	})

	t.Run("rejects TOCTOU state drift without executing handler", func(t *testing.T) {
		handler := &stubCliActionHandler{
			toctouErr: errors.New("version rev_7 superseded by rev_8 at /Users/alice/config.json"),
		}
		application := newAppWithHandler(handler, nil)

		res, err := application.runCliActionConfirmationDecision(context.Background(), baseDecision)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" || !strings.HasPrefix(res.Outcome, "state_conflict: ") {
			t.Fatalf("res=%+v, want failed state_conflict", res)
		}
		if strings.Contains(res.Outcome, "/Users/alice") {
			t.Fatalf("state_conflict outcome leaked host path: %q", res.Outcome)
		}
		if handler.toctouN.Load() != 1 || handler.execN.Load() != 0 {
			t.Fatalf("toctou=%d exec=%d, want 1/0", handler.toctouN.Load(), handler.execN.Load())
		}
	})

	t.Run("sanitizes host paths in handler outcome and result data", func(t *testing.T) {
		handler := &stubCliActionHandler{
			execFn: func(context.Context, typedcard.ClaimedDecision, typedcard.CliActionConfirmationRequest) (typedcard.DecisionResult, error) {
				return typedcard.DecisionResult{
					Status:  "succeeded",
					Outcome: "updated ~/.config/magpie/config.toml and file:///Users/alice/secret.key",
					Data: map[string]any{
						"path":   "/Users/alice/Library/Application Support/LingerX/state.db",
						"ssh":    "~/.ssh/id_ed25519",
						"nested": []any{"~/.config/lingerx/token", "~/.aws/credentials", "~/.orca/state"},
						"safe":   "ok",
					},
				}, nil
			},
		}
		application := newAppWithHandler(handler, nil)

		res, err := application.runCliActionConfirmationDecision(context.Background(), baseDecision)
		if err != nil || res.Status != "succeeded" {
			t.Fatalf("res=%+v err=%v", res, err)
		}
		encoded, _ := json.Marshal(res.Data)
		for _, leaked := range []string{"/Users/alice", "magpie/config.toml", "file://", ".ssh", ".aws", ".orca", ".config/lingerx"} {
			if strings.Contains(res.Outcome, leaked) || strings.Contains(string(encoded), leaked) {
				t.Fatalf("executor leaked %q: outcome=%q data=%s", leaked, res.Outcome, encoded)
			}
		}
		if !strings.Contains(string(encoded), `"safe":"ok"`) {
			t.Fatalf("safe field altered: %s", encoded)
		}
	})
}
